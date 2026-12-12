import { cleanEnv, isSecretKey, SECRET_KEYS } from '@forgestead/agent-core/platform/child-env.ts';
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

test('비밀 변수를 모두 지운다', () => {
  const env = Object.fromEntries(SECRET_KEYS.map((k) => [k, 'secret-value']));
  expect(cleanEnv(env)).toEqual({});
});

test('앱 설정의 비밀 키를 목록이 덮는다', () => {
  for (const key of ['DB_URL', 'DB_USERNAME', 'DB_PASSWORD', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'TELEGRAM_BOT_TOKEN']) {
    expect(SECRET_KEYS, key).toContain(key);
  }
});

test('gh·GitHub Enterprise 토큰은 앱 비밀이 아니라 남긴다(이슈·질의 세션과 검증 명령에서만 자격 차단이 지운다)', () => {
  for (const key of ['GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
    expect(SECRET_KEYS, key).not.toContain(key);
    expect(isSecretKey(key), key).toBe(false);
  }
  const env = { GH_TOKEN: 'x', gh_enterprise_token: 'y', GITHUB_ENTERPRISE_TOKEN: 'z', PATH: '/bin' };
  expect(cleanEnv(env)).toEqual(env);
});

test('대소문자 변형도 지우고 나머지는 남긴다', () => {
  const env = { TELEGRAM_BOT_TOKEN: '111111:fake', telegram_bot_token: 'x', Db_Password: 'p', TELEGRAM_CHAT_ID: '1', PATH: '/bin' };
  expect(cleanEnv(env)).toEqual({ TELEGRAM_CHAT_ID: '1', PATH: '/bin' });
});

test('자식이 정당하게 쓰는 토큰 변수는 지우지 않는다', () => {
  expect(isSecretKey('gitlab_token')).toBe(true);
  expect(isSecretKey('CLAUDE_CODE_OAUTH_TOKEN')).toBe(false);
  expect(isSecretKey('NPM_TOKEN')).toBe(false);
  expect(isSecretKey(null)).toBe(false);
});

test('원래 환경 객체는 바꾸지 않고, 값이 없는 항목은 뺀다', () => {
  const env = { GITHUB_TOKEN: 't', KEEP: '1', GONE: undefined };
  expect(cleanEnv(env)).toEqual({ KEEP: '1' });
  expect(env.GITHUB_TOKEN).toBe('t');
});

/**
 * 자식 프로세스를 띄울 수 있는 글: Bun 의 spawn·셸(`Bun.$`, `from 'bun'` 의 spawn·$), `child_process`(따옴표·`node:`
 * 접두어·require·동적 import 무관), Claude Agent SDK(세션을 띄울 때 환경을 따로 주지 않으면 `process.env` 를 통째로 넘긴다).
 */
const SPAWNS =
  /\bBun\.(spawn(Sync)?|\$)|\bimport\s*\{[^}]*(\bspawn(Sync)?\b|\$)[^}]*\}\s*from\s*['"]bun['"]|['"](node:)?child_process['"]|claude-agent-sdk|\bspawnClaudeCodeProcess\b/;

/**
 * 자식 프로세스를 띄우는 파일은 환경을 cleanEnv 로 만들어야 한다 — 빠뜨리면 앱의 토큰이 세션으로 샌다.
 * 파일에 `cleanEnv` 가 있는지만 본다(호출마다 썼는지는 리뷰에서 본다).
 */
test('자식 프로세스를 띄우는 소스는 child-env 를 쓴다', () => {
  const server = resolve(import.meta.dir, '..');
  const offenders: string[] = [];
  // 개발 도구(scripts/)도 본다: 홈의 `.env` 를 채운 채 돌리면 같은 토큰이 환경에 있다
  for (const dir of ['src', 'scripts']) {
    for (const file of sourceFiles(join(server, dir))) {
      const text = readFileSync(file, 'utf8');
      if (SPAWNS.test(text) && !text.includes('cleanEnv')) {
        offenders.push(relative(server, file));
      }
    }
  }
  expect(offenders).toEqual([]);
});

test('앱과 개발 도구를 실행하는 스크립트는 Bun 의 자동 .env 읽기를 끈다', () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  // `.ts` 파일을 바로 실행하는 스크립트(앱·개발 도구·빌드)는 모두 꺼야 한다
  const running = Object.entries(pkg.scripts).filter(([, c]) => /\.ts(\s|$)/.test(c));
  expect(running.map(([name]) => name).sort()).toEqual([
    'build', 'check', 'db:generate', 'dev', 'engine:smoke', 'issue:smoke', 'maintain:smoke', 'research:smoke', 'workspace:smoke',
  ]);
  for (const [name, command] of running) {
    expect(command, name).toContain('--no-env-file');
  }
  // 시험 스크립트도(`bun run test`·`bun --cwd server test` 는 이 스크립트를 돌린다 — 시험이 .env 의 토큰을 받지 않게). 화면 앱도 같다
  const web = JSON.parse(readFileSync(resolve(import.meta.dir, '../../web/package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts.test).toBe('bun test --no-env-file');
  expect(web.scripts.test).toBe('bun test --no-env-file');
  // 빌드한 실행 파일도 실행한 폴더의 .env·bunfig 를 읽지 않는다(scripts/build.ts 의 compile 옵션)
  const build = readFileSync(resolve(import.meta.dir, '../scripts/build.ts'), 'utf8');
  expect(build).toContain('autoloadDotenv: false');
  expect(build).toContain('autoloadBunfig: false');
});

/**
 * 코드를 실행하는 자식 Bun(`process.execPath -e …`·`process.execPath <파일>`)도 자동 .env 읽기를 꺼야 한다 — 환경에서 지운 토큰을
 * 자식이 실행한 폴더의 `.env` 에서 다시 읽는다(실측: `bun test` 를 `server/` 에서 돌리면 시험이 실제 GITHUB_TOKEN 을 찍었다).
 * 시험 코드도 본다(`server/` 에서 돌리면 그 폴더에 `bun run dev` 가 만든 `.env` 가 있다).
 */
test('코드를 실행하는 자식 Bun 은 --no-env-file 을 붙인다', () => {
  const server = resolve(import.meta.dir, '..');
  const offenders: string[] = [];
  for (const dir of ['src', 'scripts', 'test']) {
    for (const file of sourceFiles(join(server, dir))) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          // execPath 바로 다음 인자가 --no-env-file 이 아니면 걸린다(--version 은 .env 를 읽지 않는다)
          for (const m of line.matchAll(/\[\s*process\.execPath\s*,\s*['"`]([^'"`]*)['"`]/g)) {
            if (m[1] !== '--no-env-file' && m[1] !== '--version') {
              offenders.push(`${relative(server, file)}:${i + 1}`);
            }
          }
        });
    }
  }
  expect(offenders).toEqual([]);
});

test('자식 프로세스를 띄우는 여러 표기를 알아본다', () => {
  const spawning = [
    'Bun.spawn(["git"])',
    'Bun.spawnSync(["git"])',
    'await Bun.$`ls`',
    "import { spawn } from 'bun';",
    'import { $, file } from "bun";',
    "import { execFile } from 'node:child_process';",
    'import { exec } from "child_process";',
    "const cp = require('child_process');",
    "await import('node:child_process')",
    "import { query } from '@anthropic-ai/claude-agent-sdk';",
    'spawnClaudeCodeProcess: (o) => run(o)',
  ];
  for (const text of spawning) {
    expect(SPAWNS.test(text), text).toBe(true);
  }
  for (const text of ["import { file } from 'bun';", 'Bun.serve({ port })', 'const spawned = 1;']) {
    expect(SPAWNS.test(text), text).toBe(false);
  }
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(path) : e.name.endsWith('.ts') ? [path] : [];
  });
}
