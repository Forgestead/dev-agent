import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, test } from 'bun:test';

import { expectedClaudeCodeVersion, isModelUnavailable, type McpSelection, SDK_VERSION } from '../src/agent/claude/sdk-agent.ts';
import { dirRules } from '../src/agent/claude/tools.ts';
import { AgentError, AgentTimeoutError, UsageLimitError } from '../src/agent/coding-agent.ts';
import type { AgentConfig } from '../src/config/config.ts';
import {
  ABORTED,
  closeEngines,
  CONFIG,
  engine,
  init,
  type Message,
  ok,
  rate,
  request,
  RESETS_AT,
  result,
  type Script,
  SESSION,
  text,
  toolResult,
  toolUse,
  wait,
} from './support/engine-harness.ts';

/**
 * 엔진의 실행 흐름. 가짜 SDK(`support/engine-harness.ts`)로 돌린다.
 */

afterEach(closeEngines);

// ── 실행 구성 ─────────────────────────────

describe('용도별 실행 구성', () => {
  test('분석: 읽기 전용, 기획 모델, 새 세션', async () => {
    const e = engine(ok());
    const r = await e.agent.run(request({ allowedTools: ['Read', 'Grep', 'Bash(git log:*)'], systemAppend: '  분석 지침  ' }));
    expect(r).toMatchObject({ text: '끝났습니다.', error: false, turns: 2, toolCalls: 0, sessionId: SESSION });

    const o = e.calls[0]!.options;
    expect(e.calls[0]!.prompt).toBe('고쳐 줘');
    expect(o.cwd).toBe('/work/repos/shop');
    expect(o.pathToClaudeCodeExecutable).toBe('/fake/claude');
    expect(o.sessionId).toBe(SESSION);
    expect(o.resume).toBeUndefined();
    // 기획 모델의 초기값은 개발 모델이다
    expect(o.model).toBe('sonnet');
    expect(o.effort).toBe('high');
    expect(o.maxTurns).toBe(80);
    expect(o.permissionMode).toBe('dontAsk');
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
    // 이름만 적은 파일 도구는 작업 디렉터리 안으로 묶인다(3.8.2)
    expect(o.allowedTools).toEqual(['Read(./**)', 'Grep(./**)', 'Bash(git log:*)']);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write', 'Bash(curl:*)', 'Read(**/.env)']));
    expect(o.strictMcpConfig).toBe(true);
    expect(o.mcpServers).toBeUndefined();
    expect(o.extraArgs).toEqual({ 'disable-slash-commands': null });
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', snapshot: false, append: '분석 지침' });
    expect(o.canUseTool).toBeUndefined();
    // 범위 지킴 훅 하나(설정이 경로 규칙을 비켜 가지 못하게 — 3.8.2)
    expect(o.hooks?.PreToolUse?.length).toBe(1);
  });

  test('세션 환경: 비밀 변수는 빠지고 앱이 주는 값이 얹힌다', async () => {
    const e = engine(ok());
    await e.agent.run(request());
    const env = e.calls[0]!.options.env!;
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.PATH).toBe('/bin');
    expect(env.DEV_AGENT_PORT).toBe('8777');
    expect(env.GRADLE_OPTS).toBe('-Xmx1g -Dorg.gradle.daemon=false');
    expect(env.BASH_DEFAULT_TIMEOUT_MS).toBe('600000');
    // 분석 60분 → 50분 상한
    expect(env.BASH_MAX_TIMEOUT_MS).toBe('3000000');
    expect(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBeUndefined();
  });

  test('세션 환경: 이슈 에이전트·질의 세션은 git·gh 자격을 끊고, 작업 공간·플랫폼 관리는 그대로', async () => {
    const e = engine([ok(), ok(), ok(), ok()], {
      osEnv: { PATH: '/bin', GITHUB_TOKEN: 'secret', GH_TOKEN: 'gho_os', SSH_AUTH_SOCK: '/tmp/agent.sock' },
      // MCP 의 ${GH_TOKEN} 값이 세션 환경에 얹혀도 이슈·질의 세션에서는 지워진다
      mcpFor: () => ({ servers: { gh: { command: 'gh-mcp' } }, tools: ['mcp__gh'], env: { GH_TOKEN: 'gho_mcp' }, usageHint: 'MCP: gh.' }),
    });
    await e.agent.run(request());
    await e.agent.run(request({ overrides: { source: 'research' } }));
    await e.agent.run(request({ overrides: { source: 'workspace', access: { permission: { mode: 'bypass' }, mcpServers: ['gh'] } } }));
    await e.agent.run(request({ stage: 'FIX', overrides: { source: 'maintain' } }));
    const envs = e.calls.map((c) => c.options.env!);
    for (const env of envs) {
      expect(env.GITHUB_TOKEN).toBeUndefined(); // 앱 비밀은 어느 세션에도
    }
    for (const env of envs.slice(0, 2)) {
      expect(env.GIT_CONFIG_KEY_0).toBe('credential.helper');
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(env.GIT_SSH_COMMAND).toBe('false');
      expect(env.GH_CONFIG_DIR).toBeString();
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
    }
    for (const env of envs.slice(2)) {
      expect(env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(env.GH_CONFIG_DIR).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBe('/tmp/agent.sock');
    }
    expect(envs[2]!.GH_TOKEN).toBe('gho_mcp'); // 작업 공간: 고른 MCP 의 값
    expect(envs[3]!.GH_TOKEN).toBe('gho_os'); // 플랫폼 관리: 사용자 MCP 를 싣지 않는다 — 물려받은 값
  });

  test('수정: 편집 허용, 개발 모델, 이어 쓰기, 수정 단계의 턴 상한', async () => {
    const e = engine(ok());
    e.settings.set('agent_dev_model', 'opus');
    e.settings.set('agent_design_model', 'fable');
    await e.agent.run(request({ stage: 'FIX', resume: true }));
    const o = e.calls[0]!.options;
    expect(o.resume).toBe(SESSION);
    expect(o.sessionId).toBeUndefined();
    expect(o.model).toBe('opus');
    expect(o.maxTurns).toBe(600);
    expect(o.permissionMode).toBe('acceptEdits');
    expect(o.disallowedTools).not.toContain('Edit');
    // 덧붙일 글이 없으면 기본 프롬프트만
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', snapshot: false });
    // 4시간 → 50분 상한
    expect(o.env!.BASH_MAX_TIMEOUT_MS).toBe('3000000');
  });

  test('검증: 테스트 모델, 리뷰어 안내, 턴 상한은 분석 값', async () => {
    const e = engine(ok(), { skillNote: (stage, names) => `스킬(${stage}:${names.join(',')})` });
    await e.agent.run(request({ stage: 'VERIFY', systemAppend: '리뷰 지침' }));
    const o = e.calls[0]!.options;
    expect(o.model).toBe('haiku');
    expect(o.effort).toBe('medium');
    expect(o.maxTurns).toBe(80);
    expect(o.permissionMode).toBe('dontAsk');
    const append = (o.systemPrompt as { append: string }).append;
    expect(append).toBe(
      '리뷰 지침\n\n스킬(verify:)\n\n당신은 수정 세션과 분리된 독립 리뷰어입니다. 파일을 수정하지 말고 읽기·실행·확인만 하세요.',
    );
    // 리뷰어 상한 30분 → Bash 상한 29분
    expect(o.env!.BASH_MAX_TIMEOUT_MS).toBe('1740000');
  });

  test('질의: 고른 모델·상한, 스킬 단계 키는 research, MCP 안내', async () => {
    const mcp: McpSelection = {
      servers: { db: { type: 'http', url: 'http://db', headers: { Authorization: 'Bearer ${DB_KEY}' } } },
      tools: ['mcp__db'],
      env: { DB_KEY: 'k' },
      usageHint: '관리자가 등록한 MCP 도구를 쓸 수 있습니다: db.',
    };
    const picked: (readonly string[] | null)[] = [];
    const e = engine(ok(), {
      skillNote: (stage) => `스킬(${stage})`,
      mcpFor: (names) => {
        picked.push(names);
        return mcp;
      },
    });
    await e.agent.run(
      request({
        allowedTools: ['Read'],
        overrides: { source: 'research', model: ' haiku ', effort: 'low', timeoutMs: 1_800_000, maxTurns: 60 },
      }),
    );
    const o = e.calls[0]!.options;
    expect(picked).toEqual([null]);
    expect(o.model).toBe('haiku');
    expect(o.effort).toBe('low');
    expect(o.maxTurns).toBe(60);
    expect(o.mcpServers).toEqual(mcp.servers as never);
    expect(o.allowedTools).toEqual(['Read(./**)', 'mcp__db']);
    expect(o.env!.DB_KEY).toBe('k');
    expect((o.systemPrompt as { append: string }).append).toBe(
      '스킬(research)\n\n관리자가 등록한 MCP 도구를 쓸 수 있습니다: db.\nMCP 도구는 원인 확인·재현·검증에만 쓰고, 조회 실패가 작업을 막지 않게 하세요.',
    );
    expect(e.rows()[0]).toMatchObject({ source: 'research', stage: 'ANALYZE', model: 'haiku' });
  });

  test('플랫폼 관리: 편집 허용, 푸시·상태 변경 API 금지, 사용자 MCP 없음', async () => {
    let asked = 0;
    const e = engine(ok(), {
      mcpFor: () => {
        asked++;
        return null;
      },
    });
    await e.agent.run(request({ stage: 'FIX', overrides: { source: 'maintain', timeoutMs: 7_200_000, maxTurns: 300 } }));
    const o = e.calls[0]!.options;
    expect(asked).toBe(0);
    expect(o.permissionMode).toBe('acceptEdits');
    expect(o.maxTurns).toBe(300);
    expect(o.disallowedTools).toContain('Bash(git push:*)');
    expect(o.disallowedTools).toContain('Bash(curl *api/workspaces*)');
    expect(o.disallowedTools).not.toContain('Bash(curl:*)');
    expect(e.rows()[0]).toMatchObject({ source: 'maintain', stage: 'FIX' });
  });

  test('작업 공간 「바로 실행」: 묻지 않되 금지 목록은 그대로, 고른 MCP·스킬만', async () => {
    const picked: (readonly string[] | null)[] = [];
    const e = engine(ok(), {
      skillNote: (stage, names) => `스킬(${stage}:${names.join(',')})`,
      mcpFor: (names) => {
        picked.push(names);
        return { servers: { k8s: { command: 'k8s-mcp' } }, tools: ['mcp__k8s'], env: {}, usageHint: 'MCP: k8s.' };
      },
    });
    await e.agent.run(
      request({
        stage: 'FIX',
        allowedTools: ['Read', 'Grep', 'Glob', 'LS'],
        overrides: { source: 'workspace', access: { permission: { mode: 'bypass' }, mcpServers: ['k8s'], skills: ['paper'] } },
      }),
    );
    const o = e.calls[0]!.options;
    expect(picked).toEqual([['k8s']]);
    expect(o.permissionMode).toBe('bypassPermissions');
    expect(o.allowDangerouslySkipPermissions).toBe(true);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Bash(curl:*)', 'Read(./.env)']));
    // 「바로 실행」에서는 뜻이 없지만 같은 꼴로 묶인다
    expect(o.allowedTools).toEqual(['Read(./**)', 'Grep(./**)', 'Glob(./**)', 'LS(./**)', 'mcp__k8s']);
    // 작업 공간에는 "원인 확인에만" 줄을 붙이지 않는다
    expect((o.systemPrompt as { append: string }).append).toBe('스킬(workspace:paper)\n\nMCP: k8s.');
  });

  test('팀·서브 에이전트를 끄면 도구 금지와 환경에 반영된다', async () => {
    const e = engine(ok());
    e.settings.set('agent_teams', 'FALSE');
    e.settings.set('agent_subagents', 'false');
    await e.agent.run(request());
    const o = e.calls[0]!.options;
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Task', 'Workflow', 'SendMessage', 'TeamCreate']));
    expect(o.env!.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe('0');
  });
});

// ── 읽기 범위 ─────────────────────────────

describe('세션의 읽기 범위(3.8.2)', () => {
  const FILE_TOOLS = ['Read', 'Grep', 'Glob', 'LS', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
  const SKILLS = '/data/work/skills';
  const RUN = '/data/fs-run';

  test('세션 종류마다: 이름만 적은 파일 도구가 SDK 에 그대로 가지 않고, 알림 폴더·비밀 자리는 막힌다', async () => {
    const e = engine(ok(), { skillsDir: SKILLS, runDir: RUN });
    // 설정(.env)에서 파일 도구를 이름만 적어도 엔진이 묶는다
    const configured = ['Read', 'Grep', 'Glob', 'LS', 'Edit', 'Write', 'MultiEdit', 'Bash(git log:*)'];
    const kinds: { name: string; extra: Parameters<typeof request>[0] }[] = [
      { name: '이슈 분석', extra: { stage: 'ANALYZE', allowedTools: configured } },
      { name: '이슈 수정', extra: { stage: 'FIX', allowedTools: configured } },
      { name: '검증 리뷰어', extra: { stage: 'VERIFY', allowedTools: configured } },
      { name: '질의', extra: { stage: 'ANALYZE', allowedTools: configured, overrides: { source: 'research' } } },
      { name: '플랫폼 관리', extra: { stage: 'FIX', allowedTools: configured, overrides: { source: 'maintain' } } },
      {
        name: '작업 공간 바로 실행',
        extra: { stage: 'FIX', allowedTools: configured, overrides: { source: 'workspace', access: { permission: { mode: 'bypass' } } } },
      },
      { name: 'PR 리뷰 단계', extra: { stage: 'REVIEW', allowedTools: configured } },
    ];
    for (const kind of kinds) {
      await e.agent.run(request(kind.extra));
    }
    e.calls.forEach((call, i) => {
      const o = call.options;
      const name = kinds[i]!.name;
      expect(
        o.allowedTools!.filter((t) => FILE_TOOLS.includes(t)),
        name,
      ).toEqual([]);
      // core v0.1.3 의 SECRET_READS 와 같은 자리(리뷰와 리뷰 밖 세션 모두)
      const coreSecrets = ['Read(~/.gnupg/**)', 'Read(~/.pypirc)', 'Read(~/.config/git/credentials)', 'Read(~/.forgestead/**)'];
      expect(o.disallowedTools, name).toEqual(
        expect.arrayContaining([...coreSecrets, `Read(${dirRules(RUN)[0]})`, 'Read(~/.ssh/**)', 'Bash(git diff --no-index:*)']),
      );
    });
    // PR 리뷰 단계는 요청의 목록을 무시하고 작업트리 안만 읽는다(스킬 폴더도 열지 않는다)
    expect(e.calls[6]!.options.allowedTools!.filter((t) => t.startsWith('Read('))).toEqual(['Read(./**)']);
  });

  test('밖의 자리: 부르는 쪽이 준 읽을 자리·쓸 자리와 스킬 폴더만 연다', async () => {
    const e = engine([ok(), ok()], { skillsDir: SKILLS });
    await e.agent.run(request({ allowedTools: ['Read', 'Grep', 'Bash(git log:*)'], readDirs: ['/work/repos/shop__ref/main'] }));
    await e.agent.run(
      request({ stage: 'FIX', allowedTools: ['Read', 'Write'], writeDirs: ['/work/maintain-tmp'], overrides: { source: 'maintain' } }),
    );
    // 이 OS 의 절대 경로 꼴(POSIX 는 //work/…, Windows 는 //c/work/…)
    const [ref, skills, tmp] = ['/work/repos/shop__ref/main', SKILLS, '/work/maintain-tmp'].map((d) => dirRules(d)[0]!);
    expect(ref).toEndWith('/work/repos/shop__ref/main/**');
    expect(e.calls[0]!.options.allowedTools).toEqual([
      'Read(./**)',
      `Read(${ref})`,
      `Read(${skills})`,
      'Grep(./**)',
      `Grep(${ref})`,
      `Grep(${skills})`,
      'Bash(git log:*)',
    ]);
    expect(e.calls[1]!.options.allowedTools).toEqual(['Read(./**)', `Read(${skills})`, `Read(${tmp})`, 'Write(./**)', `Write(${tmp})`]);
  });

  test('범위 지킴 훅: 허용 목록을 쓰는 세션에만 걸린다(PR 리뷰·바로 실행은 없음, 확인 후 실행은 묻는 훅)', async () => {
    const e = engine(ok(), { skillsDir: SKILLS });
    const kinds: { name: string; extra: Parameters<typeof request>[0]; guarded: boolean }[] = [
      { name: '분석', extra: { stage: 'ANALYZE' }, guarded: true },
      { name: '수정', extra: { stage: 'FIX' }, guarded: true },
      { name: '검증 리뷰어', extra: { stage: 'VERIFY' }, guarded: true },
      { name: '질의', extra: { overrides: { source: 'research' } }, guarded: true },
      { name: '플랫폼 관리', extra: { stage: 'FIX', overrides: { source: 'maintain' } }, guarded: true },
      {
        name: '바로 실행',
        extra: { stage: 'FIX', overrides: { source: 'workspace', access: { permission: { mode: 'bypass' } } } },
        guarded: false,
      },
      { name: 'PR 리뷰 단계', extra: { stage: 'REVIEW' }, guarded: false },
    ];
    for (const kind of kinds) {
      await e.agent.run(request({ allowedTools: ['Read', 'Grep'], ...kind.extra }));
    }
    e.calls.forEach((call, i) => {
      expect(call.options.hooks?.PreToolUse?.length ?? 0, kinds[i]!.name).toBe(kinds[i]!.guarded ? 1 : 0);
    });
  });

  test('범위 지킴 훅: 밖의 파일 도구 호출은 거부하고, 안·연 자리·설정에 적은 자리·같은 세션의 넘친 출력은 둔다', async () => {
    const e = engine(ok(), { skillsDir: SKILLS });
    await e.agent.run(
      request({
        stage: 'FIX',
        allowedTools: ['Read', 'Write', 'Read(//opt/docs/**)', 'Bash(npm test:*)'],
        readDirs: ['/work/repos/shop__ref/main'],
      }),
    );
    const hook = e.calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const ask = (tool: string, input: Message, sessionId: string = SESSION) =>
      hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, session_id: sessionId } as never, undefined, {
        signal: new AbortController().signal,
      });
    const denied = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } };
    for (const [tool, input] of [
      ['Read', { file_path: 'src/A.java' }],
      ['Read', { file_path: '/work/repos/shop/src/A.java' }],
      ['Read', { file_path: '/work/repos/shop__ref/main/B.java' }],
      ['Read', { file_path: `${SKILLS}/paper/SKILL.md` }],
      ['Read', { file_path: '/opt/docs/guide.md' }],
      ['Write', { file_path: 'src/A.java', content: '' }],
      ['Bash', { command: 'npm test' }],
    ] as const) {
      expect(await ask(tool, input), `${tool} ${JSON.stringify(input)}`).toEqual({});
    }
    for (const [tool, input] of [
      ['Read', { file_path: '/etc/hosts' }],
      ['Read', { file_path: '~/.zsh_history' }],
      ['Grep', { pattern: 'token', path: '/work' }],
      ['Glob', { pattern: '/work/**/*.pem' }],
      ['Write', { file_path: '/work/repos/shop__ref/main/B.java', content: '' }],
      ['Write', { file_path: '/opt/docs/guide.md', content: '' }],
    ] as const) {
      expect(await ask(tool, input), `${tool} ${JSON.stringify(input)}`).toMatchObject(denied);
    }
    // 같은 세션(또는 훅이 알려 준 포크 세션)의 넘친 출력 파일은 둔다
    const saved = (sid: string) => ({
      file_path: join(homedir(), '.claude', 'projects', '-work-repos-shop', sid, 'tool-results', 'b1.txt'),
    });
    expect(await ask('Read', saved(SESSION))).toEqual({});
    const fork = '99999999-2222-4333-8444-555555555555';
    expect(await ask('Read', saved(fork), fork)).toEqual({});
    expect(await ask('Read', saved(fork))).toMatchObject(denied);
  });

  test('넘친 출력의 설정 폴더는 세션 환경을 따른다(CLAUDE_CONFIG_DIR, 없으면 세션의 HOME)', async () => {
    const e = engine([ok(), ok()], { osEnv: { PATH: '/bin', HOME: '/home/session-user' } });
    await e.agent.run(request());
    const hook = e.calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const ask = (file_path: string) =>
      hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path }, session_id: SESSION } as never, undefined, {
        signal: new AbortController().signal,
      });
    expect(await ask(`/home/session-user/.claude/projects/-x/${SESSION}/tool-results/a.txt`)).toEqual({});
    const withConfig = engine(ok(), { osEnv: { PATH: '/bin', HOME: '/home/session-user', CLAUDE_CONFIG_DIR: '/cfg/claude' } });
    await withConfig.agent.run(request());
    const hook2 = withConfig.calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const ask2 = (file_path: string) =>
      hook2({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path }, session_id: SESSION } as never, undefined, {
        signal: new AbortController().signal,
      });
    expect(await ask2(`/cfg/claude/projects/-x/${SESSION}/tool-results/a.txt`)).toEqual({});
    expect(await ask2(`/home/session-user/.claude/projects/-x/${SESSION}/tool-results/a.txt`)).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
  });

  test('「확인 후 실행」: 밖의 자리 안의 읽기는 묻지 않고, 그 밖은 묻는다', async () => {
    let options!: Options;
    const e = engine(
      async function* (call) {
        options = call.options;
        const child = call.spawn();
        yield init();
        yield result();
        child.exit(0);
      },
      { skillsDir: SKILLS },
    );
    const asked: string[] = [];
    await e.agent.run(
      request({
        stage: 'FIX',
        allowedTools: ['Read', 'Grep'],
        overrides: {
          source: 'workspace',
          access: { permission: { mode: 'ask', decide: async (tool) => (asked.push(tool), { allow: false }) } },
        },
      }),
    );
    const context = { signal: new AbortController().signal, toolUseID: 'toolu_1' };
    const can = (tool: string, input: Message) => options.canUseTool!(tool, input, context as never);
    expect(await can('Read', { file_path: `${SKILLS}/paper/SKILL.md` })).toMatchObject({ behavior: 'allow' });
    expect(asked).toEqual([]);
    expect(await can('Read', { file_path: '/data/work/research-attach/1/1.png' })).toMatchObject({ behavior: 'deny' });
    expect(asked).toEqual(['Read']);
    // 이 세션의 넘친 출력 파일은 묻지 않는다(Claude 설정 폴더는 세션 환경의 CLAUDE_CONFIG_DIR, 없으면 ~/.claude)
    const saved = join(homedir(), '.claude', 'projects', '-work-repos-shop', SESSION, 'tool-results', 'b1.txt');
    expect(await can('Read', { file_path: saved })).toMatchObject({ behavior: 'allow' });
    expect(asked).toEqual(['Read']);
  });
});

// ── 확인 후 실행 ─────────────────────────────

describe('작업 공간 「확인 후 실행」', () => {
  const asked: { tool: string; input: Message; toolUseId: string }[] = [];
  /** 실행에 쓰인 options 를 받아 콜백을 직접 불러 본다. */
  async function gate(decide: (tool: string) => Promise<{ allow: boolean; message?: string | null }>) {
    let options!: Options;
    const e = engine(
      async function* (call) {
        options = call.options;
        const child = call.spawn();
        yield init();
        yield result();
        child.exit(0);
      },
      { mcpFor: () => ({ servers: { db: { command: 'db-mcp' } }, tools: ['mcp__db'], env: {}, usageHint: 'MCP: db.' }) },
    );
    asked.length = 0;
    await e.agent.run(
      request({
        stage: 'FIX',
        allowedTools: ['Read', 'Grep', 'Glob', 'LS', 'Bash(git log:*)'],
        overrides: {
          source: 'workspace',
          access: {
            mcpServers: ['db'],
            permission: {
              mode: 'ask',
              decide: (tool, input, context) => {
                asked.push({ tool, input, toolUseId: context.toolUseId });
                return decide(tool);
              },
            },
          },
        },
      }),
    );
    const context = { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'r1' };
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    return {
      options,
      can: (tool: string, input: Message) => options.canUseTool!(tool, input, context as never),
      hook: (tool: string, input: Message = {}) =>
        hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as never, undefined, { signal: context.signal }),
    };
  }

  test('권한 방식은 default 이고, 허용 목록을 비운다(MCP 도구도 묻는다)', async () => {
    const g = await gate(async () => ({ allow: true }));
    expect(g.options.permissionMode).toBe('default');
    // MCP 서버는 실리지만 그 도구는 허용 목록에 없다
    expect(g.options.mcpServers).toEqual({ db: { command: 'db-mcp' } } as never);
    expect(g.options.allowedTools).toEqual([]);
    expect(g.options.allowDangerouslySkipPermissions).toBeUndefined();
    // 금지 목록은 확인보다 먼저다
    expect(g.options.disallowedTools).toEqual(expect.arrayContaining(['Bash(curl:*)', 'Read(**/.env)']));
  });

  test('훅: 작업 폴더 안의 읽기 밖의 호출을 확인으로 보낸다(읽기 전용 셸 명령·모르는 도구 포함)', async () => {
    const g = await gate(async () => ({ allow: true }));
    const inside: [string, Message][] = [
      ['Read', { file_path: 'src/A.java' }],
      ['Read', { file_path: '/work/repos/shop/src/A.java' }],
      ['Grep', { pattern: 'x' }],
      ['Glob', { pattern: '**/*.java' }],
      ['LS', { path: 'src' }],
    ];
    for (const [tool, input] of inside) {
      expect(await g.hook(tool, input)).toEqual({});
    }
    // 작업 폴더 밖을 읽는 호출은 묻는다(3.8.2 전에는 이름만 보고 묻지 않았다)
    const outside: [string, Message][] = [
      ['Read', { file_path: '/etc/hosts' }],
      ['Read', { file_path: '../other/.env.local' }],
      ['Read', { file_path: '~/.zsh_history' }],
      ['Read', {}],
      ['Grep', { pattern: 'token', path: '/Users' }],
      ['Glob', { pattern: '/Users/**/*.pem' }],
      ['LS', { path: '..' }],
    ];
    for (const [tool, input] of outside) {
      expect(await g.hook(tool, input)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
    }
    for (const tool of ['Bash', 'Monitor', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Workflow', 'mcp__db__query', 'NewToolNobodyKnows']) {
      expect(await g.hook(tool)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
    }
  });

  test('훅: 세션 안에서만 도는 도구(할 일 목록·도구 찾기·서브 에이전트)는 묻게 만들지 않는다', async () => {
    const g = await gate(async () => ({ allow: true }));
    for (const tool of ['TodoWrite', 'TaskUpdate', 'ToolSearch', 'Agent', 'Task', 'TaskStop']) {
      expect(await g.hook(tool)).toEqual({});
    }
    // 그래도 Claude Code 가 권한을 물어 오면 사용자에게 묻는다(바로 허용하지 않는다)
    expect(await g.can('TodoWrite', { todos: [] })).toEqual({ behavior: 'allow', updatedInput: { todos: [] } });
    expect(asked.map((a) => a.tool)).toEqual(['TodoWrite']);
  });

  test('답을 기다리는 동안은 무응답 상한을 세지 않는다', async () => {
    const answer = Promise.withResolvers<{ allow: boolean }>();
    const e = engine(
      async function* (call) {
        const child = call.spawn();
        yield init();
        // 무응답 상한(30ms)보다 오래 걸리는 확인
        const context = { signal: new AbortController().signal, toolUseID: 'toolu_1' };
        const decision = await call.options.canUseTool!('Bash', { command: 'make' }, context as never);
        yield text((decision as { behavior: string }).behavior);
        yield result();
        child.exit(0);
      },
      { config: { ...CONFIG, idleTimeoutMs: 30 } },
    );
    setTimeout(() => answer.resolve({ allow: true }), 120);
    const r = await e.agent.run(
      request({ stage: 'FIX', overrides: { source: 'workspace', access: { permission: { mode: 'ask', decide: () => answer.promise } } } }),
    );
    expect(r.error).toBe(false);
    expect(e.killed).toEqual([]);
  });

  test('콜백: 작업 폴더 안의 읽기는 바로 허용, 나머지는 사용자에게 묻고 입력을 그대로 돌려준다', async () => {
    const g = await gate(async () => ({ allow: true }));
    expect(await g.can('Read', { file_path: 'a' })).toEqual({ behavior: 'allow', updatedInput: { file_path: 'a' } });
    expect(asked).toEqual([]);
    // 밖의 파일은 읽기 도구여도 묻는다
    expect(await g.can('Read', { file_path: '/etc/hosts' })).toEqual({ behavior: 'allow', updatedInput: { file_path: '/etc/hosts' } });
    expect(asked).toEqual([{ tool: 'Read', input: { file_path: '/etc/hosts' }, toolUseId: 'toolu_1' }]);
    asked.length = 0;
    expect(await g.can('Bash', { command: 'git log -1' })).toEqual({ behavior: 'allow', updatedInput: { command: 'git log -1' } });
    // 범위 규칙(`Bash(git log:*)`)은 묻지 않는 목록이 아니다
    expect(asked).toEqual([{ tool: 'Bash', input: { command: 'git log -1' }, toolUseId: 'toolu_1' }]);
  });

  test('콜백: 거부 사유가 세션에 전달된다', async () => {
    const withReason = await gate(async () => ({ allow: false, message: '지금은 안 됩니다' }));
    expect(await withReason.can('Write', {})).toEqual({ behavior: 'deny', message: '사용자가 허용하지 않았습니다: 지금은 안 됩니다' });
    const bare = await gate(async () => ({ allow: false }));
    expect(await bare.can('Write', {})).toEqual({ behavior: 'deny', message: '사용자가 이 작업을 허용하지 않았습니다.' });
  });

  test('콜백: 확인을 받다 실패하면 실행하지 않는다', async () => {
    const g = await gate(async () => {
      throw new Error('창구가 닫혔습니다');
    });
    expect(await g.can('Bash', { command: 'rm -rf x' })).toEqual({
      behavior: 'deny',
      message: '확인을 받지 못해 실행하지 않았습니다: 창구가 닫혔습니다',
    });
  });
});

// ── 스트림 ─────────────────────────────

describe('활동 이벤트', () => {
  test('도구 호출·글·결과를 화면 글로 바꾸고 도구 호출을 센다', async () => {
    const events: [string, string, string | null][] = [];
    const e = engine(
      ok(
        text('  파일을 봅니다.\n둘째 줄  '),
        toolUse('t1', 'Read', { file_path: '/work/repos/shop/src/A.java' }),
        toolResult('t1', '파일 내용'),
        toolUse('t2', 'Bash', { command: 'gradlew test' }),
        toolResult('t2', [{ type: 'text', text: 'BUILD SUCCESSFUL\n2 tests\n3\n4' }]),
        toolUse('t3', 'Bash', { command: 'true' }),
        toolResult('t3', ''),
        toolUse('t4', 'Edit', { file_path: 'src/B.java' }),
        toolResult('t4', '첫 줄\n둘째 줄\n셋째 줄', true),
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: '생각' },
              { type: 'text', text: '   ' },
            ],
          },
        },
        { type: 'system', subtype: 'thinking_tokens' },
      ),
    );
    const r = await e.agent.run(request({ listener: (kind, message, detail) => events.push([kind, message, detail]) }));
    expect(r.toolCalls).toBe(4);
    expect(events).toEqual([
      ['TEXT', '파일을 봅니다. 둘째 줄', '파일을 봅니다.\n둘째 줄'],
      ['TOOL', 'Read src/A.java', null],
      // 오류가 아닌 Read 결과는 이벤트를 내지 않는다
      ['TOOL', 'Bash gradlew test', null],
      ['TOOL_RESULT', '↳ BUILD SUCCESSFUL | 2 tests | 3', 'BUILD SUCCESSFUL\n2 tests\n3\n4\n'],
      ['TOOL', 'Bash true', null],
      ['TOOL_RESULT', '↳ (출력 없음)', ''],
      ['TOOL', 'Edit src/B.java', null],
      ['TOOL_RESULT', '⚠ Edit 오류: 첫 줄 | 둘째 줄', '첫 줄\n둘째 줄\n셋째 줄'],
    ]);
  });

  test('서브 에이전트의 시작과 완료 글(화면이 짝짓는다)', async () => {
    const events: string[] = [];
    let now = 1_000_000;
    const e = engine(
      async function* (call) {
        const child = call.spawn();
        yield toolUse('a1', 'Agent', { description: '테스트 찾기', prompt: '…' });
        now += 12_400;
        yield toolResult('a1', '찾음');
        yield toolUse('a2', 'Task', { description: '빌드' });
        now += 3_000;
        yield toolResult('a2', '실패', true);
        yield result();
        child.exit(0);
      },
      { now: () => now },
    );
    await e.agent.run(request({ listener: (_kind, message) => events.push(message) }));
    expect(events).toEqual(['Agent 테스트 찾기', '↳ Agent 완료 (테스트 찾기) · 12s', 'Task 빌드', '⚠ Task 완료 (빌드) · 3s · 오류']);
  });

  test('받는 쪽이 예외를 던져도 실행은 끝까지 간다', async () => {
    const e = engine(ok(text('하나'), toolUse('t1', 'Bash', { command: 'ls' }), toolResult('t1', 'a')));
    const r = await e.agent.run(
      request({
        listener: () => {
          throw new Error('화면이 닫혔다');
        },
      }),
    );
    expect(r).toMatchObject({ error: false, toolCalls: 1 });
  });

  test('모르는 모양의 메시지는 건너뛴다', async () => {
    const e = engine(
      ok(
        { type: 'assistant' },
        { type: 'user', message: { content: 'plain' } },
        { nothing: true },
        { type: 'assistant', message: { content: [null, 3] } },
      ),
    );
    expect((await e.agent.run(request())).error).toBe(false);
  });
});

// ── 결과와 기록 ─────────────────────────────

describe('결과와 사용량 기록', () => {
  test('토큰 수를 실행마다 한 줄 남긴다', async () => {
    const e = engine(ok());
    const r = await e.agent.run(request({ stage: 'FIX' }));
    expect(r).toMatchObject({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreateTokens: 40, costUsd: 0.01 });
    expect(e.rows()).toHaveLength(1);
    expect(e.rows()[0]).toMatchObject({
      source: 'agent',
      stage: 'FIX',
      model: 'sonnet',
      ref: 'shop',
      inputTokens: 10,
      outputTokens: 20,
      cacheRead: 30,
      cacheCreate: 40,
      limitHit: false,
    });
  });

  test('실행마다 오는 구독 한도 정보를 넘긴다', async () => {
    const e = engine(ok(rate('allowed', RESETS_AT)));
    await e.agent.run(request());
    expect(e.usage.plan()?.info).toMatchObject({ status: 'allowed', resetsAt: RESETS_AT });
    expect(e.usage.isLimited()).toBe(false);
  });

  test('턴 상한 같은 오류 종료는 예외가 아니라 오류 결과다(SDK 가 뒤이어 던지는 예외는 무시)', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield init();
      yield result({
        subtype: 'error_max_turns',
        is_error: true,
        result: undefined,
        errors: ['Reached maximum number of turns (80)'],
        num_turns: 80,
      });
      child.exit(1);
      throw new Error('Claude Code returned an error result: Reached maximum number of turns (80)');
    });
    const r = await e.agent.run(request());
    expect(r).toMatchObject({ error: true, turns: 80, text: '(오류) error_max_turns Reached maximum number of turns (80)' });
    // 오류 결과도 토큰은 기록한다
    expect(e.rows()).toHaveLength(1);
    expect(e.agent.health()).toMatchObject({
      status: 'down',
      summary: '최근 호출 실패: AgentError: (오류) error_max_turns Reached maximum number of turns (80)',
    });
  });

  test('끝난 뒤 남은 자손을 정리한다(세션을 띄운 시각을 함께 넘긴다)', async () => {
    const startedAt: number[] = [];
    const before = Date.now();
    const e = engine(ok(), { killOrphansOf: async (_pid, at) => void startedAt.push(at) });
    await e.agent.run(request());
    expect(startedAt).toHaveLength(1);
    expect(startedAt[0]).toBeGreaterThanOrEqual(before);
    expect(startedAt[0]).toBeLessThanOrEqual(Date.now());
    expect(e.killed).toEqual([]);
  });
});

// ── 실패 ─────────────────────────────

describe('결과 없이 끝난 실행', () => {
  test('종료 코드와 stderr 를 오류 글에 싣는다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      child.stderr.write('Error: Session ID abc is already in use.\n');
      await wait(5);
      child.exit(1);
      throw new Error('Claude Code process exited with code 1');
      yield init();
    });
    const error = await e.agent.run(request()).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(AgentError);
    expect((error as Error).message).toBe('claude(agent) 실패 (exit=1): Error: Session ID abc is already in use. / 마지막 출력: ');
    expect(e.rows()).toHaveLength(0);
    expect(e.agent.health().status).toBe('down');
  });

  test('이어 쓸 세션이 없으면 부르는 쪽이 알아보는 글로 던진다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      child.stderr.write(`No conversation found with session ID: ${SESSION}\n`);
      yield result({
        subtype: 'error_during_execution',
        is_error: true,
        result: undefined,
        num_turns: 0,
        errors: [`No conversation found with session ID: ${SESSION}`],
      });
      child.exit(1);
      throw new Error(`Claude Code returned an error result: No conversation found with session ID: ${SESSION}`);
    });
    const error = (await e.agent.run(request({ resume: true })).catch((x: unknown) => x)) as Error;
    expect(error).toBeInstanceOf(AgentError);
    expect(error.message).toStartWith(`claude(agent) 실패 (exit=1): No conversation found with session ID: ${SESSION}`);
    // 작업 공간·플랫폼 관리가 이 글로 판별해 새 세션으로 다시 실행한다
    expect(error.message.toLowerCase()).toContain('no conversation found');
    expect(e.rows()).toHaveLength(0);
  });

  test('이어 쓸 세션이 없을 때 stderr 에 다른 글이 있어도 알아보는 글이 빠지지 않는다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      child.stderr.write('[hook] 사용자 훅의 경고\n');
      yield result({
        subtype: 'error_during_execution',
        is_error: true,
        result: undefined,
        num_turns: 0,
        errors: [`No conversation found with session ID: ${SESSION}`],
      });
      child.exit(1);
      throw new Error('Claude Code returned an error result');
    });
    const error = (await e.agent.run(request({ resume: true })).catch((x: unknown) => x)) as Error;
    expect(error).toBeInstanceOf(AgentError);
    expect(error.message).toStartWith(
      `claude(agent) 실패 (exit=1): No conversation found with session ID: ${SESSION} / [hook] 사용자 훅의 경고`,
    );
  });

  test('0 으로 끝났는데 결과가 없다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield init();
      child.exit(0);
    });
    const error = (await e.agent.run(request()).catch((x: unknown) => x)) as Error;
    expect(error.message).toStartWith('claude(agent) result 이벤트 없음:  / 마지막 출력: {"type":"system","subtype":"init"');
  });

  test('Claude Code 를 띄우지 못했다', async () => {
    const e = engine(async function* (call) {
      call.spawn(null);
      throw new Error('Failed to spawn Claude Code process: spawn /fake/claude ENOENT');
      yield init();
    });
    const error = (await e.agent.run(request()).catch((x: unknown) => x)) as Error;
    expect(error.message).toBe('claude(agent) 실행 실패: Failed to spawn Claude Code process: spawn /fake/claude ENOENT');
    expect(e.killed).toEqual([]);
    expect(e.orphansOf).toEqual([]);
  });
});

// ── 상한 ─────────────────────────────

describe('실행 시간·무응답 상한', () => {
  const hang: Script = async function* (call) {
    call.spawn();
    yield init();
    yield toolUse('t1', 'Bash', { command: 'sleep 9999' });
    await call.untilAborted();
  };

  test('실행 시간 상한을 넘기면 프로세스 트리를 죽이고 알린다', async () => {
    const e = engine(hang);
    const error = await e.agent.run(request({ overrides: { timeoutMs: 30 } })).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(AgentTimeoutError);
    expect(error).toMatchObject({ idle: false, limitMs: 30, toolCalls: 1 });
    expect((error as Error).message).toBe('claude(agent) 타임아웃 (0분 상한, 도구 호출 1회 후)');
    expect(e.killed).toEqual([e.children[0]!.pid!]);
    // 상한 초과는 연동의 실패로 센다
    expect(e.agent.health().status).toBe('down');
    expect(e.rows()).toHaveLength(0);
  });

  test('출력이 없는 채로 무응답 상한을 넘기면 그때 잰 시간으로 알린다', async () => {
    const e = engine(hang, { config: { ...CONFIG, idleTimeoutMs: 30 } });
    const error = await e.agent.run(request()).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(AgentTimeoutError);
    expect(error).toMatchObject({ idle: true, toolCalls: 1 });
    const limitMs = (error as AgentTimeoutError).limitMs;
    expect(limitMs).toBeGreaterThanOrEqual(30);
    expect(limitMs).toBeLessThan(1000);
    expect((error as Error).message).toContain('무응답 0분 — 멈춘 것으로 보고 중단 (도구 호출 1회');
    expect(e.killed).toEqual([e.children[0]!.pid!]);
  });

  test('메시지가 계속 오면 무응답이 아니다', async () => {
    const e = engine(
      async function* (call) {
        const child = call.spawn();
        for (let i = 0; i < 8; i++) {
          await wait(12);
          yield { type: 'system', subtype: 'thinking_tokens' };
        }
        yield result();
        child.exit(0);
      },
      { config: { ...CONFIG, idleTimeoutMs: 40 } },
    );
    expect((await e.agent.run(request())).error).toBe(false);
  });

  test('무응답 상한 0 은 끔', async () => {
    const e = engine(
      async function* (call) {
        const child = call.spawn();
        await wait(40);
        yield result();
        child.exit(0);
      },
      { config: { ...CONFIG, idleTimeoutMs: 0 } },
    );
    expect((await e.agent.run(request())).error).toBe(false);
  });

  test('결과를 받은 뒤에는 상한을 세지 않는다: 늦게 끝나는 프로세스 때문에 끝난 작업을 버리지 않는다', async () => {
    const e = engine(
      async function* (call) {
        const child = call.spawn();
        yield init();
        yield result();
        // 종료 훅이나 남은 백그라운드 작업으로 프로세스가 상한을 넘겨 끝난다
        await wait(60);
        child.exit(0);
      },
      { timing: { tickMs: 5, killGraceMs: 40, stopGraceMs: 60, resultGraceMs: 5_000 } },
    );
    const r = await e.agent.run(request({ overrides: { timeoutMs: 15 } }));
    expect(r).toMatchObject({ error: false, text: '끝났습니다.' });
    expect(e.rows()).toHaveLength(1);
    expect(e.killed).toEqual([]);
  });

  test('결과를 받았는데 프로세스가 끝나지 않으면 정리하고 결과를 돌려준다', async () => {
    const e = engine(async function* (call) {
      call.spawn();
      yield init();
      yield result();
      await call.untilAborted();
    });
    const r = await e.agent.run(request());
    expect(r).toMatchObject({ error: false, text: '끝났습니다.' });
    expect(e.killed).toEqual([e.children[0]!.pid!]);
    expect(e.agent.health().status).toBe('ok');
  });

  test('죽여도 스트림이 끝나지 않으면 기다리지 않고 끝낸다', async () => {
    const e = engine(async function* (call) {
      call.spawn();
      yield init();
      await new Promise(() => undefined);
    });
    const error = await e.agent.run(request({ overrides: { timeoutMs: 20 } })).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(AgentTimeoutError);
  });
});

// ── 중단 ─────────────────────────────

describe('중단', () => {
  test('실행 중이 아닌 세션은 false', () => {
    const e = engine(ok());
    expect(e.agent.kill(SESSION)).toBe(false);
    expect(e.agent.runInfo(SESSION)).toBeNull();
    expect(e.agent.runInfo(null)).toBeNull();
  });

  test('먼저 부드럽게 멈춘다: 그때까지의 토큰이 든 결과가 오고, 실패로 세지 않는다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield init();
      yield toolUse('t1', 'Bash', { command: 'gradlew build' });
      await call.interrupted;
      yield result({ subtype: 'error_during_execution', is_error: true, result: undefined, errors: [], num_turns: 3 });
      child.exit(1);
      throw new Error('Claude Code returned an error result');
    });
    const running = e.agent.run(request({ stage: 'FIX' }));
    await wait(15);
    expect(e.agent.runInfo(SESSION)).toMatchObject({ model: 'sonnet', effort: 'high', stage: 'FIX' });
    expect(e.agent.health()).toMatchObject({ status: 'ok', summary: '세션 1개 실행 중' });
    expect(e.agent.kill(SESSION)).toBe(true);
    const r = await running;
    expect(r).toMatchObject({ error: true, turns: 3, toolCalls: 1 });
    expect(e.rows()).toHaveLength(1);
    expect(e.killed).toEqual([]);
    // 사용자가 끊은 실행은 성공도 실패도 아니다
    expect(e.agent.health()).toMatchObject({ status: 'ok', summary: '대기(아직 실행 없음)' });
    expect(e.agent.runInfo(SESSION)).toBeNull();
  });

  test('제때 멈추지 않으면 프로세스 트리를 죽인다', async () => {
    const e = engine(async function* (call) {
      call.spawn();
      yield init();
      await call.untilAborted();
    });
    const running = e.agent.run(request());
    await wait(15);
    expect(e.agent.kill(SESSION)).toBe(true);
    const error = (await running.catch((x: unknown) => x)) as Error;
    expect(error).toBeInstanceOf(AgentError);
    expect(error).not.toBeInstanceOf(AgentTimeoutError);
    expect(error.message).toStartWith(`claude(agent) 실패 (exit=SIGKILL): ${ABORTED}`);
    expect(e.killed).toEqual([e.children[0]!.pid!]);
    expect(e.agent.health().status).toBe('ok');
  });

  test('프로세스가 뜨기 전에 끊어도 멈춘다', async () => {
    const e = engine(async function* (call) {
      await call.untilAborted();
      yield init();
    });
    const running = e.agent.run(request());
    expect(e.agent.kill(SESSION)).toBe(true);
    const error = (await running.catch((x: unknown) => x)) as Error;
    expect(error.message).toBe(`claude(agent) 실행 실패: ${ABORTED}`);
    expect(e.agent.health().status).toBe('ok');
    expect(e.agent.kill(SESSION)).toBe(false);
  });

  test('같은 세션을 겹쳐 실행하지 않는다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      await wait(20);
      yield result();
      child.exit(0);
    });
    const first = e.agent.run(request());
    await expect(e.agent.run(request())).rejects.toThrow('같은 세션의 실행이 아직 끝나지 않았습니다');
    expect((await first).error).toBe(false);
    // 끝난 뒤에는 다시 실행할 수 있다
    expect((await e.agent.run(request({ resume: true }))).error).toBe(false);
  });
});

// ── 한도 ─────────────────────────────

describe('사용량 한도', () => {
  test('한도 안내 글과 빈 결과: 리셋 시각을 읽어 한도 오류로 던지고, 실패로 세지 않는다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield text("You've hit your session limit · resets 2:20pm (Asia/Seoul)");
      yield result({ result: '', num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } });
      child.exit(0);
    });
    const error = (await e.agent.run(request()).catch((x: unknown) => x)) as UsageLimitError;
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error.message).toContain("도구 호출 0회 후): You've hit your session limit · resets 2:20pm (Asia/Seoul)");
    // 서울 14:20 = UTC 05:20
    expect(error.until.toISOString()).toEndWith('T05:20:00.000Z');
    expect(error.until.getTime()).toBeGreaterThan(Date.now());
    expect(e.usage.isLimited()).toBe(true);
    expect(e.usage.limit()?.until).toEqual(error.until);
    // 한도 예외를 던질 때도 기록이 먼저다
    expect(e.rows()[0]).toMatchObject({ limitHit: true });
    expect(e.agent.health().status).toBe('ok');
  });

  test('한도 이벤트의 거부: 이벤트가 알려 준 리셋 시각을 쓴다', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield rate('rejected', resetsAt);
      yield text('한도에 도달했습니다.', 'rate_limit');
      yield result({ is_error: true, result: '한도에 도달했습니다.', num_turns: 1 });
      child.exit(1);
      throw new Error('Claude Code returned an error result');
    });
    const error = (await e.agent.run(request()).catch((x: unknown) => x)) as UsageLimitError;
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error.until.getTime()).toBe(resetsAt * 1000);
    expect(error.message).toContain('한도에 도달했습니다.');
  });

  test('리셋 시각을 알 수 없으면 30분 뒤로 본다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield text('막혔습니다', 'rate_limit');
      yield result({ result: '', num_turns: 0 });
      child.exit(0);
    });
    const before = Date.now();
    const error = (await e.agent.run(request()).catch((x: unknown) => x)) as UsageLimitError;
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error.until.getTime() - before).toBeGreaterThanOrEqual(30 * 60_000 - 5);
    expect(error.until.getTime() - before).toBeLessThan(31 * 60_000);
  });

  test('한도 신호가 있어도 정상으로 끝났으면 결과를 돌려준다(기록에만 남긴다)', async () => {
    const e = engine(ok(rate('rejected', RESETS_AT)));
    const r = await e.agent.run(request());
    expect(r.error).toBe(false);
    expect(e.rows()[0]).toMatchObject({ limitHit: true });
    expect(e.usage.isLimited()).toBe(false);
  });

  test('글에 rate limit 이라는 말이 있는 것만으로는 한도가 아니다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield text('이 저장소의 rate limit 미들웨어가 rate limited 응답을 냅니다.');
      yield result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] });
      child.exit(1);
    });
    const r = await e.agent.run(request());
    expect(r.error).toBe(true);
    expect(e.rows()[0]).toMatchObject({ limitHit: false });
  });

  test('추가 사용량으로 계속 쓰는 중의 거부 이벤트는 한도가 아니다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: RESETS_AT, isUsingOverage: true, overageStatus: 'allowed' },
      };
      yield text('계속 작업합니다.');
      yield result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] });
      child.exit(1);
    });
    const r = await e.agent.run(request());
    expect(r.error).toBe(true);
    expect(e.rows()[0]).toMatchObject({ limitHit: false });
    expect(e.usage.isLimited()).toBe(false);
  });

  test('거부 뒤에 허용 이벤트가 오면 한도가 풀린 것이다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield rate('rejected', RESETS_AT);
      yield rate('allowed', RESETS_AT);
      yield result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] });
      child.exit(1);
    });
    expect((await e.agent.run(request())).error).toBe(true);
    expect(e.rows()[0]).toMatchObject({ limitHit: false });
  });

  test('한도 문구가 나온 뒤에도 실행이 이어졌으면 한도가 아니다(대상 코드를 설명한 글)', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield text('이 API 는 쿼터를 넘으면 "You have reached your request limit" 오류를 던집니다.');
      yield toolUse('t1', 'Read', { file_path: '/work/repos/shop/Quota.java' });
      yield toolResult('t1', 'class Quota {}');
      yield text('쿼터 계산을 더 살펴봅니다.');
      yield result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] });
      child.exit(1);
    });
    const r = await e.agent.run(request());
    expect(r.error).toBe(true);
    expect(e.rows()[0]).toMatchObject({ limitHit: false });
    expect(e.usage.isLimited()).toBe(false);
  });

  test('서브 에이전트 안의 글에 든 한도 문구는 보지 않는다', async () => {
    const e = engine(async function* (call) {
      const child = call.spawn();
      yield { ...text('usage limit reached'), parent_tool_use_id: 't9' };
      yield result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] });
      child.exit(1);
    });
    expect((await e.agent.run(request())).error).toBe(true);
    expect(e.rows()[0]).toMatchObject({ limitHit: false });
  });
});

// ── 모델 대체 ─────────────────────────────

describe('모델을 쓸 수 없을 때', () => {
  const MODEL_ERROR = "There's an issue with the selected model (fable). It may not exist or you may not have access to it.";
  const refused: Script = async function* (call) {
    const child = call.spawn();
    yield init();
    yield text(MODEL_ERROR, 'model_not_found');
    yield result({ is_error: true, result: MODEL_ERROR, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 } });
    child.exit(1);
    throw new Error(`Claude Code returned an error result: ${MODEL_ERROR}`);
  };

  test('같은 세션을 이어 opus 로 한 번 더 실행한다', async () => {
    const events: [string, string, string | null][] = [];
    const e = engine([refused, ok()]);
    e.settings.set('agent_dev_model', 'fable');
    const r = await e.agent.run(
      request({ stage: 'FIX', listener: (kind, message, detail) => kind === 'ERROR' && events.push([kind, message, detail]) }),
    );
    expect(r).toMatchObject({ error: false, text: '끝났습니다.' });
    expect(events).toEqual([['ERROR', "⚠ 모델 'fable' 사용 불가(권한 없음 또는 미지원) → 'opus' 로 대체 실행", MODEL_ERROR]]);
    expect(e.calls).toHaveLength(2);
    expect(e.calls[0]!.options).toMatchObject({ model: 'fable', sessionId: SESSION });
    // 같은 id 로 새로 시작하면 "already in use" 로 거부된다 → 이어서
    expect(e.calls[1]!.options).toMatchObject({ model: 'opus', resume: SESSION, effort: 'high' });
    expect(e.calls[1]!.options.sessionId).toBeUndefined();
    expect(e.calls[1]!.prompt).toBe('고쳐 줘');
    // 거부된 모델 한 줄 + 대체 모델 한 줄
    expect(e.rows().map((row) => row.model)).toEqual(['fable', 'opus']);
    expect(e.agent.health().status).toBe('ok');
  });

  test('opus 가 거부되면 다시 실행하지 않는다', async () => {
    const e = engine([refused, ok()]);
    const r = await e.agent.run(request({ overrides: { model: 'Opus' } }));
    expect(r.error).toBe(true);
    expect(e.calls).toHaveLength(1);
  });

  test('대체 실행 전에 끊으면 다시 띄우지 않는다', async () => {
    const e = engine([refused, ok()]);
    e.settings.set('agent_design_model', 'fable');
    const error = (await e.agent
      .run(request({ listener: (kind) => kind === 'ERROR' && e.agent.kill(SESSION) }))
      .catch((x: unknown) => x)) as Error;
    expect(error).toBeInstanceOf(AgentError);
    expect(error.message).toContain('시작하기 전에 중단을 요청받았습니다');
    expect(e.calls).toHaveLength(1);
  });

  test('서브 에이전트의 모델 오류로는 본 실행을 다시 돌리지 않는다', async () => {
    const e = engine([
      async function* (call) {
        const child = call.spawn();
        yield init();
        yield { ...text(MODEL_ERROR, 'model_not_found'), parent_tool_use_id: 't1' };
        yield text('서브 에이전트 없이 계속합니다.');
        yield result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] });
        child.exit(1);
      },
      ok(),
    ]);
    e.settings.set('agent_dev_model', 'sonnet');
    const r = await e.agent.run(request({ stage: 'FIX' }));
    expect(r.error).toBe(true);
    expect(e.calls).toHaveLength(1);
  });

  test('모델 오류 글 판별', () => {
    expect(isModelUnavailable(MODEL_ERROR)).toBe(true);
    expect(isModelUnavailable('[claude-code:unrecognized_model] {"model":"x"}')).toBe(true);
    expect(isModelUnavailable('모델을 바꿨습니다')).toBe(false);
  });
});

// ── 상태 ─────────────────────────────

describe('연동 상태', () => {
  test('실행 전·후의 요약과 부가 정보', async () => {
    const e = engine(ok());
    expect(e.agent.provider).toBe('claude-agent-sdk');
    expect(e.agent.health()).toEqual({
      provider: 'claude-agent-sdk',
      status: 'ok',
      summary: '대기(아직 실행 없음)',
      // expectedCliVersion: 이 SDK 가 짝으로 삼는 Claude Code 버전(설치 점검의 PR 리뷰 항목이 실제 버전과 견준다)
      details: { cli: '/fake/claude', running: 0, sdk: SDK_VERSION, expectedCliVersion: expectedClaudeCodeVersion() },
    });
    await e.agent.run(request());
    const h = e.agent.health();
    expect(h).toMatchObject({ status: 'ok', summary: '대기(최근 실행 정상)' });
    expect(Object.keys(h.details)).toEqual(['lastOkAt', 'lastElapsedMs', 'cli', 'running', 'sdk', 'expectedCliVersion', 'cliVersion']);
    // 실제로 실행된 Claude Code 의 버전
    expect(h.details.cliVersion).toBe('2.1.336');
  });

  test('토큰 없는 확인(--version)이 답한 버전도 부가 정보에 남는다(세션을 돌리기 전에도 안다)', async () => {
    // 이 런타임(bun)을 버전을 답하는 실행 파일로 쓴다
    const e = engine(ok(), { executable: () => process.execPath });
    expect(e.agent.health().details.cliVersion).toBeUndefined();
    expect((await e.agent.selfTest()).ok).toBe(true);
    expect(e.agent.health().details.cliVersion).toBe(Bun.version);
    // 실행하지 못하면 앞 값을 둔다
    const missing = engine(ok(), { executable: () => '/no/such/claude-binary' });
    expect((await missing.agent.selfTest()).ok).toBe(false);
    expect(missing.agent.health().details.cliVersion).toBeUndefined();
  });

  test('SDK 버전은 정확한 번호로 고정하고, 짝이 되는 Claude Code 버전을 내놓는다', async () => {
    expect(SDK_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    const installed = (await Bun.file(new URL('../node_modules/@anthropic-ai/claude-agent-sdk/package.json', import.meta.url)).json()) as {
      version: string;
    };
    expect(installed.version).toBe(SDK_VERSION);
    expect(expectedClaudeCodeVersion('0.3.336')).toBe('2.1.336');
    expect(expectedClaudeCodeVersion('1.0.0')).toBeNull();
    expect(expectedClaudeCodeVersion()).toMatch(/^2\.1\.\d+$/);
  });
});
