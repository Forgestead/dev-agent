import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { type EnvMap, readEnvFile } from '@forgestead/agent-core/config/env.ts';
import { log } from '@forgestead/agent-core/log.ts';
import { capture } from '@forgestead/agent-core/platform/capture.ts';
import { osName } from '@forgestead/agent-core/platform/os.ts';
import type { PortHealth } from '@forgestead/agent-core/platform/port-health.ts';
import { realPathOr } from '@forgestead/agent-core/platform/real-path.ts';
import { sql } from 'drizzle-orm';

import type { CodingAgent } from '../agent/coding-agent.ts';
import type { DoctorReport, DoctorSummary } from '../api/settings.ts';
import { ENV_FILE } from '../boot/env-template.ts';
import { findLegacyKeys, legacyHints, type LegacyKeys } from '../boot/legacy-env.ts';
import type { GitHubConfig } from '../config/github.ts';
import type { IssueConfig } from '../config/issue.ts';
import type { AppDatabase } from '../db/open.ts';
import { IMPORTED_KEY } from '../importer/importer.ts';
import { EMBEDDED_DATA_DIR } from '../importer/legacy-home.ts';
import { type Check, check, type CheckStatus } from './check.ts';
import { githubCheck, type GitHubProbe } from './github-check.ts';

/**
 * 설치 점검: 이 PC 에서 플랫폼이 제대로 돌 준비가 됐는지 항목별로 확인한다(설정 탭 「시스템」 구획의 「설치 점검」, 새 PC 에 설치했을 때의 길잡이).
 * 각 항목은 ok / warn(동작하지만 일부 기능 제한) / fail(핵심 기능 불가) / off(끔) 와 고치는 방법 한 줄을 낸다.
 * 외부 프로세스·네트워크를 부르므로 결과를 60초 기억한다. LLM 토큰은 쓰지 않는다. 비밀값은 싣지 않는다.
 *
 * 항목과 순서는 Java `Doctor` 와 같다. 다른 점:
 * - 실행 환경: Java 버전 대신 Bun 버전. 데이터베이스: 외부·내장 PostgreSQL 대신 홈 폴더의 내장 DB(SQLite) 파일을 읽어 본다.
 * - 항목을 차례로가 아니라 함께 잰다(프로세스·GitHub 호출을 기다리는 시간이 겹친다). 응답의 항목 순서는 그대로다.
 * - 재는 중에 들어온 요청은 같은 결과를 기다린다(Java 는 동시에 「다시 점검」하면 두 번 쟀다).
 * - 작업 디렉터리: 홈 기준으로 풀고, 그 폴더 자신의 CLAUDE.md 도 본다(세션은 그 아래 폴더에서 돈다 — Java 는 상위만 봤다).
 * - 메신저: 어댑터가 요약 끝에 고치는 방법을 붙여 주면(Telegram 페어링 안내) 설명에서는 떼어 고치는 방법에만 싣는다.
 * - Git 설치 안내를 OS 마다(macOS 에 apt 를 안내하지 않는다). Git Bash 는 Claude Code 가 보는 `CLAUDE_CODE_GIT_BASH_PATH` 도 본다.
 * - PR 리뷰(3.6.0): 리뷰가 켜져 있을 때만 `/code-review` 를 쓸 수 있는지 묻는다(GitHub 항목 다음).
 */

/** 결과를 기억하는 시간. */
export const DOCTOR_TTL_MS = 60_000;
/** 도구 버전 확인(`git --version` 등) 하나의 상한. */
export const TOOL_TIMEOUT_MS = 10_000;
const DETAIL_MAX = 160;

export type { DoctorReport, DoctorSummary } from '../api/settings.ts';

/** 명령을 돌려 출력 첫 줄을 돌려준다. 실행 실패·시간 초과·오류 종료·빈 출력이면 null. */
export type ToolRunner = (cmd: readonly string[]) => Promise<string | null>;

export interface DoctorDeps {
  /** 홈(실행 폴더) — `.env`·DB·작업 디렉터리의 기준. */
  readonly home: string;
  readonly issue: Pick<IssueConfig, 'enabled' | 'label' | 'workDir'>;
  readonly github: GitHubConfig;
  readonly githubClient: GitHubProbe;
  /** 대상 저장소(화면에서 고른 값이 먼저 — `IssueProjects.projects()`). */
  readonly projects: () => readonly string[];
  /** PR 뒤 자동화가 켜져 있는가(PR 만들기 + 설정) — 켜져 있으면 GitHub 항목이 CI 읽기 권한도 본다. */
  readonly prAutomation: () => boolean;
  /**
   * 코딩 에이전트 포트. 토큰 없는 것만 부른다: `selfTest()`(Claude Code `--version`), PR 리뷰가 켜져 있으면 `reviewSupport()`,
   * 버전 안내에 쓸 `health()`(즉시 응답).
   */
  readonly agent: Pick<CodingAgent, 'provider' | 'selfTest'> & Partial<Pick<CodingAgent, 'reviewSupport' | 'health'>>;
  /**
   * PR 리뷰가 도는 설정인가(PR 뒤 자동화가 켜져 있고 리뷰 수준이 꺼짐이 아니다). 없으면 꺼진 것으로 본다 —
   * 그때는 `reviewSupport()` 를 부르지 않는다(Claude Code 를 한 번 띄운다).
   */
  readonly reviewWanted?: () => boolean;
  /** 메신저 상태(`MessengerService`). 즉시 답하는 `health()` 만 부른다. */
  readonly messenger: { health(): PortHealth };
  readonly database: Pick<AppDatabase, 'db' | 'file'>;
  /** Claude Code 로그인 파일(`USAGE_CREDENTIALS_FILE` — 사용량 화면과 같은 파일). 없으면 `~/.claude/.credentials.json`. */
  readonly credentialsFile?: string | null;
  /** OS 환경변수(옛 키 찾기·Git Bash 위치). 기본 `process.env`. */
  readonly osEnv?: EnvMap;
  /** 세션의 작업 자리(홈·작업 디렉터리·플랫폼 관리 저장소·작업 공간 폴더). 없으면 「세션 읽기 범위」 항목을 내지 않는다. */
  readonly workPlaces?: () => readonly WorkPlace[];
  /** 플랫폼 알림 폴더(`FORGESTEAD_RUN_DIR`). */
  readonly runDir?: string | null;
  // ── 시험용
  readonly run?: ToolRunner;
  readonly isFile?: (path: string) => boolean;
  /** 표시용 OS 이름(`osName()` 과 같은 값: Windows·macOS·Linux). */
  readonly os?: string;
  readonly userHome?: string;
  readonly now?: () => number;
}

export class Doctor {
  readonly #deps: DoctorDeps;
  readonly #run: ToolRunner;
  readonly #isFile: (path: string) => boolean;
  readonly #os: string;
  readonly #userHome: string;
  readonly #now: () => number;
  #cache: { readonly at: number; readonly checks: readonly Check[] } | null = null;
  #inflight: Promise<readonly Check[]> | null = null;

  constructor(deps: DoctorDeps) {
    this.#deps = deps;
    this.#run = deps.run ?? ((cmd) => firstLine(cmd));
    this.#isFile = deps.isFile ?? isRegularFile;
    this.#os = deps.os ?? osName();
    this.#userHome = deps.userHome ?? homedir();
    this.#now = deps.now ?? Date.now;
  }

  /** 화면 응답: 요약 + 항목 + 설정 파일 경로. `refresh` 면 기억한 결과를 버리고 다시 잰다. */
  async report(refresh = false): Promise<DoctorReport> {
    const checks = await this.checks(refresh);
    return { ...summarize(checks), checks, envFile: join(this.#deps.home, ENV_FILE) };
  }

  /** 항목들. 60초 안이면 기억한 결과, 재는 중이면 그 결과를 함께 기다린다. 예외를 던지지 않는다. */
  checks(refresh = false): Promise<readonly Check[]> {
    const cached = this.#cache;
    if (!refresh && cached !== null && this.#now() - cached.at < DOCTOR_TTL_MS) {
      return Promise.resolve(cached.checks);
    }
    if (this.#inflight === null) {
      this.#inflight = this.#measure().finally(() => {
        this.#inflight = null;
      });
    }
    return this.#inflight;
  }

  async #measure(): Promise<readonly Check[]> {
    const d = this.#deps;
    const env = d.osEnv ?? process.env;
    const windows = this.#os === 'Windows';
    // `--version` 은 한 번만 돌린다(코딩 에이전트 항목과 PR 리뷰 항목이 함께 기다린다)
    let probing: ReturnType<CodingAgent['selfTest']> | null = null;
    const agent = { provider: d.agent.provider, selfTest: () => (probing ??= d.agent.selfTest()) };
    const items: Promise<Check>[] = [
      this.#safe('runtime', '실행 환경', () => runtimeCheck(this.#os, d.home)),
      this.#safe('db', '데이터베이스', () => databaseCheck(d.database, d.home)),
      this.#safe('agent', '코딩 에이전트', () => agentCheck(agent)),
      this.#safe('login', 'Claude 로그인', () => this.#login()),
      this.#safe('git', 'Git', () => toolCheck(this.#run, 'git', 'Git', ['git', '--version'], 'fail', gitHint(this.#os))),
      this.#safe('messenger', '메신저', () => messengerCheck(d.messenger.health())),
      this.#safe('github', 'GitHub', () =>
        githubCheck(d.issue, d.github, d.githubClient, d.projects(), new Date(this.#now()), { prAutomation: d.prAutomation() }),
      ),
      this.#safe('review', 'PR 리뷰', () => reviewCheck(d.agent, d.reviewWanted?.() ?? false, () => agent.selfTest())),
      this.#safe('legacyEnv', '옛 설정 키', () =>
        legacyEnvCheck(findLegacyKeys(readEnvFile(join(d.home, ENV_FILE)).keys(), Object.keys(env))),
      ),
      this.#safe('workdir', '작업 디렉터리', () => workDirCheck(resolve(d.home, d.issue.workDir || 'work'), this.#isFile)),
      ...(d.workPlaces === undefined
        ? []
        : [
            this.#safe('readScope', '세션 읽기 범위', () =>
              readScopeCheck(d.workPlaces!(), blockedReadRoots(d.runDir, this.#userHome), this.#userHome),
            ),
          ]),
      this.#safe('node', 'Node.js', () =>
        toolCheck(
          this.#run,
          'node',
          'Node.js',
          ['node', '--version'],
          'warn',
          'JS 문법 검사(node --check)와 npx 기반 MCP 서버에 필요합니다. 없으면 그 검사만 생략됩니다.',
        ),
      ),
    ];
    if (windows) {
      items.push(this.#safe('bash', 'Git Bash', () => gitBashCheck(env, this.#userHome, this.#isFile)));
    }
    const checks = await Promise.all(items);
    this.#cache = { at: this.#now(), checks };
    return checks;
  }

  #login(): Check {
    const custom = this.#deps.credentialsFile ?? null;
    const file = custom ?? join(this.#userHome, '.claude', '.credentials.json');
    return loginCheck(this.#isFile(file), this.#os, file, custom !== null);
  }

  /** 항목 하나가 예외를 던져도 나머지는 낸다(그 항목은 실패로, 오류 글은 이름만 — 자격 증명이 섞인 글이 나가지 않게). */
  async #safe(key: string, name: string, work: () => Check | Promise<Check>): Promise<Check> {
    try {
      return await work();
    } catch (e) {
      log.warn(`설치 점검 항목 오류(${key}): ${e instanceof Error ? e.name : typeof e}`);
      return check(
        key,
        name,
        'fail',
        `점검 중 오류(${e instanceof Error ? e.name : typeof e})`,
        '다시 점검해 보고, 계속되면 기동 로그를 확인하세요.',
      );
    }
  }
}

/** 요약: 가장 나쁜 상태(fail > warn > ok)와 개수. */
export function summarize(checks: readonly Check[]): DoctorSummary {
  const fail = checks.filter((c) => c.status === 'fail').length;
  const warn = checks.filter((c) => c.status === 'warn').length;
  return { status: fail > 0 ? 'fail' : warn > 0 ? 'warn' : 'ok', fail, warn, total: checks.length };
}

// ---------------------------------------------------------------- 항목

export function runtimeCheck(os: string, home: string): Check {
  return check('runtime', '실행 환경', 'ok', `${os} · Bun ${Bun.version} · 홈 ${home}`);
}

/**
 * 홈 폴더의 DB 파일을 실제로 읽어 본다(스키마 목록 — 연결만 있고 파일을 못 읽는 경우도 잡는다).
 * 홈에 옛 판(Java)의 내장 DB 폴더가 있는데 옮긴 표시(`imported_from`)가 없으면 warn — 같은 폴더에서 새 판으로 바꾼 사용자가
 * 옛 데이터가 사라졌다고 오해하지 않게 옮기는 명령을 알려 준다(내장 DB 를 쓰던 설치는 `.env` 에 옛 DB 키가 없어 옛 설정 키 항목이 잡지 못한다).
 */
export function databaseCheck(database: Pick<AppDatabase, 'db' | 'file'>, home?: string): Check {
  try {
    // 날 SQL 의 `get` 은 열 이름 없이 값 배열을 주므로 `all` 로 읽는다
    const [row] = database.db.all<{ v: string; n: number }>(sql`select sqlite_version() as v, (select count(*) from sqlite_master) as n`);
    if (row === undefined) {
      throw new Error('응답 없음');
    }
    const detail = `내장 DB(SQLite ${row.v}) · ${database.file}`;
    if (home !== undefined && existsSync(join(home, EMBEDDED_DATA_DIR, 'PG_VERSION'))) {
      const [imported] = database.db.all<{ value: string | null }>(sql`select value from bot_setting where key = ${IMPORTED_KEY}`);
      if (imported === undefined) {
        return check(
          'db',
          '데이터베이스',
          'warn',
          `${detail} — 이 홈에 옛 판(Java)의 데이터(${EMBEDDED_DATA_DIR})가 있지만 옮기지 않았습니다`,
          '앱을 끄고 이 홈 폴더에서 dev-agent --import . --replace 를 실행하면 옛 데이터를 옮깁니다. 새 판이 한 번 뜨며 만든 데이터(기본 스킬·알림)는 사본(dev-agent.db.before-import-<시각>)을 떠 둔 뒤 바꿉니다.',
        );
      }
      return check('db', '데이터베이스', 'ok', `${detail} · 옛 판에서 옮김(${imported.value ?? '?'})`);
    }
    return check('db', '데이터베이스', 'ok', detail);
  } catch (e) {
    return check(
      'db',
      '데이터베이스',
      'fail',
      `내장 DB 를 읽지 못했습니다: ${short(e)}`,
      '홈 폴더의 dev-agent.db 파일과 그 폴더의 권한, 남은 디스크 공간을 확인한 뒤 재시작하세요.',
    );
  }
}

export async function agentCheck(agent: Pick<CodingAgent, 'provider' | 'selfTest'>): Promise<Check> {
  const r = await agent.selfTest();
  return check(
    'agent',
    `코딩 에이전트(${agent.provider})`,
    r.ok ? 'ok' : 'fail',
    r.message,
    r.ok
      ? null
      : 'Claude Code 를 설치하세요(npm i -g @anthropic-ai/claude-code 또는 공식 설치 프로그램). 위치가 특이하면 .env 의 CLAUDE_EXE_COMMAND 에 실행 파일 경로를 적습니다.',
  );
}

/**
 * PR 리뷰(3.6.0): 구현체의 전용 리뷰 명령(Claude Code 의 `/code-review`)을 쓸 수 있는가. 리뷰가 꺼져 있으면 묻지 않는다.
 * 없어도 리뷰는 돈다(내장 리뷰어) — 그래서 fail 이 아니라 warn 이다. 포트만 본다(구현체를 가져오지 않는다):
 * 버전 안내는 포트 상태의 `details.cliVersion`·`details.expectedCliVersion` 이 둘 다 있고 **major·minor 가 다를 때만** 붙인다 —
 * Claude Code 는 스스로 자주 올라가 patch 는 거의 늘 다르다(같은 `2.1.x` 안의 차이까지 알리면 모든 설치에 늘 붙는 안내가 된다).
 *
 * @param probed 코딩 에이전트의 `selfTest()` 가 끝나기를 기다린다(구현체가 그때 실행 파일의 버전을 알게 된다). 결과는 쓰지 않는다.
 */
export async function reviewCheck(
  agent: Partial<Pick<CodingAgent, 'reviewSupport' | 'health'>>,
  wanted: boolean,
  probed: () => Promise<unknown> = () => Promise.resolve(),
): Promise<Check> {
  if (!wanted) {
    return check('review', 'PR 리뷰', 'off', 'PR 뒤 자동화의 리뷰가 꺼져 있음');
  }
  const [support] = await Promise.all([agent.reviewSupport?.() ?? null, probed().catch(() => null)]);
  if (support === false) {
    return check(
      'review',
      'PR 리뷰',
      'warn',
      '/code-review 없음 — 내장 리뷰어로 대신합니다',
      'Claude Code 를 올리세요(claude update 또는 설치 프로그램). 올리면 PR 리뷰가 /code-review 로 돕니다.',
    );
  }
  const details = agent.health?.().details ?? {};
  const actual = typeof details.cliVersion === 'string' ? details.cliVersion : null;
  const expected = typeof details.expectedCliVersion === 'string' ? details.expectedCliVersion : null;
  const version =
    actual !== null && expected !== null && !sameMinor(actual, expected)
      ? ` · Claude Code ${actual} — 감지기는 ${expected} 기준입니다. 리뷰가 「온전하지 않음」으로 끝나면 버전을 맞추세요`
      : '';
  if (support === true) {
    return check('review', 'PR 리뷰', 'ok', `/code-review 사용 가능${version}`);
  }
  return check(
    'review',
    'PR 리뷰',
    'warn',
    `/code-review 를 쓸 수 있는지 확인하지 못함${version}`,
    'Claude Code 가 실행되는지(코딩 에이전트 항목) 확인한 뒤 다시 점검하세요. 확인하지 못해도 리뷰는 돌려 보고, 명령이 없으면 내장 리뷰어로 대신합니다.',
  );
}

/** 두 버전의 major·minor 가 같은가(`2.1.337` 과 `2.1.336`). 어느 쪽이든 그 꼴로 읽히지 않으면 글자가 같을 때만 같다. */
function sameMinor(a: string, b: string): boolean {
  const head = (v: string): string | null => /^\s*v?(\d+\.\d+)(?:\.|$)/.exec(v)?.[1] ?? null;
  const [x, y] = [head(a), head(b)];
  return x !== null && y !== null ? x === y : a === b;
}

/**
 * Claude 로그인. 로그인 파일이 없을 때: macOS 는 키체인에 저장하므로 정상일 수 있다(warn), Linux 는 서비스 계정의 홈을 보는지 안내(warn),
 * Windows 는 파일이 유일한 저장소라 fail. `custom` 은 `USAGE_CREDENTIALS_FILE` 로 위치를 바꿨는지 — 바꾼 위치에 파일이 없으면 OS 와 무관하게
 * 그 경로를 보여 준다(잘못 적은 경로를 키체인 안내로 덮지 않게).
 */
export function loginCheck(exists: boolean, os: string, file: string, custom = false): Check {
  if (exists) {
    return check('login', 'Claude 로그인', 'ok', custom ? '로그인 정보 있음(USAGE_CREDENTIALS_FILE)' : '로그인 정보 있음(~/.claude)');
  }
  if (custom) {
    return check(
      'login',
      'Claude 로그인',
      'warn',
      `USAGE_CREDENTIALS_FILE 로 지정한 파일이 없습니다(${file})`,
      '.env 의 경로를 확인하거나, 그 줄을 지워 기본 위치(~/.claude/.credentials.json)를 쓰세요. 그 파일을 읽지 못하는 동안 구독 사용률 게이지는 추정치로 표시됩니다.',
    );
  }
  if (os === 'macOS') {
    return check(
      'login',
      'Claude 로그인',
      'warn',
      '로그인 파일이 없습니다(macOS 는 키체인에 저장되므로 정상일 수 있음)',
      '터미널에서 claude 를 한 번 실행해 로그인돼 있는지 확인하세요. 구독 사용률 게이지는 실행이 한 번 돌기 전까지 추정치로 표시됩니다(그 뒤로는 실행이 받은 사용률).',
    );
  }
  if (os !== 'Windows') {
    return check(
      'login',
      'Claude 로그인',
      'warn',
      `로그인 파일이 없습니다(${file})`,
      '이 앱을 실행하는 계정으로 터미널에서 claude 를 실행해 로그인하세요(서비스로 띄우면 그 계정의 홈을 봅니다). 구독 사용률 게이지는 실행이 한 번 돌기 전까지 추정치로 표시됩니다(그 뒤로는 실행이 받은 사용률).',
    );
  }
  return check('login', 'Claude 로그인', 'fail', '로그인 정보가 없습니다', '터미널에서 claude 를 실행해 로그인하세요(구독 계정).');
}

/**
 * 메신저. 어댑터가 details 에 `fix` 를 주면 그 글이 고치는 방법이다(어댑터 클래스를 참조하지 않고 포트 상태만 본다).
 * 요약 끝에 같은 글이 붙어 있으면(연동 카드용 — Telegram 페어링 안내) 설명에서는 뗀다(한 화면에 두 번 나오지 않게).
 */
export function messengerCheck(h: PortHealth): Check {
  if (h.provider === 'none') {
    return check(
      'messenger',
      '메신저',
      'warn',
      '연결 안 함 — 화면에서만 확인·알림',
      '.env 의 PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 넣고 재시작하면 이슈·질문 명령과 자기방 알림을 쓸 수 있습니다.',
    );
  }
  const status: CheckStatus = h.status === 'ok' ? 'ok' : h.status === 'down' ? 'fail' : 'warn';
  const fix = typeof h.details.fix === 'string' && h.details.fix.trim() !== '' ? h.details.fix : null;
  let detail = h.summary;
  if (fix !== null && detail.endsWith(fix) && detail.length > fix.length) {
    detail = detail.slice(0, -fix.length).replace(/[\s—\-:·]+$/u, '');
  }
  const hint = status === 'ok' ? null : (fix ?? '메신저 계정·주소 설정과 네트워크를 확인하세요.');
  return check('messenger', `메신저(${h.provider})`, status, detail, hint);
}

export function legacyEnvCheck(keys: LegacyKeys): Check {
  const all = [...keys.gitlab, ...keys.db];
  if (all.length === 0) {
    return check('legacyEnv', '옛 설정 키', 'ok', '옛 GITLAB_*·DB_* 키 없음');
  }
  return check('legacyEnv', '옛 설정 키', 'warn', `읽히지 않는 옛 키: ${all.join(', ')}`, legacyHints(keys).join(' '));
}

/**
 * 작업 디렉터리가 CLAUDE.md 를 가진 폴더 안이면 에이전트 세션(그 아래 worktree 에서 돈다)이 그 지침을 읽어 들인다
 * (토큰 낭비·무관한 규칙 혼입 — 이 저장소 안에 두었을 때 실측). 폴더 자신부터 루트까지 본다.
 */
export function workDirCheck(dir: string, isFile: (path: string) => boolean = isRegularFile): Check {
  for (let p = dir; ; p = dirname(p)) {
    if (isFile(join(p, 'CLAUDE.md'))) {
      const where = p === dir ? '폴더 안' : `상위(${p})`;
      return check(
        'workdir',
        '작업 디렉터리',
        'warn',
        `${dir} — ${where}에 CLAUDE.md 가 있습니다`,
        'ISSUE_WORK_DIR 을 다른 프로젝트 밖의 경로로 옮기세요(에이전트 세션이 상위 CLAUDE.md 를 읽습니다).',
      );
    }
    if (dirname(p) === p) {
      return check('workdir', '작업 디렉터리', 'ok', dir);
    }
  }
}

/** 세션의 작업 자리 하나(이름은 화면 글). */
export interface WorkPlace {
  readonly name: string;
  readonly path: string;
}

/**
 * Claude 세션이 읽지 못하게 막는 폴더(3.8.2): `~/.forgestead`(세 제품의 홈)와 설정한 알림 폴더(`FORGESTEAD_RUN_DIR`).
 * 엔진의 금지(`agent/claude/tools.ts` 의 `forgesteadReads`)와 같은 자리다.
 */
export function blockedReadRoots(runDir: string | null | undefined, userHome: string = homedir()): string[] {
  const roots = [resolve(userHome, '.forgestead')];
  if (runDir != null && runDir.trim() !== '' && !roots.includes(resolve(runDir))) {
    roots.push(resolve(runDir));
  }
  return roots;
}

/**
 * 막는 폴더 안에 든 작업 자리(PR #46 검수). 금지가 허용보다 앞서므로 그런 자리에서 도는 세션은 자기 작업 폴더를 하나도 읽지 못한다 —
 * 오류 없이 모델만 거부를 받는다. 링크를 푼 실제 경로로 견준다.
 */
export function readScopeOverlaps(places: readonly WorkPlace[], blocked: readonly string[]): WorkPlace[] {
  return places.filter((p) => blocked.some((b) => within(p.path, b)));
}

/** 설치 점검 「세션 읽기 범위」: 작업 자리가 막는 폴더 안이면 알린다. 화면 글의 홈 경로는 `~` 로 줄인다(계정 이름을 싣지 않는다). */
export function readScopeCheck(places: readonly WorkPlace[], blocked: readonly string[], userHome: string = homedir()): Check {
  const hits = readScopeOverlaps(places, blocked);
  const show = (p: string) =>
    p === userHome || p.startsWith(`${userHome}/`) || p.startsWith(`${userHome}\\`) ? `~${p.slice(userHome.length)}` : p;
  if (hits.length === 0) {
    return check('readScope', '세션 읽기 범위', 'ok', `작업 자리가 막는 폴더(${blocked.map(show).join(', ')}) 밖입니다`);
  }
  return check(
    'readScope',
    '세션 읽기 범위',
    'warn',
    `${hits.map((h) => `${h.name}(${show(h.path)})`).join(', ')} 가 세션이 읽지 못하는 폴더 안입니다`,
    'Claude 세션은 ~/.forgestead 와 FORGESTEAD_RUN_DIR 안을 읽지 못합니다(알림 토큰). 설치·작업 디렉터리·작업 공간을 그 밖으로 옮기거나 FORGESTEAD_RUN_DIR 를 바꾸세요.',
  );
}

function within(path: string, root: string): boolean {
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const rel = relative(fold(realPathOr(resolve(root))), fold(realPathOr(resolve(path))));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Claude Code 의 Bash 도구가 쓰는 Git Bash(Windows 만). Claude Code 가 보는 `CLAUDE_CODE_GIT_BASH_PATH` 를 먼저 본다. */
export function gitBashCheck(env: EnvMap, userHome: string, isFile: (path: string) => boolean = isRegularFile): Check {
  const configured = env.CLAUDE_CODE_GIT_BASH_PATH?.trim();
  const candidates = [
    ...(configured ? [configured] : []),
    'C:/Program Files/Git/bin/bash.exe',
    'C:/Program Files/Git/usr/bin/bash.exe',
    `${userHome}/AppData/Local/Programs/Git/bin/bash.exe`,
  ];
  for (const c of candidates) {
    if (isFile(c)) {
      return check('bash', 'Git Bash', 'ok', c);
    }
  }
  return check(
    'bash',
    'Git Bash',
    'warn',
    configured ? `찾지 못했습니다(CLAUDE_CODE_GIT_BASH_PATH: ${configured})` : '찾지 못했습니다',
    'Claude Code 의 Bash 도구가 Git Bash 를 씁니다. Git for Windows 를 설치하세요(다른 곳에 두었으면 CLAUDE_CODE_GIT_BASH_PATH 에 bash.exe 경로).',
  );
}

/** 도구 하나: 버전이 나오면 ok, 아니면 `missing` 상태와 고치는 방법. */
export async function toolCheck(
  run: ToolRunner,
  key: string,
  name: string,
  cmd: readonly string[],
  missing: CheckStatus,
  hint: string,
): Promise<Check> {
  const out = await run(cmd);
  return out === null ? check(key, name, missing, '찾지 못했습니다', hint) : check(key, name, 'ok', out);
}

function gitHint(os: string): string {
  const head = '저장소 clone·worktree·푸시에 필요합니다. ';
  if (os === 'Windows') {
    return `${head}Git 을 설치하세요.`;
  }
  if (os === 'macOS') {
    return `${head}xcode-select --install 이나 Homebrew(brew install git)로 설치하세요.`;
  }
  return `${head}패키지 관리자로 git 을 설치하세요(예: apt install git).`;
}

// ---------------------------------------------------------------- 도우미

/**
 * 명령을 돌려 출력(표준 출력 다음 표준 오류) 첫 줄을 돌려준다. 실행 실패·시간 초과·오류 종료·빈 출력이면 null.
 * 상한이 지나면 출력을 기다리지 않고 null(자손이 파이프를 붙잡고 있어도 — `platform/capture.ts`).
 */
export async function firstLine(cmd: readonly string[], timeoutMs: number = TOOL_TIMEOUT_MS): Promise<string | null> {
  const r = await capture(cmd, timeoutMs);
  if (r.kind !== 'done' || r.code !== 0) {
    return null;
  }
  const text = `${r.out}\n${r.err}`.trim();
  return text === '' ? null : (text.split(/\r?\n/)[0] ?? '').trim();
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function short(e: unknown): string {
  const m = e instanceof Error ? e.message || e.name : String(e);
  return m.length > DETAIL_MAX ? `${m.slice(0, DETAIL_MAX)}…` : m;
}
