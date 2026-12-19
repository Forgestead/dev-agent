import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { PortHealth } from '@forgestead/agent-core/platform/port-health.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { githubConfig } from '../src/config/github.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { botSetting } from '../src/db/schema.ts';
import {
  blockedReadRoots,
  databaseCheck,
  Doctor,
  DOCTOR_TTL_MS,
  type DoctorDeps,
  firstLine,
  gitBashCheck,
  legacyEnvCheck,
  loginCheck,
  messengerCheck,
  readScopeCheck,
  readScopeOverlaps,
  reviewCheck,
  summarize,
  toolCheck,
  workDirCheck,
} from '../src/ops/doctor.ts';
import type { GitHubProbe } from '../src/ops/github-check.ts';

const health = (provider: string, status: PortHealth['status'], summary: string, details: Record<string, unknown> = {}): PortHealth => ({
  provider,
  status,
  summary,
  details,
});

let root: string;
let database: AppDatabase;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doctor-'));
  database = openMemoryDatabase();
});
afterEach(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

/** 가짜 GitHub: 불리면 시험이 실패한다(꺼진 이슈 에이전트는 GitHub 를 부르지 않는다). */
const NO_GITHUB: GitHubProbe = {
  probe: () => Promise.reject(new Error('GitHub 를 부르면 안 된다')),
  probeRepo: () => Promise.reject(new Error('GitHub 를 부르면 안 된다')),
};

/** 버전 확인 명령을 세고, 등록한 명령만 답하는 가짜 실행기. */
function runner(answers: Record<string, string | null>) {
  const calls: string[] = [];
  const run = async (cmd: readonly string[]) => {
    calls.push(cmd.join(' '));
    return answers[cmd[0]!] ?? null;
  };
  return { run, calls };
}

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    home: root,
    issue: { enabled: false, label: 'ai-fix', workDir: 'work' },
    github: githubConfig('secret-token-value', undefined),
    githubClient: NO_GITHUB,
    projects: () => [],
    prAutomation: () => false,
    agent: { provider: 'fake', selfTest: async () => ({ ok: true, message: 'Claude Code CLI 2.1.336 (Claude Code)', elapsedMs: 3 }) },
    messenger: { health: () => health('none', 'warn', '메신저 미연결') },
    database,
    credentialsFile: join(root, 'credentials.json'),
    osEnv: {},
    run: runner({ git: 'git version 2.50.1', node: 'v22.11.0' }).run,
    // 시험 폴더 밖(상위 폴더의 CLAUDE.md 등)은 보지 않는다
    isFile: (p) => p.startsWith(root) && existsSync(p),
    os: 'Linux',
    userHome: root,
    ...over,
  };
}

describe('설치 점검 — 항목', () => {
  test('옛 키가 있으면 warn + 키 이름만, 고치는 방법에 ISSUE_CREATE_PR (T-011)', () => {
    const c = legacyEnvCheck({ gitlab: ['GITLAB_ENABLED'], db: [] });
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('GITLAB_ENABLED');
    expect(c.hint).toContain('ISSUE_CREATE_PR');
  });

  test('옛 키가 없으면 ok 이고 hint 키가 없다 (T-011)', () => {
    const c = legacyEnvCheck({ gitlab: [], db: [] });
    expect(c.status).toBe('ok');
    expect('hint' in c).toBe(false);
  });

  test('옛 DB 키는 데이터가 dev-agent.db 에 있다고 알린다', () => {
    const c = legacyEnvCheck({ gitlab: ['GITLAB_TOKEN'], db: ['DB_URL'] });
    expect(c.detail).toBe('읽히지 않는 옛 키: GITLAB_TOKEN, DB_URL');
    expect(c.hint).toContain('ISSUE_*');
    expect(c.hint).toContain('dev-agent.db');
  });

  test('메신저: 어댑터가 준 fix 가 고치는 방법이 된다', () => {
    const c = messengerCheck(health('telegram', 'warn', '허용 대화 미설정', { fix: 'id 123 (Kim) — .env 에 넣으세요' }));
    expect(c.status).toBe('warn');
    expect(c.hint).toBe('id 123 (Kim) — .env 에 넣으세요');
  });

  test('메신저: 요약 끝에 붙은 고치는 방법은 설명에서 뗀다(한 화면에 두 번 나오지 않게)', () => {
    const fix = 'Telegram 에서 봇에게 1:1 로 코드 ABC123 를 보낸 뒤 이 카드를 새로 보세요';
    const c = messengerCheck(health('telegram', 'warn', `허용 대화 미설정 — ${fix}`, { fix }));
    expect(c.detail).toBe('허용 대화 미설정');
    expect(c.hint).toBe(fix);
  });

  test('메신저: down 이고 fix 가 없으면 일반 안내', () => {
    const c = messengerCheck(health('telegram', 'down', 'TELEGRAM_BOT_TOKEN 없음'));
    expect(c.status).toBe('fail');
    expect(c.detail).toBe('TELEGRAM_BOT_TOKEN 없음');
    expect(c.hint).toContain('네트워크');
  });

  test('메신저: ok 면 hint 가 없다', () => {
    const c = messengerCheck(health('telegram', 'ok', '정상', { fix: '쓰이지 않음' }));
    expect(c.status).toBe('ok');
    expect(c.name).toBe('메신저(telegram)');
    expect('hint' in c).toBe(false);
  });

  test('메신저: 없음(none)의 안내는 Telegram 설정 기준', () => {
    const c = messengerCheck(health('none', 'warn', 'x'));
    expect(c.status).toBe('warn');
    expect(c.hint).toContain('PLATFORM_MESSENGER=telegram');
    expect(c.hint).toContain('TELEGRAM_BOT_TOKEN');
    expect(c.hint).toContain('TELEGRAM_CHAT_ID');
  });

  test('작업 디렉터리: 상위에 CLAUDE.md 가 있으면 warn + ISSUE_WORK_DIR 안내', () => {
    writeFileSync(join(root, 'CLAUDE.md'), '# 다른 프로젝트');
    const dir = join(root, 'proj', 'work');
    const c = workDirCheck(dir);
    expect(c.status).toBe('warn');
    expect(c.detail).toContain(`상위(${root})`);
    expect(c.hint).toContain('ISSUE_WORK_DIR');
  });

  test('작업 디렉터리: 그 폴더 안의 CLAUDE.md 도 본다(세션은 그 아래에서 돈다)', () => {
    const dir = join(root, 'work');
    mkdirSync(dir);
    writeFileSync(join(dir, 'CLAUDE.md'), '#');
    const c = workDirCheck(dir, (p) => p.startsWith(root) && existsSync(p));
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('폴더 안');
  });

  test('작업 디렉터리: CLAUDE.md 가 없으면 ok 이고 경로를 보인다', () => {
    const dir = join(root, 'work');
    const c = workDirCheck(dir, (p) => p.startsWith(root) && existsSync(p));
    expect(c).toEqual({ key: 'workdir', name: '작업 디렉터리', status: 'ok', detail: dir });
  });

  test('Claude 로그인: 파일이 있으면 ok, 없으면 macOS·Linux 는 warn, Windows 는 fail', () => {
    expect(loginCheck(true, 'Windows', 'x').status).toBe('ok');
    expect(loginCheck(true, 'Linux', 'x', true).detail).toContain('USAGE_CREDENTIALS_FILE');
    const mac = loginCheck(false, 'macOS', '/u/.claude/.credentials.json');
    expect(mac.status).toBe('warn');
    expect(mac.detail).toContain('키체인');
    const linux = loginCheck(false, 'Linux', '/u/.claude/.credentials.json');
    expect(linux.status).toBe('warn');
    expect(linux.detail).toContain('/u/.claude/.credentials.json');
    expect(linux.hint).toContain('서비스');
    expect(loginCheck(false, 'Windows', 'x').status).toBe('fail');
  });

  test('Claude 로그인: USAGE_CREDENTIALS_FILE 로 지정한 파일이 없으면 OS 와 무관하게 그 경로를 보여 준다', () => {
    for (const os of ['macOS', 'Linux', 'Windows']) {
      const c = loginCheck(false, os, '/Users/me/.claude/.credential.json', true);
      expect(c.status, os).toBe('warn');
      expect(c.detail, os).toContain('USAGE_CREDENTIALS_FILE');
      expect(c.detail, os).toContain('/Users/me/.claude/.credential.json');
      expect(c.detail, os).not.toContain('키체인');
    }
  });

  test('Git Bash: CLAUDE_CODE_GIT_BASH_PATH 를 먼저, 없으면 기본 위치, 못 찾으면 warn', () => {
    const files = new Set(['D:/tools/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe']);
    const isFile = (p: string) => files.has(p);
    expect(gitBashCheck({ CLAUDE_CODE_GIT_BASH_PATH: 'D:/tools/bash.exe' }, 'C:/Users/me', isFile).detail).toBe('D:/tools/bash.exe');
    expect(gitBashCheck({}, 'C:/Users/me', isFile).detail).toBe('C:/Program Files/Git/usr/bin/bash.exe');
    expect(gitBashCheck({}, 'C:/Users/me', (p) => p === 'C:/Users/me/AppData/Local/Programs/Git/bin/bash.exe').status).toBe('ok');
    const missing = gitBashCheck({ CLAUDE_CODE_GIT_BASH_PATH: 'D:/none.exe' }, 'C:/Users/me', () => false);
    expect(missing.status).toBe('warn');
    expect(missing.detail).toContain('D:/none.exe');
    expect(missing.hint).toContain('Git for Windows');
  });

  test('도구: 버전이 나오면 ok, 아니면 정한 상태와 안내', async () => {
    const { run, calls } = runner({ git: 'git version 2.50.1' });
    expect(await toolCheck(run, 'git', 'Git', ['git', '--version'], 'fail', '설치')).toEqual({
      key: 'git',
      name: 'Git',
      status: 'ok',
      detail: 'git version 2.50.1',
    });
    expect(await toolCheck(run, 'node', 'Node.js', ['node', '--version'], 'warn', '설치하세요')).toEqual({
      key: 'node',
      name: 'Node.js',
      status: 'warn',
      detail: '찾지 못했습니다',
      hint: '설치하세요',
    });
    expect(calls).toEqual(['git --version', 'node --version']);
  });

  test('데이터베이스: 내장 DB 를 읽어 SQLite 버전과 파일을 보이고, 읽지 못하면 fail', () => {
    const ok = databaseCheck(database);
    expect(ok.status).toBe('ok');
    expect(ok.detail).toMatch(/^내장 DB\(SQLite \d+\.\d+\.\d+\) · :memory:$/);
    const closed = openMemoryDatabase();
    closed.close();
    const bad = databaseCheck(closed);
    expect(bad.status).toBe('fail');
    expect(bad.hint).toContain('dev-agent.db');
  });

  test('데이터베이스: 홈에 옛 판의 내장 DB 가 있는데 옮기지 않았으면 warn 과 옮기는 명령, 옮겼으면 ok', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-legacy-db-'));
    try {
      const d = openMemoryDatabase();
      expect(databaseCheck(d, home).status).toBe('ok'); // 옛 데이터가 없는 홈
      mkdirSync(join(home, 'pgdata-embedded'));
      writeFileSync(join(home, 'pgdata-embedded', 'PG_VERSION'), '16\n');
      const pending = databaseCheck(d, home);
      expect(pending.status).toBe('warn');
      expect(pending.detail).toContain('옮기지 않았습니다');
      // 설치 점검이 돈다 = 새 판이 이미 떠서 기본 데이터를 만들었다 → --replace 없이는 「이미 데이터가 있습니다」로 멈춘다
      expect(pending.hint).toContain('dev-agent --import . --replace');
      d.db.insert(botSetting).values({ key: 'imported_from', value: '옛 내장 PostgreSQL(/old) · 2026-12-05T00:00:00.000Z' }).run();
      const done = databaseCheck(d, home);
      expect(done.status).toBe('ok');
      expect(done.detail).toContain('옛 판에서 옮김(옛 내장 PostgreSQL(/old)');
      d.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('PR 리뷰: 꺼져 있으면 /code-review 유무를 묻지 않는다', async () => {
    let asked = 0;
    const agent = {
      reviewSupport: async () => {
        asked++;
        return true;
      },
    };
    expect(await reviewCheck(agent, false)).toEqual({
      key: 'review',
      name: 'PR 리뷰',
      status: 'off',
      detail: 'PR 뒤 자동화의 리뷰가 꺼져 있음',
    });
    expect(asked).toBe(0);
    expect(await reviewCheck(agent, true)).toEqual({ key: 'review', name: 'PR 리뷰', status: 'ok', detail: '/code-review 사용 가능' });
    expect(asked).toBe(1);
  });

  test('PR 리뷰: 명령이 없으면 warn(내장 리뷰어로 대신), 모르면 warn(확인하지 못함)', async () => {
    const none = await reviewCheck({ reviewSupport: async () => false }, true);
    expect(none.status).toBe('warn');
    expect(none.detail).toBe('/code-review 없음 — 내장 리뷰어로 대신합니다');
    expect(none.hint).toContain('Claude Code 를 올리세요');

    const unknown = await reviewCheck({ reviewSupport: async () => null }, true);
    expect(unknown.status).toBe('warn');
    expect(unknown.detail).toBe('/code-review 를 쓸 수 있는지 확인하지 못함');
    expect(unknown.hint).toContain('코딩 에이전트 항목');
    // 그 확인을 내놓지 않는 구현체도 모르는 것으로 본다
    expect((await reviewCheck({}, true)).detail).toBe('/code-review 를 쓸 수 있는지 확인하지 못함');
  });

  test('PR 리뷰: 설치된 Claude Code 의 major·minor 가 감지기의 기준 버전과 다르면 설명에 알린다(patch 차이는 조용히)', async () => {
    const agent = (cliVersion: string | undefined, expectedCliVersion: string | undefined) => ({
      reviewSupport: async () => true,
      health: () =>
        health('claude-agent-sdk', 'ok', '대기', {
          ...(cliVersion ? { cliVersion } : {}),
          ...(expectedCliVersion ? { expectedCliVersion } : {}),
        }),
    });
    const differs = await reviewCheck(agent('2.2.3', '2.1.336'), true);
    expect(differs.status).toBe('ok');
    expect(differs.detail).toBe(
      '/code-review 사용 가능 · Claude Code 2.2.3 — 감지기는 2.1.336 기준입니다. 리뷰가 「온전하지 않음」으로 끝나면 버전을 맞추세요',
    );
    expect('hint' in differs).toBe(false);
    expect((await reviewCheck(agent('3.0.0', '2.1.336'), true)).detail).toContain('Claude Code 3.0.0 — 감지기는 2.1.336 기준');
    expect((await reviewCheck(agent('2.0.99', '2.1.336'), true)).detail).toContain('Claude Code 2.0.99 — 감지기는 2.1.336 기준');
    // Claude Code 는 스스로 자주 올라간다 — 같은 2.1.x 안의 차이(앞서든 뒤지든)는 알리지 않는다
    expect((await reviewCheck(agent('2.1.337', '2.1.336'), true)).detail).toBe('/code-review 사용 가능');
    expect((await reviewCheck(agent('2.1.400', '2.1.336'), true)).detail).toBe('/code-review 사용 가능');
    expect((await reviewCheck(agent('2.1.12', '2.1.336'), true)).detail).toBe('/code-review 사용 가능');
    // `2.10` 은 `2.1` 이 아니다
    expect((await reviewCheck(agent('2.10.1', '2.1.336'), true)).detail).toContain('Claude Code 2.10.1');
    // 번호로 읽히지 않는 값은 글자가 다르면 알린다
    expect((await reviewCheck(agent('nightly', '2.1.336'), true)).detail).toContain('Claude Code nightly');
    // 같거나, 어느 쪽이든 모르면 붙이지 않는다
    expect((await reviewCheck(agent('2.1.336', '2.1.336'), true)).detail).toBe('/code-review 사용 가능');
    expect((await reviewCheck(agent(undefined, '2.1.336'), true)).detail).toBe('/code-review 사용 가능');
    expect((await reviewCheck(agent('2.2.3', undefined), true)).detail).toBe('/code-review 사용 가능');
    // 명령이 없으면 내장 리뷰어가 돈다 — 감지기 기준 버전은 상관없다
    const none = await reviewCheck({ ...agent('2.2.3', '2.1.336'), reviewSupport: async () => false }, true);
    expect(none.detail).toBe('/code-review 없음 — 내장 리뷰어로 대신합니다');
  });

  test('PR 리뷰: 버전은 코딩 에이전트의 확인(--version)이 끝난 뒤에 읽는다', async () => {
    let cliVersion: string | undefined;
    const agent = {
      reviewSupport: async () => true,
      health: () => health('claude-agent-sdk', 'ok', '대기', { expectedCliVersion: '2.1.336', ...(cliVersion ? { cliVersion } : {}) }),
    };
    const probed = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      cliVersion = '2.2.3';
    };
    expect((await reviewCheck(agent, true, probed)).detail).toContain('Claude Code 2.2.3 — 감지기는 2.1.336 기준');
  });

  test('요약: 가장 나쁜 상태와 개수', () => {
    const c = (status: 'ok' | 'warn' | 'fail' | 'off') => ({ key: 'k', name: 'n', status, detail: '' });
    expect(summarize([c('ok'), c('off')])).toEqual({ status: 'ok', fail: 0, warn: 0, total: 2 });
    expect(summarize([c('ok'), c('warn'), c('warn')])).toEqual({ status: 'warn', fail: 0, warn: 2, total: 3 });
    expect(summarize([c('warn'), c('fail')])).toEqual({ status: 'fail', fail: 1, warn: 1, total: 2 });
  });
});

describe('설치 점검 — 세션 읽기 범위(3.8.2, PR #46 검수)', () => {
  test('막는 폴더: ~/.forgestead 와 설정한 알림 폴더(같으면 하나)', () => {
    // 이 OS 의 절대 경로 꼴(Windows 는 드라이브가 붙는다)
    const home = resolve('/u');
    expect(blockedReadRoots(null, home)).toEqual([resolve(home, '.forgestead')]);
    expect(blockedReadRoots('/srv/fs-run', home)).toEqual([resolve(home, '.forgestead'), resolve('/srv/fs-run')]);
    expect(blockedReadRoots(join(home, '.forgestead'), home)).toEqual([resolve(home, '.forgestead')]);
  });

  test('작업 자리가 막는 폴더 안이면 알린다(이름이 비슷한 옆 폴더는 아니다)', () => {
    const home = join(root, 'u');
    const blocked = blockedReadRoots(join(root, 'run'), home);
    const places = [
      { name: '홈', path: join(home, '.forgestead', 'dev') },
      { name: '작업 디렉터리', path: join(home, 'dev-agent', 'work') },
      { name: '작업 공간 「x」', path: join(root, 'run', 'x') },
      { name: '작업 공간 「y」', path: join(home, '.forgestead-other') },
    ];
    expect(readScopeOverlaps(places, blocked).map((p) => p.name)).toEqual(['홈', '작업 공간 「x」']);
    const c = readScopeCheck(places, blocked, home);
    expect(c.status).toBe('warn');
    // 화면 글에는 홈을 ~ 로 줄인다(계정 이름을 싣지 않는다)
    expect(c.detail).toContain(`홈(~${join('/', '.forgestead', 'dev')})`);
    expect(c.detail).not.toContain(home);
    expect(c.hint).toContain('FORGESTEAD_RUN_DIR');
    const ok = readScopeCheck(places.slice(1, 2), blocked, home);
    expect(ok.status).toBe('ok');
    expect(ok.detail).not.toContain(home);
    expect('hint' in ok).toBe(false);
  });

  test('작업 자리를 주면 작업 디렉터리 다음에 항목이 붙는다', async () => {
    const r = await new Doctor(deps({ workPlaces: () => [{ name: '홈', path: root }], runDir: join(root, 'run') })).report();
    const keys = r.checks.map((c) => c.key);
    expect(keys.slice(keys.indexOf('workdir'), keys.indexOf('workdir') + 2)).toEqual(['workdir', 'readScope']);
  });
});

describe('설치 점검 — 전체', () => {
  test('항목 순서는 Java 와 같고(Windows 가 아니면 Git Bash 없음), 응답에 설정 파일 경로를 싣는다', async () => {
    writeFileSync(join(root, '.env'), 'GITLAB_ENABLED=true\nGITHUB_TOKEN=secret-token-value\n');
    const r = await new Doctor(deps()).report();
    expect(Object.keys(r)).toEqual(['status', 'fail', 'warn', 'total', 'checks', 'envFile']);
    expect(r.checks.map((c) => c.key)).toEqual([
      'runtime',
      'db',
      'agent',
      'login',
      'git',
      'messenger',
      'github',
      'review',
      'legacyEnv',
      'workdir',
      'node',
    ]);
    expect(r.envFile).toBe(join(root, '.env'));
    const by = Object.fromEntries(r.checks.map((c) => [c.key, c]));
    expect(by.runtime!.detail).toBe(`Linux · Bun ${Bun.version} · 홈 ${root}`);
    expect(by.agent).toEqual({ key: 'agent', name: '코딩 에이전트(fake)', status: 'ok', detail: 'Claude Code CLI 2.1.336 (Claude Code)' });
    expect(by.login!.status).toBe('warn'); // 로그인 파일 없음(Linux)
    expect(by.git!.detail).toBe('git version 2.50.1');
    expect(by.github!.status).toBe('warn'); // 꺼짐 — GitHub 를 부르지 않는다
    // PR 리뷰가 켜져 있다고 알려 주지 않으면 꺼진 것으로 본다(끔은 경고로 세지 않는다)
    expect(by.review).toEqual({ key: 'review', name: 'PR 리뷰', status: 'off', detail: 'PR 뒤 자동화의 리뷰가 꺼져 있음' });
    expect(by.legacyEnv!.detail).toContain('GITLAB_ENABLED');
    expect(by.workdir!.detail).toBe(join(root, 'work'));
    expect(by.node!.detail).toBe('v22.11.0');
    expect(r).toMatchObject({ status: 'warn', fail: 0, total: 11 });
    expect(r.warn).toBe(r.checks.filter((c) => c.status === 'warn').length);
    // 응답 어디에도 토큰 값이 없다(.env 의 값은 읽지 않고 키 이름만 본다)
    expect(JSON.stringify(r)).not.toContain('secret-token-value');
  });

  test('PR 리뷰가 켜져 있으면 /code-review 를 확인하고, --version 은 한 번만 돌린다', async () => {
    let versions = 0;
    let supports = 0;
    const agent = {
      provider: 'fake',
      selfTest: async () => {
        versions++;
        return { ok: true, message: 'Claude Code CLI 2.1.336 (Claude Code)', elapsedMs: 3 };
      },
      reviewSupport: async () => {
        supports++;
        return false;
      },
    };
    const off = await new Doctor(deps({ agent })).report();
    expect(off.checks.find((c) => c.key === 'review')!.status).toBe('off');
    expect([versions, supports]).toEqual([1, 0]);

    const on = await new Doctor(deps({ agent, reviewWanted: () => true })).report();
    const review = on.checks.find((c) => c.key === 'review')!;
    expect(review.status).toBe('warn');
    expect(review.detail).toBe('/code-review 없음 — 내장 리뷰어로 대신합니다');
    expect([versions, supports]).toEqual([2, 1]);
    expect(on.warn).toBe(off.warn + 1);
  });

  test('PR 리뷰 확인이 예외로 끝나도 다른 항목은 낸다', async () => {
    const agent = {
      provider: 'fake',
      selfTest: async () => ({ ok: true, message: 'Claude Code CLI 2.1.336 (Claude Code)', elapsedMs: 3 }),
      reviewSupport: () => Promise.reject(new Error('token=secret-in-error')),
    };
    const r = await new Doctor(deps({ agent, reviewWanted: () => true })).report();
    const review = r.checks.find((c) => c.key === 'review')!;
    expect(review.status).toBe('fail');
    expect(review.detail).toBe('점검 중 오류(Error)');
    expect(JSON.stringify(r)).not.toContain('secret-in-error');
    expect(r.checks.find((c) => c.key === 'agent')!.status).toBe('ok');
  });

  test('Windows 면 Git Bash 를 마지막에 더하고, Git 이 없으면 fail', async () => {
    // 로그인 파일은 기본 위치(~/.claude)를 본다 — Windows 는 그 파일이 유일한 저장소라 없으면 fail
    const r = await new Doctor(
      deps({ os: 'Windows', credentialsFile: null, run: runner({}).run, osEnv: { CLAUDE_CODE_GIT_BASH_PATH: join(root, 'bash.exe') } }),
    ).report();
    expect(r.checks.map((c) => c.key).at(-1)).toBe('bash');
    expect(r.checks.find((c) => c.key === 'bash')!.status).toBe('warn');
    const git = r.checks.find((c) => c.key === 'git')!;
    expect(git.status).toBe('fail');
    expect(git.hint).toContain('Git 을 설치하세요');
    expect(r.checks.find((c) => c.key === 'login')!.status).toBe('fail');
    expect(r.status).toBe('fail');
  });

  test('옛 키는 OS 환경변수에서도 찾는다(GITLAB_* 만)', async () => {
    const r = await new Doctor(deps({ osEnv: { GITLAB_URL: 'x', DB_URL: 'y' } })).report();
    expect(r.checks.find((c) => c.key === 'legacyEnv')!.detail).toBe('읽히지 않는 옛 키: GITLAB_URL');
  });

  test('60초 동안은 다시 재지 않고, refresh 면 다시 잰다', async () => {
    let now = 1_000_000;
    const { run, calls } = runner({ git: 'git version 2', node: 'v22' });
    const doctor = new Doctor(deps({ run, now: () => now }));
    await doctor.report();
    expect(calls).toHaveLength(2);
    now += DOCTOR_TTL_MS - 1;
    await doctor.report();
    expect(calls).toHaveLength(2);
    await doctor.report(true);
    expect(calls).toHaveLength(4);
    now += DOCTOR_TTL_MS;
    await doctor.report();
    expect(calls).toHaveLength(6);
  });

  test('재는 중에 들어온 요청은 같은 결과를 기다린다(두 번 재지 않는다)', async () => {
    let selfTests = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const agent = {
      provider: 'fake',
      selfTest: async () => {
        selfTests++;
        await gate;
        return { ok: true, message: 'ok', elapsedMs: 0 };
      },
    };
    const doctor = new Doctor(deps({ agent }));
    const a = doctor.report(true);
    const b = doctor.report(true);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(selfTests).toBe(1);
    expect(ra.checks).toBe(rb.checks);
  });

  test('항목 하나가 예외를 던져도 나머지를 내고, 그 항목은 오류 이름만 싣는다', async () => {
    const messenger = {
      health: (): PortHealth => {
        throw new Error('https://api.telegram.org/botSECRET/getMe 실패');
      },
    };
    const agent = { provider: 'fake', selfTest: () => Promise.reject(new TypeError('boom')) };
    const r = await new Doctor(deps({ messenger, agent })).report();
    expect(r.total).toBe(11);
    expect(r.checks.find((c) => c.key === 'messenger')).toMatchObject({ status: 'fail', detail: '점검 중 오류(Error)' });
    expect(r.checks.find((c) => c.key === 'agent')).toMatchObject({ status: 'fail', detail: '점검 중 오류(TypeError)' });
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });

  test('코딩 에이전트가 실패하면 fail + 설치 안내(CLAUDE_EXE_COMMAND)', async () => {
    const agent = { provider: 'claude-agent-sdk', selfTest: async () => ({ ok: false, message: '실행 실패: ENOENT', elapsedMs: 1 }) };
    const c = (await new Doctor(deps({ agent })).report()).checks.find((x) => x.key === 'agent')!;
    expect(c).toMatchObject({ name: '코딩 에이전트(claude-agent-sdk)', status: 'fail', detail: '실행 실패: ENOENT' });
    expect(c.hint).toContain('CLAUDE_EXE_COMMAND');
  });

  test('로그인 파일은 USAGE_CREDENTIALS_FILE 자리(사용량 화면과 같은 파일)를 본다', async () => {
    const file = join(root, 'credentials.json');
    writeFileSync(file, '{}');
    const c = (await new Doctor(deps({ credentialsFile: file })).report()).checks.find((x) => x.key === 'login')!;
    expect(c).toEqual({ key: 'login', name: 'Claude 로그인', status: 'ok', detail: '로그인 정보 있음(USAGE_CREDENTIALS_FILE)' });
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', '.credentials.json'), '{}');
    const d = (await new Doctor(deps({ credentialsFile: null })).report()).checks.find((x) => x.key === 'login')!;
    expect(d.detail).toBe('로그인 정보 있음(~/.claude)');
  });

  test('작업 디렉터리는 홈 기준으로 푼다', async () => {
    const r = await new Doctor(deps({ issue: { enabled: false, label: 'ai-fix', workDir: '../agent-work' } })).report();
    expect(r.checks.find((c) => c.key === 'workdir')!.detail).toBe(join(root, '..', 'agent-work'));
  });
});

describe('설치 점검 — 도구 실행', () => {
  test('출력 첫 줄을 돌려준다', async () => {
    expect(await firstLine([process.execPath, '--version'])).toBe(Bun.version);
  });

  test('없는 명령·오류 종료·빈 출력·시간 초과는 null', async () => {
    expect(await firstLine(['dev-agent-no-such-command-xyz', '--version'])).toBeNull();
    expect(await firstLine([process.execPath, '--no-env-file', '-e', 'console.log("x"); process.exit(3)'])).toBeNull();
    expect(await firstLine([process.execPath, '--no-env-file', '-e', '0'])).toBeNull();
    const t0 = Date.now();
    expect(await firstLine([process.execPath, '--no-env-file', '-e', 'await Bun.sleep(10000)'], 300)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  test('자식에게 앱의 비밀 변수를 넘기지 않는다', async () => {
    const before = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'leak-check';
    try {
      expect(await firstLine([process.execPath, '--no-env-file', '-e', 'console.log(process.env.GITHUB_TOKEN ?? "none")'])).toBe('none');
    } finally {
      if (before === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = before;
      }
    }
  });
});
