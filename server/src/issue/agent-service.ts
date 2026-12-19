import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';
import { realPathOr } from '@forgestead/agent-core/platform/real-path.ts';
import { sleep } from '@forgestead/agent-core/platform/sleep.ts';

import {
  AgentTimeoutError,
  type CodingAgent,
  isSessionMissing,
  type ReviewPass,
  type ReviewRun,
  type RunInfo,
  type RunResult,
  tokensText,
  UsageLimitError,
} from '../agent/coding-agent.ts';
import type {
  CiDetail,
  CiPresence,
  CreateIssueResult,
  OpenIssueItem,
  OpenIssueList,
  PrReviewView,
  ReviewLevel,
  StartIssueResult,
} from '../api/agent.ts';
import type { ActionResult } from '../api/common.ts';
import type { IssueConfig } from '../config/issue.ts';
import { type Alerts, errorText } from '../ops/alerts.ts';
import type { AgentModels } from '../setting/agent-settings.ts';
import type { IssueAutomation } from './automation.ts';
import {
  cancelledOnly,
  ciFailureText,
  LOG_TAIL_LINES,
  MAX_FAILURE_LOGS,
  NO_CI_GRACE_MS,
  NO_RUN_MS,
  OTHER_CI_FILES,
  parseCiDetail,
  type PullStatus,
  type RollupCheck,
  rollupVerdict,
  tailLines,
  toCheckViews,
  workflowsApplying,
} from './ci.ts';
import { CLAUDE, ERROR, GIT, INFO, type IssueEventBus, type IssueEventView, REMOTE, REPLY, STATE } from './event-bus.ts';
import type { GitRunner } from './git-runner.ts';
import {
  type GitHubClient,
  isClosed,
  type Issue,
  isTrustedAssociation,
  type MergeMethod,
  ownerRepo,
  pickMethod,
  type Project,
} from './github-client.ts';
import { gateLines, type GateReadError, gateWaitReason, heldNames, judgeGate, parseMergeGate, type RangeShape } from './merge-gate.ts';
import type { IssueNotifier, WaitTarget } from './notifier.ts';
import { sameProject } from './project-settings.ts';
import type { AddResult, IssueProjects, OwnRepo } from './projects.ts';
import type { IssuePrompts } from './prompts.ts';
import type { IssueReferences } from './references.ts';
import { judgeReview, markDisposition, repeatsRebutted, REVIEW_MAX_LINES, reviewCommentBody } from './review.ts';
import { findingsOf, type PrReviewRow, type PrReviewStore, reviewView } from './review-store.ts';
import {
  ABORTED,
  ANALYZING,
  CI_WAIT,
  DESIGN_WAIT,
  DONE,
  FAILED,
  FIXING,
  holdsSlot,
  isActive,
  isPrStage,
  type IssueSession,
  isWaiting,
  MERGE_WAIT,
  MERGING,
  NEW,
  PR_FIXING,
  PR_POLL_STATES,
  PR_REVIEWING,
  PR_STATES,
  PREPARING,
  PUSHING,
  READY,
  REVIEW_WAIT,
  sessionRef,
  VERIFYING,
  WAITING,
  waitsOnPr,
} from './session.ts';
import type { IssueSessionStore } from './session-store.ts';
import {
  abbreviate,
  ABORT,
  abortChooseText,
  APPROVE,
  askDesign,
  askReview,
  ciLine,
  ciTurnedFailedNote,
  closesIssue,
  commitTypeFor,
  conventionalTitle,
  designNeedsNoConfirm,
  DIFF,
  feedbackTypeLine,
  firstLine,
  hasFeedbackPrefix,
  hasRealSummary,
  hasScanLabel,
  isApproveOrVerify,
  isCancelledReason,
  isCiReason,
  isPassedReason,
  isReviewConfigPath,
  isTestPath,
  isTriedFailedReason,
  isVerifyOnly,
  lastLine,
  leftoverNote,
  looksLikeSentence,
  MERGE,
  MERGE_WAIT_INPUT_ONLY,
  mergeWaitText,
  norm,
  normalizeMergeReply,
  parseSelfReply,
  parseWorkType,
  REASON_AUTO_MERGE_HEAD,
  REASON_AUTO_MERGE_UNKNOWN,
  REASON_AUTO_TRIED_PASSED,
  REASON_AUTOMATION_OFF,
  REASON_CHECKS_FAILED,
  REASON_CI_PASSED,
  REASON_CI_RUNNING,
  REASON_DIRTY,
  REASON_LIMIT,
  REASON_LOCAL_AUTO_TRIED_PASSED,
  REASON_LOCAL_REVIEW_OFF,
  REASON_LOCAL_REVIEW_PASSED,
  REASON_LOCAL_TRIED_PASSED,
  REASON_MERGE_UNKNOWN,
  REASON_NO_CHECKS,
  REASON_NO_RUN,
  REASON_NOTHING,
  REASON_REVIEW_EMPTY,
  REASON_REVIEW_OFF,
  REASON_REVIEW_PASSED,
  REASON_REVIEW_REPEAT,
  REASON_TRIED_PASSED,
  reasonAutoMergeError,
  reasonAutoMergeFailed,
  reasonBotHeadMoved,
  reasonCancelled,
  reasonCheckError,
  reasonChecksUnreadable,
  reasonCiChanged,
  reasonCommitFailed,
  reasonFixFailed,
  reasonFixMax,
  reasonForeign,
  reasonGateHeld,
  reasonHeadBehind,
  reasonLocalNotRun,
  reasonMergeError,
  reasonMergeFailed,
  reasonObserveHold,
  reasonPushFailed,
  reasonReadFailed,
  reasonRebuttal,
  reasonRebuttalLeft,
  reasonRestart,
  reasonReviewBroken,
  reasonReviewConfig,
  reasonReviewed,
  reasonReviewedBroken,
  reasonReviewFixMax,
  reasonReviewRebuttal,
  reasonReviewTooBig,
  reasonReviewTree,
  reasonSyncFailed,
  reasonTimeout,
  reasonTriedFailed,
  reasonWorktree,
  rebuttalOf,
  section,
  shortSha,
  splitSessionRef,
  STATUS,
  uniqueBranch,
} from './texts.ts';
import { allOk, anyCheckPassed, checkStatus, parseVerdict, report as checkReport, type Verdict, type VerifyService } from './verify.ts';
import { WorkQueue } from './work-queue.ts';

/**
 * GitHub 이슈 수정 에이전트 — 상태 기계 + 사용자와의 주고받기.
 *
 * ```
 * 이슈 스캔(라벨) → NEW 큐 → [ANALYZING] 소스 준비 + 원인 분석·설계 → 알림 → DESIGN_WAIT
 *   ↳ 답변 「진행」 → [FIXING] 코드 수정 → [VERIFYING] 검사 + 독립 리뷰 → 변경 요약 알림 → REVIEW_WAIT
 *   ↳ 답변 「진행」 → [PUSHING] 컨벤션 브랜치 커밋·푸시 → 이슈 코멘트·Draft PR → DONE
 *   ↳ (PR 뒤 자동화) [PUSHING] → 일반 PR → [CI_WAIT] 1분 확인 ─(실패)→ [PR_FIXING] → 푸시 → CI_WAIT
 *                                              ├(통과)→ [PR_REVIEWING] 리뷰 ─(지적)→ [PR_FIXING] → 푸시 → CI_WAIT
 *                                              │                           └(통과·판정 없음)→ MERGE_WAIT
 *                                              └(사람 판단)→ MERGE_WAIT ─「병합」→ [MERGING] → DONE
 *   ↳ 그 외 답변 = 피드백 → 같은 에이전트 세션에 이어서 재설계·재수정
 *   ↳ 「중단」 → ABORTED (작업트리 정리)
 * ```
 *
 * 긴 작업(분석·수정·검증·푸시)은 작업 줄(`WorkQueue`)에서 돈다: 같은 세션은 순서대로, 다른 세션끼리는 `concurrency` 건까지.
 * CI_WAIT·MERGE_WAIT 는 그 칸을 차지하지 않는다(`holdsSlot`) — 사람·CI 를 기다리는 동안 다음 이슈가 돈다.
 * 사용자 확인은 자기 대화와 에이전트 화면에서만 받는다. **상태 전이는 반드시 `#transition` 을 거친다**(이벤트 기록).
 *
 * 다른 흐름과 겹칠 수 있는 자리(선분석 ↔ 중단, 스캔 ↔ 수동 시작)는 DB 의 조건부 쓰기(`claimState`·`updateIf`)로 한쪽만 이긴다.
 * `await` 사이에 다른 작업이 끼어들 수 있으니, 기다린 뒤에는 세션을 다시 읽거나 조건부로 쓴다.
 */

const PFX = '[이슈] ';

const SELF_REPLY_GUIDE =
  '자기방 답변은 「진행」「중단」「diff」「상태」「검증」(리뷰 대기에서 수정 없이 검증만 다시) 또는 「피드백: …」 만 인정합니다. 그 외 메시지는 무시합니다(상세 피드백은 대시보드에서).';

const HELP = `이슈 에이전트 명령:
• 이슈 상태 — 진행 중 세션/큐 현황
• 이슈 목록 — 최근 세션 10건
• 이슈 <owner/repo#123 | repo#123 | 이슈 URL> — 해당 이슈 수동 시작
• 이슈 스캔 — 라벨 이슈 즉시 스캔
• 이슈 프로젝트 [추가|삭제 owner/repo] — 대상 프로젝트 보기/추가/삭제
• 이슈 중단 [repo#n] — 진행 중·대기열 세션 중단
확인 대기 중 자기방 답변: 진행 / 중단 / diff / 상태 / 피드백: (문장) — 그 외 메시지는 무시(대시보드에선 접두어 없이 피드백)`;

const DISABLED = '이슈 에이전트가 비활성 상태입니다 (ISSUE_ENABLED=false).';

const REF = /([A-Za-z0-9_.\-/]+)?#(\d+)/;
const URL_REF = /https?:\/\/[^/\s]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)/;

/** 대기열 즉시 중단의 재시도 상한(NEW→PREPARING 선점 같은 겹침에서 새 상태로 다시 시도). */
const ABORT_QUEUED_ATTEMPTS = 3;

/** `owner/repo#12`·`repo#12`·`#12`·이슈 URL 에서 저장소(없으면 null)와 번호를 읽는다. 못 읽으면 null. */
export function parseIssueSpec(spec: string): { path: string | null; number: number } | null {
  const url = URL_REF.exec(spec);
  if (url !== null) {
    return { path: url[1]!, number: Number(url[2]) };
  }
  const ref = REF.exec(spec);
  if (ref !== null) {
    return { path: ref[1] ?? null, number: Number(ref[2]) };
  }
  return null;
}

/** 메신저 명령 라우터가 넘긴 확인 답변 후보의 처리 결과. */
export type ReplyOutcome =
  /** 대기 세션에 전달했다(작업은 뒤에서 진행). */
  | 'DELIVERED'
  /** 답변 형식이 아니라 무시했다(대기 단계당 한 번 안내는 이미 보냈다). */
  | 'IGNORED'
  /** 대기 세션이 2건 이상인데 세션 참조(repo#n)가 없어 전달하지 않았다(안내는 이미 보냈다). */
  | 'NEEDS_REF'
  /** 답변을 기다리는 세션이 없다 — 부르는 쪽(라우터)이 명령 안내를 한다. */
  | 'NO_WAITING';

/** 검증(플랫폼 검사 + 리뷰어 프롬프트). */
export type IssueVerifier = Pick<VerifyService, 'enabled' | 'runChecks' | 'reviewerPrompt' | 'runCommand' | 'configuredCommand'>;

export interface IssueAgentDeps {
  readonly config: IssueConfig;
  /** 화면 주소에 쓰는 포트. */
  readonly port: number;
  readonly github: Pick<
    GitHubClient,
    | 'requiresTrustedAuthor'
    | 'openIssues'
    | 'recentOpenIssues'
    | 'issue'
    | 'createIssue'
    | 'issueNotes'
    | 'comment'
    | 'openPullRequest'
    | 'pullStatus'
    | 'requiredChecks'
    | 'disabledWorkflows'
    | 'jobLogTail'
    | 'mergePullRequest'
    | 'closeIssue'
    | 'deleteBranch'
    | 'mergeOptions'
  >;
  readonly git: Pick<
    GitRunner,
    | 'repoDir'
    | 'sessionDir'
    | 'prepare'
    | 'cleanup'
    | 'remoteBranchExists'
    | 'diffStat'
    | 'diff'
    | 'show'
    | 'hasChanges'
    | 'changedFiles'
    | 'commitAndPush'
    | 'branchName'
    | 'commitFollowUp'
    | 'pushFollowUp'
    | 'syncToRemote'
    | 'prepareFromBranch'
    | 'fetchBase'
    | 'headSha'
    | 'changedSince'
    | 'rangeDiff'
    | 'filesAt'
    | 'pathsAt'
    | 'mergeTreeConflicts'
    | 'checkTree'
    | 'mergeBase'
    | 'changedSinceNoRenames'
    | 'rangeStat'
    | 'patchId'
    | 'rangeShape'
  >;
  readonly agent: CodingAgent;
  readonly sessions: IssueSessionStore;
  /** PR 리뷰 기록(`pr_review`). */
  readonly reviews: PrReviewStore;
  readonly events: IssueEventBus;
  readonly verifier: IssueVerifier;
  readonly refs: IssueReferences;
  readonly projects: IssueProjects;
  readonly notifier: IssueNotifier;
  readonly prompts: IssuePrompts;
  readonly usage: { isLimited(): boolean; limitUntilText(): string | null };
  readonly models: () => AgentModels;
  readonly alerts: Alerts;
  /**
   * 설정 → 이슈 자동화: PR 전 두 확인의 자동 통과, PR 뒤 자동화와 그 상한, PR 리뷰 수준과 그 상한, 자동 병합 관문(3.7.0)의 모드·상한·
   * 위험 규칙·멈춘 저장소·정책 시각(판정할 때마다 읽는다).
   */
  readonly automation: Pick<
    IssueAutomation,
    | 'autoDesign'
    | 'autoReview'
    | 'prAutomation'
    | 'ciTimeoutMin'
    | 'ciFixMax'
    | 'deleteBranch'
    | 'reviewLevel'
    | 'reviewFixMax'
    | 'autoMerge'
    | 'mergeDailyCap'
    | 'maxDiffLines'
    | 'maxDiffFiles'
    | 'riskPatterns'
    | 'mergePausedRead'
    | 'pauseMerge'
    | 'policyAt'
  >;
  /**
   * 기다리기(자동 병합 관문이 `mergeStateStatus` UNKNOWN 을 10초 뒤 다시 읽을 때). 끊기면 조용히 끝난다(부르는 쪽이 상태를 다시 읽는다).
   * 주지 않으면 `platform/sleep.ts` 의 보통 타이머 — 시험은 가짜를 넣어 실제로 기다리지 않는다.
   */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * PR 리뷰의 맞춤 규칙 본문(스킬 단계 `review` 를 고른 스킬 — 조립이 `SkillService.reviewRules` 를 잇는다). 없으면 null(규칙 차례를 돌리지 않는다).
   * 주지 않으면 규칙 없음.
   */
  readonly reviewRules?: () => string | null;
  readonly now?: () => number;
  /** 에이전트 세션 id(UUID)를 만든다. */
  readonly newId?: () => string;
}

/** 화면 「이슈 목록」의 한 줄·목록·시작 결과(화면과 함께 쓴다 — `api/agent.ts`). */
export type { OpenIssueItem, OpenIssueList, StartIssueResult } from '../api/agent.ts';

/** 채워 가며 만드는 결과(화면 계약은 읽기 전용). */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** 이슈 목록·시작이 다루는 저장소 판정. `failure` 가 있으면 대상도 내 저장소도 아니다. */
type Located =
  { path: string; target: boolean; archived: boolean; failure: null } | { path: null; target: false; archived: false; failure: string };

interface StartResult {
  /** 이슈를 큐에 넣었는가. */
  ok: boolean;
  message: string;
}

/** PR 확인 주기(1분 — 스케줄러가 쓴다). 설정으로 두지 않는다: GitHub 요청 수는 PR 단계 세션 수 × 1분. */
export const PR_CHECK_MS = 60_000;
/** 병합 대기는 사람을 기다리므로 GitHub 을 10분마다만 읽는다(병합·닫힘·다른 커밋·체크 갱신을 알아채려고). */
const MERGE_WAIT_CHECK_MS = 10 * 60_000;
const WORKFLOW_DIR = '.github/workflows';
/** CI 가 없을 때의 검사 명령 줄 — 한 번에 하나(N7: 빌드·시험이 Claude 세션들과 함께 여럿 돌지 않게). */
const LOCAL_CHECK_LINE = 'pr-local-check';
/** 병합 대기 묶음 재촉 간격(정한 것 (m)) — 병합 대기는 세션마다 재촉하지 않는다. */
const MERGE_DIGEST_MS = 24 * 3_600_000;
/** 묶음 재촉에 넣는 병합 대기: 이보다 오래 기다린 것만(들어간 시각 `merge_wait_since` 기준 — N9). */
const MERGE_DIGEST_MIN_WAIT_MS = 6 * 3_600_000;

/** CI 유무를 확인하지 못한 판정에 쓰는 값 — 「있음」으로 본다. 기록(`ci_detail.presence`)에는 넣지 않는다. */
const PRESENCE_UNKNOWN: CiPresence = { kind: 'other', names: ['(확인 실패)'] };

/**
 * `diffFor` 의 결과. `head`: 범위 diff 면 그 head 의 전체 SHA(받지 못했을 때도 그 SHA), 그 밖에는 null.
 * `missing`: PR 단계인데 지금 head 의 변경을 이 PC 에 받지 못했다(`diff` 는 null — 다른 커밋의 diff 로 대신하지 않는다).
 */
export interface SessionDiff {
  readonly diff: string | null;
  readonly head: string | null;
  readonly missing: boolean;
}

const NO_DIFF: SessionDiff = { diff: null, head: null, missing: false };

/** 병합을 누가 했나(`issue_session.merge_kind`). auto = 자동 병합 관문을 지나 봇이 병합(3.7.0). */
const MERGE_KINDS = ['human_button', 'human_github', 'unexpected', 'auto'] as const;
type MergeKind = (typeof MERGE_KINDS)[number];

/** 병합을 시도한 쪽(`issue_session.merge_attempt_kind`). NULL(옛 행)은 human 으로 읽는다. */
type MergeAttemptKind = 'auto' | 'human';

/**
 * 병합 몸통(`#mergeCore`)의 인자: 누가 시켰나와 어디서 왔나(그 사이 GitHub 쪽 병합을 누가 했는지 가릴 때 쓴다), 병합 방식,
 * 검사 명령으로 통과한 PR 인가(자동 병합의 보류 까닭 글).
 */
interface MergeRequest {
  readonly kind: MergeAttemptKind;
  readonly from: typeof PR_REVIEWING | typeof MERGE_WAIT;
  readonly method: MergeMethod;
  readonly local?: boolean;
}

/** 자동 병합 관문이 `mergeStateStatus` UNKNOWN 을 다시 읽는 간격·횟수(계획 9-2 — 판정은 마지막 응답 하나로). */
const GATE_UNKNOWN_WAIT_MS = 10_000;
const GATE_UNKNOWN_RETRIES = 2;
/**
 * 응답을 받지 못한 자동 병합의 시도 기록이 남은 head 가 병합돼 있을 때, GitHub 의 병합 시각(`mergedAt`)이 시도 뒤 이만큼 안이면 그 시도의
 * 병합으로 본다(GitHub 이 요청을 늦게 끝냄). 더 뒤면 그동안 사람이 GitHub 에서 한 병합이다(PR #33 리뷰). 이 PC 와 GitHub 의 시계 차이를 넉넉히 둔다.
 */
const AUTO_ATTEMPT_WINDOW_MS = 2 * 60_000;

/**
 * 한 번의 PR 확인 결과(`#evaluate` → `#apply`). `ended` 의 `head` 는 그 응답의 PR head — 병합을 누가 시켰는지 맞출 때 쓴다(N2).
 * `wait`·`stay` 의 `detail` 이 null 이면 CI 기록을 건드리지 않는다(I1 — 다른 head 의 체크를 쓰지 않을 때).
 */
type PrOutcome =
  | {
      readonly kind: 'ended';
      readonly merged: boolean;
      readonly mergeSha: string | null;
      readonly head: string;
      readonly mergedAt?: Date | null;
    }
  | { readonly kind: 'foreign'; readonly head: string; readonly detail: CiDetail }
  /** 봇이 푸시 전에 적어 둔 뒤따르는 커밋이 GitHub head 다(C7 — 푸시와 `head_sha` 옮기기 사이에 끊겼다): head 를 옮기고 CI 를 처음부터. */
  | { readonly kind: 'botHead'; readonly head: string; readonly detail: CiDetail }
  | { readonly kind: 'wait'; readonly reason: string; readonly ciState: string; readonly detail: CiDetail | null }
  | { readonly kind: 'fix'; readonly ciState: 'failure' | 'local_failure'; readonly detail: CiDetail }
  /** CI(또는 검사 명령)가 통과했고 리뷰할 차례다 — CI_WAIT 에 통과 상태로 머물며 칸을 기다린다(`#startNextIfIdle` 이 집는다). */
  | { readonly kind: 'review'; readonly ciState: 'success' | 'local_success'; readonly detail: CiDetail }
  | {
      readonly kind: 'stay';
      readonly ciState: string | null;
      readonly detail: CiDetail | null;
      readonly flip?: CiFlip;
      readonly alert?: string;
    };

/**
 * 병합 대기 중에 같은 head 의 CI 결과가 바뀌어 까닭을 고쳐 쓴다. `notify`: 통과·실패로 뒤집혔다 — 대기 세대를 올리고 다시 알린다
 * (앞 판정을 보고 누른 버튼·확인 카드가 나가지 않게). false 면 까닭만 고친다(도는 중·실패한 체크 이름만 바뀜).
 */
interface CiFlip {
  readonly reason: string;
  readonly notify: boolean;
}

/** PR 수정 회차 앞뒤의 작업트리 diff 를 견줄 때의 상한(글자) — 잘리면 뒤쪽 변경을 놓치니 넉넉히. */
const ROUND_DIFF_MAX = 50_000_000;

/** 병합 대기에서 지금 체크로 다시 정하는 CI 표시(`ci_state`). 로컬 검사 판정(local_*)·「확인할 수 없음」(none)·비어 있음(다른 커밋)은 그대로 둔다. */
// `stay` 의 `alert`: 병합 대기의 까닭이 CI 에서 나온 것이 아닌데(리뷰를 건너뜀·리뷰 지적·반박 …) 같은 head 의 CI 가 실패로 바뀌었다 — 까닭 글은
// 그대로 두고, 대기 세대를 올려 이 글을 알림 둘째 줄에 실어 한 번 다시 알린다(앞 알림의 병합 버튼·확인 카드가 먹지 않게).

const REDERIVED_CI_STATES: readonly string[] = ['success', 'failure', 'pending', 'timeout', 'no_run'];

/** PR 에 커밋을 더하는 수정(PR_FIXING): CI 실패(`ci`) · 리뷰 지적(`review` — 그 리뷰 행) · 병합 대기에서 사람의 피드백(`human`). */
type PrFixJob =
  { readonly kind: 'ci' } | { readonly kind: 'review'; readonly reviewId: number } | { readonly kind: 'human'; readonly feedback: string };

/** 한 번의 리뷰 요청에서 재시도까지의 횟수(주 차례가 온전하지 않으면 한 번 더). */
const REVIEW_ATTEMPTS = 2;

/** 확인하는 사이 세션이 PR 확인 상태를 벗어났다(중단·병합 뒤 정리) — 결과 없이 조용히 물러난다(N11). */
class SessionLeftPrStage extends Error {
  constructor() {
    super('세션이 PR 확인 상태를 벗어남');
  }
}

/** 원격의 기준 브랜치를 받지 못했다 — 이번 판정을 건너뛰고 다음 확인에서 다시(N6). */
class BaseFetchFailed extends Error {}

export class IssueAgentService {
  readonly #d: IssueAgentDeps;
  readonly #config: IssueConfig;
  readonly #queue: WorkQueue;
  readonly #concurrency: number;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  /** 세션의 본 에이전트 세션과 따로 도는 보조 세션(검증의 리뷰어, 푸시 전 요약 생성)의 id. 중단 때 함께 끝낸다. */
  readonly #reviewerSessions = new Map<number, string>();
  /** 지금 도는 PR 리뷰 세션(PR_REVIEWING)의 id. 중단·GitHub 쪽 끝맺음·남의 커밋이 이것을 끝낸다(수정 세션과 다른 새 세션이다). */
  readonly #reviewSessions = new Map<number, string>();
  /** 자동 병합 관문이 UNKNOWN 을 다시 읽으려고 기다리는 세션 → 그 기다림을 끊는 신호. 중단·끝맺음·남의 커밋이 끊는다(`#killReview`). */
  readonly #gateWaits = new Map<number, AbortController>();
  /**
   * 사용량 한도로 멈춰 리뷰 대기에 둔 세션 → 리셋 뒤 자동으로 이을 일(`FIX` = 수정 이어서, `VERIFY` = 검증 다시).
   * 다시 띄우면 비워지므로 그때는 사람이 잇는다.
   */
  readonly #limitPaused = new Map<number, 'FIX' | 'VERIFY'>();
  #prefetchBusy = false;
  /** 중단을 요청받은 세션(요청하는 쪽이 표시하고, 작업하는 쪽이 에이전트의 실패를 중단으로 읽는다). */
  readonly #abortRequested = new Set<number>();
  /** 지금 선분석 안에 있는 세션 — 선분석 중단 표시를 남겨도 되는지(끝나는 쪽이 지울 것인지)를 가린다. */
  readonly #preAnalyzing = new Set<number>();
  /** 세션별 마지막 확인 재촉 시각(메모리 — 다시 띄우면 한 번 더 알린다). */
  readonly #lastRemindAt = new Map<number, number>();
  /** 무시 안내를 보낸 "세션 id:상태" — 대기 단계당 한 번만 안내한다. */
  readonly #guidedStates = new Set<string>();
  /**
   * 세션별 「확인 대기 세대」: 대기 상태(DESIGN_WAIT·REVIEW_WAIT·MERGE_WAIT)에 들어갈 때마다 1 올라간다. 답변은 접수할 때 세대를 붙잡고
   * `#handleReply` 가 비교한다 — 「피드백」 처리가 끝나 같은 대기 상태로 돌아왔을 때, 그 전에 접수된 「진행」이 사용자가 보지 못한
   * 새 결과를 승인하는 것을 막는다(상태 이름만으로는 구분되지 않는다). 메모리에만 둔다: 다시 띄우면 처리 중이던 답변도 함께 사라지고,
   * 그 뒤에 접수되는 답변은 그때의 값을 붙잡는다.
   */
  readonly #waitGenerations = new Map<number, number>();
  /** 신뢰할 수 없는 작성자라 건너뛴 이슈(이슈당 한 번만 로그). */
  readonly #untrustedLogged = new Set<string>();
  /** PR 확인이 도는 세션(겹치지 않게). 메모리에만. */
  readonly #checking = new Set<number>();
  /** 세션별 마지막 PR 확인 시각(MERGE_WAIT 는 10분마다). */
  readonly #lastPrCheck = new Map<number, number>();
  /** 세션별 마지막 PR 상태 읽기 오류 글(같은 오류를 활동 로그에 되풀이하지 않게). */
  readonly #lastReadError = new Map<number, string>();
  /** 세션별 마지막 판정 오류 글(같은 까닭). 판정이 한 번 끝나면 지운다. */
  readonly #lastJudgeError = new Map<number, string>();
  /** PR 상태 읽기가 실패하기 시작한 시각(세션 id → ms). 읽히면 지운다 — CI 상한 넘게 이어지면 사람에게 알린다. */
  readonly #readFailingSince = new Map<number, number>();
  /** 읽기 실패를 이미 사람에게 알린 세션 — 실패가 이어지는 동안 한 번만. 읽히면 지운다. */
  readonly #readFailTold = new Set<number>();
  /** 체크만 읽지 못하는 응답을 처음 본 시각(세션 id → 그 head 와 ms). head 가 바뀌거나 읽히면 새로 잰다. */
  readonly #checksUnreadableSince = new Map<number, { readonly head: string | null; readonly since: number }>();
  /** CI 유무 확인이 마지막으로 실패한 까닭(세션 id → 글) — 같은 오류를 확인마다 남기지 않게. 성공하면 지운다. */
  readonly #lastPresenceError = new Map<number, string>();
  /**
   * 병합 대기(까닭이 CI 에서 나온 것이 아닌 세션)에서 통과였던 CI 가 다시 돌기 시작한 head(세션 id → head). 그 뒤 실패로 끝나면
   * 통과 → 실패로 뒤집힌 것으로 보고 다시 알린다(`#mergeWaitCi` 의 `alert`). 메모리에만 — 다시 띄우면 그 한 번은 조용히 지나간다.
   */
  readonly #rerunAfterPass = new Map<number, string | null>();
  /** 마지막 병합 대기 묶음 재촉 시각(메모리 — 다시 띄우면 첫 주기에 한 번 보낼 수 있다). */
  #lastDigestAt = 0;

  constructor(deps: IssueAgentDeps) {
    this.#d = deps;
    this.#config = deps.config;
    this.#concurrency = deps.config.concurrency;
    this.#queue = new WorkQueue(this.#concurrency);
    this.#now = deps.now ?? Date.now;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#sleep = deps.sleep ?? sleep;
  }

  /**
   * 기동 때 한 번: 작업 중이던 세션을 정리한다.
   * 작업 중(ANALYZING·FIXING·VERIFYING·PUSHING)이던 세션은 어디까지 했는지 알 수 없으므로 실패로 닫는다(다시 시작할 수 있다).
   * 확인 대기는 그대로 두고 답변을 계속 받는다. 선분석 중이던 세션은 아직 보여 준 것이 없으니 조용히 큐로 되돌린다.
   * PR 단계는 PR 이 살아 있으니 실패로 닫지 않는다: CI_WAIT·MERGE_WAIT 는 그대로 잇고, PR_FIXING·MERGING 은 병합 대기로(사람에게 — §11),
   * PR_REVIEWING 은 CI 확인으로 되돌린다(리뷰는 읽기 전용이라 남은 것이 없다).
   */
  async start(): Promise<void> {
    const { projects, sessions, events, git } = this.#d;
    projects.setOnAdded(() => this.#queue.submit(() => this.scan().then(() => {}))); // 대상 프로젝트가 추가되면 바로 스캔
    if (!this.#config.enabled) {
      log.info('GitHub 이슈 에이전트 비활성(ISSUE_ENABLED=false)');
      return;
    }
    for (const active of sessions.findActiveAll()) {
      if (active.state === CI_WAIT || active.state === MERGE_WAIT) {
        events.emit(active.id, INFO, '봇 재기동 — PR 확인·병합 대기를 이어 갑니다');
        continue;
      }
      if (active.state === PR_REVIEWING) {
        // 리뷰가 끊겼다: CI 확인으로 되돌리되 CI 표시는 pending 으로 — 첫 확인이 병합·닫힘·남의 커밋을 본 뒤에야 다시 리뷰 차례로 집힌다
        // (통과 표시를 두면 꺼져 있던 동안 바뀐 PR 을 스캔이 먼저 집어 리뷰한다). 판정을 이미 적은 head 는 다시 리뷰하지 않는다
        events.emit(active.id, INFO, '봇 재기동 — PR 리뷰가 끊김: CI 를 다시 확인한 뒤 이어 갑니다');
        active.ciState = 'pending';
        this.#transition(active, CI_WAIT);
        continue;
      }
      if (active.state === PR_FIXING) {
        // 수정이 끊겼다: PR 은 살아 있으니 실패로 닫지 않고 사람에게 — 안 올린 변경을 알린다(작업트리는 남긴다)
        const dir = git.sessionDir(active.projectPath, active.issueNumber);
        const local = existsSync(join(dir, '.git')) ? await git.changedFiles(dir).catch(() => [] as string[]) : [];
        const cur = sessions.find(active.id);
        if (cur === null || cur.state !== PR_FIXING) {
          continue;
        }
        events.emit(cur.id, ERROR, '봇 재기동으로 PR 수정이 끊김 — 병합 대기로 넘깁니다', local.join('\n'));
        this.#toMergeWait(cur, reasonRestart(local), { next: false });
        continue;
      }
      if (active.state === MERGING) {
        // 병합 호출이 끝났는지 모른다 — 기동 때 GitHub 를 부르지 않고 병합 대기로 되돌린다. 다음 확인(곧바로 — 확인 시각은 메모리라 비어 있다)이
        // 병합 여부를 본다. 시도 기록(merge_attempt_sha)은 둔다: 그 head 로 병합돼 있으면 버튼의 병합이다(N2)
        events.emit(active.id, INFO, '봇 재기동 — 병합 중이던 세션: 병합됐는지 다음 확인이 봅니다');
        this.#toMergeWait(active, REASON_MERGE_UNKNOWN, { next: false });
        continue;
      }
      if (!isWaiting(active)) {
        active.lastError = `봇 재기동으로 중단됨(상태 ${active.state})`;
        events.emit(active.id, ERROR, `봇 재기동으로 중단됨 (상태 ${active.state})`);
        this.#transition(active, FAILED);
        log.warn(`이슈 세션 ${sessionRef(active)} 재기동으로 FAILED 처리`);
        await this.#cleanup(active);
      } else {
        events.emit(active.id, INFO, '봇 재기동 — 대기 상태 유지, 답변을 계속 받습니다');
      }
    }
    const preparing = sessions.findPreparing();
    if (preparing !== null) {
      await this.#cleanup(preparing);
      events.emit(preparing.id, INFO, '봇 재기동 — 선분석 중단, 큐로 복귀');
      this.#transition(preparing, NEW);
    }
    log.info(
      `GitHub 이슈 에이전트 활성 — projects=[${projects.projects().join(', ')}] label=${this.#config.label} prefetch=${this.#config.prefetch}`,
    );
  }

  enabled(): boolean {
    return this.#config.enabled;
  }

  /** 넣어 둔 작업이 모두 끝나기를 기다린다(테스트·종료용). */
  async idle(): Promise<void> {
    await this.#queue.idle();
    await this.#d.notifier.flush();
  }

  // ---------------------------------------------------------------- 폴링 진입점

  /** 라벨 이슈 스캔 → NEW 세션 등록 → 자리가 있으면 다음 건 시작. 돌려주는 값: 새로 큐에 넣은 건수. */
  async scan(): Promise<number> {
    const { projects, github, sessions, events, notifier } = this.#d;
    const label = this.#config.label;
    if (!this.#config.enabled) {
      return 0;
    }
    if (!hasScanLabel(label)) {
      log.warn('스캔 라벨(ISSUE_LABEL)이 비어 있어 이슈를 처리하지 않습니다 — 설치 점검에서 고치는 방법을 확인하세요');
      // 라벨로 찾지 않을 뿐, 손으로 시작한 세션은 돌아야 한다: 한도로 큐에 되돌아간 세션·한도로 멈춘 세션은 이 주기가 다시 시작한다
      this.#startNextIfIdle();
      return 0;
    }
    let added = 0;
    for (const path of projects.projects()) {
      if (path.trim() === '') {
        continue;
      }
      try {
        const p = await projects.project(path.trim());
        for (const is of await github.openIssues(p.path, label)) {
          if (sessions.findByIssue(p.path, is.iid) !== null) {
            continue;
          }
          const why = this.#untrustedReason(is);
          if (why !== null) {
            const key = `${p.path}#${is.iid}`;
            if (!this.#untrustedLogged.has(key)) {
              this.#untrustedLogged.add(key); // 스캔 주기마다 같은 줄이 반복되지 않게 이슈당 한 번
              log.warn(`이슈 ${key} 는 처리하지 않습니다: ${why}`);
            }
            continue;
          }
          const s = sessions.insertIgnore(newSession(p, is));
          if (s !== null) {
            added++;
            events.emit(s.id, INFO, `라벨 '${label}' 스캔으로 큐 추가`);
            notifier.sendSelf(`${PFX}큐 추가: ${sessionRef(s)} — ${is.title}\n${is.webUrl}`);
          }
        }
      } catch (e) {
        log.warn(`GitHub 이슈 스캔 실패 project=${path}: ${errorText(e)}`);
      }
    }
    if (added > 0) {
      log.info(`이슈 스캔 — ${added}건 큐 추가`);
    }
    this.#startNextIfIdle();
    return added;
  }

  /**
   * 이슈 본문 작성자가 저장소 쓰기 관계(OWNER·MEMBER·COLLABORATOR)가 아니면 사유를, 처리해도 되면 null 을 돌려준다.
   * 이슈 본문은 에이전트 프롬프트로 들어가는 외부 입력이라 기본으로 확인한다(`GITHUB_TRUSTED_AUTHORS_ONLY=false` 로 끌 수 있다).
   */
  #untrustedReason(is: Issue): string | null {
    if (!this.#d.github.requiresTrustedAuthor() || isTrustedAssociation(is.authorAssociation)) {
      return null;
    }
    const association = is.authorAssociation.trim() === '' ? '알 수 없음' : is.authorAssociation;
    return `작성자 ${is.author} 의 저장소 관계(${association})가 OWNER/MEMBER/COLLABORATOR 가 아닙니다(github.trusted-authors-only)`;
  }

  /**
   * 메신저 명령 라우터가 넘긴 글을 확인 답변으로 전달한다(화면 입력과 같은 `#handleReply` 로 간다).
   * 글 앞에 세션 참조(#1, shop#1, owner/repo#1 — 「병합 shop#1」 꼴도)가 있으면 그 세션으로(대기가 하나여도 참조를 뗀다).
   * 참조가 없으면 대기가 하나일 때만 그 세션으로 보낸다. 여럿이면 어느 것이든(「진행」·「중단」·피드백 모두) 받지 않고 대상을 요청한다 —
   * 병합 대기 알림에 답한 「중단」·「피드백: …」 이 함께 기다리던 PR 전 세션을 닫거나 다시 고치게 하지 않게(정한 것 (l)).
   * 답변으로 인정하는 것은 명령(진행·승인·중단·diff·상태·검증·병합)과 「피드백: …」 뿐이다 — 스티커·잡담이 설계 피드백으로
   * 쓰여 재설계가 돌았던 일이 있었다. 무시·참조 누락 안내는 대기 단계당 한 번 여기서 보낸다.
   */
  deliverReply(text: string | null): ReplyOutcome {
    if (!this.#config.enabled) {
      return 'NO_WAITING';
    }
    // 앞선 답변을 처리하는 중인 세션도 대상이다: 세션별 줄이 순서를 지키고, 그 사이 단계가 바뀌면 #handleReply 가 버린다
    const waiting = this.#d.sessions.findWaiting();
    if (waiting.length === 0) {
      return 'NO_WAITING';
    }
    // 「병합 shop#1」 → 「shop#1 병합」(참조가 앞이어야 읽는다) — 병합 대기 알림이 「병합 acme/shop#1」 꼴을 안내한다
    const body = normalizeMergeReply((text ?? '').trim());
    let target: IssueSession | null;
    let rest = body;
    const split = splitSessionRef(body, waiting);
    if (split !== null) {
      target = waiting.find((w) => w.id === split.sessionId) ?? null;
      rest = split.rest;
    } else if (waiting.length === 1) {
      target = waiting[0]!;
    } else {
      return this.#rejectWithoutTarget(waiting, body);
    }
    const accepted = parseSelfReply(rest);
    if (accepted === null || target === null) {
      this.#guideIgnored(waiting[0]!, body);
      return 'IGNORED';
    }
    // 「피드백:」 을 붙여 쓴 글은 접두어를 뗀 뒤에도 피드백으로 다룬다(뗀 글이 「검증만 다시」처럼 읽혀도 명령이 아니다)
    const feedback = hasFeedbackPrefix(rest);
    if (target.state === MERGE_WAIT && !feedback && isApproveOrVerify(accepted)) {
      this.#refuseInMergeWait(target, accepted); // 병합 대기의 「진행」·「검증」: 전달하지 않고 안내만
      return 'IGNORED';
    }
    this.#dispatchReply(target, accepted, this.#waitGeneration(target.id), feedback);
    return 'DELIVERED';
  }

  /** 대기 세션이 여럿인데 참조가 없는 글: 답변 형식이면 참조를 요청하고, 아니면 무시한다. */
  #rejectWithoutTarget(waiting: readonly IssueSession[], body: string): ReplyOutcome {
    const first = waiting[0]!;
    if (body === '' || parseSelfReply(body) === null) {
      this.#guideIgnored(first, body);
      return 'IGNORED';
    }
    const refs = waiting.map((w) => `#${w.issueNumber}(${w.projectPath.slice(w.projectPath.lastIndexOf('/') + 1)})`).join(', ');
    this.#d.events.emit(first.id, INFO, `대상 세션이 없는 답변 무시: ${abbreviate(body, 160)}`);
    const key = `multi:${waiting.map((w) => w.id).join(',')}`;
    if (!this.#guidedStates.has(key)) {
      this.#guidedStates.add(key);
      this.#d.notifier.sendSelf(
        `${PFX}확인 대기 중인 이슈가 ${waiting.length}건이라 답변 앞에 대상을 붙여 주세요. 예) 「shop#1 진행」「#7 피드백: …」 (대기: ${refs})` +
          `\n방금 메시지는 적용하지 않았습니다: 「${abbreviate(body, 40)}」`,
      );
    }
    return 'NEEDS_REF';
  }

  /** 답변이 아닌 글을 무시했다는 기록. 문장처럼 보일 때만 대기 단계당 한 번 안내한다(스티커 같은 짧은 것은 조용히 무시). */
  #guideIgnored(first: IssueSession, body: string): void {
    if (body === '') {
      return;
    }
    // 앱 로그에는 글을 남기지 않는다(활동 로그에만)
    this.#d.events.emit(first.id, INFO, `자기 대화 메시지 무시(명령/피드백: 접두어 아님): ${abbreviate(body, 200)}`);
    const key = `${first.id}:${first.state}`;
    if (looksLikeSentence(body) && !this.#guidedStates.has(key)) {
      this.#guidedStates.add(key);
      this.#d.notifier.sendSelf(`${PFX}${SELF_REPLY_GUIDE} 방금 메시지는 적용하지 않았습니다: 「${abbreviate(body, 40)}」`);
    }
  }

  #dispatchReply(s: IssueSession, reply: string, generation: number, feedback = false): void {
    const id = s.id;
    const expected = s.state; // 같은 대기 단계·같은 세대의 답변만 적용한다
    log.info(`이슈 ${sessionRef(s)} 답변 수신`);
    this.#d.events.emit(id, REPLY, `자기 대화 답변: ${abbreviate(reply, 200)}`, reply);
    this.#queue.submitFor(id, () => this.#handleReply(id, reply, expected, generation, null, feedback), this.#replySlot(s));
  }

  /**
   * 답 처리의 작업 줄 자리: PR 단계(병합 대기)의 답은 자리를 기다리지 않는다 — 병합·상태·중단이 다른 이슈의 분석 뒤에 줄 서지 않게.
   * 피드백이면 그 안에서 PR_FIXING 으로 바꾸고, Claude 를 띄우는 `#prFix` 는 자리를 기다린다(정한 것 (g)).
   */
  #replySlot(s: IssueSession): { readonly slot: boolean } {
    return { slot: !isPrStage(s) };
  }

  #waitGeneration(id: number): number {
    return this.#waitGenerations.get(id) ?? 0;
  }

  /**
   * 확인 대기 알림: 지금 대기 상태·세대를 실어 보낸다(메신저가 버튼을 그릴 수 있으면 답변 버튼이 붙는다).
   * `extra`: 병합 대기의 head·대상 브랜치·막힘(메신저 병합 확인 글·버튼).
   */
  #notifyWait(s: IssueSession, text: string, extra: Pick<WaitTarget, 'sha' | 'base' | 'blocked'> = {}): void {
    this.#d.notifier.sendWait(text, {
      sessionId: s.id,
      ref: sessionRef(s),
      state: s.state,
      generation: this.#waitGeneration(s.id),
      ...extra,
    });
  }

  /**
   * 메신저 버튼용: 세션이 버튼을 만든 때의 대기 상태·세대 그대로면 null, 아니면 지금 상태(지난 버튼 안내용).
   */
  staleWaitState(sessionId: number, expectedState: string, expectedGeneration: number): string | null {
    const s = this.#d.sessions.find(sessionId);
    if (s === null) {
      return '없음';
    }
    if (!isWaiting(s) || s.state !== expectedState) {
      return s.state;
    }
    return this.#waitGeneration(sessionId) === expectedGeneration ? null : `${s.state}(새 결과)`;
  }

  /**
   * 메신저 버튼·답장 입력이 만든 답변을 그 세션·그 대기 세대에 전달한다(대상 지정이 필요 없다).
   * 대기 상태·세대가 다르면 적용하지 않고 지금 상태를 돌려준다. 전달했으면 null.
   * `mergeSha`: 병합 확인 버튼이 실어 온 head(N1) — 서비스가 지금 head 와 비교해 같을 때만 병합한다. null 이면 글로 온 「병합」처럼 확인 카드부터.
   */
  replyFromChoice(
    sessionId: number,
    expectedState: string,
    expectedGeneration: number,
    reply: string,
    mergeSha: string | null = null,
  ): string | null {
    const stale = this.staleWaitState(sessionId, expectedState, expectedGeneration);
    if (stale !== null) {
      return stale;
    }
    const s = this.#d.sessions.find(sessionId);
    this.#d.events.emit(
      sessionId,
      REPLY,
      `메신저 버튼 답변: ${abbreviate(reply, 200)}${mergeSha === null ? '' : ` (head ${shortSha(mergeSha) || '없음'})`}`,
      reply,
    );
    this.#queue.submitFor(
      sessionId,
      () => this.#handleReply(sessionId, reply, expectedState, expectedGeneration, null, false, mergeSha),
      s === null ? {} : this.#replySlot(s),
    );
    return null;
  }

  /** 메신저의 이슈 고르기: 대상 프로젝트의 열린 이슈 최근 `limit` 건. 대상 프로젝트가 아니면 빈 목록. 조회 실패는 예외. */
  async openIssuesForPick(project: string, limit: number): Promise<Issue[]> {
    return this.#d.projects.projects().includes(project) ? this.#d.github.recentOpenIssues(project, limit) : [];
  }

  /** 확인 대기가 길어진 세션을 다시 알린다(주기적으로 불린다). */
  remindWaiting(): void {
    if (!this.#config.enabled) {
      return;
    }
    for (const w of this.#d.sessions.findWaiting()) {
      if (w.state === MERGE_WAIT) {
        continue; // 병합 대기는 세션마다 재촉하지 않고 하루 한 번 묶어서(#mergeDigest)
      }
      if (!this.#queue.isBusy(w.id)) {
        this.#remindIfStale(w);
      }
    }
    this.#mergeDigest();
  }

  /** 확인 대기가 길어지면(기본 4시간) 그 간격으로 다시 알린다. 뒤에서 큐가 막혀 있는 것을 사용자가 알 수 있게. */
  #remindIfStale(s: IssueSession): void {
    const remindMs = this.#config.waitRemindMs;
    if (remindMs <= 0) {
      return;
    }
    const now = this.#now();
    const waitedMs = now - s.updatedAt.getTime();
    const last = this.#lastRemindAt.get(s.id) ?? 0;
    if (waitedMs < remindMs || now - last < remindMs) {
      return;
    }
    this.#lastRemindAt.set(s.id, now);
    const hours = Math.max(1, Math.floor(waitedMs / 3_600_000));
    const next = this.nextSession();
    const what = s.state === DESIGN_WAIT ? '설계안 확인' : '변경 내용 리뷰';
    this.#d.events.emit(s.id, INFO, `확인 대기 ${hours}시간 경과 — 리마인더 발송`);
    this.#notifyWait(
      s,
      `${PFX}⏰ ${sessionRef(s)} ${what}을 ${hours}시간째 기다리고 있습니다.` +
        (next !== null ? ` 뒤에 ${sessionRef(next)} 이(가) 대기 중입니다.` : '') +
        `\n답변: 진행 / 중단 / 피드백: …  (대시보드 :${this.#d.port}/agent#s=${s.id})`,
    );
  }

  /**
   * 화면에서 넣는 답변 — 자기 대화의 글과 같게 처리한다(진행·중단·diff·피드백).
   * `sessionId` 가 있으면 화면이 보고 있던 세션이 지금 대기 중일 때만 받는다(세션이 바뀐 뒤 잘못 적용되지 않게).
   * `note`: 「진행」과 함께 보낸 코멘트(입력칸에 글을 쓴 채 진행을 누른 경우). 설계 확인에서는 설계대로 수정하되
   * 코멘트를 추가 지시로 넘기고, 리뷰 확인에서는 푸시하지 않고 코멘트를 반영해 추가 수정한다(확인 안 된 변경이 올라가지 않게).
   * 돌려주는 값: 접수 결과 문구.
   */
  injectReply(text: string | null, sessionId: number | null = null, note: string | null = null): string {
    if (!this.#config.enabled) {
      return '이슈 에이전트가 비활성 상태입니다.';
    }
    const { sessions, events, notifier } = this.#d;
    const waiting = sessions.findWaiting();
    let s: IssueSession | null;
    if (sessionId !== null) {
      s = sessions.find(sessionId);
      if (s === null || !isActive(s)) {
        return `세션 ${sessionId} 은(는) 진행 중이 아닙니다. 화면을 새로고침해 주세요.`;
      }
      if (!isWaiting(s)) {
        return `${sessionRef(s)} 는 지금 ${s.state} 단계라 답변을 받지 않습니다.`;
      }
    } else if (waiting.length === 1) {
      s = waiting[0]!;
    } else if (waiting.length === 0) {
      return '확인을 기다리는 세션이 없습니다.';
    } else {
      return `확인 대기 중인 세션이 ${waiting.length}건입니다. 대상 세션을 지정해 주세요: ${waiting.map(sessionRef).join(', ')}`;
    }
    if (this.#queue.isBusy(s.id)) {
      return `${sessionRef(s)} 의 이전 답변을 처리하는 중입니다. 잠시 후 다시 시도하세요.`;
    }
    const id = s.id;
    const reply = (text ?? '').trim();
    if (reply === '') {
      return '답변 내용이 비어 있습니다.';
    }
    if (s.state === MERGE_WAIT && MERGE.has(norm(reply))) {
      // 화면의 병합은 보여 준 head SHA 를 함께 보내는 「병합」 버튼(/api/issues-merge)으로만(정한 것 (ak))
      return '병합은 화면의 「병합」 버튼으로 해 주세요(보신 head 를 확인하고 병합합니다).';
    }
    if (s.state === MERGE_WAIT && isApproveOrVerify(reply)) {
      // 병합 대기의 「진행」·「검증」은 아무 일도 하지 않는다 — 「전달했습니다」로 답하면 화면이 성공으로 읽고 입력을 지운다
      return MERGE_WAIT_INPUT_ONLY;
    }
    const expected = s.state;
    const generation = this.#waitGeneration(id);
    // 코멘트는 승인(진행)일 때만 따로 다룬다 — 그 외 답변은 본문 자체가 피드백이다
    const extra = note === null || note.trim() === '' || !APPROVE.has(norm(reply)) ? null : note.trim();
    const shown = extra === null ? reply : `${reply} + 코멘트: ${extra}`;
    log.info(`이슈 ${sessionRef(s)} 답변 주입(관리 API)`);
    notifier.sendSelf(`${PFX}(관리 페이지 답변) ${abbreviate(shown, 200)}`);
    events.emit(id, REPLY, `모니터 답변: ${abbreviate(shown, 200)}`, shown);
    this.#queue.submitFor(id, () => this.#handleReply(id, reply, expected, generation, extra), this.#replySlot(s));
    return `${sessionRef(s)} 에 답변을 전달했습니다: ${abbreviate(shown, 80)}`; // 화면이 「전달했습니다」로 성공을 가린다(화면 계약)
  }

  /**
   * 에이전트 화면 「이슈 목록」: 대상 프로젝트(또는 내 저장소)의 열린 이슈(최근 갱신 순 50건)와 이슈마다의 세션 상태.
   * 화면이 창을 열 때만 부른다(주기 호출 없음).
   */
  async openIssueList(project: string | null): Promise<OpenIssueList> {
    if (!this.#config.enabled) {
      return { ok: false, result: DISABLED };
    }
    const loc = await this.#locate(project);
    if (loc.failure !== null) {
      return { ok: false, result: loc.failure };
    }
    try {
      // 대상이면 기억해 둔 저장소 정보로 정규 경로를, 아니면 내 저장소 목록의 경로를 그대로 쓴다(저장소 정보를 기억하지 않는다)
      const path = loc.target ? (await this.#d.projects.project(loc.path)).path : loc.path;
      const issues: OpenIssueItem[] = [];
      for (const is of await this.#d.github.recentOpenIssues(path, 50)) {
        const item: Writable<OpenIssueItem> = { iid: is.iid, title: is.title, labels: is.labels, author: is.author, webUrl: is.webUrl };
        const blocked = this.#untrustedReason(is);
        if (blocked !== null) {
          item.blocked = blocked;
        }
        const s = this.#d.sessions.findByIssue(path, is.iid);
        if (s !== null) {
          item.sessionId = s.id;
          item.state = s.state;
          item.active = isActive(s);
        }
        issues.push(item);
      }
      return { ok: true, project: path, target: loc.target, archived: loc.archived, label: this.#config.label, issues };
    } catch (e) {
      log.warn(`GitHub 이슈 목록 조회 실패 project=${loc.path}: ${errorText(e)}`);
      return { ok: false, result: `이슈 목록 조회 실패: ${messageOf(e)}` };
    }
  }

  /**
   * `project` 가 대상 프로젝트면 그 경로, 아니면 내 저장소 목록(60초 캐시)에서 찾은 정규 경로. 둘 다 아니거나 목록을 못 읽으면 failure.
   * 목록에 없는 저장소(다른 사람·조직)는 여기서 끊어 GitHub 이슈 조회를 하지 않는다.
   */
  async #locate(project: string | null): Promise<Located> {
    const p = (project ?? '').trim();
    const resolved = this.#d.projects.resolveProject(p);
    if (resolved !== null) {
      return { path: resolved, target: true, archived: false, failure: null };
    }
    if (!validRepoPath(p)) {
      return {
        path: null,
        target: false,
        archived: false,
        failure: `대상 프로젝트에서 '${p}' 를 찾지 못했습니다. 저장소는 owner/repo 형식이어야 합니다.`,
      };
    }
    const own: OwnRepo = await this.#d.projects.findOwnRepo(p);
    if (!own.found) {
      return { path: null, target: false, archived: false, failure: own.failure };
    }
    return { path: own.path, target: false, archived: own.archived, failure: null };
  }

  /**
   * 에이전트 화면 「이슈 목록」의 시작·다시 시작. 순서: ① 대상/내 저장소 판정 ② 보관 저장소 거부(대상이 아닐 때)
   * ③ 이슈 조회(없음·닫힘·PR)·신뢰 작성자·진행 중 세션 확인 — 여기까지 실패하면 대상 목록을 바꾸지 않는다 ④ 대상이 아니면 추가
   * ⑤ 수동 시작. 추가 뒤 스캔은 ⑤가 끝난 다음에 건다: 스캔이 먼저 같은 이슈를 집으면 ⑤가 「이미 진행 중」으로 실패하므로
   * 추가(스캔 보류) → 수동 시작 → 스캔 순서로 하고, 스캔은 세션이 이미 있으면 건너뛴다.
   */
  async startIssue(project: string | null, number: number): Promise<StartIssueResult> {
    const out: Writable<StartIssueResult> = { ok: false, added: false, result: '' };
    out.result = await this.#checkAndStart(project, number, out);
    return out;
  }

  async #checkAndStart(project: string | null, number: number, out: Writable<StartIssueResult>): Promise<string> {
    if (!this.#config.enabled) {
      return DISABLED;
    }
    if (!Number.isInteger(number) || number <= 0) {
      return '이슈 번호는 양의 정수여야 합니다.';
    }
    const loc = await this.#locate(project);
    if (loc.failure !== null) {
      return loc.failure;
    }
    if (!loc.target && loc.archived) {
      return `${loc.path} 는 보관(archived)된 저장소라 대상 프로젝트로 추가하지 않습니다.`;
    }
    const ref = `${loc.path}#${number}`;
    let is: Issue;
    try {
      is = await this.#d.github.issue(loc.path, number);
    } catch (e) {
      log.warn(`GitHub 이슈 조회 실패 ref=${ref}: ${errorText(e)}`);
      return `이슈 조회 실패: ${messageOf(e)}`;
    }
    const why = this.#rejectionReason(loc.path, ref, is);
    if (why !== null) {
      return why;
    }
    let added = false;
    if (!loc.target) {
      const ar: AddResult = await this.#d.projects.addProjectChecked(loc.path, false);
      if (!ar.present) {
        return ar.message;
      }
      added = ar.added;
    }
    return this.#startAfterAdd(loc.path, is, ref, added, out);
  }

  /** ③의 이슈 단위 검사: 닫힘·신뢰 작성자·진행 중 세션. 통과하면 null. */
  #rejectionReason(path: string, ref: string, is: Issue): string | null {
    if (isClosed(is)) {
      return `${ref} 는 닫힌 이슈입니다.`;
    }
    const untrusted = this.#untrustedReason(is);
    if (untrusted !== null) {
      return `${ref} 는 처리하지 않습니다: ${untrusted}`;
    }
    const existing = this.#d.sessions.findByIssue(path, is.iid);
    if (existing !== null && isActive(existing)) {
      return `${sessionRef(existing)} 는 이미 진행 중입니다 (상태 ${existing.state}).`;
    }
    return null;
  }

  /** ⑤ 수동 시작과 그 뒤의 스캔. 추가(added)는 시작이 실패해도 남으므로 문구로 알린다. */
  async #startAfterAdd(path: string, is: Issue, ref: string, added: boolean, out: Writable<StartIssueResult>): Promise<string> {
    out.added = added;
    out.ref = ref;
    const addedNote = added ? `${path} 를 대상 프로젝트에 추가했습니다. ` : '';
    try {
      const queued = this.#d.sessions.findByIssue(path, is.iid);
      if (queued !== null && queued.state === NEW) {
        // ④~⑤ 사이에 주기 스캔이 같은 이슈를 먼저 큐에 넣었다 — 뜻한 결과이므로 성공으로 알린다
        out.ok = true;
        return `${addedNote}${ref} 는 이미 큐에 있습니다.`;
      }
      const r = this.#enqueueManual(await this.#d.projects.project(path), is, ref);
      out.ok = r.ok;
      return addedNote + r.message;
    } catch (e) {
      log.warn(`이슈 시작 실패 ref=${ref}: ${errorText(e)}`);
      return `${added ? `${path} 는 대상 프로젝트에 추가했지만 ` : ''}시작하지 못했습니다: ${messageOf(e)}`;
    } finally {
      if (added) {
        this.#queue.submit(() => this.scan().then(() => {}));
      }
    }
  }

  /**
   * 화면에서 GitHub 이슈를 등록한다. 대상 프로젝트에 등록된 저장소만 받는다.
   * `start` 면 스캔 라벨을 붙여 만들고 곧바로 큐에 넣는다(스캔 주기를 기다리지 않는다).
   */
  async createIssue(project: string | null, title: string | null, description: string | null, start: boolean): Promise<CreateIssueResult> {
    if (!this.#config.enabled) {
      return { ok: false, result: DISABLED };
    }
    const t = (title ?? '').trim();
    if (t === '' || t.length > 255) {
      return { ok: false, result: t === '' ? '제목을 입력해 주세요.' : '제목은 255자까지입니다.' };
    }
    const { projects, github } = this.#d;
    const resolved = projects.resolveProject((project ?? '').trim());
    if (resolved === null) {
      return { ok: false, result: `대상 프로젝트에서 '${project}' 를 찾지 못했습니다: [${projects.projects().join(', ')}]` };
    }
    try {
      const p = await projects.project(resolved);
      const is = await github.createIssue(p.path, t, (description ?? '').trim(), start ? this.#config.label : null);
      const ref = `${p.path}#${is.iid}`;
      const result = start
        ? `이슈를 등록했습니다. ${await this.#startManual(ref)}`
        : `${ref} 이슈를 등록했습니다(라벨 없음 — 에이전트는 시작하지 않습니다).`;
      return { ok: true, ref, url: is.webUrl, result };
    } catch (e) {
      log.warn(`GitHub 이슈 등록 실패 project=${resolved}: ${errorText(e)}`);
      return { ok: false, result: `이슈 등록 실패: ${messageOf(e)}` };
    }
  }

  // ---------------------------------------------------------------- 명령 (이슈 …)

  /**
   * `이슈 <하위 명령>` 처리. 돌려주는 글은 부르는 쪽이 그대로 보낸다.
   * 하위 명령: 상태 | 중단 | 스캔 | 목록 | 프로젝트 … | <owner/repo#번호 | repo#번호 | 이슈 URL>
   */
  async command(rest: string | null): Promise<string> {
    if (!this.#config.enabled) {
      return DISABLED;
    }
    const { projects, sessions } = this.#d;
    const r = (rest ?? '').trim();
    const key = norm(r);
    if (key === '' || key === '도움말' || key === 'help') {
      return HELP;
    }
    if (STATUS.has(key)) {
      return this.statusText();
    }
    if (key === '목록' || key === 'list') {
      return this.#listText();
    }
    if (key === '스캔' || key === 'scan') {
      const added = await this.scan();
      return added > 0
        ? `이슈 스캔 완료 — ${added}건 큐 추가.`
        : `이슈 스캔 완료 — 새 이슈 없음(대상 ${projects.projects().length}개 프로젝트, 라벨 '${this.#config.label}').`;
    }
    if (key === '프로젝트' || key === 'projects') {
      const list = projects.projects();
      return `대상 프로젝트(${list.length}개): ${list.join(', ')}\n추가: 이슈 프로젝트 추가 owner/repo · 삭제: 이슈 프로젝트 삭제 owner/repo`;
    }
    if (r.startsWith('프로젝트 ')) {
      const body = r.slice(5).trim();
      const gap = body.search(/\s/);
      const sub = norm(gap < 0 ? body : body.slice(0, gap));
      const arg = gap < 0 ? '' : body.slice(gap).trimStart();
      if (sub === '추가' || sub === 'add') {
        return projects.addProject(arg);
      }
      if (sub === '삭제' || sub === '제거' || sub === 'remove') {
        return projects.removeProject(arg);
      }
    }
    if (ABORT.has(key) || r.startsWith('중단 ')) {
      const targets = sessions.findAbortable(); // 대기열(NEW·PREPARING·READY) 포함
      if (targets.length === 0) {
        return '진행 중인 이슈가 없습니다.';
      }
      const split = r.startsWith('중단 ') ? splitSessionRef(r.slice(3), targets) : null;
      if (split !== null) {
        return this.#requestAbort(split.sessionId, '사용자 요청');
      }
      if (targets.length === 1) {
        return this.#requestAbort(targets[0]!.id, '사용자 요청');
      }
      return abortChooseText(targets);
    }
    return this.#startManual(r);
  }

  async #startManual(spec: string): Promise<string> {
    const parsed = parseIssueSpec(spec);
    if (parsed === null) {
      return `이슈를 인식하지 못했습니다. 형식: owner/repo#123 또는 이슈 URL\n${HELP}`;
    }
    const { projects, github } = this.#d;
    const resolved = projects.resolveProject(parsed.path);
    if (resolved === null) {
      return (
        `대상 프로젝트에서 '${parsed.path}' 를 찾지 못했습니다: [${projects.projects().join(', ')}]` +
        '\n추가: 이슈 프로젝트 추가 owner/repo (또는 관리 페이지)'
      );
    }
    try {
      const p = await projects.project(resolved);
      const is = await github.issue(p.path, parsed.number);
      const why = this.#untrustedReason(is);
      if (why !== null) {
        return `${p.path}#${parsed.number} 는 처리하지 않습니다: ${why}`;
      }
      return this.#enqueueManual(p, is, spec.trim()).message;
    } catch (e) {
      return `이슈 조회 실패: ${messageOf(e)}`;
    }
  }

  /**
   * 이미 검사를 통과한 이슈를 큐에 넣는다. 끝난 세션이 있으면 처음부터 다시(NEW), 진행 중이면 거부, 없으면 새로 만든다.
   * 메신저의 `이슈 owner/repo#n` 명령과 화면의 시작이 함께 쓴다.
   */
  #enqueueManual(p: Project, is: Issue, spec: string): StartResult {
    const { sessions, events } = this.#d;
    const existing = sessions.findByIssue(p.path, is.iid);
    if (existing !== null) {
      if (isActive(existing)) {
        return { ok: false, message: `${sessionRef(existing)} 는 이미 진행 중입니다 (상태 ${existing.state}).` };
      }
      // 끝난 세션을 다시 시작: 끝난 상태일 때만 바꾸는 조건부 쓰기(겹친 요청·그 사이 시작된 세션을 덮어쓰지 않는다)
      const from = existing.state;
      if (!sessions.restartIfFinished(existing.id, is.title)) {
        return { ok: false, message: `${sessionRef(existing)} 는 이미 진행 중입니다 (다른 요청이 먼저 시작했습니다).` };
      }
      events.clear(existing.id);
      events.emit(existing.id, INFO, `수동 재시작 (이슈 ${spec})`);
      events.emit(existing.id, STATE, `${from} → ${NEW}`, NEW);
    } else {
      const created = sessions.insertIgnore(newSession(p, is));
      if (created !== null) {
        events.emit(created.id, INFO, `수동 시작 (이슈 ${spec})`);
      }
    }
    this.#queue.submit(() => this.#startNextIfIdle());
    const active = this.#activeCount();
    return {
      ok: true,
      message:
        `${p.path}#${is.iid} (${is.title}) 를 큐에 넣었습니다.` +
        (active >= this.#concurrency
          ? ` 현재 ${active}건 진행 중(동시 ${this.#concurrency}건)이라 자리가 나면 시작합니다.`
          : ' 곧 분석을 시작합니다.'),
    };
  }

  statusText(): string {
    const { sessions } = this.#d;
    const active = sessions.findActiveAll();
    let out: string;
    if (active.length === 0) {
      out = `진행 중인 이슈: 없음 (동시 ${this.#concurrency}건)`;
    } else {
      // 칸(동시 처리 수)은 CI_WAIT·MERGE_WAIT 를 빼고 센다 — 칸을 쥐지 않는 PR 단계는 따로 적는다(리뷰·수정 중인 PR 은 칸 쪽에만)
      const slots = active.filter(holdsSlot).length;
      const pr = active.filter(waitsOnPr).length;
      out = `진행 중 ${slots}/${this.#concurrency}건${pr > 0 ? ` · PR 진행 ${pr}건` : ''}`;
      for (const s of active) {
        out +=
          `\n• ${sessionRef(s)} — ${abbreviate(s.issueTitle, 50)}` +
          `\n  상태: ${s.state}${this.#queue.isBusy(s.id) ? ' (작업 중)' : ''} · 피드백 ${s.feedbackRounds}회`;
        if (s.branchName !== null) {
          out += ` · 브랜치 ${s.branchName}`;
        }
        if (isPrStage(s) && s.prNumber !== null) {
          out += ` · PR #${s.prNumber}`;
        }
        if (s.state === MERGE_WAIT && s.waitReason !== null) {
          out += ` · 까닭: ${abbreviate(s.waitReason, 60)}`;
        }
      }
    }
    const ready = sessions.findReady();
    const preparing = sessions.findPreparing();
    const next = ready ?? preparing ?? sessions.findNextNew();
    const mark = ready !== null ? ' (설계 준비됨)' : preparing !== null ? ' (선분석 중)' : '';
    return `${out}\n다음 대기: ${next === null ? '없음' : `${sessionRef(next)} — ${next.issueTitle}${mark}`}`;
  }

  #listText(): string {
    const list = this.#d.sessions.recent(10);
    if (list.length === 0) {
      return '세션 이력이 없습니다.';
    }
    let out = '최근 세션:';
    for (const s of list) {
      out += `\n• ${sessionRef(s)} [${s.state}] ${s.issueTitle}`;
      if (s.prUrl !== null && s.prUrl.trim() !== '') {
        out += `\n   PR: ${s.prUrl}`;
      }
    }
    return out;
  }

  recent(limit: number): IssueSession[] {
    return this.#d.sessions.recent(limit);
  }

  /** 목록용(긴 본문 제외). */
  recentLight(limit: number): IssueSession[] {
    return this.#d.sessions.recentLight(limit);
  }

  // ---------------------------------------------------------------- 상태 전이 (작업 줄)

  /**
   * 자리(동시 처리 수)가 남으면 CI 실패 수정 → PR 리뷰 → READY → NEW 순으로 다음 건을 시작한다. PR 을 올린 일의 CI 실패 수정과
   * CI 가 통과한 PR 의 리뷰가 새 이슈보다 먼저다(오래된 순). 선분석이 끝난(READY) 세션이 있으면 분석 없이 바로 설계안을 보여 주고, 없으면 NEW 세션을 분석한다.
   * 그다음 선분석을 할 수 있는지 본다.
   */
  #startNextIfIdle(): void {
    const { usage, sessions } = this.#d;
    if (usage.isLimited()) {
      log.info(`Claude 사용량 한도(리셋 ${usage.limitUntilText()}) — 새 세션 시작 보류`);
      return; // 리셋 뒤 스캔 주기에서 다시 시도한다
    }
    this.#resumeAfterLimit(); // 한도로 멈춰 둔 세션부터 잇는다(자리를 세기 전에 — 다시 이은 세션도 활성 건이다)
    let slots = this.#concurrency - this.#activeCount();
    // 확인 중(#checking)인 세션도 집는다: 확인의 #apply('fix') 가 바로 여기를 부른다(확인 표시는 그 직후 지워진다)
    for (const s of sessions.findInStates([CI_WAIT])) {
      if (slots <= 0) {
        break;
      }
      if ((s.ciState !== 'failure' && s.ciState !== 'local_failure') || this.#queue.isBusy(s.id)) {
        continue;
      }
      if (this.#claimPrFix(s)) {
        slots -= 1;
        const id = s.id;
        this.#queue.submitFor(id, () => this.#prFix(id, { kind: 'ci' }));
      }
    }
    // CI 가 통과해 리뷰 차례를 기다리는 PR(통과 상태로 CI_WAIT 에 머문다)
    for (const s of sessions.findInStates([CI_WAIT])) {
      if (slots <= 0) {
        break;
      }
      if ((s.ciState !== 'success' && s.ciState !== 'local_success') || this.#queue.isBusy(s.id)) {
        continue;
      }
      if (this.#claimPrReview(s)) {
        slots -= 1;
        const id = s.id;
        this.#queue.submitFor(id, () => this.#prReview(id));
      }
    }
    for (let i = 0; i < slots; i++) {
      const ready = sessions.findReady();
      if (ready !== null) {
        const id = ready.id;
        this.#queue.submitFor(id, () => this.#present(id));
        break; // READY 는 1건뿐이고 보여 준 직후 상태가 바뀌므로 다음 차례에 다시 본다
      }
      const next = sessions.findNextNew();
      if (next === null) {
        break;
      }
      const id = next.id;
      if (!sessions.claimState(id, NEW, ANALYZING)) {
        break;
      }
      this.#queue.submitFor(id, () => this.#analyze(id));
    }
    this.#prefetchIfPossible();
  }

  /**
   * 선분석: 자리가 다 찼고(특히 사용자 확인을 기다리는 중) 큐에 NEW 가 있으면, 다음 1건을 뒤에서 미리 분석해 READY 로 둔다.
   * 사용자에게는 자리가 날 때 보여 준다.
   */
  #prefetchIfPossible(): void {
    const { sessions, usage } = this.#d;
    if (!this.#config.prefetch || this.#prefetchBusy || usage.isLimited()) {
      return;
    }
    if (this.#activeCount() < this.#concurrency) {
      return; // 자리가 남아 있으면 바로 분석한다
    }
    if (sessions.findReady() !== null || sessions.findPreparing() !== null) {
      return; // 선분석은 1건만 앞서 간다
    }
    const next = sessions.findNextNew();
    if (next === null) {
      return;
    }
    const id = next.id;
    this.#queue.submitSerial('issue-prefetch', async () => {
      this.#prefetchBusy = true;
      let abortedMidway = false;
      try {
        abortedMidway = await this.#preAnalyze(id);
      } catch (e) {
        log.error(`선분석 작업 오류: ${errorText(e)}`);
      } finally {
        this.#prefetchBusy = false;
      }
      if (abortedMidway) {
        this.#prefetchIfPossible(); // 중단으로 빈 선분석 자리 — 다음 스캔·사용자 동작을 기다리지 않고 다음 건
      }
    });
  }

  async #analyze(id: number): Promise<void> {
    const { sessions, events, notifier } = this.#d;
    const s = sessions.find(id);
    if (s === null || s.state !== ANALYZING) {
      return; // 선점(NEW→ANALYZING) 뒤 그 사이에 중단됐다
    }
    events.emit(id, STATE, `${NEW} → ${ANALYZING}`, ANALYZING);
    notifier.sendSelf(`${PFX}분석 시작: ${sessionRef(s)} — ${s.issueTitle}\n소스를 받아 원인/설계를 정리합니다. (수 분 소요)`);
    // 설계 확인 자동일 때 보낼 안내(「바로 수정을 시작합니다」). 중단되지 않은 것을 확인한 뒤에 보낸다
    let autoText: string | null = null;
    try {
      const r = await this.#analyzeCore(s, '분석');
      s.designText = r.text;
      if (this.#autoDesign(s, r.text)) {
        // 설계 확인 자동: 기다리는 상태(DESIGN_WAIT)를 거치지 않는다 — 설계안은 알리기만 하고(답변 버튼 없음) 바로 수정한다.
        // 대기 세대도 오르지 않는다(답변을 받는 상태가 아니다)
        this.#saveIfStateUnchanged(s);
        autoText = await this.#designMessage(s, r.text, true);
      } else {
        this.#toWait(s, DESIGN_WAIT);
        this.#notifyWait(s, await this.#designMessage(s, r.text));
      }
    } catch (e) {
      if (e instanceof UsageLimitError) {
        // 한도: 실패가 아니라 큐로 되돌려 리셋 뒤 다시 분석한다
        notifier.notifyLimit(e);
        events.emit(id, ERROR, `${e.message} — 큐(NEW)로 되돌립니다. 리셋 후 자동 재시작`, errorText(e));
        this.#transition(s, NEW);
        return;
      }
      await this.#fail(s, '분석 단계', e);
      return;
    }
    if (autoText !== null) {
      // 분석·안내를 만드는 동안(await) DB 의 상태가 바뀌었거나 중단을 눌렀으면 「바로 수정을 시작합니다」를 보내지 않는다 —
      // 중단된 세션이 수정을 시작한다는 안내와 중단 안내를 함께 받지 않게
      if (sessions.find(id)?.state !== ANALYZING) {
        return;
      }
      if (this.#abortRequested.has(id)) {
        await this.#abort(id, '사용자 요청');
        return;
      }
      notifier.sendSelf(autoText);
      await this.#proceedDesignAuto(s);
    }
  }

  /**
   * 선분석. 성공하면 READY, 실패하면 FAILED(알림).
   * 돌려주는 값: 중단되어 끝났으면 true(부르는 쪽이 다음 선분석을 건다). 선점했으면 끝날 때 이 세션의 중단 표시를 지운다.
   */
  async #preAnalyze(id: number): Promise<boolean> {
    const { sessions } = this.#d;
    this.#preAnalyzing.add(id); // 선점 전에 등록 — 중단 표시를 남겨도 되는지의 기준
    let claimed = false;
    try {
      if (sessions.findReady() !== null || sessions.findPreparing() !== null) {
        return false; // 선분석은 1건만 앞서 간다(넣은 때와 도는 때 사이의 변화를 다시 본다)
      }
      if (!sessions.claimState(id, NEW, PREPARING)) {
        return false;
      }
      claimed = true;
      return await this.#runPreAnalysis(id);
    } finally {
      this.#preAnalyzing.delete(id); // 먼저 등록 해제 → 그다음 표시 제거(#markPreAnalysisAbort 의 확인 순서와 맞물린다)
      if (claimed) {
        this.#abortRequested.delete(id); // 남은 표시가 같은 id 의 수동 재시작을 막지 않게
      }
    }
  }

  async #runPreAnalysis(id: number): Promise<boolean> {
    const { sessions, events, notifier } = this.#d;
    const s = sessions.find(id);
    if (s === null) {
      return false;
    }
    events.emit(id, STATE, `${NEW} → ${PREPARING}`, PREPARING);
    log.info(`이슈 ${sessionRef(s)} 선분석 시작`);
    try {
      const r = await this.#analyzeCore(s, '선분석');
      s.designText = r.text;
      s.state = READY;
      if (!sessions.updateIf(s, PREPARING)) {
        // 그 사이 중단됐으면(ABORTED) 덮어쓰지 않는다
        log.info(`이슈 ${sessionRef(s)} 선분석 결과 폐기(상태가 PREPARING 이 아님)`);
        await this.#cleanup(s);
        return true;
      }
      events.emit(id, STATE, `${PREPARING} → ${READY}`, READY);
      notifier.sendSelf(`${PFX}다음 이슈 선분석 완료: ${sessionRef(s)} — ${s.issueTitle}\n현재 건이 끝나면 바로 설계안을 보여드립니다.`);
    } catch (e) {
      const now = sessions.find(id);
      if (this.#abortRequested.has(id) || now === null || now.state !== PREPARING) {
        log.info(`이슈 ${sessionRef(s)} 선분석 종료(중단됨): ${messageOf(e)}`);
        if (now !== null && now.state === ABORTED) {
          await this.#cleanup(s); // 즉시 중단이 정리한 뒤에 만들어진 작업트리가 남지 않게
        }
        return true; // 중단 정리는 #abortQueued(또는 #abort)가 맡는다
      }
      if (e instanceof UsageLimitError) {
        notifier.notifyLimit(e);
        if (sessions.claimState(id, PREPARING, NEW)) {
          events.emit(id, STATE, `${PREPARING} → ${NEW} (사용량 한도, 리셋 후 재시도)`, NEW);
        }
        return false;
      }
      s.state = PREPARING; // 실패 기록의 from 상태(위에서 READY 로 바꿔 둔 채 조건부 쓰기 전에 던졌을 수 있다)
      await this.#fail(s, '선분석 단계', e);
      return false;
    }
    this.#startNextIfIdle(); // 자리가 비어 있으면 바로 보여 준다
    return false;
  }

  /** READY 세션을 사용자에게 보여 준다(DESIGN_WAIT). 설계 확인 자동이 맞으면 알리기만 하고 바로 수정한다. */
  async #present(id: number): Promise<void> {
    const { sessions, events } = this.#d;
    const ready = sessions.find(id);
    if (ready !== null && ready.state === READY && this.#autoDesign(ready, ready.designText ?? '')) {
      await this.#presentAuto(id, await this.#designMessage(ready, ready.designText ?? '', true));
      return;
    }
    if (this.#activeCount() >= this.#concurrency || !sessions.claimState(id, READY, DESIGN_WAIT)) {
      return;
    }
    const s = sessions.find(id);
    if (s === null) {
      return;
    }
    s.state = READY; // 전이 기록의 from 상태
    this.#toWait(s, DESIGN_WAIT);
    events.emit(id, INFO, '선분석 결과 제시 — 사용자 확인 대기');
    this.#notifyWait(s, await this.#designMessage(s, s.designText ?? ''));
    this.#prefetchIfPossible();
  }

  /**
   * 선분석 결과를 설계 확인 없이 수정으로 잇는다. 안내문은 먼저 만들어 왔다 — 자리를 잡은(READY → FIXING 조건부 쓰기) 뒤에는
   * 기다리지 않고 바로 수정으로 간다(그 사이 대기열 즉시 중단이 끼어들 틈이 없게).
   */
  async #presentAuto(id: number, text: string): Promise<void> {
    const { sessions, events, notifier } = this.#d;
    if (this.#activeCount() >= this.#concurrency || !sessions.claimState(id, READY, FIXING)) {
      return; // 자리가 없거나 그 사이 중단됐다
    }
    const s = sessions.find(id);
    if (s === null) {
      return;
    }
    s.state = READY; // 전이 기록의 from 상태(#fix 가 READY → FIXING 으로 남긴다)
    events.emit(id, INFO, '선분석 결과 — 확인할 점이 없어 바로 수정합니다');
    notifier.sendSelf(text);
    this.#prefetchIfPossible();
    await this.#proceedDesignAuto(s);
  }

  /** 설계 확인 자동인지: 켜져 있고 hotfix 가 아니며 설계안의 「## 확인 필요」가 비었거나 「없음」. 재설계(#reviseDesign)는 부르지 않는다. */
  #autoDesign(s: IssueSession, design: string): boolean {
    return this.#d.automation.autoDesign() && s.workType !== 'hotfix' && designNeedsNoConfirm(design);
  }

  /** 설계 확인을 자동으로 넘긴다. 그 사이 중단을 눌렀으면 중단하고, 아니면 설계 승인과 같은 첫 수정을 한다. */
  async #proceedDesignAuto(s: IssueSession): Promise<void> {
    if (this.#abortRequested.has(s.id)) {
      await this.#abort(s.id, '사용자 요청');
      return;
    }
    this.#d.events.emit(s.id, REPLY, '자동 진행: 설계 확인 — 확인 필요 없음(설정 → 이슈 자동화)');
    try {
      await this.#fix(s, null, null, true);
    } catch (e) {
      await this.#fail(s, `${s.state} 단계`, e);
    }
  }

  /** 분석 공통: 세션 worktree 준비 → 이슈·코멘트 수집 → 에이전트 분석. */
  async #analyzeCore(s: IssueSession, label: string): Promise<RunResult> {
    const { projects, github, git, refs, events, prompts } = this.#d;
    const id = s.id;
    const p = await projects.project(s.projectPath);
    const is = await github.issue(p.path, s.issueNumber);
    const untrusted = this.#untrustedReason(is);
    if (untrusted !== null) {
      throw new Error(`신뢰할 수 없는 작성자의 이슈라 분석하지 않습니다: ${untrusted}`);
    }
    // 세션 기준 브랜치: 시작할 때 프로젝트의 개발 브랜치(설정, 없으면 기본 브랜치)로 정해 두고 끝까지 쓴다.
    // hotfix 는 유형이 정해진 뒤 수정 전에 배포 브랜치로 다시 받는다(#fix). 한도로 되돌아와 다시 분석할 때는 정한 값을 그대로 쓴다
    const base = s.baseBranch ?? (await projects.devBranch(p.path));
    s.baseBranch = base;
    this.#saveIfStateUnchanged(s);
    events.emit(id, GIT, `소스 준비: fetch → origin/${base} 기준 세션 worktree 생성 (이슈 #${s.issueNumber})`);
    await git.prepare(p.path, p.httpUrl, base, s.issueNumber);
    await refs.ensureReferences(s, is.description);
    const notes = await this.#safeNotes(p.path, s.issueNumber);

    s.claudeSessionId = this.#newId();
    this.#saveIfStateUnchanged(s); // 도는 동안에도 DB 의 세션 id 로 실행 정보·중단이 찾을 수 있게 바로 저장한다
    if (this.#abortRequested.has(id)) {
      throw new Error('중단 요청됨'); // 세션 id 를 저장하기 전에 온 중단 — 프로세스를 띄우지 않는다
    }
    const r = await this.#runAgent(s, label, false, this.#config.analyzeTools, prompts.analyzePrompt(is, notes), false);
    if (r.error) {
      throw new Error(`${label} 실패: ${abbreviate(r.text, 300)}`);
    }
    await this.#applyWorkType(s, r.text, null); // 값만 정한다(저장 없음) — 저장은 아래 조건부 한 번뿐
    this.#saveIfStateUnchanged(s); // 끝난 사이 중단(ABORTED)됐으면 상태를 되살리지 않고 멈춘다
    return r;
  }

  /** 분석 도중 저장: DB 상태가 메모리와 같을 때만 쓴다. 다르면(대기열 즉시 중단 등) 덮어쓰지 않고 예외로 분석을 끝낸다. */
  #saveIfStateUnchanged(s: IssueSession): void {
    if (!this.#d.sessions.updateIf(s, s.state)) {
      throw new Error('세션 상태가 바뀌어 분석을 멈춥니다(중단됨)');
    }
  }

  /**
   * 분석·재설계 결과의 「## 작업 유형」으로 유형을 정한다. 사용자가 피드백으로 지정한 유형(`forcedType`)이 있으면 그것이 먼저다.
   * 세션 객체의 값만 바꾸고 저장하지 않는다 — 저장은 부르는 쪽이 한다(선분석은 조건부 저장, 상태를 되살리지 않게).
   */
  async #applyWorkType(s: IssueSession, design: string, forcedType: string | null): Promise<void> {
    const type = forcedType ?? parseWorkType(design, this.#config.prefixes) ?? s.workType ?? 'fix';
    s.workType = type;
    const base = await this.#baseLabel(s);
    this.#d.events.emit(
      s.id,
      INFO,
      `작업 유형 ${type} → 브랜치 ${this.#d.git.branchName(type, s.issueNumber)} (${base} 기준, PR → 같은 브랜치)`,
    );
  }

  /** 설계안 알림. `auto` 면 확인을 묻지 않고 바로 수정한다는 안내(설계 확인 자동). */
  async #designMessage(s: IssueSession, design: string, auto = false): Promise<string> {
    const head = `${PFX}${auto ? '설계안(자동 진행)' : '설계안'} ${sessionRef(s)} — ${s.issueTitle}\n${s.issueUrl}`;
    const tail = auto
      ? `확인할 점이 없어 바로 수정을 시작합니다(설정 → 이슈 자동화). 멈추려면 ${this.#dashboardUrl(s)} 에서 「중단」.`
      : askDesign();
    return `${head}\n\n${design}\n\n${await this.#branchPlan(s, auto)}\n\n${tail}`;
  }

  /** 승인할 때 확인할 브랜치 계획(컨벤션). hotfix 는 배포 브랜치 기준과, 분석과 기준이 다르면 다시 받는다는 것을 적는다. */
  async #branchPlan(s: IssueSession, auto = false): Promise<string> {
    const branch = this.#d.git.branchName(s.workType ?? 'fix', s.issueNumber);
    const base = await this.#baseLabel(s);
    let out = `## 브랜치 계획\n${branch} ← ${base} 기준, PR → ${base}`;
    if (s.workType === 'hotfix') {
      out += `\nhotfix 는 배포 브랜치(${base}) 기준으로 고칩니다.`;
      if (s.baseBranch !== null && s.baseBranch !== base) {
        out += ` 분석은 ${s.baseBranch} 코드로 했으니 수정 전에 작업트리를 origin/${base} 로 다시 받습니다.`;
      }
    }
    if (!auto) {
      out += "\n유형을 바꾸려면 피드백으로 '작업 유형: refactor' 처럼 알려 주세요.";
    }
    return out;
  }

  /**
   * 이 세션이 갈라질(그리고 PR 을 올릴) 브랜치: hotfix 는 배포 브랜치,
   * 그 밖은 세션을 시작할 때 정한 기준(없으면 지금의 개발 브랜치).
   */
  async #plannedBase(s: IssueSession): Promise<string> {
    if (s.workType === 'hotfix') {
      return this.#d.projects.deployBranch(s.projectPath);
    }
    return s.baseBranch ?? this.#d.projects.devBranch(s.projectPath);
  }

  /** 안내문에 쓸 기준 브랜치 — 저장소 조회가 실패해도 던지지 않는다(안내 때문에 세션이 실패로 닫히지 않게). */
  async #baseLabel(s: IssueSession): Promise<string> {
    try {
      return await this.#plannedBase(s);
    } catch {
      return s.workType === 'hotfix' ? '배포 브랜치(확인 실패)' : (s.baseBranch ?? '개발 브랜치(확인 실패)');
    }
  }

  #dashboardUrl(s: IssueSession): string {
    return `http://localhost:${this.#d.port}/agent#s=${s.id}`;
  }

  /** 세션 작업 디렉터리. worktree 를 쓰기 전에 기준 clone 에서 분석된 옛 세션은 기준 clone 으로 본다. */
  #dirOf(s: IssueSession): string {
    const { git } = this.#d;
    const dir = git.sessionDir(s.projectPath, s.issueNumber);
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const base = git.repoDir(s.projectPath);
    return isDirectory(join(base, '.git')) && s.claudeSessionId !== null ? base : dir;
  }

  /** 특정 세션 중단(화면). 활성·선분석·대기열 어느 상태든 된다. */
  async abortSession(id: number): Promise<string> {
    const s = this.#d.sessions.find(id);
    if (s === null) {
      return '세션을 찾을 수 없습니다.';
    }
    if (!isActive(s)) {
      return `${sessionRef(s)} 는 이미 종료된 세션입니다 (${s.state}).`;
    }
    return this.#requestAbort(id, '사용자 요청(대시보드)');
  }

  /**
   * 중단 요청. 실행 중인 에이전트 프로세스는 바로 끝내고, 상태 전이는 작업 줄에서 한다:
   * 대기 중이면 줄의 `#abort` 가 바로 돌고, 작업 중이면 에이전트의 실패를 `#fail` 이 중단으로 읽는다.
   */
  async #requestAbort(id: number, reason: string): Promise<string> {
    const { sessions, agent, events } = this.#d;
    let s = sessions.find(id);
    if (s === null || !isActive(s)) {
      return '진행 중인 이슈가 아닙니다.';
    }
    if (isPrStage(s)) {
      return this.#requestAbortPr(s, reason);
    }
    for (let attempt = 1; ; attempt++) {
      if (await this.#abortQueued(s, reason)) {
        return `${sessionRef(s)} 중단 요청을 접수했습니다.`; // 대기열은 줄을 기다리지 않고 바로 끝낸다
      }
      s = sessions.find(id); // 그 사이 상태가 바뀌었으면 최신 값으로 다시 본다
      if (s === null || !isActive(s)) {
        return '진행 중인 이슈가 아닙니다.';
      }
      if (!isQueuedState(s.state) || attempt >= ABORT_QUEUED_ATTEMPTS) {
        break; // 대기열이 아니게 됐다(선점되어 작업 중) — 작업 중 경로로
      }
    }
    this.#abortRequested.add(id);
    let killed = s.claudeSessionId !== null && agent.kill(s.claudeSessionId);
    const reviewer = this.#reviewerSessions.get(id);
    if (reviewer !== undefined) {
      killed = agent.kill(reviewer) || killed;
    }
    if (killed) {
      events.emit(id, INFO, '중단 요청 — 실행 중인 Claude 프로세스 종료');
    }
    this.#queue.submitFor(id, () => this.#abort(id, reason));
    return `${sessionRef(s)} 중단 요청을 접수했습니다.${killed ? ' (실행 중이던 작업을 종료합니다)' : ''}`;
  }

  /**
   * 대기열(NEW·PREPARING·READY) 세션을 바로 ABORTED 로 만든다(조건부 상태 바꾸기 — 선분석·제시와 겹쳐도 한쪽만 이긴다).
   * 상태가 그 사이 바뀌었으면 false(부르는 쪽이 작업 중 경로로 넘긴다). PREPARING 이면 선분석 프로세스도 끝낸다.
   */
  async #abortQueued(s: IssueSession, reason: string): Promise<boolean> {
    const { sessions, events, agent, notifier } = this.#d;
    const from = s.state;
    if (!isQueuedState(from)) {
      return false;
    }
    const id = s.id;
    const preparing = from === PREPARING;
    if (preparing) {
      this.#markPreAnalysisAbort(id); // 상태를 바꾸기 전에 표시 — 선분석의 실패·종료 분기가 중단으로 읽는다
    }
    if (!sessions.claimState(id, from, ABORTED)) {
      if (preparing) {
        this.#abortRequested.delete(id); // 중단이 성립하지 않았다 — 표시를 남기지 않는다
      }
      return false;
    }
    events.emit(id, STATE, `${from} → ${ABORTED}`, ABORTED);
    const cur = sessions.find(id);
    if (cur === null) {
      log.warn(`이슈 세션 ${id} 중단 직후 조회 실패 — 정리·알림 생략`);
      return true;
    }
    if (preparing && cur.claudeSessionId !== null && agent.kill(cur.claudeSessionId)) {
      events.emit(id, INFO, '중단 요청 — 실행 중인 선분석 Claude 프로세스 종료');
    }
    cur.lastError = reason;
    if (!sessions.updateIf(cur, ABORTED)) {
      log.warn(`이슈 세션 ${sessionRef(cur)} 중단 사유 저장 실패(상태가 ABORTED 가 아님)`);
      events.emit(id, INFO, '중단 사유 저장 생략 — 상태가 그 사이 바뀜');
    }
    await this.#cleanup(cur);
    events.emit(id, INFO, `중단 (${reason}) — 세션 작업트리 제거`);
    notifier.sendSelf(`${PFX}중단됨 ${sessionRef(cur)} (${reason}). 작업트리를 정리했습니다. 다시 시작: 이슈 ${sessionRef(cur)}`);
    this.#startNextIfIdle();
    return true;
  }

  /**
   * 선분석 중단 표시. 선분석이 실제로 돌고 있을 때만 남긴다(끝나는 쪽이 지운다) — 돌고 있지 않은데 남으면
   * 같은 id 의 수동 재시작을 막는다.
   */
  #markPreAnalysisAbort(id: number): void {
    if (this.#preAnalyzing.has(id)) {
      this.#abortRequested.add(id);
    }
  }

  /** `note`: 「진행」과 함께 온 코멘트(없으면 null) — `injectReply` 참고. */
  async #handleReply(
    id: number,
    reply: string,
    expectedState: string | null,
    expectedGeneration: number,
    note: string | null,
    /** 피드백이라고 밝혀 쓴 글 — 「검증만 다시」로 읽지 않는다. */
    feedback = false,
    /** 병합 확인 버튼·화면 병합 버튼이 실어 온 head(N1). 글로 온 「병합」은 null — 확인 카드부터. */
    mergeSha: string | null = null,
  ): Promise<void> {
    const { sessions, events, notifier, git } = this.#d;
    const s = sessions.find(id);
    if (s === null || !isWaiting(s)) {
      return;
    }
    if (expectedState !== null && expectedState !== s.state) {
      // 같은 대기 단계에 답변이 두 번 들어왔다(두 번 누름, 메신저와 화면에서 함께): 앞 답변으로 단계가 이미 바뀌었으므로 버린다
      events.emit(id, INFO, `답변 무시 — 대상 단계(${expectedState})가 이미 ${s.state} 로 바뀜: ${abbreviate(reply, 80)}`);
      notifier.sendSelf(
        `${PFX}앞선 답변으로 단계가 바뀌어 이 답변은 적용하지 않았습니다: 「${abbreviate(reply, 60)}」\n현재 ${s.state} — 필요하면 다시 답해 주세요.`,
      );
      return;
    }
    if (expectedGeneration !== this.#waitGeneration(id)) {
      // 앞 답변(피드백 등) 처리가 끝나 같은 대기 상태로 돌아왔다: 이 답변은 새 결과를 보기 전에 접수된 것이라 적용하지 않는다
      events.emit(id, INFO, `답변 무시 — 앞 답변 처리 뒤 새 결과가 나옴: ${abbreviate(reply, 80)}`);
      notifier.sendSelf(
        `${PFX}앞 답변을 처리하는 사이 새 결과가 나와 이 답변은 적용하지 않았습니다: 「${abbreviate(reply, 60)}」\n` +
          `${sessionRef(s)} 새 결과를 확인하고 다시 답해 주세요.`,
      );
      return;
    }
    const raw = reply.trim();
    const key = norm(raw);

    // 화면 입력이 「이슈 …」 로 시작하면 명령으로 처리한다(메신저의 이슈 명령은 라우터가 먼저 받아 여기로 오지 않는다)
    if (raw.startsWith('이슈 ') || raw === '이슈') {
      notifier.sendSelf(PFX + (await this.command(raw.slice(2).trim())));
      return;
    }
    if (STATUS.has(key)) {
      notifier.sendSelf(PFX + this.statusText());
      return;
    }
    if (DIFF.has(key)) {
      const d =
        s.state === REVIEW_WAIT
          ? await git.diff(this.#dirOf(s), 6000)
          : s.state === MERGE_WAIT
            ? await this.#mergeWaitDiff(s) // PR 의 범위 diff(정한 것 (aa))
            : '(아직 수정 전입니다)';
      notifier.sendSelf(`${PFX}${sessionRef(s)} diff\n${d.trim() === '' ? '(변경 없음)' : d}`);
      return;
    }
    if (ABORT.has(key)) {
      await this.#abort(s.id, '사용자 요청');
      return;
    }
    if (s.state === MERGE_WAIT) {
      // 병합 대기의 답(병합·피드백) — PR 전 갈래(「진행」 = 푸시, 그 밖 = 추가 수정)로 흘려보내지 않는다
      await this.#mergeWaitReply(s, raw, key, feedback, mergeSha);
      return;
    }
    if (!feedback && MERGE.has(key)) {
      // PR 전 대기로 온 「병합」: 피드백(설계 다시·추가 수정)으로 읽지 않는다
      events.emit(id, INFO, `PR 전 「병합」 답변 무시: ${abbreviate(raw, 80)}`);
      notifier.sendSelf(
        `${PFX}${sessionRef(s)} 는 아직 PR 전(${s.state})이라 병합할 수 없습니다. 병합 대기 중인 이슈라면 「병합 <대상>」(예: 병합 shop#1)으로 보내 주세요.`,
      );
      return;
    }
    if (s.state === REVIEW_WAIT && !feedback && isVerifyOnly(raw)) {
      // 수정 없이 검증만 다시: 플랫폼 검사 + 독립 리뷰어(새 세션). FAIL 이면 평소처럼 자동 재수정으로 이어진다
      events.emit(id, INFO, `검증 재실행 요청(코드 수정 없음): ${abbreviate(raw, 80)}`);
      try {
        await this.#verify(s);
      } catch (e) {
        await this.#fail(s, '검증 단계(재실행)', e);
      }
      return;
    }
    const approve = APPROVE.has(key);
    try {
      if (s.state === DESIGN_WAIT) {
        if (approve) {
          await this.#fix(s, null, note);
        } else {
          await this.#reviseDesign(s, raw);
        }
      } else if (approve && note !== null) {
        // 코멘트가 붙은 진행: 반영되지 않은 요청을 둔 채 푸시하지 않는다 → 추가 수정·검증 뒤 다시 리뷰 확인
        // (리뷰 확인 자동이 켜져 있으면 그 검증이 통과·PASS 일 때 묻지 않고 올린다 — 모든 검증 회차에 같다)
        const then = this.#d.automation.autoReview()
          ? '수정·검증 뒤 통과·리뷰어 PASS 면 리뷰 확인 자동으로 바로 올림'
          : '수정·검증 뒤 다시 리뷰 확인';
        events.emit(id, INFO, `진행과 함께 온 코멘트 — 푸시 전에 반영합니다(${then})`);
        await this.#fix(s, note, null);
      } else if (approve) {
        await this.#push(s);
      } else {
        await this.#fix(s, raw, null);
      }
    } catch (e) {
      await this.#fail(s, `${s.state} 단계`, e);
    }
  }

  async #reviseDesign(s: IssueSession, feedback: string): Promise<void> {
    const { notifier, sessions } = this.#d;
    s.feedbackRounds += 1;
    this.#transition(s, ANALYZING);
    notifier.sendSelf(`${PFX}피드백 반영해 설계를 다시 정리합니다…`);
    const r = await this.#runAgent(
      s,
      `설계 수정 ${s.feedbackRounds}`,
      true,
      this.#config.analyzeTools,
      `사용자 피드백:\n${feedback}\n\n피드백을 반영해 설계안을 수정하고, 같은 출력 형식(## 작업 유형 / ## 원인 / ## 수정 설계 / ## 영향/위험 / ## 검증 방법 / ## 확인 필요)으로 전체를 다시 작성하세요. ` +
        "피드백이 질문이면 먼저 '## 답변' 절에 답한 뒤 설계안을 이어서 쓰세요. 코드는 아직 수정하지 마세요.",
      false,
    );
    if (r.error) {
      throw new Error(`설계 수정 실패: ${abbreviate(r.text, 300)}`);
    }
    s.designText = r.text;
    // 사용자가 피드백에서 "작업 유형: refactor" 처럼 직접 지정하면 그것이 먼저, 아니면 설계안
    const forced = parseWorkType(`## 작업 유형\n${feedbackTypeLine(feedback)}`, this.#config.prefixes);
    await this.#applyWorkType(s, r.text, forced);
    sessions.update(s);
    this.#toWait(s, DESIGN_WAIT);
    this.#notifyWait(
      s,
      `${PFX}설계안(수정 ${s.feedbackRounds}) ${sessionRef(s)}\n\n${r.text}\n\n${await this.#branchPlan(s)}\n\n${askDesign()}`,
    );
  }

  /**
   * 코드 수정. `feedback` 이 null 이면 설계 승인 뒤의 첫 수정이다.
   * `approveNote`: 설계 승인과 함께 온 코멘트 — 설계안에 더해 따를 추가 지시로 프롬프트에 붙인다.
   * `auto`: 설계 확인 자동으로 시작했다(알림 문구만 다르다).
   */
  async #fix(s: IssueSession, feedback: string | null, approveNote: string | null, auto = false): Promise<void> {
    const { notifier, refs, projects, events, git, sessions, prompts, usage } = this.#d;
    const first = feedback === null;
    if (!first) {
      s.feedbackRounds += 1;
    }
    this.#transition(s, FIXING);
    const start = first
      ? `${auto ? '설계 확인 자동' : '설계 승인'} — 코드 수정을 시작합니다. (수 분 소요)`
      : '피드백 반영해 코드를 추가 수정합니다…';
    notifier.sendSelf(PFX + start);
    await refs.ensureReferences(s, null); // 다시 띄운 뒤의 피드백 회차여도 참고 저장소 worktree·안내를 되살린다

    let rebased: string | null = null;
    if (first) {
      // 기준 브랜치: 보통 작업은 세션을 시작할 때 정한 것 그대로, hotfix 는 배포 브랜치 — 다르면 작업트리를 그 기준으로 다시 받는다
      const p = await projects.project(s.projectPath);
      const want = await this.#plannedBase(s);
      if (s.baseBranch === null || want !== s.baseBranch) {
        events.emit(s.id, GIT, `기준 브랜치 변경 ${s.baseBranch} → ${want} (작업 유형 ${s.workType}): 작업트리 재생성`);
        await git.prepare(p.path, p.httpUrl, want, s.issueNumber);
        s.baseBranch = want;
        sessions.update(s);
        rebased = want;
      }
    }
    const prompt = first
      ? prompts.fixPrompt(s) +
        (rebased === null
          ? ''
          : `\n\n참고: 작업트리를 origin/${rebased} 기준으로 새로 받았습니다(분석 때와 기준 브랜치가 다름). 파일 내용이 분석 때와 다를 수 있으니 수정 전 다시 읽으세요.`) +
        (approveNote === null ? '' : `\n\n사용자가 설계를 승인하면서 남긴 추가 지시(설계안과 어긋나면 이 지시가 우선):\n${approveNote}`)
      : `사용자 피드백:\n${feedback}\n\n피드백을 반영해 코드를 추가 수정하고, 같은 출력 형식(## 변경 요약 / ## 검증 결과 / ## 커밋 메시지)으로 전체 변경 기준으로 다시 출력하세요. ` +
        "피드백이 질문이면 먼저 '## 답변' 절에 답하세요. git 명령으로 커밋/브랜치를 만들지 마세요.";
    let r: RunResult;
    try {
      r = await this.#runAgent(s, first ? '코드 수정' : `추가 수정 ${s.feedbackRounds}`, true, this.#config.fixTools, prompt, true);
    } catch (e) {
      if (e instanceof AgentTimeoutError) {
        if (await this.#interruptedToReview(s, e.message)) {
          return;
        }
        throw e;
      }
      if (e instanceof UsageLimitError) {
        notifier.notifyLimit(e);
        if (await this.#interruptedToReview(s, e.message)) {
          this.#limitPaused.set(s.id, 'FIX'); // 리셋 뒤 자동으로 「이어서 진행」
          return;
        }
        // 아직 아무것도 못 고쳤으면 설계 확인 대기로 되돌려 리셋 뒤 「진행」으로 다시 시작할 수 있게
        events.emit(s.id, ERROR, `${e.message} — 변경 없음, 설계 확인 대기로 되돌립니다`, errorText(e));
        if (rebased !== null) {
          // 이번에 다시 받은 기준(hotfix 의 배포 브랜치)을 비운다 — 유형을 바꿔 다시 진행하면 그 유형의 기준에서 다시 받게
          s.baseBranch = null;
        }
        this.#toWait(s, DESIGN_WAIT);
        this.#notifyWait(
          s,
          `${PFX}사용량 한도로 수정을 시작하지 못했습니다 ${sessionRef(s)}. 리셋(${usage.limitUntilText()}) 후 「진행」으로 다시 시작하세요.`,
        );
        return;
      }
      throw e;
    }
    await this.#afterFix(s, r);
  }

  /** 검증 실패 → 자동 재수정(사용자 피드백 회차로 세지 않는다). 같은 에이전트 세션을 이어 가므로 맥락이 유지된다. */
  async #fixAuto(s: IssueSession, failureReport: string): Promise<void> {
    const { notifier } = this.#d;
    this.#transition(s, FIXING);
    notifier.sendSelf(`${PFX}검증 실패 → 자동 재수정 ${s.verifyRounds}/${this.#config.verify.maxRetries} (${sessionRef(s)})`);
    const prompt =
      `자동 검증에서 실패했습니다. 아래 검사 결과와 리뷰어의 수정 요청을 반영해 코드를 고치세요.\n\n${failureReport}` +
      '\n\n같은 출력 형식(## 변경 요약 / ## 검증 결과 / ## 커밋 메시지)으로 전체 변경 기준으로 다시 출력하세요. ' +
      'git 명령으로 커밋/브랜치를 만들지 마세요.';
    let r: RunResult;
    try {
      r = await this.#runAgent(s, `검증 반영 수정 ${s.verifyRounds}`, true, this.#config.fixTools, prompt, true);
    } catch (e) {
      if (e instanceof AgentTimeoutError) {
        if (await this.#interruptedToReview(s, e.message)) {
          return;
        }
        throw e;
      }
      if (e instanceof UsageLimitError) {
        notifier.notifyLimit(e);
        if (await this.#interruptedToReview(s, e.message)) {
          this.#limitPaused.set(s.id, 'FIX');
          return;
        }
      }
      throw e;
    }
    await this.#afterFix(s, r);
  }

  /**
   * 사용량 한도가 풀리면 한도 때문에 리뷰 대기에 멈춰 둔 세션을 자동으로 잇는다 — `FIX` 는 같은 수정 세션을
   * 「이어서 진행」으로, `VERIFY` 는 검증을 다시. 사용자가 그 사이 직접 답했거나(상태가 바뀜) 작업 중이면 건너뛴다.
   */
  #resumeAfterLimit(): void {
    const { usage, sessions, events, notifier } = this.#d;
    if (this.#limitPaused.size === 0 || usage.isLimited()) {
      return;
    }
    for (const [id, kind] of [...this.#limitPaused]) {
      const s = sessions.find(id);
      if (s === null || s.state !== REVIEW_WAIT) {
        this.#limitPaused.delete(id); // 이미 사람이 진행·중단했거나 끝났다
        continue;
      }
      if (this.#queue.isBusy(id)) {
        continue;
      }
      this.#limitPaused.delete(id);
      const verify = kind === 'VERIFY';
      events.emit(id, REPLY, `자동 재개: 사용량 한도 리셋 → ${verify ? '검증 다시 실행' : '수정 이어서 진행'}`);
      notifier.sendSelf(`${PFX}사용량 한도가 풀려 ${sessionRef(s)} 을(를) 자동으로 이어갑니다 (${verify ? '검증 재실행' : '수정 계속'}).`);
      this.#queue.submitFor(id, async () => {
        const cur = sessions.find(id);
        if (cur === null || cur.state !== REVIEW_WAIT) {
          return;
        }
        try {
          if (verify) {
            await this.#verify(cur);
          } else {
            await this.#fix(
              cur,
              '이어서 진행 — 사용량 한도로 중단됐던 작업을 중단 지점부터 계속하세요. 이미 반영된 변경은 다시 하지 말고, 남은 항목을 마저 처리한 뒤 전체 기준으로 보고하세요.',
              null,
            );
          }
        } catch (e) {
          await this.#fail(cur, `${cur.state} 단계(자동 재개)`, e);
        }
      });
    }
  }

  /** 수정 세션 결과 처리: diff 기록 → (검증 단계) → 리뷰 대기. */
  async #afterFix(s: IssueSession, r: RunResult): Promise<void> {
    const { git, events, sessions, verifier } = this.#d;
    if (r.error) {
      // 사용량 한도·API 오류 등으로 세션이 끊겨도 작업트리에 변경이 있으면 버리지 않고 리뷰 대기로(「피드백: 이어서 진행」으로 다시 잇는다)
      if (await this.#interruptedToReview(s, `수정 세션 오류: ${abbreviate(r.text, 200)}`)) {
        return;
      }
      throw new Error(`수정 실패: ${abbreviate(r.text, 300)}`);
    }
    const stat = await git.diffStat(this.#dirOf(s));
    events.emit(s.id, GIT, `git diff --stat: ${abbreviate(lastLine(stat), 120)}`, stat);
    s.changeSummary = r.text;
    sessions.update(s);
    if (verifier.enabled() && stat.trim() !== '') {
      await this.#verify(s);
      return;
    }
    await this.#toReviewWait(s, null);
  }

  /**
   * 검증 단계: 플랫폼이 직접 돌리는 검사(문법·빌드) + 독립 리뷰어 세션(새 에이전트 세션, 읽기 전용).
   * 실패하면 실패 보고를 넣어 자동 재수정(상한 `ISSUE_VERIFY_MAX_RETRIES`), 그래도 실패하면 보고와 함께 리뷰 대기로 올린다.
   */
  async #verify(s: IssueSession): Promise<void> {
    const { sessions, notifier, git, events, verifier, github, agent, prompts, usage } = this.#d;
    const cfg = this.#config.verify;
    const id = s.id;
    this.#transition(s, VERIFYING);
    s.verifyRounds += 1;
    sessions.update(s);
    const round = s.verifyRounds;
    const dir = this.#dirOf(s);
    notifier.sendSelf(`${PFX}수정 완료 — 검증 ${round}회차 (${sessionRef(s)}): 빌드·정적검사 후 독립 리뷰어가 확인합니다. (수 분)`);

    // 1) 플랫폼 검사
    const changed = await git.changedFiles(dir);
    events.emit(id, INFO, `검증 ${round}회차 시작 — 변경 파일 ${changed.length}개`, changed.join('\n'));
    const checks = await verifier.runChecks(dir, s.projectPath, changed, () => this.#abortRequested.has(id));
    for (const c of checks) {
      events.emit(
        id,
        c.ok || c.skipped ? INFO : ERROR,
        `[${checkStatus(c)}] ${c.name}${c.skipped ? '' : ` (${Math.floor(c.elapsedMs / 1000)}s)`}`,
        c.output,
      );
    }
    if (this.#abortRequested.has(id)) {
      throw new Error('검증 중 중단 요청');
    }
    const checksOk = allOk(checks);

    // 2) 독립 리뷰어
    let verdict: Verdict = 'UNKNOWN';
    let reviewText = '';
    if (cfg.reviewer) {
      let desc = '';
      try {
        desc = (await github.issue(s.projectPath, s.issueNumber)).description;
      } catch {
        // 이슈 본문을 다시 읽지 못해도 리뷰는 한다
      }
      const prompt = verifier.reviewerPrompt(s, desc, await git.diff(dir, 20_000), checks, round);
      const reviewerSession = this.#newId();
      this.#reviewerSessions.set(id, reviewerSession);
      const models = this.#d.models();
      events.emit(id, CLAUDE, `▶ 독립 리뷰 시작 (${models.verifyModel}/${models.verifyEffort}, 새 세션)`, prompt);
      let r: RunResult | null = null;
      try {
        r = await agent.run({
          cwd: dir,
          sessionId: reviewerSession,
          resume: false,
          allowedTools: cfg.tools,
          readDirs: this.#d.refs.referenceDirs(s.id),
          systemAppend: prompts.systemPrompt(s),
          prompt,
          listener: (kind, message, detail) => {
            events.emit(id, kind, message, detail);
          },
          stage: 'VERIFY',
        });
      } catch (e) {
        if (e instanceof UsageLimitError) {
          notifier.notifyLimit(e); // 리뷰어는 생략하고(판정 없음) 플랫폼 검사 결과만으로 리뷰 대기로 올린다
          events.emit(id, ERROR, `독립 리뷰 생략: ${e.message} — 리셋 뒤 검증을 자동으로 다시 돌립니다`, errorText(e));
          this.#limitPaused.set(id, 'VERIFY');
          reviewText = `(리뷰어 실행 불가 — 사용량 한도 도달, 판정 없음. 리셋 ${usage.limitUntilText()})`;
        } else if (this.#abortRequested.has(id)) {
          throw e; // 사용자가 중단해 리뷰어가 끝난 것 → 부르는 쪽이 중단으로 처리한다
        } else {
          // 리뷰어가 상한을 넘기거나 엔진 오류로 끝난 것: 끝난 수정을 버리지 않는다(여기서 던지면 세션이 실패로 닫히며
          // 작업트리째 지워진다). 판정 없이 플랫폼 검사 결과만으로 리뷰 대기로 올린다.
          events.emit(id, ERROR, `독립 리뷰 실패(판정 없이 진행): ${abbreviate(messageOf(e), 200)}`, errorText(e));
          reviewText = `(리뷰어 실행 실패 — 판정 없음) ${abbreviate(messageOf(e), 300)}`;
        }
      } finally {
        this.#reviewerSessions.delete(id);
      }
      if (r !== null) {
        events.emit(id, CLAUDE, doneLine('독립 리뷰', r, true), r.text);
        if (r.error) {
          if (this.#abortRequested.has(id)) {
            throw new Error('검증 중 중단 요청');
          }
          reviewText = `(리뷰어 실행 오류 — 판정 없음) ${abbreviate(r.text, 300)}`;
        } else {
          reviewText = r.text;
          verdict = parseVerdict(r.text);
        }
      }
    }

    // 3) 종합
    const pass = checksOk && verdict !== 'FAIL';
    const report =
      `## 봇 검사\n${checks.length === 0 ? '(없음)' : checkReport(checks)}` +
      (cfg.reviewer ? `\n\n## 독립 리뷰${verdict === 'UNKNOWN' ? ' (판정 불명)' : ''}\n${reviewText}` : '');
    const head = `${pass ? '✅ 검증 통과' : '❌ 검증 실패'} (${round}회차)`;
    s.verifyResult = `${head}\n\n${report}`;
    sessions.update(s);
    events.emit(id, pass ? INFO : ERROR, head + (checksOk ? '' : ' — 봇 검사 실패') + (verdict === 'FAIL' ? ' — 리뷰어 FAIL' : ''), report);

    if (pass) {
      if (checksOk && verdict === 'PASS' && this.#d.automation.autoReview()) {
        // 리뷰 확인 자동: 봇 검사 OK + 리뷰어 PASS 일 때만(판정 불명·리뷰어 꺼짐·검증 꺼짐은 사람이 본다)
        if (!anyCheckPassed(checks)) {
          // 봇 검사가 모두 건너뜀(빌드 명령 없음·실행 불가)이면 리뷰어 판정 하나로 올리지 않는다
          events.emit(id, INFO, '리뷰 확인 자동 건너뜀 — 봇 검사가 돌지 않음');
          await this.#toReviewWait(s, `${head} — 봇 검사가 돌지 않아 자동으로 올리지 않았습니다`);
          return;
        }
        await this.#autoPush(s, head);
        return;
      }
      await this.#toReviewWait(s, head + (verdict === 'UNKNOWN' && cfg.reviewer ? ' — 리뷰어 판정을 읽지 못해 봇 검사 결과만 반영' : ''));
      return;
    }
    if (round <= cfg.maxRetries) {
      await this.#fixAuto(s, report);
      return;
    }
    await this.#toReviewWait(s, `${head} — 자동 재수정 상한(${cfg.maxRetries}회) 도달. 실패 내역을 보고 피드백을 주거나 중단해 주세요.`);
  }

  /**
   * 리뷰 확인을 자동으로 넘긴다: 리뷰 확인 알림 대신 요약(변경 요약·검증·diff stat)을 보내고 바로 푸시·Draft PR.
   * 대기 상태를 거치지 않으므로 답변을 받지 않고 대기 세대도 오르지 않는다. 그 사이 온 중단은 여기와 `#push` 가 본다.
   */
  async #autoPush(s: IssueSession, verifyLine: string): Promise<void> {
    const { git, events, notifier } = this.#d;
    const dir = this.#dirOf(s);
    const changed = await git.hasChanges(dir);
    const stat = changed ? (await git.diffStat(dir)).trim() : '';
    if (this.#abortRequested.has(s.id)) {
      throw new Error('검증 뒤 중단 요청'); // 부르는 쪽의 #fail 이 중단으로 처리한다
    }
    if (!changed) {
      // 올릴 변경이 없다(「검증」으로 다시 돌렸는데 작업트리가 비었다 등): 「바로 커밋·푸시」를 알리지 않고 사람이 본다
      events.emit(s.id, INFO, '리뷰 확인 자동 건너뜀 — 올릴 변경이 없음');
      await this.#toReviewWait(s, `${verifyLine} — 올릴 변경이 없어 자동으로 올리지 않았습니다`);
      return;
    }
    events.emit(s.id, REPLY, '자동 진행: 리뷰 확인 — 봇 검사 통과 · 리뷰어 PASS(설정 → 이슈 자동화)');
    notifier.sendSelf(
      `${PFX}수정 완료(자동 진행) ${sessionRef(s)}\n\n${s.changeSummary ?? ''}\n\n## 검증\n${verifyLine}` +
        `\n\n## git diff --stat\n${stat === '' ? '(변경 없음)' : stat}\n\n리뷰 확인 자동 — 바로 커밋·푸시하고 Draft PR 을 올립니다.`,
    );
    await this.#push(s);
  }

  /** 리뷰 대기로 전이 + 보고(변경 요약 · 검증 결과 · diff stat). */
  async #toReviewWait(s: IssueSession, verifyLine: string | null): Promise<void> {
    const stat = await this.#d.git.diffStat(this.#dirOf(s));
    this.#toWait(s, REVIEW_WAIT);
    let verifyBlock = '';
    if (verifyLine !== null) {
      // 리뷰어의 「## 근거」 절. 검증 결과에서 바로 찾는다: 리뷰어 글이 `## 판정` 으로 시작하므로 「## 독립 리뷰」 절의 본문은
      // 늘 비어 있다(Java 는 그 빈 본문에서 근거를 찾아 이 줄이 한 번도 나오지 않았다).
      const result = s.verifyResult ?? '';
      const reason = section(result, '근거');
      verifyBlock =
        `\n\n## 검증\n${verifyLine}` +
        (reason.trim() === '' || reason === result.trim() ? '' : `\n리뷰어 근거: ${abbreviate(reason.trim(), 600)}`) +
        `\n자세한 검사 결과: ${this.#dashboardUrl(s)} (검증 탭)`;
    }
    this.#notifyWait(
      s,
      `${PFX}수정 완료 ${sessionRef(s)}\n\n${s.changeSummary}${verifyBlock}` +
        `\n\n## git diff --stat\n${stat.trim() === '' ? '(변경 없음)' : stat.trim()}\n\n${askReview()}`,
    );
  }

  async #push(s: IssueSession): Promise<void> {
    const { git, projects, events, sessions, github, notifier } = this.#d;
    const dir = this.#dirOf(s);
    if (!(await git.hasChanges(dir))) {
      this.#toWait(s, REVIEW_WAIT);
      this.#notifyWait(s, `${PFX}작업트리에 변경이 없어 푸시할 내용이 없습니다. 피드백을 주시거나 '중단'해 주세요.`);
      return;
    }
    // PR 뒤 자동화: PUSHING 에 들어가는 순간의 설정을 세션에 떠 둔다 — 진행 중 세션은 이 값을 따른다(§1-2)
    s.prAutomation = this.prAutomationOn();
    this.#transition(s, PUSHING);
    const p = await projects.project(s.projectPath);
    let branch = git.branchName(s.workType ?? 'fix', s.issueNumber); // 컨벤션: {유형}/{이슈 번호}
    // PR 대상 = 세션 기준 브랜치(작업트리를 받은 곳)
    const prBase = s.baseBranch ?? (await this.#plannedBase(s));
    if (s.baseBranch === null) {
      s.baseBranch = prBase;
    }
    await this.#ensureChangeSummary(s); // 중단·한도로 보고가 없으면 diff 로 요약·커밋 메시지를 새로 만든다
    const commitMsg = this.#commitMessage(s);
    let sha: string;
    try {
      // 사람이 같은 이슈 브랜치를 이미 쓰고 있거나 다시 실행한 경우: 덮지 않고 -ai(-r시각) 로 구분한다
      branch = await uniqueBranch(branch, (b) => git.remoteBranchExists(dir, b), new Date(this.#now()));
      // 그 사이(요약 생성·원격 조회)에 들어온 중단은 여기서 멈춘다. 푸시한 뒤에는 끝까지 마친다 —
      // 브랜치만 올라가고 PR·코멘트가 없는 반쯤 된 상태를 남기지 않으려는 것이다.
      if (this.#abortRequested.has(s.id)) {
        throw new Error('푸시 전 중단 요청');
      }
      events.emit(s.id, GIT, `브랜치 ${branch} 생성 · 커밋 · 푸시`, commitMsg);
      sha = await git.commitAndPush(dir, branch, commitMsg);
    } catch (e) {
      if (this.#abortRequested.has(s.id)) {
        throw e; // 부르는 쪽(`#fail`)이 중단으로 처리한다
      }
      // 푸시 실패(네트워크·권한)는 세션을 죽이지 않는다 — 변경은 작업트리에 그대로 있으니 리뷰 대기로 돌아가 다시 시도할 수 있게
      events.emit(s.id, ERROR, `푸시 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      s.prAutomation = false; // PR 이 없는 리뷰 확인 대기다 — 켜 둔 채 남기면 화면이 PR 단계 세션으로 읽는다. 다시 올릴 때 그때의 설정을 뜬다
      this.#toWait(s, REVIEW_WAIT);
      this.#notifyWait(
        s,
        `${PFX}⚠️ 푸시 실패 ${sessionRef(s)}\n${abbreviate(messageOf(e), 500)}\n변경은 보존되어 있습니다. 「진행」으로 다시 시도하거나 「중단」해 주세요.`,
      );
      return;
    }
    s.branchName = branch;
    s.commitSha = sha;
    sessions.update(s);
    events.emit(s.id, GIT, `푸시 완료 ${shortSha(sha)} → origin/${branch}`);

    const branchUrl = `${p.webUrl}/tree/${branch}`;
    const changeSummary = s.changeSummary ?? '';
    const summary = section(changeSummary, '변경 요약');
    let prUrl: string | null = null;
    let extra = '';
    const auto = s.prAutomation;
    // 자동 병합 모드(3.7.0)는 PR 본문·알림의 안내 글에만 쓴다 — 실제 병합 여부는 리뷰 뒤 관문이 그때의 모드로 정한다
    const autoMergeOn = auto && this.#d.automation.autoMerge() === 'on';
    if (this.#config.createPr) {
      try {
        const title = auto ? firstLine(commitMsg) : `Draft: ${firstLine(commitMsg)}`;
        const verify = section(changeSummary, '검증 결과');
        // PR 본문에는 이슈를 닫는 참조를 쓰지 않는다(이슈 번호 언급만). 닫기는 커밋 메시지의 Resolves 가 기본 브랜치 병합 때 한다.
        const desc =
          `이슈: #${s.issueNumber}\n브랜치 \`${branch}\` (${s.baseBranch} 기준) → \`${prBase}\`` +
          `\n\n## 변경 요약\n${summary}` +
          (verify.trim() === '' || verify === changeSummary.trim() ? '' : `\n\n## 검증 결과\n${verify}`) +
          `\n\n---\n_${this.#agentName()} 이슈 에이전트가 생성한 PR입니다. ` +
          (autoMergeOn
            ? 'CI 와 리뷰를 확인하고 조건을 모두 지나면 봇이 병합합니다(아니면 병합 대기로 알립니다)._'
            : auto
              ? 'CI 를 확인한 뒤 병합 대기로 알립니다(병합은 사람이 합니다)._'
              : '리뷰 후 Draft 를 해제하세요._');
        const pr = await github.openPullRequest(p.path, branch, prBase, title, desc, !auto);
        prUrl = pr.url;
        s.prUrl = pr.url;
        s.prNumber = pr.number > 0 ? pr.number : null; // 번호를 못 읽었으면 지켜볼 수 없다(아래에서 자동화를 끈다)
        if (auto && s.prNumber !== null) {
          // PR 을 올린 시각(자동 병합 관문의 정책 시각과 견준다 — 이보다 뒤에 관문을 약하게 바꿨으면 이 PR 은 사람에게)
          s.prOpenedAt = new Date(this.#now());
        }
        sessions.update(s);
        events.emit(s.id, REMOTE, `${auto ? 'PR' : 'Draft PR'} 생성: ${pr.url}`);
      } catch (e) {
        events.emit(s.id, ERROR, `PR 생성 실패: ${abbreviate(messageOf(e), 200)}`);
        log.warn(`PR 생성 실패 ${sessionRef(s)}: ${errorText(e)}`);
        extra += `\n⚠️ PR 생성 실패: ${messageOf(e)}`;
      }
    }
    if (s.prAutomation && s.prNumber === null) {
      s.prAutomation = false; // PR 이 없으면(만들지 않음·실패) 지켜볼 것이 없다 — 지금처럼 끝낸다
      sessions.update(s);
    }
    const hasPr = prUrl !== null && prUrl.trim() !== '';
    if (this.#config.commentOnIssue) {
      try {
        const body =
          `:robot: 수정 브랜치를 푸시했습니다: \`${branch}\` (${shortSha(sha)})\n\n## 변경 요약\n${summary}` +
          (hasPr ? `\n\nPR: ${prUrl}` : `\n\n브랜치: ${branchUrl}`) +
          `\n\n_${this.#agentName()} 이슈 에이전트_`;
        await github.comment(p.path, s.issueNumber, body);
        events.emit(s.id, REMOTE, `이슈 #${s.issueNumber} 에 코멘트 남김`);
      } catch (e) {
        events.emit(s.id, ERROR, `이슈 코멘트 실패: ${abbreviate(messageOf(e), 200)}`);
        log.warn(`이슈 코멘트 실패 ${sessionRef(s)}: ${errorText(e)}`);
        extra += `\n⚠️ 이슈 코멘트 실패: ${messageOf(e)}`;
      }
    }
    if (s.prAutomation) {
      // 작업트리를 남기고 CI 를 지켜본다. 칸을 비우므로 다음 건을 시작한다(§1-2)
      this.#toCiWait(s, sha);
      if (this.#abortRequested.delete(s.id)) {
        // 푸시한 뒤(PR·코멘트를 만드는 사이)에 온 중단(N5): 줄 선 `#abort` 가 자리를 기다리는 동안 CI 확인이 끼어들지 않게 여기서 닫는다
        events.emit(s.id, INFO, '푸시 뒤에 온 중단 요청 — PR 을 남기고 닫습니다');
        await this.#abortPr(s, '사용자 요청');
        return;
      }
      notifier.sendSelf(
        `${PFX}PR 올림 ${sessionRef(s)} — ${s.issueTitle}\nPR: ${prUrl} (head ${shortSha(sha)} → ${prBase})` +
          (autoMergeOn
            ? '\nCI·리뷰를 지켜보다가 자동 병합 조건을 모두 지나면 봇이 병합합니다(아니면 병합 대기로 알립니다).'
            : '\nCI 를 지켜보다가 통과하면 병합 대기로 알립니다.') +
          extra,
      );
      this.#startNextIfIdle();
      return;
    }
    this.#transition(s, DONE);
    await this.#cleanup(s);
    notifier.sendSelf(
      `${PFX}완료 ${sessionRef(s)} — ${s.issueTitle}\n브랜치: ${branch} (${shortSha(sha)})\n${branchUrl}${hasPr ? `\nPR: ${prUrl}` : ''}${extra}`,
    );
    this.#startNextIfIdle();
  }

  async #abort(id: number, reason: string): Promise<void> {
    const { sessions, events, notifier } = this.#d;
    this.#abortRequested.delete(id);
    const s = sessions.find(id);
    if (s === null || !isActive(s)) {
      return;
    }
    if (isPrStage(s)) {
      await this.#abortPr(s, reason); // 답 「중단」·PR 수정 중의 중단 요청이 여기로 온다
      return;
    }
    await this.#cleanup(s);
    s.lastError = reason;
    events.emit(s.id, INFO, `중단 (${reason}) — 세션 작업트리 제거`);
    this.#transition(s, ABORTED);
    notifier.sendSelf(`${PFX}중단됨 ${sessionRef(s)} (${reason}). 작업트리를 정리했습니다. 다시 시작: 이슈 ${sessionRef(s)}`);
    this.#startNextIfIdle();
  }

  async #fail(s: IssueSession, stage: string, e: unknown): Promise<void> {
    const { events, notifier, alerts } = this.#d;
    if (this.#abortRequested.has(s.id)) {
      // 사용자가 중단을 눌러 에이전트가 죽은 것 → 실패가 아니라 중단
      log.info(`이슈 세션 ${sessionRef(s)} ${stage} 중 사용자 중단`);
      await this.#abort(s.id, '사용자 요청');
      return;
    }
    log.error(`이슈 세션 ${sessionRef(s)} ${stage} 실패: ${errorText(e)}`);
    s.lastError = `${stage}: ${abbreviate(messageOf(e), 500)}`;
    events.emit(s.id, ERROR, `${stage} 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
    this.#transition(s, FAILED);
    await this.#cleanup(s);
    notifier.sendSelf(`${PFX}실패 ${sessionRef(s)} (${stage})\n${abbreviate(messageOf(e), 600)}\n다시 시작: 이슈 ${sessionRef(s)}`);
    alerts.alert(`이슈 에이전트 ${sessionRef(s)} ${stage}`, e);
    this.#startNextIfIdle();
  }

  /** 세션 작업트리를 치운다. 실패해도 상태 전이를 막지 않는다. */
  async #cleanup(s: Pick<IssueSession, 'projectPath' | 'issueNumber'>): Promise<void> {
    try {
      await this.#d.git.cleanup(s.projectPath, s.issueNumber);
    } catch (e) {
      log.warn(`작업트리 정리 실패 ${sessionRef(s)}: ${errorText(e)}`);
    }
  }

  /** 대기 상태로 바꾼다. 답변은 도착하는 순간 `deliverReply`·`injectReply` 가 전달한다. */
  #toWait(s: IssueSession, state: string): void {
    this.#transition(s, state);
    this.#prefetchIfPossible(); // 사용자 확인을 기다리는 동안 다음 이슈를 미리 분석한다
  }

  /** 상태 전이 + DB 저장 + STATE 이벤트(화면의 단계 표시·타임라인의 원천). */
  #transition(s: IssueSession, state: string): void {
    const from = s.state;
    if (WAITING.includes(state)) {
      // 상태를 저장하기 전에 올린다 — 새 대기 상태를 본 답변은 새 세대를 본다(병합 대기도 — §1-4)
      this.#waitGenerations.set(s.id, this.#waitGeneration(s.id) + 1);
    }
    s.state = state;
    this.#d.sessions.update(s);
    this.#d.events.emit(s.id, STATE, `${from} → ${state}`, state);
  }

  /** 에이전트 실행을 감싸 시작·종료·도구 활동을 이벤트로 남긴다. */
  async #runAgent(
    s: IssueSession,
    label: string,
    resume: boolean,
    tools: readonly string[],
    prompt: string,
    fixStage: boolean,
  ): Promise<RunResult> {
    const { events, agent, prompts, refs } = this.#d;
    const id = s.id;
    const sessionId = s.claudeSessionId;
    if (sessionId === null) {
      throw new Error('에이전트 세션이 없습니다(분석부터 다시 시작해야 합니다)');
    }
    const models = this.#d.models();
    const modelLabel = fixStage ? `${models.devModel}/${models.devEffort}` : `${models.designModel}/${models.designEffort}`;
    events.emit(id, CLAUDE, `▶ ${label} 시작 (${modelLabel}${resume ? ', 세션 이어서' : ', 새 세션'})`, prompt);
    let r: RunResult;
    try {
      r = await agent.run({
        cwd: this.#dirOf(s),
        sessionId,
        resume,
        allowedTools: tools,
        // 작업 디렉터리 밖에서 읽을 수 있는 곳은 참고 저장소뿐이다(3.8.2)
        readDirs: refs.referenceDirs(id),
        systemAppend: prompts.systemPrompt(s),
        prompt,
        listener: (kind, message, detail) => {
          events.emit(id, kind, message, detail);
          this.#killIfAbortRequested(id, sessionId);
        },
        stage: fixStage ? 'FIX' : 'ANALYZE',
      });
    } finally {
      await refs.guardReferences(id); // 상한·실패로 끝나도 참고 저장소는 되돌린다
    }
    events.emit(id, CLAUDE, doneLine(label, r, true), r.text);
    return r;
  }

  /**
   * 중단 요청이 프로세스가 뜨기 전(끝낼 프로세스가 아직 없을 때)에 왔다면, 프로세스가 뜬 뒤 첫 활동에서 바로 끝낸다.
   */
  #killIfAbortRequested(id: number, agentSessionId: string): void {
    if (this.#abortRequested.has(id) && this.#d.agent.kill(agentSessionId)) {
      this.#d.events.emit(id, INFO, '중단 요청 — 뒤늦게 뜬 Claude 프로세스 종료');
    }
  }

  // ---------------------------------------------------------------- 화면 조회

  isBusy(): boolean {
    return this.#queue.anyBusy();
  }

  /** 지금 에이전트가 돌고 있는 세션의 실행 정보(모델·노력·단계·시작 시각). 선분석 세션 포함. */
  runningInfo(): Map<number, RunInfo> {
    const { sessions, agent } = this.#d;
    const out = new Map<number, RunInfo>();
    if (!this.#config.enabled) {
      return out;
    }
    const all = sessions.findActiveAll();
    const pre = sessions.findPreparing();
    if (pre !== null) {
      all.push(pre);
    }
    for (const s of all) {
      const info =
        agent.runInfo(s.claudeSessionId) ??
        agent.runInfo(this.#reviewerSessions.get(s.id) ?? null) ??
        agent.runInfo(this.#reviewSessions.get(s.id) ?? null);
      if (info !== null) {
        out.set(s.id, info);
      }
    }
    return out;
  }

  /** 작업 중인 세션 id 들(화면이 그 세션의 답변 버튼을 잠근다). */
  busySessionIds(): number[] {
    return this.#queue.busyIds();
  }

  concurrency(): number {
    return this.#concurrency;
  }

  /** 활성 세션 전부(오래된 순). */
  activeSessions(): IssueSession[] {
    return this.#config.enabled ? this.#d.sessions.findActiveAll() : [];
  }

  /** 대표 활성 세션: 확인 대기 중인 것이 있으면 그중 첫 건, 없으면 첫 활성 건. */
  activeSession(): IssueSession | null {
    const active = this.activeSessions();
    return active.find(isWaiting) ?? active[0] ?? null;
  }

  nextSession(): IssueSession | null {
    if (!this.#config.enabled) {
      return null;
    }
    const { sessions } = this.#d;
    return sessions.findReady() ?? sessions.findPreparing() ?? sessions.findNextNew();
  }

  session(id: number): IssueSession | null {
    return this.#d.sessions.find(id);
  }

  events(sessionId: number, afterId: number, limit: number): IssueEventView[] {
    return this.#d.events.events(sessionId, afterId, limit);
  }

  event(id: number): IssueEventView | null {
    return this.#d.events.event(id);
  }

  /**
   * 세션의 변경 내용과 그것이 어느 커밋의 것인지. 수정 중·리뷰 대기면 작업트리 diff, PR 의 head 가 있으면 범위 diff
   * (`origin/<base>...<head>` — 뒤따른 커밋까지, `head` 에 그 SHA), 푸시 뒤(자동화 꺼짐)면 커밋 diff. 그 밖에는 `diff` null.
   * PR 단계(CI 확인·PR 수정·병합 대기·병합 중)에서는 지금 head 의 범위 diff 만 보여 준다: 그 커밋이 이 PC 에 없으면(다른 사람이 올린 커밋 —
   * PR 확인은 GitHub API 만 읽는다) PR 브랜치를 받아 다시 해 보고, 그래도 없으면 `missing` — 봇의 첫 커밋 diff 로 대신하지 않는다
   * (사람이 「봤다」고 믿고 보지 않은 커밋을 병합하게 된다). 끝난 세션은 범위 diff 가 안 되면 첫 커밋으로 물러선다.
   */
  async diffFor(id: number, maxChars: number): Promise<SessionDiff> {
    const { sessions, git } = this.#d;
    const s = sessions.find(id);
    if (s === null) {
      return NO_DIFF;
    }
    try {
      const base = git.repoDir(s.projectPath);
      const cloned = isDirectory(join(base, '.git'));
      if (s.headSha !== null && s.baseBranch !== null) {
        const live = isPrStage(s);
        const ranged = cloned ? await this.#rangeDiff(base, s.baseBranch, s.headSha, live ? s.branchName : null, maxChars) : null;
        if (ranged !== null) {
          return { diff: ranged, head: s.headSha, missing: false };
        }
        if (live) {
          return { diff: null, head: s.headSha, missing: true };
        }
      }
      if (s.commitSha !== null && s.commitSha.trim() !== '') {
        // 커밋은 기준 clone 과 함께 쓰므로 worktree 를 치운 뒤에도 볼 수 있다
        return cloned ? { diff: await git.show(base, s.commitSha, maxChars), head: null, missing: false } : NO_DIFF;
      }
      const dir = this.#dirOf(s);
      if (!existsSync(join(dir, '.git'))) {
        return NO_DIFF;
      }
      if (s.state === FIXING || s.state === REVIEW_WAIT || s.state === PUSHING) {
        return { diff: await git.diff(dir, maxChars), head: null, missing: false };
      }
    } catch (e) {
      return { diff: `(diff 조회 실패) ${messageOf(e)}`, head: null, missing: false };
    }
    return NO_DIFF;
  }

  /** 병합 대기의 「diff」 답: 지금 head 의 범위 diff. 그 커밋을 받지 못했으면 다른 diff 로 대신하지 않고 그렇다고 적는다. */
  async #mergeWaitDiff(s: IssueSession): Promise<string> {
    const d = await this.diffFor(s.id, 6000);
    return d.missing
      ? `(지금 head ${shortSha(d.head)} 의 변경을 이 PC 에 받지 못했습니다 — GitHub 에서 확인해 주세요: ${s.prUrl ?? ''})`
      : (d.diff ?? '');
  }

  /**
   * 기준 clone 에서 범위 diff. 실패하면(head 커밋이 clone 에 없다) `branch` 를 원격에서 받아 한 번 더 해 본다 — 받기는 저장소별 차례
   * (`GitRunner.fetchBase` 가 기준 clone 을 열쇠로 줄을 선다, 기준 clone 은 worktree 확인 대상이 아니다). 그래도 안 되면 null.
   */
  async #rangeDiff(base: string, baseBranch: string, head: string, branch: string | null, maxChars: number): Promise<string | null> {
    const { git } = this.#d;
    try {
      return await git.rangeDiff(base, baseBranch, head, maxChars);
    } catch {
      if (branch === null) {
        return null;
      }
    }
    try {
      await git.fetchBase(base, branch);
      return await git.rangeDiff(base, baseBranch, head, maxChars);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- PR 뒤 (CI_WAIT · PR_REVIEWING · PR_FIXING · MERGE_WAIT · MERGING)

  /** 새 head 로 CI_WAIT 에 들어간다: head·푸시 목록·CI 기록을 그 head 기준으로 처음부터. */
  #toCiWait(s: IssueSession, sha: string): void {
    s.headSha = sha;
    if (!pushedOf(s).includes(sha)) {
      s.pushedShas = JSON.stringify([...pushedOf(s), sha]); // 뒤따르는 커밋은 푸시 전에 적었다(C7)
    }
    s.ciState = 'pending';
    s.ciSince = new Date(this.#now());
    s.ciDetail = null;
    s.waitReason = null;
    this.#transition(s, CI_WAIT);
  }

  /** 칸을 차지하는 세션 id(화면 「작업 중 N/동시」 — CI_WAIT·MERGE_WAIT 제외). */
  slotIds(): number[] {
    return this.activeSessions()
      .filter(holdsSlot)
      .map((s) => s.id);
  }

  /**
   * 칸을 쥐지 않고 기다리는 PR 단계 세션 id(CI_WAIT·MERGE_WAIT — 화면 「PR 진행 M」). 칸을 쥔 PR 단계(PR_REVIEWING·PR_FIXING·MERGING)는
   * `slotIds` 에 있다 — 둘에 함께 넣으면 홈의 「진행 중 N · PR 진행 M」이 같은 세션을 두 번 센다.
   */
  prIds(): number[] {
    return this.activeSessions()
      .filter(waitsOnPr)
      .map((s) => s.id);
  }

  /** PR 뒤 자동화가 지금 적용되는가(설정 + `ISSUE_CREATE_PR`). */
  prAutomationOn(): boolean {
    return this.#config.createPr && this.#d.automation.prAutomation();
  }

  // ---------------------------------------------------------------- PR 확인 (1분 주기 — CI 판정 · GitHub 쪽 끝맺음)

  /**
   * 1분 주기: PR 단계 세션마다 GitHub 를 읽어 판정한다. 읽기·판정은 칸 없는 작업(`submit`)으로 돌고 세션을 바쁨으로 잠그지 않는다 —
   * 사람의 답이 막히지 않는다. 앞 확인이 안 끝난 세션은 건너뛴다. MERGE_WAIT 는 사람을 기다리므로 10분마다만.
   */
  checkPrs(): void {
    if (!this.#config.enabled) {
      return;
    }
    const now = this.#now();
    for (const s of this.#d.sessions.findInStates(PR_POLL_STATES)) {
      if (s.prNumber === null || this.#checking.has(s.id)) {
        continue;
      }
      if (s.state === MERGE_WAIT && now - (this.#lastPrCheck.get(s.id) ?? 0) < MERGE_WAIT_CHECK_MS) {
        continue;
      }
      const id = s.id;
      this.#checking.add(id); // 넣는 순간 표시한다 — 같은 틱의 두 번째 호출이 겹치지 않게
      this.#queue.submit(async () => {
        try {
          await this.#checkPr(id);
        } finally {
          this.#checking.delete(id);
        }
      });
    }
  }

  async #checkPr(id: number): Promise<void> {
    const { sessions, github, events } = this.#d;
    const s = sessions.find(id);
    if (s === null || !PR_POLL_STATES.includes(s.state) || s.prNumber === null) {
      return;
    }
    this.#lastPrCheck.set(id, this.#now());
    let st: PullStatus;
    try {
      st = await github.pullStatus(s.projectPath, s.prNumber);
      this.#lastReadError.delete(id);
      this.#readFailingSince.delete(id);
      this.#readFailTold.delete(id);
    } catch (e) {
      // GitHub 를 못 읽었다 — 세션은 그대로 두고 다음 확인에서 다시(같은 오류는 한 번만 남긴다)
      const msg = abbreviate(messageOf(e), 200);
      if (this.#lastReadError.get(id) !== msg) {
        this.#lastReadError.set(id, msg);
        events.emit(id, ERROR, `PR 상태 읽기 실패(다음 확인에서 다시): ${msg}`);
      }
      this.#readKeepsFailing(s, msg);
      return;
    }
    let outcome: PrOutcome;
    try {
      outcome = await this.#evaluate(s, st);
      this.#lastJudgeError.delete(id);
    } catch (e) {
      if (e instanceof SessionLeftPrStage) {
        return; // 확인하는 사이 끝났다 — 남길 것이 없다
      }
      outcome = this.#judgeFailed(s, e);
    }
    this.#apply(id, s.state, s.headSha, outcome);
  }

  /**
   * PR 상태 읽기가 CI 상한(`ciTimeoutMin`) 넘게 계속 실패한다(토큰 만료·회수, 저장소 이름 바뀜 …): 읽지 못하는 동안은 CI 상한도
   * 병합·닫힘도 볼 수 없으니 조용히 두지 않는다. CI 확인 중이면 병합 대기로 넘기고, 병합 대기면 상태는 두고 한 번 알린다(알림함·메신저).
   * PR 수정 중이면 그 수정이 끝난 뒤의 확인이 본다. 실패가 이어지는 동안 한 번만.
   */
  #readKeepsFailing(s: IssueSession, msg: string): void {
    const { sessions, events, notifier, automation } = this.#d;
    const id = s.id;
    const now = this.#now();
    const since = this.#readFailingSince.get(id) ?? now;
    this.#readFailingSince.set(id, since);
    const min = automation.ciTimeoutMin();
    if (now - since <= min * 60_000 || this.#readFailTold.has(id)) {
      return;
    }
    const cur = sessions.find(id); // 읽는 사이 바뀌었을 수 있다
    if (cur === null || cur.state !== s.state || cur.headSha !== s.headSha) {
      return;
    }
    if (cur.state === CI_WAIT) {
      this.#readFailTold.add(id);
      this.#apply(id, s.state, s.headSha, { kind: 'wait', reason: reasonReadFailed(msg), ciState: cur.ciState ?? 'pending', detail: null });
    } else if (cur.state === MERGE_WAIT) {
      this.#readFailTold.add(id);
      events.emit(id, ERROR, `PR 상태를 ${min}분 넘게 읽지 못함 — 사람에게 알림: ${msg}`);
      notifier.sendSelf(
        `${PFX}⚠️ PR 상태를 읽지 못함 ${sessionRef(cur)} — ${min}분 넘게 GitHub 에서 읽지 못했습니다: ${msg}\n` +
          '그동안 GitHub 에서의 병합·닫힘·새 커밋을 알아채지 못합니다. 토큰과 저장소를 확인해 주세요(읽히면 저절로 이어 갑니다).',
      );
    }
  }

  /**
   * 한 번의 판정: 병합 → 닫힘 → (PR_FIXING 은 여기까지) → head 비교 → (PR_REVIEWING 은 여기까지) → 체크를 읽지 못한 응답 → 병합 대기 → 충돌 → CI.
   * `s` 는 확인을 시작할 때 읽은 것이다 — 결과는 `#apply` 가 다시 읽어 상태·head 가 그대로일 때만 쓴다.
   */
  async #evaluate(s: IssueSession, st: PullStatus): Promise<PrOutcome> {
    if (st.merged) {
      return { kind: 'ended', merged: true, mergeSha: st.mergeCommitSha, head: st.headRefOid, mergedAt: st.mergedAt ?? null };
    }
    if (st.state === 'CLOSED') {
      return { kind: 'ended', merged: false, mergeSha: null, head: st.headRefOid };
    }
    if (s.state === PR_FIXING) {
      return { kind: 'stay', ciState: s.ciState, detail: null }; // 수정 중에는 병합·닫힘만 본다
    }
    const prev = parseCiDetail(s.ciDetail);
    if (st.headRefOid !== s.headSha) {
      if (st.headRefOid !== '' && !pushedOf(s).includes(st.headRefOid)) {
        // 봇이 올리지 않은 커밋 — 기록은 새 head 의 체크로(I2)
        return { kind: 'foreign', head: st.headRefOid, detail: this.#baseDetail(st, prev) };
      }
      const pushed = pushedOf(s);
      const at = s.headSha === null ? -1 : pushed.indexOf(s.headSha);
      if ((s.state === CI_WAIT || s.state === MERGE_WAIT) && at >= 0 && pushed.indexOf(st.headRefOid) > at) {
        // 봇이 푸시 전에 적은 뒤따르는 커밋(C7): 푸시한 뒤 `head_sha` 를 옮기기 전에 끊겼다(재기동·응답만 잃은 푸시) — 그 head 를 이어 간다
        return { kind: 'botHead', head: st.headRefOid, detail: this.#baseDetail(st, prev) };
      }
      // 빈 값이거나 봇이 앞에 올린 head: GitHub 이 새 푸시를 아직 반영하지 않았다(또는 누가 되돌렸다) — 판정하지 않는다(I1).
      // 그 응답의 체크는 앞 커밋의 것이라 새 head 에 붙이지 않는다. 10분 넘게 이어지면 사람에게
      const behind = s.state === CI_WAIT && this.#now() - (s.ciSince?.getTime() ?? this.#now()) > NO_RUN_MS;
      return behind
        ? { kind: 'wait', reason: reasonHeadBehind(st.headRefOid), ciState: s.ciState ?? 'pending', detail: null }
        : { kind: 'stay', ciState: s.ciState, detail: null };
    }
    if (s.state === PR_REVIEWING) {
      // 리뷰 중에는 병합·닫힘·남의 커밋만 본다(CI 는 통과한 뒤다 — 다시 판정하지 않는다). 남의 커밋은 위에서 `foreign` 으로 나갔다
      return { kind: 'stay', ciState: s.ciState, detail: null };
    }
    // 여기부터는 GitHub 의 head 가 세션의 head 와 같다 — `#baseDetail`·`#judgeCi` 는 이때만 부른다(I1)
    const unreadable = st.checksError ?? null;
    if (unreadable !== null) {
      return this.#checksUnreadable(s, st, unreadable);
    }
    this.#checksUnreadableSince.delete(s.id);
    const detail = this.#baseDetail(st, prev);
    if (s.state === MERGE_WAIT) {
      return this.#mergeWaitCi(s, st, detail); // 사람을 기다린다 — 체크·mergeState 와 CI 표시만 새로 쓴다(I2)
    }
    if (st.mergeStateStatus === 'DIRTY') {
      return { kind: 'wait', reason: REASON_DIRTY, ciState: s.ciState ?? 'pending', detail };
    }
    return this.#judgeCi(s, st, detail);
  }

  /**
   * 병합 대기의 확인(같은 head): 지금 체크로 CI 표시를 다시 정한다 — 「CI 통과」로 알린 뒤 늦게 끝난 작업이 실패해도(뒤 작업의 체크는
   * 앞 작업이 끝난 뒤에야 생긴다) 화면이 「CI 통과」로 남지 않게. 수정을 시작하거나 병합 대기를 떠나지는 않는다(사람이 불려 와 있다).
   * - 표시: 통과 → success, 실패 → failure, 도는 중 → pending(시간 초과로 넘긴 것은 timeout 그대로), 체크 없음 → 그대로.
   * - 까닭이 CI 에서 나온 것이면(`isCiReason`) 바뀐 결과로 고쳐 쓴다(`flip`). 다른 까닭(다른 커밋·반박·리뷰를 건너뜀·리뷰 지적 …)은 글을 그대로 둔다
   *   — 다만 CI 가 통과에서 실패로 뒤집혔으면(통과 → 실패, 통과 → 다시 도는 중 → 실패) 까닭 그대로 대기 세대를 올려 한 번 다시 알린다(`alert`):
   *   「CI 통과」가 실린 앞 알림의 병합 버튼·확인 카드가 실패한 PR 을 병합하지 않게. 통과한 적 없이 도는 중 → 실패(충돌로 넘어온 세션 등)와
   *   이미 실패인 표시(같은 실패·이름만 바뀜)는 조용히 둔다.
   * - 판정이 통과이고 까닭이 「통과로 알린 까닭」(`isPassedReason`)이면 그대로 둔다 — 「CI·리뷰 통과」·「리뷰 꺼짐」이 덮이지 않게.
   *   그 밖의 CI 까닭(실패·도는 중·시간 초과·읽지 못함)이 통과로 읽혔으면 고쳐 쓰고 알린다(`#latePassReason`) — 표시가 이미 success 여도:
   *   통과 상태로 리뷰 차례를 기다리던 세션이 「체크/상태를 읽지 못함」으로 병합 대기에 왔다가 다시 읽힌 경우다(그대로 두면 「읽지 못했습니다」가
   *   영영 남는다). 리뷰는 다시 돌리지 않는다(사람이 불려 와 있다).
   */
  #mergeWaitCi(s: IssueSession, st: PullStatus, detail: CiDetail): PrOutcome {
    if (s.ciState === null || !REDERIVED_CI_STATES.includes(s.ciState)) {
      return { kind: 'stay', ciState: s.ciState, detail };
    }
    const verdict = rollupVerdict(st.checks, detail.presence?.kind === 'required' ? detail.presence.names : [], st.truncated);
    let ciState: string;
    let reason: string | null;
    switch (verdict.kind) {
      case 'none':
        return { kind: 'stay', ciState: s.ciState, detail };
      case 'success':
        ciState = 'success';
        reason = isPassedReason(s.waitReason) ? null : this.#latePassReason(s);
        break;
      case 'failure': {
        const names = verdict.failed.map((c) => c.name);
        ciState = 'failure';
        // 병합을 시도한 커밋의 실패로 넘긴 까닭은 그 꼴을 둔다(실패한 체크 이름만 지금 것으로) — 10분 뒤 「CI 결과가 바뀌었습니다」로 덮이지 않게
        reason = cancelledOnly(verdict.failed)
          ? reasonCancelled(names)
          : isTriedFailedReason(s.waitReason)
            ? reasonTriedFailed(names)
            : reasonCiChanged(names);
        break;
      }
      case 'pending':
        ciState = s.ciState === 'timeout' ? 'timeout' : 'pending';
        reason = ciState === 'timeout' ? null : REASON_CI_RUNNING;
        break;
    }
    const from = s.waitReason;
    if (reason === null || reason === from) {
      return { kind: 'stay', ciState, detail };
    }
    if (!isCiReason(from)) {
      const wasPassing = s.ciState === 'success' || (s.ciState === 'pending' && this.#rerunAfterPass.get(s.id) === s.headSha);
      if (verdict.kind === 'failure' && wasPassing) {
        return {
          kind: 'stay',
          ciState,
          detail,
          alert: ciTurnedFailedNote(
            verdict.failed.map((c) => c.name),
            cancelledOnly(verdict.failed),
          ),
        };
      }
      return { kind: 'stay', ciState, detail };
    }
    // 통과로 고쳐 쓰는 것은 늘 알린다(통과가 아닌 까닭으로 불려 온 사람에게 새 소식이다 — 표시가 이미 success 였어도).
    // 실패한 체크의 이름만 바뀐 것은 조용히 고친다 — 실패로 뒤집혔거나 취소 ↔ 진짜 실패가 바뀌었을 때만 다시 알린다
    const notify =
      ciState === 'success' || (ciState === 'failure' && (ciState !== s.ciState || isCancelledReason(from) !== isCancelledReason(reason)));
    return { kind: 'stay', ciState, detail, flip: { reason, notify } };
  }

  /**
   * 병합 대기 중에 같은 head 의 CI 가 통과로 읽혔을 때의 까닭. 리뷰는 다시 돌리지 않으므로, 이 head 를 리뷰했으면 그 판정의 까닭
   * (「CI·리뷰 통과」·「리뷰 지적 n건 — 이미 리뷰한 커밋」 …)을, 리뷰한 적이 없으면 그렇다고 적은 「CI 통과(늦게 끝남) — 리뷰 안 함」을 쓴다.
   */
  #latePassReason(s: IssueSession): string {
    return this.#reviewedReason(s, false) ?? REASON_CI_PASSED;
  }

  /**
   * PR 은 읽혔는데 체크만 읽지 못한 응답(`checksError` — GraphQL 의 부분 오류: 토큰이 체크를 못 읽는 경우 등). 병합·닫힘·head 는 앞에서
   * 이미 봤다. 이 응답의 체크(비어 있다)로는 통과·실패·「체크 없음」을 판정하지 않고 CI 기록도 건드리지 않는다. CI 확인 중이면 기다리다가
   * 10분(`NO_RUN_MS`) 넘게 이어지면 사람에게, 병합 대기면 그대로 둔다. 충돌(DIRTY)은 체크와 무관하게 읽히니 그대로 넘긴다.
   */
  #checksUnreadable(s: IssueSession, st: PullStatus, message: string): PrOutcome {
    const msg = abbreviate(message, 200);
    const now = this.#now();
    const seen = this.#checksUnreadableSince.get(s.id);
    const first = seen === undefined || seen.head !== s.headSha;
    const since = first ? now : seen.since;
    if (first) {
      this.#checksUnreadableSince.set(s.id, { head: s.headSha, since });
      this.#d.events.emit(s.id, ERROR, `CI 결과(체크)를 읽지 못함 — 이 응답으로는 판정하지 않습니다(다음 확인에서 다시): ${msg}`);
    }
    if (s.state !== CI_WAIT) {
      return { kind: 'stay', ciState: s.ciState, detail: null };
    }
    if (st.mergeStateStatus === 'DIRTY') {
      return { kind: 'wait', reason: REASON_DIRTY, ciState: s.ciState ?? 'pending', detail: null };
    }
    return now - since > NO_RUN_MS
      ? { kind: 'wait', reason: reasonChecksUnreadable(msg), ciState: s.ciState ?? 'pending', detail: null }
      : { kind: 'stay', ciState: s.ciState ?? 'pending', detail: null };
  }

  /**
   * 이 응답의 체크로 만든 CI 기록. 같은 head 의 앞 기록에서 CI 유무·로컬 검사·실패 로그를 물려받는다(다른 head 면 비운다).
   * GitHub 이 mergeState 를 잠깐 UNKNOWN 으로 주면(기준 브랜치에 푸시가 있은 직후) 같은 head 의 앞 값을 둔다 — 그것만으로 다시 쓰지 않게(N9).
   */
  #baseDetail(st: PullStatus, prev: CiDetail | null): CiDetail {
    const same = prev !== null && prev.headSha === st.headRefOid ? prev : null;
    return {
      headSha: st.headRefOid,
      mergeState: same !== null && st.mergeStateStatus === 'UNKNOWN' ? same.mergeState : st.mergeStateStatus,
      presence: same?.presence ?? null,
      checks: toCheckViews(st.checks),
      local: same?.local ?? null,
      failure: same?.failure ?? null,
    };
  }

  /** rollup 판정(§2-2). `base` 는 이 head 의 기록(`#baseDetail`) — head 가 세션의 head 와 같을 때만 불린다. */
  async #judgeCi(s: IssueSession, st: PullStatus, base: CiDetail): Promise<PrOutcome> {
    // 확인이 실패했으면(null) 이번 판정만 「CI 있음」으로 보고 기록하지 않는다 — 다음 확인이 다시 묻는다(한 번의 502 가 그 head 내내 굳지 않게)
    const known = base.presence ?? (await this.#ciPresence(s));
    const presence = known ?? PRESENCE_UNKNOWN;
    const detail: CiDetail = { ...base, presence: known, failure: null };
    const verdict = rollupVerdict(st.checks, presence.kind === 'required' ? presence.names : [], st.truncated);
    const elapsed = this.#now() - (s.ciSince?.getTime() ?? this.#now());
    switch (verdict.kind) {
      case 'failure': {
        const names = verdict.failed.map((c) => c.name);
        if (cancelledOnly(verdict.failed)) {
          // 취소·낡음뿐이면 고칠 코드가 없다(동시 실행 취소·사람이 멈춤) — 수정 회차를 쓰지 않고 사람에게
          return { kind: 'wait', reason: reasonCancelled(names), ciState: 'failure', detail };
        }
        // 칸을 기다리는 동안(1분마다) 같은 head·같은 실패 체크면 앞에서 받은 로그를 그대로 쓴다 — 로그를 다시 받지 않는다
        const kept = base.failure !== null && base.failure.names.join('\n') === names.join('\n') ? base.failure : null;
        return this.#onFailure(s, { ...detail, failure: kept ?? (await this.#failureInfo(s, verdict.failed)) }, 'failure');
      }
      case 'success':
        return this.#onPass(s, detail, 'success');
      case 'pending': {
        const min = this.#d.automation.ciTimeoutMin();
        return elapsed > min * 60_000
          ? { kind: 'wait', reason: reasonTimeout(min), ciState: 'timeout', detail }
          : { kind: 'stay', ciState: 'pending', detail };
      }
      case 'none':
        if (presence.kind !== 'none') {
          // CI 가 있는데 체크가 아직 없다 — 10분 기다린다
          return elapsed > NO_RUN_MS
            ? { kind: 'wait', reason: REASON_NO_RUN, ciState: 'no_run', detail }
            : { kind: 'stay', ciState: 'pending', detail };
        }
        if (detail.local !== null) {
          // 이 head 로 이미 돌렸다(`#baseDetail` 은 같은 head 의 결과만 물려준다) — 다시 돌리지 않는다(실패한 채 칸을 기다리는 세션)
          return detail.local.ok ? this.#onPass(s, detail, 'local_success') : this.#onFailure(s, detail, 'local_failure');
        }
        return elapsed < NO_CI_GRACE_MS ? { kind: 'stay', ciState: 'pending', detail } : this.#noChecks(s, detail);
    }
  }

  /**
   * CI 도 다른 CI 설정 파일도 없을 때(2분 유예 뒤, §2-3): 명시한 검사 명령 하나를 PR head 에 기준 브랜치를 합친 임시 작업트리에서 돌린다.
   * 명령이 없으면 사람에게. 명령은 한 번에 하나(N7) — 줄을 기다리는 동안 이 세션의 확인 표시(`#checking`)는 그대로라 같은 세션의 확인이 겹치지 않는다.
   */
  async #noChecks(s: IssueSession, detail: CiDetail): Promise<PrOutcome> {
    const command = this.#d.verifier.configuredCommand(s.projectPath);
    if (command === null) {
      return { kind: 'wait', reason: REASON_NO_CHECKS, ciState: 'none', detail };
    }
    return new Promise<PrOutcome>((resolve, reject) => {
      this.#queue.submitSerial(LOCAL_CHECK_LINE, async () => {
        try {
          resolve(await this.#localCheck(s, detail, command));
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  /**
   * 로컬 검사 한 번: 작업트리 → 기준 브랜치 받기(N6) → 충돌 확인 → 임시 작업트리 → 명령 → 지우기.
   * 작업트리·임시 작업트리를 만들지 못하면 예외 — `#judgeFailed` 가 한 번 남기고 사람에게 넘긴다(I4). 줄을 기다리거나 명령이 도는 사이
   * 중단·새 푸시가 들어오면(DB 의 상태·head) 명령을 죽이고 결과 없이 물러난다.
   */
  async #localCheck(s: IssueSession, detail: CiDetail, command: string): Promise<PrOutcome> {
    const { git, verifier, events, sessions } = this.#d;
    const head = s.headSha;
    // #abort 는 중단 표시를 일찍 지우므로 표시가 아니라 DB 의 상태를 본다
    const stale = (): boolean => {
      const cur = sessions.find(s.id);
      return cur === null || cur.state !== CI_WAIT || cur.headSha !== head;
    };
    if (stale()) {
      throw new SessionLeftPrStage();
    }
    const base = prBaseOf(s);
    const dir = await this.#prWorktree(s);
    await this.#fetchBase(dir, base);
    if ((await git.mergeTreeConflicts(dir, base)) === true) {
      return { kind: 'wait', reason: REASON_DIRTY, ciState: 'none', detail }; // 명령을 돌리지 않는다. null(옛 git)이면 임시 작업트리로 본다
    }
    const tree = await git.checkTree(dir, base);
    try {
      if (tree.conflicted) {
        return { kind: 'wait', reason: REASON_DIRTY, ciState: 'none', detail };
      }
      events.emit(s.id, INFO, `CI 없음 — 검사 명령으로 확인합니다: ${command}`);
      const c = await verifier.runCommand(tree.dir, s.projectPath, stale);
      if (stale()) {
        throw new SessionLeftPrStage(); // 죽인 명령의 결과는 남기지 않는다
      }
      if (c === null) {
        return { kind: 'wait', reason: REASON_NO_CHECKS, ciState: 'none', detail };
      }
      if (c.skipped) {
        // 셸을 띄우지 못해 명령이 시작조차 못 했다 — 실패로 읽으면 돌지도 않은 명령을 고치라며 수정 회차를 쓴다
        events.emit(s.id, ERROR, `검사 명령을 실행하지 못함 — 병합 대기로: ${abbreviate(c.output, 200)}`, c.output);
        return { kind: 'wait', reason: reasonLocalNotRun(c.output), ciState: 'none', detail };
      }
      const local = { command, ok: c.ok, output: tailLines(c.output, LOG_TAIL_LINES), elapsedMs: c.elapsedMs };
      const withLocal: CiDetail = { ...detail, local };
      events.emit(s.id, INFO, `검사 명령 ${local.ok ? '통과' : '실패'} (${Math.round(c.elapsedMs / 1000)}s)`, local.output);
      return local.ok ? this.#onPass(s, withLocal, 'local_success') : this.#onFailure(s, withLocal, 'local_failure');
    } finally {
      await tree.dispose().catch((e: unknown) => log.warn(`임시 검사 작업트리 지우기 실패 ${sessionRef(s)}: ${errorText(e)}`));
    }
  }

  /**
   * 사람이 이 head 의 병합을 시도했는가(`merge_attempt_sha` — 응답을 받지 못해 CI 확인으로 돌아온 세션. 확실한 거부·head 바뀜은 기록을 지운다).
   * 그런 커밋은 봇이 리뷰하지도 고치지도 않는다: 사람이 병합하려던 PR 에 봇 커밋을 더하게 되고, GitHub 이 늦게 병합을 끝냈다면 병합된
   * 브랜치에 커밋을 올리게 된다. 새 커밋이 올라오면(사람의 피드백·남의 커밋) head 가 달라져 풀린다.
   */
  #mergeTried(s: IssueSession): boolean {
    return s.mergeAttemptSha !== null && s.headSha !== null && s.mergeAttemptSha === s.headSha;
  }

  /** CI(또는 로컬 검사) 실패의 행선지: 자동화 꺼짐·병합을 시도한 커밋·상한이면 사람에게, 아니면 수정 차례. */
  #onFailure(s: IssueSession, detail: CiDetail, ciState: 'failure' | 'local_failure'): PrOutcome {
    if (!this.prAutomationOn()) {
      return { kind: 'wait', reason: REASON_AUTOMATION_OFF, ciState, detail };
    }
    if (this.#mergeTried(s)) {
      return { kind: 'wait', reason: reasonTriedFailed(detail.failure?.names ?? [], ciState === 'local_failure'), ciState, detail };
    }
    const max = this.#d.automation.ciFixMax();
    if (s.ciFixRounds >= max) {
      return { kind: 'wait', reason: reasonFixMax(max), ciState, detail };
    }
    return { kind: 'fix', ciState, detail };
  }

  /** CI(또는 검사 명령) 통과의 행선지: 리뷰하지 않을 까닭이 있으면 사람에게, 아니면 리뷰 차례(통과 상태로 CI_WAIT 에 머문다). */
  #onPass(s: IssueSession, detail: CiDetail, ciState: 'success' | 'local_success'): PrOutcome {
    const settled = this.#passWithoutReview(s, ciState);
    return settled !== null ? { kind: 'wait', reason: settled, ciState, detail } : { kind: 'review', ciState, detail };
  }

  /**
   * 통과한 PR 을 리뷰하지 않고 사람에게 넘길 까닭. null 이면 리뷰한다. 확인(`#onPass`)·칸 받기(`#claimPrReview`)·리뷰 직전(`#prReviewSteps`)이
   * 같은 규칙을 본다 — 그 사이 설정이 바뀌었을 수 있다.
   * - PR 뒤 자동화를 껐다 → 「PR 뒤 자동화 꺼짐」. 리뷰 수준이 off → 「리뷰 꺼짐」.
   * - **이 세션이 이 head 를 이미 리뷰했다**(`pr_review` 에 행이 있다) → 다시 리뷰하지 않고 그 판정대로 사람에게. 같은 head 로 CI_WAIT 에
   *   돌아오는 길(사람의 「병합」 응답을 못 받음·판정을 적은 뒤 재기동)에서 리뷰가 다시 돌면, 사람이 병합하려던 PR 에 자동 수정이 커밋을 더한다.
   *   판정을 적은 리뷰(판정 없음 포함)만 행이 있다 — 다시 돌려 볼지는 사람이 정한다.
   * - **사람이 이 head 의 병합을 시도했다**(`#mergeTried`) → 행이 없어도 리뷰하지 않는다. 행을 남기지 않고 병합 대기로 간 세션(리뷰 세션의
   *   시간 초과·오류, 가드·크기·빈 범위·작업트리, 리뷰 전에 넘어간 CI 시간 초과·체크 없음 …)에서 사람이 「병합」을 눌렀는데 응답을 못 받으면
   *   같은 head 로 CI_WAIT 에 돌아온다 — 거기서 리뷰가 돌아 지적하면 사람이 병합하려던 PR 에 봇 커밋이 붙는다.
   */
  #passWithoutReview(s: IssueSession, ciState: string | null): string | null {
    const local = ciState === 'local_success';
    if (!this.prAutomationOn()) {
      return REASON_AUTOMATION_OFF;
    }
    if (this.#d.automation.reviewLevel() === 'off') {
      return local ? REASON_LOCAL_REVIEW_OFF : REASON_REVIEW_OFF;
    }
    const reviewed = this.#reviewedReason(s, local);
    if (reviewed !== null) {
      return reviewed;
    }
    if (!this.#mergeTried(s)) {
      return null;
    }
    return s.mergeAttemptKind === 'auto'
      ? local
        ? REASON_LOCAL_AUTO_TRIED_PASSED
        : REASON_AUTO_TRIED_PASSED
      : local
        ? REASON_LOCAL_TRIED_PASSED
        : REASON_TRIED_PASSED;
  }

  /** 이 세션이 지금 head 를 이미 리뷰했으면(`pr_review` 행) 그 판정대로의 까닭, 리뷰한 적이 없으면 null. `local`: 검사 명령으로 통과한 PR. */
  #reviewedReason(s: IssueSession, local: boolean): string | null {
    const done = s.headSha === null ? null : this.#d.reviews.latestForHead(s.id, s.headSha);
    if (done === null) {
      return null;
    }
    if (done.verdict === 'pass') {
      // 자동 병합이 이 head 의 병합을 시도했으면(결과를 모른 채 돌아왔다) 다시 하지 않는다
      if (this.#mergeTried(s) && s.mergeAttemptKind === 'auto') {
        return local ? REASON_LOCAL_AUTO_TRIED_PASSED : REASON_AUTO_TRIED_PASSED;
      }
      // 이 head 를 관문이 평가했으면 그 결과로 까닭을 다시 만든다(계획 9-7) — 다시 평가하지 않는다(사람이 불려 와 있다)
      const gate = parseMergeGate(s.mergeGate);
      if (gate !== null && gate.headSha === s.headSha) {
        return gateWaitReason(gate, local);
      }
      const mode = this.#d.automation.autoMerge();
      if (mode === 'off') {
        return local ? REASON_LOCAL_REVIEW_PASSED : REASON_REVIEW_PASSED;
      }
      // 관문 평가가 없는 통과(관문 전에 끊겼다 등) — 병합하지 않는 쪽으로 적는다
      return mode === 'on' ? reasonGateHeld(['관문 평가 없음'], local) : reasonObserveHold(['관문 평가 없음'], local);
    }
    if (done.verdict === 'fail') {
      return reasonReviewed(findingsOf(done).filter((f) => f.inRange && f.severity === 'important').length);
    }
    return reasonReviewedBroken(done.why);
  }

  /**
   * 「CI 가 있는지」(§2-1): 필수 체크 → 이 PR 에서 도는 워크플로 → 다른 CI 설정 파일 → 없음. head 마다 답을 얻을 때까지 부른다(결과는 ci_detail.presence).
   * 확인하다 실패하면 null — 부르는 쪽이 이번 판정만 「있음」으로 본다(못 읽었는데 「CI 없음」으로 치면 로컬 검사로 넘어가 통과로 보일 수 있다).
   * 실패는 저장하지 않으니 다음 확인이 다시 묻는다. 같은 오류는 활동 로그에 한 번만 남긴다.
   * 기준 브랜치를 받지 못했거나(N6) 그 사이 세션이 끝났으면(N11) 판정하지 않고 던진다.
   */
  async #ciPresence(s: IssueSession): Promise<CiPresence | null> {
    const { github, git, events } = this.#d;
    const base = prBaseOf(s);
    try {
      if (base === '') {
        throw new Error('PR 의 기준 브랜치를 모릅니다');
      }
      const required = await github.requiredChecks(s.projectPath, base);
      if (required.length > 0) {
        this.#lastPresenceError.delete(s.id);
        return { kind: 'required', names: required };
      }
      const dir = await this.#prWorktree(s);
      await this.#fetchBase(dir, base);
      const head = await git.filesAt(dir, 'HEAD', WORKFLOW_DIR);
      const baseFiles = await git.filesAt(dir, `origin/${base}`, WORKFLOW_DIR);
      const changed = await git.changedSince(dir, base);
      const disabled = await github.disabledWorkflows(s.projectPath);
      const names = workflowsApplying(head, baseFiles, base, changed, disabled, s.branchName ?? '');
      if (names.length > 0) {
        this.#lastPresenceError.delete(s.id);
        return { kind: 'workflow', names };
      }
      const other = await git.pathsAt(dir, 'HEAD', OTHER_CI_FILES);
      this.#lastPresenceError.delete(s.id);
      return other.length > 0 ? { kind: 'other', names: other } : { kind: 'none', names: [] };
    } catch (e) {
      if (e instanceof SessionLeftPrStage || e instanceof BaseFetchFailed) {
        throw e;
      }
      const msg = abbreviate(messageOf(e), 200);
      if (this.#lastPresenceError.get(s.id) !== msg) {
        this.#lastPresenceError.set(s.id, msg);
        events.emit(s.id, ERROR, `CI 설정 확인 실패 — CI 가 있다고 봅니다(다음 확인에서 다시): ${msg}`);
      }
      return null;
    }
  }

  /** 원격의 기준 브랜치를 받는다(N6 — 앞서간 base 로 판정하게). 실패하면 `BaseFetchFailed`: 이번 판정을 건너뛴다. */
  async #fetchBase(dir: string, base: string): Promise<void> {
    try {
      await this.#d.git.fetchBase(dir, base);
    } catch (e) {
      throw new BaseFetchFailed(`기준 브랜치 ${base} 받기 실패: ${messageOf(e)}`);
    }
  }

  /**
   * PR 단계의 작업트리. 없으면 PR 브랜치에서 다시 만든다(기준 clone 으로 물러서지 않는다). 못 만들면 예외.
   * 세션을 다시 읽어 PR 확인 상태(CI_WAIT·PR_REVIEWING·PR_FIXING·MERGE_WAIT)가 아니면 만들지 않고, 만드는 사이 끝났으면 치운다(N11) — 둘 다 `SessionLeftPrStage`.
   */
  async #prWorktree(s: IssueSession): Promise<string> {
    const { git, sessions, projects, events } = this.#d;
    const live = sessions.find(s.id);
    if (live === null || !PR_POLL_STATES.includes(live.state)) {
      throw new SessionLeftPrStage();
    }
    const dir = git.sessionDir(live.projectPath, live.issueNumber);
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    if (live.branchName === null) {
      throw new Error('PR 브랜치 이름이 없습니다');
    }
    const p = await projects.project(live.projectPath);
    events.emit(s.id, GIT, `작업트리가 없어 PR 브랜치 ${live.branchName} 에서 다시 만듭니다`);
    const made = await git.prepareFromBranch(p.path, p.httpUrl, live.branchName, live.issueNumber);
    const after = sessions.find(s.id);
    if (after === null || !PR_POLL_STATES.includes(after.state)) {
      await this.#cleanup(live); // 그 사이 중단·병합으로 끝났다 — 다시 만든 작업트리를 남기지 않는다
      throw new SessionLeftPrStage();
    }
    return made;
  }

  /** 실패한 체크의 로그 끝(Actions 작업만, 앞 세 개). */
  async #failureInfo(s: IssueSession, failed: readonly RollupCheck[]): Promise<NonNullable<CiDetail['failure']>> {
    const logs: { name: string; tail: string | null; url: string | null }[] = [];
    let fetched = 0;
    for (const c of failed.slice(0, 10)) {
      const actions = c.kind === 'run' && c.runId !== null && (c.url ?? '').includes('/actions/');
      if (actions && fetched < MAX_FAILURE_LOGS) {
        fetched++;
        logs.push({ name: c.name, tail: await this.#d.github.jobLogTail(s.projectPath, c.runId!, LOG_TAIL_LINES), url: c.url });
      } else {
        logs.push({ name: c.name, tail: null, url: c.url });
      }
    }
    return { names: failed.map((c) => c.name), logs };
  }

  /**
   * 판정이 예외로 끝났다(I4): 활동 로그에 한 번 남기고, CI_WAIT 면 사람에게 넘긴다 — 같은 오류로 1분마다 CI_WAIT 에 머물지 않게.
   * 기준 브랜치 받기 실패(N6)만은 이번 판정을 건너뛰고 다음 확인에서 다시 하되, CI 상한을 넘게 이어지면 사람에게.
   */
  #judgeFailed(s: IssueSession, e: unknown): PrOutcome {
    const fetch = e instanceof BaseFetchFailed;
    const msg = abbreviate(messageOf(e), 200);
    if (this.#lastJudgeError.get(s.id) !== msg) {
      this.#lastJudgeError.set(s.id, msg);
      this.#d.events.emit(
        s.id,
        ERROR,
        fetch ? `기준 브랜치를 받지 못해 이번 판정을 건너뜀(다음 확인에서 다시): ${msg}` : `PR 확인 중 오류: ${msg}`,
        errorText(e),
      );
    }
    const stay: PrOutcome = { kind: 'stay', ciState: s.ciState, detail: null };
    if (s.state !== CI_WAIT) {
      return stay;
    }
    if (fetch && this.#now() - (s.ciSince?.getTime() ?? this.#now()) <= this.#d.automation.ciTimeoutMin() * 60_000) {
      return stay;
    }
    return { kind: 'wait', reason: reasonCheckError(msg), ciState: s.ciState ?? 'pending', detail: null };
  }

  /** 판정을 쓴다 — await 없는 한 구간. 확인하는 사이 상태·head 가 바뀌었으면 버린다. */
  #apply(id: number, expectState: string, expectHead: string | null, o: PrOutcome): void {
    const { sessions, events } = this.#d;
    const s = sessions.find(id);
    if (s === null || s.state !== expectState || s.headSha !== expectHead) {
      events.emit(id, INFO, `PR 확인 결과 버림 — 확인하는 사이 상태가 바뀜(${expectState} → ${s?.state ?? '없음'})`);
      return;
    }
    switch (o.kind) {
      case 'ended':
        this.#githubEnded(s, o);
        return;
      case 'foreign':
        events.emit(id, REMOTE, `다른 커밋이 PR 에 들어옴: ${shortSha(o.head)}`);
        if (s.state === PR_REVIEWING) {
          this.#killReview(id, '다른 커밋이 들어와'); // 앞 head 의 리뷰는 버린다 — `#prReview` 가 상태를 보고 물러난다
        }
        s.headSha = o.head; // 푸시 목록(pushed_shas)에는 넣지 않는다 — 봇이 올린 것만 적는다
        s.ciState = null;
        s.ciSince = new Date(this.#now());
        this.#setDetail(s, o.detail);
        if (s.state === MERGE_WAIT) {
          // 같은 상태로 다시 — 대기 세대를 올려 앞 버튼(앞 SHA)을 무효로 하고 새 head 로 다시 알린다. 새로 묻는 것이니 기다린 시간도 새로(N9)
          s.waitReason = reasonForeign(o.head);
          s.mergeWaitSince = new Date(this.#now());
          this.#transition(s, MERGE_WAIT);
          this.#announceMergeWait(s);
        } else {
          this.#toMergeWait(s, reasonForeign(o.head));
        }
        return;
      case 'botHead':
        events.emit(id, REMOTE, `봇이 올린 커밋 ${shortSha(o.head)} 이(가) PR head — head 를 옮기고 CI 를 처음부터 봅니다`);
        this.#rerunAfterPass.delete(id);
        s.headSha = o.head;
        s.ciState = 'pending';
        s.ciSince = new Date(this.#now());
        if (s.state === MERGE_WAIT) {
          // CI_WAIT 로 돌아가지 않는다(사람이 불려 와 있다) — 같은 상태로 다시 들어가 대기 세대를 올려 앞 head 의 버튼을 무효로 하고
          // 새 head 로 다시 알린다. 까닭은 CI 까닭이라 다음 확인이 이 head 의 체크로 고쳐 쓴다
          this.#setDetail(s, o.detail);
          s.waitReason = reasonBotHeadMoved(o.head);
          s.mergeWaitSince = new Date(this.#now());
          this.#transition(s, MERGE_WAIT);
          this.#announceMergeWait(s);
        } else {
          s.ciDetail = null; // `#toCiWait` 와 같다 — 다음 확인이 이 head 의 CI 를 처음부터
          s.waitReason = null;
          sessions.update(s);
        }
        return;
      case 'wait':
        s.ciState = o.ciState;
        if (o.detail !== null) {
          this.#setDetail(s, o.detail);
        }
        this.#toMergeWait(s, o.reason);
        return;
      case 'fix': {
        const changed = s.ciState !== o.ciState;
        s.ciState = o.ciState;
        if (this.#setDetail(s, o.detail) || changed) {
          sessions.update(s);
        }
        if (changed) {
          events.emit(id, INFO, `CI 실패(${(o.detail.failure?.names ?? []).join(', ') || '검사 명령'}) — 수정 차례를 기다립니다`);
        }
        this.#startNextIfIdle();
        return;
      }
      case 'review': {
        // `fix` 와 같은 틀: 통과 상태로 CI_WAIT 에 머물고(바뀐 것이 있을 때만 쓴다) 칸이 나면 `#startNextIfIdle` 이 리뷰로 집는다
        const changed = s.ciState !== o.ciState;
        s.ciState = o.ciState;
        if (this.#setDetail(s, o.detail) || changed) {
          sessions.update(s);
        }
        if (changed) {
          events.emit(id, INFO, `${o.ciState === 'local_success' ? '검사 명령' : 'CI'} 통과 — 리뷰 차례를 기다립니다`);
        }
        this.#startNextIfIdle();
        return;
      }
      case 'stay': {
        const was = s.ciState;
        const changed = o.ciState !== was;
        s.ciState = o.ciState;
        if (s.state === MERGE_WAIT && was === 'success' && o.ciState === 'pending') {
          this.#rerunAfterPass.set(id, s.headSha); // 통과였던 CI 가 다시 돈다 — 실패로 끝나면 통과 → 실패로 본다(`#mergeWaitCi`)
        } else if (o.ciState !== 'pending') {
          this.#rerunAfterPass.delete(id);
        }
        const detailChanged = o.detail !== null && this.#setDetail(s, o.detail);
        if (o.flip !== undefined && s.state === MERGE_WAIT) {
          events.emit(id, REMOTE, `병합 대기 중 CI 결과가 바뀜: ${s.waitReason ?? ''} → ${o.flip.reason}`);
          s.waitReason = o.flip.reason;
          if (o.flip.notify) {
            // 같은 상태로 다시 — 대기 세대를 올려 앞 판정(「CI 통과」)을 보고 누른 버튼·확인 카드를 무효로 하고 바뀐 결과로 다시 알린다.
            // 기다린 시간(merge_wait_since)은 그대로 둔다. 뒤집힐 때 한 번만 온다(같은 결과면 `#mergeWaitCi` 가 flip 을 주지 않는다)
            this.#transition(s, MERGE_WAIT);
            this.#announceMergeWait(s);
          } else {
            sessions.update(s);
          }
          return;
        }
        if (o.alert !== undefined && s.state === MERGE_WAIT) {
          // 까닭은 그대로 — 같은 상태로 다시 들어가 대기 세대를 올리고(앞 알림의 버튼·확인 카드 무효) 실패를 둘째 줄에 실어 한 번 알린다.
          // 기다린 시간(merge_wait_since)은 그대로. 표시가 실패로 바뀌었으니 다음 확인은 `alert` 를 주지 않는다(뒤집힐 때 한 번)
          events.emit(
            id,
            REMOTE,
            `병합 대기 중 CI 가 실패로 바뀜(${was ?? '없음'} → ${o.ciState ?? '없음'}) — 까닭은 그대로 두고 다시 알림: ${s.waitReason ?? ''}`,
          );
          this.#transition(s, MERGE_WAIT);
          this.#announceMergeWait(s, o.alert);
          return;
        }
        if (changed && s.state === MERGE_WAIT) {
          events.emit(id, INFO, `병합 대기의 CI 표시를 지금 체크로 고침: ${was ?? '없음'} → ${o.ciState ?? '없음'}`);
        }
        if (detailChanged || changed) {
          sessions.update(s); // 바뀌었을 때만 쓴다 — updated_at 이 1분마다 바뀌지 않게
        }
        return;
      }
    }
  }

  /** ci_detail 을 글로 비교해 바뀌었으면 넣고 true(저장은 부르는 쪽이). */
  #setDetail(s: IssueSession, detail: CiDetail): boolean {
    const text = JSON.stringify(detail);
    if (text === s.ciDetail) {
      return false;
    }
    s.ciDetail = text;
    return true;
  }

  /**
   * 사람 판단으로: 까닭을 남기고, 사람이 불려 온 세션으로 표시하고, 대기 세대를 올려 알린다. 칸이 비므로 다음 건.
   * `next: false` — 칸 고르기(`#startNextIfIdle`) 안·기동 정리 안에서 부를 때(되부름·칸 넘침 방지).
   * 병합 대기에 들어가는 길은 이것과 `#apply` 의 다른 커밋 재진입뿐이다 — 들어간 시각을 따로 잴 때(N9) 이 두 곳에 건다.
   */
  #toMergeWait(s: IssueSession, reason: string, options: { readonly next?: boolean } = {}): void {
    s.waitReason = reason;
    s.mergeManual = true;
    s.mergeWaitSince = new Date(this.#now()); // 묶음 재촉의 기다린 시간(N9) — updated_at 은 10분 확인이 바꾼다
    this.#rerunAfterPass.delete(s.id); // 새로 알린다 — 「통과였다가 다시 도는 중」은 이 알림 뒤의 일만 센다
    this.#transition(s, MERGE_WAIT);
    this.#announceMergeWait(s);
    if (options.next !== false) {
      this.#startNextIfIdle();
    }
  }

  /** 병합 대기 알림. `note`: 첫 줄 아래에 싣는 덧붙임(까닭은 그대로인데 다시 알리는 이유). */
  #announceMergeWait(s: IssueSession, note: string | null = null): void {
    const detail = parseCiDetail(s.ciDetail);
    const mergeState = detail !== null && detail.headSha === s.headSha ? detail.mergeState : null; // 다른 head 의 값은 쓰지 않는다(I2)
    // 이 head 의 관문 평가를 까닭이 통과 계열일 때만 싣는다 — CI 가 늦게 실패해 다시 알릴 때 「자동이었다면 병합」이 함께 나가지 않게
    const evaluated = parseMergeGate(s.mergeGate);
    const gate = evaluated !== null && evaluated.headSha === s.headSha && isPassedReason(s.waitReason) ? evaluated : null;
    this.#notifyWait(
      s,
      PFX +
        mergeWaitText({
          ref: sessionRef(s),
          title: s.issueTitle,
          reason: s.waitReason ?? '',
          prUrl: s.prUrl,
          headSha: s.headSha,
          base: s.baseBranch,
          mergeState,
          ci: ciLine(detail, s.headSha),
          note,
          gate: gate === null ? null : gateLines(gate), // 둘째 줄부터(첫 줄은 수준을 정한다)
          port: this.#d.port,
          sessionId: s.id,
        }),
      { sha: s.headSha, base: s.baseBranch, blocked: mergeState === 'BLOCKED' },
    );
  }

  /**
   * GitHub 에서 PR 이 끝났다(병합·닫힘): 상태를 **동기로** 바꾼 뒤 끝맺음(이슈 닫기·브랜치·작업트리)을 돌린다.
   * 그 세션의 작업이 지금 돌고 있으면(방금 끝낸 수정 세션) 그 뒤에 잇고, 아니면 바로 — 칸을 기다리며 줄 선 답변·수정 뒤에 밀리지 않는다(N4).
   * 줄 서 있던 작업은 차례가 오면 상태가 바뀐 것을 보고 물러난다.
   */
  #githubEnded(s: IssueSession, o: Extract<PrOutcome, { kind: 'ended' }>): void {
    const { events, agent, notifier } = this.#d;
    const id = s.id;
    const from = s.state;
    this.#forgetPrChecks(id);
    if (from === PR_FIXING && s.claudeSessionId !== null && agent.kill(s.claudeSessionId)) {
      events.emit(id, INFO, 'GitHub 에서 PR 이 끝나 돌던 수정 세션을 종료');
    }
    if (from === PR_REVIEWING) {
      this.#killReview(id, 'GitHub 에서 PR 이 끝나');
    }
    const settle = (task: () => Promise<void>): void =>
      this.#queue.isBusy(id) ? this.#queue.submitFor(id, task, { slot: false }) : this.#queue.submit(task);
    if (!o.merged) {
      s.lastError = 'PR 이 병합 없이 닫힘';
      events.emit(id, REMOTE, 'PR 이 GitHub 에서 병합 없이 닫힘');
      this.#transition(s, ABORTED);
      settle(async () => {
        await this.#cleanup(s);
        notifier.sendSelf(`${PFX}중단됨 ${sessionRef(s)} (PR 이 병합 없이 닫힘). 브랜치는 남겼습니다. 다시 시작: 이슈 ${sessionRef(s)}`);
        this.#startNextIfIdle();
      });
      return;
    }
    const kind = this.#mergeKindOf(s, from, o.head, o.mergedAt ?? null);
    events.emit(id, REMOTE, `GitHub 에서 병합됨${kind === 'unexpected' ? ' — 봇이 부르지 않은 병합' : ''} (${shortSha(o.mergeSha)})`);
    this.#transition(s, MERGING);
    settle(() => this.#afterMerge(id, o.mergeSha, kind, from));
  }

  /**
   * GitHub 에서 병합된 PR 을 누가 병합했나: 그 head 로 병합을 시도했으면(응답을 못 받았거나 재시작 — N2) 시도한 쪽(사람의 버튼·자동 병합),
   * 아니면 병합 대기 중이면 사람이 GitHub 에서, 그 밖(CI_WAIT·PR_REVIEWING·PR_FIXING)이면 봇이 부르지 않은 병합.
   * 이미 적어 둔 판정이 있으면(끝맺다가 재기동으로 끊겼다) 그것을 쓴다 — 되돌아온 병합 대기에서 다시 정하면 `unexpected` 가 `human_github` 로 덮인다.
   */
  #mergeKindOf(s: IssueSession, from: string, head: string | null, mergedAt: Date | null = null): MergeKind {
    const written = MERGE_KINDS.find((k) => k === s.mergeKind);
    if (written !== undefined) {
      return written;
    }
    const other: MergeKind = from === MERGE_WAIT ? 'human_github' : 'unexpected';
    if (s.mergeAttemptSha !== null && head === s.mergeAttemptSha) {
      // 시도한 쪽(3.7.0): 자동 병합이 시도한 head 면 자동 병합. NULL(옛 행)은 사람의 버튼으로 읽는다
      if (s.mergeAttemptKind !== 'auto') {
        return 'human_button';
      }
      // 응답을 받지 못한 자동 병합의 head 를 한참 뒤에 누가 병합했으면 그 시도가 아니다 — 그동안 사람이 GitHub 에서 같은 head 로 병합했다
      // (PR #33 리뷰: 사람의 병합을 자동 병합으로 적으면 하루 상한·알림·통계가 틀린다). 병합 시각을 모르면 시도의 병합으로 본다
      const late =
        mergedAt !== null && s.mergeAttemptAt !== null && mergedAt.getTime() - s.mergeAttemptAt.getTime() > AUTO_ATTEMPT_WINDOW_MS;
      return late ? other : 'auto';
    }
    return other;
  }

  /** 병합 뒤: 이슈 코멘트·닫기 → 브랜치 지우기 → 작업트리 → DONE → 알림. 바깥 호출이 실패해도 DONE 으로 간다. 사람 병합(S12)도 이것을 부른다. */
  async #afterMerge(id: number, mergeSha: string | null, kind: MergeKind, from: string): Promise<void> {
    const { sessions, events, github, notifier, projects } = this.#d;
    const s = sessions.find(id);
    if (s === null || s.state !== MERGING) {
      return;
    }
    const base = prBaseOf(s) || '?';
    // 끝맺다가 끊긴 세션(재기동 → 병합 대기 → 다음 확인이 다시 여기로): 적어 둔 판정·시각을 두고, 코멘트를 한 번 더 달지 않는다.
    // 닫기·브랜치·작업트리 정리는 다시 해도 같다
    const resumed = MERGE_KINDS.find((k) => k === s.mergeKind);
    let pauseNote = '';
    if (resumed !== undefined) {
      kind = resumed;
      events.emit(id, INFO, '병합 뒤 정리를 이어 갑니다(앞에서 끊김) — 이슈 코멘트는 다시 달지 않습니다');
    } else {
      s.mergedAt = new Date(this.#now());
      s.mergeSha = mergeSha;
      s.mergeKind = kind;
      sessions.update(s);
      if (kind === 'unexpected') {
        pauseNote = this.#pauseAfterUnexpected(s); // `merge_kind` 를 처음 unexpected 로 적는 이 자리 한 곳(재진입은 다시 걸지 않는다)
      }
      try {
        // 이슈는 PR 이 세션의 기준 브랜치에 병합되면 닫는다 — 닫는 낱말은 기본 브랜치 병합에서만 먹으므로 봇이 닫는다
        await github.comment(
          s.projectPath,
          s.issueNumber,
          `:robot: \`${base}\` 에 병합됨 (#${s.prNumber}, ${shortSha(mergeSha)})\n\n_${this.#agentName()} 이슈 에이전트_`,
        );
      } catch (e) {
        events.emit(id, ERROR, `이슈 코멘트 실패: ${abbreviate(messageOf(e), 200)}`);
      }
    }
    try {
      await github.closeIssue(s.projectPath, s.issueNumber);
      events.emit(id, REMOTE, `이슈 #${s.issueNumber} 닫음`);
    } catch (e) {
      events.emit(id, ERROR, `이슈 닫기 실패: ${abbreviate(messageOf(e), 200)}`);
    }
    if (this.#d.automation.deleteBranch() && s.branchName !== null) {
      const opts = await github.mergeOptions(s.projectPath).catch(() => null);
      if (opts?.deleteBranchOnMerge === true) {
        events.emit(id, INFO, `저장소 설정(병합 뒤 브랜치 자동 삭제)이 ${s.branchName} 을(를) 지웁니다`);
      } else {
        try {
          const gone = await github.deleteBranch(s.projectPath, s.branchName);
          events.emit(id, REMOTE, gone ? `브랜치 ${s.branchName} 지움` : `브랜치 ${s.branchName} 이(가) 이미 없음`);
        } catch (e) {
          events.emit(id, ERROR, `브랜치 지우기 실패: ${abbreviate(messageOf(e), 200)}`);
        }
      }
    }
    await this.#cleanup(s);
    const cur = sessions.find(id) ?? s;
    this.#transition(cur, DONE);
    // 병합 호출 중·정리 중(MERGING)에 온 중단은 적용할 것이 없다 — DONE 뒤에는 중단 요청을 받지 않으니 여기서 지우면 표시가 남지 않는다
    if (this.#abortRequested.delete(id)) {
      events.emit(id, INFO, '중단 요청이 늦어 이미 병합됨 — 병합 뒤 정리를 마쳤습니다'); // 정한 것 (ah)
    }
    let note = '';
    try {
      const dev = await projects.devBranch(s.projectPath);
      if (base !== dev) {
        note = `\n${base} 에 들어간 수정입니다 — 개발 브랜치(${dev})에도 반영이 필요한지 확인하세요.`;
      }
    } catch {
      // 안내만 빠진다
    }
    notifier.sendSelf(
      kind === 'unexpected'
        ? `${PFX}예상하지 못한 병합 ${sessionRef(s)} — 봇이 부르지 않은 병합(${resumed !== undefined ? '재기동 전에 확인' : `${from} 중`}). 이슈·브랜치·작업트리를 정리했습니다. PR: ${s.prUrl ?? ''}${pauseNote}`
        : `${PFX}완료 ${sessionRef(s)} ${kind === 'auto' ? '자동 병합' : '병합'} → ${base} (${shortSha(mergeSha)}) — ${s.issueTitle}\nPR: ${s.prUrl ?? ''}${note}`,
    );
    this.#startNextIfIdle();
  }

  /**
   * 예상하지 못한 병합(봇이 부르지 않았는데 병합됨, 계획 9-5): 자동 병합 모드가 on 이면 이 저장소의 자동 병합을 멈추고(같은 저장소는 한 항목),
   * off·observe 면 멈추지 않는다(경고 알림만). 돌려주는 값: 알림 끝에 붙일 줄(없으면 빈 글).
   */
  #pauseAfterUnexpected(s: IssueSession): string {
    const { automation, events } = this.#d;
    if (automation.autoMerge() !== 'on') {
      return '';
    }
    const added = automation.pauseMerge(
      s.projectPath,
      `예상하지 못한 병합 ${sessionRef(s)} — 봇이 부르지 않았는데 병합됨`,
      new Date(this.#now()),
    );
    events.emit(
      s.id,
      INFO,
      added
        ? `이 저장소(${s.projectPath})의 자동 병합을 멈춤`
        : `이 저장소(${s.projectPath})의 자동 병합은 이미 멈춰 있음(또는 멈춘 목록을 읽지 못함)`,
    );
    return added
      ? `\n⚠️ 이 저장소의 자동 병합을 멈췄습니다 — 사람이 직접 병합했다면 설정 → 이슈 자동화에서 다시 켜면 됩니다.`
      : `\n⚠️ 이 저장소의 자동 병합은 멈춰 있습니다(설정 → 이슈 자동화).`;
  }

  // ---------------------------------------------------------------- 병합 대기의 답 · 사람의 병합

  /**
   * 병합 대기의 답(§1-4). 상태·diff·중단은 `#handleReply` 가 앞에서 처리했다.
   * - 「병합」: 글로 왔으면(`mergeSha` null) 지금 head 를 실은 확인 카드부터(N1), 확인 버튼·화면 버튼이면 실어 온 head 로 병합.
   * - 「진행」·「검증」(`피드백:` 없이): 병합·검증으로 읽지 않고 안내만(정한 것 (ak) — 병합 대기의 CI 는 GitHub 이 돌린다).
   * - 그 밖: 피드백 → PR_FIXING(사람이 부른 수정 — 자동 회차를 세지 않는다). Claude 는 작업 줄 자리를 기다린다(정한 것 (g)).
   */
  async #mergeWaitReply(s: IssueSession, raw: string, key: string, feedback: boolean, mergeSha: string | null): Promise<void> {
    const { events } = this.#d;
    const id = s.id;
    if (!feedback && MERGE.has(key)) {
      if (mergeSha === null) {
        this.#askMergeConfirm(s);
      } else {
        await this.#mergeGuarded(s, mergeSha);
      }
      return;
    }
    if (!feedback && isApproveOrVerify(raw)) {
      this.#refuseInMergeWait(s, raw); // 받는 곳(`deliverReply`·`injectReply`)이 먼저 거른다 — 여기까지 온 것도 같은 안내로
      return;
    }
    s.feedbackRounds += 1;
    s.waitReason = null;
    this.#transition(s, PR_FIXING);
    events.emit(id, INFO, '병합 대기 피드백 — 같은 수정 세션이 고쳐 PR 에 커밋을 더합니다(작업 줄 자리를 기다림)');
    this.#queue.submitFor(id, () => this.#prFix(id, { kind: 'human', feedback: raw }));
  }

  /**
   * 병합 대기에 온 「진행」·「검증」(정한 것 (ak)): 병합·검증으로 읽지 않고 안내만 한다.
   * 화면에서는 「병합」을 적어도 받지 않으니(버튼만) 메신저의 답 꼴과 화면의 버튼을 함께 적는다.
   */
  #refuseInMergeWait(s: IssueSession, raw: string): void {
    const ref = sessionRef(s);
    this.#d.events.emit(s.id, INFO, `병합 대기 답변 — 병합·피드백이 아니라 적용하지 않음: ${abbreviate(raw, 80)}`);
    this.#d.notifier.sendSelf(
      `${PFX}${ref} 는 병합 대기입니다 — 「${abbreviate(raw, 20)}」은 병합으로 읽지 않습니다. ` +
        `병합하려면 메신저에서 「병합 ${ref}」(화면에서는 「병합」 버튼), 고치게 하려면 「${ref} 피드백: …」.`,
    );
  }

  /** 메신저 글 「병합」(N1): 바로 병합하지 않고 지금 head 를 실은 확인 카드를 보낸다 — 카드의 [병합]이 그 head 그대로일 때만 병합한다. */
  #askMergeConfirm(s: IssueSession): void {
    const base = prBaseOf(s);
    this.#d.events.emit(s.id, INFO, `「병합」 — 확인 카드를 보냄(head ${shortSha(s.headSha)})`);
    this.#d.notifier.sendConfirm(
      `${PFX}「${sessionRef(s)}」 ${shortSha(s.headSha)} 를 ${base} 에 병합할까요?\n[병합]을 누르면 이 head 그대로일 때만 병합합니다. 화면: ${this.#dashboardUrl(s)}`,
      { sessionId: s.id, ref: sessionRef(s), state: s.state, generation: this.#waitGeneration(s.id), sha: s.headSha, base },
    );
  }

  /**
   * 사람의 병합을 감싼다: 예상하지 못한 예외로 MERGING 에 남지 않게 사람에게(병합 호출이 나갔는지 모르니 시도 기록은 둔다 — 다음 확인이 본다).
   * 어떻게 끝나든 중단 표시를 지운다(N5) — 남은 표시가 다음 피드백 수정을 「중단됨」으로 읽게 하지 않게.
   */
  async #mergeGuarded(s: IssueSession, sha: string): Promise<void> {
    const { events, sessions } = this.#d;
    const id = s.id;
    try {
      await this.#humanMerge(s, sha);
    } catch (e) {
      events.emit(id, ERROR, `병합 처리 오류: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      const cur = sessions.find(id);
      if (cur !== null && cur.state === MERGING) {
        if (this.#abortRequested.has(id)) {
          this.#abortNotApplied(cur); // 병합 호출이 나갔는지 모른다 — 닫으면 병합된 PR 을 놓친다
        }
        this.#toMergeWait(cur, reasonMergeError(messageOf(e)));
      }
    } finally {
      this.#abortRequested.delete(id);
    }
  }

  /**
   * 사람의 병합(§5 「병합」): 확인한 head 가 지금 head 일 때만, 그 SHA 로 병합 API 를 부른다 — 그 사이 들어온 커밋이 있으면 GitHub 이 409 로 거부한다.
   * 결과: 병합됨 → 끝맺음(human_button) / 실패인데 다시 읽으니 병합돼 있음 → 병합된 head 가 시도한 SHA 면 같음, 아니면 GitHub 에서의 병합 / 409 → CI 를 다시 본다 / 응답 모름 → CI 를 다시 보고
   * 시도 기록을 둔다(N2 — 다음 확인이 그 head 로 병합된 것을 보면 human_button) / 405·422·403·그 밖 → 까닭과 함께 병합 대기(N3).
   * Claude 를 쓰지 않으므로 사용량 한도와 상관없이 돈다(정한 것 (u)).
   */
  async #humanMerge(s: IssueSession, sha: string): Promise<void> {
    const { github, events, notifier, projects } = this.#d;
    const id = s.id;
    if (s.headSha === null || sha !== s.headSha || s.prNumber === null) {
      const seen = shortSha(sha) || '없음';
      events.emit(id, INFO, `병합하지 않음 — 확인한 head(${seen})가 지금 head(${shortSha(s.headSha)})와 다름`);
      notifier.sendSelf(
        `${PFX}⚠️ 병합하지 않았습니다 ${sessionRef(s)} — 확인하신 head(${seen})가 지금 PR head(${shortSha(s.headSha)})와 다릅니다. ` +
          '최근 병합 대기 알림을 보고 다시 답해 주세요.',
      );
      return;
    }
    this.#transition(s, MERGING);
    const method = pickMethod(projects.mergeMethod(s.projectPath), await github.mergeOptions(s.projectPath).catch(() => null));
    await this.#mergeCore(id, sha, { kind: 'human', from: MERGE_WAIT, method });
  }

  /**
   * 병합 몸통(사람·자동이 함께 쓴다 — 계획 9-5). 부르기 전에 세션은 MERGING 이다(자동 병합은 시도 기록도 이미 적었다).
   * 다시 읽어 중단이면 보내지 않음 → (자동이면 모드 on·자동화·멈춤을 한 번 더) → 시도 기록 → 병합 요청 → 결과로 나눈다.
   * 실패 뒤 다시 읽어 병합돼 있으면 `#mergeKindOf`(시도한 head 면 시도한 쪽, 아니면 출발 상태로 — 자동이면 PR_REVIEWING 이라 unexpected).
   * 사람의 409·결과 모름은 CI 를 다시 보고, 자동 병합의 실패는 늘 사람에게(병합 대기 — CI 확인으로 돌려 다시 병합하지 않는다).
   */
  async #mergeCore(id: number, sha: string, req: MergeRequest): Promise<void> {
    const { github, events, notifier, sessions } = this.#d;
    const auto = req.kind === 'auto';
    const method = req.method;
    let cur = sessions.find(id);
    if (cur === null || cur.state !== MERGING || cur.prNumber === null) {
      return;
    }
    const number = cur.prNumber;
    const base = prBaseOf(cur);
    if (!auto && cur.mergeAttemptKind === 'auto' && cur.mergeAttemptSha !== null) {
      // 응답을 받지 못한 자동 병합의 시도 기록이 남아 있다(PR #33 리뷰): GitHub 이 그 요청을 늦게 끝냈을 수 있다. 사람의 요청을 보내기 전에
      // 한 번 읽어 이미 병합돼 있으면 보내지 않고 그 병합으로 끝맺는다 — 시도 기록을 사람 것으로 덮은 뒤 405 를 받으면 자동 병합이
      // 사람의 버튼으로 적히고 하루 상한에서 빠진다. 읽지 못하면 평소대로 보낸다(병합돼 있으면 GitHub 이 거부하고 아래에서 다시 읽는다)
      const st = await github.pullStatus(cur.projectPath, number).catch(() => null);
      cur = sessions.find(id);
      if (cur === null || cur.state !== MERGING) {
        return;
      }
      if (st?.merged === true) {
        events.emit(id, REMOTE, `병합 요청 전에 읽어 보니 이미 병합됨 (${shortSha(st.mergeCommitSha)}) — 요청을 보내지 않습니다`);
        await this.#afterMerge(id, st.mergeCommitSha, this.#mergeKindOf(cur, req.from, st.headRefOid, st.mergedAt ?? null), req.from);
        return;
      }
    }
    if (this.#abortRequested.delete(id)) {
      // 병합 방식을 읽는 사이 온 중단(I3): 병합 요청을 보내기 전이니 병합하지 않고 닫는다
      events.emit(id, INFO, '중단 요청 — 병합 요청을 보내기 전이라 병합하지 않습니다');
      clearAttempt(cur);
      await this.#abortPr(cur, '사용자 요청');
      return;
    }
    if (auto) {
      // 병합 요청 바로 앞(Q5-6): 관문 뒤에 모드·자동화를 껐거나 이 저장소를 멈췄으면 보내지 않는다
      const changed = this.#autoMergeWithdrawn(cur);
      if (changed !== null) {
        events.emit(id, INFO, `자동 병합 요청을 보내지 않음 — ${changed}`);
        clearAttempt(cur);
        this.#toMergeWait(cur, reasonGateHeld(['설정이 바뀜'], req.local === true));
        return;
      }
    } else {
      // 시도한 SHA·시각을 먼저 남긴다(N2): 응답을 못 받거나 재시작해도 그 head 로 병합된 것을 보면 이 버튼의 병합으로 적는다
      cur.mergeAttemptSha = sha;
      cur.mergeAttemptAt = new Date(this.#now());
      cur.mergeAttemptKind = 'human';
      sessions.update(cur);
    }
    events.emit(id, REMOTE, `${auto ? '자동 병합' : '병합'} 요청 PR #${number} head ${shortSha(sha)} → ${base} (${method})`);
    const out = await github.mergePullRequest(cur.projectPath, number, sha, method); // 예외를 던지지 않는다(응답 코드로 나눈다)
    if (out.merged) {
      await this.#afterMerge(id, out.sha, auto ? 'auto' : 'human_button', req.from);
      return;
    }
    events.emit(id, ERROR, `${auto ? '자동 병합' : '병합'} 실패(${out.status} ${out.kind}): ${abbreviate(out.message, 300)}`);
    // 응답을 못 받았거나 그 사이 GitHub 에서 병합됐을 수 있다 — 정말 병합되지 않았는지 다시 읽는다
    const st = await github.pullStatus(cur.projectPath, number).catch(() => null);
    if (st?.merged === true) {
      // 병합된 head 가 시도한 SHA 일 때만 이 시도의 병합이다 — 그 사이 들어온 커밋째 GitHub 에서 병합됐으면(409 뒤) 본 head 가 아니다
      await this.#afterMerge(id, st.mergeCommitSha, this.#mergeKindOf(cur, req.from, st.headRefOid, st.mergedAt ?? null), req.from);
      return;
    }
    cur = sessions.find(id);
    if (cur === null || cur.state !== MERGING) {
      return;
    }
    // 병합 호출 중에 온 중단(정한 것 (ah)): 병합되지 않은 것이 확실할 때만 닫는다 — GitHub 이 거부했을 때다.
    // 응답을 못 받았으면(UNKNOWN) 다시 읽어 「아직 병합 전」이어도 닫지 않는다: GitHub 이 요청을 받아 늦게 병합을 끝낼 수 있고,
    // 닫으면 끝난 세션이라 병합된 PR 을 더 보지 않는다(이슈가 열린 채 남고 시도 기록도 사라진다)
    if (this.#abortRequested.delete(id)) {
      if (out.kind !== 'UNKNOWN') {
        clearAttempt(cur);
        await this.#abortPr(cur, '사용자 요청');
        return;
      }
      this.#abortNotApplied(cur);
    }
    if (auto) {
      // 자동 병합의 실패는 사람에게. 결과를 모르면 시도 기록을 둔다 — 다음 확인이 그 head 로 병합된 것을 보면 자동 병합으로 적는다
      if (out.kind === 'UNKNOWN') {
        this.#toMergeWait(cur, REASON_AUTO_MERGE_UNKNOWN);
        return;
      }
      clearAttempt(cur); // GitHub 이 거부했다 — 이 시도로는 병합되지 않는다
      this.#toMergeWait(cur, out.kind === 'HEAD_CHANGED' ? REASON_AUTO_MERGE_HEAD : reasonAutoMergeFailed(out.status, out.message));
      return;
    }
    if (out.kind === 'UNKNOWN' || out.kind === 'HEAD_CHANGED') {
      // head 가 바뀌었거나 결과를 모른다: CI 를 다시 본다 — 새 커밋이면 다음 확인이 「다른 커밋」으로 다시 묻고, 병합돼 있으면 끝맺는다.
      // 결과를 모르는 채 같은 head 면 시도 기록이 남아 있어, CI 가 통과·실패 어느 쪽이든 리뷰·자동 수정 없이 병합 대기로 돌아온다(`#mergeTried`)
      if (out.kind === 'HEAD_CHANGED') {
        clearAttempt(cur); // GitHub 이 거부했다 — 이 시도로는 병합되지 않는다
      }
      cur.ciState = 'pending';
      cur.ciSince = new Date(this.#now());
      cur.ciDetail = null;
      cur.waitReason = null;
      this.#transition(cur, CI_WAIT);
      const why =
        out.kind === 'HEAD_CHANGED' ? 'PR head 가 바뀌었습니다' : `결과를 알 수 없습니다${out.status > 0 ? `(${out.status})` : ''}`;
      notifier.sendSelf(`${PFX}⚠️ 병합하지 못함 ${sessionRef(cur)} — ${why}. CI 를 다시 확인한 뒤 병합 대기로 알립니다.`);
      this.#startNextIfIdle();
      return;
    }
    clearAttempt(cur);
    this.#toMergeWait(cur, reasonMergeFailed(out.status, out.message));
  }

  /**
   * 자동 병합 요청을 보내기 바로 앞에서 다시 보는 것(Q5-6): 모드가 on 이 아니게 됐다 · PR 뒤 자동화를 껐다(설정·세션) · 이 저장소를 멈췄다
   * (멈춘 목록이 깨졌으면 멈춘 것으로 본다). 그대로면 null, 아니면 무엇이 바뀌었는지 한 줄.
   */
  #autoMergeWithdrawn(s: IssueSession): string | null {
    const { automation } = this.#d;
    if (automation.autoMerge() !== 'on') {
      return `자동 병합 모드가 ${automation.autoMerge()} 로 바뀜`;
    }
    if (!this.prAutomationOn() || !s.prAutomation) {
      return 'PR 뒤 자동화가 꺼짐';
    }
    const paused = automation.mergePausedRead();
    if (!paused.ok) {
      return '멈춘 저장소 목록을 읽지 못함';
    }
    if (paused.list.some((p) => sameProject(p.project, s.projectPath))) {
      return '이 저장소의 자동 병합이 멈춤';
    }
    return null;
  }

  /**
   * 화면의 「병합」 버튼(§1-4·§6-4): 화면이 보여 준 head SHA 와 함께 온다. 병합 대기이고 그 SHA 가 지금 head 일 때만 받는다.
   * 작업 줄 자리를 기다리지 않는다(정한 것 (g)). 두 번 눌러도 두 번째는 `#handleReply` 가 버린다(상태·세대가 바뀜).
   */
  mergeFromPage(id: number, sha: string): ActionResult {
    if (!this.#config.enabled) {
      return { ok: false, result: '이슈 에이전트가 비활성 상태입니다.' };
    }
    const s = this.#d.sessions.find(id);
    if (s === null || s.state !== MERGE_WAIT) {
      const what = s === null ? `세션 ${id}` : `${sessionRef(s)}(지금 ${s.state})`;
      return { ok: false, result: `${what} 는 병합 대기가 아닙니다. 화면을 새로고침해 주세요.` };
    }
    if (sha !== s.headSha) {
      return {
        ok: false,
        result: `PR head 가 바뀌었습니다(보신 것 ${shortSha(sha)} → 지금 ${shortSha(s.headSha)}). 화면을 새로고침해 바뀐 내용을 확인해 주세요.`,
      };
    }
    const generation = this.#waitGeneration(id);
    log.info(`이슈 ${sessionRef(s)} 병합 요청(화면)`);
    this.#d.events.emit(id, REPLY, `화면 병합 버튼: head ${shortSha(sha)}`);
    this.#queue.submitFor(id, () => this.#handleReply(id, '병합', MERGE_WAIT, generation, null, false, sha), { slot: false });
    return { ok: true, result: `${sessionRef(s)} 병합을 시작합니다(${shortSha(sha)} → ${prBaseOf(s)}).` };
  }

  /**
   * 병합 대기 묶음 재촉(정한 것 (m)): 마지막 묶음에서 24시간이 지났고 6시간 넘게 기다린 병합 대기가 있으면 버튼 없는 알림 하나.
   * 기다린 시간은 병합 대기에 들어간 시각(`merge_wait_since`, N9)부터 잰다. 확인 대기 재촉을 껐으면(`ISSUE_WAIT_REMIND_MS=0`) 보내지 않는다.
   */
  #mergeDigest(): void {
    if (this.#config.waitRemindMs <= 0) {
      return;
    }
    const now = this.#now();
    if (now - this.#lastDigestAt < MERGE_DIGEST_MS) {
      return;
    }
    const since = (s: IssueSession): number => (s.mergeWaitSince ?? s.updatedAt).getTime();
    const old = this.#d.sessions.findInStates([MERGE_WAIT]).filter((s) => now - since(s) >= MERGE_DIGEST_MIN_WAIT_MS);
    if (old.length === 0) {
      return;
    }
    this.#lastDigestAt = now;
    const lines = old
      .slice(0, 10)
      .map((s) => `• ${sessionRef(s)} (${Math.floor((now - since(s)) / 3_600_000)}시간) ${abbreviate(s.waitReason ?? '', 60)}`);
    // 첫 줄의 「기다리고」로 알림함 수준이 wait 다
    this.#d.notifier.sendSelf(
      `${PFX}⏰ 병합 대기 ${old.length}건이 기다리고 있습니다(하루 한 번 알림)\n${lines.join('\n')}${old.length > 10 ? `\n…외 ${old.length - 10}건` : ''}` +
        `\n답변: 「병합 <대상>」 / 「<대상> 피드백: …」 / 「<대상> 중단」  (화면 http://localhost:${this.#d.port}/agent)`,
    );
  }

  // ---------------------------------------------------------------- PR 단계의 중단

  /**
   * PR 단계의 중단 요청(§5 「중단」). 돌려주는 값: 접수 결과 문구.
   * - MERGING: 표시만 — 병합 호출이 끝난 뒤 병합됐으면 DONE(「중단 요청이 늦어 이미 병합됨」), 병합되지 않은 것이 확실하면 ABORTED.
   * - 이 세션의 작업(PR 리뷰·PR 수정·답 처리)이 돌고 있음: 표시 + 돌던 Claude(수정 세션·리뷰 세션)를 끝냄 → 그 작업이 물러난 뒤 줄 선 `#abort`(자리 없이)가 닫는다.
   * - 돌고 있는 작업이 없음(CI_WAIT·MERGE_WAIT·자리를 기다리는 사람 피드백): 바로 닫는다 — 줄 선 작업·진행 중인 확인은 상태를 보고 물러난다.
   */
  async #requestAbortPr(s: IssueSession, reason: string): Promise<string> {
    const { agent, events } = this.#d;
    const id = s.id;
    if (s.state === MERGING) {
      this.#abortRequested.add(id); // #humanMerge·#afterMerge 가 결과를 보고 처리한다
      events.emit(id, INFO, '중단 요청 — 병합 호출이 끝난 뒤 결과를 보고 처리합니다');
      return `${sessionRef(s)} 는 병합 호출 중입니다. 호출이 끝나면 병합되지 않았을 때만 중단합니다.`;
    }
    if (this.#queue.isBusy(id)) {
      this.#abortRequested.add(id);
      let killed = s.claudeSessionId !== null && agent.kill(s.claudeSessionId);
      // 리뷰 세션은 수정 세션과 다른 id 다 — 이것도 끝내야 리뷰가 끝날 때까지(상한 60분) 중단이 밀리지 않는다
      const review = this.#reviewSessions.get(id);
      if (review !== undefined) {
        killed = agent.kill(review) || killed;
      }
      this.#gateWaits.get(id)?.abort(); // 자동 병합 관문의 기다림도 끊는다 — 20초까지 중단이 밀리지 않게
      if (killed) {
        events.emit(id, INFO, '중단 요청 — 실행 중인 Claude 프로세스 종료');
      }
      this.#queue.submitFor(id, () => this.#abort(id, reason), { slot: false });
      return `${sessionRef(s)} 중단 요청을 접수했습니다.${killed ? ` (실행 중이던 ${s.state === PR_REVIEWING ? '리뷰를' : '수정을'} 종료합니다)` : ''}`;
    }
    await this.#abortPr(s, reason);
    return `${sessionRef(s)} 중단 요청을 접수했습니다.`;
  }

  /**
   * PR 단계 중단: 먼저 ABORTED 로(줄 선 작업·확인 결과가 상태를 보고 물러난다) → PR 에 코멘트 → 작업트리 지움.
   * PR·브랜치는 남기고 이슈는 닫지 않는다. PR_FIXING 이었어도 원격에 맞추지 않는다(정한 것 (ai)). 바깥 호출 실패는 오류 이벤트만.
   * `s` 는 방금 읽은 세션이어야 한다(상태를 그대로 덮어쓴다).
   */
  async #abortPr(s: IssueSession, reason: string): Promise<void> {
    const { events, github, notifier } = this.#d;
    const id = s.id;
    this.#forgetPrChecks(id);
    s.lastError = reason;
    events.emit(id, INFO, `중단 (${reason}) — PR·브랜치는 남기고 작업트리를 지웁니다`);
    this.#transition(s, ABORTED);
    if (s.prNumber !== null) {
      try {
        await github.comment(
          s.projectPath,
          s.prNumber,
          `:robot: 자동 처리 중단 (${reason}) — PR·브랜치는 그대로 둡니다.\n\n_${this.#agentName()} 이슈 에이전트_`,
        );
        events.emit(id, REMOTE, `PR #${s.prNumber} 에 중단 코멘트 남김`);
      } catch (e) {
        events.emit(id, ERROR, `PR 코멘트 실패: ${abbreviate(messageOf(e), 200)}`);
      }
    }
    await this.#cleanup(s);
    notifier.sendSelf(
      `${PFX}중단됨 ${sessionRef(s)} (${reason}). PR·브랜치는 남겼습니다: ${s.prUrl ?? ''}\n다시 시작: 이슈 ${sessionRef(s)}`,
    );
    this.#startNextIfIdle();
  }

  /** 병합 호출 중에 온 중단을 적용하지 못했다(병합 결과를 모른다) — 알리고 표시는 지운다(부르는 쪽이 병합 대기·CI 확인으로 보낸다). */
  #abortNotApplied(s: IssueSession): void {
    this.#abortRequested.delete(s.id);
    this.#d.events.emit(s.id, INFO, '중단 요청 적용 안 함 — 병합 결과를 알 수 없음(병합됐을 수 있음)');
    this.#d.notifier.sendSelf(
      `${PFX}⚠️ ${sessionRef(s)} 중단 요청은 병합 결과를 알 수 없어 적용하지 않았습니다 — 병합됐는지 다음 확인이 본 뒤에 다시 중단해 주세요.`,
    );
  }

  // ---------------------------------------------------------------- PR 리뷰 (PR_REVIEWING — CI 통과 뒤, 3.6.0)

  /** 세션의 PR 리뷰 기록(최근 순, 최대 20) — 세션 상세 화면의 「리뷰」 절. */
  reviewsOf(id: number): PrReviewView[] {
    return this.#d.reviews.listFor(id).map(reviewView);
  }

  /**
   * 칸 하나를 받아 PR 리뷰를 시작한다(await 없음 — `#claimPrFix` 와 같은 틀). 그 사이 자동화·리뷰를 껐거나 이 head 를 이미 리뷰했거나
   * 사람이 이 head 의 병합을 시도했으면(`#passWithoutReview`) 사람에게 넘기고 false. 칸 고르기 안에서 불리므로 `#toMergeWait` 가 다음 건을 다시 고르지 않게 한다.
   * `s` 는 방금 읽은 CI_WAIT 세션이어야 한다.
   */
  #claimPrReview(s: IssueSession): boolean {
    const settled = this.#passWithoutReview(s, s.ciState);
    if (settled !== null) {
      this.#toMergeWait(s, settled, { next: false });
      return false;
    }
    s.waitReason = null;
    this.#transition(s, PR_REVIEWING);
    return true;
  }

  /** PR_REVIEWING 그대로이고 중단 표시가 없으면 DB 의 최신 세션, 아니면 null — 중단·GitHub 쪽 끝맺음·남의 커밋이 상태를 가져갔다. */
  #stillReviewing(id: number): IssueSession | null {
    if (this.#abortRequested.has(id)) {
      return null;
    }
    const s = this.#d.sessions.find(id);
    return s !== null && s.state === PR_REVIEWING ? s : null;
  }

  /** PR_REVIEWING 이 그대로일 때만 사람에게(MERGE_WAIT). */
  #reviewToWait(id: number, reason: string): void {
    const s = this.#stillReviewing(id);
    if (s === null) {
      return;
    }
    this.#d.events.emit(id, INFO, `PR 리뷰 끝 → 병합 대기: ${abbreviate(reason, 200)}`);
    this.#toMergeWait(s, reason);
  }

  /** 돌고 있는 리뷰 세션을 끝낸다(없으면 아무 일도 없다). */
  #killReview(id: number, why: string): void {
    this.#gateWaits.get(id)?.abort(); // 관문이 UNKNOWN 을 다시 읽으려고 기다리는 중이면 끊는다(깨어나 상태를 보고 물러난다)
    const review = this.#reviewSessions.get(id);
    if (review !== undefined && this.#d.agent.kill(review)) {
      this.#d.events.emit(id, INFO, `${why} 돌던 리뷰 세션을 종료`);
    }
  }

  /**
   * PR 리뷰: 작업트리 확인 → 범위(merge-base) → 가드·크기·수준 → 리뷰 세션 → 판정 → 기록(`pr_review`) → PR 코멘트 → 전이.
   * 칸을 쥔 채 돈다. 예외를 밖으로 내지 않는다 — 예상하지 못한 예외(git 호출 등)도 사람에게 넘긴다. CI_WAIT 로 되돌리지 않는다:
   * 통과 상태로 머무는 세션은 1분마다 다시 집혀 리뷰가 되풀이된다(사용량 한도만 예외 — 한도 동안에는 집지 않는다).
   * 끝나면 중단 표시를 지운다(`#prFix` 와 같은 까닭).
   */
  async #prReview(id: number): Promise<void> {
    try {
      await this.#prReviewSteps(id);
    } catch (e) {
      if (this.#stillReviewing(id) !== null) {
        this.#d.events.emit(id, ERROR, `PR 리뷰 중 오류: ${abbreviate(messageOf(e), 300)}`, errorText(e));
        this.#reviewToWait(id, reasonReviewBroken(messageOf(e)));
      }
    } finally {
      this.#reviewSessions.delete(id);
      this.#abortRequested.delete(id);
    }
  }

  /** 모든 `await` 뒤에 `#stillReviewing` 을 본다 — 아니면 아무것도 쓰지 않고(행·PR 코멘트·전이) 물러난다. */
  async #prReviewSteps(id: number): Promise<void> {
    const { events, git, reviews, automation, github, sessions } = this.#d;
    let s = this.#stillReviewing(id);
    if (s === null) {
      const cur = sessions.find(id);
      events.emit(
        id,
        INFO,
        `줄 서 있던 PR 리뷰 버림 — 세션이 ${cur?.state ?? '없음'}${this.#abortRequested.has(id) ? ' (중단 요청)' : ''}`,
      );
      return;
    }
    const head = s.headSha;
    const baseBranch = prBaseOf(s);
    if (head === null || baseBranch === '') {
      this.#reviewToWait(id, reasonReviewBroken('PR 의 head·기준 브랜치를 모릅니다'));
      return;
    }
    const local = s.ciState === 'local_success';

    // 1) 작업트리: PR head 그대로이고 안 올린 변경이 없어야 한다 — 리뷰 세션은 `git diff HEAD`(안 올린 변경)도 읽는다.
    //    끊긴 PR 수정이 남긴 변경이나 원격에서 다시 만든 작업트리의 다른 커밋을 「이 PR 의 리뷰」로 적지 않는다
    let dir: string;
    try {
      dir = await this.#prWorktree(s);
    } catch (e) {
      if (!(e instanceof SessionLeftPrStage) && this.#stillReviewing(id) !== null) {
        events.emit(id, ERROR, `작업트리 준비 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
        this.#reviewToWait(id, reasonWorktree(messageOf(e)));
      }
      return;
    }
    const treeHead = await git.headSha(dir);
    const dirty = await git.changedFiles(dir);
    if (this.#stillReviewing(id) === null) {
      return;
    }
    if (treeHead !== head) {
      events.emit(id, ERROR, `리뷰하지 않음 — 작업트리 HEAD(${shortSha(treeHead) || '없음'})가 PR head(${shortSha(head)})와 다름`);
      this.#reviewToWait(id, reasonReviewTree(null));
      return;
    }
    if (dirty.length > 0) {
      events.emit(id, ERROR, '리뷰하지 않음 — 작업트리에 안 올린 변경이 남아 있음', dirty.join('\n'));
      this.#reviewToWait(id, reasonReviewTree(dirty));
      return;
    }

    // 2) 범위: 기준 브랜치를 받고 merge-base 를 SHA 로 고정한다 — 뒤의 파일 목록·크기·리뷰 세션이 같은 범위를 본다
    await this.#fetchBase(dir, baseBranch);
    const base = await git.mergeBase(dir, `origin/${baseBranch}`);
    const files = await git.changedSinceNoRenames(dir, base);
    if (this.#stillReviewing(id) === null) {
      return;
    }
    if (files.length === 0) {
      this.#reviewToWait(id, REASON_REVIEW_EMPTY);
      return;
    }
    const config = files.filter(isReviewConfigPath);
    if (config.length > 0) {
      // 리뷰 세션이 읽는 지침·설정을 이 PR 이 바꿨다 — 리뷰어가 그 PR 이 쓴 지침을 따르게 되므로 띄우지 않는다
      events.emit(id, INFO, '리뷰 설정 파일이 바뀐 PR — 자동 리뷰를 건너뜁니다', config.join('\n'));
      this.#reviewToWait(id, reasonReviewConfig(config));
      return;
    }
    const lines = await git.rangeStat(dir, base);
    s = this.#stillReviewing(id);
    if (s === null) {
      return;
    }
    if (lines > REVIEW_MAX_LINES) {
      events.emit(id, INFO, `변경이 커서(${lines}줄) 리뷰하지 않습니다 — 상한 ${REVIEW_MAX_LINES}줄`);
      this.#reviewToWait(id, reasonReviewTooBig(lines, REVIEW_MAX_LINES));
      return;
    }
    // 준비하는 사이 자동화·리뷰를 껐으면 띄우지 않는다
    const settled = this.#passWithoutReview(s, s.ciState);
    if (settled !== null) {
      this.#reviewToWait(id, settled);
      return;
    }
    let level: ReviewLevel = automation.reviewLevel() === 'medium' ? 'medium' : 'low';
    let levelNote: string | null = null;
    const tests = files.filter(isTestPath).length;
    // 자동 병합 관문(observe·on)은 low 리뷰가 시험 파일을 읽지 않은 통과를 걸림으로 본다 — 시험 파일이 하나라도 있으면 그 회차만 medium
    const gateWatches = automation.autoMerge() !== 'off';
    if (level === 'low' && (tests === files.length || (gateWatches && tests > 0))) {
      // low 는 시험 파일을 뺀 diff 만 읽는다 — 시험만 바꾼 PR 은 아무것도 보지 않게 된다
      level = 'medium';
      if (tests === files.length) {
        levelNote = '시험 파일만 바뀌어 medium 으로';
        events.emit(id, INFO, '바뀐 파일이 모두 시험 파일 — 이번 회차는 medium 수준으로 리뷰합니다');
      } else {
        levelNote = `시험 파일 ${tests}개가 있어 medium 으로(자동 병합 관문)`;
        events.emit(id, INFO, `바뀐 파일에 시험 파일 ${tests}개 — 자동 병합 관문이 보므로 이번 회차는 medium 수준으로 리뷰합니다`);
      }
    }

    // 3) 리뷰 세션(온전하지 않으면 한 번 더)
    const rules = this.#d.reviewRules?.() ?? null;
    const round = reviews.countFor(id) + 1;
    const passes = await this.#runReview(id, dir, base, level, rules, round);
    if (passes === null) {
      return;
    }

    // 4) 판정과 기록 — 여기부터 행을 쓰기까지 await 는 patch-id 하나다
    const judged = judgeReview(passes, files, { rulesExpected: rules !== null });
    const why = [levelNote, judged.why].filter((x): x is string => x !== null && x !== '').join(' · ') || null;
    const patchId = await git.patchId(dir, base).catch(() => null);
    s = this.#stillReviewing(id);
    if (s === null || s.headSha !== head) {
      return; // 중단·끝맺음·남의 커밋 — 끝난 PR 에 리뷰 기록·코멘트를 남기지 않는다
    }
    const row = reviews.insert({
      sessionId: id,
      round,
      headSha: head,
      baseSha: base,
      patchId,
      engine: judged.engine,
      level,
      ranOk: judged.ranOk,
      why,
      raw: judged.raw,
      findings: judged.findings,
      verdict: judged.verdict,
      denials: passes.reduce((n, p) => n + p.denials, 0),
    });
    const outcome =
      judged.verdict === 'pass'
        ? '통과'
        : judged.verdict === 'fail'
          ? `지적 ${judged.important}건(important)`
          : `판정 없음 — ${why ?? '온전하지 않음'}`;
    events.emit(id, judged.verdict === 'none' ? ERROR : INFO, `PR 리뷰 ${round}회차 판정: ${outcome}`, judged.raw);

    // 5) PR 코멘트(회차마다 하나) — 실패해도 리뷰 결과는 그대로 쓴다
    if (s.prNumber !== null) {
      const body = reviewCommentBody({
        round,
        headSha: head,
        engine: judged.engine,
        level,
        verdict: judged.verdict,
        why,
        findings: judged.findings,
        agentName: this.#agentName(),
        roots: this.#privateRoots(s, dir),
      });
      try {
        await github.comment(s.projectPath, s.prNumber, body);
        events.emit(id, REMOTE, `PR #${s.prNumber} 에 리뷰 ${round}회차 코멘트 남김`);
      } catch (e) {
        events.emit(id, ERROR, `PR 리뷰 코멘트 실패(리뷰 결과는 그대로 씁니다): ${abbreviate(messageOf(e), 200)}`);
      }
    }

    // 6) 전이 — 다시 읽어 PR_REVIEWING·head 그대로일 때만
    s = this.#stillReviewing(id);
    if (s === null || s.headSha !== head) {
      return;
    }
    if (judged.verdict === 'pass') {
      // 리뷰 통과 알림을 따로 보내지 않는다 — 병합 대기 알림(또는 자동 병합 완료 알림) 하나로
      await this.#afterReviewPass(id, head, dir, base, files, local);
      return;
    }
    if (judged.verdict === 'none') {
      this.#toMergeWait(s, reasonReviewBroken(why));
      return;
    }
    if (!this.prAutomationOn()) {
      this.#toMergeWait(s, REASON_AUTOMATION_OFF); // 리뷰하는 사이 자동화를 껐다 — 고치지 않고 사람에게
      return;
    }
    const earlier = reviews
      .listFor(id)
      .filter((r) => r.id !== row.id)
      .flatMap(findingsOf);
    if (repeatsRebutted(judged.findings, earlier)) {
      events.emit(id, INFO, '앞 회차에서 수정 세션이 반박한 지적이 다시 나옴 — 다시 고치게 하지 않고 사람에게');
      this.#toMergeWait(s, REASON_REVIEW_REPEAT);
      return;
    }
    const max = automation.reviewFixMax();
    if (s.reviewFixRounds >= max) {
      this.#toMergeWait(s, reasonReviewFixMax(max));
      return;
    }
    s.reviewFixRounds += 1;
    s.waitReason = null;
    this.#transition(s, PR_FIXING);
    const reviewId = row.id;
    // 같은 세션 줄에 잇는다(이 리뷰 작업이 끝난 뒤 돈다). 칸은 다시 받는다
    this.#queue.submitFor(id, () => this.#prFix(id, { kind: 'review', reviewId }));
  }

  // ---------------------------------------------------------------- 자동 병합 관문 (리뷰 통과 뒤, 3.7.0)

  /**
   * 리뷰가 통과한 뒤(PR_REVIEWING — 이 head 의 리뷰 행이 pass): 자동 병합 관문(계획 9-2).
   * - PR 뒤 자동화가 꺼졌으면(설정·세션) 관문을 부르지 않고 「PR 뒤 자동화 꺼짐」, 모드 off 면 통과 글로 병합 대기(지금처럼, `#gateSkipped`).
   * - observe·on: 관문을 평가해 `merge_gate` 에 적는다 — on 이고 모두 통과면 자동 병합, 아니면 병합 대기(관찰 모드면 「자동이었다면 …」).
   * 관문 전체를 감싼다: 예외는 「관문 평가 오류」로 보류한다(병합하지 않는다 — 「리뷰가 온전히 돌지 않음」으로 적지 않는다).
   */
  async #afterReviewPass(id: number, head: string, dir: string, base: string, files: readonly string[], local: boolean): Promise<void> {
    const { events, automation } = this.#d;
    const s = this.#stillReviewing(id);
    if (s === null || s.headSha !== head) {
      return;
    }
    const skip = this.#gateSkipped(s, local);
    if (skip !== null) {
      this.#toMergeWait(s, skip);
      return;
    }
    try {
      await this.#mergeGate(id, head, dir, base, files, local);
    } catch (e) {
      const cur = this.#stillReviewing(id);
      if (cur === null || cur.headSha !== head) {
        return; // 중단·끝맺음·남의 커밋이 상태를 가져갔다(자동 병합 몸통의 오류는 몸통이 처리한다 — 여기는 PR_REVIEWING 일 때만)
      }
      events.emit(id, ERROR, `자동 병합 관문 평가 오류 — 병합하지 않고 사람에게: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      const names = ['관문 평가 오류'];
      this.#toMergeWait(
        cur,
        this.#gateSkipped(cur, local) ?? (automation.autoMerge() === 'on' ? reasonGateHeld(names, local) : reasonObserveHold(names, local)),
      );
    }
  }

  /** 관문을 평가하지 않을 까닭: PR 뒤 자동화가 꺼졌다(설정·세션) → 「PR 뒤 자동화 꺼짐」, 모드 off → 통과 글. null 이면 평가한다. */
  #gateSkipped(s: IssueSession, local: boolean): string | null {
    if (!this.prAutomationOn() || !s.prAutomation) {
      return REASON_AUTOMATION_OFF;
    }
    if (this.#d.automation.autoMerge() === 'off') {
      return local ? REASON_LOCAL_REVIEW_PASSED : REASON_REVIEW_PASSED;
    }
    return null;
  }

  /** 관문이 await 뒤에 볼 것: 아직 리뷰 중이고 같은 head 인가(중단·끝맺음·남의 커밋이 상태를 가져갔으면 false — 아무것도 쓰지 않고 물러난다). */
  #stillGating(id: number, head: string): boolean {
    const s = this.#stillReviewing(id);
    return s !== null && s.headSha === head;
  }

  /**
   * 관문 평가와 행선지(계획 9-2 의 순서): ① 느린 것(범위 모양·개발/배포 브랜치·이슈·병합 방식) → ② 맨 마지막에 PR 상태(UNKNOWN 이면 10초 뒤
   * 다시, 두 번까지 — 판정은 마지막 응답 하나로) → ③ await 없는 한 구간: 다시 읽어 리뷰 중·같은 head 인지 보고, 동기 항목(모드·자동화·멈춤·
   * 하루 상한·`merge_manual`·병합 시도·정책 시각)을 여기서 읽어 판정 → 새로 읽은 객체에 `merge_gate` 와 전이(MERGING + 시도 기록, 또는
   * MERGE_WAIT)를 함께 쓴다. 읽기 실패는 그 항목의 걸림이다(PR 상태를 읽지 못하면 평가할 수 없으니 던진다 — 부르는 쪽이 보류).
   */
  async #mergeGate(id: number, head: string, dir: string, base: string, files: readonly string[], local: boolean): Promise<void> {
    const { git, github, projects, events, automation, reviews } = this.#d;
    const s = this.#stillReviewing(id);
    if (s === null || s.headSha !== head || s.prNumber === null) {
      throw new Error('관문을 평가할 PR 이 없습니다');
    }
    const project = s.projectPath;
    const number = s.prNumber;
    const readError = (e: unknown): GateReadError => ({ error: e instanceof Error ? e.constructor.name : 'Error' });

    // ① 느린 것 — 읽기 실패는 그 항목의 걸림(오류 종류 이름만 남긴다)
    const shape: RangeShape | GateReadError = await git.rangeShape(dir, base).catch(readError);
    if (!this.#stillGating(id, head)) {
      return;
    }
    const basis = await projects.branchBasis(project).catch(readError);
    if (!this.#stillGating(id, head)) {
      return;
    }
    const issue = await github.issue(project, s.issueNumber).then((i) => ({ open: !isClosed(i) }), readError);
    if (!this.#stillGating(id, head)) {
      return;
    }
    const method = pickMethod(projects.mergeMethod(project), await github.mergeOptions(project).catch(() => null));
    if (!this.#stillGating(id, head)) {
      return;
    }

    // ② 맨 마지막에 PR 상태. UNKNOWN(GitHub 이 아직 계산 중)이면 기다렸다 다시 — 기다리는 동안 중단·끝맺음이 신호로 깨운다
    let st = await github.pullStatus(project, number);
    let reads = 1;
    while (st.mergeStateStatus === 'UNKNOWN' && !st.merged && st.state === 'OPEN' && reads <= GATE_UNKNOWN_RETRIES) {
      if (!this.#stillGating(id, head)) {
        return;
      }
      const wake = new AbortController();
      this.#gateWaits.set(id, wake);
      events.emit(
        id,
        INFO,
        `자동 병합 관문: 병합 가능 상태를 GitHub 이 아직 계산 중(UNKNOWN) — ${GATE_UNKNOWN_WAIT_MS / 1000}초 뒤 다시 읽습니다`,
      );
      try {
        await this.#sleep(GATE_UNKNOWN_WAIT_MS, wake.signal);
      } finally {
        if (this.#gateWaits.get(id) === wake) {
          this.#gateWaits.delete(id);
        }
      }
      if (wake.signal.aborted || !this.#stillGating(id, head)) {
        return;
      }
      st = await github.pullStatus(project, number);
      reads += 1;
    }

    // ③ await 없는 한 구간
    const cur = this.#stillReviewing(id);
    if (cur === null || cur.headSha !== head) {
      return;
    }
    if (st.merged || st.state === 'CLOSED') {
      // 관문 전에 이미 끝났다(봇이 부르지 않은 병합·닫힘) — 확인과 같은 끝맺음
      events.emit(id, REMOTE, `자동 병합 관문: PR 이 이미 ${st.merged ? '병합됨' : '닫힘'} — 끝맺습니다`);
      this.#githubEnded(cur, {
        kind: 'ended',
        merged: st.merged,
        mergeSha: st.mergeCommitSha,
        head: st.headRefOid,
        mergedAt: st.mergedAt ?? null,
      });
      return;
    }
    const skip = this.#gateSkipped(cur, local); // 평가하는 사이 설정을 바꿨을 수 있다
    if (skip !== null) {
      this.#toMergeWait(cur, skip);
      return;
    }
    const now = this.#now();
    const row = reviews.latestForHead(id, head);
    const view = judgeGate({
      mode: automation.autoMerge() === 'on' ? 'on' : 'observe',
      at: now,
      head,
      project,
      baseBranch: cur.baseBranch,
      workType: cur.workType,
      mergeManual: cur.mergeManual,
      mergeTried: this.#mergeTried(cur),
      pushedShas: pushedOf(cur),
      ciState: cur.ciState,
      ciDetail: parseCiDetail(cur.ciDetail),
      prOpenedAt: cur.prOpenedAt?.getTime() ?? null,
      policyAt: automation.policyAt(),
      basis,
      autoMergeDeploy: projects.autoMergeDeploy(project),
      targetProject: projects.projects().some((p) => sameProject(p, project)),
      issue,
      review: row === null ? null : { verdict: row.verdict, engine: row.engine, level: row.level, denials: row.denials },
      rangeFiles: files,
      shape,
      riskPatterns: automation.riskPatterns(),
      maxDiffLines: automation.maxDiffLines(),
      maxDiffFiles: automation.maxDiffFiles(),
      status: st,
      statusReads: reads,
      paused: automation.mergePausedRead(),
      dailyCap: automation.mergeDailyCap(),
      todayAuto: this.#todayAutoMerges(id, now),
      previous: parseMergeGate(cur.mergeGate),
    });
    cur.mergeGate = JSON.stringify(view);
    events.emit(
      id,
      INFO,
      view.wouldMerge ? `${gateLines(view)[0]}` : `${gateLines(view)[0]} — ${heldNames(view).join(', ')}`,
      gateLines(view).join('\n'),
    );
    if (view.mode === 'on' && view.wouldMerge) {
      // 시도 기록을 전이와 함께 쓴다 — 응답을 못 받거나 재기동해도 그 head 로 병합된 것을 보면 자동 병합으로 적고, 다른 세션의 하루 상한이 센다
      cur.mergeAttemptSha = head;
      cur.mergeAttemptAt = new Date(now);
      cur.mergeAttemptKind = 'auto';
      cur.waitReason = null;
      this.#transition(cur, MERGING);
      await this.#autoMerge(id, head, method, local);
      return;
    }
    this.#toMergeWait(cur, gateWaitReason(view, local));
  }

  /**
   * 오늘(이 PC 시간대의 자정부터) 자동 병합한 수 + 결과를 아직 모르는 다른 세션의 자동 병합 시도 수(하루 상한 — 계획 9-2 의 7).
   * 시도 = 지금 자동 병합 중(MERGING)이거나, 오늘 시도했는데 응답을 받지 못해(UNKNOWN) 시도 기록을 남긴 채 PR 단계에 있는 세션 —
   * GitHub 이 늦게 병합을 끝낼 수 있으니 병합한 것으로 센다(PR #33 리뷰). 끝난 세션을 다시 시작하면 그 세션의 병합 기록이
   * 지워져 여기서 빠진다(알려진 차이).
   */
  #todayAutoMerges(id: number, now: number): number {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const since = midnight.getTime();
    let n = 0;
    for (const s of this.#d.sessions.findInStates([DONE, ...PR_STATES])) {
      if (s.id === id) {
        continue;
      }
      if (s.mergeKind !== null) {
        if (s.mergeKind === 'auto' && s.mergedAt !== null && s.mergedAt.getTime() >= since) {
          n += 1;
        }
      } else if (
        s.mergeAttemptKind === 'auto' &&
        (s.state === MERGING || (s.mergeAttemptAt !== null && s.mergeAttemptAt.getTime() >= since))
      ) {
        n += 1;
      }
    }
    return n;
  }

  /**
   * 자동 병합(관문을 모두 지났다 — 세션은 MERGING, 시도 기록을 적었다). 몸통은 사람 병합과 같다(`#mergeCore`).
   * 예상하지 못한 예외로 MERGING 에 갇히지 않게 감싼다(병합 호출이 나갔는지 모르니 시도 기록은 둔다 — 다음 확인이 본다).
   */
  async #autoMerge(id: number, sha: string, method: MergeMethod, local: boolean): Promise<void> {
    const { events, sessions } = this.#d;
    try {
      await this.#mergeCore(id, sha, { kind: 'auto', from: PR_REVIEWING, method, local });
    } catch (e) {
      events.emit(id, ERROR, `자동 병합 처리 오류: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      const cur = sessions.find(id);
      if (cur !== null && cur.state === MERGING) {
        if (this.#abortRequested.has(id)) {
          this.#abortNotApplied(cur);
        }
        this.#toMergeWait(cur, reasonAutoMergeError(messageOf(e)));
      }
    } finally {
      this.#abortRequested.delete(id);
    }
  }

  /**
   * 리뷰 세션을 돌린다. 주 차례가 온전하지 않으면(`ran=false`·지적을 읽지 못함) 한 번 더 — 앞에서 온전했던 규칙 차례는 다시 돌리지 않는다.
   * 돌려주는 값: 판정에 쓸 차례들(두 번 다 온전하지 않으면 마지막 것 — 판정이 「없음」이 된다).
   * null = 물러났거나(중단·끝맺음이 세션을 끝냄) 여기서 이미 처리했다: 사용량 한도 → CI_WAIT(통과 상태 그대로 — 한도가 풀리면 다시 집힌다),
   * 시간 초과·오류 → 병합 대기.
   */
  async #runReview(
    id: number,
    dir: string,
    base: string,
    level: ReviewLevel,
    rules: string | null,
    round: number,
  ): Promise<readonly ReviewPass[] | null> {
    const { events, agent, notifier } = this.#d;
    const models = this.#d.models();
    const label = `PR 리뷰 ${round}회차`;
    let keptRules: ReviewPass | null = null;
    let last: readonly ReviewPass[] = [];
    for (let attempt = 1; attempt <= REVIEW_ATTEMPTS; attempt++) {
      if (this.#stillReviewing(id) === null) {
        return null; // 끊긴 리뷰의 결과로 다시 돌리지 않는다(중단 뒤에 리뷰 세션이 하나 더 뜨지 않게)
      }
      const reviewSession = this.#newId();
      this.#reviewSessions.set(id, reviewSession);
      // 실행 이름은 「PR 리뷰」로 시작한다 — 화면 스테퍼가 리뷰 칸으로 묶는다(화면 계약)
      events.emit(
        id,
        CLAUDE,
        `▶ ${label} 시작 (${models.reviewModel}/${models.reviewEffort}, 새 세션, 수준 ${level}${attempt > 1 ? ', 다시' : ''})`,
        `리뷰 범위: ${base}...HEAD${rules === null ? '' : `\n\n--- 맞춤 규칙 ---\n${rules}`}`,
      );
      let run: ReviewRun;
      try {
        run = await agent.review({
          cwd: dir,
          sessionId: reviewSession,
          base,
          level,
          rules: keptRules === null ? rules : null,
          listener: (kind, message, detail) => {
            events.emit(id, kind, message, detail);
            if (this.#stillReviewing(id) === null && agent.kill(reviewSession)) {
              events.emit(id, INFO, '리뷰할 세션이 아니게 됨 — 뒤늦게 뜬 리뷰 세션 종료'); // 프로세스가 뜨기 전에 온 중단·끝맺음
            }
          },
        });
      } catch (e) {
        if (this.#stillReviewing(id) === null) {
          return null; // 중단·GitHub 쪽 끝맺음·남의 커밋이 리뷰 세션을 끝냈다
        }
        if (e instanceof UsageLimitError) {
          notifier.notifyLimit(e);
          events.emit(id, ERROR, `${e.message} — CI 확인으로 되돌립니다(한도가 풀리면 다시 리뷰)`, errorText(e));
          const cur = this.#stillReviewing(id);
          if (cur !== null) {
            cur.waitReason = null;
            this.#transition(cur, CI_WAIT); // CI 표시는 통과 그대로 둔다. 한도 동안에는 `#startNextIfIdle` 이 집지 않는다
          }
          return null;
        }
        events.emit(id, ERROR, `PR 리뷰 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
        this.#reviewToWait(id, reasonReviewBroken(messageOf(e)));
        return null;
      } finally {
        this.#reviewSessions.delete(id);
      }
      events.emit(id, CLAUDE, doneLine(label, run.result, true), run.result.text);
      const main = run.passes.find((p) => p.engine !== 'rules') ?? null;
      const rulesPass: ReviewPass | null = run.passes.find((p) => p.engine === 'rules') ?? keptRules;
      last = [...(main === null ? [] : [main]), ...(rulesPass === null ? [] : [rulesPass])];
      if (main !== null && main.ran && main.findings !== null) {
        return this.#stillReviewing(id) === null ? null : last;
      }
      if (rulesPass !== null && rulesPass.ran && rulesPass.findings !== null) {
        keptRules = rulesPass;
      }
      if (attempt < REVIEW_ATTEMPTS) {
        events.emit(id, ERROR, `리뷰가 온전하지 않음(${abbreviate(main?.why ?? '결과 없음', 200)}) — 한 번 더 돌립니다`);
      }
    }
    return this.#stillReviewing(id) === null ? null : last;
  }

  /** PR 코멘트에 싣는 글에서 지울 이 PC 의 절대 경로: 작업트리·작업 디렉터리(각각 링크를 푼 표기도)·사용자 홈. */
  #privateRoots(s: IssueSession, dir: string): string[] {
    const workDir = dirname(this.#d.git.repoDir(s.projectPath));
    return [...new Set([dir, realPathOr(dir), workDir, realPathOr(workDir), homedir()])];
  }

  /**
   * 리뷰 지적 수정의 결과를 그 리뷰 행에 적는다: 수정으로 넘긴 지적(범위 안 important)의 처리와 수정 세션의 반박 글.
   * **부른 바로 뒤(await 없이)에 세션의 전이나 `sessions.update` 가 따라와야 한다**(화면 계약) — 화면의 목록 조회는 세션의 상태·고친 시각이
   * 바뀔 때만 상세(리뷰 기록)를 다시 읽는다. 행만 고치고 끝내면 화면에 처리·반박이 보이지 않는다.
   */
  #markReview(row: PrReviewRow, disposition: 'fix' | 'rebutted', rebuttal: string | null): void {
    this.#d.reviews.setOutcome(
      row.id,
      markDisposition(findingsOf(row), disposition),
      rebuttal === null ? null : abbreviate(rebuttal, 4000),
    );
  }

  // ---------------------------------------------------------------- PR 수정 (PR_FIXING — CI 실패·리뷰 지적·사람 피드백)

  /**
   * 칸 하나를 받아 CI 실패 수정을 시작한다. 그 사이 자동화를 껐거나 상한을 낮췄거나 사람이 이 head 의 병합을 시도했으면 사람에게 넘기고 false.
   * 칸 고르기 안에서 불리므로 `#toMergeWait` 가 다음 건을 다시 고르지 않게 한다. 회차는 여기서 센다.
   */
  #claimPrFix(s: IssueSession): boolean {
    if (!this.prAutomationOn()) {
      this.#toMergeWait(s, REASON_AUTOMATION_OFF, { next: false });
      return false;
    }
    if (this.#mergeTried(s)) {
      // 판정(`#onFailure`)과 같은 규칙을 칸을 받는 자리에서 한 번 더 본다 — 사람이 병합하려던 커밋에 수정 커밋을 더하지 않는다
      const names = parseCiDetail(s.ciDetail)?.failure?.names ?? [];
      this.#toMergeWait(s, reasonTriedFailed(names, s.ciState === 'local_failure'), { next: false });
      return false;
    }
    const max = this.#d.automation.ciFixMax();
    if (s.ciFixRounds >= max) {
      this.#toMergeWait(s, reasonFixMax(max), { next: false });
      return false;
    }
    s.ciFixRounds += 1;
    s.waitReason = null;
    this.#transition(s, PR_FIXING);
    return true;
  }

  /** PR_FIXING 그대로이고 중단 표시가 없으면 DB 의 최신 세션, 아니면 null — 중단·GitHub 쪽 끝맺음이 상태를 가져갔다. */
  #stillFixing(id: number): IssueSession | null {
    if (this.#abortRequested.has(id)) {
      return null;
    }
    const s = this.#d.sessions.find(id);
    return s !== null && s.state === PR_FIXING ? s : null;
  }

  /** PR_FIXING 이 그대로일 때만 사람에게(MERGE_WAIT). 실패로 닫지 않는다 — PR 은 살아 있다. */
  #prFixToWait(id: number, reason: string): void {
    const s = this.#stillFixing(id);
    if (s === null) {
      return;
    }
    this.#d.events.emit(id, INFO, `PR 수정 멈춤 → 병합 대기: ${abbreviate(reason, 200)}`);
    this.#toMergeWait(s, reason);
  }

  /**
   * PR 에 커밋을 더하는 수정(CI 실패·리뷰 지적·사람 피드백): 작업트리 → 원격과 맞춤 → 같은 수정 세션 → 봇 검사 → 커밋·푸시 → 새 head 로 CI_WAIT.
   * 리뷰 지적 수정은 CI 수정과 같은 흐름이고, 끝에 그 리뷰 행에 처리(고침·반박)를 적는다 — 새 head 는 다시 CI → 리뷰를 거친다.
   * 예외를 밖으로 내지 않는다 — 예상하지 못한 예외(git·검사 호출)도 사람에게 넘긴다. 끝나면 중단 표시를 지운다(N5):
   * 중단이면 줄 선 `#abort` 가 상태를 맡고, 남은 표시가 다음 수정·실행을 막지 않게.
   */
  async #prFix(id: number, job: PrFixJob): Promise<void> {
    try {
      await this.#prFixSteps(id, job);
    } catch (e) {
      if (this.#stillFixing(id) !== null) {
        this.#d.events.emit(id, ERROR, `PR 수정 중 오류: ${abbreviate(messageOf(e), 300)}`, errorText(e));
        this.#prFixToWait(id, reasonFixFailed(messageOf(e)));
      }
    } finally {
      this.#abortRequested.delete(id);
    }
  }

  async #prFixSteps(id: number, job: PrFixJob): Promise<void> {
    const { events, notifier, git, refs, prompts, verifier, sessions, reviews, automation } = this.#d;
    let s = this.#stillFixing(id);
    if (s === null) {
      // 자리를 기다리는 사이 중단·GitHub 쪽 끝맺음이 상태를 가져갔다 — 줄 서 있던 수정은 버린다(N4)
      const cur = sessions.find(id);
      const why = this.#abortRequested.has(id) ? ' (중단 요청)' : '';
      const what = job.kind === 'human' ? '피드백' : job.kind === 'review' ? '리뷰 지적' : 'CI';
      events.emit(id, INFO, `줄 서 있던 ${what} 수정 버림 — 세션이 ${cur?.state ?? '없음'}${why}`);
      return;
    }
    const human = job.kind === 'human';
    // 리뷰 지적 수정: 그 리뷰 행(지적·처리를 적을 자리). 회차·상한은 리뷰 쪽 것을 쓴다(회차는 리뷰가 수정으로 넘길 때 셌다)
    const reviewRow = job.kind === 'review' ? reviews.find(job.reviewId) : null;
    if (job.kind === 'review' && reviewRow === null) {
      this.#prFixToWait(id, reasonFixFailed('리뷰 기록을 찾지 못했습니다'));
      return;
    }
    const round = reviewRow !== null ? s.reviewFixRounds : s.ciFixRounds;
    const max = reviewRow !== null ? automation.reviewFixMax() : automation.ciFixMax();
    const detail = parseCiDetail(s.ciDetail);
    const failed = detail?.failure?.names ?? (detail?.local != null && !detail.local.ok ? [`검사 명령 ${detail.local.command}`] : []);
    const findings = reviewRow === null ? [] : findingsOf(reviewRow);
    const counted = findings.filter((f) => f.inRange && f.severity === 'important').length;
    // 첫 줄에 「실패」·「중단」·「한도」를 넣지 않는다 — 알림함 수준이 오류·경고로 읽힌다
    notifier.sendSelf(
      human
        ? `${PFX}PR 피드백 반영 시작 ${sessionRef(s)} — 같은 수정 세션이 고쳐 PR 에 커밋을 더합니다.`
        : reviewRow !== null
          ? `${PFX}리뷰 지적 반영 시작 ${sessionRef(s)} (${round}/${max}회차)\n지적 ${counted}건 — 같은 수정 세션이 고쳐 PR 에 커밋을 더합니다.`
          : `${PFX}CI 수정 시작 ${sessionRef(s)} (${round}/${max}회차)\n체크: ${failed.join(', ') || '(이름 모름)'} — 같은 수정 세션이 고쳐 PR 에 커밋을 더합니다.`,
    );
    if (s.branchName === null) {
      this.#prFixToWait(id, reasonWorktree('PR 브랜치 이름이 없습니다'));
      return;
    }
    const branch = s.branchName;

    // 1) 작업트리 — 지워졌으면 PR 브랜치에서 다시
    let dir: string;
    try {
      dir = await this.#prWorktree(s);
    } catch (e) {
      if (this.#stillFixing(id) !== null) {
        events.emit(id, ERROR, `작업트리 준비 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
        this.#prFixToWait(id, reasonWorktree(messageOf(e)));
      }
      return;
    }

    // 2) 원격과 맞춤
    s = this.#stillFixing(id);
    if (s === null) {
      return;
    }
    let note = '';
    try {
      if (human) {
        // 작업트리가 지금 head 위면 안 올린 변경(앞 회차가 끊긴 것)을 그대로 잇는다. 아니면 다른 커밋을 받아야 하니
        // 원격에 맞추며 버린다 — 버린 목록은 활동 로그와 프롬프트에
        if ((await git.headSha(dir)) !== s.headSha) {
          // 버리기 전에 원격 머리를 본다(N8): 사람이 본 head·봇이 올린 것이 아니면 그 뒤에 또 들어온 커밋이다 — 맞추지 않고 사람에게
          const known = [...(s.headSha === null ? [] : [s.headSha]), ...pushedOf(s)];
          const r = await git.syncToRemote(dir, branch, true, known);
          if (r.result === 'foreign') {
            const cur = this.#stillFixing(id);
            if (cur === null) {
              return;
            }
            events.emit(id, REMOTE, `다른 커밋이 PR 에 또 들어옴: ${shortSha(r.remote)} — 원격에 맞추지 않고 병합 대기로`);
            cur.headSha = r.remote; // 푸시 목록에는 넣지 않는다 — 봇이 올린 것만 적는다
            cur.ciState = null;
            this.#toMergeWait(cur, reasonForeign(r.remote));
            return;
          }
          events.emit(
            id,
            GIT,
            `원격 ${branch} 에 맞춤(${r.result})${r.local.length > 0 ? ` — 안 올린 변경을 버림: ${r.local.join(', ')}` : ''}`,
          );
          if (r.local.length > 0) {
            note = `\n\n참고: 작업트리를 원격 ${branch} 에 맞추면서 앞 회차의 안 올린 변경(${r.local.join(', ')})을 버렸습니다. 필요하면 다시 반영하세요.`;
          }
        }
      } else {
        const r = await git.syncToRemote(dir, branch, false);
        if (r.result === 'failed') {
          events.emit(id, ERROR, `원격 ${branch} 와 맞추지 못함 — 안 올린 변경: ${r.local.join(', ')}`);
          this.#prFixToWait(id, reasonSyncFailed(r.local));
          return;
        }
      }
    } catch (e) {
      events.emit(id, ERROR, `원격과 맞추기 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      this.#prFixToWait(id, reasonSyncFailed([]));
      return;
    }
    if (human) {
      s = this.#stillFixing(id);
      if (s === null) {
        return;
      }
      if (s.headSha !== null && !pushedOf(s).includes(s.headSha)) {
        // 사람의 피드백 = 지금 보이는 head 를 받아들임 — 이제 봇이 아는 head 다
        s.pushedShas = JSON.stringify([...pushedOf(s), s.headSha]);
        sessions.update(s);
        events.emit(id, INFO, `다른 커밋 ${shortSha(s.headSha)} 을(를) 받아들임(사람의 피드백)`);
      }
    } else {
      const head = await git.headSha(dir);
      s = this.#stillFixing(id);
      if (s === null) {
        return;
      }
      if (head !== '' && head !== s.headSha && !pushedOf(s).includes(head)) {
        // 확인과 수정 사이에 다른 커밋이 들어왔다 — 그 위에 덮어 올리지 않고 사람에게
        events.emit(id, REMOTE, `다른 커밋이 PR 에 들어옴: ${shortSha(head)} — 수정하지 않고 병합 대기로`);
        s.headSha = head;
        s.ciState = null;
        this.#toMergeWait(s, reasonForeign(head));
        return;
      }
    }

    // 3) 같은 수정 세션이 고친다
    await refs.ensureReferences(s, null); // 다시 띄운 뒤여도 참고 저장소 worktree·안내를 되살린다
    s = this.#stillFixing(id);
    if (s === null) {
      return;
    }
    // 앞 회차가 끊겨 남은 안 올린 변경(시간 초과·한도·푸시 실패 …)이 있으면 지금 모습을 떠 둔다 — 세션이 이번 회차에 바꿨는지 가린다.
    // 못 뜨면(null) 가리지 않는다(지금처럼 남은 변경까지 올린다)
    const leftover = await git.changedFiles(dir).catch(() => [] as string[]);
    const before = leftover.length > 0 ? await git.diff(dir, ROUND_DIFF_MAX).catch(() => null) : null;
    s = this.#stillFixing(id);
    if (s === null) {
      return;
    }
    const tail = note + (leftover.length > 0 ? leftoverNote(leftover) : '');
    const prompt =
      (job.kind === 'human'
        ? prompts.prFeedbackPrompt(s, job.feedback)
        : reviewRow !== null
          ? prompts.reviewFixPrompt(s, findings, round, max, this.#d.reviewRules?.() ?? null)
          : prompts.ciFixPrompt(s, detail === null ? '' : ciFailureText(detail), round, max)) + tail;
    // 실행 이름은 「CI 수정」·「리뷰 지적 반영」·「PR 피드백」·「PR 검사」로 시작한다 — 화면 스테퍼가 CI 단계로 묶는다(화면 계약)
    const label = human ? 'PR 피드백 반영' : reviewRow !== null ? `리뷰 지적 반영 ${round}회차` : `CI 수정 ${round}회차`;
    const r = await this.#prAgentStep(id, label, prompt);
    if (r === null) {
      return;
    }
    if (!(await git.hasChanges(dir))) {
      if (this.#stillFixing(id) === null) {
        return;
      }
      const why = rebuttalOf(r.text);
      events.emit(id, INFO, why === null ? '수정 세션이 바꾼 것이 없음' : `수정 세션의 반박: ${abbreviate(why, 200)}`, r.text);
      if (reviewRow !== null && why !== null) {
        // 리뷰 지적에 반박: 그 지적들에 「반박」을 적어 둔다 — 다음 리뷰가 같은 지적을 또 내면 수정으로 넘기지 않고 사람에게 묻는다
        this.#markReview(reviewRow, 'rebutted', why);
        this.#prFixToWait(id, reasonReviewRebuttal(why));
        return;
      }
      this.#prFixToWait(id, why === null ? REASON_NOTHING : reasonRebuttal(why));
      return;
    }
    const declined = before === null ? null : rebuttalOf(r.text);
    if (declined !== null && (await git.diff(dir, ROUND_DIFF_MAX).catch(() => null)) === before) {
      // 변경은 있지만 앞 회차가 남긴 것 그대로이고, 세션은 고치지 않은 까닭(질문의 답 등)을 적었다 — 그 변경을 「반영」으로 올리면
      // 반쯤 된 변경이 올라가고 답은 어디에도 나가지 않는다. 올리지 않고 답을 까닭으로 사람에게(반박이 없으면 「이어서·다시 올려」로 보고 올린다)
      if (this.#stillFixing(id) === null) {
        return;
      }
      events.emit(
        id,
        INFO,
        `수정 세션의 반박(이번 회차에 바꾼 것 없음 — 앞 회차의 안 올린 변경은 올리지 않음): ${abbreviate(declined, 200)}`,
        r.text,
      );
      if (reviewRow !== null) {
        this.#markReview(reviewRow, 'rebutted', declined);
      }
      this.#prFixToWait(id, reasonRebuttalLeft(declined, leftover));
      return;
    }

    // 4) 봇 검사 — 실패하면 같은 세션에 한 번 더, 그래도 실패면 사람에게
    if (verifier.enabled()) {
      let checked = await this.#prChecks(id, dir);
      if (checked === null) {
        return;
      }
      if (!checked.ok) {
        events.emit(id, ERROR, '봇 검사 실패 — 같은 세션에 한 번 더 고치게 합니다', checked.report);
        if ((await this.#prAgentStep(id, 'PR 검사 반영', prompts.prChecksPrompt(checked.report))) === null) {
          return;
        }
        checked = await this.#prChecks(id, dir);
        if (checked === null) {
          return;
        }
        if (!checked.ok) {
          this.#prFixToWait(id, REASON_CHECKS_FAILED);
          return;
        }
      }
    }

    // 5) 같은 브랜치에 커밋을 더해 푸시 — 강제 푸시 없음
    s = this.#stillFixing(id);
    if (s === null) {
      return;
    }
    const message = human
      ? `fix: 피드백 반영 (#${s.issueNumber})`
      : reviewRow !== null
        ? `fix: 리뷰 지적 반영 (#${s.issueNumber}, ${round}회차)`
        : `fix: CI 실패 수정 (#${s.issueNumber}, ${round}회차)`;
    // C7(가): 커밋 → 봇의 SHA 를 먼저 적는다 → 푸시. 푸시와 기록 사이에 죽어도 다음 확인이 봇의 커밋을 남의 커밋으로 읽지 않는다
    // (`#evaluate` 가 `pushed_shas` 에서 `head_sha` 보다 뒤에 적힌 head 를 봇의 새 커밋으로 집는다)
    let sha: string;
    try {
      sha = await git.commitFollowUp(dir, message);
    } catch (e) {
      events.emit(id, ERROR, `커밋 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      this.#prFixToWait(id, reasonCommitFailed(messageOf(e)));
      return;
    }
    const recorded = this.#stillFixing(id); // 커밋을 기다리는 사이의 중단·끝맺음 — 옛 객체로 쓰면 그 전이를 되돌린다
    if (recorded === null) {
      events.emit(id, INFO, `커밋 ${shortSha(sha)} 은(는) 만들었지만 그 사이 중단·종료 — 올리지 않음`);
      return;
    }
    recorded.pushedShas = JSON.stringify([...pushedOf(recorded), sha]);
    sessions.update(recorded);
    try {
      await git.pushFollowUp(dir, branch);
    } catch (e) {
      // 커밋은 풀렸다(변경은 작업트리에). SHA 는 빼지 않는다 — 원격이 받았는데 응답만 잃었으면 그 head 를 봇의 것으로 읽어야 한다(Q8)
      events.emit(id, ERROR, `푸시 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      this.#prFixToWait(id, reasonPushFailed(messageOf(e)));
      return;
    }
    if (reviewRow !== null) {
      // 고쳐 올렸다: 넘긴 지적에 「고침」을 적는다. 일부만 고치고 나머지는 반박했으면 그 글도 남긴다(다음 리뷰를 사람이 볼 때의 자료)
      this.#markReview(reviewRow, 'fix', rebuttalOf(r.text));
    }
    const live = this.#stillFixing(id);
    if (live === null) {
      // 푸시한 뒤 중단·GitHub 쪽 끝맺음이 들어왔다: 상태는 그쪽이 맡는다. 봇이 올린 SHA 는 푸시 전에 적어 두었다(다른 사람 커밋으로 읽지 않게)
      events.emit(id, REMOTE, `PR 에 커밋 더함 ${shortSha(sha)} (그 사이 중단·종료 — 상태는 바꾸지 않음)`);
      return;
    }
    events.emit(id, REMOTE, `PR 에 커밋 더함 ${shortSha(sha)} → origin/${branch}`);
    this.#toCiWait(live, sha);
    const pushed = human
      ? `${PFX}피드백 반영 푸시 ${sessionRef(live)}`
      : reviewRow !== null
        ? `${PFX}리뷰 지적 반영 푸시 ${sessionRef(live)} (${round}회차)`
        : `${PFX}CI 수정 푸시 ${sessionRef(live)} (${round}회차)`;
    notifier.sendSelf(`${pushed} — head ${shortSha(sha)}\nPR: ${live.prUrl ?? ''}\nCI 를 다시 지켜봅니다.`);
    this.#startNextIfIdle();
  }

  /** PR 수정 세션 하나. 멈췄거나 사람에게 넘겼으면 null(부르는 쪽은 그대로 끝낸다). */
  async #prAgentStep(id: number, label: string, prompt: string): Promise<RunResult | null> {
    const { events, notifier } = this.#d;
    try {
      const r = await this.#runPrAgent(id, label, prompt);
      if (this.#stillFixing(id) === null) {
        return null;
      }
      if (r.error) {
        this.#prFixToWait(id, reasonFixFailed(r.text));
        return null;
      }
      return r;
    } catch (e) {
      if (this.#stillFixing(id) === null) {
        return null; // 중단·GitHub 쪽 끝맺음이 프로세스를 끝냈다
      }
      if (e instanceof UsageLimitError) {
        notifier.notifyLimit(e);
        events.emit(id, ERROR, `${e.message} — 병합 대기로 넘깁니다(리셋 뒤 「피드백: 이어서 진행」)`, errorText(e));
        this.#prFixToWait(id, REASON_LIMIT);
        return null;
      }
      events.emit(id, ERROR, `PR 수정 세션 실패: ${abbreviate(messageOf(e), 300)}`, errorText(e));
      this.#prFixToWait(id, reasonFixFailed(messageOf(e)));
      return null;
    }
  }

  /**
   * 같은 수정 세션을 잇는다. 이어 쓸 세션이 없으면(세션 기록이 지워짐) 새 세션 id 로 PR 맥락(범위 diff)을 앞에 붙여 처음부터
   * — 판별은 포트의 `isSessionMissing`(어댑터를 가져오지 않는다).
   */
  async #runPrAgent(id: number, label: string, prompt: string): Promise<RunResult> {
    const { git, events, sessions, prompts } = this.#d;
    const s = this.#stillFixing(id);
    if (s === null) {
      throw new Error('PR 수정이 멈춤');
    }
    if (s.claudeSessionId !== null) {
      try {
        return await this.#runAgent(s, label, true, this.#config.fixTools, prompt, true);
      } catch (e) {
        if (!isSessionMissing(e)) {
          throw e;
        }
      }
    }
    const base = prBaseOf(s);
    const diff =
      s.headSha === null || base === ''
        ? '(없음)'
        : await git.rangeDiff(git.repoDir(s.projectPath), base, s.headSha, 20_000).catch(() => '(PR 변경을 읽지 못함)');
    const cur = this.#stillFixing(id);
    if (cur === null) {
      throw new Error('PR 수정이 멈춤');
    }
    cur.claudeSessionId = this.#newId();
    sessions.update(cur);
    events.emit(id, INFO, `이어 쓸 수정 세션이 없어 새 세션(${cur.claudeSessionId})에 PR 맥락을 넣어 다시 시작합니다`);
    return this.#runAgent(cur, label, false, this.#config.fixTools, `${prompts.prFreshPrompt(cur, diff)}\n${prompt}`, true);
  }

  /** PR 수정 뒤 봇 검사(바뀐 파일 기준). 멈췄으면 null. */
  async #prChecks(id: number, dir: string): Promise<{ readonly ok: boolean; readonly report: string } | null> {
    const { git, verifier, events } = this.#d;
    const s = this.#stillFixing(id);
    if (s === null) {
      return null;
    }
    const changed = await git.changedFiles(dir);
    const checks = await verifier.runChecks(dir, s.projectPath, changed, () => this.#stillFixing(id) === null);
    if (this.#stillFixing(id) === null) {
      return null; // 멈춘 검사의 결과는 남기지 않는다
    }
    for (const c of checks) {
      events.emit(
        id,
        c.ok || c.skipped ? INFO : ERROR,
        `[${checkStatus(c)}] ${c.name}${c.skipped ? '' : ` (${Math.floor(c.elapsedMs / 1000)}s)`}`,
        c.output,
      );
    }
    return { ok: allOk(checks), report: checkReport(checks) };
  }

  /** 끝난 세션의 PR 확인 기록(메모리)을 지운다. */
  #forgetPrChecks(id: number): void {
    this.#lastPrCheck.delete(id);
    this.#lastReadError.delete(id);
    this.#lastJudgeError.delete(id);
    this.#lastPresenceError.delete(id);
    this.#readFailingSince.delete(id);
    this.#readFailTold.delete(id);
    this.#checksUnreadableSince.delete(id);
    this.#rerunAfterPass.delete(id);
  }

  // ---------------------------------------------------------------- 끊긴 수정의 처리

  /**
   * 수정 세션이 비정상으로 끝났을 때(상한·한도·오류) 작업트리에 변경이 있으면 버리지 않고 리뷰 대기로 넘긴다 —
   * 사용자가 diff 를 보고 「피드백: 이어서 진행」으로 같은 에이전트 세션을 이을 수 있다. 변경이 없으면 false(→ 실패 처리).
   */
  async #interruptedToReview(s: IssueSession, reason: string): Promise<boolean> {
    const { git, events, sessions } = this.#d;
    if (this.#abortRequested.has(s.id)) {
      return false;
    }
    let stat: string;
    try {
      stat = await git.diffStat(this.#dirOf(s));
    } catch {
      return false;
    }
    if (stat.trim() === '') {
      return false;
    }
    events.emit(s.id, ERROR, `수정 단계 중단: ${reason} — 작업트리 변경을 보존하고 리뷰 대기로 넘깁니다`, stat);
    // 앞 회차의 진짜 요약(## 변경 요약 / ## 커밋 메시지)이 있으면 지우지 않는다 — 안내문이 커밋 제목·PR 본문으로 올라간 일이 있었다
    const note =
      `## 중단 안내\n⏱ ${reason}\n세션이 중간에 끊겨 이번 라운드의 보고가 없습니다. 아래 diff --stat 과 대시보드 diff 로 확인하세요.\n` +
      '이어서 하려면 「피드백: 이어서 진행」(같은 세션을 재개해 남은 작업을 계속), 이대로 올리려면 「진행」(푸시 전에 변경 요약을 다시 생성합니다).';
    const prev = s.changeSummary;
    s.changeSummary = prev !== null && hasRealSummary(prev) ? `${prev.trim()}\n\n${note}` : note;
    sessions.update(s);
    await this.#toReviewWait(s, null);
    return true;
  }

  // ---------------------------------------------------------------- 대상 프로젝트(구현은 IssueProjects)

  get projects(): IssueProjects {
    return this.#d.projects;
  }

  // ---------------------------------------------------------------- 도우미

  /**
   * 푸시 직전: 변경 요약에 에이전트의 진짜 보고가 없으면(중단·한도로 끊김) 읽기 전용 에이전트 세션이 작업트리 diff 를 보고
   * 「## 변경 요약 / ## 커밋 메시지」를 새로 쓴다. 실패하면 있던 내용 그대로(커밋 메시지는 기본 제목).
   */
  async #ensureChangeSummary(s: IssueSession): Promise<void> {
    const { git, events, agent, prompts, sessions } = this.#d;
    if (hasRealSummary(s.changeSummary)) {
      return;
    }
    const id = s.id;
    const dir = this.#dirOf(s);
    const stat = await git.diffStat(dir);
    const diff = await git.diff(dir, 60_000);
    const prompt =
      `작업트리의 변경을 보고 보고서를 작성하세요(코드를 수정하지 마세요). 이 변경은 이슈 '${s.issueTitle}' 에 대한 것입니다.\n\n` +
      `--- git diff --stat ---\n${stat}\n\n--- git diff (앞부분, 생략될 수 있음) ---\n${diff}` +
      '\n\n다음 형식으로만 출력하세요(전체 1500자 이내):\n## 변경 요약\n(모듈/파일 묶음별 한 줄씩, 무엇을 왜 바꿨는지)\n' +
      `## 커밋 메시지\n(첫 줄은 \`feat|fix|docs|style|refactor|test|chore: 제목\`(50자 이내, 이 작업은 ${commitTypeFor(s.workType)}` +
      ` 권장), 빈 줄, 본문 2~5줄. 마지막 줄에 'Resolves #${s.issueNumber}')`;
    events.emit(id, INFO, '변경 요약이 없어 diff 로 다시 생성합니다(읽기 전용 세션)');
    const summarySession = this.#newId();
    this.#reviewerSessions.set(id, summarySession); // 중단이 이 세션도 끝낼 수 있게
    try {
      const r = await agent.run({
        cwd: dir,
        sessionId: summarySession,
        resume: false,
        allowedTools: this.#config.analyzeTools,
        readDirs: this.#d.refs.referenceDirs(id),
        systemAppend: prompts.systemPrompt(s),
        prompt,
        listener: (kind, message, detail) => {
          events.emit(id, kind, message, detail);
        },
        stage: 'ANALYZE',
      });
      events.emit(id, CLAUDE, doneLine('변경 요약 생성', r, false), r.text);
      if (!r.error && hasRealSummary(r.text)) {
        const prev = s.changeSummary;
        const note = prev === null ? '' : section(prev, '중단 안내');
        s.changeSummary = r.text.trim() + (note.trim() === '' || note === prev?.trim() ? '' : `\n\n## 중단 안내\n${note}`);
        sessions.update(s);
      }
    } catch (e) {
      events.emit(id, ERROR, `변경 요약 생성 실패(기존 내용으로 진행): ${abbreviate(messageOf(e), 200)}`);
    } finally {
      this.#reviewerSessions.delete(id);
    }
  }

  #commitMessage(s: IssueSession): string {
    const summary = s.changeSummary;
    // 「## 커밋 메시지」 절이 없으면 section() 이 본문 전체를 돌려준다 → 그대로 쓰면 보고서 전체가 커밋 제목이 된다 → 기본 제목으로
    const hasCommitSection = summary !== null && /^##\s*커밋 메시지\s*$/m.test(summary);
    const sec = hasCommitSection ? section(summary, '커밋 메시지') : '';
    let msg = sec.replace(/^```.*$/gm, '').trim();
    if (msg.length < 8) {
      msg = `${commitTypeFor(s.workType)}: ${abbreviate(s.issueTitle, 60)} (#${s.issueNumber})\n\nResolves #${s.issueNumber}`;
    } else if (!closesIssue(msg, s.issueNumber)) {
      // 이슈는 GitHub 정책으로 닫는다: 이 커밋이 기본 브랜치에 병합되면 닫는 낱말(Resolves)이 이슈를 닫는다
      msg = `${msg}\n\nResolves #${s.issueNumber}`;
    }
    // 첫 줄을 컨벤션 유형 접두어로 맞춘다(모델이 빠뜨렸을 때)
    const nl = msg.indexOf('\n');
    const head = nl < 0 ? msg : msg.slice(0, nl);
    const rest = nl < 0 ? '' : msg.slice(nl);
    return conventionalTitle(head, s.workType) + rest;
  }

  /** PR 본문·이슈 코멘트 서명에 쓰는 에이전트 이름 — 커밋 작성자(`ISSUE_GIT_USER_NAME`)와 같게. */
  #agentName(): string {
    const name = this.#config.gitUserName.trim();
    return name === '' ? 'dev-agent' : name;
  }

  async #safeNotes(projectPath: string, issueNumber: number): Promise<string[]> {
    try {
      return await this.#d.github.issueNotes(projectPath, issueNumber, 30);
    } catch {
      return []; // 코멘트를 못 읽어도 분석은 한다
    }
  }

  /** 칸을 차지하는 세션 수(§1-2 — CI_WAIT·MERGE_WAIT 는 빼고). */
  #activeCount(): number {
    return this.#d.sessions.findActiveAll().filter(holdsSlot).length;
  }
}

function newSession(p: Project, is: Issue) {
  return {
    projectPath: p.path,
    issueNumber: is.iid,
    issueTitle: is.title,
    issueUrl: is.webUrl,
    defaultBranch: p.defaultBranch,
    state: NEW,
  };
}

/** 봇이 이 PR 에 푸시한 SHA 들(`pushed_shas` JSON 배열). 읽지 못하면 빈 목록. */
/** PR 의 대상(기준) 브랜치 — 푸시가 `base_branch` 를 정한다. 모르면 빈 글. */
function prBaseOf(s: Pick<IssueSession, 'baseBranch' | 'defaultBranch'>): string {
  return s.baseBranch ?? s.defaultBranch ?? '';
}

/** 병합 시도 기록 셋(`merge_attempt_sha`·`_at`·`_kind`)을 함께 지운다(계획 9-5 — 저장은 부르는 쪽이). */
function clearAttempt(s: IssueSession): void {
  s.mergeAttemptSha = null;
  s.mergeAttemptAt = null;
  s.mergeAttemptKind = null;
}

function pushedOf(s: Pick<IssueSession, 'pushedShas'>): string[] {
  try {
    const v: unknown = JSON.parse(s.pushedShas);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function isQueuedState(state: string): boolean {
  return state === NEW || state === PREPARING || state === READY;
}

function validRepoPath(p: string): boolean {
  try {
    ownerRepo(p);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `■ 코드 수정 완료 · 12턴 · 도구 30회 · 토큰 in=… out=… · 95s`. **화면이 읽는 고정 형식**이다. */
function doneLine(label: string, r: RunResult, withTools: boolean): string {
  const tools = withTools ? ` · 도구 ${r.toolCalls}회` : '';
  const done = withTools ? `${label} 완료` : label;
  return `■ ${done} · ${r.turns}턴${tools} · ${tokensText(r)} · ${Math.floor(r.elapsedMs / 1000)}s${r.error ? ' · 오류' : ''}`;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
