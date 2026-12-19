import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen, type Listener } from '@forgestead/agent-core/http/listen.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { defaultRunDir } from '@forgestead/agent-core/platform/peers.ts';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import pkg from '../package.json' with { type: 'json' };
import { createServices, type Services } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { devSelf } from '../src/config/peers.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler, type Handler } from '../src/http/app.ts';

/**
 * 떠 있는 플랫폼 찾기의 dev 쪽: 설정 키(`FORGESTEAD_*`), 기동 조립의 라우트(`GET /api/platforms`, `/api/platforms/self`),
 * 실제 기동(main.ts)의 알림 파일 쓰기와 지우기. 알림 폴더는 늘 임시 폴더다 — 실제 `~/.forgestead` 에 쓰지 않는다.
 * 찾기 규칙 자체(pid·자기 소개 확인, 파일 검사)는 core 의 시험이 본다.
 */

const root = mkdtempSync(join(tmpdir(), 'dev-agent-peers-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
/** 알림 폴더(core 규칙: 0700 으로 만든다 — umask 가 002 인 곳에서도 폴더 확인에 걸리지 않게) */
function runDir(): string {
  const dir = join(root, `run-${++seq}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

describe('설정 키(FORGESTEAD_RUN_DIR, FORGESTEAD_PEERS)', () => {
  test('비우면 켜져 있고 알림 폴더는 ~/.forgestead/run', () => {
    expect(loadConfig({}, new Map(), root).peers).toEqual({ runDir: defaultRunDir(), enabled: true });
  });

  test('FORGESTEAD_PEERS=off 면 끈다 — OS 환경이 .env 보다 앞선다', () => {
    expect(loadConfig({}, new Map([['FORGESTEAD_PEERS', 'off']]), root).peers.enabled).toBe(false);
    expect(loadConfig({ FORGESTEAD_PEERS: 'OFF ' }, new Map(), root).peers.enabled).toBe(false);
    expect(loadConfig({ FORGESTEAD_PEERS: 'on' }, new Map([['FORGESTEAD_PEERS', 'off']]), root).peers.enabled).toBe(true);
  });

  test('FORGESTEAD_RUN_DIR 는 절대 경로만 받는다(상대 경로는 기본 폴더)', () => {
    const dir = join(root, 'shared-run');
    expect(loadConfig({}, new Map([['FORGESTEAD_RUN_DIR', dir]]), root).peers.runDir).toBe(dir);
    expect(loadConfig({ FORGESTEAD_RUN_DIR: 'run' }, new Map(), root).peers.runDir).toBe(defaultRunDir());
  });

  test('자기 소개는 dev, 이 판의 버전, 실제로 연 포트', () => {
    const config = { ...loadConfig({}, new Map(), root), port: 18_790 };
    expect(devSelf(config)).toEqual({ id: 'dev', version: pkg.version, port: 18_790 });
  });
});

describe('기동 조립의 플랫폼 라우트', () => {
  const PORT = 18_781;
  const BASE = `http://127.0.0.1:${PORT}`;
  let database: AppDatabase | undefined;
  let services: Services | undefined;
  let peer: Listener | undefined;

  afterEach(async () => {
    await services?.stop();
    database?.close();
    await peer?.server.stop(true);
    services = undefined;
    database = undefined;
    peer = undefined;
  });

  function handler(env: Record<string, string>): Handler {
    const config = { ...loadConfig({ ISSUE_ENABLED: 'false', ...env }, new Map(), root), port: PORT };
    database = openMemoryDatabase();
    services = createServices(config, database);
    return createHandler(config, { status: services.status, routes: services.routes });
  }

  async function get(h: Handler, path: string): Promise<{ status: number; body: any }> {
    const res = await h(new Request(`${BASE}${path}`));
    return { status: res.status, body: res.status === 200 ? await res.json() : null };
  }

  /** 알림 폴더에 research 알림을 심고, 그 포트에 research 로 답하는 작은 서버를 띄운다(core 규칙의 알림 파일 꼴). */
  function research(dir: string): number {
    peer = listen(0, (req) =>
      new URL(req.url).pathname === '/api/platforms/self'
        ? Response.json({ id: 'research', name: 'Research Agent', version: '0.2.0' })
        : new Response('없음', { status: 404 }),
    );
    const body = { id: 'research', name: 'Research Agent', version: '0.2.0', url: `http://127.0.0.1:${peer.port}/`, pid: process.pid };
    writeFileSync(join(dir, 'research.json'), JSON.stringify(body), { mode: 0o600 });
    return peer.port;
  }

  test('GET /api/platforms: 자기는 지금(current), 알림이 없는 제품은 꺼짐. 연동 카드의 /api/platform 은 그대로', async () => {
    const h = handler({ FORGESTEAD_RUN_DIR: runDir() });
    expect((await get(h, '/api/platforms')).body).toEqual({
      platforms: [
        { id: 'dev', name: 'Dev Agent', label: '개발', current: true, running: true, url: `${BASE}/`, port: PORT, version: pkg.version },
        { id: 'research', name: 'Research Agent', label: '연구', current: false, running: false, url: null, port: null, version: null },
        { id: 'video', name: 'Video Agent', label: '영상', current: false, running: false, url: null, port: null, version: null },
      ],
      // 찾기가 켜졌는가(core 0.1.3). 화면이 「찾기를 꺼 두었습니다」를 가른다
      discovery: true,
    });
    expect((await get(h, '/api/platforms/self')).body).toEqual({ id: 'dev', name: 'Dev Agent', version: pkg.version });
    const platform = await get(h, '/api/platform');
    expect(platform.status).toBe(200);
    expect(platform.body.ports.map((p: { port: string }) => p.port)).toEqual(['messenger', 'agent']);
  });

  test('알림 파일이 있고 그 포트가 research 로 답하면 떠 있음(주소·버전)', async () => {
    const dir = runDir();
    const port = research(dir);
    const { body } = await get(handler({ FORGESTEAD_RUN_DIR: dir }), '/api/platforms');
    expect(body.platforms[1]).toEqual({
      id: 'research',
      name: 'Research Agent',
      label: '연구',
      current: false,
      running: true,
      url: `http://127.0.0.1:${port}/`,
      port,
      version: '0.2.0',
    });
    expect(body.platforms[2].running).toBe(false);
  });

  test('FORGESTEAD_PEERS=off: 자기 소개를 달지 않고(404) 다른 제품은 떠 있어도 꺼짐으로 본다. discovery 는 false', async () => {
    const dir = runDir();
    research(dir);
    const h = handler({ FORGESTEAD_RUN_DIR: dir, FORGESTEAD_PEERS: 'off' });
    expect((await get(h, '/api/platforms/self')).status).toBe(404);
    const { body } = await get(h, '/api/platforms');
    expect(body.platforms.map((p: { id: string; running: boolean }) => [p.id, p.running])).toEqual([
      ['dev', true],
      ['research', false],
      ['video', false],
    ]);
    // 화면은 이 값으로 다른 줄을 「꺼짐」이 아니라 「찾지 않음」으로 그린다
    expect(body.discovery).toBe(false);
  });
});

/**
 * 실제 기동(main.ts): 요청을 받기 시작한 뒤 알림 파일을 쓰고, 끝날 때(재시작, SIGTERM) 지운다. `--check` 는 알리지 않는다.
 * SIGHUP 에는 처리기를 달지 않는다 — nohup 으로 띄운 서버가 터미널을 닫아도 살아 있어야 한다.
 * 셸의 앱 설정은 빼고 임시 홈·임시 알림 폴더로 띄운다(이슈 에이전트·메신저·플랫폼 관리·구독 사용률은 끈다 — 밖을 부르지 않는다).
 */
describe('기동과 종료의 알림 파일', () => {
  let homes = 0;

  /**
   * main.ts 를 자식으로 띄운다. 알림 폴더는 `dir`, 포트는 빈 포트. `FORGESTEAD_PEERS` 는 주지 않는다(기본은 켜짐).
   * `wrap` 은 앞에 붙일 명령이다(예: `nohup`).
   */
  async function startMain(dir: string, args: readonly string[] = [], wrap: readonly string[] = []) {
    const home = join(root, `main-home-${++homes}`);
    mkdirSync(join(home, 'user'), { recursive: true });
    const probe = listen(0);
    const port = probe.port;
    await probe.server.stop(true);
    const shell = Object.fromEntries(
      Object.entries(cleanEnv()).filter(
        ([k]) =>
          !/^(ADMIN_|ACCESS_|CLAUDE_|DEV_AGENT_|GITHUB_|ISSUE_|MAINTAIN_|MCP_|PLATFORM_|RESEARCH_|TELEGRAM_|USAGE_|WORKSPACE_|FORGESTEAD_)/i.test(
            k,
          ),
      ),
    );
    const env = {
      ...shell,
      HOME: join(home, 'user'),
      USERPROFILE: join(home, 'user'),
      ADMIN_PORT: String(port),
      DEV_AGENT_RUN_MODE: 'systemd',
      ISSUE_ENABLED: 'false',
      MAINTAIN_ENABLED: 'false',
      USAGE_PLAN_API: 'false',
      FORGESTEAD_RUN_DIR: dir,
    };
    const app = Bun.spawn([...wrap, process.execPath, '--no-env-file', 'run', join(import.meta.dir, '../src/main.ts'), ...args], {
      cwd: home,
      env,
      stdout: 'ignore',
      stderr: 'ignore',
    });
    return { app, home, port };
  }

  /** 알림 파일이 생길 때까지 기다린다(30초). 못 쓰면 앱 로그를 붙여 실패한다. */
  async function waitAnnounced(file: string, home: string): Promise<void> {
    for (let i = 0; i < 300 && !existsSync(file); i++) {
      await Bun.sleep(100);
    }
    const log = join(home, 'logs', 'dev-agent.log');
    expect(existsSync(file), `30초 안에 알림 파일을 쓰지 않았습니다\n${existsSync(log) ? readFileSync(log, 'utf8') : ''}`).toBe(true);
  }

  test('뜨면 dev.json 을 쓰고, 화면의 재시작으로 끝나면 지운다', async () => {
    const dir = runDir();
    const { app, home, port } = await startMain(dir);
    const file = join(dir, 'dev.json');
    try {
      await waitAnnounced(file, home);
      const note = JSON.parse(readFileSync(file, 'utf8'));
      expect(note).toMatchObject({ id: 'dev', version: pkg.version, url: `http://127.0.0.1:${port}/` });
      // 알린 때는 이미 요청을 받는다(다른 플랫폼이 곧바로 확인 호출을 한다)
      const self = await fetch(`http://127.0.0.1:${port}/api/platforms/self`);
      expect(await self.json()).toEqual({ id: 'dev', name: 'Dev Agent', version: pkg.version });

      const res = await fetch(`http://127.0.0.1:${port}/api/system/restart`, { method: 'POST' });
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      expect(await app.exited).toBe(10);
      expect(existsSync(file)).toBe(false);
    } finally {
      app.kill();
      await app.exited;
    }
  }, 60_000);

  // 터미널 창을 닫으면 SIGHUP 이 온다. nohup 으로 띄운 서버는 이 신호를 무시하고 살아 있어야 한다.
  // main.ts 가 SIGHUP 처리기를 달면 nohup 의 무시 설정을 덮어써 이 시험이 실패한다(Windows 는 이 신호를 보낼 수 없다)
  test.skipIf(process.platform === 'win32')(
    'nohup 으로 띄우면 SIGHUP 뒤에도 살아 있고 dev.json 이 남는다',
    async () => {
      const nohup = Bun.which('nohup');
      expect(nohup, 'nohup 이 PATH 에 없습니다').not.toBeNull();
      const dir = runDir();
      const { app, home, port } = await startMain(dir, [], [nohup ?? 'nohup']);
      const file = join(dir, 'dev.json');
      try {
        await waitAnnounced(file, home);
        app.kill('SIGHUP');
        // 처리기가 있으면 정리 단계가 돌아 2초 안에 끝난다
        await Promise.race([app.exited, Bun.sleep(2000)]);
        expect(app.exitCode).toBeNull();
        expect(existsSync(file)).toBe(true);
        const self = await fetch(`http://127.0.0.1:${port}/api/platforms/self`);
        expect(self.status).toBe(200);

        // SIGTERM 은 그대로 정리 단계를 돈다
        app.kill('SIGTERM');
        expect(await app.exited).toBe(0);
        expect(existsSync(file)).toBe(false);
      } finally {
        app.kill();
        await app.exited;
      }
    },
    60_000,
  );

  // --check 는 임시 인스턴스다. 알리면 사용자의 알림을 덮어쓸 수 있다(끝날 때 지우므로 끝난 뒤의 파일로는 알 수 없다).
  // 알림 폴더를 미리 만들지 않는다 — 알리려 했다면 폴더를 만든다
  test('--check 는 FORGESTEAD_PEERS 없이도 알리지 않는다(알림 폴더를 만들지도 않는다)', async () => {
    const dir = join(root, `check-run-${++seq}`);
    const { app } = await startMain(dir, ['--check']);
    try {
      expect(await app.exited).toBe(0);
      expect(existsSync(dir)).toBe(false);
    } finally {
      app.kill();
      await app.exited;
    }
  }, 60_000);
});
