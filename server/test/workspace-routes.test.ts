import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import type { AskDecision, RunRequest } from '../src/agent/coding-agent.ts';
import { loadConfig } from '../src/config/config.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { workspaceRoutes } from '../src/http/workspace-routes.ts';
import { ASK, DONE } from '../src/workspace/workspace.ts';
import { result } from './support/issue-harness.ts';
import { type WorkspaceHarness, workspaceHarness } from './support/workspace-harness.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;
const PAGE = { Origin: BASE };

let h: WorkspaceHarness;
let handler: Handler;

afterEach(() => {
  h?.close();
});

function setup(env: Record<string, string> = {}): void {
  h = workspaceHarness({ env });
  handler = createHandler(config, { routes: [workspaceRoutes(h.service)] });
}

async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await handler(new Request(BASE + path));
  return { status: res.status, body: res.status === 404 ? null : await res.json() };
}

async function post(
  path: string,
  form: Record<string, string> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await handler(
    new Request(BASE + path, {
      method: 'POST',
      body: new URLSearchParams(form).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    }),
  );
  return { status: res.status, body: await res.json() };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) {
      return;
    }
    await Bun.sleep(5);
  }
  throw new Error(`기다림 초과: ${what}`);
}

function askOf(req: RunRequest, tool: string, input: Record<string, unknown>): Promise<AskDecision> {
  const p = req.overrides?.access?.permission;
  if (p?.mode !== 'ask') {
    throw new Error('확인 후 실행이 아니다');
  }
  return p.decide(tool, input, { signal: new AbortController().signal, toolUseId: 'tu-1' });
}

describe('작업 공간 화면 API', () => {
  test('등록·요청·대화 조회(Java 와 같은 응답 모양)', async () => {
    setup();
    const dir = h.folder('paper');
    expect(await post('/api/workspaces', { path: dir, mode: ASK })).toEqual({
      status: 200,
      body: { ok: true, id: 1, result: '「paper」 작업 공간을 저장했습니다.' },
    });
    // 수정: id 를 주면 그 작업 공간
    expect((await post('/api/workspaces', { id: '1', name: '논문', path: dir, mode: ASK })).body).toEqual({
      ok: true,
      id: 1,
      result: '「논문」 작업 공간을 저장했습니다.',
    });

    h.agent.script.push(result('봤습니다'));
    expect((await post('/api/workspaces/1/ask', { question: '목차 봐 줘', model: 'haiku' })).body).toEqual({
      ok: true,
      id: 1,
      threadId: 1,
    });
    await h.settle();
    expect(h.agent.requests[0]!.overrides?.model).toBe('haiku');

    h.agent.script.push(result('이어서 봤습니다'));
    expect((await post('/api/workspaces/1/ask', { question: '이어서', threadId: '1' })).body).toEqual({ ok: true, id: 2, threadId: 1 });
    await h.settle();

    const overview = await get('/api/workspaces');
    expect(overview.body.enabled).toBe(true);
    expect(overview.body.workspaces).toHaveLength(1);
    expect((await get('/api/workspaces/1/threads')).body).toMatchObject([{ id: 1, turns: 2, title: '목차 봐 줘', state: DONE }]);
    // 홈 화면 요약은 작업 공간 이름을 함께 준다
    expect((await get('/api/workspaces/recent')).body).toMatchObject([{ id: 1, workspaceId: 1, workspace: '논문' }]);
    expect((await get('/api/workspaces/recent?limit=3')).body).toHaveLength(1);
    const thread = await get('/api/workspaces/threads/1?afterId=0');
    expect(thread.status).toBe(200);
    expect(thread.body.turns.map((t: { answerMd: string }) => t.answerMd)).toEqual(['봤습니다', '이어서 봤습니다']);
    expect((await get('/api/workspaces/threads/99')).status).toBe(404);
  });

  test('받을 수 없는 입력은 ok=false 와 이유, 빠진 필수 값·잘못된 숫자는 400', async () => {
    setup();
    expect((await post('/api/workspaces', { path: 'relative/dir' })).body).toMatchObject({ ok: false });
    expect((await post('/api/workspaces', { path: h.home })).body).toMatchObject({ ok: false });
    expect((await post('/api/workspaces', {})).status).toBe(400);
    expect((await post('/api/workspaces', { id: 'x', path: h.folder('a') })).status).toBe(400);
    expect((await post('/api/workspaces/9/ask', { question: '해 줘' })).body).toEqual({
      ok: false,
      result: '작업 공간을 찾을 수 없습니다: #9',
    });
    expect((await post('/api/workspaces/9/ask', {})).status).toBe(400);
    expect((await post('/api/workspaces/9/delete')).body).toMatchObject({ ok: false });
    expect((await get('/api/workspaces/x/threads')).status).toBe(400);
  });

  test('꺼져 있으면 목록은 꺼짐 안내, 등록·요청은 받지 않는다', async () => {
    setup({ WORKSPACE_ENABLED: 'false' });
    expect((await get('/api/workspaces')).body).toEqual({ enabled: false, reason: '꺼져 있습니다(WORKSPACE_ENABLED=false).' });
    expect((await get('/api/workspaces/recent')).body).toEqual([]);
    expect((await post('/api/workspaces', { path: h.folder('a') })).body).toEqual({
      ok: false,
      result: '작업 공간이 꺼져 있습니다(WORKSPACE_ENABLED=false).',
    });
    expect((await get('/api/workspaces/browse')).status).toBe(400);
  });

  test('확인 후 실행: 허용/거부는 화면에서 온 요청만(Origin 없는 호출은 세션이 스스로 허용하는 것일 수 있다)', async () => {
    setup();
    const w = await h.register('paper', { mode: ASK });
    const answers: AskDecision[] = [];
    h.agent.script.push(async (req) => {
      answers.push(await askOf(req, 'Bash', { command: 'npm test' }));
      return result('끝');
    });
    const t = h.service.submit(w.id, '테스트', null, null);
    await until(() => h.service.thread(t.id, 0)!.pending.length === 1, '확인 대기');
    const id = h.service.thread(t.id, 0)!.pending[0]!.id;

    expect((await post(`/api/workspaces/approvals/${id}`, { allow: 'true' })).body).toEqual({
      ok: false,
      result: '이 화면에서만 요청할 수 있습니다.',
    });
    expect((await post(`/api/workspaces/approvals/${id}`, {}, PAGE)).status).toBe(400);
    expect(h.service.thread(t.id, 0)!.pending).toHaveLength(1);

    expect((await post(`/api/workspaces/approvals/${id}`, { allow: 'false', message: '나중에' }, PAGE)).body).toEqual({
      ok: true,
      result: '거부했습니다.',
    });
    await h.settle();
    expect(answers).toEqual([{ allow: false, message: '나중에' }]);
    expect((await post(`/api/workspaces/approvals/${id}`, { allow: 'true' }, PAGE)).body).toEqual({
      ok: false,
      result: '이미 처리되었거나 끝난 확인입니다.',
    });
  });

  test('되돌리기는 화면에서 온 요청만, 차례의 변경분은 400 으로 이유를 준다', async () => {
    setup();
    const w = await h.register('paper');
    writeFileSync(join(w.path, 'a.md'), 'old');
    h.agent.script.push((req) => {
      // 길이를 다르게 쓴다: 같은 길이로 같은 밀리초 안에 바꾸면 스냅샷(수정 시각·크기)이 변경을 못 본다(빠른 CI 에서 실측)
      writeFileSync(join(req.cwd, 'a.md'), 'new text');
      return Promise.resolve(result('고쳤습니다'));
    });
    const t = h.service.submit(w.id, '고쳐 줘', null, null);
    await h.settle();

    expect((await get(`/api/workspaces/turns/${t.id}/diff?path=a.md`)).body).toMatchObject({ path: 'a.md', turn: t.id, kind: 'M' });
    const missing = await get(`/api/workspaces/turns/${t.id}/diff?path=nope.md`);
    expect(missing.status).toBe(400);
    expect(typeof missing.body.error).toBe('string');
    expect((await get(`/api/workspaces/turns/${t.id}/diff`)).status).toBe(400);

    expect((await post(`/api/workspaces/turns/${t.id}/revert`)).body).toEqual({ ok: false, result: '이 화면에서만 요청할 수 있습니다.' });
    expect(readFileSync(join(w.path, 'a.md'), 'utf8')).toBe('new text');
    expect((await post(`/api/workspaces/turns/${t.id}/revert`, {}, PAGE)).body).toEqual({
      ok: true,
      result: '파일 1개를 요청 전 상태로 되돌렸습니다.',
    });
    expect(readFileSync(join(w.path, 'a.md'), 'utf8')).toBe('old');
    expect((await post(`/api/workspaces/turns/999/revert`, {}, PAGE)).body).toMatchObject({ ok: false });
  });

  test('폴더 보기: 목록·파일·찾기·그림(svg 는 내보내지 않는다), 루트 밖은 400', async () => {
    setup();
    const w = await h.register('paper');
    mkdirSync(join(w.path, 'docs'));
    writeFileSync(join(w.path, 'docs', 'a.md'), '# 제목');
    writeFileSync(join(w.path, 'fig.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
    writeFileSync(join(w.path, 'fig.svg'), '<svg onload="alert(1)"/>');

    const tree = await get('/api/workspaces/1/tree');
    expect(tree.status).toBe(200);
    expect(JSON.stringify(tree.body)).toContain('docs');
    const file = await get('/api/workspaces/1/file?path=docs/a.md');
    expect(file.body).toMatchObject({ path: 'docs/a.md', text: '# 제목' });
    expect((await get(`/api/workspaces/1/file?path=docs/a.md&ifMtime=${file.body.mtime}`)).body).toMatchObject({ unchanged: true });
    expect((await get('/api/workspaces/1/file?path=../../etc/passwd')).status).toBe(400);
    expect((await get('/api/workspaces/1/file')).status).toBe(400);
    expect((await get('/api/workspaces/1/names')).body.files).toEqual(expect.arrayContaining(['docs/a.md', 'fig.png']));
    expect((await get('/api/workspaces/9/tree')).body).toEqual({ error: '작업 공간을 찾을 수 없습니다: #9' });

    const raw = await handler(new Request(`${BASE}/api/workspaces/1/raw?path=fig.png`));
    expect(raw.status).toBe(200);
    expect([raw.headers.get('content-type'), raw.headers.get('x-content-type-options'), raw.headers.get('cache-control')]).toEqual([
      'image/png',
      'nosniff',
      'no-cache',
    ]);
    expect(new Uint8Array(await raw.arrayBuffer())).toHaveLength(10);
    expect((await handler(new Request(`${BASE}/api/workspaces/1/raw?path=fig.svg`))).status).toBe(404);
    expect((await handler(new Request(`${BASE}/api/workspaces/1/raw?path=../x.png`))).status).toBe(404);
  });

  test('중단·등록 해제', async () => {
    setup();
    const w = await h.register('paper');
    h.agent.script.push(result('끝'));
    const t = h.service.submit(w.id, '해 줘', null, null);
    await h.settle();
    expect((await post(`/api/workspaces/turns/${t.id}/abort`)).body).toMatchObject({ ok: true });

    expect((await post('/api/workspaces/1/delete')).body).toMatchObject({ ok: true });
    expect(h.store.findWorkspace(1)).toBeNull();
    expect(existsSync(w.path)).toBe(true);
  });

  test('폴더 찾아보기', async () => {
    setup();
    h.folder('a');
    const r = await get(`/api/workspaces/browse?dir=${encodeURIComponent(join(h.root, 'folders'))}`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain('"a"');
  });
});
