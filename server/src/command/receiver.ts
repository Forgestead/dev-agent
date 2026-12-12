import { log } from '@forgestead/agent-core/log.ts';

import { describe, type MessengerService } from '../messenger/messenger-service.ts';
import type { IncomingMessage } from '../messenger/port.ts';
import type { Notifications } from '../notify/notifications.ts';

/** 한 번의 기다리는 수신 시간(Telegram getUpdates timeout 에 맞춘 값). */
export const LONG_POLL_MS = 25_000;
/** 어댑터가 timeout 을 지키지 않고 바로 빈 결과를 줄 때 쉬지 않고 도는 것을 막는 최소 호출 간격. */
export const MIN_GAP_MS = 1000;
export const STOP_WAIT_MS = 10_000;
const BACKOFF_START_MS = 2000;
const BACKOFF_MAX_MS = 60_000;

export interface ReceiverTiming {
  readonly longPollMs: number;
  readonly minGapMs: number;
}

export interface ReceiverDeps {
  readonly messenger: Pick<
    MessengerService,
    'connected' | 'provider' | 'connect' | 'reset' | 'receiveSelf' | 'loadCursor' | 'saveCursor' | 'setReceiverState'
  >;
  readonly route: (body: string) => Promise<void>;
  /** 버튼 눌림·답장 입력. 없으면 그런 글은 건너뛴다. */
  readonly choice?: (m: IncomingMessage) => Promise<void>;
  readonly notifications: Pick<Notifications, 'add'>;
  readonly timing?: Partial<ReceiverTiming>;
  /** 시험에서 바꿔 끼운다: 실제로 쉬지 않고 시간만 기록. signal 이 켜지면 바로 끝나야 한다. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** signal 로 깨울 수 있는 쉬기. */
function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * 자기 대화 수신 루프(Java `MessengerReceiver`). 어댑터의 기다리는 수신을 반복해 받은 글을 명령 라우터로 넘긴다.
 * - **커서**: 글마다 그 글 뒤의 커서를 **그 글을 처리하기 직전에** 저장한다(글 단위 최대 한 번) — 묶음 중간에 죽어도 아직 처리하지
 *   않은 글은 다시 온다.
 * - **생존**: 루프는 모든 오류를 잡아 백오프로 다시 시도한다. 그래도 루프가 끝나면 오류 로그와 시스템 알림을 남긴다. 상태는
 *   메신저 서비스의 `health()` 의 `receiver` 로 보인다.
 * - **로그**: 어댑터 오류 글에는 자격 증명이 든 주소가 있을 수 있어 오류 이름만 남긴다.
 * - 메신저가 없으면(`none`) 시작하지 않는다.
 * - 한 번에 한 글씩 차례로 처리한다(앞 글의 처리가 끝나야 다음 글).
 */
export class MessengerReceiver {
  readonly #d: ReceiverDeps;
  readonly #longPollMs: number;
  readonly #minGapMs: number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #controller: AbortController | null = null;
  #loop: Promise<void> | null = null;

  constructor(deps: ReceiverDeps) {
    this.#d = deps;
    this.#longPollMs = deps.timing?.longPollMs ?? LONG_POLL_MS;
    this.#minGapMs = deps.timing?.minGapMs ?? MIN_GAP_MS;
    this.#sleep = deps.sleep ?? sleepFor;
  }

  get running(): boolean {
    return this.#controller !== null && !this.#controller.signal.aborted;
  }

  start(): void {
    const { messenger, notifications } = this.#d;
    if (this.#controller !== null) {
      return;
    }
    if (!messenger.connected) {
      log.info('메신저 없음 — 수신 루프를 시작하지 않습니다');
      return;
    }
    const controller = new AbortController();
    this.#controller = controller;
    messenger.setReceiverState('running');
    log.info(`메신저 수신 루프 시작 (${messenger.provider})`);
    this.#loop = this.#run(controller.signal).catch((e: unknown) => {
      // 루프 자체가 끝났다(있어서는 안 된다). 다시 start() 할 수 있게 비운다(Java 는 isRunning 이 false 가 됐다)
      if (this.#controller === controller) {
        this.#controller = null;
        this.#loop = null;
      }
      messenger.setReceiverState(`died: ${describe(e)}`);
      log.error(`메신저 수신 루프가 예기치 않게 끝났습니다(${describe(e)}) — 재시작이 필요합니다`);
      notifications.add('system', 'err', '메신저 수신 루프가 멈췄습니다', `${describe(e)} — 앱을 재시작해 주세요`, '/settings#s=system');
    });
  }

  /** 멈춘다: 기다리는 수신을 깨우고 루프가 끝나기를 기다린다(상한 10초). */
  async stop(): Promise<void> {
    const controller = this.#controller;
    if (controller === null) {
      return;
    }
    controller.abort();
    const loop = this.#loop;
    if (loop !== null) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), STOP_WAIT_MS)));
      if ((await Promise.race([loop.then(() => 'done' as const), late])) === 'late') {
        log.warn(`메신저 수신 루프가 ${STOP_WAIT_MS}ms 안에 끝나지 않았습니다`);
      }
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    this.#controller = null;
    this.#loop = null;
    this.#d.messenger.setReceiverState('stopped');
  }

  async #run(signal: AbortSignal): Promise<void> {
    let backoff = BACKOFF_START_MS;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        await this.#d.messenger.connect();
        const handled = await this.pollOnce(this.#longPollMs, signal);
        backoff = BACKOFF_START_MS;
        const elapsed = Date.now() - startedAt;
        if (handled === 0 && elapsed < this.#minGapMs) {
          await this.#sleep(this.#minGapMs - elapsed, signal);
        }
      } catch (e) {
        if (signal.aborted) {
          return;
        }
        log.warn(`메신저 수신 실패 — ${backoff}ms 뒤 재시도: ${describe(e)}`);
        try {
          this.#d.messenger.reset();
        } catch (re) {
          log.warn(`메신저 세션 초기화 실패: ${describe(re)}`);
        }
        await this.#sleep(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  /**
   * 한 번 받아 라우터로 넘긴다.
   * @returns 라우터에 넘긴 글 수. 커서가 앞으로 가지 않았으면(같은 글을 다시 받음) 0 — 처리하지 않는다
   */
  async pollOnce(timeoutMs: number, signal: AbortSignal = new AbortController().signal): Promise<number> {
    const { messenger } = this.#d;
    const cursor = messenger.loadCursor();
    const inbox = await messenger.receiveSelf(cursor, timeoutMs, signal);
    const next = inbox.nextCursor;
    if (next === null || next === cursor) {
      return 0;
    }
    let handled = 0;
    for (const m of inbox.messages) {
      if (signal.aborted) {
        return handled; // 남은 글과 묶음 끝 커서는 저장하지 않는다 — 다음 시작 때 다시 받는다
      }
      messenger.saveCursor(m.cursorAfter); // 처리 직전에 저장: 글 단위 최대 한 번
      const msg = m.message;
      if (msg.choiceId !== null) {
        // 버튼 눌림·답장 입력(본문이 비어 있을 수 있다)
        handled++;
        await this.#safely('선택지 처리', () => this.#d.choice?.(msg) ?? Promise.resolve());
        continue;
      }
      if (msg.body.trim() === '') {
        continue;
      }
      handled++;
      await this.#safely(`글 처리(길이 ${msg.body.length})`, () => this.#d.route(msg.body));
    }
    messenger.saveCursor(next);
    return handled;
  }

  /** 한 글의 실패가 다음 글을 막지 않는다. 글·버튼 id 는 로그에 남기지 않는다. */
  async #safely(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      log.warn(`메신저 ${what} 실패: ${describe(e)}`);
    }
  }
}
