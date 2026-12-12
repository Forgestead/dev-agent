import { Params } from '@forgestead/agent-core/http/params.ts';
import { log } from '@forgestead/agent-core/log.ts';
import type { Hono } from 'hono';

/** 감시자(systemd `Restart=on-failure`)가 다시 띄우는 종료 코드. 0 이면 다시 뜨지 않는다. */
export const EXIT_RESTART = 10;
/** 응답이 나간 뒤에 끝내려고 잠깐 기다린다. */
export const EXIT_DELAY_MS = 400;

export interface SystemControl {
  /** 종료 코드 10 으로 끝나면 다시 띄워 주는 감시자가 있는가(`DEV_AGENT_RUN_MODE=systemd`). */
  readonly supervised: boolean;
  /** 작업 중인 세션 수(상태 API 의 busy 와 같다). */
  busy(): number;
  /** 정리(수신 루프·서버·DB)한 뒤 그 코드로 프로세스를 끝낸다 — `main` 이 넘긴다. */
  exit(code: number): void;
}

/**
 * 재시작·종료(Java `SystemController` 의 이 부분과 같은 경로·응답·글). 둘 다 상태를 바꾸는 POST 라 라우터 앞의 접근 보호가
 * Origin 을 본다.
 * - 재시작은 감시자가 있을 때만(직접 실행한 `bun run dev`·실행 파일은 거부 — 다시 띄울 것이 없다). 작업 중인 세션이 있으면
 *   거부하고, `force=true` 면 강행한다(그 세션은 다음 기동에서 실패로 닫힌다).
 * - 종료는 언제나(감시자도 다시 띄우지 않는 코드 0).
 * - 연타해도 종료는 한 번만 시작한다.
 */
export function systemRoutes(control: SystemControl): (app: Hono) => void {
  let exiting = false;
  /** 종료를 한 번만 건다. 이미 걸렸으면 false. */
  const exitLater = (code: number): boolean => {
    if (exiting) {
      return false;
    }
    exiting = true;
    // 보통 타이머(unref 하지 않는다 — 끝낼 때까지 프로세스가 살아 있어야 한다)
    setTimeout(() => control.exit(code), EXIT_DELAY_MS);
    return true;
  };

  return (app) => {
    /** 재시작. 작업 중인 세션이 있으면 거부(force=true 로 강행 — 그 세션은 실패 처리된다). */
    app.post('/api/system/restart', async (c) => {
      const force = (await Params.of(c.req.raw)).bool('force', false);
      if (!control.supervised) {
        return c.json({ ok: false, result: '감시자 없이 실행 중이라 다시 띄울 수 없습니다. 직접 종료 후 시작하세요.' });
      }
      const busy = control.busy();
      if (busy > 0 && !force) {
        return c.json({ ok: false, result: `작업 중인 세션이 ${busy}건 있습니다. 끝난 뒤 다시 시도하세요.` });
      }
      log.info(`화면 요청으로 재시작합니다(작업 중 ${busy}건)`);
      if (!exitLater(EXIT_RESTART)) {
        return c.json({ ok: true, result: '이미 종료 중입니다.' });
      }
      return c.json({ ok: true, result: '재시작합니다. 10초쯤 뒤 화면이 다시 연결됩니다.' });
    });

    /** 종료(감시자도 다시 띄우지 않는다). */
    app.post('/api/system/shutdown', (c) => {
      log.info('요청으로 종료합니다');
      if (!exitLater(0)) {
        return c.json({ ok: true, result: '이미 종료 중입니다.' });
      }
      return c.json({ ok: true, result: '종료합니다.' });
    });
  };
}
