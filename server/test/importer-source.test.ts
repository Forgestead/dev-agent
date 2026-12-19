import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen } from '@forgestead/agent-core/http/listen.ts';
import { afterAll, describe, expect, test } from 'bun:test';

import { backupFileFor, IMPORT_USAGE, parseImportArgs, runImport } from '../src/importer/cli.ts';
import { EMBEDDED_PORT, findPgCtl, jdbcToUrl, resolveSource, withEmbeddedServer } from '../src/importer/legacy-home.ts';
import { explicitOptions } from '../src/importer/postgres.ts';

const root = mkdtempSync(join(tmpdir(), 'dev-agent-import-src-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** 옛 홈 하나(.env 줄, 내장 DB 폴더가 있는지). */
function oldHome(env: string[], embedded = false): string {
  const dir = join(root, `old-${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.env'), `${env.join('\n')}\n`);
  if (embedded) {
    mkdirSync(join(dir, 'pgdata-embedded'), { recursive: true });
    writeFileSync(join(dir, 'pgdata-embedded', 'PG_VERSION'), '16\n');
  }
  return dir;
}

describe('원본 풀기', () => {
  test('postgres 주소: 그대로, 보고용 글에서는 비밀번호를 가린다', () => {
    const s = resolveSource('postgres://dev:p%40ss@db.local:5433/agent', root);
    expect(s).toMatchObject({ kind: 'url', url: 'postgres://dev:p%40ss@db.local:5433/agent', adminPort: null });
    if (s.kind === 'url') {
      expect(s.label).toBe('PostgreSQL postgres://dev:***@db.local:5433/agent');
      expect(s.secrets).toContain('p@ss');
    }
  });

  test('옛 홈: .env 에 DB_URL 이 있으면 그 DB(DB_USERNAME·DB_PASSWORD 를 주소에 넣는다)', () => {
    const home = oldHome([
      'DB_URL=jdbc:postgresql://10.0.0.5:5432/devagent',
      'DB_USERNAME=dev',
      'DB_PASSWORD=p@ss:w/rd',
      'ADMIN_PORT=8780',
    ]);
    const s = resolveSource(home, root);
    expect(s).toMatchObject({ kind: 'url', url: 'postgres://dev:p%40ss%3Aw%2Frd@10.0.0.5:5432/devagent', adminPort: 8780 });
    if (s.kind === 'url') {
      expect(s.label).not.toContain('p%40ss');
      expect(s.secrets).toContain('p@ss:w/rd');
    }
  });

  test('옛 홈: DB_URL 이 없으면 내장 DB(기본 포트 54329, DB_EMBEDDED_PORT 로 바꾼 것), 상대 경로는 실행한 폴더 기준', () => {
    const home = oldHome([], true);
    expect(resolveSource(home, root)).toMatchObject({
      kind: 'embedded',
      home,
      dataDir: join(home, 'pgdata-embedded'),
      binDir: join(home, 'pg-bin'),
      port: EMBEDDED_PORT,
      adminPort: 8777,
    });
    const moved = oldHome(['DB_EMBEDDED_PORT=55000', 'ADMIN_PORT=abc'], true);
    expect(resolveSource(moved.slice(root.length + 1), root)).toMatchObject({ kind: 'embedded', port: 55000, adminPort: 8777 });
  });

  test('DB_* 는 옛 홈의 .env 에서만 읽는다(셸의 DB_URL 은 다른 프로젝트의 것일 수 있다)', () => {
    const before = process.env.DB_URL;
    process.env.DB_URL = 'jdbc:postgresql://other-project:5432/x';
    try {
      expect(resolveSource(oldHome([], true), root).kind).toBe('embedded');
    } finally {
      if (before === undefined) {
        delete process.env.DB_URL;
      } else {
        process.env.DB_URL = before;
      }
    }
  });

  test('못 푸는 원본은 이유와 함께 멈춘다', () => {
    expect(() => resolveSource('', root)).toThrow('옮겨 올 원본을 주세요');
    expect(() => resolveSource('jdbc:postgresql://h/db', root)).toThrow('postgres://');
    // 비밀번호의 % 를 인코딩하지 않으면 무엇이 틀렸는지 알린다(비밀번호는 싣지 않는다)
    expect(() => resolveSource('postgres://dev:50%off@db/agent', root)).toThrow(/% 는 %25 로/);
    expect(() => resolveSource('postgres://dev:50%off@db/agent', root)).not.toThrow(/50%off/);
    expect(() => resolveSource(join(root, 'no-such-home'), root)).toThrow('옛 홈 폴더가 없습니다');
    expect(() => resolveSource(oldHome([]), root)).toThrow('옛 DB 를 찾지 못했습니다');
    // 서버 배포: DB_URL 은 기동 때 만들어 .env 에 없다
    expect(() => resolveSource(oldHome(['DB_USERNAME=dev', 'DB_PASSWORD=x']), root)).toThrow(
      'postgres://사용자@호스트:포트/DB 로 직접 주세요',
    );
  });

  test('jdbc 주소 바꾸기: 사용자·비밀번호·sslmode·currentSchema, 드라이버 전용 값은 버림', () => {
    expect(jdbcToUrl('jdbc:postgresql://h:5432/db')).toBe('postgres://h:5432/db');
    expect(jdbcToUrl('jdbc:postgresql://h/db?user=a&password=b&sslmode=require&ApplicationName=x')).toBe(
      'postgres://a:b@h/db?sslmode=require',
    );
    expect(jdbcToUrl('jdbc:postgresql://h/db?user=a&currentSchema=app', 'override')).toBe('postgres://override@h/db?search_path=app');
    expect(jdbcToUrl('jdbc:postgresql:devagent')).toBe('postgres://127.0.0.1:5432/devagent');
    // DB 이름이 없으면 비워 둔다 — 붙을 때 사용자 이름(pgjdbc·libpq 와 같다)
    expect(jdbcToUrl('jdbc:postgresql://h:6543/', 'devagent')).toBe('postgres://devagent@h:6543/');
    expect(explicitOptions(jdbcToUrl('jdbc:postgresql://h:6543/', 'devagent'))).toMatchObject({
      database: 'devagent',
      username: 'devagent',
    });
    expect(() => jdbcToUrl('jdbc:postgresql://h1,h2/db')).toThrow('호스트가 여럿');
    expect(() => jdbcToUrl('jdbc:mysql://h/db')).toThrow('DB_URL 을 읽지 못했습니다');
  });

  test('연결 옵션: 주소의 부분을 옵션으로 못 박는다(PGDATABASE 같은 환경변수가 앞서지 않게), 비밀번호가 없으면 비워 둔다', () => {
    expect(explicitOptions('postgres://postgres@127.0.0.1:54329/postgres')).toEqual({
      hostname: '127.0.0.1',
      port: 54329,
      database: 'postgres',
      username: 'postgres',
    });
    expect(explicitOptions('postgres://a:p%40ss@[::1]/db')).toEqual({
      hostname: '::1',
      port: 5432,
      database: 'db',
      username: 'a',
      password: 'p@ss',
    });
    expect(explicitOptions('postgres://dev@h')).toEqual({ hostname: 'h', port: 5432, database: 'dev', username: 'dev' });
    expect(explicitOptions('postgres://h')).toEqual({ hostname: 'h', port: 5432 });
    expect(() => explicitOptions('postgres://dev:50%off@h/db')).toThrow('비밀번호에 퍼센트 인코딩이 잘못된 글자');
  });
});

describe('옛 내장 DB 실행 파일 찾기', () => {
  test('pg-bin/PG-<해시>/bin/pg_ctl — 없으면 멈추고, 하나면 그것', async () => {
    const home = oldHome([], true);
    await expect(findPgCtl(join(home, 'pg-bin'), join(home, 'pgdata-embedded'))).rejects.toThrow('실행 파일을 찾지 못했습니다');
    const exe = process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl';
    mkdirSync(join(home, 'pg-bin', 'PG-abc', 'bin'), { recursive: true });
    writeFileSync(join(home, 'pg-bin', 'PG-abc', 'bin', exe), '');
    expect(await findPgCtl(join(home, 'pg-bin'), join(home, 'pgdata-embedded'))).toBe(join(home, 'pg-bin', 'PG-abc', 'bin', exe));
  });

  test.skipIf(process.platform === 'win32')('여럿이면 데이터 폴더의 PG_VERSION 과 주 버전이 같은 것', async () => {
    const home = oldHome([], true);
    for (const [dir, version] of [
      ['PG-old', '14.9'],
      ['PG-new', '16.4'],
    ] as const) {
      mkdirSync(join(home, 'pg-bin', dir, 'bin'), { recursive: true });
      const file = join(home, 'pg-bin', dir, 'bin', 'pg_ctl');
      writeFileSync(file, `#!/bin/sh\necho "pg_ctl (PostgreSQL) ${version}"\n`);
      chmodSync(file, 0o755);
    }
    expect(await findPgCtl(join(home, 'pg-bin'), join(home, 'pgdata-embedded'))).toBe(join(home, 'pg-bin', 'PG-new', 'bin', 'pg_ctl'));
    writeFileSync(join(home, 'pgdata-embedded', 'PG_VERSION'), '17\n');
    await expect(findPgCtl(join(home, 'pg-bin'), join(home, 'pgdata-embedded'))).rejects.toThrow('PostgreSQL 17');
  });
});

describe('옛 내장 DB 띄우기', () => {
  test.skipIf(process.platform === 'win32')('띄우기가 실패하면(시간 초과 등) 계속 뜨는 중일 수 있는 서버를 내려 둔다', async () => {
    const home = oldHome([], true);
    const bin = join(home, 'pg-bin', 'PG-fake', 'bin');
    mkdirSync(bin, { recursive: true });
    const calls = join(home, 'calls.txt');
    // 가짜 pg_ctl: 받은 명령(start/stop)을 적고, start 는 실패한다
    writeFileSync(join(bin, 'pg_ctl'), `#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "$last" >> "${calls}"\n[ "$last" = stop ]\n`);
    chmodSync(join(bin, 'pg_ctl'), 0o755);
    const source = resolveSource(home, root);
    if (source.kind !== 'embedded') {
      throw new Error('내장 DB 원본이어야 한다');
    }
    const closed = listen(0);
    const port = closed.port;
    await closed.server.stop(true);
    await expect(withEmbeddedServer({ ...source, port }, async () => 'x')).rejects.toThrow('옛 내장 DB 를 띄우지 못했습니다');
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['start', 'stop']);
  });
});

describe('명령줄 --import', () => {
  test('바꾸기 전 사본은 시각을 붙여 앞 사본을 덮지 않는다', () => {
    const home = join(root, 'backups');
    mkdirSync(home, { recursive: true });
    const at = new Date(2026, 11, 5, 9, 8, 7);
    const first = backupFileFor(home, at);
    expect(first).toBe(join(home, 'dev-agent.db.before-import-20261205-090807'));
    writeFileSync(first, 'A');
    expect(backupFileFor(home, at)).toBe(join(home, 'dev-agent.db.before-import-20261205-090807-2'));
  });

  test('인자 읽기', () => {
    expect(parseImportArgs(['--import', '/old'])).toEqual({ source: '/old', replace: false });
    expect(parseImportArgs(['--replace', '--import', 'postgres://h/db'])).toEqual({ source: 'postgres://h/db', replace: true });
    expect(parseImportArgs(['--import'])).toBeNull();
    expect(parseImportArgs(['--import', '--replace'])).toBeNull();
  });

  test('원본이 없으면 사용법, 못 푸는 원본이면 이유 — 둘 다 종료 코드 1 이고 DB 를 만들지 않는다', async () => {
    const lines: string[] = [];
    expect(await runImport(['--import'], root, (l) => lines.push(l))).toBe(1);
    expect(lines).toEqual([IMPORT_USAGE]);
    const home = join(root, 'target-1');
    mkdirSync(home);
    const out: string[] = [];
    expect(await runImport(['--import', join(root, 'nowhere')], home, (l) => out.push(l))).toBe(1);
    expect(out.join('\n')).toContain('옛 홈 폴더가 없습니다');
    expect(existsSync(join(home, 'dev-agent.db'))).toBe(false);
  });

  test('이 홈의 화면 포트를 누가 쓰고 있으면(앱이 실행 중) 멈춘다', async () => {
    const running = listen(0);
    try {
      const home = join(root, 'target-2');
      mkdirSync(home);
      writeFileSync(join(home, '.env'), `ADMIN_PORT=${running.port}\n`);
      const out: string[] = [];
      expect(await runImport(['--import', 'postgres://postgres@127.0.0.1:1/postgres'], home, (l) => out.push(l))).toBe(1);
      expect(out.join('\n')).toContain(`포트 ${running.port} 을 쓰는 프로그램이 있습니다`);
      expect(existsSync(join(home, 'dev-agent.db'))).toBe(false);
    } finally {
      await running.server.stop(true);
    }
  });

  test('연결 실패 글에 비밀번호가 나오지 않는다', async () => {
    const closed = listen(0);
    const port = closed.port;
    await closed.server.stop(true);
    const home = join(root, 'target-3');
    mkdirSync(home);
    const free = listen(0);
    writeFileSync(join(home, '.env'), `ADMIN_PORT=${free.port}\n`);
    await free.server.stop(true);
    const out: string[] = [];
    expect(await runImport(['--import', `postgres://dev:Sup3rS3cret@127.0.0.1:${port}/devagent`], home, (l) => out.push(l))).toBe(1);
    expect(out.join('\n')).not.toContain('Sup3rS3cret');
    expect(out[0]).toBe(`원본: PostgreSQL postgres://dev:***@127.0.0.1:${port}/devagent`);
    expect(out.at(-1)).toContain(`원본 DB(127.0.0.1:${port}/devagent)에 붙지 못했습니다`);
    // 붙지 못하면 이 홈에 DB 파일을 만들지 않는다
    expect(existsSync(join(home, 'dev-agent.db'))).toBe(false);
  }, 30_000);
});
