import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { readEnvFile } from '@forgestead/agent-core/config/env.ts';
import { DB_FILE } from '@forgestead/agent-core/db/database.ts';
import { listen, type Listener, PortInUseError } from '@forgestead/agent-core/http/listen.ts';
import { sameFile } from '@forgestead/agent-core/platform/real-path.ts';

import { ENV_FILE } from '../boot/env-template.ts';
import { loadConfig } from '../config/config.ts';
import { type AppDatabase, openDatabase } from '../db/open.ts';
import { ImportError, importInto, type ImportReport } from './importer.ts';
import { type LegacySource, portOpen, resolveSource, withEmbeddedServer } from './legacy-home.ts';
import { withPostgres } from './postgres.ts';

/** `replace` 로 지우기 전 데이터의 사본 이름 앞부분(홈 폴더, 뒤에 시각이 붙는다) */
export const IMPORT_BACKUP_PREFIX = 'dev-agent.db.before-import';

/**
 * 이번 사본의 이름. 시각을 붙여 앞 사본을 덮지 않는다 — `--replace` 를 두 번 하면(엉뚱한 원본을 옮긴 뒤 바로잡기) 첫 사본에만
 * 원래 데이터가 있다.
 */
export function backupFileFor(home: string, at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  let file = join(home, `${IMPORT_BACKUP_PREFIX}-${stamp}`);
  for (let i = 2; existsSync(file); i++) {
    file = join(home, `${IMPORT_BACKUP_PREFIX}-${stamp}-${i}`);
  }
  return file;
}

export const IMPORT_USAGE = '사용법: dev-agent --import <옛 홈 폴더 | postgres://사용자@호스트:포트/DB> [--replace]';

export interface ImportCliOptions {
  /** 원본(옛 홈 폴더 또는 postgres 주소) */
  readonly source: string;
  readonly replace: boolean;
}

/** 명령줄에서 `--import <원본>`·`--replace` 를 읽는다. 원본이 없으면 null. */
export function parseImportArgs(argv: readonly string[]): ImportCliOptions | null {
  const at = argv.indexOf('--import');
  const source = at < 0 ? undefined : argv[at + 1];
  if (source === undefined || source.startsWith('--')) {
    return null;
  }
  return { source, replace: argv.includes('--replace') };
}

/**
 * `dev-agent --import <원본> [--replace]`: 옛 설치(Java 판)의 DB 를 이 홈(실행한 폴더)의 `dev-agent.db` 로 옮기고 끝낸다. 서버는 띄우지 않는다.
 * 종료 코드 0 = 옮김, 1 = 못 옮김(이 홈의 DB 는 바뀌지 않았다).
 *
 * 옮기는 동안 이 홈의 Dev Agent 가 돌면 안 된다 — 이 홈의 화면 포트를 잡아 둔다(이미 쓰고 있으면 멈춘다. 기동과 같은 「포트 → DB」 순서).
 * 옛 홈을 받았으면 옛 앱도 꺼져 있어야 한다(그 포트가 열려 있으면 멈춘다) — 돌고 있는 DB 를 옮기면 그 뒤의 기록이 빠진다.
 */
export async function runImport(argv: readonly string[], home: string, out: (line: string) => void = console.log): Promise<number> {
  const options = parseImportArgs(argv);
  if (options === null) {
    out(IMPORT_USAGE);
    return 1;
  }
  let secrets: readonly string[] = [];
  let listener: Listener | null = null;
  // 원본에 붙은 뒤 콜백 안에서 연다. 옮긴 결과도 콜백 안에서 받는다 — 그 뒤(원본 연결 닫기·임시 서버 내리기)의 오류는 실패가 아니다
  // (형식 검사가 콜백 안의 대입을 보지 못하므로 상자에 담는다)
  const target: { database: AppDatabase | null; report: ImportReport | null } = { database: null, report: null };
  let source: LegacySource | null = null;
  try {
    const resolved = resolveSource(options.source, home);
    source = resolved;
    secrets = resolved.kind === 'url' ? resolved.secrets : [];
    const config = loadConfig(process.env, readEnvFile(join(home, ENV_FILE)), home);
    try {
      listener = listen(config.port);
    } catch (e) {
      if (e instanceof PortInUseError) {
        throw new ImportError(
          `포트 ${config.port} 을 쓰는 프로그램이 있습니다. 이 홈의 Dev Agent(또는 옛 Java 판)가 실행 중이면 끄고 다시 하세요.`,
        );
      }
      throw e;
    }
    if (resolved.adminPort !== null && resolved.adminPort !== config.port && (await portOpen(resolved.adminPort))) {
      throw new ImportError(
        `옛 Dev Agent 가 아직 실행 중입니다(포트 ${resolved.adminPort}). 끄고 다시 하세요 — 실행 중인 DB 를 옮기면 그 뒤의 기록이 빠집니다.`,
      );
    }

    out(`원본: ${resolved.label}`);
    out(`대상: ${join(home, DB_FILE)}`);
    const run = (url: string, check?: { dataDir: string }) =>
      withPostgres(
        url,
        async (src, info) => {
          out(`PostgreSQL ${info.version} 에서 읽습니다…`);
          // 원본에 붙은 뒤에 연다 — 붙지 못하면 이 홈에 빈 DB 파일도 남기지 않는다
          const database = openDatabase(home);
          target.database = database;
          target.report = await importInto(database, src, {
            replace: options.replace,
            backupFile: backupFileFor(home, new Date()),
            marker: `${resolved.label} · ${new Date().toISOString()}`,
            onTable: (table, rows) => out(`  ${table.padEnd(16)} ${rows}건`),
          });
          return target.report;
        },
        check === undefined ? undefined : { dataDir: check.dataDir, sameDir: sameFile },
      );
    const report =
      resolved.kind === 'url'
        ? await run(resolved.url)
        : await withEmbeddedServer(resolved, (url) => run(url, { dataDir: resolved.dataDir }), out);
    printReport(report, resolved, home, out);
    return 0;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    if (target.report !== null && source !== null) {
      // 옮기기(트랜잭션)는 끝났다 — 「바뀌지 않았다」고 알리면 다시 하다가 「이미 데이터가 있습니다」를 만난다
      printReport(target.report, source, home, out);
      out(redact(`옮기기는 끝났지만 마무리(원본 연결 닫기·임시 DB 내리기)에서 오류가 났습니다: ${reason}`, secrets));
      return 0;
    }
    const message = e instanceof ImportError ? e.message : `옮기지 못했습니다(이 홈의 DB 는 바뀌지 않았습니다): ${reason}`;
    out(redact(message, secrets));
    return 1;
  } finally {
    target.database?.close();
    await listener?.server.stop(true);
  }
}

function printReport(report: ImportReport, source: LegacySource, home: string, out: (line: string) => void): void {
  const total = report.tables.reduce((n, t) => n + t.rows, 0);
  out(`옮겼습니다: ${total}건`);
  const absent = report.tables.filter((t) => !t.present).map((t) => t.table);
  if (absent.length > 0) {
    out(`원본에 없는 테이블(0건): ${absent.join(', ')}`);
  }
  for (const change of report.changes) {
    out(`바꾼 것: ${change}`);
  }
  if (report.filledColumns.length > 0) {
    out(`원본에 없어 기본값을 넣은 컬럼: ${report.filledColumns.join(', ')}`);
  }
  if (report.ignoredTables.length > 0) {
    out(`옮기지 않은 테이블(지금 판에 없는 기능): ${report.ignoredTables.join(', ')}`);
  }
  if (report.ignoredColumns.length > 0) {
    out(`옮기지 않은 컬럼: ${report.ignoredColumns.join(', ')}`);
  }
  if (report.backup !== null) {
    out(`바꾸기 전 데이터의 사본: ${report.backup}`);
  }
  out('');
  out('다음:');
  out('- 설정(.env)은 옮기지 않았습니다. 키 이름이 같으니 옛 홈의 .env 를 이 홈에 두면 됩니다(DB_* 줄은 더 쓰지 않습니다).');
  out(
    '- 작업 디렉터리(ISSUE_WORK_DIR)를 옛 판과 같은 곳으로 두어야 질의 첨부·작업 공간 되돌리기·세션 이어 쓰기가 그대로 됩니다(상대 경로면 홈 기준입니다).',
  );
  if (source.kind === 'embedded') {
    out(`- 옛 DB 폴더(${source.dataDir}, ${source.binDir})는 그대로 두었습니다. 새 판에서 확인한 뒤 지우세요.`);
  }
  out(`- 이제 이 폴더(${home})에서 dev-agent 를 실행하세요.`);
}

/** 오류 글에 비밀번호가 섞여 나오지 않게 가린다. */
function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s !== '') {
      out = out.replaceAll(s, '***');
    }
  }
  return out;
}
