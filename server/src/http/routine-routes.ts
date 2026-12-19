import { Params } from '@forgestead/agent-core/http/params.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import type { Hono } from 'hono';

import type { ActionResult } from '../api/common.ts';
import type { RoutineList } from '../api/lists.ts';
import type { RoutineRunResult } from '../api/research.ts';
import { dayList, DAYS, nextRun, projectList } from '../routine/routine.ts';
import type { RoutineService } from '../routine/routine-service.ts';

/**
 * 루틴(예약 질의) 등록·수정·삭제·즉시 실행. 화면은 질의 탭의 「루틴」 패널. 경로·요청·응답은 Java `RoutineController` 와 같다.
 */
export function routineRoutes(service: RoutineService, now: () => number = Date.now): (app: Hono) => void {
  return (app) => {
    app.get('/api/routines', (c) => {
      const at = new Date(now());
      return c.json({
        days: DAYS,
        routines: service.list().map((r) => {
          const next = nextRun(r, at);
          return {
            id: r.id,
            name: r.name,
            question: r.question,
            projects: projectList(r.projects),
            model: r.model,
            effort: r.effort,
            verify: r.verify,
            days: dayList(r.days),
            runAt: r.runAt,
            notify: r.notify,
            enabled: r.enabled,
            lastRunAt: r.lastRunAt?.toISOString() ?? null,
            lastJobId: r.lastJobId,
            nextRunAt: next?.toISOString() ?? null,
          };
        }),
      } satisfies RoutineList);
    });

    /** 등록(id 없음)·수정. projects·days 는 쉼표 구분. */
    app.post('/api/routines', async (c) => {
      const p = await Params.of(c.req.raw);
      const verify = p.text('verify');
      const id = p.optionalInt('id');
      const input = {
        name: p.required('name'),
        question: p.required('question'),
        projects: p.required('projects'),
        runAt: p.required('runAt'),
        days: p.text('days'),
        model: p.text('model'),
        effort: p.text('effort'),
        verify: verify === null || verify.trim() === '' ? null : p.bool('verify', false),
        notify: p.bool('notify', false),
        enabled: p.bool('enabled', true),
      };
      try {
        const saved = service.save(id, input);
        return c.json({ ok: true, result: `루틴 '${saved.name}' 저장` } satisfies ActionResult);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies ActionResult);
        }
        throw e;
      }
    });

    app.post('/api/routines/delete', async (c) => {
      const id = (await Params.of(c.req.raw)).requiredInt('id');
      const removed = service.delete(id);
      return c.json({ ok: removed, result: removed ? '루틴을 삭제했습니다' : `루틴 #${id} 이 없습니다` } satisfies ActionResult);
    });

    /** 지금 한 번 실행 — 접수된 질의 id 를 돌려준다. */
    app.post('/api/routines/run', async (c) => {
      const id = (await Params.of(c.req.raw)).requiredInt('id');
      try {
        const job = await service.runNow(id);
        return c.json({ ok: true, result: `질의 #${job.id} 로 접수했습니다`, jobId: job.id } satisfies RoutineRunResult);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies RoutineRunResult);
        }
        throw e;
      }
    });
  };
}
