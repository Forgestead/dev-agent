import { Params, pathId } from '@forgestead/agent-core/http/params.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import type { Hono } from 'hono';

import type { AttachResult, ResearchBranches, ResearchSubmitResult } from '../api/research.ts';
import type { ResultText } from '../api/settings.ts';
import { MAX_BYTES, contentType } from '../research/attachments.ts';
import type { ResearchService } from '../research/service.ts';

/** 쉼표로 이은 값을 목록으로(빈 항목 제외). */
function csv(value: string | null): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 질의(리서치) 탭 API. 경로·요청·응답은 Java `ResearchController` 와 같다 — 응답 모양은 화면과 함께 쓰는 `api/research.ts`·`api/lists.ts`.
 * 이벤트 스트림은 에이전트 화면과 같은 `/api/agent/stream`(세션 id = `EVENT_BASE` + 질의 id), 이벤트 본문은 `/api/agent/events/{id}`.
 *
 * 고정 경로(`options`·`branches`·`attach`)를 `/api/research/:id` 보다 먼저 건다.
 */
export function researchRoutes(service: ResearchService): (app: Hono) => void {
  return (app) => {
    app.get('/api/research', async (c) => c.json(service.overview((await Params.of(c.req.raw)).int('limit', 80))));

    app.get('/api/research/options', (c) => c.json(service.options()));

    /** 브랜치 선택용: 프로젝트의 기본 브랜치 + 브랜치 목록. q 로 이름 검색. 실패하면 이유와 빈 목록. */
    app.get('/api/research/branches', async (c) => {
      const params = await Params.of(c.req.raw);
      const project = params.required('project');
      try {
        return c.json((await service.branches(project, params.text('q'))) satisfies ResearchBranches);
      } catch (e) {
        return c.json({ error: messageOf(e), branches: [] } satisfies ResearchBranches);
      }
    });

    /** 질문 접수(폼). projects·attachments 는 쉼표 구분. parentId 가 있으면 후속 질문. kind=issue 면 이슈 초안 형식. */
    app.post('/api/research', async (c) => {
      const params = await Params.of(c.req.raw);
      const question = params.required('question');
      const verify = params.text('verify');
      try {
        const j = await service.submit({
          question,
          projects: csv(params.text('projects')),
          model: params.text('model'),
          effort: params.text('effort'),
          parentId: params.optionalInt('parentId'),
          notify: false,
          requester: 'dashboard',
          verify: verify === null || verify.trim() === '' ? null : params.bool('verify', false),
          kind: params.text('kind'),
          attachments: csv(params.text('attachments')),
        });
        return c.json({ ok: true, id: j.id, rootId: j.rootId, result: `#${j.id} 접수` } satisfies ResearchSubmitResult);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies ResearchSubmitResult);
        }
        throw e;
      }
    });

    /** 질문에 붙일 이미지 한 장 올리기(본문 = 파일 바이트). 돌려준 name 을 접수 때 attachments 로 보낸다. */
    app.post('/api/research/attach', async (c) => {
      // 큰 본문은 읽기 전에 거른다(크기를 알려 준 경우). 알려 주지 않았으면 읽은 뒤 `stage` 가 거른다.
      const declared = Number(c.req.header('content-length') ?? '0');
      if (declared > MAX_BYTES) {
        return c.json({ ok: false, result: `이미지가 너무 큽니다(${MAX_BYTES / (1024 * 1024)}MB 이내).` } satisfies AttachResult);
      }
      try {
        const data = new Uint8Array(await c.req.arrayBuffer());
        return c.json({ name: service.stageAttachment(data), ok: true } satisfies AttachResult);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies AttachResult);
        }
        throw e;
      }
    });

    /** 스레드 상세(어느 항목 id 로 불러도 스레드 전체). afterId 는 이벤트 증분 조회용. 없으면 404. */
    app.get('/api/research/:id', async (c) => {
      const params = await Params.of(c.req.raw);
      const t = service.thread(pathId(c.req.param('id')), params.int('afterId', 0), params.int('limit', 2000));
      return t === null ? c.body(null, 404) : c.json(t);
    });

    /** 질문에 첨부된 이미지 보기. */
    app.get('/api/research/:id/attach/:name', (c) => {
      const name = c.req.param('name');
      const file = service.attachmentFile(pathId(c.req.param('id')), name);
      if (file === null) {
        return c.body(null, 404);
      }
      return new Response(Bun.file(file), {
        headers: {
          'Content-Type': contentType(name),
          'Cache-Control': 'private, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    });

    app.post('/api/research/:id/abort', (c) => c.json({ result: service.abort(pathId(c.req.param('id'))) } satisfies ResultText));

    /** 결과 문서를 .md 파일로 내려받기(항목 1건). */
    app.get('/api/research/:id/download', (c) => {
      const id = pathId(c.req.param('id'));
      const j = service.find(id);
      if (j === null || j.resultMd === null) {
        return c.body(null, 404);
      }
      const body = `${j.resultMd}\n\n---\n질문: ${j.question}\n프로젝트: ${j.projects}\n모델: ${j.model}/${j.effort} · ${j.turns}턴\n`;
      return new Response(body, {
        headers: {
          'Content-Disposition': `attachment; filename="research-${id}.md"`,
          'Content-Type': 'text/markdown;charset=UTF-8',
        },
      });
    });
  };
}
