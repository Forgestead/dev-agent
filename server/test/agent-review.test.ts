import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { REVIEW_TOOLS } from '../src/agent/claude/tools.ts';
import { AgentError, AgentTimeoutError, type ReviewRequest, UsageLimitError } from '../src/agent/coding-agent.ts';
import {
  closeEngines,
  CONFIG,
  engine,
  type EngineExtra,
  init,
  type Message,
  rate,
  request,
  RESETS_AT,
  result,
  type Script,
  text,
  toolResult,
  toolUse,
  wait,
} from './support/engine-harness.ts';

/**
 * PR 리뷰(`review()`·`reviewSupport()`)의 엔진 흐름. 가짜 SDK 로 돌리고, `/code-review` 의 스트림은 실제로 뜬 고정 자료
 * (`fixtures/review/*.json` — `agent-review-detect` 시험과 같은 것)를 그대로 흘린다.
 */

afterEach(closeEngines);

const REVIEW_ID = '99999999-2222-4333-8444-555555555555';
const BASE = 'c'.repeat(40);
const CWD = '/tmp/review-fixture/work';

interface Fixture {
  readonly cwd: string;
  readonly level: 'low' | 'medium';
  readonly base: string;
  readonly messages: Message[];
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'review', `${name}.json`), 'utf8')) as Fixture;

/** 고정 자료의 스트림을 그대로 내는 실행. */
const replay = (f: Fixture): Script =>
  async function* (call) {
    const child = call.spawn();
    yield* f.messages;
    child.exit(0);
  };

const reviewOf = (f: Fixture, extra: Partial<ReviewRequest> = {}): ReviewRequest => ({
  cwd: f.cwd,
  sessionId: REVIEW_ID,
  base: f.base,
  level: f.level,
  rules: null,
  ...extra,
});

/** 내장 리뷰어·규칙 차례의 정상 스트림: 범위 diff 를 읽고 JSON 으로 답한다. */
const PATCH = 'diff --git a/stats.js b/stats.js\n--- a/stats.js\n+++ b/stats.js\n@@ -1 +1 @@\n-a\n+b';
const answered = (answer: string, base: string = BASE, extra: Message[] = []): Script =>
  async function* (call) {
    const child = call.spawn();
    yield init();
    yield toolUse('d1', 'Bash', { command: `git diff ${base}...HEAD` });
    yield toolResult('d1', PATCH);
    yield* extra;
    yield result({ result: answer });
    child.exit(0);
  };
const FINDING =
  '```json\n[{"file":"stats.js","line":3,"severity":"important","summary":"규칙 위반","failure_scenario":"호출하면 NaN"}]\n```';

/** `reviewSupport()` 의 세션: 입력을 받지 않으니 init 만 내고 끊길 때까지 기다린다. */
const idle: Script = async function* (call) {
  const child = call.spawn();
  yield init();
  try {
    await call.untilAborted();
  } catch (e) {
    child.exit(143);
    throw e;
  }
};
const builtinCommand = async () => [
  { name: 'simplify', builtin: true },
  { name: 'code-review', builtin: true },
];
const noCommand = async () => [{ name: 'simplify', builtin: true }];

/**
 * 리뷰를 돌릴 엔진. `review()` 는 먼저 명령 목록을 확인하는 세션(`idle`)을 띄운다 — 그 뒤의 세션들만 `sessions()` 로 본다.
 * 기본은 `/code-review` 가 있는 Claude Code. `commands: undefined` 면 명령 목록을 주지 않는 SDK(있는지 모름).
 */
function reviewing(scripts: Script | Script[], extra: EngineExtra = {}) {
  const e = engine([idle, ...(Array.isArray(scripts) ? scripts : [scripts])], { commands: builtinCommand, ...extra });
  return { ...e, sessions: () => e.calls.slice(1) };
}

describe('리뷰 세션의 구성', () => {
  test('사용자 설정·MCP·메모리·스킬 안내를 싣지 않고, /code-review 를 부를 Skill 도구만 켠다', async () => {
    const f = fixture('low-finding');
    const e = reviewing(replay(f), {
      osEnv: { PATH: '/bin', GITHUB_TOKEN: 'secret', GH_TOKEN: 'gho_os', SSH_AUTH_SOCK: '/tmp/agent.sock' },
      mcpFor: () => ({ servers: { db: { command: 'db-mcp' } }, tools: ['mcp__db'], env: { DB_URL: 'x' }, usageHint: 'MCP: db.' }),
      skillNote: () => '플랫폼 스킬 안내',
    });
    // 서브·팀 에이전트를 허용해 둔 설치에서도 리뷰는 쓰지 않는다
    e.settings.set('agent_subagents', 'true');
    e.settings.set('agent_teams', 'true');
    await e.agent.review(reviewOf(f));

    expect(e.sessions()).toHaveLength(1);
    const { prompt, options: o } = e.sessions()[0]!;
    expect(prompt).toBe(
      `Skill 도구로 \`code-review\` 스킬을 args \`low ${f.base}...HEAD\` 로 한 번 부르세요. 다른 도구는 쓰지 마세요. 끝나면 그 출력만 그대로 답하세요.`,
    );
    expect(o.cwd).toBe(f.cwd);
    expect(o.sessionId).toBe(REVIEW_ID);
    expect(o.resume).toBeUndefined();
    // 격리
    expect(o.settingSources).toEqual([]);
    expect(o.settings).toEqual({ autoMemoryEnabled: false });
    expect(o.skills).toEqual(['code-review']);
    expect(o.extraArgs).toBeUndefined();
    expect(o.strictMcpConfig).toBe(true);
    expect(o.mcpServers).toBeUndefined();
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', snapshot: false });
    // 권한
    expect(o.permissionMode).toBe('dontAsk');
    expect(o.allowedTools).toEqual([...REVIEW_TOOLS]);
    expect(o.disallowedTools).toEqual(
      expect.arrayContaining([
        'Edit',
        'Write',
        'WebFetch',
        'Bash(gh:*)',
        'Bash(git push:*)',
        'Bash(curl:*)',
        'Agent',
        'Task',
        'Workflow',
        'SendMessage',
        'TeamCreate',
      ]),
    );
    expect(o.canUseTool).toBeUndefined();
    expect(o.hooks).toBeUndefined();
    // 모델: 리뷰 모델을 정하지 않았으면 테스트 모델
    expect(o.model).toBe('haiku');
    expect(o.effort).toBe('medium');
    expect(o.maxTurns).toBe(80);
    // 환경: 앱 비밀·사용자 자격을 끊고, MCP 값도 얹지 않는다
    const env = o.env!;
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.DB_URL).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GH_CONFIG_DIR).toBeString();
    expect(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe('0');
    // 리뷰어 상한 30분 → Bash 상한 29분
    expect(env.BASH_MAX_TIMEOUT_MS).toBe('1740000');
  });

  test('리뷰 모델·노력을 따로 정했으면 그것을 쓴다', async () => {
    const f = fixture('low-finding');
    const e = reviewing(replay(f));
    e.settings.set('agent_review_model', 'opus');
    e.settings.set('agent_review_effort', 'high');
    await e.agent.review(reviewOf(f));
    expect(e.sessions()[0]!.options.model).toBe('opus');
    expect(e.sessions()[0]!.options.effort).toBe('high');
  });

  test('검증 리뷰어(VERIFY) 세션에도 사용자 MCP 를 싣지 않는다', async () => {
    const mcpFor = () => ({ servers: { db: { command: 'db-mcp' } }, tools: ['mcp__db'], env: { DB_URL: 'x' }, usageHint: 'MCP: db.' });
    const ok: Script = async function* (call) {
      const child = call.spawn();
      yield init();
      yield result();
      child.exit(0);
    };
    const e = engine([ok, ok], { mcpFor });
    await e.agent.run(request({ stage: 'VERIFY', allowedTools: ['Read'] }));
    await e.agent.run(request({ stage: 'FIX', allowedTools: ['Read'] }));
    const [verify, fix] = e.calls.map((c) => c.options);
    expect(verify!.mcpServers).toBeUndefined();
    expect(verify!.allowedTools).toEqual(['Read(./**)']);
    expect(verify!.env!.DB_URL).toBeUndefined();
    expect(JSON.stringify(verify!.systemPrompt)).not.toContain('MCP: db.');
    // 수정 단계는 그대로 싣는다
    expect(fix!.mcpServers).toEqual({ db: { command: 'db-mcp' } });
    expect(fix!.allowedTools).toEqual(['Read(./**)', 'mcp__db']);
  });

  test('REVIEW 단계로 그냥 돌린 실행도 같은 격리·허용 목록을 쓴다(요청의 허용 목록은 무시)', async () => {
    const e = engine(
      async function* (call) {
        const child = call.spawn();
        yield init();
        yield result();
        child.exit(0);
      },
      { mcpFor: () => ({ servers: { db: {} }, tools: ['mcp__db'], env: {}, usageHint: 'MCP' }) },
    );
    await e.agent.run(
      request({
        stage: 'REVIEW',
        allowedTools: ['Read', 'Bash(python3:*)'],
        overrides: { access: { permission: { mode: 'bypass' }, mcpServers: ['db'] } },
      }),
    );
    const o = e.calls[0]!.options;
    expect(o.settingSources).toEqual([]);
    expect(o.allowedTools).toEqual([...REVIEW_TOOLS]);
    expect(o.permissionMode).toBe('dontAsk');
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
    expect(o.mcpServers).toBeUndefined();
    // /code-review 를 부르는 차례가 아니면 슬래시 명령은 꺼 둔다
    expect(o.extraArgs).toEqual({ 'disable-slash-commands': null });
    expect(o.skills).toBeUndefined();
  });
});

describe('주 차례: /code-review', () => {
  test('온전히 돈 리뷰: 지적·원문·합친 토큰을 돌려주고 사용량을 REVIEW 로 남긴다', async () => {
    const f = fixture('low-finding');
    const e = reviewing(replay(f));
    const events: string[] = [];
    const run = await e.agent.review(reviewOf(f, { listener: (kind, message) => events.push(`${kind} ${message}`) }));

    expect(run.passes).toHaveLength(1);
    expect(run.passes[0]).toMatchObject({ engine: 'code-review', ran: true, why: null, capped: false, denials: 0 });
    expect(run.passes[0]!.findings).toEqual([expect.objectContaining({ file: 'stats.js', line: 17, severity: 'important' })]);
    // 결과: 글은 주 차례의 원문, 세션 id 는 요청의 것, 오류 아님
    expect(run.result.text).toBe(run.passes[0]!.raw!);
    expect(run.result).toMatchObject({ sessionId: REVIEW_ID, error: false, turns: 2, toolCalls: 2 });
    // 토큰은 포크 안의 호출까지 합친 것(result.usage 는 본 실행만 센다 — 출력 258, 합치면 984)
    expect(run.result.outputTokens).toBe(984);
    expect(run.result.inputTokens).toBe(1257);
    expect(run.result.cacheReadTokens).toBe(22344);
    expect(e.rows()).toEqual([
      expect.objectContaining({ source: 'agent', stage: 'REVIEW', model: 'haiku', ref: 'work', outputTokens: 984, limitHit: false }),
    ]);
    // 활동: Skill 호출과 포크 안의 명령이 보인다
    expect(events[0]).toStartWith('TOOL Skill ');
    expect(events.some((x) => x.startsWith('TOOL Bash git diff '))).toBe(true);
    expect(e.agent.health().status).toBe('ok');
  });

  test('medium: 절대 경로의 지적을 작업트리 기준으로 돌려준다', async () => {
    const f = fixture('medium-findings');
    const e = reviewing(replay(f));
    const run = await e.agent.review(reviewOf(f));
    expect(e.sessions()[0]!.prompt).toContain(`args \`medium ${f.base}...HEAD\``);
    expect(run.passes[0]!.ran).toBe(true);
    expect(run.passes[0]!.findings!.map((x) => x.file)).toEqual(['stats.js', 'stats.js', 'stats.js', 'stats.js']);
  });

  test('온전하지 않은 리뷰는 예외가 아니라 ran=false 로 온다(연동의 실패로 세지 않는다)', async () => {
    const f = fixture('no-range-diff');
    // /code-review 도, 대신 돈 내장 리뷰어도 온전하지 않다
    const e = reviewing([replay(f), answered('읽을 수 있는 결과가 없습니다.', f.base)]);
    const run = await e.agent.review(reviewOf(f, { level: 'high' as never }));
    expect(run.passes).toHaveLength(1);
    expect(run.passes[0]).toMatchObject({ engine: 'builtin', ran: false, why: '리뷰 결과를 읽지 못했습니다' });
    expect(run.result.error).toBe(false);
    expect(e.agent.health().status).toBe('ok');
  });

  test('같은 리뷰를 겹쳐 돌리지 않는다', async () => {
    const f = fixture('low-finding');
    const e = reviewing(async function* (call) {
      const child = call.spawn();
      yield init();
      await call.interrupted;
      yield result({ is_error: true, subtype: 'error_during_execution', result: '' });
      child.exit(0);
    });
    const first = e.agent.review(reviewOf(f)).catch((x: unknown) => x);
    await wait(10);
    await expect(e.agent.review(reviewOf(f))).rejects.toThrow('같은 세션의 실행이 아직 끝나지 않았습니다');
    e.agent.kill(REVIEW_ID);
    expect(await first).toBeInstanceOf(AgentError);
  });
});

describe('주 차례: 내장 리뷰어로 대신', () => {
  test('/code-review 가 없다고 확인된 Claude Code 면 처음부터 내장 리뷰어로', async () => {
    const e = reviewing(answered(FINDING), { commands: noCommand });
    const run = await e.agent.review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'medium', rules: null });

    expect(run.passes).toEqual([
      {
        engine: 'builtin',
        ran: true,
        why: null,
        raw: FINDING,
        findings: [{ file: 'stats.js', line: 3, severity: 'important', summary: '규칙 위반', scenario: '호출하면 NaN' }],
        capped: false,
        denials: 0,
        toolErrors: 0,
      },
    ]);
    // 명령 목록을 확인한 세션 다음에 내장 리뷰어 하나
    expect(e.calls).toHaveLength(2);
    expect(e.sessions()).toHaveLength(1);
    const { prompt, options: o } = e.sessions()[0]!;
    expect(prompt).toContain(`git diff ${BASE}...HEAD`);
    expect(prompt).toContain('```json');
    // medium 이면 대상 저장소의 CLAUDE.md 규칙도 본다
    expect(prompt).toContain('CLAUDE.md');
    expect(o.sessionId).toBe(REVIEW_ID);
    expect(o.settingSources).toEqual([]);
    expect(o.extraArgs).toEqual({ 'disable-slash-commands': null });
    expect(o.skills).toBeUndefined();
    expect(o.allowedTools).toEqual([...REVIEW_TOOLS]);
  });

  test('low 의 내장 리뷰어는 CLAUDE.md 를 보라고 하지 않는다', async () => {
    const e = reviewing(answered('[]'), { commands: noCommand });
    const run = await e.agent.review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'low', rules: null });
    expect(run.passes[0]).toMatchObject({ engine: 'builtin', ran: true, findings: [] });
    expect(e.sessions()[0]!.prompt).not.toContain('CLAUDE.md');
  });

  test('있는지 몰라 돌려 봤는데 Skill 도구가 없으면 그 자리에서 내장 리뷰어로(새 세션)', async () => {
    const off = fixture('skill-off');
    // supportedCommands 가 없는 SDK → reviewSupport() 는 null
    const e = reviewing([replay(off), answered('[]', off.base)], { commands: undefined });
    const events: string[] = [];
    const run = await e.agent.review(reviewOf(off, { listener: (kind, message) => events.push(`${kind} ${message}`) }));

    expect(run.passes).toHaveLength(1);
    expect(run.passes[0]).toMatchObject({ engine: 'builtin', ran: true, findings: [] });
    expect(e.sessions()).toHaveLength(2);
    expect(e.sessions()[0]!.options.sessionId).toBe(REVIEW_ID);
    expect(e.sessions()[0]!.options.skills).toEqual(['code-review']);
    // 대신 돈 세션은 새 id(같은 id 로는 새로 시작할 수 없다)
    const second = e.sessions()[1]!.options.sessionId!;
    expect(second).not.toBe(REVIEW_ID);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(e.sessions()[1]!.options.skills).toBeUndefined();
    expect(events).toContain(
      'TEXT 이 Claude Code 에서 /code-review 를 쓸 수 없어 내장 리뷰어로 대신합니다 (Skill 도구가 없습니다(슬래시 명령 꺼짐))',
    );
    // 두 세션의 토큰·도구 호출을 합친다. 사용량 기록은 세션마다 한 줄
    expect(run.result.turns).toBe(4);
    expect(run.result.toolCalls).toBe(2);
    expect(run.result.sessionId).toBe(REVIEW_ID);
    expect(e.rows().map((r) => r.stage)).toEqual(['REVIEW', 'REVIEW']);
  });

  test('/code-review 가 돌았지만 범위 diff 를 읽지 못했으면(권한 거부 등) 같은 호출에서 내장 리뷰어로 한 번 더(새 세션)', async () => {
    // 고정 자료 `no-range-diff` 는 수준 high 로 뜬 스트림이다(제품이 쓰는 수준이 아니다 — 그래서 `level` 을 형 밖의 값으로 준다):
    // 포크의 `git diff origin/HEAD...HEAD; echo "EXIT $?"` 가 권한에 걸리자 범위 diff 없이 파일 내용으로 리뷰했다.
    // 제품에서 본 같은 흐름은 low 다 — 「도구 호출 한 번」이라 포크가 괄호로 묶은 명령을 골라 거부되면 다시 읽지 않고 포기하고, 같은 문맥이면
    // 같은 꼴을 되풀이한다(engine smoke 실측, 그 스트림은 남기지 않았다). 재는 것은 둘이 같다: 거부 → ran=false → 내장 리뷰어
    const f = fixture('no-range-diff');
    const e = reviewing([replay(f), answered(FINDING, f.base)]);
    const events: string[] = [];
    const run = await e.agent.review(
      reviewOf(f, { level: 'high' as never, listener: (kind, message) => events.push(`${kind} ${message}`) }),
    );

    expect(run.passes).toHaveLength(1);
    expect(run.passes[0]).toMatchObject({ engine: 'builtin', ran: true, findings: [{ file: 'stats.js', line: 3, severity: 'important' }] });
    expect(e.sessions()).toHaveLength(2);
    expect(e.sessions()[0]!.options.sessionId).toBe(REVIEW_ID);
    expect(e.sessions()[1]!.options.sessionId).not.toBe(REVIEW_ID);
    expect(e.sessions()[1]!.options.skills).toBeUndefined();
    expect(events).toContain(
      'TEXT /code-review 가 온전히 돌지 않아 내장 리뷰어로 한 번 더 봅니다 (리뷰가 이 PR 범위의 diff 를 읽지 않았습니다)',
    );
    // 두 세션의 토큰을 합친다
    expect(e.rows().map((r) => r.stage)).toEqual(['REVIEW', 'REVIEW']);
  });

  test('/code-review 가 한도 신호와 함께 온전하지 않으면 내장 리뷰어로 넘기지 않고 한도로 던진다', async () => {
    const f = fixture('no-range-diff');
    const limited: Script = async function* (call) {
      const child = call.spawn();
      yield* f.messages.filter((m) => (m as { type?: string }).type !== 'result');
      yield rate('rejected', RESETS_AT);
      yield result({ result: '' });
      child.exit(0);
    };
    const e = reviewing(limited);
    await expect(e.agent.review(reviewOf(f, { level: 'high' as never }))).rejects.toBeInstanceOf(UsageLimitError);
    expect(e.sessions()).toHaveLength(1);
  });
});

describe('맞춤 규칙 차례', () => {
  const RULES = '## no-nan\n내보내는 함수는 NaN 을 돌려주지 않는다.';

  test('주 차례가 온전했으면 규칙만으로 한 번 더 본다(새 세션)', async () => {
    const f = fixture('low-finding');
    const e = reviewing([replay(f), answered(FINDING, f.base)]);
    const events: string[] = [];
    const run = await e.agent.review(reviewOf(f, { rules: RULES, listener: (kind, message) => events.push(`${kind} ${message}`) }));

    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:true']);
    expect(run.passes[1]!.findings).toEqual([
      { file: 'stats.js', line: 3, severity: 'important', summary: '규칙 위반', scenario: '호출하면 NaN' },
    ]);
    expect(e.sessions()).toHaveLength(2);
    const { prompt, options: o } = e.sessions()[1]!;
    expect(prompt).toContain('아래 「규칙」에만 비추어');
    expect(prompt).toContain(`git diff ${f.base}...HEAD`);
    expect(String(prompt).endsWith(`## 규칙\n${RULES}`)).toBe(true);
    expect(o.sessionId).not.toBe(REVIEW_ID);
    expect(o.settingSources).toEqual([]);
    expect(o.extraArgs).toEqual({ 'disable-slash-commands': null });
    // 결과의 글은 주 차례의 원문 그대로, 수치는 두 차례의 합
    expect(run.result.text).toBe(run.passes[0]!.raw!);
    expect(run.result.turns).toBe(4);
    expect(run.result.sessionId).toBe(REVIEW_ID);
    expect(events).toContain('TEXT 맞춤 규칙(PR 리뷰 규칙 스킬)으로 한 번 더 검토합니다');
    expect(e.rows()).toHaveLength(2);
  });

  test('규칙이 없거나 비었으면 돌지 않는다', async () => {
    const f = fixture('low-finding');
    for (const rules of [null, '', '  \n ']) {
      const e = reviewing(replay(f));
      const run = await e.agent.review(reviewOf(f, { rules }));
      expect(run.passes).toHaveLength(1);
      expect(e.sessions()).toHaveLength(1);
    }
  });

  test('주 차례가(대신 돈 내장 리뷰어까지) 온전하지 않으면 규칙 차례를 얹지 않는다', async () => {
    const f = fixture('low-test-only');
    const e = reviewing([replay(f), answered('읽을 수 있는 결과가 없습니다.', f.base)]);
    const run = await e.agent.review(reviewOf(f, { rules: RULES }));
    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['builtin:false']);
    expect(e.sessions()).toHaveLength(2);
  });

  test('규칙 차례만 온전하지 않으면 그 차례만 ran=false', async () => {
    const f = fixture('low-finding');
    const e = reviewing([replay(f), answered('규칙을 어긴 곳은 없어 보입니다.', f.base)]);
    const run = await e.agent.review(reviewOf(f, { rules: RULES }));
    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:false']);
    expect(run.passes[1]).toMatchObject({ why: '리뷰 결과를 읽지 못했습니다', findings: null, raw: '규칙을 어긴 곳은 없어 보입니다.' });
  });

  test('규칙 차례가 상한을 넘겨도 온전했던 주 차례의 결과는 살린다(예외가 아니라 그 차례만 ran=false)', async () => {
    const f = fixture('low-finding');
    const stuck: Script = async function* (call) {
      call.spawn();
      yield init();
      await call.untilAborted();
    };
    const e = reviewing([replay(f), stuck], { config: { ...CONFIG, reviewerTimeoutMs: 30, idleTimeoutMs: 0 } });
    const events: string[] = [];
    const run = await e.agent.review(reviewOf(f, { rules: RULES, listener: (kind, message) => events.push(`${kind} ${message}`) }));

    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:false']);
    expect(run.passes[0]!.findings).toEqual([expect.objectContaining({ file: 'stats.js', severity: 'important' })]);
    expect(run.passes[1]).toMatchObject({ raw: null, findings: null, capped: false, denials: 0 });
    expect(run.passes[1]!.why).toStartWith('규칙 검토가 실행 상한을 넘겼습니다: claude(agent) 타임아웃');
    expect(events.some((line) => line.startsWith('ERROR 규칙 검토가 실행 상한을 넘겼습니다'))).toBe(true);
    // 멈춘 세션은 죽였고, 주 차례의 원문·토큰은 그대로 돌려준다
    expect(e.killed).toHaveLength(1);
    expect(run.result.text).toBe(run.passes[0]!.raw!);
    expect(run.result.error).toBe(false);
  });

  test('규칙 차례의 세션이 결과 없이 끝나도(엔진 오류) 주 차례의 결과는 살린다', async () => {
    const f = fixture('low-finding');
    const broken: Script = async function* (call) {
      const child = call.spawn();
      yield init();
      child.stderr.write('Not logged in');
      await wait(5);
      child.exit(1);
      throw new Error('Claude Code process exited with code 1');
    };
    const e = reviewing([replay(f), broken]);
    const run = await e.agent.review(reviewOf(f, { rules: RULES }));
    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:false']);
    expect(run.passes[1]!.why).toStartWith('규칙 검토 세션이 실패했습니다: claude(agent) 실패 (exit=1): Not logged in');
  });
});

describe('중단', () => {
  /** 끊길 때까지 돌다가, 끊기면 그때까지의 결과를 내고 끝나는 차례. */
  const untilKilled = (f: Fixture): Script =>
    async function* (call) {
      const child = call.spawn();
      yield f.messages[0]!;
      await call.interrupted;
      yield result({ is_error: true, subtype: 'error_during_execution', result: '' });
      child.exit(0);
    };

  test('도는 차례를 끊으면 AgentError 로 끝나고 남은 차례를 시작하지 않는다(ran=false 로 돌려주지 않는다)', async () => {
    const f = fixture('low-finding');
    const e = reviewing([untilKilled(f), answered(FINDING, f.base)]);
    const pending = e.agent.review(reviewOf(f, { rules: '규칙' })).catch((x: unknown) => x);
    await wait(15);
    // 실행 중 정보는 요청의 id 로 찾는다
    expect(e.agent.runInfo(REVIEW_ID)).toMatchObject({ stage: 'REVIEW', model: 'haiku', effort: 'medium' });
    expect(e.agent.kill(REVIEW_ID)).toBe(true);
    const error = await pending;
    expect(error).toBeInstanceOf(AgentError);
    expect(error).not.toBeInstanceOf(UsageLimitError);
    expect((error as Error).message).toBe('claude(agent) 실패 (exit=중단): 리뷰가 중단됐습니다.');
    expect(e.sessions()).toHaveLength(1);
    // 끊은 것은 연동의 실패가 아니고, 끝나면 실행 목록에서 빠진다
    expect(e.agent.health().status).toBe('ok');
    expect(e.agent.runInfo(REVIEW_ID)).toBeNull();
    expect(e.agent.kill(REVIEW_ID)).toBe(false);
    // 끊긴 차례의 토큰도 기록한다
    expect(e.rows()).toHaveLength(1);
  });

  test('주 차례가 끝난 직후(규칙 차례 앞)에 끊겨도 규칙 차례를 시작하지 않는다', async () => {
    const f = fixture('low-finding');
    let agent: ReturnType<typeof engine>['agent'] | null = null;
    const main: Script = async function* (call) {
      const child = call.spawn();
      yield* f.messages;
      child.exit(0);
      // 결과가 나간 뒤, 다음 차례가 시작되기 전에 중단이 들어온다
      agent!.kill(REVIEW_ID);
    };
    const e = reviewing([main, answered(FINDING, f.base)]);
    agent = e.agent;
    await expect(e.agent.review(reviewOf(f, { rules: '규칙' }))).rejects.toThrow('리뷰가 중단됐습니다');
    expect(e.sessions()).toHaveLength(1);
  });

  test('규칙 차례를 도는 중에 끊어도 요청의 id 로 닿는다', async () => {
    const f = fixture('low-finding');
    const e = reviewing([replay(f), untilKilled(f)]);
    const pending = e.agent.review(reviewOf(f, { rules: '규칙' })).catch((x: unknown) => x);
    await wait(30);
    expect(e.sessions()).toHaveLength(2);
    expect(e.agent.kill(REVIEW_ID)).toBe(true);
    expect(await pending).toBeInstanceOf(AgentError);
  });

  test('명령 목록을 확인하는 사이에 끊으면 리뷰 세션을 띄우지 않는다', async () => {
    const f = fixture('low-finding');
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<{ name: string; builtin: boolean }[]>();
    const e = reviewing(replay(f), {
      commands: () => {
        asked.resolve();
        return answer.promise;
      },
    });
    const pending = e.agent.review(reviewOf(f)).catch((x: unknown) => x);
    await asked.promise;
    expect(e.agent.kill(REVIEW_ID)).toBe(true);
    answer.resolve([{ name: 'code-review', builtin: true }]);
    expect(await pending).toBeInstanceOf(AgentError);
    // 명령 목록을 확인한 세션뿐
    expect(e.calls).toHaveLength(1);
    expect(e.sessions()).toHaveLength(0);
  });
});

describe('사용량 한도', () => {
  const limited: Script = async function* (call) {
    const child = call.spawn();
    // 실제 리뷰 세션의 init(Skill 도구와 code-review 명령이 있다)
    yield fixture('low-finding').messages[0]!;
    yield rate('rejected', RESETS_AT);
    yield text("You've hit your limit · resets 3pm", 'rate_limit');
    yield result({ is_error: true, result: "You've hit your limit · resets 3pm", num_turns: 1 });
    child.exit(1);
  };

  test('한도 신호를 봤고 주 차례가 온전하지 않으면 한도 오류로 던진다(연동의 실패가 아니다)', async () => {
    const e = reviewing(limited);
    const error = await e.agent
      .review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'low', rules: '규칙' })
      .catch((x: unknown) => x);
    expect(error).toBeInstanceOf(UsageLimitError);
    expect((error as UsageLimitError).until.getTime()).toBe(RESETS_AT * 1000);
    expect(e.sessions()).toHaveLength(1);
    expect(e.usage.isLimited()).toBe(true);
    expect(e.rows()).toEqual([expect.objectContaining({ stage: 'REVIEW', limitHit: true })]);
    expect(e.agent.health().status).toBe('ok');
  });

  test('한도 신호가 있어도 주 차례가 온전했으면 결과를 돌려준다', async () => {
    const f = fixture('low-finding');
    const withRate: Script = async function* (call) {
      const child = call.spawn();
      yield* f.messages.slice(0, -1);
      yield rate('rejected', RESETS_AT);
      yield f.messages.at(-1)!;
      child.exit(0);
    };
    const e = reviewing(withRate);
    const run = await e.agent.review(reviewOf(f));
    expect(run.passes[0]!.ran).toBe(true);
    expect(e.usage.isLimited()).toBe(false);
  });

  test('규칙 차례에서 한도에 닿으면 주 차례의 결과는 살리고 규칙 차례만 온전하지 않은 것으로 돌려준다', async () => {
    const f = fixture('low-finding');
    const e = reviewing([replay(f), limited]);
    const run = await e.agent.review(reviewOf(f, { rules: '규칙' }));
    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:false']);
    expect(run.passes[1]!.why).toBe('사용량 한도로 규칙 검토를 마치지 못했습니다');
    // 한도는 적어 둔다(다음 일을 미루게)
    expect(e.usage.isLimited()).toBe(true);
  });

  // 리뷰의 답은 대상 코드를 설명하는 글이다 — 한도 문구를 다루는 코드를 리뷰하면 그 문구를 인용한다
  const QUOTE = "limit-text.ts 의 LIMIT 정규식이 `You've hit your session limit · resets 2:20pm` 를 더는 잡지 못합니다.";
  /** diff 명령이 거부돼(온전하지 않다) 한도 문구를 인용한 글로 답한 차례. 구조화된 한도 신호는 없다. */
  const quoting: Script = async function* (call) {
    const child = call.spawn();
    yield init();
    yield toolUse('d1', 'Bash', { command: `git diff ${BASE}...HEAD; echo "EXIT $?"` });
    yield toolResult('d1', 'Permission to use Bash has been denied', true);
    yield text(QUOTE);
    yield result({ result: QUOTE });
    child.exit(0);
  };

  test('한도 문구를 인용한 답은 한도가 아니다: 온전하지 않은 /code-review 차례는 내장 리뷰어로 넘어간다', async () => {
    const f = fixture('no-range-diff');
    const quoted: Script = async function* (call) {
      const child = call.spawn();
      yield* f.messages.filter((m) => (m as { type?: string }).type !== 'result');
      yield text(QUOTE);
      yield result({ result: QUOTE });
      child.exit(0);
    };
    const e = reviewing([quoted, answered(FINDING, f.base)]);
    const run = await e.agent.review(reviewOf(f, { level: 'high' as never }));
    expect(run.passes).toHaveLength(1);
    expect(run.passes[0]).toMatchObject({ engine: 'builtin', ran: true });
    expect(e.sessions()).toHaveLength(2);
    expect(e.usage.isLimited()).toBe(false);
    expect(e.rows().map((r) => r.limitHit)).toEqual([false, false]);
  });

  test('한도 문구를 인용한 답은 한도가 아니다: 내장 리뷰어도 온전하지 않으면 ran=false 로 돌려준다(한도로 던지지 않는다)', async () => {
    const e = reviewing(quoting, { commands: noCommand });
    const run = await e.agent.review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'low', rules: null });
    expect(run.passes).toHaveLength(1);
    expect(run.passes[0]).toMatchObject({ engine: 'builtin', ran: false, raw: QUOTE });
    expect(e.usage.isLimited()).toBe(false);
    expect(e.rows()).toEqual([expect.objectContaining({ stage: 'REVIEW', limitHit: false })]);
  });

  test('한도 문구를 인용한 규칙 차례의 답도 한도로 적지 않는다', async () => {
    const f = fixture('low-finding');
    const e = reviewing([replay(f), quoting]);
    const run = await e.agent.review(reviewOf(f, { rules: '규칙' }));
    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:false']);
    expect(run.passes[1]!.why).toBe('리뷰가 이 PR 범위의 diff 를 읽지 않았습니다');
    expect(e.usage.isLimited()).toBe(false);
  });

  test('구조화된 신호 없이 한도 문구만 왔어도 답 없이 끝난 차례(오류 결과)면 한도다', async () => {
    const textOnly: Script = async function* (call) {
      const child = call.spawn();
      yield init();
      yield text("You've hit your session limit · resets 3pm");
      yield result({ is_error: true, result: "You've hit your session limit · resets 3pm", num_turns: 1 });
      child.exit(1);
    };
    const e = reviewing(textOnly, { commands: noCommand });
    await expect(e.agent.review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'low', rules: null })).rejects.toBeInstanceOf(
      UsageLimitError,
    );
    expect(e.usage.isLimited()).toBe(true);
  });
});

describe('상한·실패·모델 대체', () => {
  test('차례가 리뷰어 상한을 넘기면 상한 오류', async () => {
    const e = reviewing(
      async function* (call) {
        call.spawn();
        yield init();
        await call.untilAborted();
      },
      { config: { ...CONFIG, reviewerTimeoutMs: 30, idleTimeoutMs: 0 } },
    );
    const error = await e.agent.review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'low', rules: null }).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(AgentTimeoutError);
    expect((error as AgentTimeoutError).idle).toBe(false);
    expect((error as AgentTimeoutError).limitMs).toBe(30);
    expect(e.killed).toHaveLength(1);
    expect(e.agent.health().status).toBe('down');
  });

  test('결과 없이 끝난 세션은 엔진 오류(연동의 실패로 센다)', async () => {
    const e = reviewing(async function* (call) {
      const child = call.spawn();
      yield init();
      child.stderr.write('Not logged in');
      await wait(5);
      child.exit(1);
      throw new Error('Claude Code process exited with code 1');
    });
    const error = await e.agent.review({ cwd: CWD, sessionId: REVIEW_ID, base: BASE, level: 'low', rules: null }).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(AgentError);
    expect((error as Error).message).toContain('claude(agent) 실패 (exit=1): Not logged in');
    expect(e.agent.health().status).toBe('down');
  });

  test('리뷰 모델을 쓸 수 없으면 opus 로 새 세션에서 다시 돌린다', async () => {
    const f = fixture('low-finding');
    const denied: Script = async function* (call) {
      const child = call.spawn();
      yield init();
      yield text('There is an issue with the selected model (claude-x).', 'model_not_found');
      yield result({ is_error: true, result: 'There is an issue with the selected model (claude-x).', num_turns: 1 });
      child.exit(1);
    };
    const e = reviewing([denied, replay(f), answered('[]', f.base)]);
    e.settings.set('agent_review_model', 'fable');
    const events: string[] = [];
    const run = await e.agent.review(reviewOf(f, { rules: '규칙', listener: (kind, message) => events.push(`${kind} ${message}`) }));

    expect(run.passes.map((p) => `${p.engine}:${p.ran}`)).toEqual(['code-review:true', 'rules:true']);
    expect(e.sessions().map((c) => c.options.model)).toEqual(['fable', 'opus', 'opus']);
    // 거부된 세션의 id 로는 새로 시작할 수 없다 → 새 id
    expect(e.sessions()[0]!.options.sessionId).toBe(REVIEW_ID);
    expect(e.sessions()[1]!.options.sessionId).not.toBe(REVIEW_ID);
    expect(e.sessions()[1]!.options.resume).toBeUndefined();
    expect(events).toContain("ERROR ⚠ 모델 'fable' 사용 불가(권한 없음 또는 미지원) → 'opus' 로 대체 실행");
    expect(e.rows().map((r) => r.model)).toEqual(['fable', 'opus', 'opus']);
  });
});

describe('reviewSupport: /code-review 를 쓸 수 있는가', () => {
  const quick: EngineExtra = { timing: { tickMs: 5, killGraceMs: 40, stopGraceMs: 60, resultGraceMs: 40 } };

  test('Claude Code 자신의 명령으로 있으면 true — 입력을 보내지 않고 묻고 끊는다', async () => {
    const e = engine(idle, { ...quick, commands: builtinCommand, osEnv: { PATH: '/bin', GITHUB_TOKEN: 'secret', GH_TOKEN: 'gho_os' } });
    expect(await e.agent.reviewSupport()).toBe(true);

    expect(e.calls).toHaveLength(1);
    const { prompt, options: o } = e.calls[0]!;
    // 프롬프트가 글이 아니라 아무것도 내지 않는 입력이다(토큰을 쓰지 않는다)
    expect(typeof prompt).toBe('object');
    // 리뷰 세션과 같은 옵션·환경으로 묻는다
    expect(o.settingSources).toEqual([]);
    expect(o.settings).toEqual({ autoMemoryEnabled: false });
    expect(o.skills).toEqual(['code-review']);
    expect(o.extraArgs).toBeUndefined();
    expect(o.strictMcpConfig).toBe(true);
    expect(o.permissionMode).toBe('dontAsk');
    expect(o.pathToClaudeCodeExecutable).toBe('/fake/claude');
    expect(o.env!.GITHUB_TOKEN).toBeUndefined();
    expect(o.env!.GH_TOKEN).toBeUndefined();
    expect(o.env!.PATH).toBe('/bin');
    // 끊었다
    expect(o.abortController!.signal.aborted).toBe(true);
    expect(e.children[0]!.exitCode).toBe(143);
    // 토큰 기록도, 실행 목록도 없다
    expect(e.rows()).toEqual([]);
    expect(e.agent.health().summary).toBe('대기(아직 실행 없음)');
  });

  test('「있다」는 기억한다(다시 띄우지 않는다)', async () => {
    const e = engine(idle, { ...quick, commands: builtinCommand });
    expect(await e.agent.reviewSupport()).toBe(true);
    expect(await e.agent.reviewSupport()).toBe(true);
    expect(e.calls).toHaveLength(1);
  });

  test('「없다」는 기억하지 않는다: Claude Code 를 올리면 다시 띄우지 않아도 다음 물음이 알아본다', async () => {
    let upgraded = false;
    const e = engine(idle, { ...quick, commands: () => (upgraded ? builtinCommand() : noCommand()) });
    expect(await e.agent.reviewSupport()).toBe(false);
    expect(await e.agent.reviewSupport()).toBe(false);
    expect(e.calls).toHaveLength(2);
    upgraded = true;
    expect(await e.agent.reviewSupport()).toBe(true);
    expect(e.calls).toHaveLength(3);
    // 이제부터는 기억한 답
    expect(await e.agent.reviewSupport()).toBe(true);
    expect(e.calls).toHaveLength(3);
  });

  test('이름만 같은 사용자·플러그인 명령은 세지 않는다', async () => {
    const e = engine(idle, { ...quick, commands: async () => [{ name: 'code-review' }, { name: 'review', builtin: true }] });
    expect(await e.agent.reviewSupport()).toBe(false);
  });

  test('같은 때 들어온 물음은 한 번만 띄운다', async () => {
    const e = engine(idle, { ...quick, commands: builtinCommand });
    expect(await Promise.all([e.agent.reviewSupport(), e.agent.reviewSupport(), e.agent.reviewSupport()])).toEqual([true, true, true]);
    expect(e.calls).toHaveLength(1);
  });

  test('모르면 null 이고 기억하지 않는다: 답이 늦음 → 다음에 다시 묻는다', async () => {
    let slow = true;
    const e = engine(idle, {
      ...quick,
      supportTimeoutMs: 30,
      commands: () => (slow ? new Promise(() => undefined) : builtinCommand()),
    });
    const started = Date.now();
    expect(await e.agent.reviewSupport()).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(e.calls[0]!.options.abortController!.signal.aborted).toBe(true);
    slow = false;
    expect(await e.agent.reviewSupport()).toBe(true);
    expect(e.calls).toHaveLength(2);
  });

  test('모르면 null: 명령 목록을 주지 않는 SDK, 묻다가 실패, Claude Code 를 띄우지 못함', async () => {
    expect(await engine(idle, quick).agent.reviewSupport()).toBeNull();
    const failing = engine(idle, { ...quick, commands: () => Promise.reject(new Error('Query closed before response received')) });
    expect(await failing.agent.reviewSupport()).toBeNull();
    const noSpawn = engine(
      async function* () {
        throw new Error('spawn /fake/claude ENOENT');
      },
      { ...quick, commands: () => Promise.reject(new Error('spawn /fake/claude ENOENT')) },
    );
    expect(await noSpawn.agent.reviewSupport()).toBeNull();
  });

  test('끊어도 끝나지 않는 프로세스는 죽인다', async () => {
    const stuck: Script = async function* (call) {
      call.spawn();
      yield init();
      await new Promise(() => undefined);
    };
    const e = engine(stuck, { ...quick, commands: builtinCommand });
    expect(await e.agent.reviewSupport()).toBe(true);
    expect(e.killed).toHaveLength(1);
  });
});
