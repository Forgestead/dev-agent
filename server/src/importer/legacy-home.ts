import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { readEnvFile } from '@forgestead/agent-core/config/env.ts';
import { listen } from '@forgestead/agent-core/http/listen.ts';
import { capture } from '@forgestead/agent-core/platform/capture.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { isWindows } from '@forgestead/agent-core/platform/os.ts';

import { ENV_FILE } from '../boot/env-template.ts';
import { ImportError } from './importer.ts';
import { decodePart } from './postgres.ts';

/** Java 판 내장 DB 의 기본 포트(`Bootstrap.EMBEDDED_PORT`, `.env` 의 `DB_EMBEDDED_PORT` 로 바꿀 수 있었다). */
export const EMBEDDED_PORT = 54329;
/** Java 판 홈 안의 내장 DB 데이터 폴더·바이너리 폴더(`Bootstrap` → `EmbeddedDb`). */
export const EMBEDDED_DATA_DIR = 'pgdata-embedded';
export const EMBEDDED_BIN_DIR = 'pg-bin';
/** Java 판 화면 포트 기본값 */
const DEFAULT_ADMIN_PORT = 8777;

/** 옮겨 올 원본. */
export type LegacySource =
  | {
      readonly kind: 'url';
      readonly url: string;
      /** 보고용(비밀번호를 가린 주소) */
      readonly label: string;
      /** 오류 글에서 가릴 값 */
      readonly secrets: readonly string[];
      /** 옛 앱의 화면 포트(옛 홈을 받았을 때만 — 실행 중인지 본다) */
      readonly adminPort: number | null;
    }
  | {
      readonly kind: 'embedded';
      readonly home: string;
      readonly dataDir: string;
      readonly binDir: string;
      readonly port: number;
      readonly adminPort: number;
      readonly label: string;
    };

/**
 * 명령줄의 원본(`--import <원본>`)을 푼다.
 * - `postgres://사용자@호스트:포트/DB` — 그 DB(비밀번호는 주소 대신 `PGPASSWORD` 로 줄 수 있다)
 * - 옛 홈 폴더(Java 판을 실행하던 곳) — 그 폴더 `.env` 의 `DB_URL`(+`DB_USERNAME`·`DB_PASSWORD`)이 있으면 그 DB, 없으면 내장 DB(`pgdata-embedded/`).
 *   `DB_*` 는 **그 `.env` 에서만** 읽는다(OS 환경의 `DB_URL` 은 다른 프로젝트의 것일 수 있다).
 */
export function resolveSource(arg: string, cwd: string): LegacySource {
  const text = arg.trim();
  if (text === '') {
    throw new ImportError('옮겨 올 원본을 주세요: 옛 홈 폴더(Java 판을 실행하던 곳) 또는 postgres://사용자@호스트:포트/DB');
  }
  if (/^postgres(ql)?:\/\//i.test(text)) {
    return urlSource(text, null);
  }
  if (/^jdbc:/i.test(text)) {
    throw new ImportError(
      'jdbc: 주소 대신 postgres://사용자@호스트:포트/DB 형식으로 주거나, 옛 홈 폴더를 주세요(비밀번호는 PGPASSWORD 환경변수로).',
    );
  }
  const home = resolve(cwd, text);
  if (!isDirectory(home)) {
    throw new ImportError(`옛 홈 폴더가 없습니다: ${home}`);
  }
  const env = readEnvFile(join(home, ENV_FILE));
  const adminPort = portOr(env.get('ADMIN_PORT'), DEFAULT_ADMIN_PORT);
  const dbUrl = (env.get('DB_URL') ?? '').trim();
  if (dbUrl !== '') {
    return urlSource(jdbcToUrl(dbUrl, env.get('DB_USERNAME'), env.get('DB_PASSWORD')), adminPort);
  }
  const dataDir = join(home, EMBEDDED_DATA_DIR);
  if (!existsSync(join(dataDir, 'PG_VERSION'))) {
    const hint =
      (env.get('DB_USERNAME') ?? '').trim() !== ''
        ? ' .env 에 DB_URL 이 없지만 DB_USERNAME 이 있습니다 — 서버 배포처럼 DB 주소를 기동 때 만들었다면 postgres://사용자@호스트:포트/DB 로 직접 주세요(비밀번호는 PGPASSWORD).'
        : ' Java 판을 실행하던 폴더(.env 와 pgdata-embedded 가 있는 곳)를 주세요.';
    throw new ImportError(`옛 DB 를 찾지 못했습니다(${dataDir} 가 없습니다).${hint}`);
  }
  return {
    kind: 'embedded',
    home,
    dataDir,
    binDir: join(home, EMBEDDED_BIN_DIR),
    port: portOr(env.get('DB_EMBEDDED_PORT'), EMBEDDED_PORT),
    adminPort,
    label: `옛 내장 PostgreSQL(${dataDir})`,
  };
}

function urlSource(url: string, adminPort: number | null): LegacySource {
  let u: URL;
  let password: string;
  try {
    u = new URL(url);
    password = decodePart(u.password, '비밀번호');
  } catch (e) {
    throw new ImportError(
      e instanceof TypeError ? 'DB 주소를 읽지 못했습니다(형식: postgres://사용자@호스트:포트/DB).' : (e as Error).message,
    );
  }
  const shown = new URL(url);
  if (shown.password !== '') {
    shown.password = '***';
  }
  return { kind: 'url', url, label: `PostgreSQL ${shown.toString()}`, secrets: password === '' ? [] : [password, u.password], adminPort };
}

/** jdbc 주소의 질의 중 옮기는 것(그 밖의 것 — Java 드라이버 전용 — 은 PostgreSQL 이 모르는 설정이라 버린다). */
const KEPT_PARAMS = new Set(['sslmode']);

/**
 * Java 의 `jdbc:postgresql://호스트:포트/DB?…` 를 `postgres://` 주소로. 사용자·비밀번호는 따로 받은 값(`DB_USERNAME`·`DB_PASSWORD`)을
 * 앞세우고, 없으면 jdbc 질의의 `user`·`password`. `currentSchema` 는 `search_path` 로 옮긴다. 여러 호스트는 받지 않는다.
 * DB 이름이 없으면 비워 둔다 — 붙을 때 사용자 이름을 쓴다(pgjdbc 와 같다, `explicitOptions`).
 */
export function jdbcToUrl(jdbc: string, user?: string, password?: string): string {
  const m = /^jdbc:postgresql:(?:\/\/([^/?]*))?\/?([^?]*)(?:\?(.*))?$/i.exec(jdbc.trim());
  if (m === null) {
    throw new ImportError('DB_URL 을 읽지 못했습니다(jdbc:postgresql://호스트:포트/DB 형식이 아닙니다).');
  }
  const host = m[1] === undefined || m[1] === '' ? '127.0.0.1:5432' : m[1];
  if (host.includes(',')) {
    throw new ImportError('DB_URL 에 호스트가 여럿입니다. 하나를 골라 postgres://사용자@호스트:포트/DB 로 주세요.');
  }
  const database = m[2] ?? '';
  const query = new URLSearchParams(m[3] ?? '');
  const name = blankToUndefined(user) ?? blankToUndefined(query.get('user'));
  const secret = blankToUndefined(password) ?? blankToUndefined(query.get('password'));
  const kept = new URLSearchParams();
  for (const [k, v] of query) {
    if (KEPT_PARAMS.has(k)) {
      kept.set(k, v);
    } else if (k === 'currentSchema') {
      kept.set('search_path', v);
    }
  }
  const auth = name === undefined ? '' : `${encodeURIComponent(name)}${secret === undefined ? '' : `:${encodeURIComponent(secret)}`}@`;
  const q = kept.toString();
  return `postgres://${auth}${host}/${database}${q === '' ? '' : `?${q}`}`;
}

/**
 * 옛 내장 DB 에 붙어 `work` 를 돌린다.
 * - 그 포트에 서버가 떠 있으면(Java 앱이 강제 종료돼 서버만 남은 경우 — Java 도 그대로 붙었다) 거기에 붙는다.
 *   `work` 가 받는 `dataDir` 로 그 데이터 폴더의 서버인지 확인한다.
 * - 아니면 옛 홈의 바이너리(`pg-bin/PG-…/bin/pg_ctl`)로 빈 포트에 잠깐 띄우고, 끝나면 내린다. 127.0.0.1 에서만 듣는다.
 */
export async function withEmbeddedServer<T>(
  source: Extract<LegacySource, { kind: 'embedded' }>,
  work: (url: string, started: boolean) => Promise<T>,
  say: (line: string) => void = () => {},
): Promise<T> {
  if (await portOpen(source.port)) {
    say(`내장 DB 가 이미 떠 있어 그대로 붙습니다(포트 ${source.port}).`);
    return await work(embeddedUrl(source.port), false);
  }
  const pgCtl = await findPgCtl(source.binDir, source.dataDir);
  const scratch = mkdtempSync(join(tmpdir(), 'dev-agent-import-pg-'));
  const logFile = join(scratch, 'postgres.log');
  const port = freePort();
  const options = [`-p ${port}`, '-c listen_addresses=127.0.0.1', ...(isWindows() ? [] : [`-k "${scratch}"`])].join(' ');
  const stop = async (): Promise<boolean> =>
    (await runQuiet([pgCtl, '-D', source.dataDir, '-m', 'fast', '-w', '-t', '60', 'stop'], 90_000)) === 0;
  const cleanup = () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Windows 에서 서버가 아직 로그를 잡고 있으면 못 지운다 — 임시 폴더라 그대로 두고, 진짜 결과를 가리지 않는다
    }
  };
  // 띄운 서버는 pg_ctl 이 터미널에서 떼어 내(setsid) Ctrl+C 가 닿지 않는다 → 중단 신호를 받으면 내리고 끝낸다.
  // 띄우는 중이면 그것이 끝나기를 기다린 뒤 내린다(먼저 내리면 아직 뜨지 않은 서버를 놓치고, 그 서버는 곧 뜬 채로 남는다).
  let interrupted = false;
  let starting: Promise<number | string> | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) {
      return;
    }
    interrupted = true;
    say('중단합니다 — 옛 내장 DB 를 내립니다…');
    void (async () => {
      await starting;
      await stop();
      cleanup();
      process.exit(signal === 'SIGINT' ? 130 : 143);
    })();
  };
  // 중단된 뒤에는 이 흐름이 끝내지 않는다 — 신호 처리가 서버를 내리고 프로세스를 끝낸다(먼저 끝내면 서버가 남는다)
  const parked = () => new Promise<never>(() => {});
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    say(`옛 내장 DB 를 잠깐 띄웁니다(포트 ${port})…`);
    starting = runQuiet([pgCtl, '-D', source.dataDir, '-l', logFile, '-w', '-t', '90', '-o', options, 'start'], 120_000);
    const started = await starting;
    if (interrupted) {
      return await parked();
    }
    if (started !== 0) {
      const reason = lastLines(logFile) || (typeof started === 'number' ? `pg_ctl 종료 코드 ${started}` : started);
      // pg_ctl 이 기다리다 포기해도 서버는 계속 뜨는 중일 수 있다(강제 종료 뒤의 긴 복구) → 내려 둔다. 남으면 다음 기동이 잠금 파일로 실패한다
      await stop();
      throw new ImportError(`옛 내장 DB 를 띄우지 못했습니다: ${reason}`);
    }
    try {
      return await work(embeddedUrl(port), true);
    } catch (e) {
      if (interrupted) {
        return await parked();
      }
      throw e;
    } finally {
      if (!interrupted && !(await stop())) {
        say(`옛 내장 DB 를 내리지 못했습니다 — 직접 내려 주세요: "${pgCtl}" -D "${source.dataDir}" stop`);
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}

/**
 * `pg_ctl start|stop` 을 출력 없이 돌려 종료 코드를(못 띄우거나 상한을 넘기면 그 이유를) 돌려준다. 출력을 파이프로 받지 않는 이유:
 * `pg_ctl start` 가 띄운 서버가 파이프를 물려받으면(Windows) 파이프가 닫히기를 기다리는 동안 끝나지 않는다. 이유는 서버 로그(`-l`)로 본다.
 * 상한을 넘기면 pg_ctl 만 죽인다(자손인 서버까지 죽이면 데이터 폴더가 비정상 종료 상태가 된다 — 다음 기동이 복구한다).
 */
async function runQuiet(cmd: readonly string[], timeoutMs: number): Promise<number | string> {
  let child: Bun.Subprocess<'ignore', 'ignore', 'ignore'>;
  try {
    child = Bun.spawn([...cmd], { env: cleanEnv(), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<string>((done) => {
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      done('시간 초과');
    }, timeoutMs);
  });
  try {
    return await Promise.race([child.exited, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** 내장 DB 는 사용자 postgres·trust 인증이다(zonky 의 initdb `-A trust -U postgres`). */
function embeddedUrl(port: number): string {
  return `postgres://postgres@127.0.0.1:${port}/postgres`;
}

/**
 * 옛 홈의 `pg_ctl`. zonky 가 `pg-bin/PG-<해시>/` 에 풀어 두었다. 여럿이면 데이터 폴더의 `PG_VERSION` 과 주 버전이 같은 것.
 */
export async function findPgCtl(binDir: string, dataDir: string): Promise<string> {
  const exe = isWindows() ? 'pg_ctl.exe' : 'pg_ctl';
  const candidates = (isDirectory(binDir) ? readdirSync(binDir) : [])
    .map((name) => join(binDir, name, 'bin', exe))
    .filter((p) => existsSync(p))
    .sort();
  if (candidates.length === 0) {
    throw new ImportError(
      `옛 내장 DB 의 실행 파일을 찾지 못했습니다(${binDir}). Java 판을 한 번 실행해 DB 를 띄운 채로(포트 ${EMBEDDED_PORT}) 다시 하세요.`,
    );
  }
  if (candidates.length === 1) {
    return candidates[0]!;
  }
  const want = readFileSync(join(dataDir, 'PG_VERSION'), 'utf8').trim();
  for (const pgCtl of candidates) {
    const r = await capture([pgCtl, '--version'], 10_000);
    // "pg_ctl (PostgreSQL) 16.4"
    if (r.kind === 'done' && r.code === 0 && /\)\s+(\d+)/.exec(r.out)?.[1] === want) {
      return pgCtl;
    }
  }
  throw new ImportError(`옛 내장 DB(PostgreSQL ${want})에 맞는 실행 파일을 찾지 못했습니다(${binDir}).`);
}

/** 그 포트에 무언가 듣고 있는가(127.0.0.1). */
export function portOpen(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (open: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      done(open);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** 빈 포트 하나(잠깐 잡았다 놓는다). */
function freePort(): number {
  const l = listen(0);
  const port = l.port;
  void l.server.stop(true);
  return port;
}

function lastLines(file: string, n = 8): string {
  try {
    return readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-n).join('\n');
  } catch {
    return '';
  }
}

function portOr(value: string | undefined, fallback: number): number {
  const text = (value ?? '').trim();
  const n = /^\d{1,5}$/.test(text) ? Number(text) : Number.NaN;
  return n >= 1 && n <= 65535 ? n : fallback;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function blankToUndefined(v: string | null | undefined): string | undefined {
  return v === null || v === undefined || v.trim() === '' ? undefined : v;
}
