import { log } from '@forgestead/agent-core/log.ts';

/** 정리 단계가 이보다 오래 걸리면 기다리지 않고 요청한 코드로 끝낸다. */
export const SHUTDOWN_DEADLINE_MS = 15_000;

export interface ShutdownStep {
  readonly name: string;
  run(): Promise<void> | void;
}

/**
 * 끄는 순서(수신 루프 → 서버 → DB 같은 단계들)를 돌린 뒤 **반드시 요청한 코드로** 끝내는 함수를 만든다.
 * - 단계 하나가 실패해도 다음 단계를 돌린다(DB 는 닫는다).
 * - 단계가 멈추면 `deadlineMs` 뒤에 그대로 끝낸다.
 * - 여러 번 불려도(종료 API 와 SIGTERM 이 겹침) 한 번만 돈다 — 처음 요청한 코드로 끝난다.
 *
 * 종료 코드가 감시자의 판단 근거라서다: 「종료」(0)가 정리 중 예외로 1 이 되면 systemd(`Restart=on-failure`)가 다시 띄운다
 * (Bun 은 처리되지 않은 거부가 있으면 1 로 끝난다, 실측). Java 도 정리 뒤 `finally` 에서 요청한 코드로 끝냈다.
 */
export function makeShutdown(
  steps: readonly ShutdownStep[],
  exit: (code: number) => void,
  deadlineMs: number = SHUTDOWN_DEADLINE_MS,
): (code: number) => Promise<void> {
  let running: Promise<void> | null = null;
  return (code) => {
    if (running !== null) {
      return running;
    }
    running = (async () => {
      // 보통 타이머(unref 하지 않는다 — 이 타이머가 끝내기를 맡는다)
      const deadline = setTimeout(() => {
        log.warn(`정리가 ${Math.round(deadlineMs / 1000)}초 안에 끝나지 않아 그대로 끝냅니다`);
        exit(code);
      }, deadlineMs);
      try {
        for (const step of steps) {
          try {
            await step.run();
          } catch (e) {
            log.error(`끄는 중 ${step.name} 정리 실패: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } finally {
        clearTimeout(deadline);
        exit(code);
      }
    })();
    return running;
  };
}
