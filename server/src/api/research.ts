/**
 * 리서치(질의) 화면이 부르는 API 의 모양 — 서버(`http/research-routes.ts`·`routine-routes.ts`)와 화면이 함께 쓴다.
 * 스레드 목록(`ResearchOverview`)·루틴 목록(`RoutineList`)은 홈도 부르므로 `lists.ts` 에 있다.
 */
import type { IssueEventView } from './common.ts';

/** 이벤트의 세션 id 공간 분리: 질의 id + 10억(이슈 세션의 이벤트와 같은 테이블·같은 실시간 스트림을 쓴다). */
export const RESEARCH_EVENT_BASE = 1_000_000_000;

/** `GET /api/research/options` — 새 질문 폼의 선택지. */
export interface ResearchOptions {
  /** 질의 워크플로우가 켜져 있는가(`RESEARCH_ENABLED` 와 `ISSUE_ENABLED` 둘 다) */
  readonly enabled: boolean;
  /** 대상 프로젝트(`owner/repo`) */
  readonly projects: readonly string[];
  readonly models: readonly string[];
  readonly efforts: readonly string[];
  readonly defaultModel: string;
  readonly defaultEffort: string;
  /** 실행 상한(분·턴) */
  readonly timeoutMin: number;
  readonly maxTurns: number;
  /** 2차 검증 기본값 */
  readonly defaultVerify: boolean;
}

/**
 * `GET /api/research/branches?project=` — 프로젝트의 기본 브랜치와 브랜치 목록(기본 브랜치가 맨 앞).
 * 조회에 실패하면 이유(`error`)와 빈 목록.
 */
export type ResearchBranches =
  | { readonly project: string; readonly defaultBranch: string; readonly branches: readonly string[] }
  | { readonly error: string; readonly branches: readonly string[] };

/** 질의 1건(스레드의 한 항목, `research_job` 행 그대로에 시각은 ISO, 진행 중인지 덧붙였다). */
export interface ResearchJobView {
  readonly id: number;
  /** 후속 질문이면 바로 앞 항목 */
  readonly parentId: number | null;
  /** 스레드의 첫 질문(첫 질문이면 자기 id) */
  readonly rootId: number;
  readonly question: string;
  /** 쉼표 구분 `owner/repo` 또는 `owner/repo@branch`(첫 항목이 작업 디렉터리) */
  readonly projects: string;
  readonly model: string | null;
  readonly effort: string | null;
  /** NEW · RUNNING · DONE · FAILED · ABORTED */
  readonly state: string;
  readonly claudeSessionId: string | null;
  /** 결과 문서(마크다운) */
  readonly resultMd: string | null;
  readonly lastError: string | null;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly elapsedMs: number;
  /** 끝나면 메신저로 알릴지 */
  readonly notify: boolean;
  /** dashboard · messenger · routine */
  readonly requester: string | null;
  /** 2차 검증을 하는지 */
  readonly verify: boolean;
  /** PASS · FIXED · FAIL · SKIPPED */
  readonly verifyState: string | null;
  /** 검증자 보고서(마크다운) */
  readonly verifyMd: string | null;
  /** doc(조사 문서) · issue(이슈 초안) */
  readonly kind: string;
  /** 첨부 이미지 이름(쉼표 구분) — `GET /api/research/:id/attach/:name` */
  readonly attachments: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly updatedAt: string;
  /** 끝나지 않았다(NEW·RUNNING) */
  readonly active: boolean;
}

/** `GET /api/research/:id?afterId=&limit=` — 스레드 전체(어느 항목 id 로 불러도) + 이벤트(`afterId` 다음부터, id 순). 없으면 404. */
export interface ResearchThread {
  readonly rootId: number;
  readonly items: readonly ResearchJobView[];
  /** 항목들의 이벤트 세션 id(`RESEARCH_EVENT_BASE` + 항목 id) — 실시간 이벤트를 이 스레드의 것으로 거른다 */
  readonly eventIds: readonly number[];
  readonly events: readonly IssueEventView[];
}

/** `POST /api/research` — 질문 접수(폼). 받지 않으면 이유. */
export type ResearchSubmitResult =
  | { readonly ok: true; readonly id: number; readonly rootId: number; readonly result: string }
  | { readonly ok: false; readonly result: string };

/** `POST /api/research/attach` — 이미지 한 장 올리기(본문 = 파일 바이트). `name` 을 접수 때 `attachments` 로 보낸다. */
export type AttachResult = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly result: string };

/** `POST /api/routines/run` — 루틴을 지금 한 번 실행. 접수된 질의 id. */
export type RoutineRunResult =
  { readonly ok: true; readonly result: string; readonly jobId: number } | { readonly ok: false; readonly result: string };
