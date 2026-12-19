/** 플랫폼 관리(상단바 렌치 버튼의 채팅 창) API 의 모양 — 서버(`maintain/`)와 화면이 함께 쓴다. */
import type { IssueEventView } from './common.ts';

/** 대화 목록의 한 줄. */
export interface MaintainThreadRow {
  /** 대화 id(첫 차례의 id) */
  readonly id: number;
  readonly turns: number;
  /** 첫 질문 */
  readonly title: string;
  /** 마지막 차례의 상태 */
  readonly state: string;
  /** ISO */
  readonly updatedAt: string;
}

/** `GET /api/maintain` — 버튼·창의 기본 정보. 쓸 수 없는 설치면 `enabled: false` 와 이유만. */
export type MaintainOverview =
  | { readonly enabled: false; readonly reason: string }
  | {
      readonly enabled: true;
      readonly runningId: number | null;
      readonly runningThread: number | null;
      readonly threads: readonly MaintainThreadRow[];
      readonly models: readonly string[];
      readonly defaultModel: string;
      /** 소스 저장소 경로 */
      readonly repo: string;
      readonly limited: boolean;
      readonly limitUntil: string | null;
    };

/** 차례(질문 하나와 답) — 시각은 ISO 글. */
export interface MaintainTurnView {
  readonly id: number;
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
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly updatedAt: string;
  readonly active: boolean;
}

/** `GET /api/maintain/threads/{id}` — 차례 전부 + 마지막 차례의 활동 로그(`afterId` 뒤). */
export interface MaintainThread {
  readonly threadId: number;
  readonly turns: readonly MaintainTurnView[];
  /** 활동 로그를 보여 주는 차례(마지막 차례) */
  readonly liveId: number;
  readonly events: readonly IssueEventView[];
  /** 실행 중일 때만 */
  readonly running?: { readonly model: string; readonly effort: string; /** 밀리초 */ readonly startedAt: number };
}

/** `GET /api/maintain/status` — 저장소 상태. 읽지 못했으면 `error` 만 있다. */
export type MaintainStatus =
  | { readonly enabled: false; readonly reason: string }
  | {
      readonly enabled: true;
      readonly busy: boolean;
      readonly error?: string;
      readonly branch?: string;
      readonly upstream?: string | null;
      readonly ahead?: number;
      readonly behind?: number;
      /** 바뀐 파일 수 */
      readonly dirty?: number;
      /** 바뀐 파일(앞 30개) */
      readonly files?: readonly string[];
      /** 마지막 커밋 `해시 제목` */
      readonly head?: string;
      /** 올리지 않은 커밋(앞 20개) */
      readonly unpushed?: readonly string[];
      /** 지금 프로그램이 만들어진 시각(밀리초) */
      readonly builtAt?: number;
      /** 띄운 뒤 프로그램이 바뀌어 재시작해야 반영된다(감시자 아래에서 돌 때만) */
      readonly restartNeeded?: boolean;
    };

/** `POST /api/maintain` */
export type MaintainSubmit =
  { readonly ok: true; readonly id: number; readonly threadId: number } | { readonly ok: false; readonly result: string };
