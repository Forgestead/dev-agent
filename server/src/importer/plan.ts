import { is, SQL } from 'drizzle-orm';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';

import * as schema from '../db/schema.ts';

/**
 * 옛 설치(Java 판, PostgreSQL)의 데이터를 SQLite 로 옮기는 계획 — 무엇을 어디로, 어떻게 바꿔 넣는지. 원본을 읽거나 DB 에 쓰지 않는 순수한 부분이다.
 *
 * 옮길 테이블과 컬럼은 `db/schema.ts` 에서 읽는다(테이블·컬럼 이름이 Java 판과 같다). 그래서 스키마에 컬럼을 더하면 여기서 따로 할 일이 없다 —
 * 원본에 그 컬럼이 없으면 기본값을 넣는다. 이름이 바뀐 컬럼·값만 아래 표에 적는다.
 */

/** SQLite 에 넣을 값의 종류(Drizzle 컬럼 형식에서 정한다). timestamp = 밀리초, timestamp_s = 초(`integer({mode:'timestamp'})`). */
export type ColumnKind = 'integer' | 'timestamp' | 'timestamp_s' | 'boolean' | 'text';

export interface TargetColumn {
  readonly name: string;
  readonly kind: ColumnKind;
  readonly notNull: boolean;
  /** 원본에 컬럼이 없거나 NOT NULL 컬럼이 비었을 때 넣을 값. 없으면 undefined(그때 NOT NULL 이면 옮길 수 없다). */
  readonly fill: (() => number | string | null) | undefined;
}

export interface TargetTable {
  readonly name: string;
  /** 행을 읽는 순서·이어 읽기 기준(정수 id 또는 글 키) */
  readonly key: string;
  /** 지운 번호를 다시 쓰지 않는 정수 id(AUTOINCREMENT) — 원본의 순번까지 옮긴다 */
  readonly autoIncrement: boolean;
  readonly columns: readonly TargetColumn[];
}

/** 옮기는 순서(보고서에도 이 순서로 나온다). `db/schema.ts` 의 테이블이 하나라도 빠지면 시험이 알린다. */
const ORDER: readonly SQLiteTable[] = [
  schema.botSetting,
  schema.issueSession,
  schema.issueEvent,
  schema.prReview,
  schema.claudeUsage,
  schema.researchJob,
  schema.maintainTurn,
  schema.workspace,
  schema.workspaceTurn,
  schema.mcpServer,
  schema.agentSkill,
  schema.routine,
  schema.notification,
];

const KINDS: Readonly<Record<string, ColumnKind>> = {
  SQLiteInteger: 'integer',
  SQLiteTimestamp: 'timestamp',
  SQLiteBoolean: 'boolean',
  SQLiteText: 'text',
};

function targetTable(table: SQLiteTable): TargetTable {
  const config = getTableConfig(table);
  const columns = config.columns.map((c): TargetColumn => {
    const base = KINDS[c.columnType];
    // 같은 SQLiteTimestamp 라도 mode 가 'timestamp' 면 초 단위다
    const kind = base === 'timestamp' && (c as { mode?: string }).mode === 'timestamp' ? 'timestamp_s' : base;
    if (kind === undefined) {
      throw new Error(`옮길 수 없는 컬럼 형식: ${config.name}.${c.name} (${c.columnType})`);
    }
    let fill: TargetColumn['fill'];
    if (c.hasDefault && c.default !== undefined) {
      const def: unknown = c.default;
      // SQL 기본값은 스키마의 「지금 시각」뿐이다
      fill = is(def, SQL) ? () => Date.now() : () => toTarget(kind, def);
    } else if (!c.notNull) {
      fill = () => null;
    }
    return { name: c.name, kind, notNull: c.notNull, fill };
  });
  const primary = config.columns.find((c) => c.primary);
  if (primary === undefined) {
    throw new Error(`기본 키가 없는 테이블: ${config.name}`);
  }
  const autoIncrement = 'autoIncrement' in primary && primary.autoIncrement === true;
  return { name: config.name, key: primary.name, autoIncrement, columns };
}

let targetTables: readonly TargetTable[] | null = null;

/**
 * 옮길 테이블(처음 부를 때 만든다 — 모듈을 불러올 때 만들면, 옮길 수 없는 형식의 컬럼이 스키마에 생겼을 때 이전 명령이 아니라
 * 앱 기동 전체가 실패한다. 설치 점검도 이 모듈을 불러온다).
 */
export function targetTablesOf(): readonly TargetTable[] {
  targetTables ??= ORDER.map(targetTable);
  return targetTables;
}

/**
 * 옛 이름 컬럼(Java `IssueSessionMapper.ensureColumns` 가 기동 때 바꾸던 것). 원본에 옛 이름만 있으면 그것을 읽고,
 * 둘 다 있으면 새 이름이 빈 행만 옛 값으로 채운다(Java 와 같다).
 */
export const RENAMED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  issue_session: { issue_number: 'issue_iid', pr_url: 'mr_url' },
};

/** 값 바꾸기 하나: 바꿨으면 새 값, 아니면 undefined. */
interface ValueChange {
  readonly table: string;
  readonly column: string;
  /** 보고서에 쓰는 설명 */
  readonly label: string;
  apply(value: unknown): unknown;
}

/**
 * 옛 값(Java 가 기동 때 바꾸던 것).
 * - 활동 로그 종류 GITLAB → REMOTE(`IssueEventBus` 의 한 번 바꾸기 — 2.2.0 이름 정리)
 * - 작업 공간 권한 read/edit/full → ask/bypass(`WorkspaceMapper.migrateModes` — 1.16.0)
 */
export const VALUE_CHANGES: readonly ValueChange[] = [
  {
    table: 'issue_event',
    column: 'kind',
    label: '활동 로그 종류 GITLAB → REMOTE',
    apply: (v) => (v === 'GITLAB' ? 'REMOTE' : undefined),
  },
  {
    table: 'workspace',
    column: 'mode',
    label: '작업 공간 권한 옛 값(read/edit/full) → ask/bypass',
    apply: (v) => (typeof v === 'string' && v !== 'bypass' && v !== 'ask' ? (v === 'full' ? 'bypass' : 'ask') : undefined),
  },
];

/** 원본 값 하나를 SQLite 에 넣을 값으로. 형식이 맞지 않으면 예외(어느 행·컬럼인지는 부르는 쪽이 붙인다). */
export function toTarget(kind: ColumnKind, value: unknown): number | string | null {
  if (value === null || value === undefined) {
    return null;
  }
  switch (kind) {
    case 'integer':
      return toInteger(value);
    case 'timestamp':
      return toMillis(value);
    case 'timestamp_s':
      return Math.floor(toMillis(value) / 1000);
    case 'boolean':
      return toBoolean(value);
    case 'text':
      if (typeof value === 'string') {
        return value;
      }
      if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
        return String(value);
      }
      throw new Error(`글이 아닌 값(${describeType(value)})`);
  }
}

function toInteger(value: unknown): number {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'bigint') {
    n = Number(value);
    if (BigInt(n) !== value) {
      throw new Error(`정수 범위를 넘는 값(${value})`);
    }
  } else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    // PostgreSQL 의 BIGINT 는 32비트를 넘으면 글로 온다(Bun.SQL)
    n = Number(value.trim());
    if (!Number.isSafeInteger(n)) {
      throw new Error(`정수 범위를 넘는 값(${value})`);
    }
  } else {
    throw new Error(`정수가 아닌 값(${describeType(value)})`);
  }
  if (!Number.isSafeInteger(n)) {
    throw new Error(`정수가 아닌 값(${n})`);
  }
  return n;
}

function toMillis(value: unknown): number {
  if (value instanceof Date) {
    const t = value.getTime();
    if (Number.isNaN(t)) {
      throw new Error('읽을 수 없는 시각');
    }
    return t;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) {
      return t;
    }
  }
  throw new Error(`시각이 아닌 값(${describeType(value)})`);
}

function toBoolean(value: unknown): number {
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (value === 0 || value === 1) {
    return value;
  }
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 't' || v === 'true') {
      return 1;
    }
    if (v === 'f' || v === 'false') {
      return 0;
    }
  }
  throw new Error(`참·거짓이 아닌 값(${describeType(value)})`);
}

function describeType(value: unknown): string {
  return value === null ? 'null' : value instanceof Date ? 'Date' : typeof value;
}

/** 한 컬럼을 원본의 어느 컬럼에서 읽는지. */
export interface ColumnSource {
  readonly target: TargetColumn;
  /** 먼저 보는 원본 컬럼(새 이름). 없으면 null */
  readonly primary: string | null;
  /** 새 이름이 비었을 때 보는 옛 이름 컬럼. 없으면 null */
  readonly legacy: string | null;
}

export interface TablePlan {
  readonly table: TargetTable;
  /** 원본에 이 테이블이 있는가(없으면 0건으로 넘어간다) */
  readonly present: boolean;
  readonly columns: readonly ColumnSource[];
  /** 원본에서 읽을 컬럼 이름(중복 없음) */
  readonly select: readonly string[];
  /** 원본에만 있어 옮기지 않는 컬럼 */
  readonly ignored: readonly string[];
  /** 원본에 없어 기본값을 넣는 컬럼 */
  readonly filled: readonly string[];
  /** 옛 이름에서 읽는 컬럼(`옛 → 새`) */
  readonly renamed: readonly string[];
}

/**
 * 원본의 테이블·컬럼 목록으로 테이블 하나의 계획을 만든다. 옮길 수 없으면(NOT NULL 인데 원본에 없고 기본값도 없는 컬럼,
 * 원본에 키 컬럼이 없음) 예외 — 아무것도 쓰기 전에 알린다.
 */
export function planTable(table: TargetTable, sourceColumns: ReadonlySet<string> | null): TablePlan {
  if (sourceColumns === null) {
    return { table, present: false, columns: [], select: [], ignored: [], filled: [], renamed: [] };
  }
  const renames = RENAMED_COLUMNS[table.name] ?? {};
  const columns: ColumnSource[] = [];
  const filled: string[] = [];
  const renamed: string[] = [];
  const missing: string[] = [];
  for (const target of table.columns) {
    const primary = sourceColumns.has(target.name) ? target.name : null;
    const oldName = renames[target.name];
    const legacy = oldName !== undefined && sourceColumns.has(oldName) ? oldName : null;
    if (primary === null && legacy === null) {
      if (target.fill === undefined || target.name === table.key) {
        missing.push(target.name);
      } else {
        filled.push(target.name);
      }
    }
    if (primary === null && legacy !== null) {
      renamed.push(`${legacy} → ${target.name}`);
    }
    columns.push({ target, primary, legacy });
  }
  if (missing.length > 0) {
    throw new Error(`원본의 ${table.name} 테이블에 꼭 있어야 할 컬럼이 없습니다: ${missing.join(', ')}`);
  }
  const select = [...new Set(columns.flatMap((c) => [c.primary, c.legacy].filter((n): n is string => n !== null)))];
  const used = new Set(select);
  const ignored = [...sourceColumns].filter((c) => !used.has(c)).sort();
  return { table, present: true, columns, select, ignored, filled, renamed };
}

/**
 * 원본 행 하나를 넣을 값 배열로(계획의 컬럼 순서). 값 바꾸기가 일어나면 `changed(label)` 을 부른다.
 * 형식이 맞지 않으면 테이블·키·컬럼을 붙인 예외.
 */
export function convertRow(
  plan: TablePlan,
  row: Readonly<Record<string, unknown>>,
  changed: (label: string) => void,
): (number | string | null)[] {
  return plan.columns.map((c) => {
    let raw: unknown = c.primary === null ? undefined : row[c.primary];
    if ((raw === null || raw === undefined) && c.legacy !== null) {
      raw = row[c.legacy];
    }
    for (const change of VALUE_CHANGES) {
      if (change.table === plan.table.name && change.column === c.target.name) {
        const next = change.apply(raw);
        if (next !== undefined) {
          raw = next;
          changed(change.label);
        }
      }
    }
    try {
      const value = toTarget(c.target.kind, raw);
      if (value === null && (c.target.notNull || c.primary === null)) {
        // 원본에 없는 컬럼은 기본값, NOT NULL 이 빈 경우도 기본값(있을 때)
        const fill = c.target.fill?.() ?? null;
        if (fill === null && c.target.notNull) {
          throw new Error('비어 있으면 안 되는 값');
        }
        return fill;
      }
      return value;
    } catch (e) {
      throw new Error(`${plan.table.name}(${plan.table.key}=${String(row[plan.table.key])}).${c.target.name}: ${(e as Error).message}`);
    }
  });
}
