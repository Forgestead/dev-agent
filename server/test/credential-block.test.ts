import { sessionEnv } from '@forgestead/agent-core/claude/session-env.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { blockCredentials, credentialBlock, emptyGhConfigDir } from '@forgestead/agent-core/platform/credential-block.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { VerifyService } from '../src/issue/verify.ts';

/**
 * 자격 차단 환경(`platform/credential-block.ts`).
 * - 값: 얹는 값, 지우는 변수(대소문자 변형 포함), 빈 gh 설정 폴더.
 * - 실제 git 에서 듣는지: 가짜 자격 도우미 두 개를 둔다(저장소별 `credential.<url>.helper` 와 전역 `credential.helper`).
 *   둘 다 임시 전역 설정 파일에 있다. 그리고 `git credential fill` 을 돌린다 — 세션 환경으로, 그리고 봇의 검증 명령 안에서.
 * - 시스템 설정(macOS 의 osxkeychain 등)과 사용자의 `~/.gitconfig` 는 읽지 않는다(GIT_CONFIG_NOSYSTEM·GIT_CONFIG_GLOBAL).
 *   그래서 이 시험은 사용자의 실제 자격을 건드리지 않는다.
 */
const git = Bun.which('git');
let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'dev-agent-cred-')));
  writeFileSync(
    join(dir, 'gitconfig'),
    '[credential "https://example.com"]\n\thelper = "!f() { echo username=u; echo password=LEAKED-URL; }; f"\n' +
      '[credential]\n\thelper = "!f() { echo username=u; echo password=LEAKED-ALL; }; f"\n',
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 }));

test('얹는 값: 빈 도우미·askpass, 터미널 묻기 끄기, ssh 막기, 빈 gh 설정 폴더', () => {
  expect(credentialBlock('/g')).toEqual({
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'core.askPass',
    GIT_CONFIG_VALUE_1: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: 'false',
    GH_CONFIG_DIR: '/g',
  });
});

test('지우는 변수: askpass·물려받은 GIT_CONFIG_*·ssh-agent·gh 토큰, 얹는 이름의 대소문자 변형까지', () => {
  const env = {
    PATH: '/bin',
    GIT_ASKPASS: '/Applications/Code.app/askpass.sh',
    ssh_askpass: '/usr/bin/ssh-askpass',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_2: 'x.y',
    git_config_value_2: 'z',
    GIT_CONFIG_PARAMETERS: "'credential.helper'='store'",
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    Ssh_Agent_Pid: '42',
    GH_TOKEN: 'gho_fake',
    gh_enterprise_token: 'fake',
    GITHUB_ENTERPRISE_TOKEN: 'fake',
    gh_config_dir: '/home/u/.config/gh',
    Git_Terminal_Prompt: '1',
    // 남는 것: 앱 비밀이 아닌 다른 토큰·gh 설정
    NPM_TOKEN: 'n',
    GH_HOST: 'github.example.com',
  };
  expect(blockCredentials(env, '/g')).toEqual({ PATH: '/bin', NPM_TOKEN: 'n', GH_HOST: 'github.example.com', ...credentialBlock('/g') });
  // 원래 객체는 그대로
  expect(env.GH_TOKEN).toBe('gho_fake');
});

test('빈 gh 설정 폴더: 비어 있으면 같은 폴더, 무엇이 생기면 새 폴더', () => {
  const a = emptyGhConfigDir();
  expect(readdirSync(a)).toEqual([]);
  expect(emptyGhConfigDir()).toBe(a);
  writeFileSync(join(a, 'hosts.yml'), 'github.com: {}\n');
  const b = emptyGhConfigDir();
  expect(b).not.toBe(a);
  expect(readdirSync(b)).toEqual([]);
  rmSync(a, { recursive: true, force: true });
});

function fill(env: Record<string, string>): { code: number; out: string } {
  const isolated: Record<string, string> = { ...env, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: dir };
  // 시험을 돌리는 터미널(VS Code 등)의 askpass 가 뜨지 않게
  delete isolated.GIT_ASKPASS;
  delete isolated.SSH_ASKPASS;
  const r = Bun.spawnSync([git!, 'credential', 'fill'], {
    cwd: dir,
    env: isolated,
    stdin: new TextEncoder().encode('protocol=https\nhost=example.com\n\n'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: r.exitCode ?? -1, out: `${r.stdout.toString()}${r.stderr.toString()}` };
}

test.skipIf(git === null)('시험 장치 확인: 막지 않으면 가짜 도우미가 답한다', () => {
  const r = fill({ ...cleanEnv(process.env), GIT_TERMINAL_PROMPT: '0' });
  expect(r.code).toBe(0);
  expect(r.out).toContain('password=LEAKED');
});

test.skipIf(git === null)('자격 차단 환경에서는 어느 도우미도 부르지 않고 묻지도 않는다', () => {
  const env = sessionEnv(cleanEnv(process.env), { port: 1, teams: true, timeoutMs: 600_000, blockCredentials: join(dir, 'gh') });
  const r = fill(env);
  expect(r.out).not.toContain('LEAKED');
  // 터미널 묻기를 껐으므로 자격을 얻지 못하고 실패로 끝난다
  expect(r.code).not.toBe(0);
});

/** 시험 동안 바꾸는 환경변수(끝나면 되돌린다). */
const PROBE_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID'] as const;

test.skipIf(git === null)(
  '봇의 검증 명령(세션이 고칠 수 있는 빌드 스크립트)도 자격 차단 환경에서 돈다',
  async () => {
    // 검증 명령: 환경을 찍고 `git credential fill` 을 돌린다
    writeFileSync(
      join(dir, 'probe.js'),
      [
        'const keys = ["GH_TOKEN", "SSH_AUTH_SOCK", "SSH_AGENT_PID", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT", "GIT_CONFIG_COUNT"];',
        'console.log(keys.map((k) => k + "=" + String(process.env[k])).join(" "));',
        'console.log("GH_CONFIG_DIR=" + (process.env.GH_CONFIG_DIR ? "set" : "unset"));',
        `const r = Bun.spawnSync([${JSON.stringify(git)}, "credential", "fill"], { stdin: new TextEncoder().encode("protocol=https\\nhost=example.com\\n\\n"), stdout: "pipe", stderr: "pipe" });`,
        'console.log(r.stdout.toString() + r.stderr.toString());',
      ].join('\n'),
    );
    const bun = /\s/.test(process.execPath) ? 'bun' : process.execPath;
    const saved = Object.fromEntries(PROBE_KEYS.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GH_TOKEN: 'gho_verify_fake', // 시험용 가짜 값
      SSH_AUTH_SOCK: join(dir, 'agent.sock'),
      SSH_AGENT_PID: '42',
    });
    delete process.env.GIT_ASKPASS;
    delete process.env.SSH_ASKPASS;
    try {
      const verify = new VerifyService({ enabled: true, maxRetries: 2, reviewer: true, commandTimeoutMs: 60_000, commands: `grp/repo=${bun} --no-env-file probe.js`, tools: ['Read'] });
      const [build] = await verify.runChecks(dir, 'grp/repo', [], () => false);
      const out = build!.output;
      expect(out).toContain('GH_TOKEN=undefined SSH_AUTH_SOCK=undefined SSH_AGENT_PID=undefined GIT_SSH_COMMAND=false GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=2');
      expect(out).toContain('GH_CONFIG_DIR=set');
      // git 이 실제로 돌았고(묻기를 꺼서 실패), 가짜 도우미는 불리지 않았다
      expect(out).toContain('terminal prompts disabled');
      expect(out).not.toContain('LEAKED');
    } finally {
      for (const k of PROBE_KEYS) {
        if (saved[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = saved[k];
        }
      }
    }
  },
  30_000,
);
