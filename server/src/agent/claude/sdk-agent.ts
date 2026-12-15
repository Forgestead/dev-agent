import { type Options, query as sdkQuery, type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { findClaude } from '@forgestead/agent-core/claude/locator.ts';
import { parseVersion, probeVersion } from '@forgestead/agent-core/claude/probe.ts';
import { sessionEnv } from '@forgestead/agent-core/claude/session-env.ts';
import { parseResult, RunStream, type StreamMessage, withModelUsage } from '@forgestead/agent-core/claude/stream.ts';
import type { EnvMap } from '@forgestead/agent-core/config/env.ts';
import { log } from '@forgestead/agent-core/log.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { emptyGhConfigDir } from '@forgestead/agent-core/platform/credential-block.ts';
import { deadline } from '@forgestead/agent-core/platform/deadline.ts';
import { CallStats, type PortHealth, type TestResult } from '@forgestead/agent-core/platform/port-health.ts';
import { killOrphansOf, killTree } from '@forgestead/agent-core/platform/process-tree.ts';
import { isLimitText, parseReset } from '@forgestead/agent-core/usage/limit-text.ts';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import pkg from '../../../package.json' with { type: 'json' };
import type { AgentConfig } from '../../config/config.ts';
import type { AgentSettings } from '../../setting/agent-settings.ts';
import type { UsageSink } from '../../usage/usage-log.ts';
import {
  AgentError,
  AgentTimeoutError,
  type AskHandler,
  type CodingAgent,
  type Listener,
  type ReviewRequest,
  type ReviewRun,
  type RunInfo,
  type RunRequest,
  type RunResult,
  type Stage,
  tokensText,
  UsageLimitError,
} from '../coding-agent.ts';
import { type LimitSignal, type PassRun, runReview } from './review.ts';
import {
  ASK_INTERNAL_TOOLS,
  allowList,
  askFreeFileTools,
  askFreeNames,
  disallowedTools,
  explicitRuleRoots,
  fileCallInScope,
  forgesteadReads,
  ownToolResult,
  type PathScope,
  OUT_OF_SCOPE_REASON,
  permissionMode,
  REVIEW_TOOLS,
  scopeFileTools,
  scopeGuardDecision,
  skillStageKey,
  stageNote,
} from './tools.ts';

/**
 * Claude Agent SDK 로 만든 코딩 에이전트. 세션은 **사용자가 설치한 Claude Code** 를 띄워 돌린다
 * (실행 파일을 내장하지 않는다 — 내장하면 배포 파일이 456MB 가 된다). 인증은 그 Claude Code 의 것을 그대로 쓴다:
 * 구독 로그인이 기본이고, 환경에 `ANTHROPIC_API_KEY` 가 있으면 그것으로도 돈다(환경에서 지우지 않는다).
 */

export const PROVIDER = 'claude-agent-sdk';

/** 고른 모델을 쓸 수 없을 때 대신 실행할 모델. */
export const FALLBACK_MODEL = 'opus';

/** 함께 설치한 SDK 버전(`package.json` 에 정확한 번호로 고정한다). */
export const SDK_VERSION: string = pkg.dependencies['@anthropic-ai/claude-agent-sdk'];

/**
 * 이 SDK 가 짝으로 삼는 Claude Code 버전. SDK 0.3.N 은 Claude Code 2.1.N 에 맞춰 나온다(SDK 문서).
 * 설치 점검이 사용자의 Claude Code 가 이보다 낮은지 볼 때 쓴다. 번호 체계가 바뀌어 읽을 수 없으면 null.
 */
export function expectedClaudeCodeVersion(sdkVersion: string = SDK_VERSION): string | null {
  const m = /^0\.3\.(\d+)$/.exec(sdkVersion);
  return m === null ? null : `2.1.${m[1]}`;
}

/** 실을 사용자 정의 MCP 서버(MCP 기능을 옮길 때 채운다). */
export interface McpSelection {
  /** 서버 이름 → 설정(stdio·http·sse). 비밀값은 `${ENV}` 자리표시자로 두고 값은 `env` 로만 준다. */
  readonly servers: Readonly<Record<string, unknown>>;
  /** 허용 목록에 넣을 도구 이름(`mcp__서버__도구` 또는 `mcp__서버`). */
  readonly tools: readonly string[];
  /** 자식 환경에 넣을 값. */
  readonly env: Readonly<Record<string, string>>;
  /** 시스템 프롬프트에 붙일 안내. */
  readonly usageHint: string;
}

/** SDK `query` 중 엔진이 쓰는 부분. */
export interface QueryHandle extends AsyncIterable<unknown> {
  interrupt?: () => Promise<unknown>;
  /** 이 세션에서 쓸 수 있는 슬래시 명령(`reviewSupport` 가 묻는다). `builtin` 은 Claude Code 자신의 명령일 때만 true. */
  supportedCommands?: () => Promise<readonly { readonly name: string; readonly builtin?: boolean }[]>;
}
/** `prompt` 가 글이면 그 한 번의 실행, 스트림이면 입력을 기다리는 세션(`reviewSupport` 는 아무것도 보내지 않는 스트림을 준다). */
export type QueryFn = (params: { prompt: string | AsyncIterable<never>; options: Options }) => QueryHandle;
export type SpawnFn = (options: SpawnOptions) => SpawnedProcess & { readonly pid?: number; readonly stderr?: NodeJS.ReadableStream | null };

export interface Timing {
  /** 상한을 확인하는 간격. */
  readonly tickMs: number;
  /** 사용자 중단: 부드럽게 멈추기를 기다리는 시간. 지나면 강제 종료한다. */
  readonly killGraceMs: number;
  /** 강제 종료 뒤 스트림이 끝나기를 기다리는 시간. 지나면 기다리지 않고 끝낸다. */
  readonly stopGraceMs: number;
  /** 결과를 받은 뒤 프로세스가 스스로 끝나기를 기다리는 시간. 지나면 강제 종료한다(결과는 그대로 쓴다). */
  readonly resultGraceMs: number;
}

const DEFAULT_TIMING: Timing = { tickMs: 1000, killGraceMs: 5000, stopGraceMs: 10_000, resultGraceMs: 30_000 };

/** `/code-review` 가 있는지 묻는 상한(실측: 0.4초에 답한다). 넘으면 모르는 것으로 본다. */
const SUPPORT_TIMEOUT_MS = 15_000;
/** Claude Code 의 내장 리뷰 명령. */
const REVIEW_COMMAND = 'code-review';

export interface ClaudeAgentDeps {
  readonly config: AgentConfig;
  readonly settings: AgentSettings;
  readonly usage: UsageSink;
  /** 화면 포트(세션 환경의 `DEV_AGENT_PORT`). */
  readonly port: number;
  /** 단계에 맞는 스킬 안내(스킬 기능을 옮길 때 붙인다). */
  readonly skillNote?: (stageKey: string, extraNames: readonly string[]) => string;
  /** 실을 MCP 서버. `picked` 가 null 이면 에이전트 설정대로, 목록이면 그 서버만(MCP 기능을 옮길 때 붙인다). */
  readonly mcpFor?: (picked: readonly string[] | null) => McpSelection | null;
  /** 플랫폼 스킬 파일 폴더(절대 경로). 스킬 안내가 긴 본문을 이 폴더의 파일로 읽으라고 하므로 PR 리뷰 밖의 세션이 읽게 연다. */
  readonly skillsDir?: string | null;
  /** 플랫폼 알림 폴더(`FORGESTEAD_RUN_DIR`). 모든 세션이 읽지 못하게 막는다(알림 파일에 토큰이 든다). */
  readonly runDir?: string | null;
  // 아래는 시험에서 바꿔 끼운다
  readonly query?: QueryFn;
  readonly spawn?: SpawnFn;
  readonly now?: () => number;
  readonly osEnv?: EnvMap;
  readonly executable?: () => string;
  readonly timing?: Partial<Timing>;
  readonly killTree?: (pid: number) => Promise<void>;
  readonly killOrphansOf?: (pid: number, startedAt: number) => Promise<unknown>;
  /** `reviewSupport()` 가 답을 기다리는 상한. */
  readonly supportTimeoutMs?: number;
}

/** 실행 한 건(대체 실행까지 포함)의 상태. */
interface ActiveRun {
  killed: boolean;
  info: RunInfo | null;
  /** 지금 도는 프로세스를 멈춘다. 프로세스가 없을 때는 null. */
  stop: (() => void) | null;
}

interface ChildState {
  pid: number | undefined;
  spawned: boolean;
  /** 띄운 시각(실제 시계 — OS 가 적는 프로세스 생성 시각과 견준다). */
  spawnedAt: number;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  onExit: (() => void) | null;
}

/** `#runOnce` 한 번. */
interface Once {
  readonly request: RunRequest;
  readonly run: ActiveRun;
  readonly stage: Stage;
  readonly resume: boolean;
  readonly model: string;
  readonly effort: string;
  /**
   * PR 리뷰의 한 차례(REVIEW 단계)일 때만. 스트림 메시지를 모으고(감지기가 본다), 한도를 예외로 던지지 않고 돌려주고,
   * 토큰을 포크 안의 호출까지 합쳐 센다. `skill` 이면 `/code-review` 를 부를 수 있게 `Skill` 도구를 켠다.
   */
  readonly review?: { readonly skill: boolean; readonly messages: StreamMessage[] };
}

interface OnceOutcome {
  readonly result: RunResult;
  readonly modelMissing: boolean;
  /** 한도 신호를 봤으면(리뷰 차례만 — 다른 실행은 예외로 던진다). */
  readonly limit: LimitSignal | null;
}

const STDERR_KEEP = 16_000;
const MCP_NOTE = '\nMCP 도구는 원인 확인·재현·검증에만 쓰고, 조회 실패가 작업을 막지 않게 하세요.';

export class ClaudeSdkAgent implements CodingAgent {
  readonly provider = PROVIDER;
  readonly #deps: ClaudeAgentDeps;
  readonly #query: QueryFn;
  readonly #spawn: SpawnFn;
  readonly #now: () => number;
  readonly #timing: Timing;
  readonly #stats: CallStats;
  readonly #active = new Map<string, ActiveRun>();
  #cliVersion: string | null = null;
  /** `/code-review` 를 쓸 수 있다고 확인했는가 — 「있다」만 기억한다(없다·모른다는 다음에 다시 묻는다). */
  #reviewSupported = false;
  #supportProbe: Promise<boolean | null> | null = null;

  constructor(deps: ClaudeAgentDeps) {
    this.#deps = deps;
    this.#query = deps.query ?? (sdkQuery as QueryFn);
    this.#spawn = deps.spawn ?? defaultSpawn;
    this.#now = deps.now ?? Date.now;
    this.#timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.#stats = new CallStats(this.#now);
    // 알림 폴더의 금지 규칙을 만들 수 없는 설정(네트워크 경로 등)이면 첫 세션이 아니라 기동 때 알린다(경고는 한 번만)
    forgesteadReads(deps.runDir);
  }

  // ── 포트 ─────────────────────────────

  health(): PortHealth {
    const running = this.#active.size;
    const summary = running > 0 ? `세션 ${running}개 실행 중` : this.#stats.everCalled() ? '대기(최근 실행 정상)' : '대기(아직 실행 없음)';
    const health = this.#stats.health(PROVIDER, 'ok', summary);
    const details: Record<string, unknown> = { ...health.details, cli: this.#executable(), running, sdk: SDK_VERSION };
    // 이 SDK 가 짝으로 삼는 Claude Code 버전(리뷰 감지기도 그 버전의 스트림 기준이다) — 설치 점검이 실제 버전과 견준다
    const expected = expectedClaudeCodeVersion();
    if (expected !== null) {
      details.expectedCliVersion = expected;
    }
    if (this.#cliVersion !== null) {
      details.cliVersion = this.#cliVersion;
    }
    return { ...health, details };
  }

  async selfTest(): Promise<TestResult> {
    const result = await probeVersion(this.#executable());
    if (result.ok) {
      // 세션을 돌리기 전에도 실행 파일의 버전을 안다
      this.#cliVersion = parseVersion(result.message) ?? this.#cliVersion;
    }
    return result;
  }

  kill(sessionId: string): boolean {
    const run = this.#active.get(sessionId);
    if (run === undefined) {
      return false;
    }
    // 프로세스가 뜨기 전이면 표시만 해 둔다 — 실행이 시작할 때 보고 멈춘다
    run.killed = true;
    run.stop?.();
    return true;
  }

  runInfo(sessionId: string | null): RunInfo | null {
    return sessionId === null ? null : (this.#active.get(sessionId)?.info ?? null);
  }

  /**
   * PR 리뷰. 차례를 잇고 결과를 가리는 일은 `review.ts`(`runReview`)가 하고, 여기는 세션을 돌리는 손(`ReviewHost`)을 준다.
   * 요청의 `sessionId` 하나로 모든 차례를 묶는다 — `kill`·`runInfo` 가 지금 도는 차례에 닿는다.
   */
  async review(request: ReviewRequest): Promise<ReviewRun> {
    if (this.#active.has(request.sessionId)) {
      throw new AgentError('claude(agent) 실행 실패: 같은 세션의 실행이 아직 끝나지 않았습니다.');
    }
    const started = this.#now();
    const reviewModel = this.#stageModel('REVIEW');
    // 차례 사이에도 실행 중으로 보이게 처음부터 정보를 둔다(차례가 돌 때는 그 차례의 모델로 바뀐다)
    const run: ActiveRun = { killed: false, info: { ...reviewModel, stage: 'REVIEW', startedAt: started }, stop: null };
    this.#active.set(request.sessionId, run);
    try {
      const reviewed = await runReview(
        {
          pass: async (spec): Promise<PassRun> => {
            const messages: StreamMessage[] = [];
            const outcome = await this.#runOnce({
              request: { cwd: request.cwd, sessionId: spec.sessionId, resume: false, prompt: spec.prompt, listener: request.listener ?? null, stage: 'REVIEW' },
              run,
              stage: 'REVIEW',
              resume: false,
              model: spec.model,
              effort: spec.effort,
              review: { skill: spec.skill, messages },
            });
            return { result: outcome.result, messages, modelMissing: outcome.modelMissing, limit: outcome.limit };
          },
          support: () => this.reviewSupport(),
          models: () => reviewModel,
          fallbackModel: FALLBACK_MODEL,
          modelUnavailable: isModelUnavailable,
          noteLimit: (limit) => this.#noteLimit(limit),
          killed: () => run.killed,
          newId: randomUUID,
        },
        request,
      );
      this.#stats.ok(this.#now() - started);
      return reviewed;
    } catch (e) {
      // 사용자 중단과 사용량 한도는 연동의 "실패"가 아니다
      if (!run.killed && !(e instanceof UsageLimitError)) {
        this.#stats.error(e);
      }
      throw e;
    } finally {
      this.#active.delete(request.sessionId);
    }
  }

  /**
   * `/code-review`(Claude Code 자신의 명령)를 쓸 수 있는가. 토큰을 쓰지 않는다: 아무 입력도 보내지 않는 세션을 띄워 명령 목록만 묻고 끊는다
   * (실측: 0.4초에 답, assistant·result 메시지 없음). **「있다」만 기억한다**: 「없다」를 기억하면 Claude Code 를 올린 뒤에도(스스로도 자주
   * 올라간다) 플랫폼을 다시 띄울 때까지 내장 리뷰어만 돈다 — 없다·모른다(Claude Code 를 못 띄움·상한)는 다음에 다시 묻는다(리뷰·설치 점검이
   * 드물게 부르니 1초 안팎의 비용은 받아들인다). 기억한 「있다」 뒤에 명령이 사라진 경우는 리뷰가 init 을 보고 내장 리뷰어로 대신한다.
   * 같은 때 들어온 물음은 하나로 합친다.
   */
  async reviewSupport(): Promise<boolean | null> {
    if (this.#reviewSupported) {
      return true;
    }
    this.#supportProbe ??= this.#probeSupport().finally(() => {
      this.#supportProbe = null;
    });
    const answer = await this.#supportProbe;
    if (answer === true) {
      this.#reviewSupported = true;
    }
    return answer;
  }

  async #probeSupport(): Promise<boolean | null> {
    const limit = deadline(this.#deps.supportTimeoutMs ?? SUPPORT_TIMEOUT_MS);
    const controller = new AbortController();
    const child: ChildState = { pid: undefined, spawned: false, spawnedAt: 0, stderr: '', exited: false, exitCode: null, signal: null, onExit: null };
    // 아무것도 내지 않는 입력 — 끊을 때 풀어 준다
    const release = Promise.withResolvers<void>();
    const silent = (async function* (): AsyncGenerator<never> {
      await release.promise;
    })();
    let drained: Promise<void> = Promise.resolve();
    try {
      // 리뷰 세션과 같은 옵션·환경으로 묻는다(다른 설정으로 물으면 답이 달라질 수 있다 — 슬래시 명령을 끄면 명령이 없다)
      const options: Options = {
        ...this.#reviewIsolation(true),
        cwd: tmpdir(),
        pathToClaudeCodeExecutable: this.#executable(),
        env: sessionEnv(cleanEnv(this.#deps.osEnv ?? process.env), { port: this.#deps.port, teams: false, timeoutMs: 0, blockCredentials: emptyGhConfigDir() }),
        abortController: controller,
        spawnClaudeCodeProcess: (spawnOptions) => this.#track(child, Date.now(), this.#spawn(spawnOptions)),
        strictMcpConfig: true,
        disallowedTools: disallowedTools('REVIEW', false, false, false, { runDir: this.#deps.runDir }),
        allowedTools: [...REVIEW_TOOLS],
        permissionMode: permissionMode(null, 'REVIEW', false),
      };
      const handle = this.#query({ prompt: silent, options });
      // 메시지를 읽어 주지 않으면 SDK 가 답을 내지 못한다. 끊으면 스트림이 예외로 끝난다(`Operation aborted`) — 삼킨다
      drained = (async () => {
        try {
          for await (const _ of handle) {
            // 입력을 보내지 않으니 init 말고는 올 것이 없다
          }
        } catch {
          // 끊겨서 끝난 것
        }
      })();
      const ask = handle.supportedCommands?.bind(handle);
      if (ask === undefined) {
        return null;
      }
      const expired = new Promise<null>((resolve) => limit.signal.addEventListener('abort', () => resolve(null)));
      const commands = await Promise.race([ask(), expired]);
      return commands === null ? null : commands.some((c) => c.name === REVIEW_COMMAND && c.builtin === true);
    } catch (e) {
      log.warn(`claude(agent) /code-review 확인 실패: ${e instanceof Error ? e.name : typeof e}`);
      return null;
    } finally {
      limit.clear();
      release.resolve();
      controller.abort();
      const gave = Promise.withResolvers<void>();
      const timer = setTimeout(() => gave.resolve(), this.#timing.stopGraceMs);
      await Promise.race([drained, gave.promise]);
      clearTimeout(timer);
      if (child.pid !== undefined && !child.exited) {
        await (this.#deps.killTree ?? killTree)(child.pid);
      }
    }
  }

  async run(request: RunRequest): Promise<RunResult> {
    if (this.#active.has(request.sessionId)) {
      throw new AgentError('claude(agent) 실행 실패: 같은 세션의 실행이 아직 끝나지 않았습니다.');
    }
    const run: ActiveRun = { killed: false, info: null, stop: null };
    this.#active.set(request.sessionId, run);
    const started = this.#now();
    try {
      const result = await this.#withFallback(request, run);
      // 사용자가 끊은 실행은 성공도 실패도 아니다
      if (!run.killed) {
        if (result.error) {
          this.#stats.error(new AgentError(result.text.slice(0, 200)));
        } else {
          this.#stats.ok(this.#now() - started);
        }
      }
      return result;
    } catch (e) {
      // 사용자 중단과 사용량 한도는 연동의 "실패"가 아니다
      if (!run.killed && !(e instanceof UsageLimitError)) {
        this.#stats.error(e);
      }
      throw e;
    } finally {
      this.#active.delete(request.sessionId);
    }
  }

  // ── 실행 ─────────────────────────────

  /** 단계의 모델로 실행하고, 그 모델을 쓸 수 없으면 같은 세션을 이어 대체 모델로 한 번 더 실행한다. */
  async #withFallback(request: RunRequest, run: ActiveRun): Promise<RunResult> {
    const stage = request.stage ?? 'ANALYZE';
    let { model, effort } = this.#stageModel(stage);
    const overrides = request.overrides ?? null;
    if (!blank(overrides?.model)) {
      model = overrides!.model!.trim();
    }
    if (!blank(overrides?.effort)) {
      effort = overrides!.effort!.trim();
    }

    const first = await this.#runOnce({ request, run, stage, resume: request.resume, model, effort });
    const unavailable = first.modelMissing || isModelUnavailable(first.result.text);
    if (!first.result.error || !unavailable || model.toLowerCase() === FALLBACK_MODEL) {
      return first.result;
    }
    emit(request.listener, 'ERROR', `⚠ 모델 '${model}' 사용 불가(권한 없음 또는 미지원) → '${FALLBACK_MODEL}' 로 대체 실행`, first.result.text);
    // 거부된 실행도 세션 파일은 만든다. 같은 id 로 새로 시작하면 "already in use" 로 거부되므로 이어서 실행한다(실측)
    return (await this.#runOnce({ request, run, stage, resume: true, model: FALLBACK_MODEL, effort })).result;
  }

  /** 단계의 모델·노력(설정 탭 「에이전트」). */
  #stageModel(stage: Stage): { model: string; effort: string } {
    const m = this.#deps.settings.models();
    switch (stage) {
      case 'REVIEW':
        return { model: m.reviewModel, effort: m.reviewEffort };
      case 'VERIFY':
        return { model: m.verifyModel, effort: m.verifyEffort };
      case 'ANALYZE':
        return { model: m.designModel, effort: m.designEffort };
      default:
        return { model: m.devModel, effort: m.devEffort };
    }
  }

  /**
   * PR 리뷰 세션을 사용자·프로젝트 설정에서 떼어 놓는 SDK 옵션(다른 단계와 다른 것만). Claude Code 2.1.337 실측:
   * - `settingSources: []` — 사용자·프로젝트의 settings.json(훅·allow 규칙·플러그인 스킬)과 CLAUDE.md 를 싣지 않는다. `['user']` 만 줘도
   *   사용자 설정의 allow 규칙이 `dontAsk` 에서 통해 허용 목록에 없는 `git add -A` 가 돌았다. `[]` 여도 구독 로그인과 내장 명령은 그대로다.
   * - `autoMemoryEnabled: false` — 자동 메모리(작업트리는 기준 저장소의 메모리 폴더를 함께 쓴다)를 읽지도 쓰지도 않는다.
   * - `/code-review` 를 부르는 차례만 슬래시 명령을 켠다: `--disable-slash-commands` 가 있으면 `Skill` 도구가 없다. `skills` 로 그 스킬 하나만 연다.
   */
  #reviewIsolation(skill: boolean): Partial<Options> {
    return {
      settingSources: [],
      settings: { autoMemoryEnabled: false },
      ...(skill ? { skills: [REVIEW_COMMAND] } : { extraArgs: { 'disable-slash-commands': null } }),
    };
  }

  /** 한도에 걸렸음을 적고 리셋 시각을 돌려준다(리셋 시각을 모르면 안내 글에서 읽는다). */
  #noteLimit(limit: LimitSignal): Date {
    return this.#deps.usage.noteLimit(limit.until ?? parseReset(limit.text, new Date(this.#now())), limit.text);
  }

  async #runOnce(once: Once): Promise<OnceOutcome> {
    const { request, run, stage, resume, model, effort } = once;
    if (run.killed) {
      throw new AgentError('claude(agent) 실패 (exit=중단): 시작하기 전에 중단을 요청받았습니다.');
    }
    const { config, settings } = this.#deps;
    const overrides = request.overrides ?? null;
    const source = blank(overrides?.source) ? 'agent' : overrides!.source!.trim();
    const maintain = source === 'maintain';
    // PR 리뷰: 사용자 설정·MCP·스킬 안내를 싣지 않고, 허용 목록은 요청과 무관하게 정해진 것만 쓴다
    const review = stage === 'REVIEW';
    const access = review ? null : (overrides?.access ?? null);
    const permission = access?.permission ?? null;
    const ask = permission?.mode === 'ask' ? permission.decide : null;

    const timeoutMs = positive(overrides?.timeoutMs) ?? stageTimeout(config, stage);
    const maxTurns = positive(overrides?.maxTurns) ?? (stage === 'FIX' && config.fixMaxTurns > 0 ? config.fixMaxTurns : config.maxTurns);
    const idleMs = config.idleTimeoutMs;
    // 리뷰는 설정과 무관하게 팀 에이전트를 쓰지 않는다
    const teams = review ? false : settings.teams();
    // 플랫폼 관리 세션에는 사용자 MCP 를 싣지 않는다. 판정을 내는 세션(검증 리뷰어·PR 리뷰)에도 싣지 않는다 —
    // 판정이 바깥 서버의 답에 흔들리지 않게, 리뷰가 MCP 로 밖에 쓰지 못하게
    const mcp = maintain || review || stage === 'VERIFY' ? null : (this.#deps.mcpFor?.(access?.mcpServers ?? null) ?? null);
    const system = [
      (request.systemAppend ?? '').trim(),
      // 리뷰 세션에는 스킬 안내를 싣지 않는다(맞춤 규칙은 규칙 차례의 프롬프트로만 간다)
      review ? '' : (this.#deps.skillNote?.(skillStageKey(stage, source), access?.skills ?? []) ?? ''),
      stageNote(stage),
      mcp === null ? '' : mcp.usageHint + (source === 'workspace' ? '' : MCP_NOTE),
    ]
      .filter((part) => part.trim() !== '')
      .join('\n\n');

    // 작업 디렉터리 밖에서 열어 줄 자리: 부르는 쪽이 준 것 + 스킬 파일(스킬 안내가 읽으라고 한다). PR 리뷰는 작업트리만 읽는다
    const scope: PathScope = review
      ? {}
      : { readDirs: [...(request.readDirs ?? []), ...(blank(this.#deps.skillsDir) ? [] : [this.#deps.skillsDir])], writeDirs: request.writeDirs ?? [] };

    const started = this.#now();
    const stream = new RunStream(request.cwd, request.listener ?? null, this.#now, (info) => this.#deps.usage.notePlan(info));
    const controller = new AbortController();
    const child: ChildState = { pid: undefined, spawned: false, spawnedAt: 0, stderr: '', exited: false, exitCode: null, signal: null, onExit: null };

    const options: Options = {
      cwd: request.cwd,
      pathToClaudeCodeExecutable: this.#executable(),
      // 비밀 변수를 지운 환경에 앱이 일부러 주는 값만 얹는다. `env` 를 주지 않으면 SDK 가 process.env 를 통째로 넘긴다
      env: sessionEnv(cleanEnv(this.#deps.osEnv ?? process.env), {
        mcpEnv: mcp?.env,
        port: this.#deps.port,
        teams,
        timeoutMs,
        // 이슈 에이전트·질의 세션은 사용자의 git·gh 인증을 끊는다(작업 공간·플랫폼 관리는 사용자의 도구를 그대로 쓴다)
        blockCredentials: maintain || source === 'workspace' ? null : emptyGhConfigDir(),
      }),
      abortController: controller,
      spawnClaudeCodeProcess: (spawnOptions) => this.#track(child, Date.now(), this.#spawn(spawnOptions)),
      // 사용자·프로젝트의 MCP 설정과 claude.ai 커넥터를 싣지 않는다(주는 서버만)
      strictMcpConfig: true,
      // 네이티브 스킬·슬래시 명령을 끈다(스킬은 플랫폼 스킬로 싣는다). 예외는 `/code-review` 를 부르는 리뷰 차례뿐이다
      ...(review ? this.#reviewIsolation(once.review?.skill === true) : { extraArgs: { 'disable-slash-commands': null } }),
      disallowedTools: disallowedTools(stage, maintain, settings.subagents(), teams, { runDir: this.#deps.runDir }),
      // 이름만 적은 파일 도구는 작업 디렉터리(와 밖의 자리) 안으로 묶는다 — 이름만 허용하면 밖도 읽히고 써진다(실측)
      allowedTools: review ? [...REVIEW_TOOLS] : allowList(scopeFileTools(request.allowedTools, scope), mcp?.tools, ask !== null),
      permissionMode: permissionMode(permission, stage, maintain),
      // snapshot: false — 이어 쓴 세션에도 지금의 덧붙임(스킬·MCP 안내)이 반영된다. 기본값이면 처음 것을 계속 쓴다(실측)
      systemPrompt: { type: 'preset', preset: 'claude_code', snapshot: false, ...(system === '' ? {} : { append: system }) },
      ...(resume ? { resume: request.sessionId } : { sessionId: request.sessionId }),
    };
    if (!blank(model)) {
      options.model = model;
    }
    if (!blank(effort)) {
      options.effort = effort as Options['effort'];
    }
    if (maxTurns > 0) {
      options.maxTurns = maxTurns;
    }
    if (mcp !== null) {
      options.mcpServers = mcp.servers as Options['mcpServers'];
    }
    if (permission?.mode === 'bypass') {
      options.allowDangerouslySkipPermissions = true;
    }
    // Claude Code 의 설정 폴더(넘친 출력 파일 자리): 세션 환경의 CLAUDE_CONFIG_DIR, 없으면 세션 환경의 HOME(없으면 이 프로세스의 홈) 아래
    const configDir = options.env?.CLAUDE_CONFIG_DIR ?? join(options.env?.HOME ?? homedir(), '.claude');
    if (ask !== null) {
      const files = askFreeFileTools(request.allowedTools);
      const free = askFreeNames(request.allowedTools);
      // 파일 도구는 작업 디렉터리와 밖의 자리 안일 때만 묻지 않는다(밖이면 사용자에게 묻는다). 이 세션의 넘친 출력 파일도 묻지 않는다
      const isFree = (tool: string, input: unknown) =>
        free.has(tool) ||
        (files.has(tool) && (fileCallInScope(tool, input, request.cwd, scope) || ownToolResult(tool, input, request.cwd, request.sessionId, configDir)));
      this.#gateWithAsk(options, isFree, ask, stream);
    } else if (!review && permission?.mode !== 'bypass') {
      this.#guardScope(options, request, scope, configDir);
    }

    // ── 멈추기: 상한 초과와 강제 중단은 프로세스 트리를 죽이고, 사용자 중단은 먼저 부드럽게 멈춘다
    let stopped: { readonly kind: 'timeout' } | { readonly kind: 'idle'; readonly idleMs: number } | null = null;
    let forced = false;
    let finished = false;
    let handle: QueryHandle | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const abandoned = Promise.withResolvers<void>();
    const forceStop = async (): Promise<void> => {
      if (forced || finished) {
        return;
      }
      forced = true;
      if (child.pid !== undefined && !child.exited) {
        // 세션이 띄운 명령까지 죽인다(목록은 세션을 죽이기 전에 뜬다)
        await (this.#deps.killTree ?? killTree)(child.pid);
      }
      if (finished) {
        return; // 목록을 뜨는 사이에 실행이 끝났다 — 정리는 끝낸 쪽이 했다
      }
      controller.abort();
      timers.push(setTimeout(() => abandoned.resolve(), this.#timing.stopGraceMs));
    };
    run.stop = () => {
      const interrupt = handle?.interrupt?.bind(handle);
      if (interrupt === undefined || !child.spawned) {
        void forceStop();
        return;
      }
      // 끼어들기로 멈추면 그때까지의 토큰 수가 든 결과가 온다. 제때 안 끝나면 강제 종료
      interrupt().catch(() => undefined);
      timers.push(setTimeout(() => void forceStop(), this.#timing.killGraceMs));
    };
    const deadline = started + timeoutMs;
    const watchdog = setInterval(() => {
      if (stopped !== null || forced || finished) {
        return;
      }
      const at = this.#now();
      if (stream.resultAt !== null) {
        // 결과를 이미 받았다. 상한을 더 세지 않고, 프로세스가 끝나지 않으면(종료 훅·남은 백그라운드 작업) 정리만 한다
        if (at - stream.resultAt >= this.#timing.resultGraceMs) {
          void forceStop();
        }
        return;
      }
      const idle = at - stream.lastActivityAt;
      if (at >= deadline) {
        stopped = { kind: 'timeout' };
      } else if (idleMs > 0 && stream.waiting === 0 && idle >= idleMs) {
        // 사용자의 답을 기다리는 동안은 출력이 없는 것이 정상이다
        stopped = { kind: 'idle', idleMs: idle };
      }
      if (stopped !== null) {
        void forceStop();
      }
    }, this.#timing.tickMs);
    // 리뷰는 요청 전체(여러 차례)의 정보를 이미 두었다 — 차례가 끝나면 그것으로 되돌린다
    const outerInfo = run.info;
    run.info = { model, effort, stage, startedAt: outerInfo?.startedAt ?? started };

    let streamError: unknown = null;
    try {
      const consume = (async () => {
        try {
          handle = this.#query({ prompt: request.prompt, options });
          for await (const message of handle) {
            once.review?.messages.push(message as StreamMessage);
            stream.handle(message as StreamMessage);
          }
        } catch (e) {
          streamError = e;
        }
      })();
      await Promise.race([consume, abandoned.promise]);
      // 스트림이 끝난 직후에는 종료 코드가 아직 안 왔을 수 있다
      await exitOf(child, 2000);
    } finally {
      finished = true;
      clearInterval(watchdog);
      timers.forEach(clearTimeout);
      run.stop = null;
      run.info = outerInfo;
      if (stream.cliVersion !== null) {
        this.#cliVersion = stream.cliVersion;
      }
      if (child.pid !== undefined) {
        // 끝난 뒤에도 남은 자손(빌드·node)이 작업 폴더의 파일을 잡지 않게
        await (child.exited ? (this.#deps.killOrphansOf ?? killOrphansOf)(child.pid, child.spawnedAt) : (this.#deps.killTree ?? killTree)(child.pid));
      }
    }

    const elapsed = this.#now() - started;
    const raw = stream.result;
    if (raw === null) {
      // 상한 오류는 결과가 없을 때만이다 — 결과가 왔으면 끝난 작업이니 결과와 토큰 기록을 살린다
      const timedOut = stopped as { kind: 'timeout' } | { kind: 'idle'; idleMs: number } | null;
      if (timedOut?.kind === 'timeout') {
        throw new AgentTimeoutError(false, timeoutMs, stream.toolCalls, elapsed);
      }
      if (timedOut?.kind === 'idle') {
        throw new AgentTimeoutError(true, timedOut.idleMs, stream.toolCalls, elapsed);
      }
      throw failure(child, streamError, stream.lastMessage);
    }
    if (isSessionMissing(raw, child.stderr)) {
      // 이어 쓸 세션이 없다. 부르는 쪽이 이 글(`no conversation found`)을 보고 새 세션으로 다시 실행한다 →
      // stderr 에 다른 글(훅 출력·경고)이 있어도 result 의 오류 글이 빠지지 않게 앞에 둔다
      throw failure(child, null, stream.lastMessage, errorsOf(raw));
    }

    const parsed = parseResult(raw, stream.toolCalls, elapsed);
    // 리뷰는 일의 거의 전부가 포크 안에서 돈다 — 포크의 호출까지 합친 토큰 수를 쓴다
    const result = once.review === undefined ? parsed : withModelUsage(parsed, raw);
    // 답 없이 끝난 실행(오류·빈 글·0턴)인가 — 글이 한도 문구와 닮았다는 것만으로는 이때만 한도로 본다
    const unanswered = result.error || result.text.trim() === '' || result.turns === 0;
    const byText = stream.sawLimit || isLimitText(result.text);
    // 리뷰의 답은 대상 코드를 설명하는 글이라 한도 문구를 인용하기 쉽다(한도 문구를 다루는 코드의 리뷰) — 리뷰 차례는 구조화된 신호
    // (한도 이벤트의 거부·`rate_limit` 오류)만 그대로 믿고, 글 일치는 답 없이 끝났을 때만 한도로 넘긴다
    const limit = once.review === undefined ? byText : stream.sawLimitSignal || (byText && unanswered);
    const ref = basename(request.cwd);
    this.#deps.usage.record({
      source,
      stage,
      model,
      ref,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreateTokens: result.cacheCreateTokens,
      limitHit: limit,
    });
    log.info(
      `claude(agent) 완료 cwd=${ref} resume=${resume} turns=${result.turns} tools=${result.toolCalls} ${tokensText(result)} ${elapsed}ms error=${result.error} limit=${limit}`,
    );
    // 답이 온 실행의 글(리뷰 원문)은 한도 안내가 아니다 — 리셋 시각을 거기서 읽지 않게 싣지 않는다
    const signal: LimitSignal | null = limit
      ? { text: stream.limitText ?? (unanswered && result.text.trim() !== '' ? result.text : 'Claude 구독 사용량 한도'), until: stream.limitUntil }
      : null;
    if (once.review !== undefined) {
      // 리뷰 차례는 한도를 던지지 않는다 — 그 차례가 온전했는지를 보고 `review.ts` 가 정한다
      return { result, modelMissing: stream.modelMissing, limit: signal };
    }
    if (signal !== null && unanswered) {
      throw new UsageLimitError(signal.text, this.#noteLimit(signal), stream.toolCalls);
    }
    return { result, modelMissing: stream.modelMissing, limit: null };
  }

  /**
   * 범위 지킴(3.8.2, PR #46 검수): 허용 목록을 쓰는 세션(`dontAsk`·`acceptEdits` — 분석·수정·검증·질의·플랫폼 관리)의 PreToolUse 훅이
   * 작업 폴더와 연 자리 밖의 파일 도구 호출을 거부한다. 이 세션들은 사용자·대상 저장소의 Claude Code 설정을 함께 싣는데, 그 설정의
   * 이름만 적은 `Read` 허용이나 `additionalDirectories` 가 경로 규칙을 비켜 가기 때문이다(훅의 거부가 설정의 허용보다 앞선다).
   * 설정(`*_TOOLS`)에 일부러 적은 경로 규칙의 자리와 같은 세션의 넘친 출력 파일은 연다. 서브 에이전트·포크의 호출에도 걸린다 —
   * 포크는 바깥 세션과 id 가 다를 수 있어 훅 입력의 `session_id` 도 넘친 출력의 주인으로 본다.
   * PR 리뷰는 걸지 않는다(설정을 싣지 않아 우회 길이 없다), 「바로 실행」도 걸지 않는다(사용자가 고른 전권).
   */
  #guardScope(options: Options, request: RunRequest, scope: PathScope, configDir: string): void {
    const explicit = explicitRuleRoots(request.allowedTools);
    const guard = {
      cwd: request.cwd,
      scope: {
        readDirs: [...(scope.readDirs ?? []), ...(explicit.readDirs ?? [])],
        writeDirs: [...(scope.writeDirs ?? []), ...(explicit.writeDirs ?? [])],
      },
      configDir,
    };
    options.hooks = {
      PreToolUse: [
        {
          hooks: [
            async (input) => {
              const { tool_name: tool, tool_input: args, session_id: sid } = input as { tool_name?: unknown; tool_input?: unknown; session_id?: unknown };
              const sessionIds = typeof sid === 'string' && sid !== request.sessionId ? [request.sessionId, sid] : [request.sessionId];
              if (typeof tool !== 'string' || scopeGuardDecision(tool, args, { ...guard, sessionIds }) !== 'deny') {
                return {};
              }
              return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: OUT_OF_SCOPE_REASON } };
            },
          ],
        },
      ],
    };
  }

  /**
   * 「확인 후 실행」: 묻지 않는 호출(`isFree`)과 세션 안에서만 도는 도구(`ASK_INTERNAL_TOOLS`) 밖의 모든 호출을 `ask` 로 보낸다.
   *
   * 권한 방식만으로는 읽기 전용으로 분류된 셸 명령(`ls`·`cat`·`git log`)이 묻지 않고 돈다(실측) →
   * 훅이 그 호출들에도 "묻기"를 돌려줘 확인 콜백을 거치게 한다. 금지 목록은 그보다 먼저 적용된다.
   * 허용 목록은 비운다: 이름만 적은 허용 항목은 콜백보다 먼저 통과시킨다 — 그 호출들은 콜백에서 바로 허용한다.
   * 파일 도구는 경로까지 보고 정한다(작업 디렉터리 밖이면 묻는다 — 3.8.2 전에는 이름만 보고 밖도 묻지 않고 읽혔다).
   * 세션 안에서만 도는 도구는 훅이 손대지 않고 Claude Code 의 판단에 맡긴다(그래도 권한을 물어 오면 사용자에게 묻는다).
   */
  #gateWithAsk(options: Options, isFree: (tool: string, input: unknown) => boolean, ask: AskHandler, stream: RunStream): void {
    options.allowedTools = [];
    options.hooks = {
      PreToolUse: [
        {
          hooks: [
            async (input) => {
              const { tool_name: tool, tool_input: args } = input as { tool_name?: unknown; tool_input?: unknown };
              if (typeof tool === 'string' && (isFree(tool, args) || ASK_INTERNAL_TOOLS.has(tool))) {
                return {};
              }
              return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '실행 전 확인' } };
            },
          ],
        },
      ],
    };
    options.canUseTool = async (toolName, input, context) => {
      if (isFree(toolName, input)) {
        return { behavior: 'allow', updatedInput: input };
      }
      // 답을 기다리는 동안은 세션의 출력이 없다 → 무응답 감시를 쉬고, 답이 온 때부터 다시 잰다
      stream.waiting++;
      try {
        const decision = await ask(toolName, input, { signal: context.signal, toolUseId: context.toolUseID });
        if (decision.allow) {
          return { behavior: 'allow', updatedInput: input };
        }
        const reason = blank(decision.message) ? '사용자가 이 작업을 허용하지 않았습니다.' : `사용자가 허용하지 않았습니다: ${decision.message}`;
        return { behavior: 'deny', message: reason };
      } catch (e) {
        // 확인을 받지 못하면 실행하지 않는다
        return { behavior: 'deny', message: `확인을 받지 못해 실행하지 않았습니다: ${(e as Error).message}` };
      } finally {
        stream.waiting--;
        stream.touch();
      }
    };
  }

  #track(state: ChildState, spawnedAt: number, child: ReturnType<SpawnFn>): SpawnedProcess {
    state.spawned = true;
    state.spawnedAt = spawnedAt;
    state.pid = child.pid;
    child.stderr?.on('data', (chunk: unknown) => {
      const text = `${state.stderr}${String(chunk)}`;
      state.stderr = text.length > STDERR_KEEP ? text.slice(-STDERR_KEEP) : text;
    });
    child.on('exit', (code, signal) => {
      state.exited = true;
      state.exitCode = code;
      state.signal = signal;
      state.onExit?.();
    });
    // 띄우지 못했을 때(실행 파일 없음 등)의 오류는 SDK 가 스트림의 예외로 알린다. 받는 곳이 없으면 프로세스가 죽는다
    child.on('error', () => undefined);
    return child;
  }

  #executable(): string {
    return this.#deps.executable?.() ?? this.#deps.config.exeCommand ?? findClaude(this.#deps.config.cliCommand);
  }
}

function defaultSpawn(options: SpawnOptions): ReturnType<SpawnFn> {
  const child = nodeSpawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.setEncoding('utf8');
  return child;
}

function stageTimeout(config: AgentConfig, stage: Stage): number {
  if (stage === 'FIX' && config.fixTimeoutMs > 0) {
    return config.fixTimeoutMs;
  }
  // PR 리뷰도 독립 리뷰어의 상한을 쓴다(차례마다)
  if ((stage === 'VERIFY' || stage === 'REVIEW') && config.reviewerTimeoutMs > 0) {
    return config.reviewerTimeoutMs;
  }
  return config.timeoutMs;
}

/** 결과 글이 "그 모델을 쓸 수 없다"는 뜻인지. */
export function isModelUnavailable(text: string): boolean {
  return text.includes('issue with the selected model') || text.includes('unrecognized_model');
}

function isSessionMissing(result: StreamMessage, stderr: string): boolean {
  return result.is_error === true && result.num_turns === 0 && /no conversation found/i.test(`${errorsOf(result)}\n${stderr}`);
}

function errorsOf(result: StreamMessage): string {
  return Array.isArray(result.errors) ? result.errors.filter((e) => typeof e === 'string').join(' / ') : '';
}

/**
 * 결과 없이 끝난 실행의 오류. 글의 틀(`claude(agent) 실패 (exit=N): <stderr> / 마지막 출력: …`)은 부르는 쪽이 본다.
 */
function failure(child: ChildState, streamError: unknown, lastMessage: string, resultErrors = ''): AgentError {
  const reason = streamError instanceof Error ? streamError.message : streamError == null ? '' : String(streamError);
  if (child.pid === undefined) {
    return new AgentError(`claude(agent) 실행 실패: ${reason || 'Claude Code 를 띄우지 못했습니다.'}`);
  }
  const stderr = child.stderr.trim();
  // result 가 알려 준 오류가 먼저다. stderr 가 같은 글을 담고 있으면 한 번만 싣는다
  const detail = resultErrors === '' ? stderr || reason : stderr === '' || stderr.includes(resultErrors) ? resultErrors : `${resultErrors} / ${stderr}`;
  const last = abbreviate(lastMessage, 400);
  if (child.exitCode === 0) {
    return new AgentError(`claude(agent) result 이벤트 없음: ${abbreviate(detail, 400)} / 마지막 출력: ${last}`);
  }
  const exit = child.exitCode ?? child.signal ?? '알 수 없음';
  return new AgentError(`claude(agent) 실패 (exit=${exit}): ${abbreviate(detail, 800)} / 마지막 출력: ${last}`);
}

/** 프로세스가 끝나기를 잠깐 기다린다(띄운 적이 없거나 이미 끝났으면 바로). */
function exitOf(child: ChildState, waitMs: number): Promise<void> {
  if (!child.spawned || child.pid === undefined || child.exited) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    child.onExit = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

function emit(listener: Listener | null | undefined, kind: Parameters<Listener>[0], message: string, detail: string | null): void {
  try {
    listener?.(kind, message, detail);
  } catch {
    // 받는 쪽의 예외는 실행을 멈추지 않는다
  }
}

function blank(s: string | null | undefined): s is null | undefined | '' {
  return s == null || s.trim() === '';
}

function positive(n: number | null | undefined): number | null {
  return n != null && n > 0 ? n : null;
}

function abbreviate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
