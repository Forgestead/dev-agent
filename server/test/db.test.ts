import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { DB_BACKUP_FILE, DB_FILE } from '@forgestead/agent-core/db/database.ts';
import type { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { type DrizzleSQLiteSnapshotJSON, generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api';
import { eq, is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';

import { MIGRATIONS } from '../src/db/migrations/index.ts';
import { openDatabase, openMemoryDatabase } from '../src/db/open.ts';
import * as schema from '../src/db/schema.ts';

const { issueEvent, issueSession, notification, researchJob, routine, workspace } = schema;

const root = mkdtempSync(join(tmpdir(), 'dev-agent-db-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * 원본 연결로 한 번만 돌릴 질의. Bun 의 `query()` 는 문장을 20개까지만 기억해 그 뒤 문장은 정리되지 않는다 —
 * 표마다 PRAGMA 를 돌리면 그 수를 넘으니 문장을 바로 정리한다.
 */
function pragma<T>(sqlite: Database, sql: string): T[] {
  const stmt = sqlite.prepare<T, []>(sql);
  try {
    return stmt.all();
  } finally {
    stmt.finalize();
  }
}

function home(name: string): string {
  return mkdtempSync(join(root, `${name}-`));
}

const TABLES = [
  'agent_skill',
  'bot_setting',
  'claude_usage',
  'issue_event',
  'issue_session',
  'maintain_turn',
  'mcp_server',
  'notification',
  'pr_review',
  'research_job',
  'routine',
  'workspace',
  'workspace_turn',
];

describe('스키마', () => {
  test('빈 DB 에 테이블 13개를 만든다', () => {
    const d = openMemoryDatabase();
    const names = d.sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migration' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(names).toEqual(TABLES);
    expect(d.migrated.applied).toEqual(MIGRATIONS.map((m) => m.tag));
    d.close();
  });

  test('시각은 밀리초 정수로 저장되고 Date 로 읽힌다', () => {
    const d = openMemoryDatabase();
    const before = Date.now();
    d.db.insert(notification).values({ kind: 'system', level: 'info', title: '시작' }).run();
    const row = d.db.select().from(notification).get();
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(row!.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row!.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    // API 응답에서는 ISO 문자열이 된다
    expect(JSON.parse(JSON.stringify(row)).createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const raw = d.sqlite.query<{ created_at: number }, []>('SELECT created_at FROM notification').get();
    expect(Number.isInteger(raw?.created_at)).toBe(true);
    d.close();
  });

  test('기본값과 참·거짓', () => {
    const d = openMemoryDatabase();
    d.db.insert(workspace).values({ name: '논문', path: '/tmp/paper' }).run();
    const w = d.db.select().from(workspace).get();
    expect(w).toMatchObject({ id: 1, mode: 'bypass', opsMcp: false, mcpServers: null, skills: null });

    d.db.insert(researchJob).values({ question: 'q', projects: 'a/b', state: 'NEW' }).run();
    const j = d.db.select().from(researchJob).get();
    expect(j).toMatchObject({ rootId: 0, kind: 'doc', notify: false, verify: false, turns: 0, startedAt: null });

    d.db.insert(routine).values({ name: 'r', question: 'q', projects: 'a/b', runAt: '09:00' }).run();
    expect(d.db.select().from(routine).get()).toMatchObject({ enabled: true, notify: false, verify: null });
    d.close();
  });

  test('같은 이슈의 세션은 하나만', () => {
    const d = openMemoryDatabase();
    const row = { projectPath: 'a/b', issueNumber: 7, state: 'NEW' };
    d.db.insert(issueSession).values(row).run();
    expect(() => d.db.insert(issueSession).values(row).run()).toThrow();
    d.db
      .insert(issueSession)
      .values({ ...row, issueNumber: 8 })
      .run();
    d.close();
  });

  test('지운 행의 id 를 다시 쓰지 않는다', () => {
    const d = openMemoryDatabase();
    d.db.insert(issueSession).values({ projectPath: 'a/b', issueNumber: 1, state: 'NEW' }).run();
    d.db.insert(issueSession).values({ projectPath: 'a/b', issueNumber: 2, state: 'NEW' }).run();
    d.db.delete(issueSession).where(eq(issueSession.id, 2)).run();
    const next = d.db.insert(issueSession).values({ projectPath: 'a/b', issueNumber: 3, state: 'NEW' }).returning().get();
    expect(next.id).toBe(3);
    d.close();
  });

  test('이벤트의 세션 번호는 30억대까지 담는다', () => {
    const d = openMemoryDatabase();
    const sessionId = 3_000_000_000 + 12;
    d.db.insert(issueEvent).values({ sessionId, kind: 'INFO', message: '작업 공간' }).run();
    expect(d.db.select().from(issueEvent).where(eq(issueEvent.sessionId, sessionId)).get()?.message).toBe('작업 공간');
    d.close();
  });

  test('고치면 updated_at 이 바뀐다', async () => {
    const d = openMemoryDatabase();
    d.db
      .insert(workspace)
      .values({ name: 'w', path: '/p', updatedAt: new Date(1000) })
      .run();
    d.db.update(workspace).set({ name: 'w2' }).where(eq(workspace.id, 1)).run();
    expect(d.db.select().from(workspace).get()!.updatedAt.getTime()).toBeGreaterThan(1000);
    d.close();
  });
});

/**
 * DB 열기·닫기·마이그레이션 실행의 시험은 core(`@forgestead/agent-core` 의 `test/db.test.ts`)에 있다.
 * 여기서는 dev 의 묶음(`db/open.ts` — dev 스키마·마이그레이션, 홈의 `dev-agent.db`)으로 여는지만 본다.
 */
describe('DB 파일', () => {
  test('첫 기동에 파일을 만들고, 다시 열면 그대로 쓴다', () => {
    const h = home('first');
    const first = openDatabase(h);
    expect(existsSync(join(h, DB_FILE))).toBe(true);
    expect(first.migrated.applied.length).toBe(MIGRATIONS.length);
    expect(first.migrated.backup).toBeNull();
    expect(first.sqlite.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    first.db.insert(notification).values({ kind: 'system', level: 'info', title: '남는다' }).run();
    first.close();

    const again = openDatabase(h);
    expect(again.migrated.applied).toEqual([]);
    expect(again.db.select().from(notification).get()?.title).toBe('남는다');
    // 새로 적용할 것이 없으면 사본을 뜨지 않는다
    expect(existsSync(join(h, DB_BACKUP_FILE))).toBe(false);
    again.close();
  });
});

describe('마이그레이션 목록', () => {
  const dir = resolve(import.meta.dir, '../src/db/migrations');

  test('만든 SQL 파일이 모두 목록에 있다', () => {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.slice(0, -4))
      .sort();
    expect(MIGRATIONS.map((m) => m.tag)).toEqual(files);
    for (const m of MIGRATIONS) {
      expect(m.sql, m.tag).toBe(readFileSync(join(dir, `${m.tag}.sql`), 'utf8'));
    }
  });

  /**
   * `schema.ts` 를 고치고 `bun run db:generate` 를 잊으면 여기서 걸린다: drizzle-kit 이 마지막 스냅샷과 지금 스키마를
   * 비교해 만들 SQL 이 없어야 한다(기본값·인덱스의 컬럼·유일 여부처럼 아래 테스트가 못 보는 차이까지 잡는다).
   */
  test('schema.ts 를 고치고 만들지 않은 마이그레이션이 없다', async () => {
    const journal = JSON.parse(readFileSync(join(dir, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    const last = journal.entries.reduce((a, b) => (b.idx > a.idx ? b : a));
    const snapshotFile = join(dir, 'meta', `${String(last.idx).padStart(4, '0')}_snapshot.json`);
    const previous = JSON.parse(readFileSync(snapshotFile, 'utf8')) as DrizzleSQLiteSnapshotJSON;
    const current = await generateSQLiteDrizzleJson(schema, previous.id);
    expect(await generateSQLiteMigration(previous, current)).toEqual([]);
  });

  /** 마이그레이션 SQL 이 실제로 만드는 것이 스키마와 같은지(테이블·컬럼·NOT NULL·기본 키·인덱스의 이름과 유일 여부). */
  test('마이그레이션을 적용한 DB 가 schema.ts 와 같다', () => {
    const d = openMemoryDatabase();
    const tables = (Object.values(schema) as unknown[]).filter((v): v is SQLiteTable => is(v, SQLiteTable));
    expect(tables.map((t) => getTableConfig(t).name).sort()).toEqual(TABLES);

    for (const table of tables) {
      const config = getTableConfig(table);
      const expected = config.columns
        .map((c) => ({ name: c.name, type: c.getSQLType().toUpperCase(), notnull: c.notNull ? 1 : 0, pk: c.primary ? 1 : 0 }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const actual = pragma<{ name: string; type: string; notnull: number; pk: number }>(d.sqlite, `PRAGMA table_info(${config.name})`)
        .map((c) => ({ name: c.name, type: c.type.toUpperCase(), notnull: c.notnull, pk: c.pk }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(actual, config.name).toEqual(expected);

      const indexes = pragma<{ name: string; unique: number }>(d.sqlite, `PRAGMA index_list(${config.name})`)
        .filter((i) => !i.name.startsWith('sqlite_autoindex_'))
        .map((i) => `${i.name}${i.unique === 1 ? ' (unique)' : ''}`)
        .sort();
      const declared = config.indexes.map((i) => `${i.config.name}${i.config.unique ? ' (unique)' : ''}`).sort();
      expect(indexes, config.name).toEqual(declared);
    }
    d.close();
  });
});
