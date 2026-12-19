import { fromPage } from '@forgestead/agent-core/http/access-control.ts';
import { Params, pathId } from '@forgestead/agent-core/http/params.ts';
import { sseResponse } from '@forgestead/agent-core/http/sse.ts';
import type { Hono } from 'hono';

import type { AgentDiff, AgentOverview, AgentSessionDetail, CreateIssueResult, OpenIssueList, StartIssueResult } from '../api/agent.ts';
import type { ActionResult, IssueEventView } from '../api/common.ts';
import type { ProjectList, RepoListResult, ResultText, SetProjectsResult } from '../api/settings.ts';
import type { IssueAgentService } from '../issue/agent-service.ts';
import type { IssueEventBus } from '../issue/event-bus.ts';
import { sessionRef } from '../issue/session.ts';
import { sessionView } from '../issue/session-store.ts';
import type { LimitInfo } from '../usage/usage-log.ts';

export interface IssueRouteDeps {
  readonly service: IssueAgentService;
  readonly events: Pick<IssueEventBus, 'subscribe' | 'subscribers'>;
  readonly usage: { limitInfo(): LimitInfo };
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));

/** 화면 밖(Origin 없는 호출 — 세션이 돌리는 curl 등)에서 온 병합 요청의 답. */
export const MERGE_PAGE_ONLY = '병합은 화면의 「병합」 버튼으로만 합니다.';

/**
 * 이슈 에이전트의 화면 API. 경로·요청·응답은 Java 판(`AgentMonitorController`·`AdminController` 의 이슈 부분)과 같다 —
 * 화면(화면 앱의 에이전트·홈·상단바 — 응답 모양은 `api/agent.ts`)이 부른다. 상태를 바꾸는 요청의 Origin 확인은 `createHandler` 가 라우터 앞에서 한다.
 */
export function issueRoutes(deps: IssueRouteDeps): (app: Hono) => void {
  const { service, events, usage } = deps;
  return (app) => {
    // ── 에이전트 화면(모니터) ─────────────────────────────

    /** 현황 + 최근 세션 목록. */
    app.get('/api/agent/overview', async (c) => {
      const limit = (await Params.of(c.req.raw)).int('limit', 50);
      const actives = service.activeSessions();
      const active = service.activeSession(); // 대표(확인 대기 먼저)
      const next = service.nextSession();
      return c.json({
        enabled: service.enabled(),
        busy: service.isBusy(),
        busyIds: service.busySessionIds(), // 작업 중인 세션(답변 버튼 잠금)
        concurrency: service.concurrency(),
        slotIds: service.slotIds(),
        prIds: service.prIds(),
        prAutomation: service.prAutomationOn(),
        activeIds: actives.map((s) => s.id),
        activeRefs: actives.map(sessionRef),
        running: Object.fromEntries(service.runningInfo()), // 세션 id → {model, effort, stage, startedAt}
        limit: usage.limitInfo(),
        activeId: active?.id ?? null,
        activeState: active?.state ?? null,
        activeRef: active === null ? null : sessionRef(active),
        nextRef: next === null ? null : sessionRef(next),
        subscribers: events.subscribers(),
        sessions: service.enabled() ? service.recentLight(clamp(limit, 1, 200)).map(sessionView) : [],
      } satisfies AgentOverview);
    });

    /** 세션 상세 + 이벤트(afterId 뒤). */
    app.get('/api/agent/sessions/:id', async (c) => {
      const id = pathId(c.req.param('id'));
      const params = await Params.of(c.req.raw);
      const s = service.session(id);
      return c.json({
        session: s === null ? null : sessionView(s),
        events: s === null ? [] : service.events(id, params.int('afterId', 0), params.int('limit', 1000)),
        busy: service.isBusy(),
        running: service.runningInfo().get(id) ?? null,
        // PR 리뷰 기록(최근 순, 최대 20 — 원문까지). 15초 목록에는 싣지 않는다. 이벤트 증분(`afterId`) 응답에도 통째로 싣는다 —
        // 화면이 응답마다 리뷰 목록을 통째로 바꾼다(화면 계약: 비워 보내면 리뷰 절이 사라진다)
        reviews: s === null ? [] : service.reviewsOf(id),
      } satisfies AgentSessionDetail);
    });

    app.get('/api/agent/sessions/:id/events', async (c) => {
      const params = await Params.of(c.req.raw);
      return c.json(
        service.events(pathId(c.req.param('id')), params.int('afterId', 0), params.int('limit', 1000)) satisfies readonly IssueEventView[],
      );
    });

    /** 이벤트 한 건 전체(본문 포함) — 목록은 본문 없이 내려가고 눌렀을 때 조회한다. */
    app.get('/api/agent/events/:id', (c) => c.json(service.event(pathId(c.req.param('id'))) satisfies IssueEventView | null));

    /**
     * 세션의 변경 내용(작업트리 · PR 의 범위 diff · 푸시된 커밋). 없으면 available=false.
     * 범위 diff 면 `head` 에 그 커밋, PR 단계인데 지금 head 를 받지 못했으면 `missing`(다른 커밋의 diff 로 대신하지 않는다).
     */
    app.get('/api/agent/sessions/:id/diff', async (c) => {
      const maxChars = (await Params.of(c.req.raw)).int('maxChars', 200_000);
      const d = await service.diffFor(pathId(c.req.param('id')), clamp(maxChars, 1000, 2_000_000));
      return c.json({ available: d.diff !== null, diff: d.diff ?? '', head: d.head, missing: d.missing } satisfies AgentDiff);
    });

    /** 특정 세션 중단(선분석·대기열 포함). */
    app.post('/api/agent/sessions/:id/abort', async (c) =>
      c.json({ result: await service.abortSession(pathId(c.req.param('id'))) } satisfies ResultText),
    );

    /** 실시간 이벤트(SSE). 모든 세션의 이벤트를 보내고 화면이 sessionId 로 거른다. */
    app.get('/api/agent/stream', () =>
      sseResponse((channel) => {
        const off = events.subscribe((e) => channel.send('event', JSON.stringify(e), String(e.id)));
        channel.send('hello', JSON.stringify({ subscribers: events.subscribers() }));
        return off;
      }),
    );

    // ── 이슈 명령·답변·대상 프로젝트 ─────────────────────────────

    /** 현황: 활성·다음 대기 + 최근 세션. */
    app.get('/api/issues', (c) =>
      c.json({
        enabled: service.enabled(),
        status: service.enabled() ? service.statusText() : 'disabled',
        recent: service.enabled() ? service.recent(20).map(sessionView) : [],
      }),
    );

    /** 이슈 에이전트 명령(메신저 `이슈 …` 와 같다). 예: cmd=상태 / cmd=owner/repo#12 / cmd=중단 */
    app.post('/api/issues-command', async (c) =>
      c.json({ result: await service.command((await Params.of(c.req.raw)).required('cmd')) } satisfies ResultText),
    );

    /** 대상 프로젝트 목록(항목마다 GitHub 조회 결과). */
    app.get('/api/issues-projects', async (c) =>
      c.json({ enabled: service.enabled(), projects: service.enabled() ? await service.projects.projectList() : [] } satisfies ProjectList),
    );

    app.post('/api/issues-projects/add', async (c) =>
      c.json({ result: await service.projects.addProject((await Params.of(c.req.raw)).required('path')) } satisfies ResultText),
    );

    /** 토큰의 내 GitHub 저장소 목록(화면 「GitHub에서 고르기」가 창을 열 때만 부른다). 실패해도 200 에 ok=false + reason. */
    app.get('/api/issues-repos', async (c) =>
      c.json((await service.projects.repoList((await Params.of(c.req.raw)).bool('refresh', false))) satisfies RepoListResult),
    );

    /** 대상 프로젝트를 보낸 묶음(path 여러 개, 0개 허용)으로 한 번에 저장한다. */
    app.post('/api/issues-projects/set', async (c) =>
      c.json((await service.projects.setProjects((await Params.of(c.req.raw)).all('path'))) satisfies SetProjectsResult),
    );

    app.post('/api/issues-projects/remove', async (c) =>
      c.json({ result: await service.projects.removeProject((await Params.of(c.req.raw)).required('path')) } satisfies ResultText),
    );

    /**
     * 확인 대기 중인 세션에 답변을 넣는다(자기 대화에 「진행」·「중단」·피드백을 쓰는 것과 같다).
     * sessionId 가 있으면 그 세션이 대기 중일 때만 적용한다. note 는 「진행」과 함께 보낸 코멘트.
     */
    app.post('/api/issues-reply', async (c) => {
      const params = await Params.of(c.req.raw);
      return c.json({
        result: service.injectReply(params.required('text'), params.optionalInt('sessionId'), params.text('note')),
      } satisfies ResultText);
    });

    /**
     * 병합 대기의 「병합」 버튼. 화면에서 온 요청만 받는다(`fromPage`) — Origin 없는 호출(세션이 돌리는 curl 등)로 병합하지 못하게.
     * 다른 사이트의 Origin 은 `checkAccess` 가 라우터 앞에서 막는다. sha 는 화면이 보여 준 head(전체 40자) — 지금 head 와 다르면 받지 않는다.
     */
    app.post('/api/issues-merge', async (c) => {
      const params = await Params.of(c.req.raw);
      const sessionId = params.requiredInt('sessionId');
      const sha = params.required('sha');
      if (!fromPage(c.req.raw)) {
        return c.json({ ok: false, result: MERGE_PAGE_ONLY } satisfies ActionResult);
      }
      return c.json(service.mergeFromPage(sessionId, sha) satisfies ActionResult);
    });

    /** 대상 프로젝트 또는 내 저장소의 열린 이슈(최근 갱신 순 50건) + 세션 상태. */
    app.get('/api/issues-list', async (c) =>
      c.json((await service.openIssueList((await Params.of(c.req.raw)).required('project'))) satisfies OpenIssueList),
    );

    /** 이슈 목록의 시작·다시 시작. 검사를 모두 통과한 뒤에만 대상 프로젝트에 추가하고 시작한다. */
    app.post('/api/issues-start', async (c) => {
      const params = await Params.of(c.req.raw);
      return c.json((await service.startIssue(params.required('project'), params.requiredInt('number'))) satisfies StartIssueResult);
    });

    /** GitHub 이슈 등록. project 는 대상 프로젝트만. start=true 면 스캔 라벨을 붙이고 바로 큐에 넣는다. */
    app.post('/api/issues-create', async (c) => {
      const params = await Params.of(c.req.raw);
      return c.json(
        (await service.createIssue(
          params.required('project'),
          params.required('title'),
          params.text('description') ?? '',
          params.bool('start', true),
        )) satisfies CreateIssueResult,
      );
    });
  };
}
