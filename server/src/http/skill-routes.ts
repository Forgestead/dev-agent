import { Params } from '@forgestead/agent-core/http/params.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import type { Hono } from 'hono';

import type { ActionResult } from '../api/common.ts';
import type { SkillList } from '../api/settings.ts';
import { skillView, STAGES } from '../skill/skill.ts';
import type { SkillService } from '../skill/skill-service.ts';

/** 플랫폼 스킬 등록·수정·삭제 API. 경로·요청·응답은 Java `SkillController` 와 같다. 저장 즉시 다음 에이전트 실행부터 반영된다. */
export function skillRoutes(skills: SkillService): (app: Hono) => void {
  return (app) => {
    app.get('/api/skills', (c) => c.json({ stages: STAGES, skills: skills.list().map(skillView) } satisfies SkillList));

    app.post('/api/skills', async (c) => {
      const params = await Params.of(c.req.raw);
      const input = {
        name: params.required('name'),
        description: params.required('description'),
        body: params.required('body'),
        stages: params.text('stages'),
        enabled: params.bool('enabled', true),
      };
      try {
        const name = skills.save(input);
        return c.json({ ok: true, result: `스킬 '${name}' 저장 — 다음 실행부터 반영` } satisfies ActionResult);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies ActionResult);
        }
        throw e;
      }
    });

    /** 지워서 없는 기본 스킬만 다시 넣는다(있는 스킬은 고친 내용 그대로). */
    app.post('/api/skills/defaults', (c) => {
      const n = skills.restoreDefaults();
      return c.json({
        ok: true,
        result: n > 0 ? `기본 스킬 ${n}개를 다시 넣었습니다` : '기본 스킬이 이미 모두 있습니다(고친 내용은 그대로 둡니다)',
      } satisfies ActionResult);
    });

    app.post('/api/skills/delete', async (c) => {
      const name = (await Params.of(c.req.raw)).required('name');
      const removed = skills.delete(name);
      return c.json({ ok: removed, result: removed ? `스킬 '${name}' 삭제` : `'${name}' 스킬이 없습니다` } satisfies ActionResult);
    });
  };
}
