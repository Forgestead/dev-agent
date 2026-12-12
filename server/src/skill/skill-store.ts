import { eq } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { agentSkill } from '../db/schema.ts';
import type { AgentSkill, SkillValues } from './skill.ts';

/** `agent_skill` 질의(Java `AgentSkillMapper`). */
export class SkillStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  findAll(): AgentSkill[] {
    return this.#db.select().from(agentSkill).orderBy(agentSkill.name).all();
  }

  /** 넣거나(같은 이름이면) 고친다. */
  upsert(v: SkillValues): void {
    const at = new Date(this.#now());
    this.#db
      .insert(agentSkill)
      .values({ ...v, updatedAt: at })
      .onConflictDoUpdate({
        target: agentSkill.name,
        set: { description: v.description, body: v.body, stages: v.stages, enabled: v.enabled, updatedAt: at },
      })
      .run();
  }

  /** 같은 이름이 없을 때만 넣는다(기본 스킬 심기용 — 사용자가 고친 스킬을 덮어쓰지 않는다). 넣었으면 true. */
  insertIfAbsent(v: SkillValues): boolean {
    return (
      this.#db
        .insert(agentSkill)
        .values({ ...v, updatedAt: new Date(this.#now()) })
        .onConflictDoNothing()
        .returning({ name: agentSkill.name })
        .all().length > 0
    );
  }

  delete(name: string): boolean {
    return this.#db.delete(agentSkill).where(eq(agentSkill.name, name)).returning({ name: agentSkill.name }).all().length > 0;
  }
}
