import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import * as schema from '../src/db/schema.ts';
import { ImportError, importInto, type ImportSource } from '../src/importer/importer.ts';
import { targetTablesOf, toTarget } from '../src/importer/plan.ts';

type Row = Record<string, unknown>;

interface FakeTable {
  columns: string[];
  rows: Row[];
  seq?: number;
}

/** 옛 설치의 PostgreSQL 대신: 넣어 둔 표를 키 순서로 내준다. 받은 요청을 기록한다. */
class FakeSource implements ImportSource {
  readonly where = '시험 원본';
  readonly pages: { table: string; columns: readonly string[]; after: unknown }[] = [];
  failOn: string | null = null;

  constructor(readonly data: Record<string, FakeTable>) {}

  async tables(): Promise<ReadonlySet<string>> {
    return new Set(Object.keys(this.data));
  }

  async columns(table: string): Promise<ReadonlySet<string>> {
    return new Set(this.data[table]!.columns);
  }

  async page(table: string, columns: readonly string[], key: string, after: unknown, limit: number): Promise<Row[]> {
    if (this.failOn === table) {
      throw new Error('원본 연결이 끊겼습니다');
    }
    this.pages.push({ table, columns, after });
    // PostgreSQL 처럼: 숫자 키(BIGINT 는 글로 온다)는 수로, 글 키는 글로 비교한다('10' 이 '9' 앞에 오지 않게)
    const numeric = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^-?\d+$/.test(v));
    const cmp = (a: unknown, b: unknown) => (numeric(a) && numeric(b) ? Number(a) - Number(b) : String(a).localeCompare(String(b)));
    return this.data[table]!.rows.filter((r) => after === null || cmp(r[key], after) > 0)
      .sort((a, b) => cmp(a[key], b[key]))
      .slice(0, limit)
      .map((r) => Object.fromEntries(columns.map((c) => [c, r[c]])));
  }

  async lastSequence(table: string): Promise<number | null> {
    return this.data[table]?.seq ?? null;
  }
}

const T0 = new Date('2026-11-01T09:00:00.123Z');
const T1 = new Date('2026-11-02T10:30:00.456Z');

const ISSUE_SESSION_COLUMNS = [
  'id',
  'project_path',
  'issue_number',
  'issue_title',
  'issue_url',
  'default_branch',
  'state',
  'claude_session_id',
  'branch_name',
  'design_text',
  'change_summary',
  'commit_sha',
  'pr_url',
  'last_error',
  'feedback_rounds',
  'verify_rounds',
  'verify_result',
  'work_type',
  'base_branch',
  'created_at',
  'updated_at',
];

/** 옛 Java 판 스키마(`fixtures/java-2.8-schema.sql`)의 모양과 Bun.SQL 이 주는 값의 모양(BIGINT 는 글, 시각은 Date, 참·거짓은 boolean)으로 만든 원본. */
function javaSource(): Record<string, FakeTable> {
  return {
    bot_setting: {
      columns: ['key', 'value', 'updated_at'],
      rows: [
        { key: 'projects', value: 'acme/shop,acme/api', updated_at: T0 },
        { key: 'skills_seeded', value: '1', updated_at: T0 },
        { key: 'issue_event_kind_renamed', value: '1', updated_at: T1 },
      ],
    },
    issue_session: {
      columns: ISSUE_SESSION_COLUMNS,
      rows: [
        {
          id: '3',
          project_path: 'acme/shop',
          issue_number: '12',
          issue_title: '로그인 버튼이 안 눌림',
          issue_url: 'https://github.com/acme/shop/issues/12',
          default_branch: 'main',
          state: 'DONE',
          claude_session_id: 'abc-123',
          branch_name: 'fix/12',
          design_text: '# 설계',
          change_summary: null,
          commit_sha: 'deadbeef',
          pr_url: 'https://github.com/acme/shop/pull/13',
          last_error: null,
          feedback_rounds: 1,
          verify_rounds: 2,
          verify_result: '✅ PASS',
          work_type: 'fix',
          base_branch: 'develop',
          created_at: T0,
          updated_at: T1,
        },
      ],
      seq: 7,
    },
    issue_event: {
      columns: ['id', 'session_id', 'kind', 'message', 'detail', 'created_at'],
      rows: [
        { id: '1', session_id: '3', kind: 'STATE', message: 'NEW → ANALYZING', detail: null, created_at: T0 },
        { id: '2', session_id: '3', kind: 'GITLAB', message: 'MR 만듦', detail: null, created_at: T0 },
        { id: '5', session_id: '3000000001', kind: 'TEXT', message: '작업 공간', detail: '긴 본문\n두 줄', created_at: T1 },
      ],
      seq: 3, // 원본 순번이 가장 큰 id 보다 작게 나와도(순번을 바꾼 DB) 가장 큰 id 다음부터 쓴다
    },
    claude_usage: {
      columns: ['id', 'at', 'source', 'stage', 'model', 'ref', 'input_tokens', 'output_tokens', 'cache_read', 'cache_create', 'limit_hit'],
      rows: [
        {
          id: '1',
          at: T0,
          source: 'agent',
          stage: 'FIX',
          model: 'opus',
          ref: 'acme/shop#12',
          input_tokens: '9876543210',
          output_tokens: '12',
          cache_read: '0',
          cache_create: '0',
          limit_hit: true,
        },
      ],
      seq: 1,
    },
    workspace: {
      columns: ['id', 'name', 'path', 'mode', 'ops_mcp', 'mcp_servers', 'skills', 'created_at', 'updated_at'],
      rows: [
        {
          id: '1',
          name: '논문',
          path: '/Users/me/paper',
          mode: 'edit',
          ops_mcp: false,
          mcp_servers: null,
          skills: null,
          created_at: T0,
          updated_at: T0,
        },
        {
          id: '2',
          name: '인프라',
          path: '/Users/me/infra',
          mode: 'full',
          ops_mcp: true,
          mcp_servers: null,
          skills: 'regression-test',
          created_at: T0,
          updated_at: T0,
        },
        {
          id: '4',
          name: '그대로',
          path: '/Users/me/x',
          mode: 'bypass',
          ops_mcp: false,
          mcp_servers: 'db',
          skills: null,
          created_at: T0,
          updated_at: T0,
        },
      ],
      seq: 4,
    },
    workspace_turn: {
      columns: [
        'id',
        'workspace_id',
        'thread_id',
        'question',
        'answer_md',
        'state',
        'claude_session_id',
        'model',
        'last_error',
        'turns',
        'input_tokens',
        'output_tokens',
        'elapsed_ms',
        'changed',
        'origin',
        'reverted_at',
        'created_at',
        'started_at',
        'finished_at',
        'updated_at',
      ],
      rows: [
        {
          id: '1',
          workspace_id: '1',
          thread_id: '1',
          question: '그림 고쳐 줘',
          answer_md: '고쳤습니다',
          state: 'DONE',
          claude_session_id: 's1',
          model: null,
          last_error: null,
          turns: 3,
          input_tokens: '100',
          output_tokens: '20',
          elapsed_ms: '5000',
          changed: 'M fig.png',
          origin: 'messenger',
          reverted_at: T1,
          created_at: T0,
          started_at: T0,
          finished_at: T1,
          updated_at: T1,
        },
      ],
      seq: 9,
    },
    mcp_server: {
      columns: ['name', 'type', 'url', 'command', 'args', 'headers', 'tools', 'description', 'enabled', 'updated_at'],
      rows: [
        {
          name: 'db',
          type: 'http',
          url: 'http://127.0.0.1:9000/mcp',
          command: null,
          args: null,
          headers: 'Authorization: Bearer ${DB_MCP_TOKEN}',
          tools: null,
          description: 'DB',
          enabled: false,
          updated_at: T0,
        },
      ],
    },
    agent_skill: {
      columns: ['name', 'description', 'body', 'stages', 'enabled', 'updated_at'],
      rows: [{ name: 'regression-test', description: '회귀 시험', body: '본문', stages: 'fix', enabled: true, updated_at: T0 }],
    },
    notification: {
      columns: ['id', 'kind', 'level', 'title', 'body', 'link', 'created_at'],
      rows: [
        { id: '40', kind: 'issue', level: 'info', title: '설계 확인', body: null, link: '/agent.html#ref=acme/shop#12', created_at: T1 },
      ],
      seq: 41,
    },
    // 2.0.0 에서 없앤 기능의 테이블(옮기지 않는다)
    chat_message: { columns: ['id', 'text'], rows: [{ id: 1, text: '옛 대화' }] },
  };
}

const dbs: AppDatabase[] = [];
const dirs: string[] = [];
afterAll(() => {
  dbs.forEach((d) => d.close());
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

function memory(): AppDatabase {
  const d = openMemoryDatabase();
  dbs.push(d);
  return d;
}

function count(d: AppDatabase, table: string): number {
  return d.sqlite.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
}

describe('데이터 이전 — 계획', () => {
  test('schema.ts 의 테이블을 모두 옮긴다(새 테이블을 순서 목록에 넣지 않으면 실패)', () => {
    const all = (Object.values(schema) as unknown[])
      .filter((t): t is SQLiteTable => is(t, SQLiteTable))
      .map((t) => getTableConfig(t).name)
      .sort();
    const targets = targetTablesOf();
    expect(targets.map((t) => t.name).sort()).toEqual(all);
    expect(targets.find((t) => t.name === 'issue_session')).toMatchObject({ key: 'id', autoIncrement: true });
    expect(targets.find((t) => t.name === 'bot_setting')).toMatchObject({ key: 'key', autoIncrement: false });
  });

  test('값 바꾸기: BIGINT 글·Date·참거짓 글을 SQLite 값으로, 맞지 않으면 예외', () => {
    expect(toTarget('integer', '9876543210')).toBe(9_876_543_210);
    expect(toTarget('integer', 12n)).toBe(12);
    expect(toTarget('timestamp', T0)).toBe(T0.getTime());
    expect(toTarget('timestamp', '2026-11-01T09:00:00.123Z')).toBe(T0.getTime());
    // integer({ mode: 'timestamp' }) 는 초 단위
    expect(toTarget('timestamp_s', T0)).toBe(Math.floor(T0.getTime() / 1000));
    expect(toTarget('boolean', 't')).toBe(1);
    expect(toTarget('boolean', false)).toBe(0);
    expect(toTarget('text', 'abc')).toBe('abc');
    expect(toTarget('text', null)).toBeNull();
    expect(() => toTarget('integer', '9007199254740993')).toThrow('정수 범위');
    expect(() => toTarget('integer', 1.5)).toThrow('정수가 아닌');
    expect(() => toTarget('timestamp', 'not a date')).toThrow('시각이 아닌');
    expect(() => toTarget('timestamp', new Date(Number.NaN))).toThrow('읽을 수 없는 시각');
    expect(() => toTarget('boolean', 'yes')).toThrow('참·거짓');
    expect(() => toTarget('text', { a: 1 })).toThrow('글이 아닌');
  });
});

describe('데이터 이전 — 옮기기', () => {
  test('모든 테이블을 id·값 그대로 옮기고, 앱이 읽는 형식(Date·boolean)으로 읽힌다', async () => {
    const d = memory();
    const report = await importInto(d, new FakeSource(javaSource()));

    expect(report.tables.map((t) => [t.table, t.rows])).toEqual([
      ['bot_setting', 3],
      ['issue_session', 1],
      ['issue_event', 3],
      ['pr_review', 0],
      ['claude_usage', 1],
      ['research_job', 0],
      ['maintain_turn', 0],
      ['workspace', 3],
      ['workspace_turn', 1],
      ['mcp_server', 1],
      ['agent_skill', 1],
      ['routine', 0],
      ['notification', 1],
    ]);
    expect(report.tables.filter((t) => !t.present).map((t) => t.table)).toEqual(['pr_review', 'research_job', 'maintain_turn', 'routine']);
    expect(report.ignoredTables).toEqual(['chat_message']);
    expect(report.backup).toBeNull();

    const [s] = d.db.select().from(schema.issueSession).all();
    expect(s).toMatchObject({
      id: 3,
      projectPath: 'acme/shop',
      issueNumber: 12,
      issueTitle: '로그인 버튼이 안 눌림',
      verifyRounds: 2,
      prUrl: 'https://github.com/acme/shop/pull/13',
    });
    expect(s!.createdAt).toEqual(T0);
    expect(s!.updatedAt).toEqual(T1);
    const [u] = d.db.select().from(schema.claudeUsage).all();
    expect(u).toMatchObject({ inputTokens: 9_876_543_210, limitHit: true, at: T0 });
    const [t] = d.db.select().from(schema.workspaceTurn).all();
    expect(t).toMatchObject({ id: 1, origin: 'messenger', revertedAt: T1, finishedAt: T1, model: null, elapsedMs: 5000 });
    const [m] = d.db.select().from(schema.mcpServer).all();
    expect(m).toMatchObject({ name: 'db', enabled: false, headers: 'Authorization: Bearer ${DB_MCP_TOKEN}' });
    expect(
      d.db
        .select()
        .from(schema.issueEvent)
        .all()
        .map((e) => e.sessionId),
    ).toEqual([3, 3, 3_000_000_001]);
  });

  test('옮긴 뒤 DB 를 바로 닫을 수 있다(정리하지 않은 문장이 남지 않는다)', async () => {
    const d = openMemoryDatabase();
    await importInto(d, new FakeSource(javaSource()));
    // close(true): 정리되지 않은 문장이 있으면 예외 — 남기면 Windows 에서 DB 파일이 잠긴 채 남는다
    expect(() => d.sqlite.close(true)).not.toThrow();
  });

  test('옮긴 표시(imported_from)를 남긴다 — 설치 점검이 본다', async () => {
    const d = memory();
    await importInto(d, new FakeSource(javaSource()), { marker: '옛 내장 PostgreSQL(/old) · 2026-12-05T00:00:00.000Z' });
    const rows = d.db.select().from(schema.botSetting).all();
    expect(rows.find((r) => r.key === 'imported_from')?.value).toBe('옛 내장 PostgreSQL(/old) · 2026-12-05T00:00:00.000Z');
    expect(rows.find((r) => r.key === 'projects')?.value).toBe('acme/shop,acme/api');
  });

  test('옛 값: 활동 로그 GITLAB → REMOTE, 작업 공간 권한 read/edit/full → ask/bypass', async () => {
    const d = memory();
    const report = await importInto(d, new FakeSource(javaSource()));
    expect(
      d.db
        .select()
        .from(schema.issueEvent)
        .all()
        .map((e) => e.kind),
    ).toEqual(['STATE', 'REMOTE', 'TEXT']);
    expect(
      d.db
        .select()
        .from(schema.workspace)
        .all()
        .map((w) => [w.name, w.mode]),
    ).toEqual([
      ['논문', 'ask'],
      ['인프라', 'bypass'],
      ['그대로', 'bypass'],
    ]);
    expect(report.changes).toEqual(['활동 로그 종류 GITLAB → REMOTE: 1건', '작업 공간 권한 옛 값(read/edit/full) → ask/bypass: 2건']);
  });

  test('지운 번호를 다시 쓰지 않는다: 원본 순번이 앞서 있으면 그 다음 번호부터 쓴다', async () => {
    const d = memory();
    const data = javaSource();
    data.routine = { columns: ['id', 'name', 'question', 'projects', 'run_at', 'created_at', 'updated_at'], rows: [], seq: 3 };
    await importInto(d, new FakeSource(data));
    // issue_session: 가장 큰 id 3, 순번 7 → 다음은 8
    const next = d.db
      .insert(schema.issueSession)
      .values({ projectPath: 'acme/shop', issueNumber: 99, state: 'NEW' })
      .returning({ id: schema.issueSession.id })
      .get();
    expect(next.id).toBe(8);
    // 행이 하나도 없어도 순번은 옮긴다(routine 순번 3 → 다음은 4)
    const r = d.db
      .insert(schema.routine)
      .values({ name: 'r', question: 'q', projects: 'acme/shop', runAt: '09:00' })
      .returning({ id: schema.routine.id })
      .get();
    expect(r.id).toBe(4);
    // 원본 순번이 가장 큰 id 보다 작게 나와도(순번을 모르는 등) 가장 큰 id 다음부터
    const e = d.db.insert(schema.issueEvent).values({ sessionId: 3, kind: 'INFO' }).returning({ id: schema.issueEvent.id }).get();
    expect(e.id).toBe(6);
  });

  test('옛 이름 컬럼(issue_iid·mr_url)을 새 이름으로 읽고, 둘 다 있으면 새 이름이 빈 행만 옛 값으로 채운다', async () => {
    const d = memory();
    const data = javaSource();
    const old = ISSUE_SESSION_COLUMNS.map((c) => (c === 'issue_number' ? 'issue_iid' : c === 'pr_url' ? 'mr_url' : c));
    data.issue_session = {
      columns: [...old, 'pr_url', 'project_id'], // pr_url 은 새 이름도 있다(ensureColumns 이 반쯤 돈 DB), project_id 는 지운 컬럼
      rows: [
        {
          id: 1,
          project_path: 'acme/shop',
          issue_iid: 7,
          mr_url: 'https://old/1',
          pr_url: null,
          state: 'DONE',
          project_id: 42,
          created_at: T0,
          updated_at: T0,
          feedback_rounds: 0,
          verify_rounds: 0,
        },
        {
          id: 2,
          project_path: 'acme/shop',
          issue_iid: 8,
          mr_url: 'https://old/2',
          pr_url: 'https://new/2',
          state: 'DONE',
          project_id: 42,
          created_at: T0,
          updated_at: T0,
          feedback_rounds: 0,
          verify_rounds: 0,
        },
      ],
    };
    const report = await importInto(d, new FakeSource(data));
    expect(
      d.db
        .select()
        .from(schema.issueSession)
        .all()
        .map((s) => [s.issueNumber, s.prUrl]),
    ).toEqual([
      [7, 'https://old/1'],
      [8, 'https://new/2'],
    ]);
    expect(report.changes).toContain('issue_session 컬럼 issue_iid → issue_number');
    expect(report.ignoredColumns).toEqual(['issue_session.project_id']);
  });

  test('원본에 없는 컬럼은 기본값으로 채운다(오래된 설치 — 뒤늦게 생긴 컬럼)', async () => {
    const d = memory();
    const data = javaSource();
    data.research_job = {
      columns: [
        'id',
        'parent_id',
        'root_id',
        'question',
        'projects',
        'state',
        'turns',
        'input_tokens',
        'output_tokens',
        'elapsed_ms',
        'notify',
        'requester',
        'created_at',
        'updated_at',
      ],
      rows: [
        {
          id: 1,
          parent_id: null,
          root_id: 1,
          question: '구조?',
          projects: 'acme/shop',
          state: 'DONE',
          turns: 2,
          input_tokens: 1,
          output_tokens: 1,
          elapsed_ms: 1,
          notify: false,
          requester: 'routine',
          created_at: T0,
          updated_at: T0,
        },
      ],
    };
    const report = await importInto(d, new FakeSource(data));
    const [j] = d.db.select().from(schema.researchJob).all();
    expect(j).toMatchObject({ kind: 'doc', verify: false, verifyState: null, attachments: null, startedAt: null });
    expect(report.filledColumns).toContain('research_job.kind');
    expect(report.filledColumns).toContain('research_job.verify');
    // 3.5.0 의 PR 뒤 열: 옛 판에는 없다 — 기본값이 있어 이전이 멈추지 않는다(§8)
    for (const c of ['pushed_shas', 'pr_automation', 'ci_fix_rounds', 'merge_manual']) {
      expect(report.filledColumns).toContain(`issue_session.${c}`);
    }
  });

  test('NOT NULL 컬럼이 원본에서 비어 있으면 기본값(있을 때)', async () => {
    const d = memory();
    const data = javaSource();
    data.issue_session!.rows[0]!.feedback_rounds = null;
    await importInto(d, new FakeSource(data));
    expect(d.db.select().from(schema.issueSession).all()[0]!.feedbackRounds).toBe(0);
  });

  test('엉뚱한 DB·스키마(Dev Agent 테이블이 없음)면 0건을 옮겼다 하지 않고 멈춘다 — --replace 여도 지금 데이터를 지우지 않는다', async () => {
    const d = memory();
    d.db.insert(schema.notification).values({ kind: 'system', level: 'info', title: '지금 데이터' }).run();
    const empty = new FakeSource({ users: { columns: ['id'], rows: [] } });
    const dir = mkdtempSync(join(tmpdir(), 'dev-agent-import-'));
    dirs.push(dir);
    await expect(importInto(d, empty, { replace: true, backupFile: join(dir, 'b.db') })).rejects.toThrow(
      '원본(시험 원본)에 Dev Agent 의 테이블이 없습니다(bot_setting 이 없음)',
    );
    expect(count(d, 'notification')).toBe(1);
    expect(existsSync(join(dir, 'b.db'))).toBe(false);
  });

  test('꼭 있어야 할 컬럼이 원본에 없으면 아무것도 쓰지 않고 멈춘다', async () => {
    const d = memory();
    const data = javaSource();
    data.issue_session = { columns: ISSUE_SESSION_COLUMNS.filter((c) => c !== 'issue_number'), rows: [] };
    await expect(importInto(d, new FakeSource(data))).rejects.toThrow(
      '원본의 issue_session 테이블에 꼭 있어야 할 컬럼이 없습니다: issue_number',
    );
    expect(count(d, 'bot_setting')).toBe(0);
  });

  test('중간에 실패하면(형식이 맞지 않는 값·원본 끊김) DB 는 시작 전 그대로다', async () => {
    const d = memory();
    const data = javaSource();
    data.notification!.rows[0]!.created_at = '모름';
    const bad = importInto(d, new FakeSource(data));
    await expect(bad).rejects.toBeInstanceOf(ImportError);
    await expect(bad).rejects.toThrow('notification(id=40).created_at: 시각이 아닌 값(string)');
    expect(count(d, 'bot_setting')).toBe(0);
    expect(count(d, 'issue_event')).toBe(0);
    expect(d.sqlite.query('SELECT * FROM sqlite_sequence').all()).toEqual([]);

    const broken = new FakeSource(javaSource());
    broken.failOn = 'workspace';
    await expect(importInto(d, broken)).rejects.toThrow('원본 연결이 끊겼습니다');
    expect(count(d, 'issue_session')).toBe(0);
  });

  test('여러 묶음으로 나눠 읽는다(앞 묶음 마지막 키 다음부터)', async () => {
    const d = memory();
    const data = javaSource();
    data.issue_event!.rows = Array.from({ length: 12 }, (_, i) => ({
      id: String(i + 1),
      session_id: '3',
      kind: 'INFO',
      message: `m${i}`,
      detail: null,
      created_at: T0,
    }));
    const source = new FakeSource(data);
    await importInto(d, source, { batchSize: 5 });
    expect(count(d, 'issue_event')).toBe(12);
    expect(source.pages.filter((p) => p.table === 'issue_event').map((p) => p.after)).toEqual([null, '5', '10']);
    expect(
      d.db
        .select()
        .from(schema.issueEvent)
        .all()
        .map((e) => e.id),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // 글 키 테이블도 같은 방식
    const small = new FakeSource(javaSource());
    await importInto(memory(), small, { batchSize: 2 });
    expect(small.pages.filter((p) => p.table === 'bot_setting').map((p) => p.after)).toEqual([null, 'projects']);
  });

  test('이 홈의 DB 에 데이터가 있으면 멈추고, --replace 면 사본을 뜬 뒤 바꾼다', async () => {
    const d = memory();
    d.db.insert(schema.agentSkill).values({ name: 'new-dependency', description: '심은 것', body: 'b' }).run();
    d.db.insert(schema.notification).values({ kind: 'system', level: 'info', title: 'Dev Agent 시작됨' }).run();
    await expect(importInto(d, new FakeSource(javaSource()))).rejects.toThrow(
      '이 홈의 DB 에 이미 데이터가 있습니다(agent_skill 1건, notification 1건)',
    );
    expect(count(d, 'bot_setting')).toBe(0);

    const dir = mkdtempSync(join(tmpdir(), 'dev-agent-import-'));
    dirs.push(dir);
    const backupFile = join(dir, 'dev-agent.db.before-import');
    const report = await importInto(d, new FakeSource(javaSource()), { replace: true, backupFile });
    expect(report.backup).toBe(backupFile);
    expect(
      d.db
        .select()
        .from(schema.agentSkill)
        .all()
        .map((s) => s.name),
    ).toEqual(['regression-test']);
    expect(
      d.db
        .select()
        .from(schema.notification)
        .all()
        .map((n) => n.id),
    ).toEqual([40]);
    // 사본에는 바꾸기 전 데이터
    const saved = new Database(backupFile, { readonly: true });
    expect(saved.query<{ name: string }, []>('SELECT name FROM agent_skill').all()).toEqual([{ name: 'new-dependency' }]);
    saved.close();
  });
});
