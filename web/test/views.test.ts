import type { AgentOverview } from '@api/agent.ts';
import type { UsageSummary } from '@api/usage.ts';
import { describe, expect, test } from 'bun:test';

import { mdLite } from '../src/lib/md-lite.ts';
import { batteryView, chipView, isUsageSummary } from '../src/ui/views.ts';

const totals = { calls: 3, in: 1500, out: 250 };
function usage(over: Partial<UsageSummary> = {}): UsageSummary {
  return {
    windows: { '5h': totals, '24h': { calls: 9, in: 2_500_000, out: 120_000 }, '7d': totals },
    byModel24h: [],
    bySource24h: [],
    hourly24h: [],
    limitHits24h: 0,
    limit: { active: false, until: null, untilText: null, lastHitAt: null, message: null },
    budget: { source: 'estimate', capacity: 2_000_000, used: 1750, usedPct: 0, remainingPct: 100, learned: false },
    plan: null,
    planError: '인증 파일 없음',
    ...over,
  };
}

describe('사용량 배터리', () => {
  test('구독 사용률을 못 읽었으면 추정(~ 와 「추정」, 경고색 없음)', () => {
    const b = batteryView(
      usage({ budget: { source: 'estimate', capacity: 2_000_000, used: 1_900_000, usedPct: 95, remainingPct: 5, learned: true } }),
    );
    expect(b).toMatchObject({ cls: 'ok', width: 5, label: '~5% 추정' });
    expect(b.title).toContain('추정치: 최근 5시간 1.9M / 용량 2.0M 토큰 (한도 시점 학습)');
    expect(b.title).toContain('구독 API 조회 실패: 인증 파일 없음');
    expect(b.title).toContain('24시간 ↑2.5M ↓120k');
  });

  test('구독 사용률: 남은 비율로 색, 이전 값 표시, 창 두 개의 리셋 시각', () => {
    const plan = {
      fiveHour: { percent: 70.4, resetsAt: null, resetsAtText: '12/05 14:00' },
      sevenDay: { percent: 12, resetsAt: null, resetsAtText: '12/09 09:00' },
      limits: [],
      fetchedAt: '',
      source: 'api' as const,
      stale: true,
    };
    const b = batteryView(usage({ plan, budget: { source: 'plan', capacity: 0, used: 0, usedPct: 70, remainingPct: 30, learned: false } }));
    expect(b).toMatchObject({ cls: 'warn', width: 30, label: '30% (이전 값)' });
    expect(b.title).toContain('5시간 창 70% (리셋 12/05 14:00) · 7일 창 12% (리셋 12/09 09:00)');
    expect(
      batteryView(usage({ plan, budget: { source: 'plan', capacity: 0, used: 0, usedPct: 90, remainingPct: 10, learned: false } })).cls,
    ).toBe('err');
  });

  test('저장해 둔 값의 모양: 오류 응답·빈 값은 사용량이 아니다(그리지 않는다)', () => {
    expect(isUsageSummary(usage())).toBe(true);
    expect(isUsageSummary({ ok: false, result: '요청을 처리하지 못했습니다.' })).toBe(false);
    expect(isUsageSummary({ budget: {}, limit: {}, windows: {} })).toBe(false);
    expect(isUsageSummary(null)).toBe(false);
    expect(isUsageSummary('x')).toBe(false);
  });

  test('한도에 걸렸으면 리셋 시각, 조회 실패면 빈 게이지', () => {
    const b = batteryView(usage({ limit: { active: true, until: null, untilText: '14:20', lastHitAt: null, message: null } }));
    expect(b).toMatchObject({ cls: 'err', label: '한도 · 리셋 14:20' });
    expect(b.title.startsWith('사용량 한도 도달 — 리셋 14:20\n')).toBe(true);
    expect(batteryView(null)).toMatchObject({ cls: 'err', width: 0, label: '사용량 조회 실패' });
  });
});

function overview(over: Partial<AgentOverview> = {}): AgentOverview {
  return {
    enabled: true,
    busy: false,
    busyIds: [],
    concurrency: 2,
    slotIds: [],
    prIds: [],
    prAutomation: false,
    activeIds: [],
    activeRefs: [],
    running: {},
    limit: { active: false, until: null, untilText: null, lastHitAt: null, message: null },
    activeId: null,
    activeState: null,
    activeRef: null,
    nextRef: null,
    subscribers: 0,
    sessions: [],
    ...over,
  };
}

describe('에이전트 상태 칩', () => {
  test('조회 실패·꺼짐·유휴(다음 세션)', () => {
    expect(chipView(null)).toEqual({ cls: 'err', text: '에이전트 상태 조회 실패' });
    expect(chipView(overview({ enabled: false }))).toEqual({ cls: 'err', text: '에이전트 비활성' });
    expect(chipView(overview())).toEqual({ cls: '', text: '에이전트 유휴' });
    expect(chipView(overview({ nextRef: 'shop#3' })).text).toBe('에이전트 유휴 · 다음 shop#3');
  });

  test('대표 세션: 상태 이름·색, 작업 중, 외 N건', () => {
    expect(chipView(overview({ activeId: 7, activeIds: [7, 9], busyIds: [7], activeState: 'FIXING', activeRef: 'shop#7' }))).toEqual({
      cls: 'run',
      text: '작업 중 · 수정 중 · shop#7 외 1건',
    });
    expect(chipView(overview({ activeId: 7, activeIds: [7], activeState: 'DESIGN_WAIT', activeRef: 'shop#7' }))).toEqual({
      cls: 'wait',
      text: '설계 확인 대기 · shop#7',
    });
  });

  test('PR 단계 상태의 이름·색', () => {
    const one = (st: string) => chipView(overview({ activeId: 3, activeState: st, activeRef: 'shop#3', activeIds: [3] }));
    expect(one('MERGE_WAIT')).toEqual({ cls: 'wait', text: '병합 대기 · shop#3' });
    expect(one('CI_WAIT')).toEqual({ cls: 'run', text: 'CI 확인 중 · shop#3' });
    expect(one('PR_FIXING')).toEqual({ cls: 'run', text: 'PR 수정 중 · shop#3' });
    expect(one('PR_REVIEWING')).toEqual({ cls: 'run', text: 'PR 리뷰 중 · shop#3' });
    expect(one('MERGING')).toEqual({ cls: 'run', text: '병합 중 · shop#3' });
  });
});

describe('답변용 작은 마크다운', () => {
  test('모든 글을 먼저 이스케이프한다 — 태그·속성 끼워 넣기가 글자로 남는다', () => {
    const html = mdLite('<img src=x onerror=alert(1)> **굵게** `a<b`\n- <script>x</script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<b>굵게</b>');
    expect(html).toContain('<code>a&lt;b</code>');
  });

  test('링크는 http(s) 주소만, 따옴표는 엔티티로 남아 속성을 닫지 못한다', () => {
    const html = mdLite('보기 https://example.com/a"onmouseover="x javascript:alert(1)');
    expect(html).toContain('<a href="https://example.com/a&quot;onmouseover=&quot;x" target="_blank" rel="noopener">');
    expect(html).not.toContain('href="javascript');
  });

  test('제목·목록·표·코드 블록', () => {
    expect(mdLite('# 제목\n1. 하나\n2. 둘')).toBe('<h2>제목</h2><ol><li>하나</li><li>둘</li></ol>');
    expect(mdLite('| a | b |\n|---|---|\n| 1 | 2 |')).toBe(
      '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
    );
    expect(mdLite('```\n<b>\n```')).toBe('<pre><code>&lt;b&gt;\n</code></pre>');
  });
});

describe('플랫폼 관리 대화 합치기', () => {
  const ev = (id: number) => ({ id, sessionId: 1, kind: 'TOOL', message: `e${id}`, detail: null, hasDetail: false, createdAt: '' });
  const base = { thread: 1, turns: [], events: [ev(1), ev(2)], lastEv: 2, liveId: 5, running: null };

  test('증분이면 새 이벤트만 더하고, 처음이거나 차례가 바뀌면 새로', async () => {
    const { mergeThread } = await import('../src/ui/Maintain.tsx');
    const inc = mergeThread(base, { threadId: 1, turns: [], liveId: 5, events: [ev(2), ev(3)] }, true);
    expect(inc.events.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(inc.lastEv).toBe(3);
    const turned = mergeThread(base, { threadId: 1, turns: [], liveId: 6, events: [ev(9)] }, true);
    expect(turned.events.map((e) => e.id)).toEqual([9]);
    const full = mergeThread(base, { threadId: 1, turns: [], liveId: 5, events: [ev(1)] }, false);
    expect([full.events.length, full.lastEv]).toEqual([1, 1]);
    const many = mergeThread(
      { ...base, events: [], lastEv: 0 },
      { threadId: 1, turns: [], liveId: 5, events: Array.from({ length: 350 }, (_, i) => ev(i + 1)) },
      true,
    );
    expect([many.events.length, many.events[0]!.id]).toEqual([300, 51]);
  });
});
