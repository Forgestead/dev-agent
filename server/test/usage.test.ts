import { afterEach, describe, expect, test } from 'bun:test';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { claudeUsage } from '../src/db/schema.ts';
import { tokensOf, UsageLog } from '../src/usage/usage-log.ts';

const databases: AppDatabase[] = [];
const memory = () => {
  const d = openMemoryDatabase();
  databases.push(d);
  return d;
};
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

// 한도 안내 문구와 리셋 시각 읽기는 core 의 시험(limit-text)이 본다.
describe('사용량 기록', () => {
  const entry = {
    source: 'agent',
    stage: 'FIX',
    model: 'opus',
    ref: 'shop',
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheCreateTokens: 4,
    limitHit: false,
  };

  test('한 줄을 남긴다. 모델이 비면 default', () => {
    const d = memory();
    const usage = new UsageLog(d.db, () => 1_800_000_000_000);
    usage.record(entry);
    usage.record({ ...entry, model: ' ', limitHit: true });
    const rows = d.db.select().from(claudeUsage).all();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      source: 'agent',
      stage: 'FIX',
      model: 'opus',
      ref: 'shop',
      inputTokens: 1,
      outputTokens: 2,
      cacheRead: 3,
      cacheCreate: 4,
      limitHit: false,
    });
    expect(rows[0]!.at).toEqual(new Date(1_800_000_000_000));
    expect(rows[1]).toMatchObject({ model: 'default', limitHit: true });
  });

  test('기록이 안 돼도 예외를 던지지 않는다', () => {
    const d = memory();
    const usage = new UsageLog(d.db);
    d.sqlite.run('DROP TABLE claude_usage');
    expect(() => usage.record(entry)).not.toThrow();
  });

  test('한도: 리셋 시각까지 걸린 상태다', () => {
    let now = 1_000_000;
    const usage = new UsageLog(memory().db, () => now);
    expect(usage.isLimited()).toBe(false);
    expect(usage.limit()).toBeNull();
    const until = usage.noteLimit(new Date(now + 60_000), '한도');
    expect(until.getTime()).toBe(now + 60_000);
    expect(usage.isLimited()).toBe(true);
    expect(usage.limit()).toMatchObject({ text: '한도', hitAt: new Date(now) });
    now += 60_000;
    expect(usage.isLimited()).toBe(false);
  });

  test('한도: 리셋 시각을 모르거나 이미 지난 값이면 30분 뒤', () => {
    const now = 1_000_000;
    const usage = new UsageLog(memory().db, () => now);
    expect(usage.noteLimit(null, 'x').getTime()).toBe(now + 30 * 60_000);
    expect(usage.noteLimit(new Date(now - 1), 'x').getTime()).toBe(now + 30 * 60_000);
  });

  test('구독 한도 정보는 마지막 것을 기억한다', () => {
    const usage = new UsageLog(memory().db, () => 5);
    expect(usage.plan()).toBeNull();
    usage.notePlan({ status: 'allowed' });
    usage.notePlan({ status: 'allowed_warning', utilization: 0.9 });
    expect(usage.plan()).toEqual({ at: new Date(5), info: { status: 'allowed_warning', utilization: 0.9 } });
  });

  test('기록 조회: 그 시각 이후의 것을 오래된 순으로. 읽지 못하면 빈 목록', () => {
    const d = memory();
    let now = 10_000;
    const usage = new UsageLog(d.db, () => now);
    for (const at of [30_000, 10_000, 20_000]) {
      now = at;
      usage.record({ ...entry, ref: String(at) });
    }
    expect(usage.since(new Date(20_000)).map((r) => r.ref)).toEqual(['20000', '30000']);
    expect(usage.since(new Date(0)).map((r) => r.ref)).toEqual(['10000', '20000', '30000']);
    expect(tokensOf(usage.since(new Date(0))[0]!)).toEqual({ in: 1 + 3 + 4, out: 2 });
    d.sqlite.run('DROP TABLE claude_usage');
    expect(usage.since(new Date(0))).toEqual([]);
  });

  test('한도에 걸리면 등록한 함수를 부른다. 그 함수의 실패는 한도 처리를 막지 않는다', () => {
    const now = 1_000_000;
    const usage = new UsageLog(memory().db, () => now);
    const seen: string[] = [];
    usage.onLimit(() => {
      throw new Error('학습 실패');
    });
    usage.onLimit((state) => seen.push(`${state.text}@${state.until.getTime()}`));
    expect(usage.noteLimit(new Date(now + 60_000), '한도').getTime()).toBe(now + 60_000);
    expect(seen).toEqual([`한도@${now + 60_000}`]);
    expect(usage.isLimited()).toBe(true);
  });
});
