import type {
  AgentDiff,
  AgentOverview,
  CiCheckView,
  CiDetail,
  IssueSessionView,
  MergeGateItemView,
  MergeGateView,
  OpenIssueItem,
  OpenIssueList,
  PrReviewView,
  RunningInfo,
} from '@api/agent.ts';
import type { IssueEventView } from '@api/common.ts';
import { RESEARCH_EVENT_BASE } from '@api/research.ts';
import type { RepoListItem } from '@api/settings.ts';

import { ago, dur, fmt, kfmt, STATE_NAMES } from '../../lib/format.ts';

/**
 * 에이전트 화면의 계산(순수 함수 — 시험한다). 옛 `agent.html` 의 같은 이름 함수와 같은 규칙.
 */

/** 스테퍼의 단계(칸 수는 화면이 `.steps` 의 `--n` 으로 넘긴다 — CSS 에 박아 둔 수가 없다) */
export const STEPS: readonly { readonly k: string; readonly n: string; readonly wait?: true }[] = [
  { k: 'ANALYZING', n: '분석' },
  { k: 'DESIGN_WAIT', n: '설계 확인', wait: true },
  { k: 'FIXING', n: '코드 수정' },
  { k: 'VERIFYING', n: '검증' },
  { k: 'REVIEW_WAIT', n: '리뷰 확인', wait: true },
  { k: 'PUSHING', n: '푸시 · PR' },
  { k: 'DONE', n: '완료' },
];
export const ORDER: Readonly<Record<string, number>> = {
  NEW: 0,
  PREPARING: 1,
  ANALYZING: 1,
  READY: 2,
  DESIGN_WAIT: 2,
  FIXING: 3,
  VERIFYING: 4,
  REVIEW_WAIT: 5,
  PUSHING: 6,
  DONE: 7,
};
/**
 * PR 뒤 자동화를 켠 세션의 스테퍼(§7, 열 칸): … 푸시 · PR → CI(↔ PR 수정, 「n회차」) → 리뷰(3.6.0, 「n회차」) → 병합 확인 → 완료.
 * 리뷰 수준이 「끔」이거나 CI 가 통과하지 못해 리뷰 없이 병합 대기로 간 세션은 리뷰 칸을 시간 없이 지나간다(자동으로 넘어간 설계 확인 칸과 같다).
 */
export const PR_STEPS: readonly { readonly k: string; readonly n: string; readonly wait?: true }[] = [
  ...STEPS.slice(0, -1),
  { k: 'CI_WAIT', n: 'CI' },
  { k: 'PR_REVIEWING', n: '리뷰' },
  { k: 'MERGE_WAIT', n: '병합 확인', wait: true },
  { k: 'DONE', n: '완료' },
];
export const PR_ORDER: Readonly<Record<string, number>> = {
  ...ORDER,
  CI_WAIT: 7,
  PR_FIXING: 7,
  PR_REVIEWING: 8,
  MERGE_WAIT: 9,
  MERGING: 9,
  DONE: 10,
};
/** 스테퍼에서 다른 칸에 함께 드는 상태: PR 수정(CI 실패·리뷰 지적·피드백)은 CI 칸, 병합 중은 병합 확인 칸. */
const STEP_OF_STATE: Readonly<Record<string, string>> = { PR_FIXING: 'CI_WAIT', MERGING: 'MERGE_WAIT' };
const PR_STATES: ReadonlySet<string> = new Set(['CI_WAIT', 'PR_REVIEWING', 'PR_FIXING', 'MERGE_WAIT', 'MERGING']);

type StepSession = Pick<IssueSessionView, 'state'> & Partial<Pick<IssueSessionView, 'prAutomation' | 'ciFixRounds' | 'reviewFixRounds'>>;

/** 세션의 스테퍼 칸과 순서. PR 뒤 자동화를 켜고 PR 을 올린 세션(PUSHING 에서 떠 둔 `prAutomation`)만 긴 스테퍼다. */
export function stepsFor(s: StepSession): { readonly steps: typeof STEPS; readonly order: Readonly<Record<string, number>> } {
  return s.prAutomation === true || PR_STATES.has(s.state) ? { steps: PR_STEPS, order: PR_ORDER } : { steps: STEPS, order: ORDER };
}
/** 활동 로그 줄 머리의 기호 */
export const ICON: Readonly<Record<string, string>> = {
  STATE: '⇢',
  INFO: 'ℹ',
  REPLY: '💬',
  CLAUDE: '✦',
  TOOL: '›',
  TOOL_RESULT: '↳',
  TEXT: '…',
  GIT: '⎇',
  REMOTE: '⬡',
  ERROR: '✖',
};
/** 타임라인에서 빼는 종류(활동 로그에만) */
export const HIDDEN_TL: ReadonlySet<string> = new Set(['TOOL', 'TOOL_RESULT', 'TEXT']);
/** 이슈 세션 이벤트의 세션 id 는 이보다 작다(리서치·플랫폼 관리·작업 공간은 10억 이상) */
export const ISSUE_EVENT_MAX = RESEARCH_EVENT_BASE;

export const isActive = (st: string | null | undefined): boolean => !(st === 'DONE' || st === 'FAILED' || st === 'ABORTED');
export const isWaiting = (st: string | null | undefined): boolean => st === 'DESIGN_WAIT' || st === 'REVIEW_WAIT' || st === 'MERGE_WAIT';
export const repoName = (path: string): string => path.split('/').pop() ?? path;
export const stateName = (st: string): string => STATE_NAMES[st] ?? st;

// ---------------------------------------------------------------- 주소

/** 주소의 세션: `#s=<세션 id>` 또는 `#ref=<owner/repo#번호>`(알림함의 이슈 알림 — 그 이슈의 가장 최근 세션). */
export type HashTarget = { readonly kind: 'id'; readonly id: number } | { readonly kind: 'ref'; readonly ref: string } | null;

export function parseHash(hash: string): HashTarget {
  const m = /#s=(\d+)/.exec(hash);
  if (m !== null) {
    return { kind: 'id', id: Number(m[1]) };
  }
  const r = /#ref=([^&]+)/.exec(hash);
  if (r === null) {
    return null;
  }
  let ref = r[1] ?? '';
  try {
    ref = decodeURIComponent(ref);
  } catch {
    // 잘못된 % 표기 — 글자 그대로
  }
  return { kind: 'ref', ref };
}

/** 주소가 가리키는 세션 id. `#ref=` 는 목록에서 찾는다(없으면 null). `#s=` 는 목록에 없어도 그 id. */
export function hashSession(
  hash: string,
  sessions: readonly Pick<IssueSessionView, 'id' | 'projectPath' | 'issueNumber'>[],
): number | null {
  const t = parseHash(hash);
  if (t === null) {
    return null;
  }
  if (t.kind === 'id') {
    return t.id;
  }
  return refSession(t.ref, sessions);
}

/** `owner/repo#번호` 이슈의 세션 id(목록에 없으면 null) */
export function refSession(ref: string, sessions: readonly Pick<IssueSessionView, 'id' | 'projectPath' | 'issueNumber'>[]): number | null {
  return sessions.find((s) => `${s.projectPath}#${s.issueNumber}` === ref)?.id ?? null;
}

/**
 * 처음 고를 세션: 주소의 세션(목록에 있을 때) → 대표 세션(확인 대기 먼저) → 맨 위. 목록이 비었으면 null.
 * `exclude` 는 열어 보니 없던 세션(주소가 가리킨 지워진 세션 — 다시 고르지 않는다).
 */
export function initialSession(
  hash: string,
  ov: Pick<AgentOverview, 'sessions' | 'activeId'>,
  exclude: number | null = null,
): number | null {
  const sessions = ov.sessions.filter((s) => s.id !== exclude);
  const h = hashSession(hash, sessions);
  if (h !== null && sessions.some((s) => s.id === h)) {
    return h;
  }
  if (ov.activeId !== null && ov.activeId !== exclude) {
    return ov.activeId;
  }
  return sessions[0]?.id ?? null;
}

// ---------------------------------------------------------------- 세션 목록 · 프로젝트 거르기

export interface FilterChoices {
  /** 거르기 상자를 보일지(프로젝트가 둘 이상일 때) */
  readonly show: boolean;
  /** 지금 적용되는 값('' = 전체) — 고른 값이 목록에 없으면 '' */
  readonly value: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
}

/** 거르기 선택지: 대상 프로젝트 + 세션에 남아 있는 프로젝트(이름 옆에 세션 수). */
export function filterChoices(
  projects: readonly string[],
  sessions: readonly Pick<IssueSessionView, 'projectPath'>[],
  chosen: string,
): FilterChoices {
  const counts = new Map<string, number>();
  sessions.forEach((s) => counts.set(s.projectPath, (counts.get(s.projectPath) ?? 0) + 1));
  const all = [...new Set([...projects, ...counts.keys()])];
  if (all.length < 2) {
    return { show: false, value: '', options: [] };
  }
  return {
    show: true,
    value: all.includes(chosen) ? chosen : '',
    options: [
      { value: '', label: `전체 프로젝트 (${sessions.length})` },
      ...all.map((p) => ({ value: p, label: `${repoName(p)} (${counts.get(p) ?? 0})` })),
    ],
  };
}

// ---------------------------------------------------------------- 세션 상세 · 이벤트 합치기

/** 화면이 들고 있는 세션(조회 결과 + 실시간으로 더한 이벤트). */
export interface SessionData {
  readonly id: number;
  readonly session: IssueSessionView;
  /** id 순(실시간 이벤트와 조회 결과를 섞어도) */
  readonly events: readonly IssueEventView[];
  /**
   * 조회 커서: 서버에서 받아 온 이벤트의 가장 큰 id. 다음 증분 조회(`afterId`)가 여기서부터 읽는다.
   * 실시간 이벤트는 커서를 옮기지 않는다 — 조회 중에 놓친 이벤트가 있어도 다음 조회가 메운다.
   */
  readonly lastEventId: number;
  /** PR 리뷰 기록(최근 순 — 세션 상세 응답의 것 그대로). 조회할 때마다 통째로 바꾼다 */
  readonly reviews: readonly PrReviewView[];
}

/**
 * id 로 겹침을 빼고 id 순으로. id 가 없는 이벤트(기록 실패 — 실시간으로만 받는다)는 받은 자리에 둔다: 앞에 있던 이벤트 바로 뒤
 * (끝에 모아 두면 뒤에 온 이벤트들이 그 위로 쌓여 오래된 오류가 가장 새 일처럼 보인다).
 */
export function byId(events: readonly IssueEventView[]): IssueEventView[] {
  const seen = new Set<number>();
  const out: { e: IssueEventView; key: number }[] = [];
  let before = 0;
  for (const e of events) {
    if (e.id > 0) {
      if (seen.has(e.id)) {
        continue;
      }
      seen.add(e.id);
      before = e.id;
    }
    out.push({ e, key: e.id > 0 ? e.id : before + 0.5 });
  }
  return out.sort((a, b) => a.key - b.key).map((x) => x.e); // 안정 정렬 — 같은 자리의 기록 실패 이벤트는 받은 순서대로
}

/**
 * 조회 결과를 합친다. 같은 세션이면 가지고 있던 이벤트(실시간으로 받은 것 포함)와 섞어 id 순으로 — 다시 연결된 뒤 밀린 이벤트를
 * 읽어 와도 그 사이 실시간으로 먼저 온 것보다 앞에 놓인다. `full` 이면 조회 결과가 기준이고, 가지고 있던 것 중 조회 범위 밖
 * (받은 가장 큰 id 보다 새 것)만 남긴다. 다른 세션이면 새로 시작한다.
 * 리뷰 기록(`reviews`)은 응답의 것으로 통째로 바꾼다(증분이 없다 — 최근 20건). 응답에 없으면(배열이 아님) 같은 세션의 것을 그대로 둔다.
 */
export function mergeSession(
  prev: SessionData | null,
  id: number,
  session: IssueSessionView,
  events: readonly IssueEventView[],
  full: boolean,
  reviews?: readonly PrReviewView[] | null,
): SessionData {
  const same = prev !== null && prev.id === id;
  const fetchedMax = events.reduce((a, e) => Math.max(a, e.id), 0);
  let merged: IssueEventView[];
  if (!same) {
    merged = byId(events);
  } else if (full) {
    merged = byId([...events, ...prev.events.filter((e) => e.id > fetchedMax)]);
  } else {
    merged = byId([...prev.events, ...events]);
  }
  const lastEventId = Math.max(fetchedMax, same && !full ? prev.lastEventId : 0);
  return { id, session, events: merged, lastEventId, reviews: Array.isArray(reviews) ? reviews : same ? prev.reviews : [] };
}

/** 실시간 이벤트를 더한다(이 세션의 것이 아니거나 이미 있으면 그대로 돌려준다). 조회 커서는 옮기지 않는다. */
export function addLiveEvent(prev: SessionData, e: IssueEventView): SessionData {
  if (e.sessionId !== prev.id || (e.id > 0 && prev.events.some((x) => x.id === e.id))) {
    return prev;
  }
  return { ...prev, events: byId([...prev.events, e]) };
}

/**
 * 목록 조회로 본 세션이 화면의 것과 다를 때 어떻게 다시 읽을지: 같으면 none, 바뀌었으면 증분(inc),
 * 끝난 세션이 다시 시작됐으면 처음부터(full — 다시 시작하면 서버가 앞 회차의 이벤트를 지운다).
 */
export function reloadNeed(
  shown: Pick<IssueSessionView, 'state' | 'updatedAt'>,
  row: Pick<IssueSessionView, 'state' | 'updatedAt'>,
): 'none' | 'inc' | 'full' {
  if (shown.state === row.state && shown.updatedAt === row.updatedAt) {
    return 'none';
  }
  return !isActive(shown.state) && isActive(row.state) ? 'full' : 'inc';
}

/**
 * 증분 조회(`afterId`) 응답을 어떻게 다룰지.
 * - drop: 같은 세션을 처음부터 읽는 중이다 — 그 조회가 이 응답보다 새 것을 가져오고 스스로 메운다(먼저 온 증분이 반영되면
 *   순번 확인에 걸려 처음부터 읽은 결과가 버려진다).
 * - full: 화면의 세션은 끝났는데 응답은 진행 중이다 — 다시 시작됐다. 서버가 앞 회차의 이벤트를 지웠으니 합치지 말고 처음부터
 *   (합치면 앞 회차의 로그가 남고, 그 뒤 목록 조회는 이미 진행 중인 상태를 보고 다시 읽지 않는다).
 * - apply: 합친다.
 */
export function incrementalVerdict(
  shown: Pick<IssueSessionView, 'state'>,
  fetched: Pick<IssueSessionView, 'state'>,
  fullInFlight: boolean,
): 'apply' | 'drop' | 'full' {
  if (fullInFlight) {
    return 'drop';
  }
  return !isActive(shown.state) && isActive(fetched.state) ? 'full' : 'apply';
}

// ---------------------------------------------------------------- 단계 · 모델 아바타

export interface StepModel {
  readonly model: string;
  readonly effort: string;
  readonly runs: number;
}

/**
 * 「▶ <작업> 시작 (model/effort, …)」 의 작업 이름으로 단계를 정한다(분석·선분석·재설계 → 분석, 수정 → 코드 수정, 리뷰 → 검증,
 * PR 리뷰(「PR 리뷰 n회차」) → 리뷰, PR 수정(CI 수정·리뷰 지적 반영·PR 피드백·PR 검사) → CI).
 * PR 단계의 이름은 앞머리로만 본다(뒤의 회차·덧붙임 글자가 달라져도 같은 칸) — 「리뷰」·「수정」 낱말 규칙보다 먼저.
 */
export function stepOfLabel(label: string): string | null {
  if (/^PR 리뷰/.test(label)) {
    return 'PR_REVIEWING'; // 「리뷰」 글자에 끌려 검증 칸(독립 리뷰어)으로 가지 않게
  }
  if (/^(CI 수정|리뷰 지적|PR 피드백|PR 검사)/.test(label)) {
    return 'CI_WAIT'; // PR 수정(S11 의 이름) — 「수정」·「리뷰」 글자에 끌려 코드 수정·검증 칸으로 가지 않게 맨 앞에서
  }
  if (/^설계 수정/.test(label)) {
    return 'ANALYZING'; // 재설계(「설계 수정 n」) — 「수정」 글자에 끌려 코드 수정 칸으로 가지 않게
  }
  if (/리뷰/.test(label)) {
    return 'VERIFYING';
  }
  if (/수정/.test(label)) {
    return 'FIXING';
  }
  return /분석|설계/.test(label) ? 'ANALYZING' : null;
}

/**
 * 단계별로 쓴 모델. 뒤이어 「→ 'opus' 로 대체 실행」 경고가 오면 그 단계의 모델을 대체 모델로 바꾼다.
 * 돌려주는 순서는 단계를 마지막으로 돌린 순서다(마지막 것이 「마지막으로 돌린 단계」 — 피드백으로 수정을 다시 돌리면 수정이 뒤로).
 */
export function stepModels(events: readonly Pick<IssueEventView, 'kind' | 'message'>[]): Map<string, StepModel> {
  const out = new Map<string, StepModel>();
  let lastStep: string | null = null;
  for (const e of events) {
    const msg = e.message ?? '';
    if (e.kind === 'CLAUDE') {
      const m = /^▶\s*(.+?)\s*시작\s*\(([a-z0-9.-]+)\/([a-z]+)/.exec(msg);
      const k = m === null ? null : stepOfLabel(m[1] ?? '');
      if (m === null || k === null) {
        continue;
      }
      lastStep = k;
      const runs = (out.get(k)?.runs ?? 0) + 1;
      out.delete(k); // 다시 돌린 단계를 맨 뒤로(Map 은 처음 넣은 자리를 지킨다)
      out.set(k, { model: m[2] ?? '', effort: m[3] ?? '', runs });
    } else if (e.kind === 'ERROR' && lastStep !== null) {
      const f = /→\s*'([a-z0-9.-]+)'\s*로 대체 실행/.exec(msg);
      const cur = out.get(lastStep);
      if (f !== null && cur !== undefined) {
        out.set(lastStep, { ...cur, model: f[1] ?? cur.model });
      }
    }
  }
  return out;
}

export interface StepView {
  readonly k: string;
  readonly n: string;
  /** stp 다음에 붙는 클래스(done · cur · cur wait · fail) */
  readonly cls: string;
  readonly mark: string;
  /** 그 단계에 머문 시간 */
  readonly du: string;
  /** 단계에서 쓴 모델(노드 툴팁) */
  readonly title: string | null;
  /** CI 칸(자동 PR 수정 회차)·리뷰 칸(리뷰 회차)의 「n회차」 — 걸린 시간 아래에 그린다(노드 위는 아바타가 서는 자리). 없으면 '' */
  readonly round: string;
}

/**
 * 지금까지의 리뷰 회차: 리뷰 기록(`pr_review` 행)의 가장 큰 회차와 활동 줄 「▶ PR 리뷰 n회차 시작」의 가장 큰 n 중 큰 쪽.
 * 기록은 리뷰가 끝난 뒤에 생기므로 도는 중인 회차는 활동 줄에서 읽는다. 없으면 0.
 */
export function reviewRound(
  events: readonly Pick<IssueEventView, 'kind' | 'message'>[],
  reviews: readonly Pick<PrReviewView, 'round'>[] = [],
): number {
  let n = reviews.reduce((a, r) => Math.max(a, Number.isInteger(r.round) ? r.round : 0), 0);
  for (const e of events) {
    const m = e.kind === 'CLAUDE' ? /^▶\s*PR 리뷰\s*(\d+)\s*회차/.exec(e.message ?? '') : null;
    if (m !== null) {
      n = Math.max(n, Number(m[1]));
    }
  }
  return n;
}

/**
 * 스테퍼: 단계마다 상태·머문 시간·쓴 모델, 진행선 비율(0~1). 머문 시간은 상태 이벤트(STATE — `detail` 이 상태, 없으면 글의 → 뒤)
 * 사이의 간격이고, 진행 중인 마지막 단계는 지금까지. 실패·중단이면 실패한 단계에 ! 를 단다.
 * 칸은 세션마다 다르다(`stepsFor` — PR 뒤 자동화 세션은 CI·리뷰·병합 확인 칸이 더 있다). PR 수정에 머문 시간은 CI 칸에 든다.
 * 「n회차」: CI 칸은 자동 PR 수정 회차(CI 수정 + 리뷰 지적 반영), 리뷰 칸은 리뷰 회차(`reviews` — 세션 상세의 리뷰 기록, 없으면 활동 줄만 본다).
 */
export function stepsView(
  s: StepSession,
  events: readonly Pick<IssueEventView, 'kind' | 'message' | 'detail' | 'createdAt'>[],
  now: number,
  reviews: readonly Pick<PrReviewView, 'round'>[] = [],
): { readonly steps: StepView[]; readonly progress: number } {
  const { steps: list, order } = stepsFor(s);
  const cur = order[s.state] ?? 0;
  const terminal = s.state === 'FAILED' || s.state === 'ABORTED';
  const stateEv = events
    .filter((e) => e.kind === 'STATE')
    .map((e) => ({ st: e.detail || (e.message ?? '').split('→').pop()?.trim() || '', t: new Date(e.createdAt).getTime() }));
  const spent = new Map<string, number>();
  stateEv.forEach((x, i) => {
    const next = stateEv[i + 1];
    const end = next !== undefined ? next.t : !terminal && s.state !== 'DONE' ? now : x.t;
    const k = STEP_OF_STATE[x.st] ?? x.st; // PR 수정에 머문 시간은 CI 칸에
    // 지금 시각이 막 온 상태 이벤트보다 앞설 수 있다(몇 초마다 고치는 시계·서버와 브라우저의 시계 차) — 빼지 않게 0 아래로 내리지 않는다
    spent.set(k, (spent.get(k) ?? 0) + Math.max(0, end - x.t));
  });
  let failAt: string | null = null;
  if (terminal) {
    for (let i = stateEv.length - 1; i >= 0; i--) {
      const st = stateEv[i]?.st ?? '';
      if (order[st] !== undefined && st !== 'NEW') {
        failAt = STEP_OF_STATE[st] ?? st;
        break;
      }
    }
  }
  const failOrder = failAt === null ? null : (order[failAt] ?? null);
  const models = stepModels(events);
  const fixRounds = (s.ciFixRounds ?? 0) + (s.reviewFixRounds ?? 0);
  const reviewed = list === PR_STEPS ? reviewRound(events, reviews) : 0;
  const steps = list.map((x, i): StepView => {
    const o = order[x.k] ?? 0;
    let cls = '';
    let mark = String(i + 1);
    if (terminal) {
      if (x.k === failAt) {
        cls = 'fail';
        mark = '!';
      } else if (failOrder !== null && o < failOrder) {
        cls = 'done';
        mark = '✓';
      }
    } else if (s.state === 'DONE' || o < cur) {
      cls = 'done';
      mark = '✓';
    } else if (o === cur) {
      cls = x.wait && s.state === x.k ? 'cur wait' : 'cur'; // READY(설계 준비됨)·MERGING 은 그 칸이지만 기다리는 것이 아니다
    }
    const m = models.get(x.k);
    const ms = spent.get(x.k);
    if (x.k === 'PR_REVIEWING' && cls === 'done' && ms === undefined && reviewed === 0) {
      // 리뷰 없이 지나갔다(CI 수정 상한·충돌·리뷰 끔·설정 파일·크기 …) — ✓ 는 「리뷰 통과」로 읽힌다
      cls = 'done skip';
      mark = '–';
    }
    const n = x.k === 'CI_WAIT' ? fixRounds : x.k === 'PR_REVIEWING' ? reviewed : 0;
    const round = n > 0 ? `${n}회차` : '';
    const title = cls === 'done skip' ? '리뷰하지 않고 지나감' : m === undefined ? null : `${m.model} / ${m.effort} · ${m.runs}회 실행`;
    return { k: x.k, n: x.n, cls, mark, du: ms ? dur(ms) : '', title, round };
  });
  const segs = list.length - 1;
  const prog = s.state === 'DONE' ? segs : Math.max(0, Math.min(segs, terminal ? (failOrder !== null ? failOrder - 1 : 0) : cur - 1));
  return { steps, progress: prog / segs };
}

export const STAGE_KO: Readonly<Record<string, string>> = {
  ANALYZE: '기획 · 분석/설계',
  FIX: '개발 · 코드 수정',
  VERIFY: '테스트 · 독립 리뷰',
  REVIEW: '리뷰 · PR 리뷰',
};
const STAGE_STEP: Readonly<Record<string, string>> = { ANALYZE: 'ANALYZING', FIX: 'FIXING', VERIFY: 'VERIFYING', REVIEW: 'PR_REVIEWING' };
/** 단계별 통상 소요(분석 6분·개발 40분·검증 8분·PR 리뷰 3분) — 지나면 85% 근처에서 멈춘다 */
const STAGE_TAU: Readonly<Record<string, number>> = { ANALYZE: 6 * 60e3, FIX: 40 * 60e3, VERIFY: 8 * 60e3, REVIEW: 3 * 60e3 };

export interface RiderView {
  /** run(실행 중 — 통통 튄다) · idle(확인 대기 — 조는 모습) */
  readonly mode: 'run' | 'idle';
  readonly model: string;
  /** 꼬리표 글 */
  readonly info: string;
  readonly title: string;
  /** .flow 안의 가로 위치(CSS) */
  readonly left: string;
  /** 걸린 시간 · 진행률 추정(실행 중일 때만) */
  readonly elapsed: string;
}

/**
 * 스테퍼 위의 아바타: 실행 중이면 그 단계 위에서 다음 노드 쪽으로 천천히(1-e^(-경과/τ), 최대 85% — 도착은 상태 전이 때만),
 * 확인 대기면 그 단계 위에 서 있다. 끝난 세션은 null. 모델은 실행 중 모델 > 마지막으로 돌린 단계의 모델 > opus.
 */
export function riderView(
  s: StepSession,
  ri: RunningInfo | null,
  events: readonly Pick<IssueEventView, 'kind' | 'message'>[],
  now: number,
): RiderView | null {
  if (!isActive(s.state)) {
    return null;
  }
  const { steps: list, order } = stepsFor(s);
  // PR 수정의 실행 단계는 FIX(봇 검사 뒤의 재수정 포함)지만 아바타는 CI 칸에, PR 리뷰는 어느 차례든 리뷰 칸에 선다.
  // 실행 단계의 칸이 이 세션의 스테퍼에 없으면(-1) 상태의 칸으로
  const stepKey =
    s.state === 'PR_FIXING' ? 'CI_WAIT' : s.state === 'PR_REVIEWING' ? 'PR_REVIEWING' : ri === null ? undefined : STAGE_STEP[ri.stage];
  const byStage = stepKey !== undefined ? list.findIndex((x) => x.k === stepKey) : -1;
  let idx = byStage >= 0 ? byStage : (order[s.state] || 1) - 1;
  idx = Math.max(0, Math.min(list.length - 1, idx));
  const used = [...stepModels(events).values()];
  const model = ri !== null ? ri.model : (used[used.length - 1]?.model ?? 'opus');
  const elapsed = ri !== null ? now - ri.startedAt : 0;
  const frac = ri !== null ? Math.min(0.85, 1 - Math.exp(-elapsed / (STAGE_TAU[ri.stage] ?? 600e3))) : 0;
  const stage = ri === null ? '' : (STAGE_KO[ri.stage] ?? ri.stage);
  return {
    mode: ri !== null ? 'run' : 'idle',
    model,
    info: ri !== null ? `${model} · ${ri.effort} · ${stage}` : `${model} · ${stateName(s.state)}`,
    title: ri !== null ? `${model} / ${ri.effort} — ${stage} 실행 중` : `${model} — ${stateName(s.state)}`,
    left: `calc(10px + (100% - 20px) * ${(idx + 0.5 + frac) / list.length})`,
    elapsed: ri !== null ? `${dur(elapsed)} · ${Math.round((frac / 0.85) * 100)}%` : '',
  };
}

// ---------------------------------------------------------------- 머리 · 확인 카드

export interface Stats {
  readonly elapsed: string;
  readonly claudeRuns: number;
  readonly tools: number;
  /** 토큰(입력 ↑ · 출력 ↓) 또는 — */
  readonly tokens: string;
}

/** 구독제라 비용 대신 토큰: Claude 실행 완료 이벤트(「■ …」)의 「토큰 in=N out=M」 합. 걸린 시간은 첫 이벤트부터(진행 중이면 지금까지). */
export function statsOf(
  s: Pick<IssueSessionView, 'state' | 'createdAt' | 'updatedAt'>,
  events: readonly Pick<IssueEventView, 'kind' | 'message' | 'createdAt'>[],
  now: number,
): Stats {
  const claude = events.filter((e) => e.kind === 'CLAUDE' && (e.message ?? '').startsWith('■'));
  let tin = 0;
  let tout = 0;
  for (const e of claude) {
    const m = /토큰 in=(\d+) out=(\d+)/.exec(e.message ?? '');
    if (m !== null) {
      tin += Number(m[1]);
      tout += Number(m[2]);
    }
  }
  const first = new Date(events[0]?.createdAt ?? s.createdAt).getTime();
  const last = isActive(s.state) ? now : new Date(s.updatedAt).getTime();
  return {
    elapsed: dur(last - first),
    claudeRuns: claude.length,
    tools: events.filter((e) => e.kind === 'TOOL').length,
    tokens: tin || tout ? `↑${kfmt(tin)} ↓${kfmt(tout)}` : '—',
  };
}

export interface ActionView {
  /** 카드를 보일지(끝나지 않은 세션) */
  readonly show: boolean;
  readonly waiting: boolean;
  /** 진행·피드백을 막는다(대표 세션이 아니거나 앞 답변을 처리하는 중) */
  readonly blocked: boolean;
  readonly note: string;
}

export function actionView(
  s: Pick<IssueSessionView, 'id' | 'state' | 'projectPath' | 'issueNumber'>,
  ov: Pick<AgentOverview, 'activeIds' | 'busyIds'> | null,
): ActionView {
  const waiting = isWaiting(s.state);
  const mine = ov !== null && ov.activeIds.includes(s.id);
  const busyMine = ov !== null && ov.busyIds.includes(s.id);
  const multi = (ov?.activeIds.length ?? 0) > 1;
  return {
    show: isActive(s.state),
    waiting,
    blocked: !mine || busyMine,
    note:
      waiting && busyMine
        ? '이전 답변을 처리하는 중입니다…'
        : s.state === 'MERGE_WAIT'
          ? multi
            ? `동시 진행 중: 자기방에서는 「병합 ${repoName(s.projectPath)}#${s.issueNumber}」처럼 대상을 붙여 답합니다(병합 대기는 대상이 있어야 합니다)`
            : '메신저 자기방에서는 「병합」「중단」「diff」「피드백: …」 만 인정됩니다(「진행」은 병합이 아닙니다)'
          : waiting
            ? multi
              ? '동시 진행 중: 자기방에서는 「repo#1 진행」처럼 대상을 앞에 붙여 답합니다'
              : '메신저 자기방에서는 「진행」「중단」「diff」「피드백: …」 만 인정됩니다'
            : '',
  };
}

/**
 * 답변(`POST /api/issues-reply`)이 세션에 전달됐는가 — 서버의 답 「… 에 답변을 전달했습니다」로 가린다(화면 계약).
 * 받지 않은 답(지금은 답을 받지 않는 단계, 병합 대기 입력칸의 「병합」·「진행」·「검증」 안내 …)에는 그 말이 없다 —
 * 화면은 그 글을 오류 토스트로 보이고 입력칸을 남긴다.
 */
export const replyDelivered = (result: string | null | undefined): boolean => /전달했습니다/.test(result ?? '');

/**
 * 「중단」 확인 창의 글(에이전트 화면의 확인 카드·홈의 이슈 카드). PR 을 올린 뒤(CI 확인·PR 수정·병합 대기·병합 중)의 중단은
 * PR·브랜치를 남기고 세션만 닫는다 — 지우는 것은 이 PC 의 작업트리뿐이다. 어느 세션인지 모르면(null) PR 전의 글.
 */
export function abortConfirm(s: Pick<IssueSessionView, 'projectPath' | 'issueNumber' | 'state'> | null): string {
  if (s === null) {
    return '진행 중인 이슈를 중단할까요?\n작업트리의 변경은 버려집니다. 실행 중인 작업은 즉시 종료됩니다.';
  }
  const ref = `${s.projectPath}#${s.issueNumber}`;
  if (!PR_STATES.has(s.state)) {
    return `${ref} 를 중단할까요?\n작업트리의 변경은 버려집니다. 실행 중인 작업은 즉시 종료됩니다.`;
  }
  return (
    `${ref} 의 자동 처리를 중단할까요?\n` +
    'PR 과 브랜치는 그대로 남고 이 세션만 닫습니다(이슈도 닫지 않고, PR 에 중단했다는 코멘트를 남깁니다). 이 PC 의 작업트리는 지워져 아직 올리지 않은 변경은 버려집니다. 실행 중인 작업은 즉시 종료됩니다.' +
    (s.state === 'MERGING' ? '\n병합 요청이 이미 나갔으면, 병합되지 않았을 때만 중단됩니다.' : '')
  );
}

/** 브랜치 주소: 이슈 주소(`…/issues/12`)의 저장소 + `/tree/<브랜치>`. http(s) 가 아니면 null. */
export function branchUrl(issueUrl: string | null, branch: string | null): string | null {
  if (!issueUrl || !branch || !/^https?:\/\//.test(issueUrl)) {
    return null;
  }
  return `${issueUrl.replace(/\/issues\/\d+.*$/, '')}/tree/${branch}`;
}

/** 밖으로 여는 링크로 쓸 수 있는 주소(http·https 만) */
export const httpUrl = (u: string | null | undefined): string | null => (u && /^https?:\/\//.test(u) ? u : null);

// ---------------------------------------------------------------- PR 탭 · 병합 카드(3.5.0)

/** `ci_state` → [글, 색]. */
const CI_STATE: Readonly<Record<string, readonly [string, string]>> = {
  pending: ['CI 도는 중', 'run'],
  success: ['CI 통과', 'ok'],
  failure: ['CI 실패', 'err'],
  local_success: ['CI 없음 · 검사 명령 통과', 'ok'],
  local_failure: ['CI 없음 · 검사 명령 실패', 'err'],
  timeout: ['CI 시간 초과', 'err'],
  no_run: ['CI 가 돌지 않음', 'wait'],
  none: ['CI 없음 · 기계로 확인할 수 없음', 'gray'],
};
const PRESENCE: Readonly<Record<string, string>> = {
  required: '필수 체크',
  workflow: '워크플로',
  other: '다른 CI 설정',
  none: 'CI 없음 → 검사 명령',
};
const MERGE_STATE: Readonly<Record<string, string>> = {
  CLEAN: '병합 가능',
  BLOCKED: '보호 규칙에 막힘',
  DIRTY: '충돌',
  BEHIND: '기준 브랜치보다 뒤처짐',
  UNSTABLE: '필수가 아닌 체크 실패',
  HAS_HOOKS: '병합 훅 있음',
  UNKNOWN: 'GitHub 이 계산 중',
};
const MERGE_KIND: Readonly<Record<string, string>> = {
  human_button: '사람이 병합(병합 버튼·메신저)',
  human_github: '사람이 GitHub 에서 병합',
  unexpected: '예상하지 못한 병합',
  auto: '자동 병합',
};
const OUTCOME_CLS: Readonly<Record<string, string>> = { pass: 'ok', fail: 'err', pending: 'run' };
/** 지금 head 의 CI 결과가 없을 때(고침 I2) */
const NO_CI_FOR_HEAD = '이 커밋의 CI 결과 없음';

export const sha7 = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : '—');

/** `ci_detail` 글(JSON — `CiDetail`). 못 읽거나 모양이 다르면 null(깨진 값에 화면이 내려가지 않게). */
export function parseCiDetail(raw: string | null | undefined): CiDetail | null {
  if (!raw) {
    return null;
  }
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === 'object' && Array.isArray((v as { checks?: unknown }).checks) ? (v as CiDetail) : null;
  } catch {
    return null;
  }
}

/**
 * 저장된 CI 결과를 지금 head 기준으로 가른다(고침 I2): `fresh` 는 지금 head 의 것(head 를 모르는 옛 행은 그대로 믿는다),
 * `stale` 은 앞 커밋의 것 — 체크·로그·검사 명령 결과·병합 상태를 보여 주지 않는다(다른 커밋이 들어온 뒤 앞 커밋의 통과가 새 head 에 붙어 보이지 않게).
 */
function ciOfHead(s: Pick<IssueSessionView, 'headSha' | 'ciDetail'>): { readonly fresh: CiDetail | null; readonly stale: CiDetail | null } {
  const d = parseCiDetail(s.ciDetail);
  if (d === null) {
    return { fresh: null, stale: null };
  }
  return s.headSha === null || d.headSha === s.headSha ? { fresh: d, stale: null } : { fresh: null, stale: d };
}

/** 체크 목록만으로 본 판정(CI 상태 칸이 빈 때 — 낯선 커밋으로 다시 들어온 병합 대기). 체크가 없으면 null. */
function checksVerdict(checks: readonly CiCheckView[]): readonly [string, string] | null {
  if (checks.length === 0) {
    return null;
  }
  if (checks.some((c) => c.outcome === 'fail')) {
    return CI_STATE.failure ?? null;
  }
  return checks.some((c) => c.outcome === 'pending') ? (CI_STATE.pending ?? null) : (CI_STATE.success ?? null);
}

/** CI 한 줄의 [글, 색]: CI 상태 칸 → (비었으면) 지금 head 의 체크 → 「CI 확인 전」. 앞 커밋의 결과만 있으면 「이 커밋의 CI 결과 없음」. */
function ciLabel(s: Pick<IssueSessionView, 'ciState' | 'headSha' | 'ciDetail'>): readonly [string, string] {
  const { fresh, stale } = ciOfHead(s);
  if (stale !== null) {
    return [NO_CI_FOR_HEAD, 'gray'];
  }
  const byState = s.ciState ? CI_STATE[s.ciState] : undefined;
  return byState ?? (fresh !== null ? checksVerdict(fresh.checks) : null) ?? ['CI 확인 전', 'gray'];
}

export interface PrView {
  readonly url: string | null;
  /** `PR #34 · fix/12 → develop` */
  readonly title: string;
  readonly head: string;
  readonly ci: string;
  readonly ciCls: string;
  readonly since: string | null;
  readonly presence: string | null;
  readonly mergeState: string | null;
  readonly checks: readonly (CiCheckView & { readonly cls: string; readonly link: string | null })[];
  readonly local: { readonly command: string; readonly ok: boolean; readonly output: string; readonly elapsed: string } | null;
  readonly logs: readonly { readonly name: string; readonly tail: string | null; readonly url: string | null }[];
  /** 저장된 CI 결과가 앞 커밋의 것일 때의 안내(고침 I2 — 그때는 체크·로그를 비운다) */
  readonly stale: string | null;
  /** 병합 대기의 까닭(MERGE_WAIT 일 때만) */
  readonly reason: string | null;
  /** 병합 기록(병합됐을 때만) */
  readonly merged: string | null;
  /** 봇이 지금 head 로 자동 병합을 요청했는데 결과를 모른 채 병합 대기·CI 확인으로 돌아왔다(3.7.0) — 사람이 GitHub 에서 확인할 것 */
  readonly autoAttempt: string | null;
}

/**
 * 「PR」 탭(§7): PR 링크·head·CI 체크(또는 CI 없을 때의 검사 명령)·실패 로그 끝·병합 대기 까닭·병합 기록. PR 이 없으면 null.
 * 체크·로그·검사 명령 결과·병합 상태(`mergeState` — GitHub 이 읽은 때의 head 로 계산한 값)는 지금 head 의 것만 보인다(고침 I2).
 * 주소는 http(s) 만 링크로(`httpUrl`). 글은 React 가 이스케이프한다(이 함수는 HTML 을 만들지 않는다).
 */
export function prView(s: IssueSessionView, now: number): PrView | null {
  if (s.prNumber === null && s.prUrl === null) {
    return null;
  }
  const { fresh: d, stale } = ciOfHead(s);
  const [ci, ciCls] = s.prAutomation ? ciLabel(s) : ['PR 뒤 자동화 꺼짐 — CI 를 보지 않습니다', 'gray'];
  return {
    url: httpUrl(s.prUrl),
    title: `PR #${s.prNumber ?? '?'} · ${s.branchName ?? '?'} → ${s.baseBranch ?? s.defaultBranch ?? '?'}`,
    head: sha7(s.headSha),
    ci: s.prAutomation && s.ciFixRounds > 0 ? `${ci} · CI 수정 ${s.ciFixRounds}회` : ci,
    ciCls,
    since: s.prAutomation && s.ciSince ? `${fmt(s.ciSince)} (${ago(s.ciSince, now)})` : null,
    presence: d?.presence
      ? `${PRESENCE[d.presence.kind] ?? d.presence.kind}${d.presence.names.length ? `: ${d.presence.names.join(', ')}` : ''}`
      : null,
    mergeState: d?.mergeState ? `${MERGE_STATE[d.mergeState] ?? d.mergeState} (${d.mergeState})` : null,
    checks: (d?.checks ?? []).map((c) => ({ ...c, cls: OUTCOME_CLS[c.outcome] ?? 'gray', link: httpUrl(c.url) })),
    local: d?.local ? { command: d.local.command, ok: d.local.ok, output: d.local.output, elapsed: dur(d.local.elapsedMs) } : null,
    logs: (d?.failure?.logs ?? []).map((l) => ({ name: l.name, tail: l.tail, url: httpUrl(l.url) })),
    stale:
      stale !== null
        ? `head ${sha7(s.headSha)} 의 CI 결과가 아직 없습니다 — 저장된 체크는 앞 커밋(${sha7(stale.headSha)})의 것이라 보여 주지 않습니다.`
        : null,
    reason: s.state === 'MERGE_WAIT' ? s.waitReason : null,
    merged:
      s.mergeKind !== null
        ? `${MERGE_KIND[s.mergeKind] ?? s.mergeKind} · ${sha7(s.mergeSha)}${s.mergedAt ? ` · ${fmt(s.mergedAt)}` : ''}`
        : null,
    autoAttempt: autoAttemptNote(s),
  };
}

/**
 * 봇의 자동 병합 요청이 결과를 모른 채 남았다(응답을 못 받았거나 재시작 — 시도 기록이 지금 head 그대로인 병합 대기·CI 확인).
 * 다음 PR 확인이 병합 여부를 맞추지만, 그 사이 사람이 「병합」을 누르기 전에 GitHub 에서 PR 을 보게 한다.
 */
function autoAttemptNote(
  s: Pick<IssueSessionView, 'state' | 'headSha' | 'mergeAttemptSha' | 'mergeAttemptAt' | 'mergeAttemptKind'>,
): string | null {
  if (
    s.mergeAttemptKind !== 'auto' ||
    !s.mergeAttemptSha ||
    s.mergeAttemptSha !== s.headSha ||
    (s.state !== 'MERGE_WAIT' && s.state !== 'CI_WAIT')
  ) {
    return null;
  }
  return `자동 병합을 시도했으나 결과를 확인하지 못했습니다(head ${sha7(s.mergeAttemptSha)}${s.mergeAttemptAt ? ` · ${fmt(s.mergeAttemptAt)}` : ''}) — 다음 확인이 병합 여부를 맞춥니다. 병합하기 전에 GitHub 에서 PR 을 확인하세요.`;
}

// ---------------------------------------------------------------- PR 탭의 「병합 관문」 절(3.7.0)

/** 관문 항목 key → 이름(서버가 준 `name` 이 없을 때, 통계의 「걸린 항목」). 서버의 이름과 같게 둔다 */
export const GATE_ITEM_NAMES: Readonly<Record<MergeGateItemView['key'], string>> = {
  target: '자동 병합 대상',
  same: '같은 변경',
  ci: 'CI 통과',
  review: '리뷰 통과',
  risk: '위험 규칙',
  state: '병합 가능 상태',
  brake: '브레이크',
};

/** 관문 항목 한 줄(화면용). `name`·`detail` 은 서버가 만든 글(일부는 사용자 설정·브랜치 이름) — 글 노드로만 그린다 */
export interface MergeGateRow {
  readonly key: string;
  readonly name: string;
  readonly ok: boolean;
  /** 통과 · 걸림 */
  readonly badge: string;
  readonly cls: string;
  readonly detail: string | null;
}

export interface MergeGatePane {
  /** 머리: 관찰 모드 — 자동이었다면 병합/보류 · 자동 병합 조건 통과/보류 */
  readonly title: string;
  readonly cls: string;
  readonly mode: 'observe' | 'on';
  readonly wouldMerge: boolean;
  readonly sha7: string;
  readonly headSha: string;
  /** 평가한 head 가 지금 head 인가(아니면 「앞 커밋」) */
  readonly current: boolean;
  /** 평가한 head 그대로인데 CI 상태가 통과가 아니다 — 표의 CI 판정은 평가 때의 것 */
  readonly ciChanged: boolean;
  /** 앞 커밋·CI 바뀜을 풀어 쓴 한 줄(없으면 null) */
  readonly note: string | null;
  /** 첫 평가가 지금 평가와 다르면(다른 head·다른 결론) 그 한 줄 */
  readonly first: string | null;
  readonly at: string;
  readonly rows: readonly MergeGateRow[];
  /** 걸린 항목 이름(순서대로) */
  readonly held: readonly string[];
}

const GATE_MODES: ReadonlySet<string> = new Set(['observe', 'on']);
const CI_PASSED: ReadonlySet<string> = new Set(['success', 'local_success']);

/** `merge_gate` 글(JSON — `MergeGateView`). 못 읽거나 모양이 다르면 null — 그때 화면은 관문 절을 숨긴다. */
export function parseMergeGate(raw: string | null | undefined): MergeGateView | null {
  if (!raw) {
    return null;
  }
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (v === null || typeof v !== 'object') {
    return null;
  }
  const g = v as Partial<Record<keyof MergeGateView, unknown>>;
  if (
    typeof g.headSha !== 'string' ||
    typeof g.mode !== 'string' ||
    !GATE_MODES.has(g.mode) ||
    typeof g.wouldMerge !== 'boolean' ||
    !Array.isArray(g.items)
  ) {
    return null;
  }
  return v as MergeGateView;
}

/** 관문의 결론 한 마디(모드마다). */
function gateVerdict(mode: 'observe' | 'on', wouldMerge: boolean): string {
  if (mode === 'observe') {
    return wouldMerge ? '관찰 모드 — 자동이었다면 병합' : '관찰 모드 — 자동이었다면 보류';
  }
  return wouldMerge ? '자동 병합 조건 통과' : '자동 병합 보류';
}

/**
 * 「PR」 탭의 병합 관문 절: 마지막 관문 평가(`merge_gate`)의 항목 표와 머리. 평가가 없거나 깨졌으면 null(절을 숨긴다).
 * 평가한 head 가 지금 head 가 아니면 「앞 커밋」, 그대로인데 CI 상태가 통과가 아니면 「평가 뒤 CI 가 바뀜」,
 * 첫 평가(`first`)가 지금 평가와 다르면(다른 head·다른 결론) 그 한 줄. 항목의 이름·근거는 글자 그대로 넘긴다(HTML 을 만들지 않는다).
 */
export function mergeGateView(s: Pick<IssueSessionView, 'mergeGate' | 'headSha' | 'ciState' | 'mergeKind'>): MergeGatePane | null {
  const g = parseMergeGate(s.mergeGate);
  if (g === null) {
    return null;
  }
  const rows = g.items
    .filter((it): it is MergeGateItemView => it !== null && typeof it === 'object')
    .map((it): MergeGateRow => {
      const ok = it.ok === true; // 모르는 값은 걸린 것으로(관문과 같은 쪽)
      return {
        key: str(it.key),
        name: strOrNull(it.name) ?? GATE_ITEM_NAMES[it.key] ?? (str(it.key) || '?'),
        ok,
        badge: ok ? '통과' : '걸림',
        cls: ok ? 'ok' : 'wait',
        detail: strOrNull(it.detail),
      };
    });
  const current = !s.headSha || g.headSha === s.headSha;
  const ciChanged = current && !CI_PASSED.has(s.ciState ?? '');
  const f =
    g.first !== null && typeof g.first === 'object' && typeof g.first.headSha === 'string' && typeof g.first.wouldMerge === 'boolean'
      ? g.first
      : null;
  const firstDiffers = f !== null && (f.headSha !== g.headSha || f.wouldMerge !== g.wouldMerge);
  const verdict = gateVerdict(g.mode, g.wouldMerge);
  let note: string | null = null;
  if (!current) {
    note = `이 평가는 앞 커밋(${sha7(g.headSha)})의 것입니다 — 지금 head ${sha7(s.headSha)} 는 관문을 지나지 않았습니다.`;
  } else if (ciChanged) {
    note = `평가한 뒤 CI 가 바뀌었습니다(지금: ${(s.ciState ? CI_STATE[s.ciState]?.[0] : undefined) ?? 'CI 확인 전'}) — 표의 CI 판정은 평가 때의 것입니다.`;
  }
  return {
    title: s.mergeKind === 'auto' && g.mode === 'on' && g.wouldMerge ? `${verdict} · 자동 병합함` : verdict,
    cls: g.wouldMerge ? 'ok' : 'wait',
    mode: g.mode,
    wouldMerge: g.wouldMerge,
    sha7: sha7(g.headSha),
    headSha: g.headSha,
    current,
    ciChanged,
    note,
    first:
      firstDiffers && f !== null
        ? `처음 평가: ${sha7(f.headSha)} · ${f.wouldMerge ? '조건 모두 통과' : '보류'}${f.at ? ` · ${fmt(f.at)}` : ''}`
        : null,
    at: fmt(g.at),
    rows,
    held: rows.filter((r) => !r.ok).map((r) => r.name),
  };
}

/** 병합 대기 카드의 관문 한 줄: 결론과 걸린 항목 이름(앞 커밋의 평가면 그렇다고). 평가가 없거나 깨졌으면 null. */
export function mergeGateSummary(s: Pick<IssueSessionView, 'mergeGate' | 'headSha' | 'ciState' | 'mergeKind'>): string | null {
  const v = mergeGateView(s);
  if (v === null) {
    return null;
  }
  const held = v.held.length > 0 ? `(${v.held.join(', ')})` : '';
  return `병합 관문: ${v.current ? '' : `앞 커밋(${v.sha7}) 평가 · `}${gateVerdict(v.mode, v.wouldMerge)}${held}`;
}

// ---------------------------------------------------------------- PR 탭의 「리뷰」 절(3.6.0)

const ENGINE_NAME: Readonly<Record<string, string>> = { 'code-review': '/code-review', builtin: '내장 리뷰어', rules: '맞춤 규칙' };
/** 심각도 → [글, 색]. important 만 병합을 막는다(판정에 센다). */
const SEVERITY: Readonly<Record<string, readonly [string, string]>> = {
  important: ['중요', 'err'],
  pre_existing: ['기존 버그', 'wait'],
  nit: ['사소', 'gray'],
};
const SEVERITY_RANK: Readonly<Record<string, number>> = { important: 0, pre_existing: 1, nit: 2 };
const VERDICT: Readonly<Record<string, readonly [string, string]>> = {
  pass: ['통과', 'ok'],
  fail: ['지적 있음', 'err'],
  none: ['판정 없음', 'wait'],
};
const DISPOSITION: Readonly<Record<string, readonly [string, string]>> = { fix: ['고침', 'ok'], rebutted: ['반박', 'wait'] };

const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

export interface ReviewFindingRow {
  readonly severity: string;
  readonly severityCls: string;
  /** `파일:줄`(줄을 모르면 파일만) */
  readonly where: string;
  readonly summary: string;
  readonly scenario: string | null;
  /** 주 차례가 아닌 차례가 낸 지적의 이름표(맞춤 규칙). 주 차례면 null */
  readonly source: string | null;
  /** 이 PR 이 바꾸지 않은 파일의 지적 — 판정에 세지 않는다(흐리게) */
  readonly outOfRange: boolean;
  /** 처리 [글, 색]: 고침 · 반박 · (범위 밖) 세지 않음. 없으면 null */
  readonly disposition: readonly [string, string] | null;
}

export interface ReviewRoundView {
  readonly id: number;
  /** `리뷰 2회차` */
  readonly title: string;
  /** `/code-review · low` */
  readonly engine: string;
  readonly sha7: string;
  readonly headSha: string;
  /** 지금 head 를 리뷰한 회차인가(아니면 앞 커밋의 리뷰) */
  readonly current: boolean;
  readonly verdict: string;
  readonly verdictCls: string;
  /** 온전히 돌지 못했다 — `why` 를 경고로 보인다 */
  readonly incomplete: boolean;
  readonly why: string | null;
  /** `지적 3건 · 병합을 막는 지적 1건 · 범위 밖 1건`(지적이 없으면 `지적 없음`) */
  readonly counts: string;
  readonly findings: readonly ReviewFindingRow[];
  readonly rebuttal: string | null;
  readonly raw: string | null;
  readonly at: string;
}

/**
 * 「PR」 탭의 리뷰 절: 회차마다(최근 위) 머리(엔진/수준·SHA·판정)·지적·반박·원문. 지적은 범위 안의 것을 심각도 순으로 먼저, 범위 밖을 뒤에.
 * **요약·시나리오·까닭·반박·원문·파일 이름은 모델이 쓴 글이다** — 이 함수는 글자를 그대로 넘기고 HTML 을 만들지 않는다
 * (화면은 React 의 글 노드로만 그린다). 모양이 다른 값(옛 행·깨진 JSON)은 빈 값으로 읽는다(화면이 내려가지 않게).
 */
export function reviewsView(reviews: readonly PrReviewView[] | null | undefined, s: Pick<IssueSessionView, 'headSha'>): ReviewRoundView[] {
  if (!Array.isArray(reviews)) {
    return [];
  }
  return [...reviews]
    .filter((r): r is PrReviewView => r !== null && typeof r === 'object')
    .sort((a, b) => (b.round ?? 0) - (a.round ?? 0) || (b.id ?? 0) - (a.id ?? 0))
    .map((r): ReviewRoundView => {
      const raw = Array.isArray(r.findings) ? r.findings.filter((f) => f !== null && typeof f === 'object') : [];
      const ranked = raw
        .map((f, i) => ({ f, i, key: (f.inRange === false ? 10 : 0) + (SEVERITY_RANK[f.severity] ?? 3) }))
        .sort((a, b) => a.key - b.key || a.i - b.i);
      const findings = ranked.map(({ f }): ReviewFindingRow => {
        const out = f.inRange === false;
        const [severity, severityCls] = SEVERITY[f.severity] ?? [str(f.severity) || '?', 'gray'];
        return {
          severity,
          severityCls,
          where: `${str(f.file) || '(파일 없음)'}${typeof f.line === 'number' ? `:${f.line}` : ''}`,
          summary: str(f.summary),
          scenario: strOrNull(f.scenario),
          source: f.source === 'rules' ? (ENGINE_NAME.rules ?? null) : null,
          outOfRange: out,
          disposition: out ? ['세지 않음', 'gray'] : f.disposition ? (DISPOSITION[f.disposition] ?? null) : null,
        };
      });
      const blocking = raw.filter((f) => f.inRange !== false && f.severity === 'important').length;
      const outside = raw.filter((f) => f.inRange === false).length;
      const [verdict, verdictCls] = VERDICT[r.verdict] ?? [str(r.verdict) || '?', 'gray'];
      return {
        id: r.id,
        title: `리뷰 ${r.round}회차`,
        engine: `${ENGINE_NAME[r.engine] ?? str(r.engine)} · ${str(r.level)}`,
        sha7: sha7(r.headSha),
        headSha: str(r.headSha),
        current: !!s.headSha && r.headSha === s.headSha,
        verdict,
        verdictCls,
        incomplete: r.ranOk !== true,
        why: strOrNull(r.why),
        counts:
          raw.length === 0
            ? '지적 없음'
            : [`지적 ${raw.length}건`, `병합을 막는 지적 ${blocking}건`, ...(outside > 0 ? [`범위 밖 ${outside}건`] : [])].join(' · '),
        findings,
        rebuttal: strOrNull(r.rebuttal),
        raw: strOrNull(r.raw),
        at: fmt(r.createdAt),
      };
    });
}

export interface MergeCardView {
  readonly sha7: string;
  readonly base: string;
  /** 보호 규칙에 막힘 — 「병합」 대신 「GitHub 에서 병합」 링크(§7). 지금 head 의 CI 결과에서만 읽는다 */
  readonly blocked: boolean;
  /** 충돌 — GitHub 에서 풀어야 한다(봇의 충돌 해결은 4단계) */
  readonly dirty: boolean;
  readonly prUrl: string | null;
  /** CI 한 줄 — 지금 head 의 결과만(고침 I2: 앞 커밋의 것이면 「이 커밋(…)의 CI 결과 없음」) */
  readonly ci: string;
  /** 병합 관문 한 줄(3.7.0 — 결론과 걸린 항목 이름). 평가가 없거나 깨졌으면 null */
  readonly gate: string | null;
}

export function mergeCardView(
  s: Pick<IssueSessionView, 'headSha' | 'baseBranch' | 'defaultBranch' | 'prUrl' | 'ciDetail' | 'ciState' | 'mergeGate' | 'mergeKind'>,
): MergeCardView {
  const { fresh, stale } = ciOfHead(s);
  let ci: string;
  if (stale !== null) {
    ci = `이 커밋(${sha7(s.headSha)})의 CI 결과 없음`;
  } else {
    const checks = fresh?.checks ?? [];
    // 필수 체크의 실패는 「필수」를 단다 — 필수가 아닌 체크만 실패했으면 판정(필수만 본다)은 통과다
    const failed = checks.filter((c) => c.outcome === 'fail').map((c) => (c.required ? `${c.name}(필수)` : c.name));
    ci =
      ciLabel(s)[0] +
      (checks.length ? ` · 체크 ${checks.filter((c) => c.outcome === 'pass').length}/${checks.length} 통과` : '') +
      (failed.length ? ` · 실패: ${failed.join(', ')}` : '');
  }
  return {
    sha7: sha7(s.headSha),
    base: s.baseBranch ?? s.defaultBranch ?? '기준 브랜치',
    // 병합 상태도 지금 head 의 것만 — 앞 커밋의 BLOCKED 로 「병합」 버튼을 감추지 않는다(모르면 버튼을 두고, 못 합치면 서버가 까닭과 함께 거부한다)
    blocked: fresh?.mergeState === 'BLOCKED',
    dirty: fresh?.mergeState === 'DIRTY',
    prUrl: httpUrl(s.prUrl),
    ci,
    gate: mergeGateSummary(s),
  };
}

/** 「병합」 확인 창의 글. */
export function mergeConfirm(
  s: Pick<IssueSessionView, 'projectPath' | 'issueNumber' | 'prNumber' | 'headSha' | 'baseBranch' | 'defaultBranch'>,
): string {
  return (
    `${s.projectPath}#${s.issueNumber} 의 PR #${s.prNumber ?? '?'} 를 ${s.baseBranch ?? s.defaultBranch ?? '기준 브랜치'} 에 병합할까요?\n` +
    `head ${sha7(s.headSha)} — PR head 가 이 SHA 그대로일 때만 병합합니다. 병합하면 이슈를 닫고, 설정에 따라 브랜치를 지웁니다.`
  );
}

/** Diff 탭 머리의 「어느 커밋의 diff 인가」. */
export interface DiffHeadView {
  /**
   * head — PR 단계의 범위 diff, 그 커밋을 보여 준다 · missing — 이 PC 에 그 커밋의 변경이 없다(diff 없음) ·
   * mismatch — 받은 diff 의 커밋이 세션의 지금 head 와 다르다(다시 읽어야 한다)
   */
  readonly kind: 'head' | 'missing' | 'mismatch';
  /** diff 의 커밋(7자)과 전체 값(`title`) */
  readonly sha7: string;
  readonly full: string;
  /** mismatch 일 때 세션의 지금 head(7자) */
  readonly now: string | null;
  readonly text: string;
  /** GitHub 에서 확인할 PR 주소(http·https 만) */
  readonly prUrl: string | null;
}

/**
 * Diff 탭 머리: PR 단계의 diff(`origin/<기준>...<head>`)면 어느 커밋 기준인지 보여 준다 — 「병합 (SHA 7자)」 버튼과 눈으로 맞춰 보게.
 * 이 PC 에 그 커밋의 변경이 없으면(`missing` — 다른 사람의 커밋이 들어온 직후) 다른 커밋의 diff 로 대신하지 않고 GitHub 에서 보라고 알린다.
 * 받은 diff 의 커밋이 세션의 지금 head 와 다르면 `mismatch`(화면이 다시 읽는다). PR 단계가 아니면(작업트리·커밋 diff) null.
 */
export function diffHeadView(
  d: Partial<Pick<AgentDiff, 'head' | 'missing'>>,
  s: Pick<IssueSessionView, 'headSha' | 'prUrl' | 'baseBranch' | 'defaultBranch'>,
): DiffHeadView | null {
  const missing = d.missing === true;
  const full = d.head || (missing ? s.headSha : null) || null;
  if (full === null) {
    return missing
      ? {
          kind: 'missing',
          sha7: '—',
          full: '',
          now: null,
          text: '이 PC 에 PR head 의 변경이 없어 diff 를 보여 주지 못합니다. 병합하기 전에 GitHub 에서 변경 내용을 확인하세요.',
          prUrl: httpUrl(s.prUrl),
        }
      : null;
  }
  const base = { sha7: sha7(full), full, prUrl: httpUrl(s.prUrl) };
  if (s.headSha && s.headSha !== full) {
    return {
      ...base,
      kind: 'mismatch',
      now: sha7(s.headSha),
      text: `이 diff 는 head ${sha7(full)} 의 것인데 세션의 지금 head 는 ${sha7(s.headSha)} 입니다 — 「병합」 버튼의 커밋과 다릅니다. 탭을 다시 열어 새로 읽거나 GitHub 에서 확인하세요.`,
    };
  }
  if (missing) {
    return {
      ...base,
      kind: 'missing',
      now: null,
      text: `이 PC 에 head ${sha7(full)} 의 변경이 없어 diff 를 보여 주지 못합니다(다른 커밋의 diff 로 대신하지 않습니다). 병합하기 전에 GitHub 에서 변경 내용을 확인하세요.`,
    };
  }
  return { ...base, kind: 'head', now: null, text: `PR 의 전체 변경(${s.baseBranch ?? s.defaultBranch ?? '기준 브랜치'} 와의 차이)` };
}

// ---------------------------------------------------------------- 서브 에이전트

export interface SubAgent {
  /** 시작 이벤트 id */
  readonly id: number;
  readonly desc: string;
  readonly at: number;
  /** run(실행 중) · done · err · lost(세션이 끝났는데 결과 기록이 없다) */
  readonly status: 'run' | 'done' | 'err' | 'lost';
  readonly sec: number;
  /** 펼쳐 볼 본문의 이벤트(결과가 있으면 결과, 없으면 시작 프롬프트) */
  readonly detailId: number;
  /** 결과 본문의 앞부분(실시간으로 받아 본문이 있을 때만) */
  readonly summary: string;
}

/**
 * 서브 에이전트(Agent/Task 도구) 현황. 시작: TOOL 「Agent <설명>」 / 완료: TOOL_RESULT 「↳ Agent 완료 (<설명>) · Ns」 —
 * 설명으로 짝짓는다(병렬이라 순서로는 못 맞춘다). `alive` 는 세션이 지금 작업 중인지.
 */
export function subagentList(events: readonly IssueEventView[], alive: boolean, now: number): SubAgent[] {
  const starts: { id: number; desc: string; at: number }[] = [];
  const done: { desc: string; sec: number; err: boolean; at: number; ev: IssueEventView }[] = [];
  for (const e of events) {
    const m = e.message ?? '';
    if (e.kind === 'TOOL' && /^(Agent|Task)\s/.test(m)) {
      starts.push({ id: e.id, desc: m.replace(/^(Agent|Task)\s+/, '').trim(), at: new Date(e.createdAt).getTime() });
    } else if (e.kind === 'TOOL_RESULT' && /^(↳|⚠) (Agent|Task) 완료/.test(m)) {
      const mm = /완료 \((.*)\) · (\d+)s( · 오류)?/.exec(m);
      done.push({
        desc: mm ? (mm[1] ?? '').trim() : '',
        sec: mm ? Number(mm[2]) : 0,
        err: !!mm?.[3],
        at: new Date(e.createdAt).getTime(),
        ev: e,
      });
    }
  }
  return starts.map((s) => {
    const i = done.findIndex((d) => d.desc === s.desc || (!d.desc && d.at > s.at));
    const d = i >= 0 ? done.splice(i, 1)[0] : undefined;
    const status = d !== undefined ? (d.err ? 'err' : 'done') : alive ? 'run' : 'lost';
    return {
      id: s.id,
      desc: s.desc,
      at: s.at,
      status,
      sec: d !== undefined ? d.sec : Math.round((now - s.at) / 1000),
      detailId: d !== undefined ? d.ev.id : s.id,
      summary: d?.ev.detail ? String(d.ev.detail).replace(/\s+/g, ' ').slice(0, 140) : '',
    };
  });
}

// ---------------------------------------------------------------- 작업 공간으로

const clip = (h: string, t: string | null, max: number): string => {
  const s = (t ?? '').replace(/\r/g, '').trim();
  return s ? `\n\n## ${h}\n${s.length > max ? `${s.slice(0, max)}\n…(이하 생략)` : s}` : '';
};

/** 이슈 세션의 기록(설계·변경 요약·검증)을 작업 공간 입력칸에 넘겨줄 글(localStorage `ws.draft`). */
export function workspaceDraft(s: IssueSessionView): { readonly text: string; readonly from: string } {
  const text =
    `아래는 이슈 ${s.projectPath}#${s.issueNumber} 「${s.issueTitle ?? ''}」 의 에이전트 작업 기록입니다. 이것을 근거로 다음 일을 해 주세요:\n\n(여기에 할 일을 적으세요)\n\n---\n` +
    (s.issueUrl ? `이슈: ${s.issueUrl}\n` : '') +
    `상태: ${stateName(s.state)}` +
    (s.branchName ? `\n브랜치: ${s.branchName}` : '') +
    (s.prUrl ? `\nPR: ${s.prUrl}` : '') +
    clip('설계안', s.designText, 7000) +
    clip('변경 요약', s.changeSummary, 5000) +
    clip('검증 결과', s.verifyResult, 4000);
  return { text, from: `이슈 ${repoName(s.projectPath)}#${s.issueNumber} 기록` };
}

// ---------------------------------------------------------------- 이슈 목록 창

/** 왼쪽 저장소 한 줄: 대상 프로젝트(★) 먼저, 그다음 대상이 아닌 내 저장소. */
export interface RepoEntry {
  readonly path: string;
  readonly target: boolean;
  /** 토큰의 내 저장소 목록에 있다 */
  readonly mine: boolean;
  readonly isPrivate: boolean;
  readonly archived: boolean;
}

export function repoEntries(
  targets: readonly string[],
  repos: readonly Pick<RepoListItem, 'path' | 'private' | 'archived'>[],
): RepoEntry[] {
  const tset = new Set(targets.map((p) => p.toLowerCase()));
  const mine = new Map(repos.map((r) => [r.path.toLowerCase(), r]));
  const out: RepoEntry[] = targets.map((p) => {
    const r = mine.get(p.toLowerCase());
    return { path: p, target: true, mine: r !== undefined, isPrivate: !!r?.private, archived: !!r?.archived };
  });
  repos.forEach((r) => {
    if (!tset.has(r.path.toLowerCase())) {
      out.push({ path: r.path, target: false, mine: true, isPrivate: !!r.private, archived: !!r.archived });
    }
  });
  return out;
}

/** 저장소 이름: 내 저장소면 소유자를 뗀다. */
export const repoEntryName = (e: Pick<RepoEntry, 'path' | 'mine'>): string =>
  e.mine ? e.path.split('/').slice(1).join('/') || e.path : e.path;

const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 창을 열 때 고를 저장소: 마지막으로 본 것 → 목록 거르기의 프로젝트 → 첫 대상 → 맨 위. */
export function initialRepo(list: readonly RepoEntry[], last: string, projFilter: string): string {
  const has = (p: string) => (p ? list.find((e) => samePath(e.path, p)) : undefined);
  return (has(last) ?? has(projFilter) ?? list.find((e) => e.target) ?? list[0])?.path ?? '';
}

export const findRepo = (list: readonly RepoEntry[], path: string): RepoEntry | undefined => list.find((e) => samePath(e.path, path));

type IssueListOk = Extract<OpenIssueList, { ok: true }>;

/** 고른 저장소의 상태 줄 */
export function repoStatus(
  d: Pick<IssueListOk, 'archived' | 'target' | 'label'>,
  e: RepoEntry,
): { readonly kind: 'archived' | 'target' | 'other'; readonly text: string } {
  const archived = d.archived || e.archived;
  const target = d.target ?? e.target;
  if (archived && !target) {
    return { kind: 'archived', text: '보관된 저장소는 시작할 수 없습니다' };
  }
  if (target) {
    return {
      kind: 'target',
      text: ` 대상 — '${d.label}' 라벨 이슈 자동 처리 중${archived ? ' · 보관된 저장소는 시작할 수 없습니다' : ''}`,
    };
  }
  return { kind: 'other', text: '대상 아님 — 시작하면 대상에 추가됩니다' };
}

/**
 * 이슈 한 줄의 버튼: 진행 중·완료면 보기(완료는 다시 시작을 두지 않는다 — 올라간 브랜치·PR 과 겹치는 두 번째 PR 이 생긴다),
 * 처리하지 않는 이슈는 없음, 보관 저장소면 비활성, 그 밖에는 시작(세션이 있었으면 다시 시작).
 */
export function issueAction(
  it: Pick<OpenIssueItem, 'active' | 'state' | 'blocked'>,
  archived: boolean,
): { readonly kind: 'go' | 'start' | 'none'; readonly label: string; readonly disabled: boolean; readonly primary: boolean } {
  if (it.active || it.state === 'DONE') {
    return { kind: 'go', label: '보기', disabled: false, primary: false };
  }
  if (it.blocked) {
    return { kind: 'none', label: '', disabled: true, primary: false };
  }
  const label = it.state ? '다시 시작' : '시작';
  return { kind: 'start', label, disabled: archived, primary: !archived && !it.state };
}

/** 시작 전 확인 문구(없으면 묻지 않는다): 다시 시작이면 기록이 지워진다는 것, 대상이 아니면 대상에 추가된다는 것. */
export function startConfirm(
  it: Pick<OpenIssueItem, 'iid' | 'state'>,
  d: Pick<IssueListOk, 'project' | 'target' | 'label'> & { readonly issues: readonly Pick<OpenIssueItem, 'labels'>[] },
): string {
  const ref = `${d.project}#${it.iid}`;
  const parts: string[] = [];
  if (it.state) {
    parts.push(`${ref} 를 처음부터 다시 시작할까요?\n이전 세션의 설계·활동 기록은 지워집니다.`);
  }
  if (!d.target) {
    const n = d.issues.filter((x) => x.labels.includes(d.label)).length;
    parts.push(
      `${d.project} 를 대상 프로젝트에 추가하고 #${it.iid} 을 시작합니다. 대상이 되면 '${d.label}' 라벨 이슈(지금 목록에 ${n}건)도 자동으로 처리됩니다.`,
    );
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------- 보기 설정

/** 글자 크기 단계(탭 본문 전체를 확대 — `--pz`) */
export const FONT_SCALES: readonly number[] = [1, 1.1, 1.22, 1.35];

/** 저장된 글자 크기 단계(옛 값 s·m·l 도 읽는다). 모르는 값이면 0. */
export function fontIndex(raw: string | null): number {
  const legacy: Readonly<Record<string, number>> = { s: 0, m: 1, l: 2 };
  const n = raw === null ? 0 : (legacy[raw] ?? Number(raw));
  return Number.isInteger(n) ? Math.max(0, Math.min(FONT_SCALES.length - 1, n)) : 0;
}
