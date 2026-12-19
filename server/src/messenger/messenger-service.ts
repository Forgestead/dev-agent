import { log } from '@forgestead/agent-core/log.ts';
import { CallStats, type PortHealth, type TestResult } from '@forgestead/agent-core/platform/port-health.ts';

import type { Settings } from '../setting/settings.ts';
import { type Choice, type MessengerPort, NO_MESSENGER, type SelfInbox } from './port.ts';

/** 수신 커서를 저장하는 `bot_setting` 키의 접두. 실제 키는 `messenger_cursor.<provider>`. */
export const CURSOR_KEY = 'messenger_cursor';
/** 끈 알림 유형(쉼표 구분). */
export const NOTIFY_OFF_KEY = 'messenger_notify_off';

export const NOTICE_ISSUE = 'issue';
export const NOTICE_RESEARCH = 'research';
export const NOTICE_WORKSPACE = 'workspace';
export const NOTICE_SYSTEM = 'system';

/**
 * 플랫폼이 스스로 자기 대화에 보내는 알림의 유형(키 → 화면 이름). 메신저 탭 「메신저 알림」 카드에서 유형별로 끌 수 있다.
 * 사용자가 메신저에서 직접 친 명령(이슈 …·질문 …)의 답은 알림이 아니므로 여기에 넣지 않는다(항상 전송).
 * **새 자기 대화 알림은 유형을 여기에 더하고 `notifySelf` 로 보낼 것** — `sendToSelf` 를 직접 쓰면 끌 수 없다.
 */
export const NOTICES: ReadonlyMap<string, string> = new Map([
  [NOTICE_ISSUE, '이슈 에이전트'],
  [NOTICE_RESEARCH, '리서치'],
  [NOTICE_WORKSPACE, '작업 공간'],
  [NOTICE_SYSTEM, '시스템(시작·오류)'],
]);

/** 메신저 탭 카드의 유형별 설명(Java `AdminController.NOTICE_HINTS`). */
export const NOTICE_HINTS: ReadonlyMap<string, string> = new Map([
  [NOTICE_ISSUE, '설계·리뷰 확인 요청, 진행·완료·한도 안내. 끄면 확인은 에이전트 화면과 알림함에서 합니다.'],
  [NOTICE_RESEARCH, '메신저로 접수한 질문(질문 …)의 완료 알림. 결과는 리서치 탭에 있습니다.'],
  [NOTICE_WORKSPACE, '메신저로 보낸 작업 공간 요청(작업 …)의 결과와 실행 전 확인 요청. 결과는 작업 공간 탭에도 있습니다.'],
  [NOTICE_SYSTEM, '플랫폼 시작됨 · 오류 알림.'],
]);

function csvSet(v: string | null): Set<string> {
  return new Set(
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  );
}

/** 글 앞부분(로그용 — 40자, 줄바꿈은 빈칸). */
export function preview(s: string | null | undefined): string {
  const t = (s ?? '').replaceAll('\n', ' ');
  return t.length > 40 ? `${t.slice(0, 40)}...` : t;
}

/** 오류의 이름만(어댑터 예외 글에는 자격 증명이 든 주소가 있을 수 있다). */
export function describe(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

/**
 * 메신저 애플리케이션 서비스(코어 — Java `MessengerService` 와 같은 글). 명령 라우터·에이전트·알림은 어댑터가 아니라 이것을 쓴다.
 * 포트가 자기 대화만 다루므로 방을 고르거나 그룹에 보내는 경로가 없고, 알림 유형별 켜고 끄기만 여기서 적용한다.
 */
export class MessengerService {
  readonly #port: MessengerPort;
  readonly #settings: Pick<Settings, 'get' | 'set'>;
  readonly #stats: CallStats;
  /** 수신 루프 상태(running / stopped / died: 오류 이름). 수신 루프가 바꾸고 `health` 가 그대로 보여 준다. */
  #receiverState: string | null = null;

  constructor(port: MessengerPort, settings: Pick<Settings, 'get' | 'set'>, now: () => number = Date.now) {
    this.#port = port;
    this.#settings = settings;
    this.#stats = new CallStats(now);
    log.info(`메신저 어댑터: ${port.provider}`);
  }

  get provider(): string {
    return this.#port.provider;
  }

  /** 메신저가 붙어 있는가(없음 = 화면만). */
  get connected(): boolean {
    return this.#port.provider !== NO_MESSENGER;
  }

  selfId(): string {
    return this.#port.selfId();
  }

  /** 지금 자기 대화로 보낼 수 있는가(메신저가 있고, 보낼 대화가 정해졌다 — Telegram 페어링 전에는 false). 알림 채널이 본다. */
  canSend(): boolean {
    return this.#port.canSend();
  }

  /** 어댑터 상태 + 최근 호출 성공·실패(최근 호출이 실패였으면 down) + 수신 루프 상태. */
  health(): PortHealth {
    const h = this.#port.health();
    const mine = this.#stats.health(h.provider, h.status, h.summary);
    return {
      ...mine,
      details: { ...mine.details, ...h.details, ...(this.#receiverState === null ? {} : { receiver: this.#receiverState }) },
    };
  }

  /** 연결 시험: 세션 확인 뒤 자기 대화에 한 줄 전송. */
  async selfTest(text: string): Promise<TestResult> {
    if (!this.connected) {
      return {
        ok: false,
        message: '메신저가 연결돼 있지 않습니다(PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 지정)',
        elapsedMs: 0,
      };
    }
    const t0 = Date.now();
    try {
      await this.connect();
      await this.sendToSelf(text);
      return { ok: true, message: '자기방으로 테스트 메시지를 보냈습니다', elapsedMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, message: `전송 실패: ${e instanceof Error ? e.message : String(e)}`, elapsedMs: Date.now() - t0 };
    }
  }

  connect(): Promise<void> {
    return this.#track(() => this.#port.connect());
  }

  reset(): void {
    this.#port.reset();
  }

  // ---- 자기 대화 수신(수신 루프용)

  /** 구현체별 커서 키 — 어댑터를 바꿔도 다른 어댑터의 커서를 잘못 해석하지 않는다. */
  cursorKey(): string {
    return `${CURSOR_KEY}.${this.#port.provider}`;
  }

  setReceiverState(state: string | null): void {
    this.#receiverState = state;
  }

  receiveSelf(cursor: string | null, timeoutMs: number, signal?: AbortSignal): Promise<SelfInbox> {
    return this.#track(() => this.#port.receiveSelf(cursor, timeoutMs, signal));
  }

  loadCursor(): string | null {
    return this.#settings.get(this.cursorKey());
  }

  saveCursor(cursor: string): void {
    this.#settings.set(this.cursorKey(), cursor);
  }

  // ---- 플랫폼 알림(유형별 켜고 끄기)

  /** 이 유형의 알림을 메신저로 보내는가(기본 켜짐). 메신저 연결과는 따로 본다(메신저 탭이 연결 없이도 설정을 보여 준다). */
  notifyOn(kind: string): boolean {
    return !csvSet(this.#settings.get(NOTIFY_OFF_KEY)).has(kind);
  }

  /** 끈 유형(저장된 그대로 — 화면 표시용 판정은 `notifyOn`). */
  notifyOff(): Set<string> {
    return csvSet(this.#settings.get(NOTIFY_OFF_KEY));
  }

  /** 알림 유형 하나를 켜거나 끈다. 저장할 때 지금 유형에 없는 예전 값(summary·mention 등)은 버린다. */
  setNotify(kind: string, on: boolean): void {
    const off = new Set([...this.notifyOff()].filter((k) => NOTICES.has(k)));
    if (on) {
      off.delete(kind);
    } else {
      off.add(kind);
    }
    this.#settings.set(NOTIFY_OFF_KEY, [...off].join(','));
  }

  /** 플랫폼 알림을 자기 대화로. 유형이 꺼져 있으면 보내지 않고 false(알림함·각 탭에는 그대로 남는다). */
  async notifySelf(kind: string, text: string): Promise<boolean> {
    if (!this.notifyOn(kind)) {
      return false;
    }
    await this.sendToSelf(text);
    return true;
  }

  // ---- 전송(자기 대화만)

  /** 자기 대화로 보낸다(알림이 아닌 명령의 답 — 항상). */
  sendToSelf(text: string): Promise<void> {
    log.info(`[전송] SELF <- ${preview(text)}`);
    return this.#track(() => this.#port.sendSelf(text));
  }

  // ---- 선택지(버튼) — 글·버튼 글자는 로그에 남기지 않는다

  supportsChoices(): boolean {
    return this.#port.supportsChoices();
  }

  /** 글 + 버튼 줄. `rows` 가 비면 버튼 없는 글(본문을 로그에 남기지 않는 전송). */
  sendWithChoices(text: string, rows: readonly (readonly Choice[])[]): Promise<void> {
    log.info(`[전송] SELF (길이 ${text.length}, 버튼 줄 ${rows.length})`);
    return this.#track(() => (rows.length === 0 ? this.#port.sendSelf(text) : this.#port.sendSelfChoices(text, rows)));
  }

  /** 답장 입력 요청 글. */
  promptSelf(text: string, inputId: string): Promise<void> {
    log.info(`[전송] SELF (답장 입력 요청, 길이 ${text.length})`);
    return this.#track(() => this.#port.promptSelf(text, inputId));
  }

  /** 그 글의 버튼 줄을 지운다. */
  clearChoices(messageId: string): Promise<void> {
    return this.#track(() => this.#port.clearChoices(messageId));
  }

  async #track<T>(call: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
      const out = await call();
      this.#stats.ok(Date.now() - t0);
      return out;
    } catch (e) {
      this.#stats.error(e);
      throw e;
    }
  }
}
