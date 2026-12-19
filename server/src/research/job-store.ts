import { asc, desc, eq, getTableColumns, inArray, isNull } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { researchJob } from '../db/schema.ts';
import { NEW, type ResearchJob, RUNNING } from './job.ts';

/** 새 질의에 넣는 값. `parentId` 가 없으면 루트다(넣은 뒤 `rootId` = 자기 id). */
export interface NewJob {
  readonly parentId: number | null;
  /** 후속 질문일 때 루트의 id. 루트면 0(넣으면서 자기 id 로 맞춘다). */
  readonly rootId: number;
  readonly question: string;
  readonly projects: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly claudeSessionId: string | null;
  readonly notify: boolean;
  readonly requester: string | null;
  readonly verify: boolean;
  readonly kind: string;
}

/** 스레드 요약: 후속 질문 수, 마지막 항목의 상태, 가장 늦게 바뀐 시각. */
export interface ThreadSummary {
  readonly id: number;
  readonly followups: number;
  readonly state: string;
  readonly updatedAt: Date;
}

/**
 * 질의 저장소(`research_job`). Java `ResearchJobMapper` 의 질의와 같은 뜻이다.
 * 질의 객체는 서비스가 들고 고친 뒤 `update` 로 통째로 쓴다(질의는 워커 하나가 차례로 돌리므로 조건부 쓰기가 없다).
 */
export class ResearchJobStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 넣고 넣은 행을 돌려준다. 루트는 `rootId` 를 자기 id 로 맞춘다. */
  insert(j: NewJob): ResearchJob {
    const at = new Date(this.#now());
    const row = this.#db
      .insert(researchJob)
      .values({ ...j, state: NEW, createdAt: at, updatedAt: at })
      .returning()
      .get();
    if (j.parentId !== null) {
      return row;
    }
    this.#db.update(researchJob).set({ rootId: row.id, updatedAt: at }).where(eq(researchJob.id, row.id)).run();
    return { ...row, rootId: row.id };
  }

  /** 질의를 통째로 쓴다(질문·프로젝트·접수 정보는 그대로). 고친 시각이 질의 객체에도 반영된다. */
  update(j: ResearchJob): boolean {
    const at = new Date(this.#now());
    const rows = this.#db
      .update(researchJob)
      .set({
        state: j.state,
        claudeSessionId: j.claudeSessionId,
        resultMd: j.resultMd,
        lastError: j.lastError,
        turns: j.turns,
        inputTokens: j.inputTokens,
        outputTokens: j.outputTokens,
        elapsedMs: j.elapsedMs,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        verifyState: j.verifyState,
        verifyMd: j.verifyMd,
        updatedAt: at,
      })
      .where(eq(researchJob.id, j.id))
      .returning({ id: researchJob.id })
      .all();
    if (rows.length === 1) {
      j.updatedAt = at;
      return true;
    }
    return false;
  }

  /** 첨부 이미지 이름 기록(접수 직후 한 번, 정리 때 비운다). 고친 시각은 건드리지 않는다 — 정리가 목록 순서를 흔들지 않게. */
  setAttachments(id: number, attachments: string | null): void {
    const current = this.find(id);
    if (current === null) {
      return;
    }
    this.#db.update(researchJob).set({ attachments, updatedAt: current.updatedAt }).where(eq(researchJob.id, id)).run();
  }

  find(id: number): ResearchJob | null {
    return this.#db.select().from(researchJob).where(eq(researchJob.id, id)).get() ?? null;
  }

  /** 루트 목록(최신 순). 목록에는 결과·검증 본문을 싣지 않는다 — 화면이 자주 부르므로 질의에서부터 읽지 않는다. */
  findRoots(limit: number): ResearchJob[] {
    const { resultMd: _result, verifyMd: _verify, ...light } = getTableColumns(researchJob);
    return this.#db
      .select(light)
      .from(researchJob)
      .where(isNull(researchJob.parentId))
      .orderBy(desc(researchJob.id))
      .limit(limit)
      .all()
      .map((j) => ({ ...j, resultMd: null, verifyMd: null }));
  }

  /** 지운다(접수를 마치지 못한 질의를 되돌릴 때만 쓴다). */
  delete(id: number): void {
    this.#db.delete(researchJob).where(eq(researchJob.id, id)).run();
  }

  /** 스레드 전체(루트 + 후속), 오래된 순. */
  findThread(rootId: number): ResearchJob[] {
    return this.#db.select().from(researchJob).where(eq(researchJob.rootId, rootId)).orderBy(asc(researchJob.id)).all();
  }

  findByState(state: string): ResearchJob[] {
    return this.#db.select().from(researchJob).where(eq(researchJob.state, state)).orderBy(asc(researchJob.id)).all();
  }

  /** 대기열의 맨 앞. */
  findNextNew(): ResearchJob | null {
    return this.#db.select().from(researchJob).where(eq(researchJob.state, NEW)).orderBy(asc(researchJob.id)).limit(1).get() ?? null;
  }

  /** 스레드별 요약. 루트 id 가 없으면 빈 목록. */
  summaries(rootIds: readonly number[]): ThreadSummary[] {
    if (rootIds.length === 0) {
      return [];
    }
    const rows = this.#db
      .select({ id: researchJob.id, rootId: researchJob.rootId, state: researchJob.state, updatedAt: researchJob.updatedAt })
      .from(researchJob)
      .where(inArray(researchJob.rootId, [...rootIds]))
      .orderBy(asc(researchJob.id))
      .all();
    const out = new Map<number, { followups: number; state: string; updatedAt: Date }>();
    for (const r of rows) {
      const seen = out.get(r.rootId);
      if (seen === undefined) {
        out.set(r.rootId, { followups: 0, state: r.state, updatedAt: r.updatedAt });
      } else {
        seen.followups += 1;
        seen.state = r.state; // id 순이므로 마지막 항목의 상태가 남는다
        seen.updatedAt = r.updatedAt > seen.updatedAt ? r.updatedAt : seen.updatedAt;
      }
    }
    return [...out].map(([id, s]) => ({ id, ...s }));
  }

  /**
   * 스레드가 끝난 시각: 진행 중(NEW·RUNNING)인 항목이 하나라도 있으면 null, 아니면 항목들의 종료 시각 중 가장 늦은 것.
   * 후속 질문을 하면 그만큼 뒤로 밀린다(첨부 이미지 정리 기준). 항목이 없어도 null.
   */
  threadDoneAt(rootId: number): Date | null {
    const rows = this.#db
      .select({ state: researchJob.state, finishedAt: researchJob.finishedAt, updatedAt: researchJob.updatedAt })
      .from(researchJob)
      .where(eq(researchJob.rootId, rootId))
      .all();
    if (rows.length === 0 || rows.some((r) => r.state === NEW || r.state === RUNNING)) {
      return null;
    }
    return rows.map((r) => r.finishedAt ?? r.updatedAt).reduce((a, b) => (a > b ? a : b));
  }
}
