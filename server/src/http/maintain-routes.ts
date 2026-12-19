import { Params, pathId } from '@forgestead/agent-core/http/params.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import type { Hono } from 'hono';

import type { ActionResult } from '../api/common.ts';
import type { MaintainSubmit } from '../api/maintain.ts';
import type { MaintainService } from '../maintain/service.ts';

/**
 * 플랫폼 관리(상단바 렌치 버튼의 채팅 창) API. 경로·요청·응답은 Java `MaintainController` 와 같다.
 * 요청은 플랫폼 소스를 고치는 Claude 세션으로 이어지므로 상태를 바꾸는 호출은 모두 Origin 을 확인한다 — 라우터 앞의 접근 보호가
 * 맡으니(GET 이 아닌 요청은 Origin 이 루프백이거나 허용 목록이어야 한다) 여기서 따로 하지 않는다.
 */
export function maintainRoutes(maintain: MaintainService): (app: Hono) => void {
  return (app) => {
    /** 활성 여부·실행 중인 요청·대화 목록(가볍다). */
    app.get('/api/maintain', async (c) => c.json(maintain.overview((await Params.of(c.req.raw)).int('limit', 30))));

    /** 저장소 상태(브랜치·변경·올리지 않은 커밋). */
    app.get('/api/maintain/status', async (c) => c.json(await maintain.status()));

    /** 대화 상세. afterId 는 활동 로그 증분 조회용. 없으면 404. */
    app.get('/api/maintain/threads/:id', async (c) => {
      const t = maintain.thread(pathId(c.req.param('id')), (await Params.of(c.req.raw)).int('afterId', 0));
      return t === null ? c.body(null, 404) : c.json(t);
    });

    /** 요청 접수. threadId 가 있으면 그 대화에 이어 붙인다. */
    app.post('/api/maintain', async (c) => {
      const params = await Params.of(c.req.raw);
      const question = params.required('question');
      const threadId = params.optionalInt('threadId');
      const model = params.text('model');
      try {
        const t = maintain.submit(question, threadId, model);
        return c.json({ ok: true, id: t.id, threadId: t.threadId } satisfies MaintainSubmit);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies MaintainSubmit);
        }
        throw e;
      }
    });

    app.post('/api/maintain/:id/abort', (c) =>
      c.json({ ok: true, result: maintain.abort(pathId(c.req.param('id'))) } satisfies ActionResult),
    );

    /** 현재 브랜치의 커밋을 origin 으로 올린다(강제 푸시 없음). */
    app.post('/api/maintain/push', async (c) => c.json((await maintain.push()) satisfies ActionResult));
  };
}
