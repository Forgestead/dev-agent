import type { StreamMessage } from '@forgestead/agent-core/claude/stream.ts';
import { realPathOr } from '@forgestead/agent-core/platform/real-path.ts';

import type { ReviewEngine } from '../../api/agent.ts';
import {
  AgentError,
  AgentTimeoutError,
  type Listener,
  type ReviewPass,
  type ReviewRequest,
  type ReviewRun,
  type RunResult,
  UsageLimitError,
} from '../coding-agent.ts';
import { codeReviewAvailable, detectCodeReview, type DetectContext, detectDiffReview } from './review-detect.ts';
import { builtinReviewPrompt, codeReviewPrompt, rulesReviewPrompt } from './review-prompts.ts';

/**
 * PR 리뷰 한 번(`CodingAgent.review`)의 흐름: 주 차례(`/code-review`, 없으면 내장 리뷰어) → 맞춤 규칙 차례(규칙이 있고 주 차례가 온전했을 때).
 * 세션을 띄우고 상한·중단·사용량 기록을 맡는 일은 엔진({@link ReviewHost} — `sdk-agent.ts`)이 하고, 여기는 차례를 잇고 결과를 가린다.
 *
 * 오류 규약(포트의 `review` 주석과 같다): 온전하지 않게 끝난 차례는 예외가 아니라 `ran=false` 다. 주 차례의 상한은 엔진이 던지는
 * `AgentTimeoutError` 그대로, 한도 신호를 봤고 주 차례가 온전하지 않으면 `UsageLimitError`, 중단됐으면 `AgentError`(남은 차례를 시작하지 않는다).
 * 규칙 차례의 상한·엔진 오류·한도는 던지지 않고 그 차례만 `ran=false` 로 돌려준다(온전했던 주 차례의 결과를 살린다).
 */

/** 한도 신호(엔진이 스트림에서 읽은 것). */
export interface LimitSignal {
  readonly text: string;
  readonly until: Date | null;
}

/** 한 차례를 돌린 결과. */
export interface PassRun {
  /** 토큰 수는 포크 안의 호출까지 합친 것이다. */
  readonly result: RunResult;
  readonly messages: readonly StreamMessage[];
  /** 고른 모델을 쓸 수 없다는 신호. */
  readonly modelMissing: boolean;
  readonly limit: LimitSignal | null;
}

export interface PassSpec {
  /** 이 차례의 Claude 세션 id(새 세션). */
  readonly sessionId: string;
  readonly prompt: string;
  /** `/code-review` 를 부르는 차례인가(`Skill` 도구를 켠다). 아니면 다른 단계처럼 슬래시 명령을 끈다. */
  readonly skill: boolean;
  readonly model: string;
  readonly effort: string;
}

/** 리뷰가 엔진에 시키는 일. */
export interface ReviewHost {
  /** REVIEW 단계의 세션 하나를 끝까지 돌린다. 상한 초과·결과 없는 종료는 예외로 온다. 한도는 예외가 아니라 `limit` 으로 온다. */
  pass(spec: PassSpec): Promise<PassRun>;
  /** `/code-review` 를 쓸 수 있는가(모르면 null). */
  support(): Promise<boolean | null>;
  /** 리뷰 모델·노력(설정). */
  models(): { readonly model: string; readonly effort: string };
  /** 모델을 쓸 수 없을 때 대신 쓸 모델. */
  readonly fallbackModel: string;
  /** 결과 글이 「그 모델을 쓸 수 없다」는 뜻인가. */
  modelUnavailable(text: string): boolean;
  /** 한도에 걸렸음을 적고 리셋 시각을 돌려준다. */
  noteLimit(limit: LimitSignal): Date;
  /** 이 리뷰가 중단됐는가(`kill`). */
  killed(): boolean;
  newId(): string;
}

const KILLED = 'claude(agent) 실패 (exit=중단): 리뷰가 중단됐습니다.';

export async function runReview(host: ReviewHost, request: ReviewRequest): Promise<ReviewRun> {
  const context: DetectContext = { level: request.level, base: request.base, cwd: [...new Set([request.cwd, realPathOr(request.cwd)])] };
  const listener = request.listener ?? null;
  const { effort } = host.models();
  // 고른 모델을 쓸 수 없으면 대체 모델로 바뀌고, 남은 차례도 그 모델로 돈다
  let { model } = host.models();
  let total = emptyResult();
  /** 요청의 id 는 첫 세션에 쓰고, 그 뒤의 세션(대체 실행·규칙 차례)은 새 id 를 만든다. */
  let nextId: string | null = request.sessionId;
  const stopIfKilled = (): void => {
    if (host.killed()) {
      throw new AgentError(KILLED);
    }
  };

  /** 한 차례를 돌린다(고른 모델을 쓸 수 없으면 대체 모델로 새 세션에서 한 번 더). */
  const once = async (engine: ReviewEngine, prompt: string): Promise<{ run: PassRun; pass: ReviewPass }> => {
    for (;;) {
      stopIfKilled();
      const run = await host.pass({ sessionId: nextId ?? host.newId(), prompt, skill: engine === 'code-review', model, effort });
      nextId = null;
      total = add(total, run.result);
      stopIfKilled();
      const unavailable = run.result.error && (run.modelMissing || host.modelUnavailable(run.result.text));
      if (unavailable && model.toLowerCase() !== host.fallbackModel) {
        emit(
          listener,
          'ERROR',
          `⚠ 모델 '${model}' 사용 불가(권한 없음 또는 미지원) → '${host.fallbackModel}' 로 대체 실행`,
          run.result.text,
        );
        model = host.fallbackModel;
        continue;
      }
      const pass = engine === 'code-review' ? detectCodeReview(run.messages, context) : detectDiffReview(run.messages, engine, context);
      return { run, pass };
    }
  };

  stopIfKilled();
  const supported = await host.support();

  // ── 주 차례: /code-review. 쓸 수 없으면(확인된 것이든, 돌려 보니 Skill 도구·명령이 없든) 내장 리뷰어로 대신한다.
  //    쓸 수는 있는데 온전히 돌지 않았어도(한도가 아니면) 내장 리뷰어로 한 번 더 본다 — low 는 「도구 호출 한 번」이라, 포크가 괄호로 묶은
  //    `(git diff …; git diff HEAD) -- …` 를 골라 권한에 걸리면 다른 꼴로 다시 읽지 않고 포기한다. 같은 문맥이면 같은 꼴을 되풀이해
  //    (실측: 엔진 smoke 에서 두 번 연달아) /code-review 를 다시 부르는 것으로는 풀리지 않는다
  let main: { run: PassRun; pass: ReviewPass } | null = null;
  if (supported !== false) {
    main = await once('code-review', codeReviewPrompt(request.level, request.base));
    if (!main.pass.ran && main.run.limit === null) {
      const why = main.pass.why ?? '';
      emit(
        listener,
        'TEXT',
        codeReviewAvailable(main.run.messages) === false
          ? `이 Claude Code 에서 /code-review 를 쓸 수 없어 내장 리뷰어로 대신합니다 (${why})`
          : `/code-review 가 온전히 돌지 않아 내장 리뷰어로 한 번 더 봅니다 (${why})`,
        null,
      );
      main = null;
    }
  }
  main ??= await once('builtin', builtinReviewPrompt(request.level, request.base));
  if (main.run.limit !== null && !main.pass.ran) {
    const until = host.noteLimit(main.run.limit);
    throw new UsageLimitError(main.run.limit.text, until, total.toolCalls);
  }
  const passes: ReviewPass[] = [main.pass];

  // ── 맞춤 규칙 차례: 규칙이 있고 주 차례가 온전했을 때만(온전하지 않은 리뷰에 규칙 검토를 얹지 않는다)
  const rules = request.rules?.trim() ?? '';
  if (rules !== '' && main.pass.ran) {
    emit(listener, 'TEXT', '맞춤 규칙(PR 리뷰 규칙 스킬)으로 한 번 더 검토합니다', null);
    let extra: { run: PassRun; pass: ReviewPass };
    try {
      extra = await once('rules', rulesReviewPrompt(request.base, rules));
    } catch (e) {
      // 규칙 차례의 상한·엔진 오류가 온전했던 주 차례까지 버리지 않게(한도일 때와 같다) — 그 차례만 온전하지 않은 것으로 돌려준다.
      // 중단은 그대로 던진다(끊긴 리뷰의 결과를 돌려주지 않는다)
      if (host.killed() || !(e instanceof AgentError)) {
        throw e;
      }
      const why =
        e instanceof AgentTimeoutError
          ? `규칙 검토가 실행 상한을 넘겼습니다: ${oneLine(e.message)}`
          : `규칙 검토 세션이 실패했습니다: ${oneLine(e.message)}`;
      emit(listener, 'ERROR', why, e.message);
      passes.push({ engine: 'rules', ran: false, why, raw: null, findings: null, capped: false, denials: 0, toolErrors: 0 });
      return { passes, result: { ...total, text: main.pass.raw ?? '', error: false, sessionId: request.sessionId } };
    }
    if (extra.run.limit !== null && !extra.pass.ran) {
      // 주 차례의 결과는 살린다 — 규칙 차례만 온전하지 않은 것으로 돌려준다
      host.noteLimit(extra.run.limit);
      passes.push({ ...extra.pass, why: '사용량 한도로 규칙 검토를 마치지 못했습니다' });
    } else {
      passes.push(extra.pass);
    }
  }

  return { passes, result: { ...total, text: main.pass.raw ?? '', error: false, sessionId: request.sessionId } };
}

function emptyResult(): RunResult {
  return {
    text: '',
    sessionId: null,
    error: false,
    costUsd: 0,
    turns: 0,
    toolCalls: 0,
    elapsedMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
  };
}

function add(a: RunResult, b: RunResult): RunResult {
  return {
    ...a,
    costUsd: a.costUsd + b.costUsd,
    turns: a.turns + b.turns,
    toolCalls: a.toolCalls + b.toolCalls,
    elapsedMs: a.elapsedMs + b.elapsedMs,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreateTokens: a.cacheCreateTokens + b.cacheCreateTokens,
  };
}

/** 사람에게 보일 한 줄(줄바꿈을 펴고 200자까지). */
function oneLine(s: string): string {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function emit(listener: Listener | null, kind: Parameters<Listener>[0], message: string, detail: string | null): void {
  try {
    listener?.(kind, message, detail);
  } catch {
    // 받는 쪽의 예외는 리뷰를 멈추지 않는다
  }
}
