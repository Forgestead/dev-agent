import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';

import type { UsageConfig } from '../src/config/usage.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { Settings } from '../src/setting/settings.ts';
import { type UsageEntry, UsageLog } from '../src/usage/usage-log.ts';
import {
  credentialsError,
  parseUsageBody,
  PLAN_USAGE_URL,
  planErrorText,
  PlanFetchError,
  planFromSdk,
  readAccessToken,
  retryDelayMs,
  UsageService,
} from '../src/usage/usage-service.ts';

/** 가짜 토큰 — 진짜처럼 보이는 값을 쓰지 않는다. 응답·오류 글·로그에 이 글이 나오면 안 된다. */
const TOKEN = 'fake-access-token-for-test';
const SEOUL = 'Asia/Seoul';
const MIN = 60_000;
const HOUR = 60 * MIN;
/** 2026-11-12 12:00 (서울) */
const T0 = Date.UTC(2026, 10, 12, 3, 0);
/** T0 의 5시간 창이 리셋되는 시각: 2026-11-12 14:00 (서울) */
const RESET_5H = '2026-11-12T05:00:00.123456+00:00';
const API_BODY = {
  five_hour: { utilization: 42.5, resets_at: RESET_5H },
  seven_day: { utilization: 10, resets_at: '2026-11-15T00:00:00+00:00' },
  limits: [{ kind: 'session', percent: 42.5, severity: 'normal', resets_at: RESET_5H, is_active: true }],
};

const root = mkdtempSync(join(tmpdir(), 'dev-agent-usage-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const databases: AppDatabase[] = [];
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

let homes = 0;
/** 인증 파일이 든 가짜 홈. 내용을 주지 않으면 정상 파일. */
function homeWith(content: string | null = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } })): string {
  const home = join(root, `home-${++homes}`);
  mkdirSync(join(home, '.claude'), { recursive: true });
  if (content !== null) {
    writeFileSync(join(home, '.claude', '.credentials.json'), content, 'utf8');
  }
  return home;
}

type Reply = (url: string, init: RequestInit) => Promise<Response>;
const json = (body: unknown, status = 200): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), { status }));

interface Harness {
  readonly service: UsageService;
  readonly usage: UsageLog;
  readonly settings: Settings;
  readonly calls: { url: string; init: RequestInit }[];
  reply: Reply;
  now: number;
  /** 같은 DB·설정으로 새로 띄운 서비스(재시작). */
  restart(): UsageService;
  record(at: number, e: Partial<UsageEntry>): void;
}

function harness(options: { config?: Partial<UsageConfig>; home?: string; reply?: Reply; timeoutMs?: number } = {}): Harness {
  const d = openMemoryDatabase();
  databases.push(d);
  const state = { now: T0, reply: options.reply ?? ((): Promise<Response> => json(API_BODY)) };
  const clock = () => state.now;
  const calls: { url: string; init: RequestInit }[] = [];
  const config: UsageConfig = { windowBudgetTokens: 2_000_000, planApi: true, credentialsFile: null, ...options.config };
  const home = options.home ?? homeWith();
  const create = (usage: UsageLog, settings: Settings) =>
    new UsageService({
      config,
      log: usage,
      settings,
      now: clock,
      home,
      timeZone: SEOUL,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      fetch: (url, init) => {
        calls.push({ url, init });
        return state.reply(url, init);
      },
    });
  const usage = new UsageLog(d.db, clock);
  const settings = new Settings(d.db);
  return {
    service: create(usage, settings),
    usage,
    settings,
    calls,
    get reply() {
      return state.reply;
    },
    set reply(r: Reply) {
      state.reply = r;
    },
    get now() {
      return state.now;
    },
    set now(at: number) {
      state.now = at;
    },
    restart: () => create(new UsageLog(d.db, clock), new Settings(d.db)),
    record(at, e) {
      const keep = state.now;
      state.now = at;
      usage.record({
        source: 'agent',
        stage: 'FIX',
        model: 'opus',
        ref: 'shop',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        limitHit: false,
        ...e,
      });
      state.now = keep;
    },
  };
}

// ── Java UsageServiceTest 의 TC-029: 조회 실패 글에 로컬 경로가 실리지 않는다 ─────────────────────────────

const HOME = homedir();
const SECRET_PATH = join(HOME, '.claude', '.credentials.json');

function expectNoPath(text: string, ...paths: string[]): void {
  for (const p of [HOME, SECRET_PATH, ...paths]) {
    expect(text).not.toContain(p);
  }
}

async function failureOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return planErrorText(e);
  }
  throw new Error('실패하지 않았다');
}

describe('구독 사용률 조회 실패 글 (TC-029: 로컬 경로를 싣지 않는다)', () => {
  test('인증 파일이 없으면 고정 글', async () => {
    const t = planErrorText(
      credentialsError(
        Object.assign(new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`), { code: 'ENOENT', path: SECRET_PATH }),
        '인증 파일(~/.claude/.credentials.json)',
      ),
    );
    expectNoPath(t);
    expect(t).toBe('인증 파일(~/.claude/.credentials.json) 없음');

    const missing = join(root, 'no-such-dir', '.credentials.json');
    const real = await failureOf(readAccessToken(missing));
    expectNoPath(real, missing, root);
    expect(real).toBe('인증 파일(~/.claude/.credentials.json) 없음');
  });

  test('인증 파일을 읽을 수 없으면 고정 글', async () => {
    const t = planErrorText(
      credentialsError(
        Object.assign(new Error(`EACCES: permission denied, open '${SECRET_PATH}'`), { code: 'EACCES' }),
        '인증 파일(~/.claude/.credentials.json)',
      ),
    );
    expectNoPath(t);
    expect(t).toContain('읽기 실패');

    // 실제로: 파일 자리에 폴더가 있다(모든 OS 에서 ENOENT 가 아닌 오류)
    const dir = mkdtempSync(join(root, 'cred-dir-'));
    const real = await failureOf(readAccessToken(dir));
    expectNoPath(real, dir, root);
    expect(real).toBe('인증 파일(~/.claude/.credentials.json) 읽기 실패');
  });

  test('인증 파일의 JSON 형식 오류는 고정 글', async () => {
    const t = planErrorText(
      credentialsError(new SyntaxError(`Unexpected character at ${SECRET_PATH}`), '인증 파일(~/.claude/.credentials.json)'),
    );
    expectNoPath(t);
    expect(t).toContain('형식 오류');

    const home = homeWith(`not json {${SECRET_PATH}`);
    const file = join(home, '.claude', '.credentials.json');
    const real = await failureOf(readAccessToken(file));
    expectNoPath(real, file, root);
    expect(real).toBe('인증 파일(~/.claude/.credentials.json) 형식 오류');
  });

  test('구독 API 응답 본문의 형식 오류는 인증 파일 오류로 보이지 않는다', () => {
    let error: unknown = null;
    try {
      parseUsageBody(`not json {${SECRET_PATH}`);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(PlanFetchError);
    const t = planErrorText(error);
    expectNoPath(t);
    expect(t).not.toContain('인증 파일');
    expect(t).toContain('응답 형식 오류');
  });

  test('accessToken 없음과 HTTP 상태는 글 그대로', async () => {
    for (const content of [
      '{}',
      JSON.stringify({ claudeAiOauth: { accessToken: '  ' } }),
      JSON.stringify({ claudeAiOauth: { accessToken: 7 } }),
    ]) {
      const home = homeWith(content);
      expect(await failureOf(readAccessToken(join(home, '.claude', '.credentials.json')))).toBe(
        '인증 파일(~/.claude/.credentials.json)에 accessToken 없음',
      );
    }
    expect(planErrorText(new PlanFetchError('HTTP 401', 401))).toBe('HTTP 401');
    expect(planErrorText(new PlanFetchError('HTTP 429', 429))).toContain('HTTP 429');
  });

  test('그 밖의 오류는 이름만(응답 시간 초과는 고정 글)', () => {
    const t = planErrorText(new Error(`boom ${SECRET_PATH}`));
    expectNoPath(t);
    expect(t).toBe('Error');
    expect(planErrorText(new TypeError(`Header has invalid value: Bearer ${TOKEN}`))).toBe('TypeError');
    expect(planErrorText(new DOMException('The operation timed out.', 'TimeoutError'))).toBe('구독 API 응답 시간 초과');
    expect(planErrorText('문자열')).toBe('알 수 없는 오류');
  });

  test('실패 뒤 물러서는 시간은 429 만 5분, 나머지는 1분', () => {
    expect(retryDelayMs(new PlanFetchError('HTTP 429', 429))).toBe(300_000);
    expect(retryDelayMs(new PlanFetchError('HTTP 401', 401))).toBe(60_000);
    expect(retryDelayMs(new Error('io'))).toBe(60_000);
  });

  test('인증 파일을 설정으로 정했으면 그 경로 대신 설정 키 이름을 보인다', async () => {
    const custom = join(root, 'custom', 'my-cred.json');
    const h = harness({ config: { credentialsFile: custom } });
    expect(await h.service.planUsage()).toBeNull();
    expect(h.service.planError()).toBe('인증 파일(USAGE_CREDENTIALS_FILE) 없음');
    expectNoPath(h.service.planError()!, custom, root);
    expect(h.calls).toHaveLength(0);
  });
});

// ── 구독 사용률 API ─────────────────────────────

describe('구독 사용률 API', () => {
  test('인증 파일의 토큰으로 부르고 화면 모양으로 바꾼다', async () => {
    const h = harness();
    const summary = await h.service.summary();

    expect(h.calls).toHaveLength(1);
    const { url, init } = h.calls[0]!;
    expect(url).toBe(PLAN_USAGE_URL);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' });
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);

    expect(summary.plan).toEqual({
      fiveHour: { percent: 42.5, resetsAt: RESET_5H, resetsAtText: '11/12 14:00' },
      sevenDay: { percent: 10, resetsAt: '2026-11-15T00:00:00+00:00', resetsAtText: '11/15 09:00' },
      limits: [{ kind: 'session', percent: 42.5, severity: 'normal', resetsAt: RESET_5H, active: true }],
      fetchedAt: new Date(T0).toISOString(),
      source: 'api',
    });
    expect(summary.planError).toBeNull();
    // 배터리는 구독 사용률(반올림)
    expect(summary.budget).toEqual({ source: 'plan', capacity: 2_000_000, used: 0, usedPct: 43, remainingPct: 57, learned: false });
    // 재시작 뒤에 쓸 값을 남긴다(토큰 없이)
    const snapshot = h.settings.get('usage_plan_snapshot');
    expect(JSON.parse(snapshot!)).toMatchObject({ fiveHour: { percent: 42.5 }, source: 'api' });
    expect(snapshot).not.toContain(TOKEN);
  });

  test('빠진 값은 0·null 로 채운다', async () => {
    const h = harness({ reply: () => json({ five_hour: { utilization: null, resets_at: null } }) });
    expect(await h.service.planUsage()).toEqual({
      fiveHour: { percent: 0, resetsAt: null, resetsAtText: null },
      sevenDay: { percent: 0, resetsAt: null, resetsAtText: null },
      limits: [],
      fetchedAt: new Date(T0).toISOString(),
      source: 'api',
    });
  });

  test('3분 동안은 다시 부르지 않는다', async () => {
    const h = harness();
    await h.service.planUsage();
    h.now += 3 * MIN - 1;
    await h.service.planUsage();
    expect(h.calls).toHaveLength(1);
    h.now += 1;
    await h.service.planUsage();
    expect(h.calls).toHaveLength(2);
  });

  test('겹친 조회는 한 번만 부른다', async () => {
    let release: () => void = () => {};
    const h = harness({ reply: () => new Promise((resolve) => (release = () => resolve(new Response(JSON.stringify(API_BODY))))) });
    const first = h.service.planUsage();
    const second = h.service.planUsage();
    for (let i = 0; i < 200 && h.calls.length === 0; i++) {
      await Bun.sleep(2);
    }
    release();
    expect((await first)?.fiveHour.percent).toBe(42.5);
    expect((await second)?.fiveHour.percent).toBe(42.5);
    expect(h.calls).toHaveLength(1);
  });

  test('실패하면 물러선다: 429 는 5분, 그 밖은 1분', async () => {
    const h = harness({ reply: () => json({ error: 'rate' }, 429) });
    const summary = await h.service.summary();
    expect(summary.plan).toBeNull();
    expect(summary.planError).toBe('HTTP 429');
    expect(summary.budget.source).toBe('estimate');
    h.now += 5 * MIN - 1;
    await h.service.planUsage();
    expect(h.calls).toHaveLength(1);
    h.now += 1;
    h.reply = () => json({}, 401);
    await h.service.planUsage();
    expect(h.calls).toHaveLength(2);
    expect(h.service.planError()).toBe('HTTP 401');
    h.now += MIN;
    await h.service.planUsage();
    expect(h.calls).toHaveLength(3);
  });

  test('넘겨주는 응답(3xx)은 따라가지 않고 실패로 본다', async () => {
    const h = harness({
      reply: () => Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://elsewhere.invalid/' } })),
    });
    expect(await h.service.planUsage()).toBeNull();
    expect(h.service.planError()).toBe('HTTP 302');
  });

  test('응답이 늦으면 상한에서 끊는다', async () => {
    const h = harness({
      timeoutMs: 20,
      reply: (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    });
    expect(await h.service.planUsage()).toBeNull();
    expect(h.service.planError()).toBe('구독 API 응답 시간 초과');
  });

  test('다시 읽기에 실패하면 앞 값을 「이전 값」으로 쓰고, 다시 읽으면 지운다', async () => {
    const h = harness();
    await h.service.planUsage();
    h.now += 3 * MIN;
    h.reply = () => json({}, 500);
    const summary = await h.service.summary();
    expect(summary.plan).toMatchObject({ fiveHour: { percent: 42.5 }, stale: true, source: 'api' });
    expect(summary.planError).toBeNull(); // 구독 사용률이 있으면 실어 보내지 않는다(Java 와 같다)
    expect(h.service.planError()).toBe('HTTP 500');
    h.now += MIN;
    h.reply = () => json(API_BODY);
    expect((await h.service.planUsage())?.stale).toBeUndefined();
    expect(h.service.planError()).toBeNull();
  });

  test('재시작 직후 실패하면 받아 둔 값을 「이전 값」으로 쓰고, 5시간 창이 리셋되면 버린다', async () => {
    const h = harness();
    await h.service.planUsage();
    h.reply = () => json({}, 503);
    const restarted = h.restart();
    expect(await restarted.planUsage()).toMatchObject({
      fiveHour: { percent: 42.5, resetsAtText: '11/12 14:00' },
      stale: true,
      source: 'api',
    });
    expect(h.calls).toHaveLength(2);
    // 리셋(14:00) 이 지나면 옛 값은 쓰지 않는다
    h.now = Date.parse(RESET_5H) + 1;
    expect(await restarted.planUsage()).toBeNull();
    expect(restarted.planError()).toBe('HTTP 503');
  });

  test('물러서는 동안에도 5시간 창이 리셋된 앞 값은 버린다', async () => {
    const h = harness();
    await h.service.planUsage();
    h.now = Date.parse(RESET_5H) - 30_000;
    h.reply = () => json({}, 500);
    expect((await h.service.planUsage())?.stale).toBe(true);
    h.now = Date.parse(RESET_5H) + 1; // 다시 부를 때(1분 뒤)는 아직 아니다
    expect(await h.service.planUsage()).toBeNull();
    expect(h.calls).toHaveLength(2);
  });

  test('Java 판이 저장한 값도 읽는다(리셋 시각 글은 이 PC 의 시간대로 다시 만든다)', async () => {
    const h = harness({ reply: () => json({}, 503) });
    h.settings.set(
      'usage_plan_snapshot',
      JSON.stringify({
        fiveHour: { percent: 77.0, resetsAt: RESET_5H, resetsAtText: '아무 글' },
        sevenDay: { percent: 31.0, resetsAt: null, resetsAtText: null },
        limits: [{ kind: 'session', percent: 77.0, severity: 'warning', resetsAt: RESET_5H, active: true }],
        fetchedAt: '2026-11-12T02:59:00.123456789Z',
      }),
    );
    expect(await h.service.planUsage()).toEqual({
      fiveHour: { percent: 77, resetsAt: RESET_5H, resetsAtText: '11/12 14:00' },
      sevenDay: { percent: 31, resetsAt: null, resetsAtText: null },
      limits: [{ kind: 'session', percent: 77, severity: 'warning', resetsAt: RESET_5H, active: true }],
      fetchedAt: '2026-11-12T02:59:00.123456789Z',
      source: 'api',
      stale: true,
    });
  });

  test('리셋 시각을 모르는 옛 값은 받은 지 5시간이 지나면 버린다', async () => {
    const h = harness({ reply: () => json({}, 503) });
    const at = T0 - 5 * HOUR;
    h.settings.set(
      'usage_plan_snapshot',
      JSON.stringify({ fiveHour: { percent: 5, resetsAt: null }, fetchedAt: new Date(at).toISOString() }),
    );
    expect(await h.service.planUsage()).toBeNull();
    h.now += MIN; // 물러선 뒤 다시
    h.settings.set(
      'usage_plan_snapshot',
      JSON.stringify({ fiveHour: { percent: 5, resetsAt: null }, fetchedAt: new Date(h.now - 5 * HOUR + 1).toISOString() }),
    );
    expect((await h.service.planUsage())?.fiveHour.percent).toBe(5);
  });

  test('USAGE_PLAN_API=false 면 부르지 않는다', async () => {
    const h = harness({ config: { planApi: false } });
    const summary = await h.service.summary();
    expect(h.calls).toHaveLength(0);
    expect(summary.plan).toBeNull();
    expect(summary.planError).toBeNull();
    expect(summary.budget.source).toBe('estimate');
  });

  test('토큰은 응답·오류 글·로그에 실리지 않는다', async () => {
    const logs = spyOn(console, 'log');
    try {
      const h = harness();
      const ok = JSON.stringify(await h.service.summary());
      h.now += 10 * MIN;
      // 헤더 값이 잘못됐다는 오류 글에 토큰이 실려 오는 경우
      h.reply = () => Promise.reject(new TypeError(`Header 'authorization' has invalid value: 'Bearer ${TOKEN}'`));
      const failed = JSON.stringify(await h.service.summary());
      h.now += 10 * MIN;
      h.reply = () => json({ echo: TOKEN }, 401);
      const unauthorized = JSON.stringify(await h.service.summary());
      expect(h.calls).toHaveLength(3);
      expect(h.service.planError()).toBe('HTTP 401');
      for (const text of [
        ok,
        failed,
        unauthorized,
        h.settings.get('usage_plan_snapshot') ?? '',
        ...logs.mock.calls.map((c) => c.join(' ')),
      ]) {
        expect(text).not.toContain(TOKEN);
      }
    } finally {
      logs.mockRestore();
    }
  });

  test('같은 실패는 로그에 한 번만 남긴다', async () => {
    const logs = spyOn(console, 'log');
    try {
      const h = harness({ home: homeWith(null) });
      for (let i = 0; i < 3; i++) {
        await h.service.planUsage();
        h.now += MIN;
      }
      const lines = logs.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('구독 사용률'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('인증 파일(~/.claude/.credentials.json) 없음');
    } finally {
      logs.mockRestore();
    }
  });

  test('재시작 직후 실패해 받아 둔 값을 쓰면 로그도 「앞 값으로 표시」라고 적는다', async () => {
    const h = harness();
    await h.service.planUsage();
    h.reply = () => json({}, 503);
    const logs = spyOn(console, 'log');
    try {
      expect((await h.restart().planUsage())?.stale).toBe(true);
      const line = logs.mock.calls.map((c) => c.join(' ')).find((l) => l.includes('구독 사용률을 읽지 못했습니다'));
      expect(line).toContain('(앞 값으로 표시): HTTP 503');
    } finally {
      logs.mockRestore();
    }
  });

  test('받은 시각을 읽을 수 없는 저장 값은 쓰지 않는다(버려지지 않고 새 SDK 값을 막는다)', async () => {
    const h = harness(); // 막 띄웠다: 앞 값이 없어 실패하면 저장 값을 읽는다
    h.settings.set('usage_plan_snapshot', JSON.stringify({ fiveHour: { percent: 95, resetsAt: null } }));
    h.reply = () => json({}, 503);
    expect(await h.service.planUsage()).toBeNull();
    // 새 SDK 값이 오면 그것을 쓴다
    h.usage.notePlan({
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      utilization: 0.3,
      resetsAt: Math.floor(Date.parse(RESET_5H) / 1000),
    });
    expect((await h.service.planUsage())?.fiveHour.percent).toBe(30);
  });

  test('받은 값의 5시간 창이 이미 지났어도 3분 동안은 다시 부르지 않는다', async () => {
    const h = harness();
    h.reply = () => json({ ...API_BODY, five_hour: { utilization: 10, resets_at: '2026-11-12T02:00:00+00:00' } }); // T0 보다 앞
    await h.service.planUsage(); // 받았지만 창이 이미 지난 값(다음 조회에서 버려진다)
    h.now += MIN;
    expect(await h.service.planUsage()).toBeNull(); // 여기서 버린다
    h.now += MIN;
    await h.service.planUsage();
    expect(h.calls).toHaveLength(1); // 버렸어도 받은 지 3분 안에는 다시 부르지 않는다
    h.now += MIN + 1;
    await h.service.planUsage();
    expect(h.calls).toHaveLength(2);
  });
});

// ── SDK 의 한도 정보(rate_limit_event) ─────────────────────────────

describe('실행 중 받은 SDK 한도 정보로 채우기', () => {
  /** 한도 이벤트의 리셋 시각은 초 단위다: 2026-11-12 14:00 (서울) */
  const resetSec = Math.floor(Date.parse(RESET_5H) / 1000);

  test('인증 파일이 없으면 실행 중 받은 사용률을 쓴다(macOS 는 토큰이 키체인에 있다)', async () => {
    const h = harness({ home: homeWith(null) });
    h.usage.notePlan({
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      utilization: 0.82,
      resetsAt: resetSec,
      surpassedThreshold: 0.8,
    });
    const summary = await h.service.summary();
    expect(summary.plan).toEqual({
      fiveHour: { percent: 82, resetsAt: '2026-11-12T05:00:00.000Z', resetsAtText: '11/12 14:00' },
      sevenDay: null,
      limits: [],
      fetchedAt: new Date(T0).toISOString(),
      source: 'sdk',
    });
    expect(summary.budget).toMatchObject({ source: 'plan', usedPct: 82, remainingPct: 18 });
    expect(summary.planError).toBeNull();
    expect(h.service.planError()).toBe('인증 파일(~/.claude/.credentials.json) 없음');
    // 받은 지 3분이 넘으면 「이전 값」
    h.now += 3 * MIN + 1;
    expect((await h.service.planUsage())?.stale).toBe(true);
  });

  test('뒤에 온 다른 창(7일)의 이벤트가 5시간 창의 사용률을 덮지 않는다', async () => {
    const h = harness({ home: homeWith(null) });
    h.usage.notePlan({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: resetSec });
    h.now += MIN;
    h.usage.notePlan({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.6, resetsAt: resetSec + 3 * 24 * 3600 });
    expect((await h.service.planUsage())?.fiveHour.percent).toBe(85);
    expect(h.usage.plan()?.info.rateLimitType).toBe('seven_day'); // 마지막 이벤트는 그대로 남는다
  });

  test('사용률이 없거나(경고 문턱 아래) 5시간 창이 아니면 쓰지 않는다', () => {
    const at = new Date(T0);
    expect(planFromSdk(null, T0, SEOUL)).toBeNull();
    expect(planFromSdk({ at, info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec } }, T0, SEOUL)).toBeNull();
    expect(
      planFromSdk({ at, info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.9, resetsAt: resetSec } }, T0, SEOUL),
    ).toBeNull();
    expect(planFromSdk({ at, info: { status: 'allowed_warning', utilization: 0.9, resetsAt: resetSec } }, T0, SEOUL)).toBeNull();
  });

  test('거부는 100%, 1 을 넘는 비율도 100% 까지', () => {
    const at = new Date(T0);
    expect(
      planFromSdk({ at, info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetSec } }, T0, SEOUL)?.fiveHour.percent,
    ).toBe(100);
    expect(
      planFromSdk({ at, info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 1.2, resetsAt: resetSec } }, T0, SEOUL)
        ?.fiveHour.percent,
    ).toBe(100);
    expect(
      planFromSdk(
        { at, info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9234, resetsAt: resetSec } },
        T0,
        SEOUL,
      )?.fiveHour.percent,
    ).toBe(92.3);
  });

  test('5시간 창이 리셋된 값은 버린다(리셋 시각을 모르면 받은 지 5시간)', () => {
    const info = { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.5 };
    const at = new Date(T0);
    expect(planFromSdk({ at, info: { ...info, resetsAt: resetSec } }, Date.parse(RESET_5H) + 1000, SEOUL)).toBeNull();
    expect(planFromSdk({ at, info }, T0 + 5 * HOUR - 1, SEOUL)).toMatchObject({ fiveHour: { percent: 50, resetsAt: null }, stale: true });
    expect(planFromSdk({ at, info }, T0 + 5 * HOUR, SEOUL)).toBeNull();
  });

  test('구독 API 의 앞 값과 SDK 값 중 나중에 받은 것을 쓴다. API 의 새 값이 있으면 그것', async () => {
    const h = harness();
    h.usage.notePlan({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: resetSec });
    expect(await h.service.planUsage()).toMatchObject({ source: 'api', fiveHour: { percent: 42.5 } });

    h.now += 4 * MIN;
    h.reply = () => json({}, 500);
    // SDK 값(T0)이 API 의 앞 값(T0)보다 나중이 아니다
    expect(await h.service.planUsage()).toMatchObject({ source: 'api', stale: true });
    h.usage.notePlan({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.6, resetsAt: resetSec });
    expect(await h.service.planUsage()).toMatchObject({ source: 'sdk', fiveHour: { percent: 60 } });
  });
});

// ── 요약·용량 ─────────────────────────────

describe('사용량 요약', () => {
  function withRows(): Harness {
    const h = harness({ config: { planApi: false } });
    h.record(T0 - 30 * MIN, {
      model: 'opus',
      source: 'agent',
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 1000,
      cacheCreateTokens: 50,
    });
    h.record(T0 - 2 * HOUR, { model: 'sonnet', source: 'research', inputTokens: 10, outputTokens: 5, limitHit: true });
    h.record(T0 - 6 * HOUR, { model: 'sonnet', source: 'agent', inputTokens: 5000, outputTokens: 100 });
    h.record(T0 - 3 * 24 * HOUR, { model: 'haiku', source: 'workspace', inputTokens: 7, outputTokens: 3 });
    h.record(T0 - 8 * 24 * HOUR, { model: 'haiku', source: 'workspace', inputTokens: 9_999, outputTokens: 9_999 });
    return h;
  }

  test('5시간·24시간·7일 합계, 모델별(많은 순)·출처별(처음 나온 순)·시간대별, 한도 횟수', async () => {
    const h = withRows();
    const s = await h.service.summary();
    expect(s.windows).toEqual({
      '5h': { calls: 2, in: 1160, out: 15 },
      '24h': { calls: 3, in: 6160, out: 115 },
      '7d': { calls: 4, in: 6167, out: 118 },
    });
    expect(s.byModel24h).toEqual([
      { model: 'sonnet', calls: 2, in: 5010, out: 105 },
      { model: 'opus', calls: 1, in: 1150, out: 10 },
    ]);
    expect(s.bySource24h).toEqual([
      { source: 'agent', calls: 2, in: 6150, out: 110 },
      { source: 'research', calls: 1, in: 10, out: 5 },
    ]);
    const hourly = Array<number>(24).fill(0);
    hourly[23] = 1160;
    hourly[21] = 15;
    hourly[17] = 5100;
    expect(s.hourly24h).toEqual(hourly);
    expect(s.limitHits24h).toBe(1);
    expect(s.limit).toEqual({ active: false, until: null, untilText: null, lastHitAt: null, message: null });
    expect(s.budget).toEqual({ source: 'estimate', capacity: 2_000_000, used: 1175, usedPct: 0, remainingPct: 100, learned: false });
    expect(s.plan).toBeNull();
    expect(s.planError).toBeNull();
  });

  test('한도에 걸리면 그때의 5시간 사용량을 용량으로 배우고, 한도 동안 추정치는 100%', async () => {
    const h = withRows();
    const until = h.usage.noteLimit(new Date(T0 + HOUR), "You've hit your session limit");
    expect(h.settings.get('usage_window_capacity')).toBe('1175');
    expect(h.service.capacity()).toBe(1175);
    expect(h.service.capacityLearned()).toBe(true);
    const s = await h.service.summary(); // 한도에 걸리면 요약 캐시를 버린다
    expect(s.limit).toMatchObject({ active: true, until: until.toISOString(), message: "You've hit your session limit" });
    expect(s.budget).toEqual({ source: 'estimate', capacity: 1175, used: 1175, usedPct: 100, remainingPct: 0, learned: true });

    // 리셋 뒤 5시간 창이 비면 0%
    h.now = T0 + 6 * HOUR;
    expect((await h.service.summary()).budget).toEqual({
      source: 'estimate',
      capacity: 1175,
      used: 0,
      usedPct: 0,
      remainingPct: 100,
      learned: true,
    });
  });

  test('5시간 창이 아닌 한도(7일·Opus 주간)에서는 용량을 배우지 않는다', () => {
    const h = withRows();
    h.usage.notePlan({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: Math.floor((T0 + 3 * 24 * HOUR) / 1000) });
    h.usage.noteLimit(new Date(T0 + 3 * 24 * HOUR), 'weekly limit');
    expect(h.settings.has('usage_window_capacity')).toBe(false);
    // 5시간 창의 거부면 배운다
    h.usage.notePlan({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor((T0 + HOUR) / 1000) });
    h.usage.noteLimit(new Date(T0 + HOUR), 'session limit');
    expect(h.settings.get('usage_window_capacity')).toBe('1175');
  });

  test('한도에 걸리면 용량을 배우지 않아도 요약 캐시를 버린다', async () => {
    const h = harness({ config: { planApi: false } });
    expect((await h.service.summary()).limit.active).toBe(false); // 캐시에 들어간다
    h.usage.noteLimit(new Date(T0 + HOUR), 'limit'); // 기록이 없어 배우지 않는다
    expect(h.settings.has('usage_window_capacity')).toBe(false);
    expect((await h.service.summary()).limit.active).toBe(true);
  });

  test('기록이 없을 때 걸린 한도는 용량을 배우지 않는다', () => {
    const h = harness({ config: { planApi: false, windowBudgetTokens: 900_000 } });
    h.usage.noteLimit(null, 'limit');
    expect(h.settings.has('usage_window_capacity')).toBe(false);
    expect(h.service.capacity()).toBe(900_000);
    expect(h.service.capacityLearned()).toBe(false);
  });

  test('저장된 용량이 잘못된 값이면 설정 예산(배운 것으로는 본다 — Java 와 같다)', () => {
    const h = harness({ config: { planApi: false } });
    for (const [value, capacity] of [
      ['abc', 2_000_000],
      ['0', 2_000_000],
      ['-5', 2_000_000],
      [' 5000 ', 5000],
    ] as const) {
      h.settings.set('usage_window_capacity', value);
      expect(h.service.capacity()).toBe(capacity);
      expect(h.service.capacityLearned()).toBe(true);
    }
    h.settings.set('usage_window_capacity', ' ');
    expect(h.service.capacityLearned()).toBe(false);
  });

  test('추정치는 용량에 대한 비율(100% 까지)', async () => {
    const h = harness({ config: { planApi: false, windowBudgetTokens: 1000 } });
    h.record(T0 - MIN, { inputTokens: 250, outputTokens: 4 });
    expect((await h.service.summary()).budget).toMatchObject({ usedPct: 25, remainingPct: 75 });
    h.now += 10_000;
    h.record(T0, { inputTokens: 5000 });
    expect((await h.service.summary()).budget).toMatchObject({ usedPct: 100, remainingPct: 0 });
  });

  test('요약은 10초 동안 다시 계산하지 않는다', async () => {
    const h = harness({ config: { planApi: false } });
    expect((await h.service.summary()).windows['5h'].calls).toBe(0);
    h.record(T0, { inputTokens: 1 });
    h.now += 10_000 - 1;
    expect((await h.service.summary()).windows['5h'].calls).toBe(0);
    h.now += 1;
    expect((await h.service.summary()).windows['5h'].calls).toBe(1);
  });
});
