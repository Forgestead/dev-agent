import { log } from '@forgestead/agent-core/log.ts';

/**
 * 이슈 에이전트의 작업 줄.
 *
 * - 세션 작업(`submitFor`): 같은 세션의 작업은 넣은 순서대로 하나씩(답변이 두 번 와도 순서가 지켜진다),
 *   다른 세션끼리는 동시에 `concurrency` 개까지. 도는 동안 그 세션은 「작업 중」이다(답변 버튼 잠금).
 *   `slot: false` 면 동시 개수에 들지 않는다(사람 병합·PR 단계 중단처럼 Claude 를 띄우지 않는 세션 작업) — 같은 세션의 순서는 그대로 지킨다.
 * - 이름 붙은 줄(`submitSerial`): 같은 이름끼리 하나씩(선분석 — 한 번에 한 건만 앞서 간다). 동시 개수에 들지 않는다.
 * - 그 밖의 작업(`submit`): 바로 뒤에서 돈다(스캔, 다음 건 시작).
 *
 * 작업이 던진 예외는 로그로만 남긴다 — 줄이 멈추지 않는다.
 */
export class WorkQueue {
  readonly #concurrency: number;
  #running = 0;
  readonly #waiting: (() => void)[] = [];
  readonly #chains = new Map<number | string, Promise<void>>();
  readonly #busy = new Set<number>();
  readonly #pending = new Set<Promise<void>>();

  constructor(concurrency: number) {
    this.#concurrency = Math.max(1, concurrency);
  }

  submit(task: () => void | Promise<void>): void {
    this.#track(Promise.resolve().then(() => this.#guard('이슈 에이전트 작업', task)));
  }

  submitFor(sessionId: number, task: () => void | Promise<void>, options: { readonly slot?: boolean } = {}): void {
    const slot = options.slot !== false;
    this.#chain(sessionId, async () => {
      if (slot) {
        await this.#acquire();
      }
      this.#busy.add(sessionId);
      try {
        await this.#guard(`이슈 세션 ${sessionId} 작업`, task);
      } finally {
        this.#busy.delete(sessionId);
        if (slot) {
          this.#release();
        }
      }
    });
  }

  submitSerial(name: string, task: () => void | Promise<void>): void {
    this.#chain(name, () => this.#guard(`${name} 작업`, task));
  }

  /** 그 세션의 작업이 지금 돌고 있는가. */
  isBusy(sessionId: number): boolean {
    return this.#busy.has(sessionId);
  }

  busyIds(): number[] {
    return [...this.#busy];
  }

  anyBusy(): boolean {
    return this.#busy.size > 0;
  }

  /** 넣은 작업(그 작업이 다시 넣은 것까지)이 모두 끝나기를 기다린다. */
  async idle(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.all([...this.#pending]);
    }
  }

  #chain(key: number | string, run: () => Promise<void>): void {
    const next = (this.#chains.get(key) ?? Promise.resolve()).then(run);
    this.#chains.set(key, next);
    this.#track(next);
    void next.then(() => {
      // 뒤에 이어진 작업이 없으면 줄을 치운다(끝난 세션의 줄이 남지 않게)
      if (this.#chains.get(key) === next) {
        this.#chains.delete(key);
      }
    });
  }

  #track(p: Promise<void>): void {
    this.#pending.add(p);
    void p.then(() => this.#pending.delete(p));
  }

  async #guard(label: string, task: () => void | Promise<void>): Promise<void> {
    try {
      await task();
    } catch (e) {
      log.error(`${label} 오류: ${(e as Error)?.stack ?? String(e)}`);
    }
  }

  #acquire(): Promise<void> {
    if (this.#running < this.#concurrency) {
      this.#running++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next === undefined) {
      this.#running--;
    } else {
      next(); // 자리를 그대로 넘긴다
    }
  }
}
