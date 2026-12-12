import { embeddedStatic, registerEmbeddedStatic, serveEmbedded } from '@forgestead/agent-core/http/embedded-static.ts';
import { listen } from '@forgestead/agent-core/http/listen.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { embeddedFiles, listFiles, STATIC_SOURCE, staticAssetsModule } from '../scripts/build.ts';
import { loadConfig } from '../src/config/config.ts';
import { createHandler } from '../src/http/app.ts';

const root = mkdtempSync(join(tmpdir(), 'dev-agent-embedded-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => registerEmbeddedStatic(null));

/** 실행 파일 안의 파일 대신 임시 파일(이름에 빌드처럼 해시를 붙인다). */
function files(entries: Record<string, string>): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const [name, content] of Object.entries(entries)) {
    const path = join(root, `${name.replaceAll('/', '_')}-x1y2.${name.split('.').pop()}`);
    writeFileSync(path, content);
    out.set(name, path);
  }
  return out;
}

describe('실행 파일에 넣은 화면', () => {
  test('주소의 이름으로 찾아 형식·캐시 머리글과 함께 내주고, 같은 ETag 면 304', async () => {
    const map = files({ 'home.html': '<html>홈</html>', 'vendor/highlight/hl.js': 'var x=1;' });
    const res = (await serveEmbedded(map, '/home.html', new Request('http://x/home.html')))!;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toStartWith('text/html');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('<html>홈</html>');
    const js = (await serveEmbedded(map, '/vendor/highlight/hl.js', new Request('http://x/')))!;
    expect(js.headers.get('content-type')).toStartWith('text/javascript');
    const etag = res.headers.get('etag')!;
    const again = (await serveEmbedded(map, '/home.html', new Request('http://x/home.html', { headers: { 'If-None-Match': etag } })))!;
    expect(again.status).toBe(304);
    const head = (await serveEmbedded(map, '/home.html', new Request('http://x/home.html', { method: 'HEAD' })))!;
    expect(await head.text()).toBe('');
  });

  test('ETag 는 이름이 아니라 실제 파일로 기억한다 — 같은 이름이 다른 내용이면 304 를 주지 않는다', async () => {
    const a = new Map([['home.html', join(root, 'a-home.html')]]);
    const b = new Map([['home.html', join(root, 'b-home.html')]]);
    writeFileSync(join(root, 'a-home.html'), '<html>A</html>');
    writeFileSync(join(root, 'b-home.html'), '<html>BB</html>');
    const etagA = (await serveEmbedded(a, '/home.html', new Request('http://x/')))!.headers.get('etag')!;
    const fromB = (await serveEmbedded(b, '/home.html', new Request('http://x/', { headers: { 'If-None-Match': etagA } })))!;
    expect(fromB.status).toBe(200);
    expect(await fromB.text()).toBe('<html>BB</html>');
  });

  test('목록에 없는 이름·바깥을 가리키는 표기는 없는 것으로 답한다', async () => {
    const map = files({ 'home.html': 'h' });
    for (const path of ['/nope.html', '/', '/../home.html'.replace('home', 'etc/passwd'), '/%2e%2e/secret', '/home.html%00', '/%E0%A4%A']) {
      expect(await serveEmbedded(map, path, new Request('http://x/')), path).toBeNull();
    }
    // 정규화하면 같은 이름이 되는 표기는 그 파일(목록 밖으로는 나갈 수 없다)
    expect((await serveEmbedded(map, '/a/../home.html', new Request('http://x/')))?.status).toBe(200);
  });

  test('화면 폴더가 없으면 넣은 화면을 내준다(폴더가 있으면 폴더가 먼저)', async () => {
    const config = { ...loadConfig({}, new Map(), root), staticDir: null };
    expect(embeddedStatic()).toBeNull();
    const handler = () => createHandler(config);
    expect((await handler()(new Request('http://127.0.0.1:8777/legacy.html'))).status).toBe(404);
    registerEmbeddedStatic(Object.fromEntries(files({ 'legacy.html': '<html>넣은 화면</html>' })));
    expect(await (await handler()(new Request('http://127.0.0.1:8777/legacy.html'))).text()).toBe('<html>넣은 화면</html>');
    // /api 는 화면 파일로 답하지 않는다
    expect((await handler()(new Request('http://127.0.0.1:8777/api/nope'))).status).toBe(404);

    const dir = join(root, 'static');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'legacy.html'), '<html>폴더</html>');
    const withDir = createHandler({ ...config, staticDir: dir });
    expect(await (await withDir(new Request('http://127.0.0.1:8777/legacy.html'))).text()).toBe('<html>폴더</html>');
  });
});

describe('빌드 스크립트', () => {
  test('화면 파일 목록: 하위 폴더까지 / 구분 상대 경로로, 정렬해서', () => {
    const dir = join(root, 'assets');
    mkdirSync(join(dir, 'vendor', 'x'), { recursive: true });
    writeFileSync(join(dir, 'home.html'), 'h');
    writeFileSync(join(dir, 'vendor', 'x', "한글 'q'.js"), 'q');
    expect(listFiles(dir)).toEqual(['home.html', "vendor/x/한글 'q'.js"]);
  });

  test('화면 파일 목록 모듈: 상대 경로 가져오기와 이름표(JSON 글자 — 따옴표가 든 이름도)', () => {
    // 파일이 없어도 된다(경로만 만든다). Windows 는 이름에 " 를 못 쓰므로 실제 파일로 만들지 않는다
    const dir = join(root, 'assets');
    const text = staticAssetsModule(dir, ['home.html', 'vendor/x/a "q".js'], join(root, '.build'));
    expect(text).toContain(`import f0 from "../assets/home.html" with { type: 'file' };`);
    expect(text).toContain(`import f1 from "../assets/vendor/x/a \\"q\\".js" with { type: 'file' };`);
    expect(text).toContain(`  "vendor/x/a \\"q\\".js": f1,`);
  });

  test('넣을 화면 파일: 화면 앱 빌드가 없으면 만들지 않는다, 빌드 부산물은 뺀다', () => {
    const dir = join(root, 'emb-files');
    mkdirSync(join(dir, 'app', '.vite'), { recursive: true });
    expect(() => embeddedFiles(dir)).toThrow('화면 앱 빌드가 없습니다');
    writeFileSync(join(dir, 'app', 'index.html'), '<div id="root"></div>');
    writeFileSync(join(dir, 'app', '.vite', 'license.json'), '[]');
    expect(embeddedFiles(dir)).not.toContain('app/.vite/license.json');
    expect(embeddedFiles(dir)).toContain('app/index.html');
  });

  test('화면 폴더에 화면 앱 밖에서 읽는 파일이 있다(실행 파일에 넣을 것 — 화면 앱 빌드는 따로 확인한다)', () => {
    expect(listFiles(STATIC_SOURCE)).toContain('vendor/highlight/highlight.min.js');
  });
});

/**
 * 실제로 빌드한 실행 파일이 화면 파일을 바이트 그대로 내주는지(저장소 밖 임시 홈에서 띄운다). 빌드가 몇 초 걸려 `SLOW_TESTS=1` 일 때만.
 */
describe.skipIf(process.env.SLOW_TESTS !== '1')('빌드한 실행 파일', () => {
  test('모든 화면 파일을 원본과 같은 바이트로 내준다', async () => {
    const outfile = join(root, 'bin', 'dev-agent');
    const build = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../scripts/build.ts'), `--outfile=${outfile}`], {
      env: cleanEnv(),
      stdout: 'ignore',
      stderr: 'inherit',
    });
    expect(await build.exited).toBe(0);
    const exe = existsSync(outfile) ? outfile : `${outfile}.exe`;
    // 함께 배포하는 서드파티 목록: 빌드가 실제로 묶은 것
    const notices = readFileSync(join(root, 'bin', 'THIRD_PARTY_NOTICES.md'), 'utf8');
    for (const name of ['## Bun ', '## hono ', '## drizzle-orm ', '## @anthropic-ai/claude-agent-sdk ', '## highlight.js ', '## react ', '## react-dom ']) {
      expect(notices, name).toContain(name);
    }

    const home = join(root, 'run-home');
    mkdirSync(home, { recursive: true });
    const probe = listen(0);
    const port = probe.port;
    await probe.server.stop(true);
    writeFileSync(join(home, '.env'), `ADMIN_PORT=${port}\n`);
    // 셸의 설정(ADMIN_PORT·화면 폴더·작업 디렉터리)이 섞이지 않게 앱 설정 키는 빼고, 포트는 환경으로도 준다(환경이 .env 보다 앞선다)
    const env = Object.fromEntries(Object.entries(cleanEnv()).filter(([k]) => !/^(ADMIN_|DEV_AGENT_|ISSUE_|PLATFORM_|TELEGRAM_|MAINTAIN_)/i.test(k)));
    const app = Bun.spawn([exe], { cwd: home, env: { ...env, ADMIN_PORT: String(port) }, stdout: 'ignore', stderr: 'ignore' });
    try {
      const base = `http://127.0.0.1:${port}`;
      let up = false;
      for (let i = 0; i < 300 && !up; i++) {
        up = (await fetch(`${base}/api/system/status`).catch(() => null))?.ok === true;
        if (!up) {
          await Bun.sleep(100);
        }
      }
      expect(up, '빌드한 실행 파일이 30초 안에 뜨지 않았습니다').toBe(true);
      const names = embeddedFiles(STATIC_SOURCE);
      expect(names.length).toBeGreaterThan(5);
      // 화면 앱 빌드의 부산물(라이선스 목록)은 넣지 않는다
      expect((await fetch(`${base}/app/.vite/license.json`)).status).toBe(404);
      for (const name of names) {
        const res = await fetch(`${base}/${name.split('/').map(encodeURIComponent).join('/')}`);
        expect(res.status, name).toBe(200);
        expect(Buffer.from(await res.arrayBuffer()).equals(readFileSync(join(STATIC_SOURCE, name))), name).toBe(true);
      }
      // 첫 화면은 홈(화면 앱의 첫 문서)으로
      const first = await fetch(`${base}/`);
      expect(new URL(first.url).pathname).toBe('/home');
      expect(await first.text()).toBe(readFileSync(join(STATIC_SOURCE, 'app', 'index.html'), 'utf8'));
    } finally {
      app.kill();
      await app.exited;
    }
  }, 120_000);
});
