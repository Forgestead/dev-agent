import { and, desc, eq, gte, inArray } from 'drizzle-orm';

import type { IssueAutomationStats } from '../api/settings.ts';
import type { Db } from '../db/open.ts';
import { issueSession, prReview } from '../db/schema.ts';
import { MERGE_WAIT } from './session.ts';

/**
 * 이슈 자동화 통계(설정 → 이슈 자동화, `GET /api/issue-automation/stats`). 읽기만 한다.
 * 기간은 PR 을 올린 시각(`pr_opened_at`)으로 자르고, PR 뒤 자동화로 PR 을 올린 세션만 센다(최근 `STATS_SESSION_MAX` 건까지).
 * 깨진 JSON(관문 평가·리뷰 지적)은 그 값만 건너뛴다 — 통계 하나 때문에 화면이 오류가 되지 않게.
 */

export const STATS_DAYS_DEFAULT = 30;
export const STATS_DAYS_MIN = 1;
export const STATS_DAYS_MAX = 365;
/** 한 번에 읽는 세션 수 상한(기간 안의 최근 것부터) */
export const STATS_SESSION_MAX = 500;
/** 병합 대기 까닭 묶음을 몇 개까지 */
export const STATS_WAIT_TOP = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 까닭을 적지 않은 병합 대기 */
const NO_REASON = '(까닭 없음)';
/** 사람이 병합한 것(관찰 통계의 「그중 사람이 실제로 병합함」) */
const HUMAN_KINDS: ReadonlySet<string> = new Set(['human_button', 'human_github', 'unexpected']);

/** `?days=` — 비었거나 숫자가 아니면 30, 정수로 자르고 1~365 로 맞춘다. */
export function parseStatsDays(text: string | null | undefined): number {
  const v = (text ?? '').trim();
  const n = v === '' ? Number.NaN : Number(v);
  if (!Number.isFinite(n)) {
    return STATS_DAYS_DEFAULT;
  }
  return Math.min(STATS_DAYS_MAX, Math.max(STATS_DAYS_MIN, Math.trunc(n)));
}

/**
 * 병합 대기 까닭을 묶는 열쇠(순수 함수): 괄호 안을 지우고, 첫 「 — 」·「:」·남은 「(」 앞까지, 숫자는 N.
 * 까닭 뒤쪽에는 파일 이름·GitHub 문구·오류 글이 붙으므로(`reasonFixFailed` 등) 첫 구절만 남긴다 — 통계에 경로·오류 글이 실리지 않게.
 * 첫 구절이 「…통과」인 까닭은 둘째 구절의 쉼표 앞까지 남긴다 — 통과 계열은 첫 구절이 모두 같고 뜻은 둘째 구절에 있다
 * (「CI·리뷰 통과 — 자동 병합 꺼짐」·「— 관찰 모드: 자동이었다면 병합」·「— 자동 병합 보류」, PR #33 리뷰). 둘째 구절은 고정 문구다
 * (걸린 항목 이름은 괄호라 지워진다).
 */
export function waitReasonGroup(reason: string | null | undefined): string {
  let v = (reason ?? '').replace(/\([^()]*\)/g, '');
  const dash = v.indexOf(' — ');
  if (dash >= 0 && v.slice(0, dash).trim().endsWith('통과')) {
    let tail = v.slice(dash + ' — '.length);
    for (const cut of [',', ' — ', '(']) {
      const at = tail.indexOf(cut);
      if (at >= 0) {
        tail = tail.slice(0, at);
      }
    }
    v = tail.trim() === '' ? v.slice(0, dash) : `${v.slice(0, dash)} — ${tail}`;
  } else {
    for (const cut of [' — ', ':', '(']) {
      const at = v.indexOf(cut);
      if (at >= 0) {
        v = v.slice(0, at);
      }
    }
  }
  v = v.replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim();
  if (v === '') {
    return NO_REASON;
  }
  return v.length > 80 ? `${v.slice(0, 80)}…` : v;
}

/** 관문 평가(`MergeGateView`) 중 통계가 읽는 것. 모양이 틀리면 null. */
interface GateRead {
  readonly mode: 'observe' | 'on';
  /** 첫 평가의 판정(`first` 가 없으면 이 평가가 첫 평가) */
  readonly firstWouldMerge: boolean;
  /** 이 평가가 첫 평가인가 — 항목(`items`)은 마지막 평가의 것이라 첫 평가일 때만 걸린 항목으로 센다 */
  readonly isFirst: boolean;
  /** 걸린 항목 key */
  readonly held: readonly string[];
}

function readGate(text: string | null): GateRead | null {
  if (text === null || text.trim() === '') {
    return null;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) {
    return null;
  }
  const g = v as Record<string, unknown>;
  if ((g.mode !== 'observe' && g.mode !== 'on') || typeof g.wouldMerge !== 'boolean' || !Array.isArray(g.items)) {
    return null;
  }
  const held: string[] = [];
  for (const item of g.items as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      return null;
    }
    const it = item as Record<string, unknown>;
    if (typeof it.key !== 'string' || typeof it.ok !== 'boolean') {
      return null;
    }
    if (!it.ok) {
      held.push(it.key);
    }
  }
  if (g.first === undefined || g.first === null) {
    return { mode: g.mode, firstWouldMerge: g.wouldMerge, isFirst: true, held };
  }
  if (typeof g.first !== 'object' || typeof (g.first as Record<string, unknown>).wouldMerge !== 'boolean') {
    return null;
  }
  return { mode: g.mode, firstWouldMerge: (g.first as { wouldMerge: boolean }).wouldMerge, isFirst: false, held };
}

/** 리뷰 지적(JSON 배열)을 센다. 배열이 아니면 null(그 회차의 지적은 건너뛴다 — 회차는 센다). 범위 안 지적만 센다. */
function countFindings(text: string): { important: number; other: number; fixed: number; rebutted: number } | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) {
    return null;
  }
  const out = { important: 0, other: 0, fixed: 0, rebutted: 0 };
  for (const f of v as unknown[]) {
    if (typeof f !== 'object' || f === null) {
      continue;
    }
    const x = f as Record<string, unknown>;
    if (x.inRange !== true) {
      continue;
    }
    if (x.severity === 'important') {
      out.important++;
    } else {
      out.other++;
    }
    if (x.disposition === 'fix') {
      out.fixed++;
    } else if (x.disposition === 'rebutted') {
      out.rebutted++;
    }
  }
  return out;
}

/** 많은 순, 같으면 이름순으로 앞 `top` 개. */
function topCounts(counts: ReadonlyMap<string, number>, top: number): { key: string; count: number }[] {
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, top);
}

/** 최근 `days` 일(지금 `now` 기준)의 이슈 자동화 통계. */
export function automationStats(db: Db, days: number, now: Date): IssueAutomationStats {
  const since = new Date(now.getTime() - days * DAY_MS);
  const inPeriod = and(eq(issueSession.prAutomation, true), gte(issueSession.prOpenedAt, since));
  const newest = [desc(issueSession.prOpenedAt), desc(issueSession.id)];

  const rows = db
    .select({ mergeKind: issueSession.mergeKind, mergeGate: issueSession.mergeGate })
    .from(issueSession)
    .where(inPeriod)
    .orderBy(...newest)
    .limit(STATS_SESSION_MAX)
    .all();

  const merged = { auto: 0, humanButton: 0, humanGithub: 0, unexpected: 0 };
  const observe = { wouldMerge: 0, humanMerged: 0, wouldHold: 0 };
  const held = new Map<string, number>();
  for (const r of rows) {
    if (r.mergeKind === 'auto') {
      merged.auto++;
    } else if (r.mergeKind === 'human_button') {
      merged.humanButton++;
    } else if (r.mergeKind === 'human_github') {
      merged.humanGithub++;
    } else if (r.mergeKind === 'unexpected') {
      merged.unexpected++;
    }
    const gate = readGate(r.mergeGate);
    if (gate === null || gate.mode !== 'observe') {
      continue;
    }
    if (gate.firstWouldMerge) {
      observe.wouldMerge++;
      if (r.mergeKind !== null && HUMAN_KINDS.has(r.mergeKind)) {
        observe.humanMerged++;
      }
      continue;
    }
    observe.wouldHold++;
    if (gate.isFirst) {
      for (const key of new Set(gate.held)) {
        held.set(key, (held.get(key) ?? 0) + 1);
      }
    }
  }

  // 지금 병합 대기인 세션 — 기간과 무관하게(지금 사람을 기다리는 까닭)
  const waits = db
    .select({ reason: issueSession.waitReason })
    .from(issueSession)
    .where(eq(issueSession.state, MERGE_WAIT))
    .limit(STATS_SESSION_MAX)
    .all();
  const reasons = new Map<string, number>();
  for (const w of waits) {
    const key = waitReasonGroup(w.reason);
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }

  // 리뷰 회차 — 위와 같은 세션들(하위 질의로 — 세션 수와 무관하게 SQL 모양이 하나다)
  const ids = db
    .select({ id: issueSession.id })
    .from(issueSession)
    .where(inPeriod)
    .orderBy(...newest)
    .limit(STATS_SESSION_MAX);
  const reviewRows = db.select({ findings: prReview.findings }).from(prReview).where(inArray(prReview.sessionId, ids)).all();
  const reviews = { rounds: reviewRows.length, important: 0, other: 0, fixed: 0, rebutted: 0 };
  for (const r of reviewRows) {
    const c = countFindings(r.findings);
    if (c !== null) {
      reviews.important += c.important;
      reviews.other += c.other;
      reviews.fixed += c.fixed;
      reviews.rebutted += c.rebutted;
    }
  }

  return {
    days,
    prs: rows.length,
    merged,
    waiting: topCounts(reasons, STATS_WAIT_TOP).map(({ key, count }) => ({ reason: key, count })),
    reviews,
    observe: { ...observe, held: topCounts(held, Number.POSITIVE_INFINITY) },
  };
}
