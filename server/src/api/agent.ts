/** 이슈 에이전트 API 의 모양 — 서버(`http/issue-routes.ts`)와 화면이 함께 쓴다. */
import type { IssueEventView } from './common.ts';
import type { LimitInfo } from './usage.ts';

/** 이슈 세션 한 건(화면용 — DB 행 그대로에 시각은 ISO, 상태 판정 셋을 덧붙였다). */
export interface IssueSessionView {
  readonly id: number;
  /** `owner/repo` */
  readonly projectPath: string;
  readonly issueNumber: number;
  readonly issueTitle: string | null;
  readonly issueUrl: string | null;
  readonly defaultBranch: string | null;
  /** NEW · PREPARING · READY · ANALYZING · DESIGN_WAIT · FIXING · VERIFYING · REVIEW_WAIT · PUSHING · CI_WAIT · PR_REVIEWING · PR_FIXING · MERGE_WAIT · MERGING · DONE · ABORTED · FAILED */
  readonly state: string;
  readonly claudeSessionId: string | null;
  readonly branchName: string | null;
  readonly designText: string | null;
  readonly changeSummary: string | null;
  readonly commitSha: string | null;
  readonly prUrl: string | null;
  readonly lastError: string | null;
  readonly feedbackRounds: number;
  readonly verifyRounds: number;
  readonly verifyResult: string | null;
  readonly workType: string | null;
  readonly baseBranch: string | null;
  // ---- PR 뒤 자동화(3.5.0)
  readonly prNumber: number | null;
  /** 전체 40자 — 화면이 7자로 자른다 */
  readonly headSha: string | null;
  /** JSON 배열 글 */
  readonly pushedShas: string;
  readonly prAutomation: boolean;
  /** none · pending · success · failure · local_success · local_failure · timeout · no_run */
  readonly ciState: string | null;
  readonly ciSince: string | null;
  /** JSON(`CiDetail`) 글. 목록(overview)에서는 null */
  readonly ciDetail: string | null;
  readonly ciFixRounds: number;
  /** 자동 리뷰 지적 수정 회차(3.6.0) */
  readonly reviewFixRounds: number;
  readonly mergeManual: boolean;
  /** MERGE_WAIT 의 까닭 */
  readonly waitReason: string | null;
  readonly mergedAt: string | null;
  readonly mergeSha: string | null;
  /** auto(자동 병합, 3.7.0) · human_button · human_github · unexpected */
  readonly mergeKind: string | null;
  /** 병합을 요청한 head(응답을 모른 채 남은 것 — 다음 확인이 맞춘다). 누가 요청했는지는 `mergeAttemptKind` */
  readonly mergeAttemptSha: string | null;
  readonly mergeAttemptAt: string | null;
  /** 병합 대기에 들어간 시각 */
  readonly mergeWaitSince: string | null;
  // ---- 자동 병합 관문(3.7.0)
  /** JSON(`MergeGateView`) 글 — 마지막 관문 평가. 목록(overview)에서는 null */
  readonly mergeGate: string | null;
  /** 병합 시도를 누가 했나: auto · human(null 이면 human 으로 읽는다) */
  readonly mergeAttemptKind: string | null;
  /** PR 을 올린 시각 */
  readonly prOpenedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 사람의 확인을 기다린다(DESIGN_WAIT·REVIEW_WAIT·MERGE_WAIT) */
  readonly waiting: boolean;
  /** 끝나지 않았다 */
  readonly active: boolean;
  /** 아직 시작 전(NEW·PREPARING·READY) */
  readonly pending: boolean;
}

/** CI 체크 한 줄(화면용). */
export interface CiCheckView {
  readonly name: string;
  /** pass · pending · fail */
  readonly outcome: 'pass' | 'pending' | 'fail';
  /** GitHub 의 결론·상태 글(SUCCESS·IN_PROGRESS·FAILURE …) */
  readonly status: string;
  readonly required: boolean;
  readonly url: string | null;
}

/** 「CI 가 있는지」(§2-1): 필수 체크 · 맞는 워크플로 · 다른 CI 설정 파일 · 없음. `names` 는 그 이름·경로. */
export interface CiPresence {
  readonly kind: 'required' | 'workflow' | 'other' | 'none';
  readonly names: readonly string[];
}

/** `issue_session.ci_detail`(JSON). head 가 바뀌면 처음부터 다시 채운다. */
export interface CiDetail {
  readonly headSha: string;
  /** GitHub `mergeStateStatus`(CLEAN · BLOCKED · DIRTY · BEHIND · UNSTABLE · HAS_HOOKS · UNKNOWN), 모르면 null */
  readonly mergeState: string | null;
  readonly presence: CiPresence | null;
  readonly checks: readonly CiCheckView[];
  /** CI 가 없을 때 돌린 명시 검사 명령(§2-3) */
  readonly local: { readonly command: string; readonly ok: boolean; readonly output: string; readonly elapsedMs: number } | null;
  /** 실패한 체크와 로그 끝(앞 세 개) */
  readonly failure: {
    readonly names: readonly string[];
    readonly logs: readonly { readonly name: string; readonly tail: string | null; readonly url: string | null }[];
  } | null;
}

// ---------------------------------------------------------------- 자동 병합 관문(3.7.0)

/** 자동 병합 모드: off = 관문을 평가하지 않는다 · observe = 평가해 「자동이었다면」만 남긴다(병합하지 않는다) · on = 모두 지나면 봇이 병합한다. */
export type AutoMergeMode = 'off' | 'observe' | 'on';

/** 관문 항목 하나. */
export interface MergeGateItemView {
  /** target = 대상·조건 · same = 리뷰한 head 그대로 · ci · review · risk = 위험 규칙(경로·크기) · state = mergeStateStatus · brake = 멈춤·하루 상한 */
  readonly key: 'target' | 'same' | 'ci' | 'review' | 'risk' | 'state' | 'brake';
  /** 화면에 보일 이름(한국어) */
  readonly name: string;
  readonly ok: boolean;
  /** 걸린 까닭·통과 근거 한 줄 — 고정 문구 + 값(브랜치 이름·수·SHA 7자·체크 이름·경로)만. 오류는 오류 종류 이름만(절대 경로·GitHub 문구 없음) */
  readonly detail: string | null;
}

/** `issue_session.merge_gate`(JSON) — 마지막 관문 평가. 모드가 off 라 평가하지 않은 경우는 적지 않는다. */
export interface MergeGateView {
  /** 평가한 PR head(전체 40자) */
  readonly headSha: string;
  /** 평가했을 때의 모드 */
  readonly mode: 'observe' | 'on';
  /** 모든 항목이 ok */
  readonly wouldMerge: boolean;
  readonly items: readonly MergeGateItemView[];
  /** ISO */
  readonly at: string;
  /** 이 세션의 첫 평가(다시 평가해도 그대로 둔다 — 통계는 이것으로 센다). 없으면 이 평가가 첫 평가다 */
  readonly first?: { readonly headSha: string; readonly wouldMerge: boolean; readonly at: string };
}

/** 실행 중인 에이전트 세션 정보. */
export interface RunningInfo {
  readonly model: string;
  readonly effort: string;
  /** ANALYZE · FIX · VERIFY · REVIEW */
  readonly stage: string;
  /** 밀리초 */
  readonly startedAt: number;
}

/** `GET /api/agent/overview` — 상단바 상태 칩·홈·에이전트 화면이 부른다. */
export interface AgentOverview {
  readonly enabled: boolean;
  readonly busy: boolean;
  /** 작업 중인 세션(답변 버튼 잠금) */
  readonly busyIds: readonly number[];
  readonly concurrency: number;
  /** 동시 처리 칸을 차지하는 세션(CI_WAIT·MERGE_WAIT 제외) — 「작업 중 N/동시」 */
  readonly slotIds: readonly number[];
  /** 칸을 쥐지 않는 PR 단계 세션(CI_WAIT·MERGE_WAIT — 리뷰·수정·병합 중인 PR 은 `slotIds` 쪽에만 든다) — 「PR 진행 M」 */
  readonly prIds: readonly number[];
  /** PR 뒤 자동화가 적용되는가(설정 + ISSUE_CREATE_PR) */
  readonly prAutomation: boolean;
  /** 끝나지 않은 활성 세션 전부(칸을 차지하지 않는 PR 단계도) */
  readonly activeIds: readonly number[];
  readonly activeRefs: readonly string[];
  /** 세션 id → 실행 정보 */
  readonly running: Readonly<Record<string, RunningInfo>>;
  readonly limit: LimitInfo;
  /** 대표 세션(확인 대기 먼저) */
  readonly activeId: number | null;
  readonly activeState: string | null;
  readonly activeRef: string | null;
  readonly nextRef: string | null;
  readonly subscribers: number;
  /** 최근 세션(`limit` 개) */
  readonly sessions: readonly IssueSessionView[];
}

/** `GET /api/agent/sessions/:id?afterId=&limit=` — 세션 상세 + 이벤트(`afterId` 다음부터, id 순, 본문 없이). 없는 세션이면 `session` 이 null. */
export interface AgentSessionDetail {
  readonly session: IssueSessionView | null;
  readonly events: readonly IssueEventView[];
  readonly busy: boolean;
  /** 이 세션이 지금 돌고 있으면 그 실행 정보 */
  readonly running: RunningInfo | null;
  /** PR 리뷰 기록(최근 순, 최대 20). PR 뒤 자동화 세션이 아니면 빈 배열 */
  readonly reviews: readonly PrReviewView[];
}

// ---------------------------------------------------------------- PR 리뷰(3.6.0)

/** 리뷰를 돌린 엔진: Claude Code 의 `/code-review` · 내장 리뷰어(그것을 쓸 수 없을 때) · 맞춤 규칙 검토. */
export type ReviewEngine = 'code-review' | 'builtin' | 'rules';
/** 리뷰 수준. low = 바뀐 줄의 버그만(시험 파일·CLAUDE.md 를 보지 않는다), medium = CLAUDE.md 규칙도. */
export type ReviewLevel = 'low' | 'medium';
/** important = 이 변경이 더하거나 키운 버그(병합을 막는다) · pre_existing = 원래 있던 버그 · nit = 사소. */
export type ReviewSeverity = 'important' | 'pre_existing' | 'nit';

/** 리뷰 지적 하나. */
export interface PrReviewFindingView {
  /** 어느 차례가 냈는가 */
  readonly source: ReviewEngine;
  /** 작업트리 기준 상대 경로(`/` 구분). 작업트리 밖이면 받은 글자 그대로 */
  readonly file: string;
  readonly line: number | null;
  readonly severity: ReviewSeverity;
  readonly summary: string;
  readonly scenario: string | null;
  /** 이 PR 이 바꾼 파일인가. 아니면 판정에 세지 않는다 */
  readonly inRange: boolean;
  /** fix = 수정으로 넘겨 고쳤다 · rebutted = 수정 세션이 반박했다(고친 것 없음) · null = 그 밖 */
  readonly disposition: 'fix' | 'rebutted' | null;
}

/** 리뷰 한 회차(`pr_review` 한 행). */
export interface PrReviewView {
  readonly id: number;
  /** 이 세션의 리뷰 회차(1부터) */
  readonly round: number;
  readonly headSha: string;
  /** 주 차례의 엔진(code-review · builtin) */
  readonly engine: ReviewEngine;
  /** 실제로 돈 수준(low · medium) */
  readonly level: string;
  /** 모든 차례가 온전히 돌았다 */
  readonly ranOk: boolean;
  /** 온전하지 않은 까닭·덧붙임 */
  readonly why: string | null;
  /** pass = 범위 안 important 없음 · fail = 있음 · none = 판정 없음(온전하지 않음) */
  readonly verdict: 'pass' | 'fail' | 'none';
  readonly findings: readonly PrReviewFindingView[];
  /** 리뷰 지적 수정 세션의 `## 반박` */
  readonly rebuttal: string | null;
  /** 리뷰 원문 — 화면에서만 보인다(PR 코멘트에 싣지 않는다). 글로만 그린다 */
  readonly raw: string | null;
  /** 그 회차의 권한 거부 수(3.7.0 — 0 이 아닌 통과는 자동 병합 관문에서 걸린다. 3.7.1 부터 거부만 센다 — 도구 오류는 `why` 에) */
  readonly denials: number;
  readonly createdAt: string;
}

/**
 * `GET /api/agent/sessions/:id/diff` — 수정 중·리뷰 대기면 작업트리 diff, PR 단계면 지금 head 의 범위 diff(`origin/<base>...<head>`, `head` 에 그 SHA),
 * 자동화를 끈 푸시 뒤면 커밋 diff(`git show`). 없으면 `available` false.
 */
export interface AgentDiff {
  readonly available: boolean;
  readonly diff: string;
  /** PR 단계의 범위 diff(`origin/<base>...<head>`)면 그 head 의 전체 SHA — 화면이 「병합」 버튼의 SHA 와 나란히 보여 준다. 그 밖에는 null. */
  readonly head: string | null;
  /** PR 단계인데 지금 head 의 변경을 이 PC 에 받지 못했다 — 다른 커밋의 diff 로 대신하지 않는다(`available` false, `head` 는 그 SHA). */
  readonly missing: boolean;
}

/** 「이슈 목록」 창의 이슈 한 줄. 세션이 있으면 그 id·상태. */
export interface OpenIssueItem {
  readonly iid: number;
  readonly title: string;
  readonly labels: readonly string[];
  readonly author: string;
  readonly webUrl: string;
  /** 처리하지 않는 이유(신뢰할 수 없는 작성자) */
  readonly blocked?: string;
  readonly sessionId?: number;
  readonly state?: string;
  /** 그 세션이 끝나지 않았다 */
  readonly active?: boolean;
}

/** `GET /api/issues-list?project=` — 대상 프로젝트 또는 내 저장소의 열린 이슈(최근 갱신 순 50건). 못 읽으면 이유. */
export type OpenIssueList =
  | { readonly ok: false; readonly result: string }
  | {
      readonly ok: true;
      /** 정규 경로(`owner/repo`) */
      readonly project: string;
      /** 대상 프로젝트인가 */
      readonly target: boolean;
      readonly archived: boolean;
      /** 스캔 라벨(`ai-fix`) */
      readonly label: string;
      readonly issues: readonly OpenIssueItem[];
    };

/** `POST /api/issues-start` — 이슈 목록의 시작·다시 시작. `added` 면 이번에 대상 프로젝트에 추가했다. */
export interface StartIssueResult {
  readonly ok: boolean;
  readonly added: boolean;
  readonly result: string;
  readonly ref?: string;
}

/** `POST /api/issues-create` — 화면에서 이슈 등록(리서치의 「이슈로 등록」). 받지 않거나 GitHub 등록이 실패하면 이유. */
export type CreateIssueResult =
  | { readonly ok: true; readonly ref: string; readonly url: string; readonly result: string }
  | { readonly ok: false; readonly result: string };
