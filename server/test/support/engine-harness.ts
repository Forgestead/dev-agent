import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import type { Options } from '@anthropic-ai/claude-agent-sdk';

import { type ClaudeAgentDeps, ClaudeSdkAgent } from '../../src/agent/claude/sdk-agent.ts';
import type { RunRequest } from '../../src/agent/coding-agent.ts';
import type { AgentConfig } from '../../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../../src/db/open.ts';
import { claudeUsage } from '../../src/db/schema.ts';
import { agentSettings } from '../../src/setting/agent-settings.ts';
import { Settings } from '../../src/setting/settings.ts';
import { UsageLog } from '../../src/usage/usage-log.ts';

/**
 * 엔진 시험의 가짜 SDK. Claude Code 를 띄우지 않고, SDK 의 `query` 자리에 메시지를 정해진 대로 내는 가짜를 끼운다
 * (`agent-engine`·`agent-review` 시험이 함께 쓴다). 메시지와 끝나는 모양(오류 결과 뒤의 예외, 종료 코드, stderr)은
 * SDK 0.3.336 · Claude Code 2.1.336 에서 실측한 것이다.
 */

export const CONFIG: AgentConfig = {
  exeCommand: null,
  cliCommand: 'claude',
  model: 'sonnet',
  effort: 'high',
  verifyModel: 'haiku',
  verifyEffort: 'medium',
  timeoutMs: 3_600_000,
  maxTurns: 80,
  fixTimeoutMs: 14_400_000,
  fixMaxTurns: 600,
  reviewerTimeoutMs: 1_800_000,
  idleTimeoutMs: 2_700_000,
};

export const SESSION = '11111111-2222-4333-8444-555555555555';
export const ABORTED = 'Claude Code process aborted by user';

export type Message = Record<string, unknown>;

export class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;

  constructor(readonly pid: number | undefined) {
    super();
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  exit(code: number | null, signal: string | null = null): void {
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

export interface Call {
  /** 글이면 실행 한 번, 스트림이면 입력을 기다리는 세션(`reviewSupport`). */
  readonly prompt: string | AsyncIterable<never>;
  readonly options: Options;
  /** 프로세스를 띄운다(SDK 가 하는 일). */
  spawn(pid?: number | null): FakeChild;
  /** 중단될 때까지 기다리다 SDK 처럼 예외로 끝난다. */
  untilAborted(): Promise<never>;
  /** `interrupt()` 가 불릴 때까지 기다린다. */
  interrupted: Promise<void>;
}

export type Script = (call: Call) => AsyncGenerator<Message>;

const databases: AppDatabase[] = [];
/** 시험이 끝날 때 부른다(`afterEach(closeEngines)`): 열어 둔 메모리 DB 를 닫는다. */
export function closeEngines(): void {
  for (const d of databases.splice(0)) {
    d.close();
  }
}

export interface EngineExtra extends Partial<ClaudeAgentDeps> {
  config?: AgentConfig;
  /** `supportedCommands()` 의 답. 없으면 그 메서드가 없는 SDK 처럼 군다. */
  commands?: (call: Call) => Promise<readonly { name: string; builtin?: boolean }[]>;
}

export function engine(scripts: Script | Script[], extra: EngineExtra = {}) {
  const list = Array.isArray(scripts) ? scripts : [scripts];
  const database = openMemoryDatabase();
  databases.push(database);
  const config = extra.config ?? CONFIG;
  const settings = new Settings(database.db);
  const usage = new UsageLog(database.db);
  const calls: Call[] = [];
  const children: FakeChild[] = [];
  const killed: number[] = [];
  const orphansOf: number[] = [];
  let nextPid = 1000;

  const agent = new ClaudeSdkAgent({
    config,
    settings: agentSettings(settings, config),
    usage,
    port: 8777,
    executable: () => '/fake/claude',
    osEnv: { PATH: '/bin', GITHUB_TOKEN: 'secret', GRADLE_OPTS: '-Xmx1g' },
    timing: { tickMs: 5, killGraceMs: 40, stopGraceMs: 60, resultGraceMs: 40 },
    spawn: () => {
      const child = new FakeChild(nextPid === 0 ? undefined : ++nextPid);
      children.push(child);
      return child as never;
    },
    killTree: async (pid) => {
      killed.push(pid);
      children.find((c) => c.pid === pid)?.exit(null, 'SIGKILL');
    },
    killOrphansOf: async (pid) => {
      orphansOf.push(pid);
    },
    query: ({ prompt, options }) => {
      const script = list[Math.min(calls.length, list.length - 1)]!;
      const interrupted = Promise.withResolvers<void>();
      const signal = options.abortController!.signal;
      const call: Call = {
        prompt,
        options,
        spawn: (pid) => {
          if (pid === null) {
            nextPid = 0;
          }
          return options.spawnClaudeCodeProcess!({ command: '/fake/claude', args: [], env: {}, signal }) as unknown as FakeChild;
        },
        untilAborted: () =>
          new Promise<never>((_, reject) => {
            const fail = () => reject(new Error(ABORTED));
            if (signal.aborted) {
              fail();
            } else {
              signal.addEventListener('abort', fail);
            }
          }),
        interrupted: interrupted.promise,
      };
      calls.push(call);
      const commands = extra.commands;
      return Object.assign(script(call), {
        interrupt: async () => interrupted.resolve(),
        ...(commands === undefined ? {} : { supportedCommands: () => commands(call) }),
      });
    },
    ...extra,
  });
  const rows = () => database.db.select().from(claudeUsage).all();
  return { agent, calls, children, killed, orphansOf, usage, settings, rows };
}

export function request(extra: Partial<RunRequest> = {}): RunRequest {
  return { cwd: '/work/repos/shop', sessionId: SESSION, resume: false, prompt: '고쳐 줘', ...extra };
}

// ── 메시지 ─────────────────────────────

export const init = (): Message => ({ type: 'system', subtype: 'init', session_id: SESSION, claude_code_version: '2.1.336' });
export const text = (t: string, error?: string): Message => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text: t }] },
  ...(error ? { error } : {}),
});
export const toolUse = (id: string, name: string, input: Message): Message => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
export const toolResult = (id: string, content: unknown, isError = false): Message => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
});
/**
 * 시험에 쓰는 한도 리셋 시각(초, 2100-01-01T00:00:00Z). 가까운 날짜로 박으면 그 날이 지난 뒤 엔진이 지난 시각을 버리고
 * 「30분 뒤」로 바꿔(`UsageLog.noteLimit`) 시험이 깨진다 — 1_797_000_000(2026-12-11)이 그렇게 깨졌다.
 */
export const RESETS_AT = 4_102_444_800;
export const rate = (status: string, resetsAt?: number): Message => ({
  type: 'rate_limit_event',
  rate_limit_info: { status, resetsAt, rateLimitType: 'five_hour' },
});
export const result = (extra: Message = {}): Message => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '끝났습니다.',
  session_id: SESSION,
  num_turns: 2,
  total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
  ...extra,
});

/** 정상 실행: 프로세스를 띄우고, 메시지를 내고, 0 으로 끝난다. */
export const ok = (...messages: Message[]): Script =>
  async function* (call) {
    const child = call.spawn();
    yield init();
    yield* messages;
    yield result();
    child.exit(0);
  };

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
