import { snapshot } from '@forgestead/agent-core/db/migrate.ts';
import type { Database, Statement } from 'bun:sqlite';

import type { AppDatabase } from '../db/open.ts';
import { convertRow, planTable, type TablePlan, type TargetTable, targetTablesOf } from './plan.ts';

/** 원본 DB(옛 설치의 PostgreSQL). 읽기만 한다. */
export interface ImportSource {
  /** 어느 DB·스키마를 읽는지(오류 글에 쓴다 — 예: `devagent DB 의 public 스키마`) */
  readonly where: string;
  /** 원본에 있는 테이블 이름 */
  tables(): Promise<ReadonlySet<string>>;
  /** 테이블의 컬럼 이름 */
  columns(table: string): Promise<ReadonlySet<string>>;
  /**
   * `key` 순서로 `after` 다음 행을 `limit` 개까지(after 가 null 이면 처음부터). 열 이름 → 값.
   * 이어 읽을 때 `after` 에는 앞 묶음 마지막 행의 키 값을 그대로 넘긴다.
   */
  page(table: string, columns: readonly string[], key: string, after: unknown, limit: number): Promise<Record<string, unknown>[]>;
  /** id 순번이 마지막으로 낸 값(지운 행까지 포함한 번호). 순번이 없거나 모르면 null. */
  lastSequence(table: string): Promise<number | null>;
}

export interface ImportOptions {
  /** 이 홈의 DB 에 데이터가 있어도 바꾼다(먼저 `backupFile` 로 사본을 뜬다). */
  readonly replace?: boolean;
  /** `replace` 때 지금 DB 의 사본을 뜰 곳 */
  readonly backupFile?: string;
  /** 한 번에 읽는 행 수 */
  readonly batchSize?: number;
  /** 테이블 하나를 마칠 때마다(진행 표시) */
  readonly onTable?: (table: string, rows: number) => void;
  /** 옮긴 뒤 `bot_setting.imported_from` 에 남길 글(어디서·언제). 설치 점검이 옛 데이터를 옮겼는지 이것으로 본다. */
  readonly marker?: string;
}

/** 옛 판에서 데이터를 옮겼다는 표시(`bot_setting` 키). 값은 원본 설명과 시각. */
export const IMPORTED_KEY = 'imported_from';

export interface TableResult {
  readonly table: string;
  /** 원본에 테이블이 없었으면 false(0건) */
  readonly present: boolean;
  readonly rows: number;
}

export interface ImportReport {
  readonly tables: readonly TableResult[];
  /** 원본에만 있어 옮기지 않은 테이블(없앤 기능의 테이블 등) */
  readonly ignoredTables: readonly string[];
  /** 원본에만 있어 옮기지 않은 컬럼(`테이블.컬럼`) */
  readonly ignoredColumns: readonly string[];
  /** 원본에 없어 기본값을 넣은 컬럼(`테이블.컬럼`) */
  readonly filledColumns: readonly string[];
  /** 옛 이름에서 읽은 컬럼과 바꾼 옛 값(`설명: N건`) */
  readonly changes: readonly string[];
  /** `replace` 로 지운 데이터의 사본(없으면 null) */
  readonly backup: string | null;
}

/** 옮기기를 시작하지 않고 멈춘 이유(사용자에게 그대로 보여 줄 글). DB 는 바뀌지 않았다. */
export class ImportError extends Error {
  override readonly name = 'ImportError';
}

export const DEFAULT_BATCH = 500;

/**
 * 원본의 데이터를 이 홈의 SQLite DB 로 옮긴다.
 * - 옮기기 전에 원본을 모두 살펴 옮길 수 없는 것(꼭 있어야 할 컬럼이 없음)이 있으면 아무것도 쓰지 않고 멈춘다.
 * - 이 홈의 DB 에 이미 데이터가 있으면 멈춘다. `replace` 면 사본을 뜬 뒤 지우고 옮긴다.
 * - 쓰기는 **트랜잭션 하나**다. 중간에 실패하면(형식이 맞지 않는 값, 원본 연결 끊김) DB 는 시작 전 그대로다.
 * - id 는 그대로 옮기고(활동 로그·알림 링크가 번호로 가리킨다), 원본 순번이 더 앞서 있으면(끝 번호 행을 지웠으면) 그 번호까지 쓴 것으로 둔다 —
 *   지운 번호를 다시 쓰지 않는다.
 *
 * 원본 읽기는 `await` 하므로 그동안 이 연결로 다른 쓰기가 끼어들면 안 된다 — 앱이 돌지 않을 때(명령줄 `--import`)만 부른다.
 */
export async function importInto(
  database: Pick<AppDatabase, 'sqlite'>,
  source: ImportSource,
  options: ImportOptions = {},
): Promise<ImportReport> {
  const sqlite = database.sqlite;
  const batch = options.batchSize ?? DEFAULT_BATCH;

  // 1. 계획: 원본을 모두 살핀다(쓰기 전에 옮길 수 없는 것을 찾는다)
  const targets = targetTablesOf();
  const sourceTables = await source.tables();
  // 엉뚱한 DB·스키마(주소의 DB 이름 틀림, 사용자 이름의 빈 스키마)면 0건을 「옮겼다」 하고 --replace 가 지금 데이터를 지운다 → 멈춘다.
  // 설정 테이블은 Java 판이 첫 기동 때 반드시 만든다.
  if (!sourceTables.has('bot_setting')) {
    throw new ImportError(
      `원본(${source.where})에 Dev Agent 의 테이블이 없습니다(bot_setting 이 없음). 주소의 DB 이름과 스키마(search_path)를 확인하세요.`,
    );
  }
  const plans: TablePlan[] = [];
  for (const table of targets) {
    const columns = sourceTables.has(table.name) ? await source.columns(table.name) : null;
    try {
      plans.push(planTable(table, columns));
    } catch (e) {
      throw new ImportError((e as Error).message);
    }
  }
  const known = new Set(targets.map((t) => t.name));
  const ignoredTables = [...sourceTables].filter((t) => !known.has(t)).sort();

  // 2. 이 홈의 DB 가 비어 있는지
  const used = targets.map((t) => ({ name: t.name, rows: count(database, t.name) })).filter((t) => t.rows > 0);
  let backup: string | null = null;
  if (used.length > 0) {
    if (options.replace !== true) {
      throw new ImportError(
        `이 홈의 DB 에 이미 데이터가 있습니다(${used.map((t) => `${t.name} ${t.rows}건`).join(', ')}). ` +
          '옮겨 오면 지금 데이터를 지웁니다 — 그래도 옮기려면 --replace 를 붙이세요(지우기 전에 사본을 떠 둡니다).',
      );
    }
    if (options.backupFile === undefined) {
      throw new ImportError('지금 데이터의 사본을 뜰 곳이 없습니다.');
    }
    backup = snapshot(sqlite, options.backupFile);
  }

  // 3. 옮기기(트랜잭션 하나)
  const changes = new Map<string, number>();
  const results: TableResult[] = [];
  sqlite.run('BEGIN IMMEDIATE');
  try {
    for (const plan of plans) {
      const rows = await copyTable(database, source, plan, batch, (label) => changes.set(label, (changes.get(label) ?? 0) + 1));
      results.push({ table: plan.table.name, present: plan.present, rows });
      options.onTable?.(plan.table.name, rows);
    }
    if (options.marker !== undefined) {
      sqlite.run(
        'INSERT INTO bot_setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        [IMPORTED_KEY, options.marker, Date.now()],
      );
    }
    sqlite.run('COMMIT');
  } catch (e) {
    // 디스크 가득 참·입출력 오류 같은 것은 SQLite 가 이미 되돌렸다 — 그때 ROLLBACK 이 내는 오류로 진짜 이유를 덮지 않는다
    if (sqlite.inTransaction) {
      try {
        sqlite.run('ROLLBACK');
      } catch {
        // 진짜 이유(e)를 알린다
      }
    }
    if (e instanceof ImportError) {
      throw e;
    }
    throw new ImportError(`옮기지 못했습니다(이 홈의 DB 는 바뀌지 않았습니다): ${(e as Error).message}`);
  }

  return {
    tables: results,
    ignoredTables,
    ignoredColumns: plans.flatMap((p) => p.ignored.map((c) => `${p.table.name}.${c}`)),
    filledColumns: plans.flatMap((p) => p.filled.map((c) => `${p.table.name}.${c}`)),
    changes: [
      ...plans.flatMap((p) => p.renamed.map((r) => `${p.table.name} 컬럼 ${r}`)),
      ...[...changes].map(([label, n]) => `${label}: ${n}건`),
    ],
    backup,
  };
}

function count(database: Pick<AppDatabase, 'sqlite'>, table: string): number {
  return withStatement(database.sqlite, `SELECT count(*) AS n FROM ${quote(table)}`, (s) => (s.get() as { n: number } | null)?.n ?? 0);
}

/**
 * 문장을 만들어 쓰고 바로 정리한다. 여기서는 `sqlite.query()` 를 쓰지 않는다 — 테이블마다 SQL 이 달라 Bun 의 문장 캐시(20개)를 넘기고,
 * 넘친 문장은 정리되지 않아 `close()` 가 "database is locked" 로 실패한다(실측). 한 번만 쓰는 문장은 `sqlite.run` 으로.
 */
function withStatement<T>(sqlite: Database, sql: string, use: (statement: Statement) => T): T {
  const statement = sqlite.prepare(sql);
  try {
    return use(statement);
  } finally {
    statement.finalize();
  }
}

async function copyTable(
  database: Pick<AppDatabase, 'sqlite'>,
  source: ImportSource,
  plan: TablePlan,
  batch: number,
  changed: (label: string) => void,
): Promise<number> {
  const sqlite = database.sqlite;
  const table = plan.table;
  sqlite.run(`DELETE FROM ${quote(table.name)}`);
  if (table.autoIncrement) {
    sqlite.run('DELETE FROM sqlite_sequence WHERE name = ?', [table.name]);
  }
  if (!plan.present) {
    return 0;
  }
  const names = plan.columns.map((c) => quote(c.target.name));
  // 원본을 읽는 동안(await) 들고 있다가 끝에서 정리한다
  const insert = sqlite.prepare(`INSERT INTO ${quote(table.name)} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
  let rows = 0;
  try {
    let after: unknown = null;
    for (;;) {
      const page = await source.page(table.name, plan.select, table.key, after, batch);
      for (const row of page) {
        insert.run(...convertRow(plan, row, changed));
      }
      rows += page.length;
      if (page.length < batch) {
        break;
      }
      after = page[page.length - 1]![table.key];
    }
  } finally {
    insert.finalize();
  }
  if (table.autoIncrement) {
    await carrySequence(database, source, table);
  }
  return rows;
}

/** 원본 순번이 옮긴 행의 가장 큰 id 보다 앞서 있으면 그 번호까지 쓴 것으로 둔다. */
async function carrySequence(database: Pick<AppDatabase, 'sqlite'>, source: ImportSource, table: TargetTable): Promise<void> {
  const last = await source.lastSequence(table.name);
  if (last === null || !Number.isSafeInteger(last) || last <= 0) {
    return;
  }
  const sqlite = database.sqlite;
  // 행을 넣으면 SQLite 가 가장 큰 id 로 이미 적어 둔다 — 원본 순번이 더 크면 올린다
  const current = withStatement(
    sqlite,
    'SELECT seq FROM sqlite_sequence WHERE name = ?',
    (s) => (s.get(table.name) as { seq: number } | null)?.seq,
  );
  if (current === undefined) {
    sqlite.run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', [table.name, last]);
  } else if (current < last) {
    sqlite.run('UPDATE sqlite_sequence SET seq = ? WHERE name = ?', [last, table.name]);
  }
}

/** 테이블·컬럼 이름(스키마에서 온 것만 쓴다)을 SQL 식별자로. */
function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
