import { asc, eq } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { mcpServer } from '../db/schema.ts';
import type { McpServer, McpServerValues } from './mcp-server.ts';

/** `mcp_server` 질의(Java `McpServerMapper`). */
export class McpServerStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 이름 순. */
  findAll(): McpServer[] {
    return this.#db.select().from(mcpServer).orderBy(asc(mcpServer.name)).all();
  }

  /** 넣거나(같은 이름이면) 고친다. */
  upsert(v: McpServerValues): void {
    const at = new Date(this.#now());
    this.#db
      .insert(mcpServer)
      .values({ ...v, updatedAt: at })
      .onConflictDoUpdate({
        target: mcpServer.name,
        set: {
          type: v.type,
          url: v.url,
          command: v.command,
          args: v.args,
          headers: v.headers,
          tools: v.tools,
          description: v.description,
          enabled: v.enabled,
          updatedAt: at,
        },
      })
      .run();
  }

  delete(name: string): boolean {
    return this.#db.delete(mcpServer).where(eq(mcpServer.name, name)).returning({ name: mcpServer.name }).all().length > 0;
  }
}
