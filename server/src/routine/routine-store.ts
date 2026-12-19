import { asc, eq, sql } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { routine } from '../db/schema.ts';
import type { Routine, RoutineValues } from './routine.ts';

/** 루틴 저장소(`routine`). Java `RoutineMapper` 와 같은 뜻이다. */
export class RoutineStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  findAll(): Routine[] {
    return this.#db.select().from(routine).orderBy(asc(routine.id)).all();
  }

  count(): number {
    return (
      this.#db
        .select({ n: sql<number>`count(*)` })
        .from(routine)
        .get()?.n ?? 0
    );
  }

  find(id: number): Routine | null {
    return this.#db.select().from(routine).where(eq(routine.id, id)).get() ?? null;
  }

  insert(values: RoutineValues): Routine {
    const at = new Date(this.#now());
    return this.#db
      .insert(routine)
      .values({ ...values, createdAt: at, updatedAt: at })
      .returning()
      .get();
  }

  /** 고친다(고친 시각을 지금으로). 없으면 null. */
  update(id: number, values: RoutineValues): Routine | null {
    return (
      this.#db
        .update(routine)
        .set({ ...values, updatedAt: new Date(this.#now()) })
        .where(eq(routine.id, id))
        .returning()
        .get() ?? null
    );
  }

  delete(id: number): boolean {
    return this.#db.delete(routine).where(eq(routine.id, id)).returning({ id: routine.id }).all().length > 0;
  }

  /** 실행했다고 적는다. 고친 시각은 그대로 둔다(사용자가 고친 시각이라서 — `isDue` 가 본다). */
  markRun(id: number, jobId: number | null): void {
    this.#db
      .update(routine)
      .set({ lastRunAt: new Date(this.#now()), lastJobId: jobId, updatedAt: sql`${routine.updatedAt}` })
      .where(eq(routine.id, id))
      .run();
  }
}
