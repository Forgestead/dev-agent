import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'bun:test';

import { VerifyService } from '../src/issue/verify.ts';

/**
 * 봇의 검증 명령이 자격 차단 환경(core `platform/credential-block.ts`)에서 도는지 본다.
 * 차단 환경의 값과 세션 환경에서의 동작은 core 의 시험이 본다.
 * - 가짜 자격 도우미 두 개를 둔다(저장소별 `credential.<url>.helper` 와 전역 `credential.helper`).
 *   둘 다 임시 전역 설정 파일에 있다. 그리고 검증 명령 안에서 `git credential fill` 을 돌린다.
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

/** 시험 동안 바꾸는 환경변수(끝나면 되돌린다). */
const PROBE_KEYS = [
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GH_TOKEN',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
] as const;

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
      const verify = new VerifyService({
        enabled: true,
        maxRetries: 2,
        reviewer: true,
        commandTimeoutMs: 60_000,
        commands: `grp/repo=${bun} --no-env-file probe.js`,
        tools: ['Read'],
      });
      const [build] = await verify.runChecks(dir, 'grp/repo', [], () => false);
      const out = build!.output;
      expect(out).toContain(
        'GH_TOKEN=undefined SSH_AUTH_SOCK=undefined SSH_AGENT_PID=undefined GIT_SSH_COMMAND=false GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=2',
      );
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
