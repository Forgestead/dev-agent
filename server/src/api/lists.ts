/**
 * 홈 화면이 모아 보는 목록 API 의 응답 모양 — 서버와 화면이 함께 쓴다. 질의(리서치) 스레드·루틴·작업 공간.
 * (이슈 세션은 `agent.ts`.) 화면을 옮길 때 그 화면이 쓰는 나머지 API 의 모양도 여기·옆 파일에 더한다.
 */

// ---------------------------------------------------------------- 질의(리서치)

/** 질의 스레드 한 줄(첫 질문 + 후속 요약). 시각은 ISO. */
export interface ResearchThreadRow {
  readonly id: number;
  readonly question: string;
  /** `owner/repo` 또는 `owner/repo@branch` */
  readonly projects: readonly string[];
  readonly model: string | null;
  readonly effort: string | null;
  /** 스레드 전체의 상태(마지막 항목) — NEW · RUNNING · DONE · FAILED · ABORTED */
  readonly state: string;
  readonly followups: number;
  readonly verify: boolean;
  /** PASS · FIXED · FAIL · SKIPPED(검증하지 않았으면 null) */
  readonly verifyState: string | null;
  /** doc · issue */
  readonly kind: string;
  readonly requester: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** `GET /api/research` */
export interface ResearchOverview {
  readonly enabled: boolean;
  readonly threads: readonly ResearchThreadRow[];
  readonly runningId: number | null;
  /** 실행 중일 때만 */
  readonly running?: {
    readonly id: number;
    readonly rootId: number;
    readonly model: string;
    readonly effort: string;
    readonly startedAt: number;
  };
  readonly limited: boolean;
  readonly limitUntil: string | null;
}

/** 루틴(예약 질의) 한 건. 시각은 ISO, `runAt` 은 `HH:mm`. */
export interface RoutineView {
  readonly id: number;
  readonly name: string;
  readonly question: string;
  readonly projects: readonly string[];
  readonly model: string | null;
  readonly effort: string | null;
  readonly verify: boolean | null;
  /** MON … SUN */
  readonly days: readonly string[];
  readonly runAt: string;
  readonly notify: boolean;
  readonly enabled: boolean;
  readonly lastRunAt: string | null;
  readonly lastJobId: number | null;
  /** 다음 실행 시각(꺼져 있거나 요일이 없으면 null) */
  readonly nextRunAt: string | null;
}

/** `GET /api/routines` */
export interface RoutineList {
  /** 요일 키 전부(순서대로) */
  readonly days: readonly string[];
  readonly routines: readonly RoutineView[];
}

// ---------------------------------------------------------------- 작업 공간

export interface McpChoice {
  readonly name: string;
  readonly description: string | null;
  /** 꺼 둔 서버도 고를 수는 있다(켜야 실린다). */
  readonly enabled: boolean;
}

export interface SkillChoice {
  readonly name: string;
  readonly description: string | null;
  /** 적용 단계가 「작업 공간」이라 모든 작업 공간에 실리는 것. */
  readonly auto: boolean;
}

/** 작업 공간 한 곳. */
export interface WorkspaceRow {
  readonly id: number;
  readonly name: string;
  readonly path: string;
  /** bypass(바로 실행) · ask(확인 후 실행) */
  readonly mode: string;
  readonly mcp: readonly string[];
  readonly skills: readonly string[];
  /** 폴더가 있는가 */
  readonly exists: boolean;
  /** 실행 중인 대화(없으면 null) */
  readonly runningThread: number | null;
  /** 사용자 확인을 기다리는 건수 */
  readonly waiting: number;
}

/** `GET /api/workspaces` — 꺼져 있으면 이유만. */
export type WorkspaceOverview =
  | { readonly enabled: false; readonly reason: string }
  | {
      readonly enabled: true;
      readonly workspaces: readonly WorkspaceRow[];
      readonly models: readonly string[];
      readonly defaultModel: string;
      readonly mcpServers: readonly McpChoice[];
      readonly skills: readonly SkillChoice[];
      readonly limited: boolean;
      readonly limitUntil: string | null;
    };

/** 작업 공간 대화 한 줄(`GET /api/workspaces/recent` 는 이것의 목록). */
export interface WorkspaceThreadRow {
  readonly workspaceId: number;
  /** 작업 공간 이름(지워졌으면 null) */
  readonly workspace: string | null;
  /** 대화 id(첫 차례의 id) */
  readonly id: number;
  readonly turns: number;
  /** 첫 요청 */
  readonly title: string;
  readonly state: string;
  readonly updatedAt: string;
}
