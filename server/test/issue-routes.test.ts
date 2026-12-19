import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { issueRoutes } from '../src/http/issue-routes.ts';
import { ciRun, DESIGN, type Harness, harness, issue, result, SHA1, SUMMARY } from './support/issue-harness.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;
const LIMIT = { active: false, until: null, untilText: null, lastHitAt: null, message: null };

let open: Harness[] = [];
afterEach(() => {
  for (const h of open) {
    h.close();
  }
  open = [];
});

function setup(env: Record<string, string> = {}): { h: Harness; handler: Handler } {
  const h = harness({ env });
  h.github.add('acme/shop', [issue(1)]);
  open.push(h);
  const handler = createHandler(config, {
    routes: [issueRoutes({ service: h.service, events: h.events, usage: { limitInfo: () => LIMIT } })],
  });
  return { h, handler };
}

async function get(handler: Handler, path: string): Promise<{ status: number; body: any }> {
  const res = await handler(new Request(BASE + path));
  return { status: res.status, body: await res.json() };
}

async function post(
  handler: Handler,
  path: string,
  form?: Record<string, string | string[]>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const init: RequestInit = { method: 'POST', headers };
  if (form !== undefined) {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
      for (const v of Array.isArray(value) ? value : [value]) {
        body.append(key, v);
      }
    }
    init.body = body.toString();
    init.headers = { ...headers, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' };
  }
  const res = await handler(new Request(BASE + path, init));
  return { status: res.status, body: await res.json() };
}

async function toDesignWait(h: Harness): Promise<void> {
  h.agent.script.push(result(DESIGN));
  await h.service.scan();
  await h.settle();
}

describe('에이전트 화면 API', () => {
  test('현황: 화면이 쓰는 항목을 모두 돌려준다', async () => {
    const { h, handler } = setup();
    await toDesignWait(h);
    h.agent.running.set('agent-session-1', { model: 'opus', effort: 'high', stage: 'ANALYZE', startedAt: 1000 });
    const { status, body } = await get(handler, '/api/agent/overview');
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual([
      'enabled',
      'busy',
      'busyIds',
      'concurrency',
      'slotIds',
      'prIds',
      'prAutomation',
      'activeIds',
      'activeRefs',
      'running',
      'limit',
      'activeId',
      'activeState',
      'activeRef',
      'nextRef',
      'subscribers',
      'sessions',
    ]);
    expect(body).toMatchObject({
      enabled: true,
      busy: false,
      busyIds: [],
      concurrency: 1,
      slotIds: [1],
      prIds: [],
      prAutomation: false,
      activeIds: [1],
      activeRefs: ['acme/shop#1'],
      running: { 1: { model: 'opus', effort: 'high', stage: 'ANALYZE', startedAt: 1000 } },
      limit: LIMIT,
      activeId: 1,
      activeState: 'DESIGN_WAIT',
      activeRef: 'acme/shop#1',
      nextRef: null,
      subscribers: 0,
    });
    expect(body.sessions).toHaveLength(1);
    const s = body.sessions[0];
    expect(s).toMatchObject({
      id: 1,
      projectPath: 'acme/shop',
      issueNumber: 1,
      issueTitle: '이슈 1',
      state: 'DESIGN_WAIT',
      waiting: true,
      active: true,
    });
    expect(s.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(s.designText ?? null).toBeNull(); // 목록에는 긴 본문을 싣지 않는다
  });

  test('현황: 꺼져 있으면 빈 목록', async () => {
    const { handler } = setup({ ISSUE_ENABLED: 'false' });
    const { body } = await get(handler, '/api/agent/overview?limit=5');
    expect(body).toMatchObject({
      enabled: false,
      activeIds: [],
      running: {},
      activeId: null,
      activeState: null,
      activeRef: null,
      nextRef: null,
      sessions: [],
    });
    expect((await get(handler, '/api/issues')).body).toEqual({ enabled: false, status: 'disabled', recent: [] });
    expect((await get(handler, '/api/issues-projects')).body).toEqual({ enabled: false, projects: [] });
  });

  test('세션 상세와 이벤트', async () => {
    const { h, handler } = setup();
    await toDesignWait(h);
    const detail = (await get(handler, '/api/agent/sessions/1')).body;
    expect(Object.keys(detail)).toEqual(['session', 'events', 'busy', 'running', 'reviews']);
    expect(detail.session).toMatchObject({ id: 1, state: 'DESIGN_WAIT', designText: DESIGN, workType: 'fix' });
    expect(detail.running).toBeNull();
    expect(detail.events.length).toBeGreaterThan(4);
    const first = detail.events[0];
    expect(Object.keys(first).sort()).toEqual(['createdAt', 'detail', 'hasDetail', 'id', 'kind', 'message', 'sessionId']);
    // 목록에는 본문이 없고 한 건 조회에 있다
    const withDetail = detail.events.find((e: any) => e.hasDetail);
    expect(withDetail.detail).toBeNull();
    const one = (await get(handler, `/api/agent/events/${withDetail.id}`)).body;
    expect(one.detail).not.toBeNull();
    expect((await get(handler, '/api/agent/events/999999')).body).toBeNull();

    const lastId = detail.events.at(-1).id;
    expect((await get(handler, `/api/agent/sessions/1/events?afterId=${lastId}`)).body).toEqual([]);
    expect((await get(handler, '/api/agent/sessions/1/events?limit=2')).body).toHaveLength(2);
    expect((await get(handler, `/api/agent/sessions/1?afterId=${lastId}`)).body.events).toEqual([]);

    // 없는 세션
    expect((await get(handler, '/api/agent/sessions/99')).body).toEqual({
      session: null,
      events: [],
      busy: false,
      running: null,
      reviews: [],
    });
    expect((await get(handler, '/api/agent/sessions/abc')).status).toBe(400);
    expect((await get(handler, '/api/agent/sessions/1?limit=x')).body).toEqual({ ok: false, result: '정수가 아닙니다: limit' });
  });

  test('세션 상세의 PR 리뷰 기록: 최근 순, 지적·원문까지 — 다른 세션의 것은 싣지 않고 목록(overview)에는 없다', async () => {
    const { h, handler } = setup();
    await toDesignWait(h);
    expect((await get(handler, '/api/agent/sessions/1')).body.reviews).toEqual([]);
    const head = 'a'.repeat(40);
    const finding = {
      source: 'code-review' as const,
      file: 'A.java',
      line: 10,
      severity: 'important' as const,
      summary: '널 확인 누락',
      scenario: 'user 가 null',
      inRange: true,
      disposition: 'fix' as const,
    };
    const row = {
      sessionId: 1,
      headSha: head,
      baseSha: 'b'.repeat(40),
      patchId: null,
      engine: 'code-review' as const,
      level: 'low',
      ranOk: true,
      why: null,
    };
    h.reviews.insert({ ...row, round: 1, raw: 'A.java:10 — important — 널 확인 누락', findings: [finding], verdict: 'fail' });
    h.reviews.insert({ ...row, round: 2, headSha: 'c'.repeat(40), raw: '(none)', findings: [], verdict: 'pass' });
    h.reviews.insert({ ...row, sessionId: 2, round: 1, raw: null, findings: [], verdict: 'pass' });
    const reviews = (await get(handler, '/api/agent/sessions/1')).body.reviews;
    expect(reviews.map((r: any) => [r.round, r.verdict, r.headSha.slice(0, 1)])).toEqual([
      [2, 'pass', 'c'],
      [1, 'fail', 'a'],
    ]);
    expect(Object.keys(reviews[1]).sort()).toEqual([
      'createdAt',
      'denials',
      'engine',
      'findings',
      'headSha',
      'id',
      'level',
      'ranOk',
      'raw',
      'rebuttal',
      'round',
      'verdict',
      'why',
    ]);
    expect(reviews[1]).toMatchObject({
      engine: 'code-review',
      level: 'low',
      ranOk: true,
      why: null,
      raw: 'A.java:10 — important — 널 확인 누락',
      rebuttal: null,
      findings: [finding],
    });
    // 이벤트 증분 조회(afterId)에도 리뷰 기록은 통째로 실린다 — 화면이 응답마다 리뷰 목록을 통째로 바꾼다(화면 계약)
    const lastId = (await get(handler, '/api/agent/sessions/1')).body.events.at(-1).id;
    const delta = (await get(handler, `/api/agent/sessions/1?afterId=${lastId}&limit=1`)).body;
    expect(delta.events).toEqual([]);
    expect(delta.reviews.map((r: any) => r.round)).toEqual([2, 1]);
    // 상한 20행
    for (let round = 3; round <= 25; round++) {
      h.reviews.insert({ ...row, round, raw: null, findings: [], verdict: 'pass' });
    }
    const many = (await get(handler, '/api/agent/sessions/1')).body.reviews;
    expect(many).toHaveLength(20);
    expect(many[0].round).toBe(25);
    const overview = (await get(handler, '/api/agent/overview')).body;
    expect(JSON.stringify(overview)).not.toContain('널 확인 누락');
    expect(overview.sessions[0].reviewFixRounds).toBe(0);
  });

  test('변경 내용과 중단', async () => {
    const { h, handler } = setup();
    await toDesignWait(h);
    expect((await get(handler, '/api/agent/sessions/1/diff')).body).toEqual({ available: false, diff: '', head: null, missing: false });
    h.agent.script.push(result(SUMMARY), result('## 판정\nPASS'));
    h.service.deliverReply('진행');
    await h.settle();
    expect((await get(handler, '/api/agent/sessions/1/diff?maxChars=10')).body).toEqual({
      available: true,
      diff: h.git.diffText,
      head: null,
      missing: false,
    });
    expect(h.git.calls.at(-1)).toBe('diff 1000'); // 너무 작은 값은 1000 으로

    expect((await post(handler, '/api/agent/sessions/1/abort')).body).toEqual({ result: 'acme/shop#1 중단 요청을 접수했습니다.' });
    await h.settle();
    expect(h.session(1).state).toBe('ABORTED');
    expect((await post(handler, '/api/agent/sessions/9/abort')).body).toEqual({ result: '세션을 찾을 수 없습니다.' });
  });

  test('실시간 이벤트: hello 뒤에 이벤트가 id 와 함께 온다', async () => {
    const { h, handler } = setup();
    const res = await handler(new Request(`${BASE}/api/agent/stream`));
    expect(res.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const read = async () => decoder.decode((await reader.read()).value);
    expect(await read()).toBe('event: hello\ndata: {"subscribers":1}\n\n');
    expect(h.events.subscribers()).toBe(1);

    const emitted = h.events.emit(7, 'INFO', '안녕', '본문');
    const chunk = await read();
    expect(chunk.startsWith(`event: event\nid: ${emitted.id}\ndata: `)).toBe(true);
    const sent = JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6));
    expect(sent).toMatchObject({ id: emitted.id, sessionId: 7, kind: 'INFO', message: '안녕' });

    await reader.cancel();
    expect(h.events.subscribers()).toBe(0);
  });
});

describe('이슈 명령·답변 API', () => {
  test('현황·명령·답변', async () => {
    const { h, handler } = setup();
    expect((await get(handler, '/api/issues')).body).toEqual({
      enabled: true,
      status: '진행 중인 이슈: 없음 (동시 1건)\n다음 대기: 없음',
      recent: [],
    });

    h.agent.script.push(result(DESIGN));
    expect((await post(handler, `/api/issues-command?cmd=${encodeURIComponent('스캔')}`)).body).toEqual({
      result: '이슈 스캔 완료 — 1건 큐 추가.',
    });
    await h.settle();
    const issues = (await get(handler, '/api/issues')).body;
    expect(issues.status).toStartWith('진행 중 1/1건\n• acme/shop#1');
    expect(issues.recent[0]).toMatchObject({ id: 1, state: 'DESIGN_WAIT', designText: DESIGN });
    expect((await post(handler, '/api/issues-command')).status).toBe(400);

    // 긴 피드백은 폼 본문으로 온다
    h.agent.script.push(result(DESIGN));
    const reply = await post(handler, '/api/issues-reply', { text: '캐시도 고려해 줘', sessionId: '1' });
    expect(reply.body).toEqual({ result: 'acme/shop#1 에 답변을 전달했습니다: 캐시도 고려해 줘' });
    await h.settle();
    expect(h.session(1).feedbackRounds).toBe(1);

    // 「진행」+ 코멘트
    h.agent.script.push(result(SUMMARY), result('## 판정\nPASS'));
    expect((await post(handler, '/api/issues-reply', { text: '진행', sessionId: '1', note: '로그도' })).body.result).toBe(
      'acme/shop#1 에 답변을 전달했습니다: 진행 + 코멘트: 로그도',
    );
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');

    expect((await post(handler, '/api/issues-reply', { text: '진행', sessionId: '42' })).body.result).toBe(
      '세션 42 은(는) 진행 중이 아닙니다. 화면을 새로고침해 주세요.',
    );
    expect((await post(handler, '/api/issues-reply', { sessionId: '1' })).body).toEqual({ ok: false, result: '필수 값이 없습니다: text' });
    expect((await post(handler, '/api/issues-reply', { text: '진행', sessionId: 'x' })).status).toBe(400);
  });

  test('대상 프로젝트: 목록·추가·삭제·묶음 저장·내 저장소', async () => {
    const { h, handler } = setup();
    h.github.add('acme/lib');
    h.github.ownRepoList = {
      repos: [
        {
          path: 'acme/lib',
          defaultBranch: 'main',
          isPrivate: false,
          archived: false,
          fork: false,
          updatedAt: '2026-11-01T00:00:00Z',
          webUrl: 'https://github.com/acme/lib',
        },
      ],
      truncated: false,
    };
    const list = (await get(handler, '/api/issues-projects')).body;
    expect(list.enabled).toBe(true);
    expect(list.projects.map((p: any) => p.path)).toEqual(['acme/shop']);

    const added = await post(handler, '/api/issues-projects/add?path=acme/lib');
    expect(added.body.result).toContain('acme/lib');
    await h.settle();
    expect(h.projects.projects()).toEqual(['acme/shop', 'acme/lib']);

    const removed = await post(handler, '/api/issues-projects/remove', { path: 'acme/lib' });
    expect(removed.body.result).toContain('acme/lib');
    expect(h.projects.projects()).toEqual(['acme/shop']);

    const set = await post(handler, '/api/issues-projects/set', { path: ['acme/shop', 'acme/lib'] });
    expect(set.body.ok).toBe(true);
    await h.settle();
    expect(h.projects.projects()).toEqual(['acme/shop', 'acme/lib']);

    const repos = (await get(handler, '/api/issues-repos?refresh=true')).body;
    expect(repos.ok).toBe(true);
    expect(repos.repos.map((r: any) => r.path)).toEqual(['acme/lib']);
    expect((await get(handler, '/api/issues-repos?refresh=maybe')).status).toBe(400);
    expect((await post(handler, '/api/issues-projects/add')).status).toBe(400);
  });

  test('이슈 목록·시작·등록', async () => {
    const { h, handler } = setup();
    const list = (await get(handler, '/api/issues-list?project=acme/shop')).body;
    expect(list).toMatchObject({ ok: true, project: 'acme/shop', target: true, label: 'ai-fix' });
    expect(list.issues).toEqual([
      { iid: 1, title: '이슈 1', labels: ['ai-fix'], author: 'me', webUrl: 'https://github.com/acme/shop/issues/1' },
    ]);
    expect((await get(handler, '/api/issues-list')).status).toBe(400);

    h.agent.script.push(result(DESIGN));
    const started = (await post(handler, '/api/issues-start', { project: 'acme/shop', number: '1' })).body;
    expect(started).toEqual({
      ok: true,
      added: false,
      result: 'acme/shop#1 (이슈 1) 를 큐에 넣었습니다. 곧 분석을 시작합니다.',
      ref: 'acme/shop#1',
    });
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect((await post(handler, '/api/issues-start', { project: 'acme/shop', number: '일' })).status).toBe(400);
    expect((await post(handler, '/api/issues-start', { project: 'acme/shop' })).status).toBe(400);

    const created = (await post(handler, '/api/issues-create', { project: 'acme/shop', title: '문서 오타', start: 'false' })).body;
    expect(created).toMatchObject({ ok: true, ref: 'acme/shop#101' });
    expect(h.github.created[0]).toEqual({ repo: 'acme/shop', title: '문서 오타', description: '', labels: null });
    // start 를 주지 않으면 바로 시작(라벨을 붙인다)
    await post(handler, '/api/issues-create', { project: 'acme/shop', title: '둘째', description: '본문' });
    expect(h.github.created[1]).toEqual({ repo: 'acme/shop', title: '둘째', description: '본문', labels: 'ai-fix' });
    await h.settle();
  });

  test('병합 버튼(/api/issues-merge): 화면에서 온 요청만, 보여 준 head 일 때만', async () => {
    const { h, handler } = setup();
    h.automation.setPrAutomation(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), result('## 판정\nPASS'));
    h.service.injectReply('진행', 1);
    await h.settle();
    h.service.injectReply('진행', 1); // 푸시 → PR → CI_WAIT
    await h.settle();
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.service.checkPrs();
    await h.settle();
    expect(h.session(1).state).toBe('MERGE_WAIT');

    // Diff: 지금 head 의 범위 diff 와 그 커밋. 그 커밋을 받지 못했으면 다른 diff 로 대신하지 않고 missing
    expect((await get(handler, '/api/agent/sessions/1/diff')).body).toEqual({
      available: true,
      diff: `range develop...abc1234\n${h.git.diffText}`,
      head: SHA1,
      missing: false,
    });
    h.git.failing.set('rangeDiff', new Error('fatal: bad object'));
    expect((await get(handler, '/api/agent/sessions/1/diff')).body).toEqual({ available: false, diff: '', head: SHA1, missing: true });
    h.git.failing.delete('rangeDiff');
    // 입력칸의 「진행」은 전달하지 않는다(「전달했습니다」가 없다 — 화면이 성공으로 읽지 않는다)
    expect((await post(handler, '/api/issues-reply', { text: '진행', sessionId: '1' })).body).toEqual({
      result: '병합 대기에서는 「병합」 버튼 또는 피드백만 받습니다 — 고치게 하려면 내용을 적어 주세요.',
    });

    const form = { sessionId: '1', sha: SHA1 };
    // Origin 없는 호출(세션이 돌리는 curl 등)은 받지 않는다
    expect(await post(handler, '/api/issues-merge', form)).toEqual({
      status: 200,
      body: { ok: false, result: '병합은 화면의 「병합」 버튼으로만 합니다.' },
    });
    // 화면이 보여 준 head 가 지금 head 가 아니면 받지 않는다
    expect((await post(handler, '/api/issues-merge', { ...form, sha: 'd'.repeat(40) }, { Origin: BASE })).body).toEqual({
      ok: false,
      result: 'PR head 가 바뀌었습니다(보신 것 ddddddd → 지금 abc1234). 화면을 새로고침해 바뀐 내용을 확인해 주세요.',
    });
    // 다른 사이트는 라우터 앞에서 막힌다
    expect((await post(handler, '/api/issues-merge', form, { Origin: 'https://evil.example' })).status).toBe(403);
    // 빠진 값은 400
    expect((await post(handler, '/api/issues-merge', { sessionId: '1' }, { Origin: BASE })).status).toBe(400);
    await h.settle();
    expect(h.github.merges).toEqual([]);

    expect((await post(handler, '/api/issues-merge', form, { Origin: BASE })).body).toEqual({
      ok: true,
      result: 'acme/shop#1 병합을 시작합니다(abc1234 → develop).',
    });
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
    expect(h.github.merges).toEqual([{ repo: 'acme/shop', number: 1, sha: SHA1, method: 'merge' }]);
  });

  test('다른 사이트에서 온 상태 변경 요청은 라우트에 닿지 않는다', async () => {
    const { h, handler } = setup();
    await toDesignWait(h);
    const res = await post(handler, '/api/issues-reply', { text: '진행', sessionId: '1' }, { Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    // 이 PC 의 화면에서 온 것은 받는다
    h.agent.script.push(result(SUMMARY), result('## 판정\nPASS'));
    const ok = await post(handler, '/api/issues-reply', { text: '진행', sessionId: '1' }, { Origin: BASE });
    expect(ok.status).toBe(200);
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });
});
