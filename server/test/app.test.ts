import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { REJECT_BODY } from '@forgestead/agent-core/http/access-control.ts';
import { resolveInside } from '@forgestead/agent-core/http/static.ts';
import { afterAll, describe, expect, test } from 'bun:test';

import { SCREENS } from '../src/api/screens.ts';
import { type AppConfig, loadConfig } from '../src/config/config.ts';
import { createHandler } from '../src/http/app.ts';

const root = mkdtempSync(join(tmpdir(), 'dev-agent-app-'));
const staticDir = join(root, 'static');
mkdirSync(join(staticDir, 'vendor'), { recursive: true });
// 화면 주소와 겹치지 않는 이름(화면 주소·옛 화면 주소는 화면 앱으로 넘어간다 — 아래 「화면 주소」 시험)
writeFileSync(join(staticDir, 'legacy.html'), '<!doctype html><title>홈</title>', 'utf8');
writeFileSync(join(staticDir, 'vendor', 'lib.js'), 'export {};', 'utf8');
writeFileSync(join(root, 'secret.txt'), 'outside', 'utf8');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config: AppConfig = loadConfig({ DEV_AGENT_STATIC_DIR: staticDir }, new Map(), root);
const BASE = `http://127.0.0.1:${config.port}`;
const handler = createHandler(config, {
  status: { busy: () => 2, setup: () => ['GitHub 연결(이슈 에이전트·질의)'], db: () => 'sqlite' },
});

function call(method: string, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return handler(new Request(BASE + path, { method, headers }));
}

describe('상태 API', () => {
  test('화면이 쓰는 항목을 모두 돌려준다', async () => {
    const res = await call('GET', '/api/system/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['name', 'version', 'os', 'home', 'runMode', 'supervised', 'db', 'uptimeSec', 'busy', 'setup']);
    expect(body.name).toBe('Dev Agent');
    expect(body.version).toBe(config.version);
    expect(body.home).toBe(root);
    expect(body.runMode).toBe('direct');
    expect(body.supervised).toBe(false);
    expect(body.busy).toBe(2);
    expect(body.setup).toEqual(['GitHub 연결(이슈 에이전트·질의)']);
  });

  test('모듈이 연결되지 않았으면 바쁘지 않고 길잡이도 없다', async () => {
    const res = await createHandler(config)(new Request(`${BASE}/api/system/status`));
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.busy).toBe(0);
    expect(body.setup).toEqual([]);
  });
});

describe('화면', () => {
  test('첫 화면과 예전 주소는 옮겨 보낸다', async () => {
    const moved = [
      ['/', '/home'],
      ['/index.html', '/messenger'],
      ['/admin.html', '/messenger'],
      // 옛 화면 문서의 주소(알림 링크·즐겨찾기) — `#…` 는 브라우저가 이어 붙인다
      ...SCREENS.flatMap((s) => s.pages.map((p) => [p, s.path] as const)),
    ] as const;
    for (const [from, to] of moved) {
      const res = await call('GET', from);
      expect(res.status, from).toBe(302);
      expect(res.headers.get('Location'), from).toBe(to);
    }
  });

  test('정적 파일은 no-cache 로 주고, 바뀌지 않았으면 304', async () => {
    const res = await call('GET', '/legacy.html');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expect(await res.text()).toContain('<title>홈</title>');

    const etag = res.headers.get('ETag') ?? '';
    expect(etag).not.toBe('');
    const again = await call('GET', '/legacy.html', { 'If-None-Match': etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
  });

  test('하위 폴더의 파일과 HEAD', async () => {
    expect((await call('GET', '/vendor/lib.js')).status).toBe(200);
    const head = await call('HEAD', '/legacy.html');
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  test('폴더 밖은 찾지 못한 것으로 답한다', async () => {
    for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/vendor/../../secret.txt', '/%00']) {
      const res = await call('GET', path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('outside');
    }
    expect(resolveInside(staticDir, '/../secret.txt')).toBeNull();
    expect(resolveInside(staticDir, '/..\\secret.txt')?.startsWith(staticDir) ?? true).toBe(true);
    expect(resolveInside(staticDir, '/%E0%A4%A')).toBeNull();
    expect(resolveInside(staticDir, '/')).toBeNull();
  });

  test('화면 주소는 화면 앱의 첫 문서를 낸다(빌드가 없으면 안내 503)', async () => {
    const missing = await call('GET', '/agent');
    expect(missing.status).toBe(503);
    expect(await missing.text()).toContain('bun run build');

    const dir = join(root, 'static-with-app');
    mkdirSync(join(dir, 'app', 'assets'), { recursive: true });
    writeFileSync(join(dir, 'app', 'index.html'), '<!doctype html><title>앱</title>', 'utf8');
    writeFileSync(join(dir, 'app', 'assets', 'main.js'), 'export {};', 'utf8');
    const withApp = createHandler(loadConfig({ DEV_AGENT_STATIC_DIR: dir }, new Map(), root));
    const get = (path: string) => withApp(new Request(BASE + path));
    for (const path of ['/home', '/agent', '/research', '/workspace', '/messenger', '/settings']) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('Cache-Control'), path).toBe('no-cache');
      expect(await res.text(), path).toContain('<title>앱</title>');
    }
    // 화면 앱의 파일은 그대로
    expect((await get('/app/assets/main.js')).status).toBe(200);
    // 화면 주소 아래 경로·대소문자가 다른 주소는 화면이 아니다
    expect((await get('/agent/x')).status).toBe(404);
    expect((await get('/Agent')).status).toBe(404);
  });

  test('없는 화면·없는 API·폴더는 404', async () => {
    expect((await call('GET', '/nope.html')).status).toBe(404);
    expect((await call('GET', '/vendor')).status).toBe(404);
    const api = await call('GET', '/api/llm-test');
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ ok: false, result: '찾을 수 없습니다.' });
  });

  test('API 경로는 정적 파일로 찾지 않는다', async () => {
    mkdirSync(join(staticDir, 'api'), { recursive: true });
    writeFileSync(join(staticDir, 'api', 'x'), 'file', 'utf8');
    expect((await call('GET', '/api/x')).status).toBe(404);
    // 대소문자를 가리지 않는 파일 시스템(macOS·Windows)에서는 `/API/x` 가 같은 파일을 가리킨다
    for (const path of ['/API/x', '/Api/x', '/api', '/API']) {
      expect((await call('GET', path)).status, path).toBe(404);
    }
  });

  test('폴더 안의 링크가 바깥을 가리키면 내주지 않는다', async () => {
    try {
      symlinkSync(join(root, 'secret.txt'), join(staticDir, 'link.txt'));
      symlinkSync(join(staticDir, 'legacy.html'), join(staticDir, 'alias.html'));
    } catch {
      return; // 링크를 만들 권한이 없는 환경(Windows 기본 설정)에서는 확인할 수 없다
    }
    const out = await call('GET', '/link.txt');
    expect(out.status).toBe(404);
    expect(await out.text()).not.toContain('outside');
    // 폴더 안을 가리키는 링크는 그대로 내준다
    expect((await call('GET', '/alias.html')).status).toBe(200);
  });
});

/** e2e TC-023 과 같은 확인을 처리기 수준에서: 경로 표기와 무관하게 다른 출처의 상태 변경 요청은 403. */
describe('접근 보호가 라우터 앞에 있다', () => {
  const EVIL = 'https://evil.example';
  const paths = [
    '/api/skills/delete?name=x',
    '/api;x/skills/delete?name=x',
    '/%61pi/skills/delete?name=x',
    '/api/skills/delete;x?name=x',
    '/home.html?name=x',
  ];

  test('다른 출처의 POST 는 어느 경로든 403', async () => {
    for (const path of paths) {
      for (const origin of [EVIL, 'null']) {
        const res = await call('POST', path, { Origin: origin });
        expect(res.status, `${path} origin=${origin}`).toBe(403);
        expect(await res.text()).toBe(REJECT_BODY);
      }
    }
  });

  test('같은 출처와 Origin 없는 POST 는 403 이 아니다', async () => {
    expect((await call('POST', paths[0]!, { Origin: BASE })).status).not.toBe(403);
    expect((await call('POST', paths[0]!)).status).not.toBe(403);
  });

  test('다른 출처의 GET 은 통과하지만 다른 호스트로 온 GET 은 403', async () => {
    expect((await call('GET', '/api/system/status', { Origin: EVIL })).status).toBe(200);
    expect((await call('GET', '/api/system/status', { Host: 'evil.example:8777' })).status).toBe(403);
    expect((await call('GET', '/legacy.html', { Host: 'evil.example:8777' })).status).toBe(403);
  });
});
