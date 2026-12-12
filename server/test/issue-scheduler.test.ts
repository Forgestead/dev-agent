import { repeat } from '@forgestead/agent-core/platform/schedule.ts';
import { describe, expect, test } from 'bun:test';

import { IssueScheduler } from '../src/issue/scheduler.ts';

describe('주기 작업', () => {
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test('앞 실행이 끝난 뒤에 다음 실행을 건다(겹치지 않는다), 예외가 나도 계속 돈다', async () => {
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    const stop = repeat(
      '시험',
      async () => {
        runs++;
        running++;
        maxRunning = Math.max(maxRunning, running);
        await tick(15);
        running--;
        if (runs === 1) {
          throw new Error('한 번 실패');
        }
      },
      { initialDelayMs: 0, delayMs: 1 },
    );
    await tick(80);
    stop();
    const seen = runs;
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(maxRunning).toBe(1);
    await tick(40);
    expect(runs).toBeLessThanOrEqual(seen + 1); // 멈춘 뒤에는 돌던 한 번까지만
  });

  test('이슈 스케줄러: 켜져 있을 때만 스캔·확인 재촉·PR 확인을 돈다', async () => {
    const calls = { scan: 0, remind: 0, pr: 0 };
    const service = (on: boolean) => ({
      enabled: () => on,
      scan: async () => {
        calls.scan++;
        return 0;
      },
      remindWaiting: () => {
        calls.remind++;
      },
      checkPrs: () => {
        calls.pr++;
      },
    });
    const config = { scanIntervalMs: 5, replyPollIntervalMs: 5 };
    const delays = { scanInitialDelayMs: 0, remindInitialDelayMs: 0, prCheckInitialDelayMs: 0 };
    const off = new IssueScheduler(service(false), config, delays);
    off.start();
    await tick(20);
    expect(calls).toEqual({ scan: 0, remind: 0, pr: 0 });

    const on = new IssueScheduler(service(true), config, delays);
    on.start();
    on.start(); // 두 번 불러도 한 벌만
    await tick(40);
    on.stop();
    expect(calls.scan).toBeGreaterThanOrEqual(2);
    expect(calls.remind).toBeGreaterThanOrEqual(2);
    expect(calls.pr).toBe(1); // 주기는 1분(PR_CHECK_MS) — 처음 한 번만 돈다
    const after = { ...calls };
    await tick(30);
    expect(calls).toEqual(after);
  });
});
