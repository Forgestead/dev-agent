import type { IssueEventView } from '@api/common.ts';
import type { WorkspaceRow } from '@api/lists.ts';
import type { FileResult, WorkspacePending, WorkspaceThread, WorkspaceTurnView } from '@api/workspace.ts';

import { isMarkdown } from './md-doc.ts';

/** 작업 공간 화면의 순수 함수(그리기·상태와 떨어진 것 — `web/test/workspace.test.ts`). */

export const MODE_KO: Readonly<Record<string, string>> = { bypass: '바로 실행', ask: '확인 후 실행' };
export const MODE_CLS: Readonly<Record<string, string>> = { bypass: 'run', ask: 'info' };
export const STATE_KO: Readonly<Record<string, string>> = { DONE: '완료', FAILED: '실패', ABORTED: '중단됨' };
/** 넘겨받은 글 안에서 사용자가 채울 자리(리서치·에이전트의 `workspaceDraft` 가 넣는다) — 고른 상태로 둔다 */
export const DRAFT_MARK = '(여기에 할 일을 적으세요)';
/** 넘겨받은 글을 버리는 나이 */
export const DRAFT_MAX_AGE_MS = 10 * 60_000;
/** 활동 로그를 들고 있는 상한 */
export const MAX_EVENTS = 400;

export const cut = (s: string | null | undefined, n: number): string => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 진행 중인 차례(NEW·RUNNING)인가 */
export const isLiveTurn = (t: Pick<WorkspaceTurnView, 'state'> | undefined): boolean =>
  t !== undefined && (t.state === 'NEW' || t.state === 'RUNNING');

// ---------------------------------------------------------------- 주소

export interface WsHash {
  /** 작업 공간 id */
  readonly w: number | null;
  /** 대화 id */
  readonly t: number | null;
  /** 파일만 띄운 별도 창 */
  readonly pop: boolean;
}

const posInt = (s: string | undefined): number | null => {
  const n = Number(s);
  return s !== undefined && /^\d{1,15}$/.test(s) && n > 0 ? n : null;
};

/** `#w=<작업 공간>&t=<대화>[&pop=1]` */
export function parseHash(hash: string): WsHash {
  const h = hash.replace(/^#/, '');
  const get = (k: string) => new RegExp(`(?:^|&)${k}=([^&]*)`).exec(h)?.[1];
  return { w: posInt(get('w')), t: posInt(get('t')), pop: get('pop') === '1' };
}

export function hashOf(w: number | null, t: number | null, pop = false): string {
  if (w === null) {
    return '';
  }
  return `#w=${w}${t !== null ? `&t=${t}` : ''}${pop ? '&pop=1' : ''}`;
}

/** 주소에 `pop=1` 이 있는가(별도 창으로 연 문서) */
export const isPopHash = (hash: string): boolean => parseHash(hash).pop;

// ---------------------------------------------------------------- 대화

/** 화면이 들고 있는 대화(조회 결과 + 증분으로 더한 활동 로그). */
export interface Conv {
  /** 고른 대화(null = 새 대화) */
  readonly thread: number | null;
  readonly turns: readonly WorkspaceTurnView[];
  readonly events: readonly IssueEventView[];
  readonly lastEv: number;
  readonly liveId: number;
  readonly running: NonNullable<WorkspaceThread['running']> | null;
  readonly pending: readonly WorkspacePending[];
  /** 한 번이라도 읽었다(읽기 전에는 「불러오는 중」) */
  readonly loaded: boolean;
}

export const emptyConv = (thread: number | null): Conv => ({
  thread,
  turns: [],
  events: [],
  lastEv: 0,
  liveId: 0,
  running: null,
  pending: [],
  loaded: false,
});

/**
 * 대화 상세를 앞 상태에 합친다. 처음부터(`inc=false`)면 활동 로그를 새로, 증분이면 새 이벤트만 더한다(보여 주는 차례가 바뀌었으면 새로).
 * 이미 답한 확인(`decided`)은 늦게 온 응답으로 되살아나지 않게 뺀다.
 */
export function mergeConv(prev: Conv, d: WorkspaceThread, inc: boolean, decided: ReadonlySet<number> = new Set()): Conv {
  const same = inc && d.liveId === prev.liveId;
  let events = same ? [...prev.events] : [];
  let lastEv = same ? prev.lastEv : 0;
  for (const e of d.events) {
    if (e.id > lastEv) {
      events.push(e);
      lastEv = e.id;
    }
  }
  if (events.length > MAX_EVENTS) {
    events = events.slice(-MAX_EVENTS);
  }
  return {
    thread: prev.thread,
    turns: d.turns,
    events,
    lastEv,
    liveId: d.liveId,
    running: d.running ?? null,
    pending: d.pending.filter((p) => !decided.has(p.id)),
    loaded: true,
  };
}

/** 진행 중 차례의 활동 로그(상태·도구 결과는 빼고 마지막 14줄). */
export function liveLog(events: readonly IssueEventView[]): readonly IssueEventView[] {
  return events.filter((e) => e.kind !== 'STATE' && e.kind !== 'TOOL_RESULT').slice(-14);
}

/** 대화 목록의 상태 점 */
export function threadDot(state: string): 'run' | 'ok' | 'err' {
  return state === 'RUNNING' || state === 'NEW' ? 'run' : state === 'DONE' ? 'ok' : 'err';
}

// ---------------------------------------------------------------- 바뀐 파일

export type ChangeKind = 'A' | 'M' | 'D';

export interface ChangedFile {
  readonly kind: ChangeKind;
  readonly path: string;
}

/** `workspace_turn.changed`(줄마다 `A|M|D 경로`)를 읽는다. 모양이 다른 줄(생략 안내 등)은 뺀다. */
export function changedFiles(changed: string | null | undefined): { readonly files: readonly ChangedFile[]; readonly more: boolean } {
  if (!changed) {
    return { files: [], more: false };
  }
  const rows = changed.split('\n');
  const files: ChangedFile[] = [];
  for (const l of rows) {
    const k = l[0];
    if (l[1] === ' ' && (k === 'A' || k === 'M' || k === 'D') && l.length > 2) {
      files.push({ kind: k, path: l.slice(2) });
    }
  }
  return { files, more: rows.length > files.length };
}

/** 되돌리기 확인 창의 대상(`파일 3개를`, 서버가 목록을 잘랐으면 `200개가 넘는 파일을`) */
export function revertWhat(changed: string | null | undefined): string {
  const { files, more } = changedFiles(changed);
  return more ? `${files.length}개가 넘는 파일을` : `파일 ${files.length}개를`;
}

/** 대화에서 가장 최근에 파일을 바꾼 차례의 변경(경로 → A/M/D) — 트리의 점·파일 찾기의 표시. 되돌린 차례는 건너뛴다. */
export function changedMap(turns: readonly Pick<WorkspaceTurnView, 'changed' | 'revertedAt'>[]): ReadonlyMap<string, ChangeKind> {
  const m = new Map<string, ChangeKind>();
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t === undefined || !t.changed || t.revertedAt) {
      continue;
    }
    for (const f of changedFiles(t.changed).files) {
      m.set(f.path, f.kind);
    }
    break;
  }
  return m;
}

/** 바뀐 파일이 든 폴더(지운 것은 빼고) */
export function changedDirs(m: ReadonlyMap<string, ChangeKind>): ReadonlySet<string> {
  const dirs = new Set<string>();
  m.forEach((k, p) => {
    if (k !== 'D') {
      const ps = p.split('/');
      for (let i = 1; i < ps.length; i++) {
        dirs.add(ps.slice(0, i).join('/'));
      }
    }
  });
  return dirs;
}

// ---------------------------------------------------------------- 파일 패널

export type ViewMode = 'source' | 'preview' | 'diff' | 'turn';

/** 파일 보기의 탭(이 요청의 변경 · 미리보기 · 원문 · 변경분). 글이 아니면 「이 요청의 변경」만. */
export function fileModes(path: string, data: FileResult | null, turn: number | null): readonly (readonly [ViewMode, string])[] {
  const text = data !== null && data.text !== undefined;
  const modes: (readonly [ViewMode, string])[] = turn !== null ? [['turn', '이 요청의 변경']] : [];
  if (text) {
    if (isMarkdown(path)) {
      modes.push(['preview', '미리보기']);
    }
    modes.push(['source', '원문'], ['diff', '변경분']);
  }
  return modes;
}

/** 파일을 열 때의 보기: 차례의 변경이면 그것, 마크다운이면 마지막으로 고른 것(기본 미리보기), 아니면 원문. */
export function initialMode(path: string, mode: ViewMode | null, turn: number | null, mdPref: string | null): ViewMode {
  if (turn !== null) {
    return 'turn';
  }
  if (mode !== null) {
    return mode;
  }
  return isMarkdown(path) ? (mdPref === 'source' ? 'source' : 'preview') : 'source';
}

/** 파일 경로를 폴더 부분과 이름으로(`a/b/c.md` → [`a/b/`, `c.md`]) */
export function splitPath(p: string): readonly [string, string] {
  const i = p.lastIndexOf('/') + 1;
  return [p.slice(0, i), p.slice(i)];
}

/** 파일이 있는 폴더(루트면 '') */
export const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/** 파일까지 가는 폴더들(`a/b/c.md` → `a`, `a/b`) */
export function ancestors(p: string): readonly string[] {
  const ps = p.split('/');
  const out: string[] = [];
  for (let i = 1; i < ps.length; i++) {
    out.push(ps.slice(0, i).join('/'));
  }
  return out;
}

export type DiffRowKind = 'h' | 'a' | 'd' | 'm' | '';

/** 통합 diff → 그릴 줄(파일 머리 — diff --git·index·---·+++ — 는 뺀다, 첫 `@@` 부터). */
export function diffRows(diff: string): readonly { readonly k: DiffRowKind; readonly text: string }[] {
  const out: { k: DiffRowKind; text: string }[] = [];
  let on = false;
  for (const l of diff.replace(/\r/g, '').replace(/\n+$/, '').split('\n')) {
    if (l.startsWith('@@')) {
      on = true;
      out.push({ k: 'h', text: l });
      continue;
    }
    if (!on) {
      continue;
    }
    const c = l[0];
    out.push({ k: c === '+' ? 'a' : c === '-' ? 'd' : c === '\\' ? 'm' : '', text: l });
  }
  return out;
}

/** 최근에 연 파일(맨 앞이 가장 최근, 12개까지). 저장해 둔 값의 모양을 믿지 않는다. */
export function pushRecent(raw: unknown, path: string, max = 12): readonly string[] {
  const list = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x !== path) : [];
  return [path, ...list].slice(0, max);
}

export function recentList(raw: unknown): readonly string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

// ---------------------------------------------------------------- 파일 찾기(Ctrl+P)

/**
 * 이름 맞추기 점수(클수록 앞). 파일 이름에 그대로 있으면 가장 앞(이름 첫머리면 더), 경로에 있으면 다음,
 * 글자가 순서대로만 있어도 맞는 것으로 본다(사이가 벌어질수록 뒤). 안 맞으면 -1. `q` 는 소문자·공백 없음.
 */
export function qoScore(path: string, q: string): number {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf('/') + 1);
  let i = name.indexOf(q);
  if (i >= 0) {
    return 1000 - i * 3 - name.length * 0.2 + (i === 0 ? 150 : 0) - p.length * 0.02;
  }
  i = p.indexOf(q);
  if (i >= 0) {
    return 500 - p.length * 0.1;
  }
  let k = 0;
  let gaps = 0;
  let last = -1;
  for (let j = 0; j < p.length && k < q.length; j++) {
    if (p[j] === q[k]) {
      if (last >= 0) {
        gaps += j - last - 1;
      }
      last = j;
      k++;
    }
  }
  return k === q.length ? 200 - gaps - p.length * 0.05 : -1;
}

/**
 * 찾기 목록. 찾는 말이 없으면 최근에 연 파일 → 이 대화에서 바뀐 파일(지운 것 빼고) → 앞쪽 파일(40개까지),
 * 있으면 점수순 60개(같으면 짧은 경로가 앞).
 */
export function finderList(
  files: readonly string[],
  query: string,
  recent: readonly string[],
  changed: ReadonlyMap<string, ChangeKind>,
): readonly string[] {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (q === '') {
    const have = new Set(files);
    const seen = new Set<string>();
    const list: string[] = [];
    const lead = [...recent, ...[...changed.keys()].filter((p) => changed.get(p) !== 'D')];
    for (const p of lead) {
      if (have.has(p) && !seen.has(p)) {
        seen.add(p);
        list.push(p);
      }
    }
    for (const p of files) {
      if (list.length >= 40) {
        break;
      }
      if (!seen.has(p)) {
        list.push(p);
      }
    }
    return list;
  }
  return files
    .map((p) => [qoScore(p, q), p] as const)
    .filter((x) => x[0] >= 0)
    .sort((a, b) => b[0] - a[0] || a[1].length - b[1].length)
    .slice(0, 60)
    .map((x) => x[1]);
}

// ---------------------------------------------------------------- 입력칸

/** 입력칸에 파일 경로를 넣는다(`@` 로 찾기를 열었으면 그 `@` 를 바꾼다). 새 글과 커서 위치. */
export function insertPath(
  value: string,
  selStart: number,
  selEnd: number,
  path: string,
  mentionPos: number | null,
): { readonly value: string; readonly caret: number } {
  const ins = `\`${path}\` `;
  let a = selStart;
  let b = selEnd;
  if (mentionPos !== null && value[mentionPos] === '@') {
    a = mentionPos;
    b = mentionPos + 1;
  }
  return { value: value.slice(0, a) + ins + value.slice(b), caret: a + ins.length };
}

/** 인용을 입력칸에 더한다: 이어 붙이기(`inline`, 경로) 또는 빈 줄을 두고 아래에. */
export function appendQuote(value: string, q: string, inline: boolean): string {
  if (inline) {
    return value + q;
  }
  return (value.trim() ? `${value.replace(/\s+$/, '')}\n\n` : '') + q;
}

/** 입력칸에서 방금 친 `@` 가 낱말 첫 글자인가(파일 찾기를 연다). `pos` 는 그 `@` 의 위치. */
export function isMention(value: string, pos: number): boolean {
  return pos >= 0 && value[pos] === '@' && (pos === 0 || /\s/.test(value[pos - 1] ?? ''));
}

// ---------------------------------------------------------------- 긁어서 질문

export interface QuotePick {
  readonly text: string;
  /** 파일에서 긁었으면 그 경로(답변이면 null) */
  readonly path: string | null;
  /** 원문 보기에서 긁었으면 줄 번호(처음·끝) */
  readonly lines: readonly [number, number] | null;
}

/** 긁은 글 다듬기: 앞의 빈 줄과 끝의 공백을 뗀다. */
export const pickText = (s: string): string => s.replace(/\r/g, '').replace(/^\n+|\s+$/g, '');

/**
 * 원문 보기에서 긁은 줄 번호. `head` = 원문 처음부터 긁기 시작한 곳까지의 글, `selected` = 긁은 글 그대로.
 * 긁기가 앞 줄 끝의 줄바꿈부터 시작했으면 그만큼 뒤 줄로 친다.
 */
export function quoteLines(head: string, selected: string): readonly [number, number] {
  const lead = selected.length - selected.replace(/^\n+/, '').length;
  const a = head.split('\n').length + lead;
  return [a, a + pickText(selected).split('\n').length - 1];
}

/** 입력칸에 넣을 인용(`경로` N–M줄 의 이 부분: + `> ` 줄들). 3,000자를 넘으면 자른다. */
export function quoteText(p: QuotePick): string {
  let t = p.text;
  if (t.length > 3000) {
    t = `${t.slice(0, 3000)}\n…(이하 생략)`;
  }
  const L = p.lines;
  const where = L === null ? '' : L[0] === L[1] ? ` ${L[0]}줄` : ` ${L[0]}–${L[1]}줄`;
  const head = p.path !== null ? `\`${p.path}\`${where} 의 이 부분:` : '위 답변의 이 부분:';
  return `${head}\n${t
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')}\n\n`;
}

// ---------------------------------------------------------------- 넘겨받은 글 · 창 사이 신호

/** 다른 화면이 넘겨준 글(`ws.draft` — `{text, from, at}`). 모양이 다르거나 10분 지났으면 null. */
export function readDraft(raw: unknown, now: number): { readonly text: string; readonly from: string } | null {
  if (raw === null || typeof raw !== 'object') {
    return null;
  }
  const d = raw as { text?: unknown; from?: unknown; at?: unknown };
  if (typeof d.text !== 'string' || d.text === '') {
    return null;
  }
  const at = typeof d.at === 'number' ? d.at : 0;
  if (now - at > DRAFT_MAX_AGE_MS) {
    return null;
  }
  return { text: d.text, from: typeof d.from === 'string' && d.from !== '' ? d.from : '넘겨받은 글' };
}

/** 대화 창 → 파일 창: 연 파일(`ws.popopen`) */
export interface PopOpen {
  readonly ws: number;
  readonly path: string;
  readonly mode: ViewMode | null;
  readonly turn: number | null;
}

const MODES: readonly string[] = ['source', 'preview', 'diff', 'turn'];

export function readPopOpen(raw: unknown): PopOpen | null {
  if (raw === null || typeof raw !== 'object') {
    return null;
  }
  const d = raw as { ws?: unknown; path?: unknown; mode?: unknown; turn?: unknown };
  if (typeof d.ws !== 'number' || typeof d.path !== 'string' || d.path === '') {
    return null;
  }
  return {
    ws: d.ws,
    path: d.path,
    mode: typeof d.mode === 'string' && MODES.includes(d.mode) ? (d.mode as ViewMode) : null,
    turn: typeof d.turn === 'number' ? d.turn : null,
  };
}

/**
 * 파일 패널이 보던 작업 공간의 폴더가 바뀌었나(같은 작업 공간인데 두 폴더를 다 알고, 다르다). 처음 알게 된 것·잠깐 모르는 것은 바뀐 것이 아니다.
 */
export function folderMoved(shownWs: number | null | undefined, shownRoot: string | null, ws: number | null, root: string | null): boolean {
  return ws !== null && shownWs === ws && shownRoot !== null && root !== null && shownRoot !== root;
}

/**
 * 파일 창이 따라갈 대화: 작업 공간에서 돌고 있는 대화, 없으면 대화 창이 마지막으로 연 대화(`ws.thread.<id>` — 두 창이 함께 본다).
 * 이 대화의 마지막 차례가 작업 중인 동안 파일 창은 펼친 폴더를 다시 읽고, 끝나면 트리와 연 파일을 새로 읽고, 바뀐 파일 표시를 단다.
 */
export function followThread(running: number | null, saved: string | null): number | null {
  if (running !== null) {
    return running;
  }
  const n = Number(saved);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 파일 창 → 대화 창: 긁은 인용·경로(`ws.quote`) */
export function readQuote(raw: unknown): { readonly ws: number; readonly text: string; readonly inline: boolean } | null {
  if (raw === null || typeof raw !== 'object') {
    return null;
  }
  const d = raw as { ws?: unknown; text?: unknown; inline?: unknown };
  return typeof d.ws === 'number' && typeof d.text === 'string' && d.text !== ''
    ? { ws: d.ws, text: d.text, inline: d.inline === true }
    : null;
}

// ---------------------------------------------------------------- 답변 → 이슈

/** 답변을 이슈 초안으로: 첫 제목 줄(#~###)이 제목(없으면 요청), 나머지가 본문 + 요청·작업 공간 표시. */
export function answerIssue(
  t: Pick<WorkspaceTurnView, 'answerMd' | 'question'>,
  wsName: string | null,
): { readonly title: string; readonly body: string } {
  const md = t.answerMd ?? '';
  const lines = md.replace(/\r/g, '').split('\n');
  const ti = lines.findIndex((l) => /^#{1,3}\s+\S/.test(l));
  const title = cut(ti >= 0 ? (lines[ti] ?? '').replace(/^#+\s+/, '') : t.question, 120);
  const body =
    (ti >= 0
      ? lines
          .filter((_, i) => i !== ti)
          .join('\n')
          .trim()
      : md.trim()) + `\n\n---\n요청: ${cut(t.question, 400)}${wsName !== null ? `\n(작업 공간 「${wsName}」 대화에서 정리)` : ''}`;
  return { title, body };
}

// ---------------------------------------------------------------- 목록·머리

/** 머리줄의 실행 방식 배지 설명 */
export function modeTitle(w: Pick<WorkspaceRow, 'mcp' | 'skills'>): string {
  return `이 작업 공간의 실행 방식${w.mcp.length ? ` · MCP ${w.mcp.join(', ')}` : ''}${w.skills.length ? ` · 스킬 ${w.skills.join(', ')}` : ''} — 왼쪽 목록의 톱니바퀴에서 바꿉니다`;
}

/** 처음 고를 작업 공간: 주소 → 마지막으로 보던 것 → 맨 위. 주소의 것이 목록에 없으면 `missing`. */
export function pickWorkspace(
  list: readonly Pick<WorkspaceRow, 'id'>[],
  hashW: number | null,
  saved: number | null,
): { readonly id: number | null; readonly missing: number | null } {
  const has = (id: number | null) => id !== null && list.some((w) => w.id === id);
  if (has(hashW)) {
    return { id: hashW, missing: null };
  }
  const missing = hashW !== null ? hashW : null;
  if (has(saved)) {
    return { id: saved, missing };
  }
  return { id: list[0]?.id ?? null, missing };
}

/** 등록 창의 찾아보기에서 지금 위치를 고를 수 있는가(고치는 중인 작업 공간의 자기 폴더는 된다). */
export function browseSelectable(selectable: boolean, dir: string, editingPath: string | null): boolean {
  return selectable || (editingPath !== null && editingPath.toLowerCase() === dir.toLowerCase());
}

/** 대화 | 파일 경계(%) — 끈 위치를 12~88% 로 */
export function splitPct(clientX: number, left: number, width: number): number {
  if (width <= 0) {
    return 42;
  }
  return Math.max(12, Math.min(88, ((clientX - left) / width) * 100));
}
