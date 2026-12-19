import { and, asc, count, desc, eq, inArray, isNotNull, lt, max, sql } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { workspace, workspaceTurn } from '../db/schema.ts';
import { NEW, RUNNING, type Workspace, type WorkspaceTurn } from './workspace.ts';

/** 작업 공간 등록 값(id·시각 제외). */
export interface WorkspaceValues {
  readonly name: string;
  readonly path: string;
  readonly mode: string;
  readonly opsMcp: boolean;
  readonly mcpServers: string | null;
  readonly skills: string | null;
}

/** 새 차례. `threadId` 가 0 이면 새 대화(넣은 뒤 자기 id 로 맞춘다). */
export interface NewTurn {
  readonly workspaceId: number;
  readonly threadId: number;
  readonly question: string;
  readonly model: string | null;
  readonly origin: string | null;
}

/** 대화 목록의 한 줄: 첫 요청이 제목, 마지막 차례의 상태가 대화 상태. `workspace` 는 모든 작업 공간을 볼 때만. */
export interface ThreadRow {
  readonly id: number;
  readonly workspaceId: number;
  readonly workspace: string | null;
  readonly turns: number;
  readonly title: string;
  readonly state: string;
  readonly updatedAt: Date;
}

const ACTIVE = [NEW, RUNNING];

/**
 * 작업 공간 저장소(`workspace`·`workspace_turn`). Java `WorkspaceMapper` 의 질의와 같은 뜻이다.
 * 차례 객체는 서비스가 들고 고친 뒤 `update` 로 통째로 쓴다(같은 작업 공간은 한 번에 한 요청이라 조건부 쓰기가 없다).
 */
export class WorkspaceStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  // ---- 작업 공간

  insertWorkspace(v: WorkspaceValues): Workspace {
    const at = new Date(this.#now());
    return this.#db
      .insert(workspace)
      .values({ ...v, createdAt: at, updatedAt: at })
      .returning()
      .get();
  }

  updateWorkspace(id: number, v: WorkspaceValues): Workspace | null {
    return (
      this.#db
        .update(workspace)
        .set({ ...v, updatedAt: new Date(this.#now()) })
        .where(eq(workspace.id, id))
        .returning()
        .get() ?? null
    );
  }

  findWorkspace(id: number): Workspace | null {
    return this.#db.select().from(workspace).where(eq(workspace.id, id)).get() ?? null;
  }

  /** 이름 순(같으면 id 순). */
  workspaces(): Workspace[] {
    return this.#db.select().from(workspace).orderBy(asc(workspace.name), asc(workspace.id)).all();
  }

  /** 작업 공간과 그 대화 기록을 함께 지운다. 지운 차례 id 들을 돌려준다(활동 로그를 지우는 데 쓴다). */
  deleteWorkspace(id: number): number[] {
    return this.#db.transaction((tx) => {
      const ids = tx
        .select({ id: workspaceTurn.id })
        .from(workspaceTurn)
        .where(eq(workspaceTurn.workspaceId, id))
        .all()
        .map((r) => r.id);
      tx.delete(workspaceTurn).where(eq(workspaceTurn.workspaceId, id)).run();
      tx.delete(workspace).where(eq(workspace.id, id)).run();
      return ids;
    });
  }

  // ---- 차례

  /** 넣고 넣은 행을 돌려준다. 새 대화의 첫 차례는 `threadId` 를 자기 id 로 맞춘다. */
  insert(t: NewTurn): WorkspaceTurn {
    const at = new Date(this.#now());
    const row = this.#db
      .insert(workspaceTurn)
      .values({ ...t, state: NEW, createdAt: at, updatedAt: at })
      .returning()
      .get();
    if (t.threadId !== 0) {
      return row;
    }
    this.#db.update(workspaceTurn).set({ threadId: row.id, updatedAt: at }).where(eq(workspaceTurn.id, row.id)).run();
    return { ...row, threadId: row.id };
  }

  /** 차례를 통째로 쓴다(요청·접수 정보·되돌린 시각은 그대로). 고친 시각이 차례 객체에도 반영된다. */
  update(t: WorkspaceTurn): boolean {
    const at = new Date(this.#now());
    const rows = this.#db
      .update(workspaceTurn)
      .set({
        state: t.state,
        answerMd: t.answerMd,
        claudeSessionId: t.claudeSessionId,
        lastError: t.lastError,
        turns: t.turns,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        elapsedMs: t.elapsedMs,
        changed: t.changed,
        startedAt: t.startedAt,
        finishedAt: t.finishedAt,
        updatedAt: at,
      })
      .where(eq(workspaceTurn.id, t.id))
      .returning({ id: workspaceTurn.id })
      .all();
    if (rows.length === 1) {
      t.updatedAt = at;
      return true;
    }
    return false;
  }

  markReverted(id: number): void {
    const at = new Date(this.#now());
    this.#db.update(workspaceTurn).set({ revertedAt: at, updatedAt: at }).where(eq(workspaceTurn.id, id)).run();
  }

  /** 작업 공간에서 가장 최근에 쓴 대화(메신저에서 「이어서」 보낼 때). 없으면 null. */
  lastThread(workspaceId: number): number | null {
    return (
      this.#db
        .select({ threadId: workspaceTurn.threadId })
        .from(workspaceTurn)
        .where(eq(workspaceTurn.workspaceId, workspaceId))
        .orderBy(desc(workspaceTurn.id))
        .limit(1)
        .get()?.threadId ?? null
    );
  }

  find(id: number): WorkspaceTurn | null {
    return this.#db.select().from(workspaceTurn).where(eq(workspaceTurn.id, id)).get() ?? null;
  }

  /** 대화의 차례 전부(오래된 순). */
  findThread(threadId: number): WorkspaceTurn[] {
    return this.#db.select().from(workspaceTurn).where(eq(workspaceTurn.threadId, threadId)).orderBy(asc(workspaceTurn.id)).all();
  }

  /** 대기·실행 중인 차례 전부(오래된 순). */
  findActive(): WorkspaceTurn[] {
    return this.#db.select().from(workspaceTurn).where(inArray(workspaceTurn.state, ACTIVE)).orderBy(asc(workspaceTurn.id)).all();
  }

  findActiveIn(workspaceId: number): WorkspaceTurn[] {
    return this.#db
      .select()
      .from(workspaceTurn)
      .where(and(eq(workspaceTurn.workspaceId, workspaceId), inArray(workspaceTurn.state, ACTIVE)))
      .orderBy(asc(workspaceTurn.id))
      .all();
  }

  /** 이 대화에서 앞선 차례가 실제로 연 세션(시작한 적 있는 것만). 없으면 null → 새 세션. */
  lastSession(threadId: number, beforeId: number): string | null {
    return (
      this.#db
        .select({ sid: workspaceTurn.claudeSessionId })
        .from(workspaceTurn)
        .where(
          and(
            eq(workspaceTurn.threadId, threadId),
            lt(workspaceTurn.id, beforeId),
            isNotNull(workspaceTurn.claudeSessionId),
            isNotNull(workspaceTurn.startedAt),
          ),
        )
        .orderBy(desc(workspaceTurn.id))
        .limit(1)
        .get()?.sid ?? null
    );
  }

  /** 작업 공간의 대화 목록(최근 순). */
  threads(workspaceId: number, limit: number): ThreadRow[] {
    return this.#rows(workspaceId, limit);
  }

  /** 모든 작업 공간의 최근 대화(홈 화면 요약). */
  recentThreads(limit: number): ThreadRow[] {
    return this.#rows(null, limit);
  }

  /**
   * 대화별 묶음 → 제목(첫 차례의 요청)·상태(마지막 차례). Java 는 상관 하위 질의 하나였는데, 여기서는 묶음 하나 + 작은 조회 둘로 나눈다
   * (요청 본문은 길 수 있어 차례 전부를 읽지 않는다).
   */
  #rows(workspaceId: number | null, limit: number): ThreadRow[] {
    const groups = this.#db
      .select({
        threadId: workspaceTurn.threadId,
        workspaceId: workspaceTurn.workspaceId,
        turns: count(),
        lastId: max(workspaceTurn.id),
        updatedAt: sql<number>`max(${workspaceTurn.updatedAt})`,
      })
      .from(workspaceTurn)
      .where(workspaceId === null ? undefined : eq(workspaceTurn.workspaceId, workspaceId))
      .groupBy(workspaceTurn.threadId, workspaceTurn.workspaceId)
      .orderBy(desc(max(workspaceTurn.id)))
      .limit(limit)
      .all();
    if (groups.length === 0) {
      return [];
    }
    const titles = new Map(
      this.#db
        .select({ id: workspaceTurn.id, question: workspaceTurn.question })
        .from(workspaceTurn)
        .where(
          inArray(
            workspaceTurn.id,
            groups.map((g) => g.threadId),
          ),
        )
        .all()
        .map((r) => [r.id, r.question]),
    );
    const states = new Map(
      this.#db
        .select({ id: workspaceTurn.id, state: workspaceTurn.state })
        .from(workspaceTurn)
        .where(
          inArray(
            workspaceTurn.id,
            groups.map((g) => g.lastId ?? 0),
          ),
        )
        .all()
        .map((r) => [r.id, r.state]),
    );
    const names =
      workspaceId === null
        ? new Map(
            this.#db
              .select({ id: workspace.id, name: workspace.name })
              .from(workspace)
              .all()
              .map((w) => [w.id, w.name]),
          )
        : null;
    const out: ThreadRow[] = [];
    for (const g of groups) {
      const name = names === null ? null : (names.get(g.workspaceId) ?? null);
      if (names !== null && name === null) {
        continue; // 지운 작업 공간의 차례(Java 는 JOIN 으로 뺐다)
      }
      out.push({
        id: g.threadId,
        workspaceId: g.workspaceId,
        workspace: name,
        turns: g.turns,
        title: titles.get(g.threadId) ?? '',
        state: states.get(g.lastId ?? 0) ?? '',
        updatedAt: new Date(Number(g.updatedAt)),
      });
    }
    return out;
  }
}
