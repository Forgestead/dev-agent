import {
  type ActivityKind,
  AgentError,
  AgentTimeoutError,
  type AskDecision,
  type AskHandler,
  inputTotal,
  isSessionMissing,
  type Listener,
  type Permission,
  type RunResult,
  UsageLimitError,
} from '@forgestead/agent-core/claude/types.ts';
import type { PortHealth, TestResult } from '@forgestead/agent-core/platform/port-health.ts';

import type { ReviewEngine, ReviewLevel, ReviewSeverity } from '../api/agent.ts';

/**
 * 코딩 에이전트 포트. 코어(이슈·질의·작업 공간·플랫폼 관리)는 이 파일의 타입만 의존하고,
 * 구현체(`agent/claude/`)를 직접 참조하지 않는다.
 *
 * 분야와 무관한 실행 타입·오류(활동, 확인 후 실행, 결과, `AgentError` 무리)는 core `claude/types.ts` 에 있고 여기서 다시 내보낸다 —
 * 같은 클래스를 써야 `instanceof` 가 통하므로 dev 에 같은 이름의 정의를 두지 않는다.
 */
export {
  type ActivityKind,
  AgentError,
  AgentTimeoutError,
  type AskDecision,
  type AskHandler,
  inputTotal,
  isSessionMissing,
  type Listener,
  type Permission,
  type RunResult,
  UsageLimitError,
};

/** 실행 단계. 모델·상한·편집 허용 여부가 단계마다 다르다. REVIEW = PR 리뷰({@link CodingAgent.review} 만 쓴다). */
export type Stage = 'ANALYZE' | 'FIX' | 'VERIFY' | 'REVIEW';

export interface Access {
  readonly permission?: Permission | null;
  /** 실을 사용자 정의 MCP 서버 이름. 없으면(null) 구현체 기본, 빈 목록이면 싣지 않는다. */
  readonly mcpServers?: readonly string[] | null;
  /** 단계와 무관하게 추가로 실을 스킬 이름. */
  readonly skills?: readonly string[];
}

export interface Overrides {
  /** 비었으면 단계 설정값. */
  readonly model?: string | null;
  readonly effort?: string | null;
  /** 0 보다 클 때만 단계 기본값을 대신한다. */
  readonly timeoutMs?: number;
  readonly maxTurns?: number;
  /** 사용량 기록 구분. 비면 `agent`. `maintain`·`workspace`·`research` 는 엔진 동작도 바꾼다. */
  readonly source?: string | null;
  readonly access?: Access | null;
}

export interface RunRequest {
  /** 세션의 작업 디렉터리(절대 경로). */
  readonly cwd: string;
  /** 부르는 쪽이 정한 UUID. `kill`·`runInfo` 가 이것으로 찾는다. */
  readonly sessionId: string;
  /** true 면 그 세션을 이어 쓰고, false 면 그 id 로 새 세션을 만든다. */
  readonly resume: boolean;
  /**
   * 허용 도구(Claude Code 표기). 이름만 적은 파일 도구(`Read`·`Grep`·`Glob`·`Edit`·`Write` …)는 구현체가 작업 디렉터리와
   * {@link readDirs}·{@link writeDirs} 안으로 묶는다(3.8.2).
   */
  readonly allowedTools?: readonly string[] | null;
  /** 작업 디렉터리 밖에서 읽어야 하는 폴더(절대 경로) — 참고 저장소, 다른 저장소, 첨부. */
  readonly readDirs?: readonly string[] | null;
  /** 작업 디렉터리 밖에서 쓰고 읽어야 하는 폴더(절대 경로) — 플랫폼 관리의 임시 파일 자리. */
  readonly writeDirs?: readonly string[] | null;
  /** 시스템 프롬프트에 덧붙일 글. */
  readonly systemAppend?: string | null;
  readonly prompt: string;
  readonly listener?: Listener | null;
  /** 기본 ANALYZE. */
  readonly stage?: Stage;
  readonly overrides?: Overrides | null;
}

/** 완료 이벤트에 넣는 토큰 글. **대시보드가 파싱하는 고정 형식**이다. */
export function tokensText(r: RunResult): string {
  return `토큰 in=${inputTotal(r)} out=${r.outputTokens}`;
}

export interface RunInfo {
  readonly model: string;
  readonly effort: string;
  readonly stage: Stage;
  readonly startedAt: number;
}

// ---------------------------------------------------------------- PR 리뷰(3.6.0)

export interface ReviewRequest {
  /** PR 작업트리(절대 경로). HEAD = PR head 이고 안 올린 변경이 없어야 한다 — 부르는 쪽이 확인한다. */
  readonly cwd: string;
  /** 부르는 쪽이 정한 새 UUID(이어 쓰지 않는다). `kill`·`runInfo` 가 이 요청 전체(모든 차례)에 먹는다. */
  readonly sessionId: string;
  /** 비교 기준(merge-base)의 전체 SHA — 부르는 쪽이 구한다. 리뷰 범위는 `<base>...HEAD`. */
  readonly base: string;
  readonly level: ReviewLevel;
  /** 맞춤 규칙 본문. null 이면 규칙 차례를 돌리지 않는다. */
  readonly rules: string | null;
  readonly listener?: Listener | null;
}

/** 리뷰 지적 하나(구현체가 원문을 풀어 준 중립 모양 — 원문 형식은 구현체만 안다). */
export interface ReviewFinding {
  /** 작업트리 기준 상대 경로(`/` 구분). 작업트리 밖의 경로면 받은 그대로(부르는 쪽이 범위 밖으로 친다). */
  readonly file: string;
  readonly line: number | null;
  readonly severity: ReviewSeverity;
  readonly summary: string;
  readonly scenario: string | null;
}

/** 리뷰의 한 차례(주 차례 또는 맞춤 규칙 차례). */
export interface ReviewPass {
  readonly engine: ReviewEngine;
  /** 온전히 돌았다(리뷰가 실제로 실행됐고 이 범위의 diff 를 읽었고 결과를 읽을 수 있다). */
  readonly ran: boolean;
  /** `ran` 이 false 인 까닭(한 줄 — 사람에게 보인다). */
  readonly why: string | null;
  /** 원문(1차 자료). */
  readonly raw: string | null;
  /** 원문을 푼 지적. 못 읽으면 null. */
  readonly findings: readonly ReviewFinding[] | null;
  /** 지적 수가 그 수준의 출력 상한에 닿았다(더 있었을 수 있다). */
  readonly capped: boolean;
  /** 실행 중의 권한 거부 수(`ran` 을 무르지 않는다 — 0 이 아닌 통과는 자동 병합 관문에서 걸린다). */
  readonly denials: number;
  /** 거부가 아닌 도구 오류 수(명령이 돌았다가 실패한 것 — 덧붙임에만 남고 관문은 보지 않는다). */
  readonly toolErrors: number;
}

export interface ReviewRun {
  /** [주 차례(`code-review` 또는 `builtin`)] + (규칙이 있고 주 차례가 온전했으면 `rules`). */
  readonly passes: readonly ReviewPass[];
  /** 모든 차례의 토큰·시간·도구 호출 합. `text` = 주 차례의 원문, `error` = false, `sessionId` = 요청의 id. */
  readonly result: RunResult;
}

export interface CodingAgent {
  /** 구현체 이름. */
  readonly provider: string;
  /** 즉시 응답(LLM·프로세스 호출 없음). */
  health(): PortHealth;
  /** 토큰을 쓰지 않는 확인. */
  selfTest(): Promise<TestResult>;
  /**
   * 한 번 실행하고 결과를 돌려준다. 턴 상한 같은 오류 종료는 `RunResult.error` 로 오고,
   * 상한 초과는 {@link AgentTimeoutError}, 사용량 한도는 {@link UsageLimitError}, 그 밖의 실패는 {@link AgentError} 로 던진다.
   */
  run(request: RunRequest): Promise<RunResult>;
  /** 그 세션의 실행을 끊는다. 실행이 접수돼 있지 않으면 false. */
  kill(sessionId: string): boolean;
  /** 지금 실행 중이면 그 정보, 아니면 null. */
  runInfo(sessionId: string | null): RunInfo | null;
  /**
   * PR 을 리뷰한다(읽기 전용 — 사용자 설정·MCP·메모리를 싣지 않은 새 세션). 온전하지 않게 끝난 것은 예외가 아니라 `ReviewPass.ran=false` 로 온다.
   * 던지는 것: 주 차례의 실행 상한 {@link AgentTimeoutError}(차례마다 단계 상한), 한도 신호를 봤고 주 차례가 온전하지 않으면 {@link UsageLimitError},
   * `kill(sessionId)` 로 끊겼으면 {@link AgentError}(남은 차례를 시작하지 않는다), 그 밖의 주 차례 실패 {@link AgentError}.
   * 맞춤 규칙 차례의 상한·실패·한도는 던지지 않는다 — 주 차례의 결과와 함께 그 차례만 `ran=false`(`why` 에 까닭)로 온다.
   */
  review(request: ReviewRequest): Promise<ReviewRun>;
  /** 구현체의 전용 리뷰 명령(Claude Code 의 `/code-review`)을 쓸 수 있는가. 토큰 없음. 「있다」만 기억하고, 없다·모른다는 부를 때마다 다시 잰다(구현체를 올리면 다시 띄우지 않아도 알아본다). 모르면 null(그때 `review` 는 스스로 가린다). */
  reviewSupport(): Promise<boolean | null>;
}
