import { afterEach, describe, expect, test } from 'bun:test';

import type { MergeGateView, PrReviewFindingView } from '../src/api/agent.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { issueSession, prReview } from '../src/db/schema.ts';
import { automationStats, parseStatsDays, STATS_SESSION_MAX, waitReasonGroup } from '../src/issue/stats.ts';
import {
  REASON_AUTO_TRIED_PASSED,
  REASON_OBSERVE_WOULD_MERGE,
  REASON_REVIEW_OFF,
  REASON_REVIEW_PASSED,
  reasonFixFailed,
  reasonForeign,
  reasonGateHeld,
  reasonMergeFailed,
  reasonObserveHold,
  reasonReviewed,
  reasonTimeout,
} from '../src/issue/texts.ts';

/** 이슈 자동화 통계(`GET /api/issue-automation/stats`의 계산). 메모리 DB 에 세션·리뷰 행을 넣어 센다. */
const NOW = new Date(Date.UTC(2026, 11, 7, 12, 0, 0));
const DAY = 24 * 60 * 60 * 1000;
let database: AppDatabase;
let n = 0;
afterEach(() => database?.close());

function open(): AppDatabase {
  database = openMemoryDatabase();
  n = 0;
  return database;
}

type SessionFields = Partial<typeof issueSession.$inferInsert>;
function session(fields: SessionFields): number {
  n++;
  const row = database.db
    .insert(issueSession)
    .values({
      projectPath: 'acme/shop',
      issueNumber: n,
      state: 'DONE',
      prAutomation: true,
      prOpenedAt: new Date(NOW.getTime() - DAY),
      ...fields,
    })
    .returning({ id: issueSession.id })
    .get();
  return row.id;
}

function gate(wouldMerge: boolean, held: string[] = [], extra: Partial<MergeGateView> = {}): string {
  const keys = ['target', 'same', 'ci', 'review', 'risk', 'state', 'brake'] as const;
  const view: MergeGateView = {
    headSha: 'a'.repeat(40),
    mode: 'observe',
    wouldMerge,
    items: keys.map((key) => ({ key, name: key, ok: !held.includes(key), detail: null })),
    at: NOW.toISOString(),
    ...extra,
  };
  return JSON.stringify(view);
}

function finding(
  severity: PrReviewFindingView['severity'],
  inRange: boolean,
  disposition: PrReviewFindingView['disposition'] = null,
): PrReviewFindingView {
  return { source: 'code-review', file: 'a.js', line: 1, severity, summary: 's', scenario: null, inRange, disposition };
}

function review(sessionId: number, findings: string): void {
  database.db
    .insert(prReview)
    .values({
      sessionId,
      round: 1,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      engine: 'code-review',
      level: 'low',
      verdict: 'fail',
      findings,
    })
    .run();
}

describe('기간(days)', () => {
  test('비었거나 숫자가 아니면 30, 정수로 자르고 1~365', () => {
    expect([parseStatsDays(null), parseStatsDays(''), parseStatsDays('abc'), parseStatsDays('Infinity'), parseStatsDays('NaN')]).toEqual([
      30, 30, 30, 30, 30,
    ]);
    expect([
      parseStatsDays('7'),
      parseStatsDays(' 7.9 '),
      parseStatsDays('0'),
      parseStatsDays('-5'),
      parseStatsDays('366'),
      parseStatsDays('1e9'),
    ]).toEqual([7, 7, 1, 1, 365, 365]);
  });
});

describe('병합 대기 까닭 묶기', () => {
  test('첫 구절만 — 괄호·뒤쪽 글(파일·오류·GitHub 문구)·숫자를 뗀다', () => {
    expect(waitReasonGroup(REASON_REVIEW_PASSED)).toBe('CI·리뷰 통과 — 자동 병합 꺼짐');
    // 통과 계열은 둘째 구절로 가른다(PR #33 리뷰) — 걸린 항목 이름(괄호)은 지운다
    expect(waitReasonGroup(REASON_OBSERVE_WOULD_MERGE)).toBe('CI·리뷰 통과 — 관찰 모드: 자동이었다면 병합');
    expect(waitReasonGroup(reasonObserveHold(['리뷰', '위험'], false))).toBe('CI·리뷰 통과 — 관찰 모드: 자동이었다면 보류');
    expect(waitReasonGroup(reasonGateHeld(['브레이크'], true))).toBe('검사 명령·리뷰 통과 — 자동 병합 보류');
    expect(waitReasonGroup(REASON_REVIEW_OFF)).toBe('CI 통과 — 리뷰 꺼짐');
    expect(waitReasonGroup(REASON_AUTO_TRIED_PASSED)).toBe('CI 통과 — 자동 병합을 시도한 커밋이라 다시 하지 않음');
    expect([waitReasonGroup(reasonReviewed(1)), waitReasonGroup(reasonReviewed(12))]).toEqual(['리뷰 지적 N건', '리뷰 지적 N건']);
    expect(waitReasonGroup(reasonFixFailed('/Users/me/work/x 에서 실패'))).toBe('수정 세션 실패');
    expect(waitReasonGroup(reasonMergeFailed(405, 'Merge commits are not allowed'))).toBe('병합 실패');
    expect(waitReasonGroup(reasonForeign('c'.repeat(40)))).toBe('다른 커밋이 들어옴');
    expect(waitReasonGroup(reasonTimeout(60))).toBe('CI 시간 초과');
    expect(waitReasonGroup('짝이 없는 (괄호 뒤는 버림')).toBe('짝이 없는');
    expect([waitReasonGroup(null), waitReasonGroup('  '), waitReasonGroup('(만 괄호)')]).toEqual([
      '(까닭 없음)',
      '(까닭 없음)',
      '(까닭 없음)',
    ]);
  });
});

describe('automationStats', () => {
  test('빈 DB', () => {
    const d = open();
    expect(automationStats(d.db, 30, NOW)).toEqual({
      days: 30,
      prs: 0,
      merged: { auto: 0, humanButton: 0, humanGithub: 0, unexpected: 0 },
      waiting: [],
      reviews: { rounds: 0, important: 0, other: 0, fixed: 0, rebutted: 0 },
      observe: { wouldMerge: 0, humanMerged: 0, wouldHold: 0, held: [] },
    });
  });

  test('기간은 PR 을 올린 시각, 자동화 세션만, 병합 종류별', () => {
    const d = open();
    session({ mergeKind: 'auto' });
    session({ mergeKind: 'human_button' });
    session({ mergeKind: 'human_button' });
    session({ mergeKind: 'human_github' });
    session({ mergeKind: 'unexpected' });
    session({ state: 'CI_WAIT' }); // 아직 병합 전
    session({ mergeKind: 'human_button', prOpenedAt: new Date(NOW.getTime() - 31 * DAY) }); // 기간 밖
    session({ mergeKind: 'human_button', prOpenedAt: null }); // PR 을 올린 시각 없음(옛 행)
    session({ mergeKind: 'human_button', prAutomation: false }); // 자동화를 끈 세션
    const s = automationStats(d.db, 30, NOW);
    expect(s.prs).toBe(6);
    expect(s.merged).toEqual({ auto: 1, humanButton: 2, humanGithub: 1, unexpected: 1 });
    expect(automationStats(d.db, 365, NOW).prs).toBe(7);
  });

  test('병합 대기 까닭: 지금 병합 대기인 세션 전부(기간과 무관), 첫 구절(통과 계열은 둘째 구절까지)로 묶어 많은 순 10개', () => {
    const d = open();
    session({ state: 'MERGE_WAIT', waitReason: reasonReviewed(2) });
    session({ state: 'MERGE_WAIT', waitReason: reasonReviewed(5), prOpenedAt: new Date(NOW.getTime() - 400 * DAY) });
    session({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    session({ state: 'MERGE_WAIT', waitReason: null });
    session({ state: 'DONE', waitReason: REASON_REVIEW_PASSED }); // 끝난 세션의 남은 까닭은 세지 않는다
    for (let i = 0; i < 12; i++) {
      session({ state: 'MERGE_WAIT', waitReason: `까닭${String.fromCharCode(65 + i)} — 뒤` });
    }
    const waiting = automationStats(d.db, 30, NOW).waiting;
    expect(waiting).toHaveLength(10);
    expect(waiting.slice(0, 3)).toEqual([
      { reason: '리뷰 지적 N건', count: 2 },
      { reason: '(까닭 없음)', count: 1 },
      { reason: 'CI·리뷰 통과 — 자동 병합 꺼짐', count: 1 },
    ]);
  });

  test('리뷰: 회차 수, 범위 안 지적만 심각도·처리별, 깨진 지적은 회차만 센다', () => {
    const d = open();
    const a = session({});
    const b = session({});
    const old = session({ prOpenedAt: new Date(NOW.getTime() - 40 * DAY) });
    review(a, JSON.stringify([finding('important', true, 'fix'), finding('nit', true), finding('important', false)]));
    review(a, JSON.stringify([finding('important', true, 'rebutted'), finding('pre_existing', true, null)]));
    review(b, '{깨짐');
    review(b, JSON.stringify({ not: 'array' }));
    review(old, JSON.stringify([finding('important', true, 'fix')])); // 기간 밖 세션
    expect(automationStats(d.db, 30, NOW).reviews).toEqual({ rounds: 4, important: 2, other: 2, fixed: 1, rebutted: 1 });
  });

  test('관찰: 첫 평가로 센다, 사람이 실제로 병합한 것, 걸린 항목은 첫 평가일 때만', () => {
    const d = open();
    session({ mergeGate: gate(true), mergeKind: 'human_button' });
    session({ mergeGate: gate(true), mergeKind: 'human_github' });
    session({ mergeGate: gate(true) }); // 아직 병합 전
    session({ mergeGate: gate(false, ['risk', 'ci']) });
    session({ mergeGate: gate(false, ['risk']), mergeKind: 'human_button' });
    // 다시 평가한 세션: 첫 평가가 통과였으면 통과로 센다(마지막이 보류여도)
    session({
      mergeGate: gate(false, ['state'], { first: { headSha: 'b'.repeat(40), wouldMerge: true, at: NOW.toISOString() } }),
      mergeKind: 'unexpected',
    });
    // 첫 평가가 보류였고 다시 평가함 — 걸린 항목은 마지막 평가의 것이라 세지 않는다
    session({ mergeGate: gate(false, ['brake'], { first: { headSha: 'b'.repeat(40), wouldMerge: false, at: NOW.toISOString() } }) });
    session({ mergeGate: gate(true, [], { mode: 'on' }), mergeKind: 'auto' }); // 켬 모드는 관찰이 아니다
    session({ mergeGate: '{깨짐' });
    session({ mergeGate: JSON.stringify({ mode: 'observe', wouldMerge: true }) }); // items 없음
    session({ mergeGate: gate(true, [], { first: 'x' as never }) });
    const s = automationStats(d.db, 30, NOW);
    expect(s.observe).toEqual({
      wouldMerge: 4,
      humanMerged: 3,
      wouldHold: 3,
      held: [
        { key: 'risk', count: 2 },
        { key: 'ci', count: 1 },
      ],
    });
    expect(s.merged.auto).toBe(1);
  });

  test(`세션은 기간 안의 최근 ${STATS_SESSION_MAX}건까지`, () => {
    const d = open();
    for (let i = 0; i < STATS_SESSION_MAX + 3; i++) {
      session({ prOpenedAt: new Date(NOW.getTime() - DAY - i * 1000), mergeKind: i < 3 ? 'auto' : null });
    }
    const s = automationStats(d.db, 30, NOW);
    expect(s.prs).toBe(STATS_SESSION_MAX);
    expect(s.merged.auto).toBe(3); // 최근 것부터
  });
});
