import { and, count, desc, eq, inArray } from 'drizzle-orm';

import type { PrReviewFindingView, PrReviewView, ReviewEngine, ReviewSeverity } from '../api/agent.ts';
import type { Db } from '../db/open.ts';
import { prReview } from '../db/schema.ts';

/**
 * PR 리뷰 기록 저장소(`pr_review` — 리뷰 회차마다 한 행). 세션 상세 화면의 「리뷰」 절과,
 * 「이미 리뷰한 head 는 다시 리뷰하지 않는다」 판정이 읽는다. 끝난 세션을 다시 시작하면 그 세션의 행은
 * `IssueSessionStore.restartIfFinished` 가 지운다.
 */

export type PrReviewRow = typeof prReview.$inferSelect;

export type ReviewVerdict = PrReviewView['verdict'];

/** 새 리뷰 행에 넣는 값. */
export interface NewPrReview {
  readonly sessionId: number;
  readonly round: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly patchId: string | null;
  readonly engine: ReviewEngine;
  readonly level: string;
  readonly ranOk: boolean;
  readonly why: string | null;
  readonly raw: string | null;
  readonly findings: readonly PrReviewFindingView[];
  readonly verdict: ReviewVerdict;
  /** 그 회차의 권한 거부 수(차례마다의 `denials` 합 — 3.7.0 이 적은 행은 도구 오류도 셌다). 주지 않으면 0 */
  readonly denials?: number;
}

/** 세션 상세에 싣는 리뷰 행 수(최근 순). */
export const REVIEW_LIST_MAX = 20;

const ENGINES: readonly string[] = ['code-review', 'builtin', 'rules'];
const SEVERITIES: readonly string[] = ['important', 'pre_existing', 'nit'];

export class PrReviewStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  insert(r: NewPrReview): PrReviewRow {
    return this.#db
      .insert(prReview)
      .values({ ...r, findings: JSON.stringify(r.findings), denials: r.denials ?? 0, createdAt: new Date(this.#now()) })
      .returning()
      .get();
  }

  find(id: number): PrReviewRow | null {
    return this.#db.select().from(prReview).where(eq(prReview.id, id)).get() ?? null;
  }

  /** 그 세션의 리뷰 행 수 — 다음 회차 번호는 이것 + 1. */
  countFor(sessionId: number): number {
    return this.#db.select({ n: count() }).from(prReview).where(eq(prReview.sessionId, sessionId)).get()?.n ?? 0;
  }

  /** 그 세션의 리뷰 행(최근 순). */
  listFor(sessionId: number, limit: number = REVIEW_LIST_MAX): PrReviewRow[] {
    return this.#db.select().from(prReview).where(eq(prReview.sessionId, sessionId)).orderBy(desc(prReview.id)).limit(limit).all();
  }

  /** 이 세션이 이 head 를 리뷰한 마지막 행(없으면 null) — 같은 head 를 다시 리뷰하지 않는 근거. */
  latestForHead(sessionId: number, headSha: string): PrReviewRow | null {
    return (
      this.#db
        .select()
        .from(prReview)
        .where(and(eq(prReview.sessionId, sessionId), eq(prReview.headSha, headSha)))
        .orderBy(desc(prReview.id))
        .limit(1)
        .get() ?? null
    );
  }

  /** 리뷰 지적 수정의 결과를 적는다: 지적마다의 처리(`disposition`)와 수정 세션의 반박 글. 행이 없으면 false. */
  setOutcome(id: number, findings: readonly PrReviewFindingView[], rebuttal: string | null): boolean {
    const rows = this.#db
      .update(prReview)
      .set({ findings: JSON.stringify(findings), rebuttal })
      .where(eq(prReview.id, id))
      .returning({ id: prReview.id })
      .all();
    return rows.length === 1;
  }

  /** 그 세션들의 리뷰 행을 지운다(시험·정리용 — 다시 시작할 때의 지우기는 세션 저장소가 같은 구간에서 한다). */
  deleteFor(sessionIds: readonly number[]): void {
    if (sessionIds.length > 0) {
      this.#db
        .delete(prReview)
        .where(inArray(prReview.sessionId, [...sessionIds]))
        .run();
    }
  }
}

/**
 * 저장된 지적(JSON)을 읽는다. 모양이 어긋난 항목은 버린다 — 손으로 고친 값·옛 판의 값이 화면을 깨지 않게.
 * 읽지 못하면 빈 목록.
 */
export function findingsOf(row: Pick<PrReviewRow, 'findings'>): PrReviewFindingView[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.findings);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: PrReviewFindingView[] = [];
  for (const f of parsed as unknown[]) {
    if (typeof f !== 'object' || f === null) {
      continue;
    }
    const v = f as Record<string, unknown>;
    if (
      typeof v.file !== 'string' ||
      typeof v.summary !== 'string' ||
      !SEVERITIES.includes(v.severity as string) ||
      !ENGINES.includes(v.source as string)
    ) {
      continue;
    }
    out.push({
      source: v.source as ReviewEngine,
      file: v.file,
      line: typeof v.line === 'number' && Number.isFinite(v.line) ? v.line : null,
      severity: v.severity as ReviewSeverity,
      summary: v.summary,
      scenario: typeof v.scenario === 'string' ? v.scenario : null,
      inRange: v.inRange === true,
      disposition: v.disposition === 'fix' || v.disposition === 'rebutted' ? v.disposition : null,
    });
  }
  return out;
}

/** 화면에 내려가는 리뷰 한 회차(`api/agent.ts` 의 `PrReviewView`). */
export function reviewView(row: PrReviewRow): PrReviewView {
  return {
    id: row.id,
    round: row.round,
    headSha: row.headSha,
    engine: row.engine === 'builtin' ? 'builtin' : row.engine === 'rules' ? 'rules' : 'code-review',
    level: row.level,
    ranOk: row.ranOk,
    why: row.why,
    verdict: row.verdict === 'pass' || row.verdict === 'fail' ? row.verdict : 'none',
    findings: findingsOf(row),
    rebuttal: row.rebuttal,
    raw: row.raw,
    denials: row.denials,
    createdAt: row.createdAt.toISOString(),
  };
}
