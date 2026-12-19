import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { githubConfig } from '../src/config/github.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { doctorRoutes, type DoctorSource } from '../src/http/doctor-routes.ts';
import { Doctor, type DoctorReport } from '../src/ops/doctor.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

const REPORT: DoctorReport = {
  status: 'warn',
  fail: 0,
  warn: 1,
  total: 2,
  checks: [
    { key: 'runtime', name: '실행 환경', status: 'ok', detail: 'macOS' },
    { key: 'node', name: 'Node.js', status: 'warn', detail: '찾지 못했습니다', hint: '설치하세요' },
  ],
  envFile: '/home/me/.env',
};

function handler(source: DoctorSource) {
  return createHandler(config, { routes: [doctorRoutes(source)] });
}

describe('설치 점검 API', () => {
  test('refresh 를 넘기고(기본 false) 응답을 그대로 낸다', async () => {
    const asked: boolean[] = [];
    const h = handler({ report: async (refresh) => (asked.push(refresh), REPORT) });
    const res = await h(new Request(`${BASE}/api/system/doctor`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(REPORT);
    await h(new Request(`${BASE}/api/system/doctor?refresh=true`));
    await h(new Request(`${BASE}/api/system/doctor?refresh=false`));
    expect(asked).toEqual([false, true, false]);
  });

  test('참·거짓이 아닌 refresh 는 400(Java @RequestParam boolean 과 같다)', async () => {
    const res = await handler({ report: async () => REPORT })(new Request(`${BASE}/api/system/doctor?refresh=maybe`));
    expect(res.status).toBe(400);
  });

  describe('실제 점검기', () => {
    let root: string;
    let database: AppDatabase;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'doctor-route-'));
      database = openMemoryDatabase();
    });
    afterEach(() => {
      database.close();
      rmSync(root, { recursive: true, force: true });
    });

    test('화면(설정 탭 시스템 카드)이 읽는 키: fail·warn·checks[].status/name/detail/hint·envFile', async () => {
      const doctor = new Doctor({
        home: root,
        issue: { enabled: false, label: 'ai-fix', workDir: 'work' },
        github: githubConfig(undefined, undefined),
        githubClient: { probe: () => Promise.reject(new Error('x')), probeRepo: () => Promise.reject(new Error('x')) },
        projects: () => [],
        prAutomation: () => false,
        agent: { provider: 'fake', selfTest: async () => ({ ok: true, message: 'ok', elapsedMs: 0 }) },
        messenger: { health: () => ({ provider: 'none', status: 'warn', summary: '', details: {} }) },
        database,
        osEnv: {},
        run: async () => null,
        isFile: () => false,
        os: 'Linux',
        userHome: root,
      });
      const body = (await (await handler(doctor)(new Request(`${BASE}/api/system/doctor?refresh=true`))).json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['status', 'fail', 'warn', 'total', 'checks', 'envFile']);
      expect(body.envFile).toBe(join(root, '.env'));
      const checks = body.checks as Record<string, unknown>[];
      expect(checks).toHaveLength(11);
      for (const c of checks) {
        expect(Object.keys(c).slice(0, 4)).toEqual(['key', 'name', 'status', 'detail']);
        // hint 는 글이거나 키 자체가 없다(화면이 한 줄로 접는 기준) — null 로 나가지 않는다. 정상 항목에는 없다
        if ('hint' in c) {
          expect(typeof c.hint).toBe('string');
        }
        if (c.status === 'ok') {
          expect('hint' in c).toBe(false);
        }
      }
      expect(body.fail).toBe(checks.filter((c) => c.status === 'fail').length);
    });
  });
});
