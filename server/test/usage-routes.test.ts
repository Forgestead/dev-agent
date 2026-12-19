import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { usageRoutes } from '../src/http/usage-routes.ts';
import { Settings } from '../src/setting/settings.ts';
import { UsageLog } from '../src/usage/usage-log.ts';
import { UsageService, type UsageSummary } from '../src/usage/usage-service.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

/** 인증 파일이 없는 빈 홈 — 실제 네트워크를 부르지 않는다. */
const emptyHome = mkdtempSync(join(tmpdir(), 'dev-agent-usage-routes-'));
afterAll(() => rmSync(emptyHome, { recursive: true, force: true }));

const databases: AppDatabase[] = [];
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

describe('사용량 API', () => {
  test('GET /api/usage: 화면(배터리·홈·에이전트 화면)이 읽는 키를 Java 와 같은 모양으로 준다', async () => {
    const d = openMemoryDatabase();
    databases.push(d);
    const now = Date.UTC(2026, 10, 12, 3, 0);
    const usage = new UsageLog(d.db, () => now - 60_000);
    usage.record({
      source: 'agent',
      stage: 'FIX',
      model: 'opus',
      ref: 'shop',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      limitHit: false,
    });
    const service = new UsageService({
      config: { windowBudgetTokens: 1000, planApi: true, credentialsFile: null },
      log: usage,
      settings: new Settings(d.db),
      now: () => now,
      home: emptyHome,
      fetch: () => Promise.reject(new Error('부르면 안 된다')),
    });
    const handler = createHandler(config, { routes: [usageRoutes(service)] });

    // 다른 사이트 표시 없이(GET) 부른다 — 상단바가 화면마다 1분에 한 번 부른다
    const res = await handler(new Request(`${BASE}/api/usage`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageSummary;
    expect(body.windows['5h']).toEqual({ calls: 1, in: 100, out: 20 });
    expect(body.windows['24h']).toEqual({ calls: 1, in: 100, out: 20 });
    expect(body.windows['7d']).toEqual({ calls: 1, in: 100, out: 20 });
    expect(body.byModel24h).toEqual([{ model: 'opus', calls: 1, in: 100, out: 20 }]);
    expect(body.bySource24h).toEqual([{ source: 'agent', calls: 1, in: 100, out: 20 }]);
    expect(body.hourly24h).toHaveLength(24);
    expect(body.hourly24h[23]).toBe(120);
    expect(body.limitHits24h).toBe(0);
    expect(body.limit).toEqual({ active: false, until: null, untilText: null, lastHitAt: null, message: null });
    expect(body.budget).toEqual({ source: 'estimate', capacity: 1000, used: 120, usedPct: 12, remainingPct: 88, learned: false });
    expect(body.plan).toBeNull();
    expect(body.planError).toBe('인증 파일(~/.claude/.credentials.json) 없음');
    expect(JSON.stringify(body)).not.toContain(emptyHome);
  });
});
