import { log } from '@forgestead/agent-core/log.ts';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';

import type { IssueEventView } from '../api/common.ts';

import type { Db } from '../db/open.ts';
import { issueEvent } from '../db/schema.ts';

/**
 * 활동 로그 이벤트 버스: DB(`issue_event`)에 남기고, 듣고 있는 화면(SSE)에 바로 알린다.
 *
 * 이슈 세션·질의·플랫폼 관리·작업 공간이 함께 쓴다(세션 id 의 구간으로 구분 — `db/schema.ts`).
 * 기록이 안 돼도 작업을 막지 않는다 — 예외는 로그로만 남긴다.
 * 도구 호출 같은 잦은 이벤트도 세션당 수백 건이라 그대로 남긴다(끝난 세션의 활동 로그를 다시 볼 수 있게).
 */

export const STATE = 'STATE';
export const INFO = 'INFO';
/** 사용자 답변 */
export const REPLY = 'REPLY';
/** 에이전트 실행 시작·종료 */
export const CLAUDE = 'CLAUDE';
export const TOOL = 'TOOL';
/** 도구 결과: 오류·셸 출력 */
export const TOOL_RESULT = 'TOOL_RESULT';
/** 중간 글 */
export const TEXT = 'TEXT';
export const GIT = 'GIT';
export const REMOTE = 'REMOTE';
export const ERROR = 'ERROR';

/** 화면에 내려가는 이벤트 모양(API·SSE 가 같다) — 화면과 함께 쓴다(`api/common.ts`). */
export type { IssueEventView } from '../api/common.ts';

export type EventListener = (event: IssueEventView) => void;

const MAX_MESSAGE = 400;
const MAX_DETAIL = 20_000;
const MAX_EVENTS = 2000;
const MAX_EVENTS_MULTI = 4000;

export class IssueEventBus {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #listeners = new Set<EventListener>();

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 이벤트를 남기고 알린다. 기록에 실패해도 듣는 쪽에는 알린다(id 0). */
  emit(sessionId: number, kind: string, message: string | null, detail: string | null = null): IssueEventView {
    const at = new Date(this.#now());
    const row = { sessionId, kind, message: cut(message, MAX_MESSAGE), detail: cut(detail, MAX_DETAIL), createdAt: at };
    let id = 0;
    try {
      id = this.#db.insert(issueEvent).values(row).returning({ id: issueEvent.id }).get().id;
    } catch (e) {
      log.warn(`issue_event 기록 실패(${kind} ${abbreviate(message, 60)}): ${(e as Error).message}`);
    }
    const view: IssueEventView = {
      id,
      sessionId,
      kind,
      message: row.message,
      detail: row.detail,
      hasDetail: hasText(row.detail),
      createdAt: at.toISOString(),
    };
    this.#broadcast(view);
    return view;
  }

  /** `afterId` 뒤의 이벤트(본문 제외). 본문은 `event(id)` 로 하나씩 본다 — 도구 결과·프롬프트 본문은 세션당 수 MB 가 될 수 있다. */
  events(sessionId: number, afterId: number, limit: number): IssueEventView[] {
    return this.#light(and(eq(issueEvent.sessionId, sessionId), gt(issueEvent.id, afterId)), clamp(limit, MAX_EVENTS));
  }

  /** 여러 세션의 이벤트를 id 순으로(질의 스레드의 항목들). 세션이 없으면 빈 목록. */
  eventsIn(sessionIds: readonly number[], afterId: number, limit: number): IssueEventView[] {
    if (sessionIds.length === 0) {
      return [];
    }
    return this.#light(and(inArray(issueEvent.sessionId, [...sessionIds]), gt(issueEvent.id, afterId)), clamp(limit, MAX_EVENTS_MULTI));
  }

  /** 이벤트 하나 전체(본문 포함). */
  event(id: number): IssueEventView | null {
    const row = this.#db.select().from(issueEvent).where(eq(issueEvent.id, id)).get();
    if (row === undefined) {
      return null;
    }
    return { ...row, hasDetail: hasText(row.detail), createdAt: row.createdAt.toISOString() };
  }

  /** 세션의 마지막 이벤트 id(없으면 0). */
  lastId(sessionId: number): number {
    const row = this.#db
      .select({ id: sql<number>`coalesce(max(${issueEvent.id}), 0)` })
      .from(issueEvent)
      .where(eq(issueEvent.sessionId, sessionId))
      .get();
    return row?.id ?? 0;
  }

  /** 세션을 다시 시작할 때 앞 회차의 이벤트를 지운다. */
  clear(sessionId: number): void {
    try {
      this.#db.delete(issueEvent).where(eq(issueEvent.sessionId, sessionId)).run();
    } catch (e) {
      log.warn(`issue_event 정리 실패 session=${sessionId}: ${(e as Error).message}`);
    }
  }

  /** 새 이벤트를 듣는다. 돌려주는 함수를 부르면 그만 듣는다. */
  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  subscribers(): number {
    return this.#listeners.size;
  }

  #light(where: ReturnType<typeof and>, limit: number): IssueEventView[] {
    const rows = this.#db
      .select({
        id: issueEvent.id,
        sessionId: issueEvent.sessionId,
        kind: issueEvent.kind,
        message: issueEvent.message,
        hasDetail: sql<number>`(${issueEvent.detail} is not null and ${issueEvent.detail} != '')`,
        createdAt: issueEvent.createdAt,
      })
      .from(issueEvent)
      .where(where)
      .orderBy(asc(issueEvent.id))
      .limit(limit)
      .all();
    return rows.map((r) => ({ ...r, detail: null, hasDetail: Boolean(r.hasDetail), createdAt: r.createdAt.toISOString() }));
  }

  #broadcast(view: IssueEventView): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(view);
      } catch {
        // 듣는 쪽의 오류(끊긴 연결)가 기록하는 쪽을 막지 않게
        this.#listeners.delete(listener);
      }
    }
  }
}

function clamp(limit: number, max: number): number {
  return Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : max, max));
}

function hasText(s: string | null): boolean {
  return s !== null && s.trim() !== '';
}

function cut(s: string | null, n: number): string | null {
  if (s === null) {
    return null;
  }
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function abbreviate(s: string | null, n: number): string {
  return s === null ? '' : s.length > n ? `${s.slice(0, n)}…` : s;
}
