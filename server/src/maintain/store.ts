import { and, asc, count, desc, eq, inArray, isNotNull, lt, max, sql } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { maintainTurn } from '../db/schema.ts';
import { type MaintainTurn, NEW, RUNNING } from './maintain.ts';

const ACTIVE = [NEW, RUNNING];

/** 대화 목록 한 줄(Java `MaintainTurnMapper.ThreadRow`). */
export interface ThreadRow {
  readonly id: number;
  readonly turns: number;
  readonly title: string;
  readonly state: string;
  readonly updatedAt: Date;
}

/** `maintain_turn` 질의(Java `MaintainTurnMapper`). */
export class MaintainStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 넣고 넣은 행을 돌려준다. `threadId` 가 0 이면 새 대화 — 자기 id 로 맞춘다. */
  insert(question: string, threadId: number, model: string | null): MaintainTurn {
    const at = new Date(this.#now());
    const row = this.#db
      .insert(maintainTurn)
      .values({ question, threadId, model, state: NEW, createdAt: at, updatedAt: at })
      .returning()
      .get();
    if (threadId !== 0) {
      return row;
    }
    this.#db.update(maintainTurn).set({ threadId: row.id, updatedAt: at }).where(eq(maintainTurn.id, row.id)).run();
    return { ...row, threadId: row.id };
  }

  /** 차례를 통째로 쓴다(요청·대화·모델은 그대로). 고친 시각이 차례 객체에도 반영된다. */
  update(t: MaintainTurn): void {
    const at = new Date(this.#now());
    this.#db
      .update(maintainTurn)
      .set({
        state: t.state,
        answerMd: t.answerMd,
        claudeSessionId: t.claudeSessionId,
        lastError: t.lastError,
        turns: t.turns,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        elapsedMs: t.elapsedMs,
        startedAt: t.startedAt,
        finishedAt: t.finishedAt,
        updatedAt: at,
      })
      .where(eq(maintainTurn.id, t.id))
      .run();
    t.updatedAt = at;
  }

  find(id: number): MaintainTurn | null {
    return this.#db.select().from(maintainTurn).where(eq(maintainTurn.id, id)).get() ?? null;
  }

  /** 대화의 차례 전부(오래된 순). */
  findThread(threadId: number): MaintainTurn[] {
    return this.#db.select().from(maintainTurn).where(eq(maintainTurn.threadId, threadId)).orderBy(asc(maintainTurn.id)).all();
  }

  /** 대기·실행 중인 차례 전부(오래된 순). */
  findActive(): MaintainTurn[] {
    return this.#db.select().from(maintainTurn).where(inArray(maintainTurn.state, ACTIVE)).orderBy(asc(maintainTurn.id)).all();
  }

  /** 이 대화에서 앞선 차례가 실제로 연 세션(시작한 적 있는 것만). 없으면 null → 새 세션. */
  lastSession(threadId: number, beforeId: number): string | null {
    return (
      this.#db
        .select({ sid: maintainTurn.claudeSessionId })
        .from(maintainTurn)
        .where(
          and(
            eq(maintainTurn.threadId, threadId),
            lt(maintainTurn.id, beforeId),
            isNotNull(maintainTurn.claudeSessionId),
            isNotNull(maintainTurn.startedAt),
          ),
        )
        .orderBy(desc(maintainTurn.id))
        .limit(1)
        .get()?.sid ?? null
    );
  }

  /** 대화 목록(최근 순): 첫 요청을 제목으로, 마지막 차례의 상태를 대화 상태로. */
  threads(limit: number): ThreadRow[] {
    const groups = this.#db
      .select({
        threadId: maintainTurn.threadId,
        turns: count(),
        lastId: max(maintainTurn.id),
        updatedAt: sql<number>`max(${maintainTurn.updatedAt})`,
      })
      .from(maintainTurn)
      .groupBy(maintainTurn.threadId)
      .orderBy(desc(max(maintainTurn.id)))
      .limit(limit)
      .all();
    if (groups.length === 0) {
      return [];
    }
    const titles = new Map(
      this.#db
        .select({ id: maintainTurn.id, question: maintainTurn.question })
        .from(maintainTurn)
        .where(
          inArray(
            maintainTurn.id,
            groups.map((g) => g.threadId),
          ),
        )
        .all()
        .map((r) => [r.id, r.question]),
    );
    const states = new Map(
      this.#db
        .select({ id: maintainTurn.id, state: maintainTurn.state })
        .from(maintainTurn)
        .where(
          inArray(
            maintainTurn.id,
            groups.map((g) => g.lastId ?? 0),
          ),
        )
        .all()
        .map((r) => [r.id, r.state]),
    );
    return groups.map((g) => ({
      id: g.threadId,
      turns: g.turns,
      title: titles.get(g.threadId) ?? '',
      state: states.get(g.lastId ?? 0) ?? '',
      updatedAt: new Date(Number(g.updatedAt)),
    }));
  }
}
