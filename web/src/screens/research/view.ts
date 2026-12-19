import type { IssueEventView } from '@api/common.ts';
import type { ResearchBranches, ResearchJobView, ResearchThread } from '@api/research.ts';

import { shortEntry } from '../home/view.ts';

export { shortEntry };

/**
 * 리서치 화면의 계산(순수 함수 — 시험한다). 옛 `research.html` 의 같은 이름 함수와 같은 규칙.
 */

export const STATE_KO: Readonly<Record<string, string>> = {
  NEW: '대기열',
  RUNNING: '조사 중',
  DONE: '완료',
  FAILED: '실패',
  ABORTED: '중단',
};
export const STATE_CLS: Readonly<Record<string, string>> = { NEW: 'wait', RUNNING: 'run', DONE: 'ok', FAILED: 'err', ABORTED: 'err' };
/** 2차 검증 결과: [배지 색, 이름, 설명] */
export const VERIFY: Readonly<Record<string, readonly [string, string, string]>> = {
  PASS: ['ok', '검증 통과', '독립 검증자가 소스와 대조해 문제를 찾지 못했습니다'],
  FIXED: ['info', '검증 후 수정됨', '검증자의 지적을 작성 세션이 다시 확인해 반영했습니다'],
  FAIL: ['err', '검증 실패(미수정)', '검증자가 문제를 지적했지만 수정하지 못했습니다. 검증 내역을 확인하세요'],
  SKIPPED: ['gray', '검증 생략', '검증을 실행하지 못했거나 판정을 읽지 못했습니다'],
};
/** 활동 로그 줄 머리의 기호 */
export const ICON: Readonly<Record<string, string>> = {
  STATE: '⇢',
  INFO: 'ℹ',
  CLAUDE: '✦',
  TOOL: '›',
  TOOL_RESULT: '↳',
  TEXT: '…',
  GIT: '⎇',
  ERROR: '✖',
};

export const isActive = (st: string | null | undefined): boolean => st === 'NEW' || st === 'RUNNING';

/** 주소의 `#r=<질의 id>` */
export function hashId(hash: string): number | null {
  const m = /#r=(\d+)/.exec(hash);
  return m === null ? null : Number(m[1]);
}

// ---------------------------------------------------------------- 프로젝트 · 브랜치

/** 고른 프로젝트 항목(브랜치가 null 이면 기본 브랜치). localStorage `research.entries` 에 이 모양으로 둔다. */
export interface Entry {
  readonly p: string;
  readonly b: string | null;
}

export const entryStr = (e: Entry): string => (e.b ? `${e.p}@${e.b}` : e.p);

/** `owner/repo@branch` → 항목(첫 `@` 기준 — 브랜치 이름에 `@`·`/` 가 있어도 된다) */
export function parseEntry(s: string): Entry {
  const at = s.indexOf('@');
  return at < 0 ? { p: s, b: null } : { p: s.slice(0, at), b: s.slice(at + 1) };
}

/** 저장해 둔 값(모양을 믿지 않는다)에서 지금 대상 프로젝트인 것만. */
export function savedEntries(raw: unknown, projects: readonly string[]): Entry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((e): e is { p: string; b?: unknown } => e !== null && typeof e === 'object' && typeof (e as { p?: unknown }).p === 'string')
    .filter((e) => projects.includes(e.p))
    .map((e) => ({ p: e.p, b: typeof e.b === 'string' && e.b !== '' ? e.b : null }));
}

/**
 * 대상 프로젝트 목록이 바뀌었을 때(탭 복귀·변경 신호): 고른 항목은 그대로 두고 목록에서 빠진 프로젝트의 항목만 뺀다.
 * 남은 것이 없고 대상이 하나뿐이면 그것을 고른다. `save` 면 저장한다(뺀 것이 있거나 고른 것이 있을 때 — 옛 규칙).
 */
export function keepEntries(entries: readonly Entry[], projects: readonly string[]): { readonly entries: Entry[]; readonly save: boolean } {
  const kept = entries.filter((e) => projects.includes(e.p));
  const dropped = kept.length !== entries.length;
  const next = kept.length === 0 && projects.length === 1 ? [{ p: projects[0] ?? '', b: null }] : kept;
  return { entries: next, save: dropped || next.length > 0 };
}

/** 칩의 이름: 저장소 이름(마지막 마디). 이름이 겹치는 프로젝트가 있으면 전체 경로. */
export function projectLabel(p: string, all: readonly string[]): string {
  const tail = p.split('/').pop() ?? p;
  return all.filter((x) => (x.split('/').pop() ?? x) === tail).length > 1 ? p : tail;
}

/** 같은 프로젝트·브랜치가 두 번 들어 있는가 */
export function hasDuplicate(entries: readonly Entry[]): boolean {
  const strs = entries.map(entryStr);
  return new Set(strs).size !== strs.length;
}

/** 브랜치 조회 결과(화면이 기억하는 모양). 불러오는 중이면 `loading`. */
export interface BranchInfo {
  readonly defaultBranch: string | null;
  readonly branches: readonly string[];
  readonly error: string | null;
  readonly loading: boolean;
}

export const BRANCH_LOADING: BranchInfo = { defaultBranch: null, branches: [], error: null, loading: true };

export function branchInfo(d: ResearchBranches): BranchInfo {
  return 'error' in d
    ? { defaultBranch: null, branches: d.branches ?? [], error: d.error, loading: false }
    : { defaultBranch: d.defaultBranch, branches: d.branches ?? [], error: null, loading: false };
}

/** 칩의 브랜치 칸: 보이는 이름과 선택 목록(첫 항목 '' = 기본 브랜치, 마지막 `__add` = 같은 프로젝트의 다른 브랜치 추가). */
export const ADD_BRANCH = '__add';

export function branchChoices(
  e: Entry,
  c: BranchInfo | undefined,
): { readonly cur: string; readonly options: readonly { readonly value: string; readonly label: string }[] } {
  const def = c?.defaultBranch ?? null;
  const names = c ? [...c.branches] : [];
  if (e.b && !names.includes(e.b)) {
    names.unshift(e.b);
  }
  const failed = c !== undefined && c.error !== null;
  const cur = e.b || def || (failed ? '기본' : '…');
  const first = { value: '', label: def ? `${def} (기본)` : failed ? '기본 브랜치' : '불러오는 중…' };
  return {
    cur,
    options: [
      first,
      ...names.filter((n) => n !== def).map((n) => ({ value: n, label: n })),
      { value: ADD_BRANCH, label: '＋ 다른 브랜치도 함께 조사 (비교)' },
    ],
  };
}

// ---------------------------------------------------------------- 루틴

export const DAY_KEYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export const DAY_KO = ['월', '화', '수', '목', '금', '토', '일'] as const;
export const WEEKDAYS: readonly string[] = ['MON', 'TUE', 'WED', 'THU', 'FRI'];

export function daysLabel(days: readonly string[] | null | undefined): string {
  if (!days || days.length === 0 || days.length === 7) {
    return '매일';
  }
  if (days.join() === 'MON,TUE,WED,THU,FRI') {
    return '평일';
  }
  return days.map((d) => DAY_KO[DAY_KEYS.indexOf(d as (typeof DAY_KEYS)[number])] ?? d).join('·');
}

// ---------------------------------------------------------------- 결과 → 이슈 · 작업 공간

/** 이슈 초안: 첫 `# 제목` 줄이 이슈 제목(255자까지), 나머지가 본문. 제목 줄이 없으면 전부 본문. */
export function issueDraft(md: string | null | undefined): { readonly title: string; readonly body: string } {
  const lines = (md ?? '').replace(/\r/g, '').split('\n');
  const ti = lines.findIndex((l) => /^#\s+\S/.test(l));
  return {
    title: ti >= 0 ? (lines[ti] ?? '').replace(/^#\s+/, '').trim().slice(0, 255) : '',
    body: (ti >= 0 ? lines.slice(ti + 1) : lines).join('\n').trim(),
  };
}

/** 이슈를 올릴 수 있는 프로젝트: 첫 질문의 프로젝트(브랜치 표기를 떼고, 겹치지 않게). */
export function issueProjects(projectsCsv: string | null | undefined): string[] {
  return [
    ...new Set(
      (projectsCsv ?? '')
        .split(',')
        .filter(Boolean)
        .map((p) => parseEntry(p).p),
    ),
  ];
}

/** 작업 공간 입력칸에 넘겨줄 글(문서가 길면 앞부분만). */
export const WORKSPACE_DOC_MAX = 18000;

export function workspaceDraft(j: Pick<ResearchJobView, 'id' | 'question' | 'resultMd'>): string {
  let doc = (j.resultMd ?? '').replace(/\r/g, '');
  if (doc.length > WORKSPACE_DOC_MAX) {
    doc = `${doc.slice(0, WORKSPACE_DOC_MAX)}\n\n…(문서가 길어 여기까지만 붙였습니다 — 전체는 리서치 #${j.id})`;
  }
  return `아래는 리서치 #${j.id} 의 조사 결과입니다. 이것을 근거로 다음 일을 해 주세요:\n\n(여기에 할 일을 적으세요)\n\n---\n질문: ${j.question || ''}\n\n${doc}`;
}

/** 등록한 이슈 기록(질의 id → 이슈 주소). 저장해 둔 값의 모양을 믿지 않는다. */
export function issuedMap(raw: unknown): Readonly<Record<string, string>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter((kv): kv is [string, string] => typeof kv[1] === 'string'),
  );
}

// ---------------------------------------------------------------- 스레드 · 이벤트

/** 화면이 들고 있는 스레드(조회 결과 + 실시간으로 더한 이벤트). */
export interface ThreadData {
  /** 스레드 id(첫 질문 = 루트) */
  readonly id: number;
  readonly rootId: number;
  readonly items: readonly ResearchJobView[];
  readonly eventIds: readonly number[];
  /** id 순(실시간 이벤트와 조회 결과를 섞어도) */
  readonly events: readonly IssueEventView[];
  /**
   * 조회 커서: 서버에서 받아 온 이벤트의 가장 큰 id. 다음 증분 조회(`afterId`)가 여기서부터 읽는다.
   * 실시간 이벤트는 커서를 옮기지 않는다 — 조회 중에 놓친 이벤트가 있어도 다음 조회가 메운다.
   */
  readonly lastEventId: number;
}

/** id 로 겹침을 빼고 id 순으로(id 가 없는 이벤트는 받은 순서대로 끝에). */
function byId(events: readonly IssueEventView[]): IssueEventView[] {
  const seen = new Set<number>();
  const out: IssueEventView[] = [];
  for (const e of events) {
    if (e.id > 0) {
      if (seen.has(e.id)) {
        continue;
      }
      seen.add(e.id);
    }
    out.push(e);
  }
  const key = (e: IssueEventView) => (e.id > 0 ? e.id : Number.MAX_SAFE_INTEGER);
  return out.sort((a, b) => key(a) - key(b)); // 안정 정렬 — id 없는 것끼리의 순서는 그대로
}

/**
 * 조회 결과를 합친다. 같은 스레드면 가지고 있던 이벤트(실시간으로 받은 것 포함)와 섞어 id 순으로 — 다시 연결된 뒤 밀린 이벤트를
 * 읽어 와도, 그 사이 실시간으로 먼저 온 것보다 앞에 놓인다. `full` 이면 조회 결과가 기준이고, 가지고 있던 것 중
 * 조회 범위 밖(받은 가장 큰 id 보다 새 것)만 남긴다. 다른 스레드면 새로 시작한다.
 */
export function mergeThread(prev: ThreadData | null, id: number, d: ResearchThread, full: boolean): ThreadData {
  const same = prev !== null && prev.id === id;
  const fetchedMax = d.events.reduce((a, e) => Math.max(a, e.id), 0);
  let events: IssueEventView[];
  if (!same) {
    events = byId(d.events);
  } else if (full) {
    events = byId([...d.events, ...prev.events.filter((e) => e.id > fetchedMax)]);
  } else {
    events = byId([...prev.events, ...d.events]);
  }
  const lastEventId = Math.max(fetchedMax, same && !full ? prev.lastEventId : 0);
  return { id, rootId: d.rootId, items: d.items, eventIds: d.eventIds, events, lastEventId };
}

/** 실시간 이벤트를 더한다(이 스레드의 것이 아니거나 이미 있으면 그대로 돌려준다). 조회 커서는 옮기지 않는다. */
export function addEvent(prev: ThreadData, e: IssueEventView): ThreadData {
  if (!prev.eventIds.includes(e.sessionId) || (e.id > 0 && prev.events.some((x) => x.id === e.id))) {
    return prev;
  }
  return { ...prev, events: byId([...prev.events, e]) };
}

/** 스레드의 합계: 토큰·턴·걸린 시간(진행 중인 마지막 항목은 지금까지). */
export function threadTotals(
  items: readonly ResearchJobView[],
  now: number,
): { readonly tokIn: number; readonly tokOut: number; readonly turns: number; readonly elapsed: number } {
  const last = items[items.length - 1];
  const running = last !== undefined && isActive(last.state) && last.startedAt ? now - new Date(last.startedAt).getTime() : 0;
  return {
    tokIn: items.reduce((a, j) => a + (j.inputTokens || 0), 0),
    tokOut: items.reduce((a, j) => a + (j.outputTokens || 0), 0),
    turns: items.reduce((a, j) => a + (j.turns || 0), 0),
    elapsed: items.reduce((a, j) => a + (j.elapsedMs || 0), 0) + running,
  };
}

/** 활동 로그 거르기(도구 호출·도구 결과·모델 발화) */
export interface LogFilter {
  readonly tool: boolean;
  readonly result: boolean;
  readonly text: boolean;
}

export function logVisible(e: Pick<IssueEventView, 'kind'>, f: LogFilter): boolean {
  if (e.kind === 'TOOL' && !f.tool) {
    return false;
  }
  if (e.kind === 'TEXT' && !f.text) {
    return false;
  }
  return !(e.kind === 'TOOL_RESULT' && !f.result);
}

/** 펼쳐 볼 본문이 있는가(목록에는 본문이 없고 `hasDetail` 만 온다. 실시간 이벤트는 본문이 함께 온다) */
export function hasDetail(e: Pick<IssueEventView, 'hasDetail' | 'detail' | 'message'>): boolean {
  const d = (e.detail ?? '').trim();
  return e.hasDetail || (d !== '' && d !== e.message);
}

/** 도구 호출 줄: 첫 낱말(도구 이름)과 나머지 */
export function toolParts(message: string | null): readonly [string, string] {
  const m = message ?? '';
  const i = m.indexOf(' ');
  return i > 0 ? [m.slice(0, i), m.slice(i + 1)] : [m, ''];
}
