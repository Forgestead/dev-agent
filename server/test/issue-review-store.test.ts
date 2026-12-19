import { afterEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';

import type { PrReviewFindingView } from '../src/api/agent.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { prReview } from '../src/db/schema.ts';
import { findingsOf, type NewPrReview, PrReviewStore, reviewView } from '../src/issue/review-store.ts';
import { DONE, FIXING, NEW } from '../src/issue/session.ts';
import { IssueSessionStore } from '../src/issue/session-store.ts';

const databases: AppDatabase[] = [];
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

function open(): { db: AppDatabase; reviews: PrReviewStore; sessions: IssueSessionStore } {
  const db = openMemoryDatabase();
  databases.push(db);
  let t = Date.UTC(2026, 11, 7, 0, 0, 0);
  const now = () => (t += 1000);
  return { db, reviews: new PrReviewStore(db.db, now), sessions: new IssueSessionStore(db.db, now) };
}

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

const finding = (over: Partial<PrReviewFindingView> = {}): PrReviewFindingView => ({
  source: 'code-review',
  file: 'src/stats.js',
  line: 10,
  severity: 'important',
  summary: '빈 배열이면 0 으로 나눈다',
  scenario: 'mean([]) 가 NaN',
  inRange: true,
  disposition: null,
  ...over,
});

const row = (over: Partial<NewPrReview> = {}): NewPrReview => ({
  sessionId: 1,
  round: 1,
  headSha: HEAD,
  baseSha: BASE,
  patchId: 'c'.repeat(40),
  engine: 'code-review',
  level: 'low',
  ranOk: true,
  why: null,
  raw: 'src/stats.js:10 — important — 빈 배열이면 0 으로 나눈다',
  findings: [finding()],
  verdict: 'fail',
  ...over,
});

describe('PR 리뷰 저장소', () => {
  test('넣고, 화면 모양으로 읽는다', () => {
    const { reviews } = open();
    const made = reviews.insert(row());
    expect(made.id).toBeGreaterThan(0);
    expect(reviews.find(made.id)).toEqual(made);
    expect(reviewView(made)).toEqual({
      id: made.id,
      round: 1,
      headSha: HEAD,
      engine: 'code-review',
      level: 'low',
      ranOk: true,
      why: null,
      verdict: 'fail',
      findings: [finding()],
      rebuttal: null,
      raw: 'src/stats.js:10 — important — 빈 배열이면 0 으로 나눈다',
      denials: 0,
      createdAt: made.createdAt.toISOString(),
    });
  });

  test('권한 거부·도구 오류 수를 적는다 — 주지 않으면 0', () => {
    const { reviews } = open();
    expect(reviews.insert(row()).denials).toBe(0);
    const made = reviews.insert(row({ round: 2, denials: 3 }));
    expect(made.denials).toBe(3);
    expect(reviewView(made).denials).toBe(3);
  });

  test('세션별로 세고, 최근 순으로 상한까지 돌려준다', () => {
    const { reviews } = open();
    for (let round = 1; round <= 3; round++) {
      reviews.insert(row({ round }));
    }
    reviews.insert(row({ sessionId: 2 }));
    expect(reviews.countFor(1)).toBe(3);
    expect(reviews.countFor(2)).toBe(1);
    expect(reviews.countFor(9)).toBe(0);
    expect(reviews.listFor(1).map((r) => r.round)).toEqual([3, 2, 1]);
    expect(reviews.listFor(1, 2).map((r) => r.round)).toEqual([3, 2]);
  });

  test('head 로 마지막 행을 찾는다 — 다른 세션·다른 head 의 것은 아니다', () => {
    const { reviews } = open();
    const other = 'd'.repeat(40);
    reviews.insert(row({ verdict: 'none', ranOk: false }));
    const second = reviews.insert(row({ round: 2, verdict: 'pass', findings: [] }));
    reviews.insert(row({ round: 3, headSha: other }));
    reviews.insert(row({ sessionId: 2, headSha: HEAD }));
    expect(reviews.latestForHead(1, HEAD)?.id).toBe(second.id);
    expect(reviews.latestForHead(1, 'e'.repeat(40))).toBeNull();
    expect(reviews.latestForHead(3, HEAD)).toBeNull();
  });

  test('수정 결과(처리·반박)를 적는다', () => {
    const { reviews } = open();
    const made = reviews.insert(row());
    expect(reviews.setOutcome(made.id, [finding({ disposition: 'rebutted' })], '의도된 동작입니다')).toBe(true);
    const read = reviews.find(made.id)!;
    expect(findingsOf(read)[0]!.disposition).toBe('rebutted');
    expect(read.rebuttal).toBe('의도된 동작입니다');
    expect(reviews.setOutcome(9999, [], null)).toBe(false);
  });

  test('저장된 지적이 깨져 있으면 읽을 수 있는 것만 — 화면을 깨지 않는다', () => {
    const { db, reviews } = open();
    const made = reviews.insert(row());
    const write = (text: string) => db.db.update(prReview).set({ findings: text }).where(eq(prReview.id, made.id)).run();
    write('not json');
    expect(findingsOf(reviews.find(made.id)!)).toEqual([]);
    write('{"a":1}');
    expect(findingsOf(reviews.find(made.id)!)).toEqual([]);
    write(
      JSON.stringify([
        null,
        3,
        { file: 'a.js' },
        { ...finding(), severity: 'critical' },
        { ...finding(), line: 'x', scenario: 7, inRange: 'yes', disposition: 'done' },
      ]),
    );
    expect(findingsOf(reviews.find(made.id)!)).toEqual([finding({ line: null, scenario: null, inRange: false, disposition: null })]);
    // 모르는 엔진·판정 글은 화면 계약의 값으로 접는다
    db.db.update(prReview).set({ engine: '???', verdict: '???' }).where(eq(prReview.id, made.id)).run();
    expect(reviewView(reviews.find(made.id)!)).toMatchObject({ engine: 'code-review', verdict: 'none' });
  });

  test('끝난 세션을 다시 시작하면 그 세션의 리뷰 행을 지운다 — 다른 세션·거부된 재시작은 그대로', () => {
    const { reviews, sessions } = open();
    const make = (n: number, state: string) =>
      sessions.insertIgnore({
        projectPath: 'acme/shop',
        issueNumber: n,
        issueTitle: `이슈 ${n}`,
        issueUrl: null,
        defaultBranch: 'main',
        state,
      })!;
    const done = make(1, DONE);
    const other = make(2, DONE);
    const running = make(3, FIXING);
    for (const s of [done, other, running]) {
      reviews.insert(row({ sessionId: s.id }));
      reviews.insert(row({ sessionId: s.id, round: 2 }));
    }
    expect(sessions.restartIfFinished(done.id, '다시')).toBe(true);
    expect(sessions.find(done.id)!.state).toBe(NEW);
    expect(reviews.countFor(done.id)).toBe(0);
    expect(reviews.countFor(other.id)).toBe(2);
    // 진행 중인 세션은 다시 시작되지 않고 행도 남는다
    expect(sessions.restartIfFinished(running.id, 'x')).toBe(false);
    expect(reviews.countFor(running.id)).toBe(2);
    reviews.deleteFor([other.id, running.id]);
    expect(reviews.countFor(other.id) + reviews.countFor(running.id)).toBe(0);
    reviews.deleteFor([]);
  });
});
