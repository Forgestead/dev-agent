import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseVersion, probeVersion } from '@forgestead/agent-core/claude/probe.ts';
import { sessionEnv } from '@forgestead/agent-core/claude/session-env.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { credentialBlock } from '@forgestead/agent-core/platform/credential-block.ts';
import { describe, expect, test } from 'bun:test';

import { AgentTimeoutError, inputTotal, type RunResult, tokensText, UsageLimitError } from '../src/agent/coding-agent.ts';

describe('포트의 결과·오류', () => {
  const result: RunResult = {
    text: '',
    sessionId: null,
    error: false,
    costUsd: 0,
    turns: 1,
    toolCalls: 0,
    elapsedMs: 0,
    inputTokens: 5,
    outputTokens: 7,
    cacheReadTokens: 100,
    cacheCreateTokens: 20,
  };

  test('토큰 글은 화면이 읽는 고정 형식이다', () => {
    expect(inputTotal(result)).toBe(125);
    expect(tokensText(result)).toBe('토큰 in=125 out=7');
  });

  test('상한 초과 글', () => {
    expect(new AgentTimeoutError(false, 3_600_000, 12, 3_600_500).message).toBe('claude(agent) 타임아웃 (60분 상한, 도구 호출 12회 후)');
    expect(new AgentTimeoutError(true, 2_705_000, 3, 4_000_000).message).toBe(
      'claude(agent) 무응답 45분 — 멈춘 것으로 보고 중단 (도구 호출 3회, 경과 66분)',
    );
  });

  test('한도 글: 리셋 시각은 이 PC 의 시간대로, 긴 안내는 줄인다', () => {
    const until = new Date(2026, 10, 12, 14, 20, 0);
    expect(new UsageLimitError('한도', until, 2).message).toBe('Claude 사용량 한도 도달 (리셋 14:20, 도구 호출 2회 후): 한도');
    expect(new UsageLimitError('한도', new Date(2026, 10, 12, 9, 5, 37), 0).message).toContain('리셋 09:05:37,');
    const long = new UsageLimitError('가'.repeat(200), until, 0);
    expect(long.message.endsWith(`${'가'.repeat(120)}…`)).toBe(true);
    expect(long.until).toBe(until);
  });
});

describe('세션 환경', () => {
  test('앱이 주는 값을 비밀 변수 정리 뒤에 얹는다', () => {
    const env = sessionEnv(cleanEnv({ PATH: '/bin', GITHUB_TOKEN: 'secret', ANTHROPIC_API_KEY: 'sk-user' }), {
      mcpEnv: { GITHUB_TOKEN: 'mcp-가-쓰라고-준-값' },
      port: 8778,
      teams: false,
      timeoutMs: 1_800_000,
    });
    expect(env).toEqual({
      PATH: '/bin',
      // 사용자가 둔 API 키는 지우지 않는다(구독 로그인 대신 쓸 수 있다)
      ANTHROPIC_API_KEY: 'sk-user',
      // 앱이 일부러 넣는 값은 정리 뒤에 넣으므로 남는다
      GITHUB_TOKEN: 'mcp-가-쓰라고-준-값',
      DEV_AGENT_PORT: '8778',
      GRADLE_OPTS: '-Dorg.gradle.daemon=false',
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0',
      BASH_DEFAULT_TIMEOUT_MS: '600000',
      BASH_MAX_TIMEOUT_MS: '1740000',
    });
  });

  test('Bash 상한은 10분~50분 사이', () => {
    const max = (timeoutMs: number) => sessionEnv({}, { port: 1, teams: true, timeoutMs }).BASH_MAX_TIMEOUT_MS;
    expect(max(60_000)).toBe('600000');
    expect(max(3_600_000)).toBe('3000000');
    expect(max(14_400_000)).toBe('3000000');
  });

  test('자격 차단: MCP 값까지 얹은 뒤 마지막에 건다(MCP 의 ${GH_TOKEN} 으로도 토큰이 들어오지 않는다)', () => {
    const env = sessionEnv(
      { PATH: '/bin', GIT_ASKPASS: '/Applications/Code.app/askpass.sh', SSH_AUTH_SOCK: '/tmp/agent.sock', GH_TOKEN: 'os-token' },
      {
        port: 1,
        teams: true,
        timeoutMs: 600_000,
        blockCredentials: '/tmp/dev-agent-gh-x',
        mcpEnv: { GH_TOKEN: 'mcp-token', gh_enterprise_token: 'mcp-ent', GIT_SSH_COMMAND: 'ssh', MY_API_KEY: 'k' },
      },
    );
    expect(env).toMatchObject(credentialBlock('/tmp/dev-agent-gh-x'));
    for (const gone of ['GIT_ASKPASS', 'SSH_AUTH_SOCK', 'GH_TOKEN', 'gh_enterprise_token']) {
      expect(env[gone], gone).toBeUndefined();
    }
    expect(env.GIT_SSH_COMMAND).toBe('false');
    expect(env.MY_API_KEY).toBe('k');
    expect(env.PATH).toBe('/bin');
    expect(env.DEV_AGENT_PORT).toBe('1');
  });

  test('막지 않는 세션(작업 공간·플랫폼 관리)은 그대로 둔다 — gh 토큰·ssh-agent·MCP 의 ${GH_TOKEN} 값도', () => {
    const env = sessionEnv(
      { PATH: '/bin', GIT_ASKPASS: '/askpass', SSH_AUTH_SOCK: '/tmp/agent.sock', GH_TOKEN: 'os-token' },
      { port: 1, teams: true, timeoutMs: 600_000, blockCredentials: null, mcpEnv: { GITHUB_ENTERPRISE_TOKEN: 'mcp-ent' } },
    );
    expect(env).toMatchObject({
      GIT_ASKPASS: '/askpass',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GH_TOKEN: 'os-token',
      GITHUB_ENTERPRISE_TOKEN: 'mcp-ent',
    });
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toBeUndefined();
  });
});

describe('Claude Code 버전 확인', () => {
  test('버전 출력에서 번호만', () => {
    expect(parseVersion('2.1.336 (Claude Code)')).toBe('2.1.336');
    expect(parseVersion('알 수 없음')).toBeNull();
  });

  test('실행 파일이 없으면 실패로 알린다(예외 없음)', async () => {
    const r = await probeVersion(join(tmpdir(), 'no-such-claude-binary'));
    expect(r.ok).toBe(false);
    expect(r.message).toStartWith('실행 실패');
  });

  test('버전을 답하면 성공', async () => {
    // 이 런타임(bun)을 버전을 답하는 실행 파일로 쓴다
    const r = await probeVersion(process.execPath);
    expect(r.ok).toBe(true);
    expect(r.message).toStartWith('Claude Code CLI ');
    expect(parseVersion(r.message)).toBe(Bun.version);
  });
});
