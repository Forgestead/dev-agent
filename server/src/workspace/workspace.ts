import { statSync } from 'node:fs';
import { dirname, isAbsolute, sep } from 'node:path';

import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { realPath, sameFile } from '@forgestead/agent-core/platform/real-path.ts';

import type { WorkspaceTurnView } from '../api/workspace.ts';
import type { workspace, workspaceTurn } from '../db/schema.ts';

/**
 * 작업 공간: 사용자가 등록한 로컬 폴더 하나. 이 폴더를 작업 디렉터리로 한 세션과 대화한다.
 * 권한(`mode`): bypass(묻지 않고 전부 실행) / ask(파일 수정·명령 실행 전에 화면에서 확인).
 * 대화의 한 차례(요청 + 답변)가 `workspace_turn` 한 행이고, 같은 대화(`threadId` = 첫 차례의 id)는 세션 하나를 이어 쓴다.
 */
export type Workspace = typeof workspace.$inferSelect;
export type WorkspaceTurn = typeof workspaceTurn.$inferSelect;

export const BYPASS = 'bypass';
export const ASK = 'ask';
export const MODES: readonly string[] = [BYPASS, ASK];
export const MODELS: readonly string[] = ['fable', 'opus', 'sonnet', 'haiku'];

export const NEW = 'NEW';
export const RUNNING = 'RUNNING';
export const DONE = 'DONE';
export const FAILED = 'FAILED';
export const ABORTED = 'ABORTED';

/** 이벤트 버스의 세션 id 공간: 차례 id + 30억(질의 10억, 플랫폼 관리 20억). */
export const EVENT_BASE = 3_000_000_000;
/** 사용량 기록·엔진의 구분. */
export const SOURCE = 'workspace';
/** 메신저로 접수한 차례(끝나면 메신저로 답한다). 화면은 null. */
export const ORIGIN_MESSENGER = 'messenger';
/** 메신저로 보내는 글의 접두어. 어댑터가 자기가 보낸 글로 거른다(`MessengerPort.receiveSelf` 규약). */
export const PFX = '[작업] ';

export function eventId(turnId: number): number {
  return EVENT_BASE + turnId;
}

export function isActive(t: Pick<WorkspaceTurn, 'state'>): boolean {
  return t.state === NEW || t.state === RUNNING;
}

/** 쉼표로 이은 이름 목록(빈 항목·겹침 제외). */
export function names(csv: string | null | undefined): string[] {
  const out: string[] = [];
  for (const s of (csv ?? '').split(',')) {
    const n = s.trim();
    if (n !== '' && !out.includes(n)) {
      out.push(n);
    }
  }
  return out;
}

export function skillList(w: Pick<Workspace, 'skills'>): string[] {
  return names(w.skills);
}

/**
 * 세션에 실을 MCP 서버 이름. 고른 목록이 있으면 그것(빈 목록 = 싣지 않음), 없으면(1.18 에서 저장한 행) `opsMcp` 가 켜져 있을 때
 * 지금 등록된 서버 전부(`all`).
 */
export function mcpList(w: Pick<Workspace, 'mcpServers' | 'opsMcp'>, all: readonly string[]): string[] {
  if (w.mcpServers !== null) {
    return names(w.mcpServers);
  }
  return w.opsMcp ? [...all] : [];
}

/** 앞뒤 공백을 떼고 `max` 자에서 자른다(`…`). */
export function abbreviate(s: string | null | undefined, max: number): string {
  const t = (s ?? '').trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 등록할 폴더 경로 확인: 절대 경로의 실제 디렉터리여야 하고, 드라이브 루트·사용자 홈 자체는 받지 않는다(범위가 너무 넓다).
 * 돌려주는 값은 링크를 푼 실제 경로. 받을 수 없으면 {@link InputError}(글은 Java 판과 같다).
 */
export function checkPath(raw: string | null | undefined, home: string | null): string {
  let s = (raw ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).trim(); // 탐색기 「경로로 복사」는 따옴표를 붙인다
  }
  if (s === '') {
    throw new InputError('폴더 경로를 입력하세요.');
  }
  if (s.includes('\0')) {
    throw new InputError(`경로를 읽을 수 없습니다: ${s}`);
  }
  if (!isAbsolute(s)) {
    throw new InputError(`전체 경로(절대 경로)로 입력하세요: ${s}`);
  }
  if (!isDirectory(s)) {
    throw new InputError(`폴더가 없습니다: ${s}`);
  }
  let real: string;
  try {
    real = realPath(s);
  } catch {
    throw new InputError(`폴더를 열 수 없습니다: ${s}`);
  }
  if (dirname(real) === real) {
    throw new InputError('드라이브 전체(루트)는 등록할 수 없습니다. 작업할 폴더를 지정하세요.');
  }
  if (home !== null && home !== '' && isDirectory(home) && samePath(home, real)) {
    throw new InputError('사용자 홈 폴더 전체는 등록할 수 없습니다. 그 안의 작업 폴더를 지정하세요.');
  }
  return real;
}

/** 저장된 경로와 실제 경로가 같은 폴더인가. 둘 다 있으면 파일 번호까지 보고(`sameFile`), 없어진 폴더면 글자로(Windows 는 대소문자 무시). */
export function samePath(stored: string, real: string): boolean {
  try {
    return sameFile(stored, real);
  } catch {
    return process.platform === 'win32' ? stored.toLowerCase() === real.toLowerCase() : stored === real;
  }
}

/** 이 OS 의 기본 파일 시스템이 경로의 대소문자를 가리지 않는가(Windows·macOS). Linux 는 가린다. */
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/**
 * 작업 공간 안의 경로를 상대 경로(`/`)로 줄인다. 밖이면 그대로. 확인 창에 보이는 경로라, 대소문자를 가리는 곳(Linux)에서
 * 대소문자만 다른 바깥 폴더(`/home/u/App` ↔ 작업 공간 `/home/u/app`)를 안쪽 경로로 보여 주지 않게 대소문자는 OS 에 맞춰 본다.
 */
export function shortenPath(text: string, root: string, ignoreCase = CASE_INSENSITIVE_FS): string {
  const head = text.slice(0, root.length);
  const same = ignoreCase ? head.toLowerCase() === root.toLowerCase() : head === root;
  if (text.length > root.length + 1 && same && '\\/'.includes(text[root.length]!)) {
    return text.slice(root.length + 1).replaceAll('\\', '/');
  }
  return text;
}

const SUMMARY_KEYS = ['command', 'file_path', 'notebook_path', 'path', 'url', 'query', 'pattern', 'description', 'prompt'];

/** 확인 창에 보여 줄 한 줄 요약: 명령이면 명령, 파일 도구면 경로, 그 밖에는 입력 앞부분. */
export function summarize(input: Record<string, unknown> | null | undefined): string {
  if (input === null || input === undefined) {
    return '';
  }
  for (const k of SUMMARY_KEYS) {
    const v = input[k];
    if (v !== null && v !== undefined) {
      return abbreviate(String(v).replace(/\s+/g, ' '), 300);
    }
  }
  return abbreviate(JSON.stringify(input), 300);
}

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/** 확인 창의 상세: 바꾸려는 내용(이전 → 이후)이나 쓰려는 내용, 명령, 그 밖에는 입력 전체. */
export function detail(input: Record<string, unknown> | null | undefined): string {
  if (input === null || input === undefined) {
    return '';
  }
  let d: string;
  if (input.old_string != null || input.new_string != null) {
    d = `[이전]\n${text(input.old_string)}\n\n[이후]\n${text(input.new_string)}`;
  } else if (input.content != null) {
    d = text(input.content);
  } else if (input.command != null) {
    d = text(input.command) + (input.description != null ? `\n\n# ${text(input.description)}` : '');
  } else {
    d = JSON.stringify(input, null, 2);
  }
  return d.length <= 6000 ? d : `${d.slice(0, 6000)}\n…(이하 생략)`;
}

/** 메신저 글에서 작업 공간 이름과 요청을 가르는 첫 콜론(반각·전각). 주소의 `://` 와 드라이브 문자(`C:\`)는 건너뛴다. 없으면 -1. */
export function indexOfColon(t: string): number {
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '：') {
      return i;
    }
    if (c === ':') {
      const url = t.startsWith('://', i);
      const drive = i === 1 && i + 1 < t.length && (t[2] === '\\' || t[2] === '/');
      if (url) {
        return -1; // 이름 자리에 주소가 왔다: 이름 지정이 없는 요청으로 본다
      }
      if (!drive) {
        return i;
      }
    }
  }
  return -1;
}

/** 이름으로 작업 공간 찾기: 정확히 같은 이름 → 그 글자로 시작하는 유일한 것 → 그 글자를 포함하는 유일한 것. */
export function match<T extends Pick<Workspace, 'name'>>(all: readonly T[], name: string | null | undefined): T | null {
  const n = (name ?? '').trim().toLowerCase();
  if (n === '') {
    return null;
  }
  const exact = all.find((w) => w.name.toLowerCase() === n);
  if (exact !== undefined) {
    return exact;
  }
  const pre = all.filter((w) => w.name.toLowerCase().startsWith(n));
  if (pre.length === 1) {
    return pre[0]!;
  }
  const has = all.filter((w) => w.name.toLowerCase().includes(n));
  return has.length === 1 ? has[0]! : null;
}

/** 화면에 보내는 차례(Java `WorkspaceTurn` 의 JSON 과 같은 이름 — 시각은 ISO 글). `checkpoint` 는 되돌리기 지점이 남아 있는가. */
export function turnView(t: WorkspaceTurn, checkpoint = false): WorkspaceTurnView {
  const iso = (d: Date | null) => (d === null ? null : d.toISOString());
  return {
    id: t.id,
    workspaceId: t.workspaceId,
    threadId: t.threadId,
    question: t.question,
    answerMd: t.answerMd,
    state: t.state,
    claudeSessionId: t.claudeSessionId,
    model: t.model,
    lastError: t.lastError,
    turns: t.turns,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    elapsedMs: t.elapsedMs,
    changed: t.changed,
    origin: t.origin,
    revertedAt: iso(t.revertedAt),
    checkpoint,
    createdAt: iso(t.createdAt),
    startedAt: iso(t.startedAt),
    finishedAt: iso(t.finishedAt),
    updatedAt: iso(t.updatedAt),
    active: isActive(t),
  };
}

/** 경로 구분자(테스트가 OS 에 맞춰 쓴다). */
export const SEP = sep;
