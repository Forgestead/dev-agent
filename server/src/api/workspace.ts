/**
 * 작업 공간 화면이 부르는 API 의 모양 — 서버(`http/workspace-routes.ts`·`workspace/`)와 화면이 함께 쓴다.
 * 작업 공간 목록(`WorkspaceOverview`)·대화 목록 한 줄(`WorkspaceThreadRow`)은 홈도 부르므로 `lists.ts` 에 있다.
 *
 * 폴더·파일 보기(`browse`·`tree`·`file`·`diff`·`names`·차례의 변경분)는 받을 수 없는 입력이면 400 `{error}`({@link WorkspaceViewError}).
 */
import type { IssueEventView } from './common.ts';

/** 받을 수 없는 입력(폴더 밖 경로·없는 파일 …) — 보기 API 의 400 응답. */
export interface WorkspaceViewError {
  readonly error: string;
}

// ---------------------------------------------------------------- 대화

/** 차례(요청 하나와 답) — 시각은 ISO 글. */
export interface WorkspaceTurnView {
  readonly id: number;
  readonly workspaceId: number;
  /** 대화 id(첫 차례의 id) */
  readonly threadId: number;
  readonly question: string;
  readonly answerMd: string | null;
  /** NEW · RUNNING · DONE · FAILED · ABORTED */
  readonly state: string;
  readonly claudeSessionId: string | null;
  readonly model: string | null;
  readonly lastError: string | null;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly elapsedMs: number;
  /** 이 차례에 바뀐 파일(줄마다 `A|M|D 경로` — 폴더 스냅샷 비교). 보지 못했으면 null */
  readonly changed: string | null;
  /** 요청이 들어온 길(`messenger` 면 메신저) */
  readonly origin: string | null;
  /** 요청 전 상태로 되돌린 시각 */
  readonly revertedAt: string | null;
  /** 되돌리기 지점이 있다(이 차례의 변경분을 볼 수 있고 되돌릴 수 있다) */
  readonly checkpoint: boolean;
  readonly createdAt: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly updatedAt: string | null;
  /** 끝나지 않았다(NEW·RUNNING) */
  readonly active: boolean;
}

/** 「확인 후 실행」에서 사용자의 답을 기다리는 도구 실행. `createdAt` 은 밀리초. */
export interface WorkspacePending {
  readonly id: number;
  readonly turnId: number;
  readonly tool: string;
  /** 한 줄 요약(명령·파일 경로) */
  readonly summary: string;
  /** 자세한 입력(명령 전체·바꿀 내용) */
  readonly detail: string;
  readonly createdAt: number;
}

/** `GET /api/workspaces/threads/:threadId?afterId=` — 차례 전부 + 마지막 차례의 활동 로그(`afterId` 뒤). 없으면 404. */
export interface WorkspaceThread {
  readonly threadId: number;
  readonly workspaceId: number;
  readonly turns: readonly WorkspaceTurnView[];
  /** 활동 로그를 보여 주는 차례(마지막 차례) */
  readonly liveId: number;
  readonly events: readonly IssueEventView[];
  /** 마지막 차례가 진행 중일 때 확인을 기다리는 것 */
  readonly pending: readonly WorkspacePending[];
  /** 실행 중일 때만 */
  readonly running?: { readonly model: string; readonly effort: string; /** 밀리초 */ readonly startedAt: number };
}

/** `POST /api/workspaces/:id/ask` — 요청 접수(`threadId` 가 있으면 그 대화에 이어서). */
export type WorkspaceAskResult =
  { readonly ok: true; readonly id: number; readonly threadId: number } | { readonly ok: false; readonly result: string };

/** `POST /api/workspaces` — 등록(id 없음)·수정. */
export type WorkspaceSaveResult =
  { readonly ok: true; readonly id: number; readonly result: string } | { readonly ok: false; readonly result: string };

// ---------------------------------------------------------------- 폴더 찾아보기(등록할 폴더 고르기)

export interface BrowseItem {
  readonly name: string;
  /** 절대 경로(이 PC 의 표기 그대로). */
  readonly path: string;
  readonly git: boolean;
}

export interface Crumb {
  readonly name: string;
  readonly path: string;
}

/** 폴더 한 단계(하위 폴더 이름만). */
export interface BrowseResult {
  /** 지금 위치(실제 경로). */
  readonly dir: string;
  readonly parent: string | null;
  /** 위치를 이루는 조각(루트부터). */
  readonly crumbs: readonly Crumb[];
  readonly items: readonly BrowseItem[];
  readonly more: boolean;
  /** 드라이브 루트(유닉스는 '/' 하나). */
  readonly roots: readonly string[];
  readonly git: boolean;
  readonly claudeMd: boolean;
  /** 받은 경로가 없어 기본 위치를 보여 줄 때 그 경로. */
  readonly missing?: string;
}

/** `GET /api/workspaces/browse?dir=` — 폴더 한 단계 + 바로 가기 + 지금 위치를 등록할 수 있는지(없으면 `reason`). */
export interface WorkspaceBrowse extends BrowseResult {
  readonly shortcuts: readonly Crumb[];
  readonly selectable: boolean;
  readonly reason?: string;
}

// ---------------------------------------------------------------- 파일 패널(읽기 전용, 작업 공간 루트 안만)

export interface TreeItem {
  readonly name: string;
  /** 루트 기준 상대 경로('/' 구분). */
  readonly path: string;
  readonly dir: boolean;
  readonly size: number;
  /** 수정 시각(ms). */
  readonly mtime: number;
}

/** `GET /api/workspaces/:id/tree?dir=` — 폴더 한 단계(폴더 먼저, 이름순, `.git` 숨김). */
export interface TreeResult {
  readonly dir: string;
  readonly items: readonly TreeItem[];
  readonly more: boolean;
}

/**
 * `GET /api/workspaces/:id/file?path=&ifMtime=` — 글이면 `text`, 그림이면 `image`(바이트는 `/raw`), 너무 크면 `tooBig`,
 * 글이 아니면 `binary`. `ifMtime` 이 지금 수정 시각과 같으면 내용 없이 `unchanged`.
 */
export interface FileResult {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly mtime: number;
  readonly unchanged?: true;
  readonly image?: true;
  readonly tooBig?: true;
  readonly binary?: true;
  readonly text?: string;
}

/** `GET /api/workspaces/:id/diff?path=` — 마지막 커밋 대비 변경분. git 저장소가 아니거나 커밋이 없으면 `git=false`. */
export interface GitDiffResult {
  readonly path: string;
  readonly git: boolean;
  /** 커밋된 적 없는 새 파일(diff 가 비어 있을 때만 본다). */
  readonly untracked?: boolean;
  readonly diff?: string;
  readonly truncated?: true;
}

/** 두 파일의 차이(통합 diff — 첫 `@@` 부터). 비교하지 못했으면 `error`. */
export interface FileDiffResult {
  readonly git?: true;
  readonly diff?: string;
  readonly truncated?: true;
  readonly error?: string;
}

/** `GET /api/workspaces/turns/:id/diff?path=` — 그 차례에서 이 파일이 바뀐 내용(요청 전 → 요청 후). */
export interface TurnDiffResult extends FileDiffResult {
  readonly path: string;
  readonly turn: number;
  /** A 새로 만듦 · M 고침 · D 지움 */
  readonly kind: 'A' | 'M' | 'D';
}

/** `GET /api/workspaces/:id/names` — 폴더 전체의 파일 경로(「파일 찾기」용, 2만 개까지). */
export interface NamesResult {
  readonly files: readonly string[];
  readonly more: boolean;
}
