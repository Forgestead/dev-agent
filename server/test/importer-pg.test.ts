import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { listen } from '@forgestead/agent-core/http/listen.ts';
import { capture } from '@forgestead/agent-core/platform/capture.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { realPath } from '@forgestead/agent-core/platform/real-path.ts';
import { SQL } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { openDatabase } from '../src/db/open.ts';
import * as schema from '../src/db/schema.ts';
import { IMPORT_BACKUP_PREFIX, runImport } from '../src/importer/cli.ts';

/**
 * 실제 PostgreSQL 로 옮기기(통합). 옛 Java 판의 홈을 흉내 낸다: `pgdata-embedded/`(initdb `-A trust -U postgres`, zonky 와 같게) +
 * `pg-bin/PG-test/`(이 PC 의 PostgreSQL 설치를 가리키는 링크). 스키마는 Java 2.8 판의 것 그대로다(`fixtures/java-2.8-schema.sql`).
 * 그 위에서 명령줄 `--import` 를 그대로 부른다 — 꺼진 내장 DB 를 띄워 읽고 내리는 길, 떠 있는 서버에 붙는 길, postgres 주소로 주는 길.
 *
 * PostgreSQL 실행 파일이 있어야 돈다(`PG_BIN` 또는 `PGBIN` 환경변수, `pg_config`, Homebrew, Linux 의 /usr/lib/postgresql/<판>/bin).
 * 오래 걸리므로(initdb·기동 몇 초) `SLOW_TESTS=1` 일 때만 — CI 는 켠다(GitHub 실행기에는 PostgreSQL 이 깔려 있다).
 */

const EXE = process.platform === 'win32' ? '.exe' : '';

function pgBinDir(): string | null {
  const has = (dir: string | undefined | null): dir is string =>
    !!dir && existsSync(join(dir, `initdb${EXE}`)) && existsSync(join(dir, `pg_ctl${EXE}`));
  for (const dir of [process.env.PG_BIN, process.env.PGBIN]) {
    if (has(dir)) {
      return dir;
    }
  }
  const pgConfig = Bun.which('pg_config');
  if (pgConfig !== null) {
    const r = Bun.spawnSync([pgConfig, '--bindir'], { stdout: 'pipe', stderr: 'ignore', env: {} });
    const dir = r.stdout.toString().trim();
    if (has(dir)) {
      return dir;
    }
  }
  const linux = existsSync('/usr/lib/postgresql')
    ? readdirSync('/usr/lib/postgresql')
        .sort()
        .reverse()
        .map((v) => `/usr/lib/postgresql/${v}/bin`)
    : [];
  const initdb = Bun.which(`initdb${EXE}`);
  for (const dir of [...linux, '/opt/homebrew/bin', '/usr/local/bin', initdb === null ? null : dirname(initdb)]) {
    if (has(dir)) {
      return dir;
    }
  }
  return null;
}

const BIN = process.env.SLOW_TESTS === '1' ? pgBinDir() : null;
const run = BIN === null ? describe.skip : describe;
if (process.env.SLOW_TESTS === '1' && BIN === null) {
  console.warn('PostgreSQL 실행 파일이 없어 실제 PostgreSQL 이전 시험을 건너뜁니다(PG_BIN 으로 지정할 수 있습니다).');
}

/** 옛 Java 판(2.8)의 스키마 — 그 판이 첫 기동 때 만들던 그대로(옛 설치를 흉내 낸다). */
const REPO_SCHEMA = resolve(import.meta.dir, 'fixtures/java-2.8-schema.sql');

let root: string;
let oldHome: string;
let dataDir: string;

function freePort(): number {
  const l = listen(0);
  const port = l.port;
  void l.server.stop(true);
  return port;
}

/** 출력은 받지 않는다 — `pg_ctl start` 가 띄운 서버가 파이프를 물려받으면(Windows) 끝나지 않는다. 이유는 서버 로그로 본다. */
async function pgCtl(...args: string[]): Promise<void> {
  const child = Bun.spawn([join(BIN!, `pg_ctl${EXE}`), '-D', dataDir, ...args], {
    env: cleanEnv(),
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const code = await child.exited;
  if (code !== 0) {
    const log = existsSync(join(root, 'pg.log')) ? readFileSync(join(root, 'pg.log'), 'utf8').slice(-2000) : '';
    throw new Error(`pg_ctl ${args.at(-1)} 실패(종료 코드 ${code}): ${log}`);
  }
}

/** 시험 동안만 옛 DB 를 띄운다(주어진 포트). */
async function startOld(port: number): Promise<void> {
  const sock = process.platform === 'win32' ? '' : ` -k "${root}"`;
  await pgCtl('-l', join(root, 'pg.log'), '-w', '-o', `-p ${port} -c listen_addresses=127.0.0.1${sock}`, 'start');
}

async function stopOld(): Promise<void> {
  await pgCtl('-m', 'fast', '-w', 'stop');
}

const T0 = '2026-11-01 09:00:00.123456+00';

/** Java 판 스키마 + 옛 설치의 흔적(옛 이름 컬럼·옛 값·없앤 테이블·지운 끝 번호)이 있는 데이터. */
async function seed(port: number): Promise<void> {
  const sql = new SQL({
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    hostname: '127.0.0.1',
    port,
    database: 'postgres',
    username: 'postgres',
    max: 1,
  });
  try {
    // 첫 기동 때처럼 DROP 문은 빼고 실행(Bootstrap 과 같다)
    const ddl = readFileSync(REPO_SCHEMA, 'utf8')
      .split('\n')
      .filter((l) => !/^\s*DROP\s/i.test(l))
      .join('\n');
    await sql.unsafe(ddl);
    await sql.unsafe(`
      ALTER TABLE issue_session RENAME COLUMN pr_url TO mr_url;
      ALTER TABLE issue_session ADD COLUMN project_id BIGINT;
      CREATE TABLE chat_message (id BIGSERIAL PRIMARY KEY, text TEXT);
      INSERT INTO chat_message (text) VALUES ('옛 대화');
      INSERT INTO bot_setting (key, value, updated_at) VALUES ('projects', 'acme/shop', '${T0}'), ('skills_seeded', '1', '${T0}');
      INSERT INTO issue_session (project_path, issue_number, issue_title, state, mr_url, project_id, created_at, updated_at)
        VALUES ('acme/shop', 12, '로그인 버튼이 안 눌림 🐛', 'DONE', 'https://github.com/acme/shop/pull/13', 42, '${T0}', '${T0}'),
               ('acme/shop', 13, '지울 것', 'NEW', NULL, NULL, '${T0}', '${T0}');
      DELETE FROM issue_session WHERE issue_number = 13;
      INSERT INTO issue_event (session_id, kind, message, detail, created_at)
        VALUES (1, 'GITLAB', 'MR 만듦', E'긴 본문\\n두 줄', '${T0}'), (3000000001, 'TEXT', '작업 공간', NULL, '${T0}');
      INSERT INTO claude_usage (source, stage, model, input_tokens, output_tokens, limit_hit, at)
        VALUES ('agent', 'FIX', 'opus', 9876543210, 12, true, '${T0}');
      INSERT INTO research_job (root_id, question, projects, state, notify, verify, kind, created_at, updated_at)
        VALUES (1, '구조 설명', 'acme/shop@develop', 'DONE', false, true, 'issue', '${T0}', '${T0}');
      INSERT INTO maintain_turn (thread_id, question, state, created_at, updated_at) VALUES (1, '버그 고쳐 줘', 'DONE', '${T0}', '${T0}');
      INSERT INTO workspace (name, path, mode, ops_mcp, created_at, updated_at) VALUES ('논문', '/Users/me/paper', 'edit', false, '${T0}', '${T0}');
      INSERT INTO workspace_turn (workspace_id, thread_id, question, state, origin, reverted_at, created_at, updated_at)
        VALUES (1, 1, '그림 고쳐 줘', 'DONE', 'messenger', '${T0}', '${T0}', '${T0}');
      INSERT INTO mcp_server (name, type, url, headers, enabled) VALUES ('db', 'http', 'http://127.0.0.1:9000/mcp', 'Authorization: Bearer \${DB_MCP_TOKEN}', false);
      INSERT INTO agent_skill (name, description, body, stages) VALUES ('regression-test', '회귀 시험', '본문', 'fix');
      INSERT INTO routine (name, question, projects, run_at, days, verify) VALUES ('아침', '어제 바뀐 것', 'acme/shop', '09:00', 'MON,TUE', NULL);
      INSERT INTO notification (kind, level, title, link, created_at) VALUES ('issue', 'info', '설계 확인', '/agent.html#ref=acme/shop#12', '${T0}');
    `);
  } finally {
    await sql.close();
  }
}

function writeEnv(dir: string, lines: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.env'), `${lines.join('\n')}\n`);
}

beforeAll(async () => {
  if (BIN === null) {
    return;
  }
  root = realPath(mkdtempSync(join(tmpdir(), 'dev-agent-import-pg-')));
  oldHome = join(root, 'old-home');
  dataDir = join(oldHome, 'pgdata-embedded');
  // zonky 의 배치: pg-bin/PG-<해시>/bin/pg_ctl — 이 PC 의 설치 폴더를 가리키는 링크로 흉내 낸다(Windows 는 정션)
  mkdirSync(join(oldHome, 'pg-bin'), { recursive: true });
  symlinkSync(dirname(BIN), join(oldHome, 'pg-bin', 'PG-test'), process.platform === 'win32' ? 'junction' : 'dir');
  const init = await capture(
    [join(BIN, `initdb${EXE}`), '-D', dataDir, '-A', 'trust', '-U', 'postgres', '-E', 'UTF8', '--locale=C'],
    120_000,
  );
  if (init.kind !== 'done' || init.code !== 0) {
    throw new Error(`initdb 실패: ${init.kind === 'done' ? init.out + init.err : init.kind}`);
  }
  const port = freePort();
  await startOld(port);
  try {
    await seed(port);
  } finally {
    await stopOld();
  }
}, 180_000);

afterAll(() => {
  if (root !== undefined) {
    rmSync(root, { recursive: true, force: true });
  }
});

run('데이터 이전 — 실제 PostgreSQL', () => {
  test('꺼진 옛 내장 DB 를 잠깐 띄워 옮기고 내린다 — 값·형식·순번·옛 이름과 값', async () => {
    writeEnv(oldHome, [`ADMIN_PORT=${freePort()}`, `DB_EMBEDDED_PORT=${freePort()}`]);
    const home = join(root, 'new-1');
    writeEnv(home, [`ADMIN_PORT=${freePort()}`]);
    const lines: string[] = [];
    const code = await runImport(['--import', oldHome], home, (l) => lines.push(l));
    expect(code, lines.join('\n')).toBe(0);
    expect(lines.join('\n')).toContain('옛 내장 DB 를 잠깐 띄웁니다');
    expect(lines).toContain('바꾼 것: issue_session 컬럼 mr_url → pr_url');
    expect(lines).toContain('바꾼 것: 활동 로그 종류 GITLAB → REMOTE: 1건');
    expect(lines).toContain('옮기지 않은 테이블(지금 판에 없는 기능): chat_message');
    expect(lines).toContain('옮기지 않은 컬럼: issue_session.project_id');
    // 옛 DB 는 다시 내려가 있다(데이터 폴더가 쓰이지 않는다)
    expect(existsSync(join(dataDir, 'postmaster.pid'))).toBe(false);

    const d = openDatabase(home);
    try {
      const [s] = d.db.select().from(schema.issueSession).all();
      expect(s).toMatchObject({
        id: 1,
        issueNumber: 12,
        issueTitle: '로그인 버튼이 안 눌림 🐛',
        prUrl: 'https://github.com/acme/shop/pull/13',
      });
      expect(s!.createdAt.toISOString()).toBe('2026-11-01T09:00:00.123Z');
      expect(
        d.db
          .select()
          .from(schema.issueEvent)
          .all()
          .map((e) => [e.sessionId, e.kind, e.detail]),
      ).toEqual([
        [1, 'REMOTE', '긴 본문\n두 줄'],
        [3_000_000_001, 'TEXT', null],
      ]);
      expect(d.db.select().from(schema.claudeUsage).all()[0]).toMatchObject({ inputTokens: 9_876_543_210, limitHit: true });
      expect(d.db.select().from(schema.researchJob).all()[0]).toMatchObject({
        projects: 'acme/shop@develop',
        verify: true,
        kind: 'issue',
        startedAt: null,
      });
      expect(d.db.select().from(schema.workspace).all()[0]).toMatchObject({ mode: 'ask', opsMcp: false });
      expect(d.db.select().from(schema.workspaceTurn).all()[0]).toMatchObject({ origin: 'messenger' });
      expect(d.db.select().from(schema.mcpServer).all()[0]).toMatchObject({
        enabled: false,
        headers: 'Authorization: Bearer ${DB_MCP_TOKEN}',
      });
      expect(d.db.select().from(schema.routine).all()[0]).toMatchObject({ verify: null, enabled: true, days: 'MON,TUE' });
      // 지운 끝 번호(issue_session 2)를 다시 쓰지 않는다
      const next = d.db
        .insert(schema.issueSession)
        .values({ projectPath: 'acme/api', issueNumber: 1, state: 'NEW' })
        .returning({ id: schema.issueSession.id })
        .get();
      expect(next.id).toBe(3);
    } finally {
      d.close();
    }

    // 다시 하면 멈추고(데이터가 있다), --replace 면 사본을 뜬 뒤 바꾼다
    const again: string[] = [];
    expect(await runImport(['--import', oldHome], home, (l) => again.push(l))).toBe(1);
    expect(again.join('\n')).toContain('이미 데이터가 있습니다');
    expect(await runImport(['--import', oldHome, '--replace'], home, () => {})).toBe(0);
    expect(readdirSync(home).filter((n) => n.startsWith(`${IMPORT_BACKUP_PREFIX}-`))).toHaveLength(1);
  }, 180_000);

  test('옛 내장 DB 가 떠 있으면 그 서버에 붙고, postgres 주소로도 옮긴다', async () => {
    const port = freePort();
    writeEnv(oldHome, [`ADMIN_PORT=${freePort()}`, `DB_EMBEDDED_PORT=${port}`]);
    await startOld(port);
    try {
      const home = join(root, 'new-2');
      writeEnv(home, [`ADMIN_PORT=${freePort()}`]);
      const lines: string[] = [];
      expect(await runImport(['--import', oldHome], home, (l) => lines.push(l)), lines.join('\n')).toBe(0);
      expect(lines.join('\n')).toContain('이미 떠 있어 그대로 붙습니다');
      expect(lines).toContain('옮겼습니다: 14건');

      const viaUrl = join(root, 'new-3');
      writeEnv(viaUrl, [`ADMIN_PORT=${freePort()}`]);
      const out: string[] = [];
      expect(
        await runImport(['--import', `postgres://postgres@127.0.0.1:${port}/postgres`], viaUrl, (l) => out.push(l)),
        out.join('\n'),
      ).toBe(0);
      expect(out).toContain('옮겼습니다: 14건');
    } finally {
      await stopOld();
    }
  }, 180_000);

  test.skipIf(process.platform === 'win32')(
    '옮기는 중에 중단(Ctrl+C·SIGTERM)하면 잠깐 띄운 옛 DB 를 내리고 끝낸다',
    async () => {
      writeEnv(oldHome, [`ADMIN_PORT=${freePort()}`, `DB_EMBEDDED_PORT=${freePort()}`]);
      const home = join(root, 'new-5');
      writeEnv(home, [`ADMIN_PORT=${freePort()}`]);
      const child = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../src/main.ts'), '--import', oldHome], {
        cwd: home,
        env: cleanEnv(),
        stdout: 'pipe',
        stderr: 'ignore',
      });
      // 「잠깐 띄웁니다」가 나오면(pg_ctl start 를 부르는 중) 중단 신호를 보낸다
      const reader = child.stdout.getReader();
      let seen = '';
      while (!seen.includes('잠깐 띄웁니다')) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        seen += new TextDecoder().decode(value);
      }
      child.kill('SIGINT');
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        seen += new TextDecoder().decode(value);
      }
      const code = await child.exited;
      expect(code, seen).toBe(130);
      expect(seen).toContain('중단합니다 — 옛 내장 DB 를 내립니다');
      expect(existsSync(join(dataDir, 'postmaster.pid'))).toBe(false);
    },
    120_000,
  );

  test('옛 앱이 아직 돌고 있으면(화면 포트가 열려 있음) 옮기지 않는다', async () => {
    const running = listen(0);
    try {
      writeEnv(oldHome, [`ADMIN_PORT=${running.port}`, `DB_EMBEDDED_PORT=${freePort()}`]);
      const home = join(root, 'new-4');
      writeEnv(home, [`ADMIN_PORT=${freePort()}`]);
      const lines: string[] = [];
      expect(await runImport(['--import', oldHome], home, (l) => lines.push(l))).toBe(1);
      expect(lines.join('\n')).toContain(`옛 Dev Agent 가 아직 실행 중입니다(포트 ${running.port})`);
      expect(existsSync(join(home, 'dev-agent.db'))).toBe(false);
    } finally {
      await running.server.stop(true);
    }
  }, 60_000);
});
