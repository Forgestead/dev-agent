import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { researchRoutes } from '../src/http/research-routes.ts';
import { EVENT_BASE } from '../src/research/job.ts';
import { result } from './support/issue-harness.ts';
import { DOC, png, type ResearchHarness, researchHarness } from './support/research-harness.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

let h: ResearchHarness;
let handler: Handler;

afterEach(() => {
  h?.close();
});

function setup(env: Record<string, string> = {}): void {
  h = researchHarness({ env });
  handler = createHandler(config, { routes: [researchRoutes(h.service)] });
}

async function get(path: string): Promise<Response> {
  return handler(new Request(BASE + path));
}

async function post(path: string, form?: Record<string, string>): Promise<{ status: number; body: any }> {
  const init: RequestInit = { method: 'POST' };
  if (form !== undefined) {
    init.body = new URLSearchParams(form).toString();
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  }
  const res = await handler(new Request(BASE + path, init));
  return { status: res.status, body: await res.json() };
}

async function upload(data: Uint8Array, headers: Record<string, string> = {}): Promise<any> {
  const res = await handler(
    new Request(`${BASE}/api/research/attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...headers },
      body: data,
    }),
  );
  return res.json();
}

describe('질의 화면 API', () => {
  test('접수(폼): 쉼표 구분 프로젝트·첨부, 화면 접수는 알리지 않는다', async () => {
    setup();
    h.agent.script.push(result(DOC));
    const att = await upload(png());
    expect(att.ok).toBe(true);
    const r = await post('/api/research', {
      question: '목록',
      projects: ' batch , ',
      model: 'sonnet',
      effort: 'low',
      verify: 'false',
      kind: 'issue',
      attachments: att.name,
    });
    expect(r).toEqual({ status: 200, body: { ok: true, id: 1, rootId: 1, result: '#1 접수' } });
    const j = h.job(1);
    expect([j.projects, j.model, j.effort, j.verify, j.kind, j.notify, j.requester, j.attachments]).toEqual([
      'acme/batch',
      'sonnet',
      'low',
      false,
      'issue',
      false,
      'dashboard',
      '1.png',
    ]);
    await h.settle();

    // 후속 질문: 검증 값을 주지 않으면 첫 질문의 값
    h.agent.script.push(result(DOC));
    expect((await post('/api/research', { question: '이어서', parentId: '1', attachments: '' })).body).toEqual({
      ok: true,
      id: 2,
      rootId: 1,
      result: '#2 접수',
    });
    expect(h.job(2).verify).toBe(false);
    await h.settle();
  });

  test('받을 수 없는 입력은 ok=false 와 이유, 빠진 필수 값·잘못된 숫자는 400', async () => {
    setup();
    expect((await post('/api/research', { question: '목록', projects: 'other/repo' })).body).toEqual({
      ok: false,
      result: "'other/repo' 는 대상 프로젝트가 아닙니다. 관리 페이지 '대상 프로젝트' 에 먼저 등록하세요: [acme/batch]",
    });
    expect((await post('/api/research', { question: '목록', projects: 'batch', verify: 'maybe' })).status).toBe(400);
    expect((await post('/api/research', { projects: 'batch' })).status).toBe(400);
    expect((await post('/api/research', { question: '목록', parentId: 'x' })).status).toBe(400);
  });

  test('현황·선택지', async () => {
    setup();
    h.agent.script.push(result(DOC));
    await post('/api/research', { question: '목록', projects: 'batch' });
    await h.settle();
    const overview = (await (await get('/api/research?limit=100')).json()) as any;
    expect(overview.threads.map((t: any) => [t.id, t.state])).toEqual([[1, 'DONE']]);
    expect(overview).toMatchObject({ enabled: true, runningId: null, limited: false, limitUntil: null });
    const options = (await (await get('/api/research/options')).json()) as any;
    expect(options).toMatchObject({ enabled: true, projects: ['acme/batch'], defaultModel: 'opus' });
  });

  test('브랜치: 목록, 실패하면 이유와 빈 목록', async () => {
    setup();
    h.github.branchNames.set('acme/batch', ['develop', 'main']);
    expect(await (await get('/api/research/branches?project=batch')).json()).toEqual({
      project: 'acme/batch',
      defaultBranch: 'main',
      branches: ['main', 'develop'],
    });
    expect(await (await get('/api/research/branches?project=batch&q=dev')).json()).toMatchObject({ branches: ['develop'] });
    h.github.failing.set('branches', new Error('GitHub API 500'));
    expect(await (await get('/api/research/branches?project=batch')).json()).toEqual({ error: 'GitHub API 500', branches: [] });
    expect(await (await get('/api/research/branches?project=nope')).json()).toMatchObject({ branches: [] });
    expect((await get('/api/research/branches')).status).toBe(400);
  });

  test('스레드: 항목과 이벤트, 없으면 404', async () => {
    setup();
    h.agent.script.push(result(DOC));
    await post('/api/research', { question: '목록', projects: 'batch' });
    await h.settle();
    const t = (await (await get('/api/research/1?afterId=0&limit=3000')).json()) as any;
    expect(t.rootId).toBe(1);
    expect(t.items[0]).toMatchObject({ id: 1, state: 'DONE', resultMd: DOC, active: false });
    expect(typeof t.items[0].createdAt).toBe('string');
    expect(t.eventIds).toEqual([EVENT_BASE + 1]);
    expect(t.events.length).toBeGreaterThan(3);
    expect((await get('/api/research/99')).status).toBe(404);
    expect((await get('/api/research/abc')).status).toBe(400);
  });

  test('첨부: 이미지가 아니거나 크면 거부, 올린 그림은 안전한 머리줄로 내준다', async () => {
    setup();
    expect(await upload(new TextEncoder().encode('<svg onload=alert(1)>'))).toEqual({
      ok: false,
      result: '이미지 파일만 첨부할 수 있습니다(PNG · JPG · GIF · WebP).',
    });
    expect(await upload(new Uint8Array(0))).toEqual({ ok: false, result: '빈 파일입니다.' });
    expect(await upload(png(10 * 1024 * 1024 + 1))).toEqual({ ok: false, result: '이미지가 너무 큽니다(10MB 이내).' });

    h.agent.script.push(result(DOC));
    const att = await upload(png());
    await post('/api/research', { question: '이 화면', projects: 'batch', attachments: att.name });
    const res = await get('/api/research/1/attach/1.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('private, max-age=86400');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await res.arrayBuffer()).byteLength).toBe(32);
    expect((await get('/api/research/1/attach/2.png')).status).toBe(404);
    expect((await get('/api/research/1/attach/..%2F..%2Fsecret.png')).status).toBe(404);
    await h.settle();
  });

  test('중단·내려받기', async () => {
    setup();
    h.usage.limited = true; // 대기열에 머물게
    await post('/api/research', { question: '목록', projects: 'batch' });
    expect((await post('/api/research/1/abort')).body).toEqual({ result: '#1 중단 요청을 접수했습니다.' });
    expect((await get('/api/research/1/download')).status).toBe(404); // 결과 없음

    h.usage.limited = false;
    h.agent.script.push(result(DOC, { turns: 4 }));
    await post('/api/research', { question: '두 번째', projects: 'batch' });
    await h.settle();
    const res = await get('/api/research/2/download');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="research-2.md"');
    expect(res.headers.get('content-type')).toBe('text/markdown;charset=UTF-8');
    expect(await res.text()).toBe(`${DOC}\n\n---\n질문: 두 번째\n프로젝트: acme/batch\n모델: opus/high · 4턴\n`);
  });

  test('상태를 바꾸는 요청은 다른 사이트에서 부를 수 없다', async () => {
    setup();
    const res = await handler(
      new Request(`${BASE}/api/research`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'question=x&projects=batch',
      }),
    );
    expect(res.status).toBe(403);
    expect(h.jobs.findRoots(10)).toHaveLength(0);
  });
});
