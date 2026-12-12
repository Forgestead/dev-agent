import { Params } from '@forgestead/agent-core/http/params.ts';
import type { Hono } from 'hono';

import type { DoctorReport } from '../ops/doctor.ts';

/** 설치 점검을 내는 쪽(조립에서는 `ops/doctor.ts` 의 `Doctor`). */
export interface DoctorSource {
  report(refresh: boolean): Promise<DoctorReport>;
}

/**
 * 설정 탭 「시스템」 구획의 「설치 점검」. 경로·응답은 Java `SystemController.doctor` 와 같다:
 * `{status, fail, warn, total, checks: [{key, name, status, detail, hint?}], envFile}`.
 * 결과는 60초 기억하고 `refresh=true` 면 다시 잰다(GitHub 를 켜 두었으면 그 토큰으로 `/user`·저장소를 다시 부른다 — 요청 한도를 쓴다).
 * 응답에는 토큰 값을 싣지 않고, LLM 은 부르지 않는다(코딩 에이전트는 토큰 없는 `selfTest` 만).
 */
export function doctorRoutes(doctor: DoctorSource): (app: Hono) => void {
  return (app) => {
    app.get('/api/system/doctor', async (c) => {
      const refresh = (await Params.of(c.req.raw)).bool('refresh', false);
      return c.json(await doctor.report(refresh));
    });
  };
}
