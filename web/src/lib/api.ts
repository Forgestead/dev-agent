import type { AgentDiff, AgentOverview, AgentSessionDetail, CreateIssueResult, OpenIssueList, StartIssueResult } from '@api/agent.ts';
import type { ActionResult, IssueEventView, MessengerNotify, NotificationList, SystemStatus } from '@api/common.ts';
import type { ResearchOverview, RoutineList, WorkspaceOverview, WorkspaceThreadRow } from '@api/lists.ts';
import type { MaintainOverview, MaintainStatus, MaintainSubmit, MaintainThread } from '@api/maintain.ts';
import { PLATFORMS_PATH } from '@api/peers.ts';
import type { PlatformInfo, TestResult } from '@api/platform.ts';
import type {
  AttachResult,
  ResearchBranches,
  ResearchOptions,
  ResearchSubmitResult,
  ResearchThread,
  RoutineRunResult,
} from '@api/research.ts';
import type {
  AgentModels,
  AgentModelsInfo,
  BundleImportResult,
  DoctorReport,
  IssueAutomationStats,
  IssueAutomationView,
  McpServerList,
  ProjectList,
  ProjectSettingsView,
  RepoListResult,
  ResultText,
  SetProjectsResult,
  SkillList,
} from '@api/settings.ts';
import type { UsageSummary } from '@api/usage.ts';
import type {
  FileResult,
  GitDiffResult,
  NamesResult,
  TreeResult,
  TurnDiffResult,
  WorkspaceAskResult,
  WorkspaceBrowse,
  WorkspaceSaveResult,
  WorkspaceThread,
  WorkspaceViewError,
} from '@api/workspace.ts';

/**
 * 서버 API 호출. 응답 모양은 서버와 함께 쓰는 `server/src/api` 의 타입이다 — 서버 라우트가 같은 타입을 `satisfies` 로 따른다.
 * 상태를 바꾸는 요청은 폼 본문(`application/x-www-form-urlencoded`)으로 보낸다(서버의 `Params` 가 읽는 형식).
 */

/** 2xx 가 아닌 응답(본문이 결과 JSON 이 아닌 것) 또는 연결 실패. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) {
    throw new ApiError(res.status, `${url} — HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/**
 * 보기 GET: 받을 수 없는 입력이면 서버가 400 `{error}` 로 답하므로 JSON 이면 상태와 무관하게 그대로 돌려준다(작업 공간 파일 패널).
 * JSON 이 아니면(서버가 내려가 있음 등) 오류.
 */
export async function getView<T>(url: string): Promise<T | WorkspaceViewError> {
  return readResult<T | WorkspaceViewError>(url, await fetch(url, { cache: 'no-store' }));
}

type FormValue = string | number | boolean | null | undefined | readonly string[];

/**
 * POST. 서버는 거부(400·403)도 `{ok:false, result}` JSON 으로 답하므로 JSON 이면 상태와 무관하게 그대로 돌려준다.
 * JSON 이 아니면(서버가 내려가 있음 등) 오류.
 */
export async function postForm<T>(url: string, body: Readonly<Record<string, FormValue>> = {}): Promise<T> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (Array.isArray(v)) {
      v.forEach((x) => form.append(k, x)); // 같은 이름 여러 개(path=a&path=b)
    } else if (v !== null && v !== undefined) {
      form.set(k, String(v));
    }
  }
  return readResult<T>(url, await fetch(url, { method: 'POST', body: form }));
}

/** POST(파일 바이트 그대로) — 리서치 첨부 이미지 올리기. */
export async function postBytes<T>(url: string, body: Blob): Promise<T> {
  return readResult<T>(url, await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body }));
}

/** POST(JSON 본문) — 구성 묶음 가져오기. */
export async function postJson<T>(url: string, body: unknown): Promise<T> {
  return readResult<T>(
    url,
    await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  );
}

async function readResult<T>(url: string, res: Response): Promise<T> {
  if (!(res.headers.get('content-type') ?? '').includes('json')) {
    throw new ApiError(res.status, `${url} — HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** 화면이 부르는 API(경로 한 곳). */
export const api = {
  status: () => getJson<SystemStatus>('/api/system/status'),
  restart: (force = false) => postForm<ActionResult>('/api/system/restart', { force }),
  doctor: (refresh: boolean) => getJson<DoctorReport>(`/api/system/doctor?refresh=${refresh}`),
  notifications: () => getJson<NotificationList>('/api/notifications'),
  usage: () => getJson<UsageSummary>('/api/usage'),
  agentOverview: (limit = 1) => getJson<AgentOverview>(`/api/agent/overview?limit=${limit}`),
  agent: {
    /** 세션 상세 + `afterId` 다음 이벤트(본문 없이). 없는 세션이면 `session` 이 null. */
    session: (id: number, afterId: number, limit: number) =>
      getJson<AgentSessionDetail>(`/api/agent/sessions/${id}?afterId=${afterId}&limit=${limit}`),
    diff: (id: number) => getJson<AgentDiff>(`/api/agent/sessions/${id}/diff`),
  },
  issues: {
    /** 확인 대기 세션에 답한다(진행·피드백 — 자기방 답과 같은 길). `note` 는 「진행」과 함께 보내는 글. */
    reply: (text: string, sessionId: number, note?: string) => postForm<ResultText>('/api/issues-reply', { text, sessionId, note }),
    abort: (sessionId: number) => postForm<ResultText>(`/api/agent/sessions/${sessionId}/abort`),
    /** 병합 대기의 「병합」 버튼: 화면이 보여 준 head SHA 그대로일 때만 병합한다(서버는 화면에서 온 요청만 받는다). */
    merge: (sessionId: number, sha: string) => postForm<ActionResult>('/api/issues-merge', { sessionId, sha }),
    /** 수동 시작·스캔 등 메신저 `이슈 …` 명령과 같은 글 */
    command: (cmd: string) => postForm<ResultText>('/api/issues-command', { cmd }),
    /** 이슈 등록(`start` 면 스캔 라벨을 붙여 만들고 바로 시작) */
    create: (project: string, title: string, description: string, start: boolean) =>
      postForm<CreateIssueResult>('/api/issues-create', { project, title, description, start }),
    /** 「이슈 목록」: 대상 프로젝트 또는 내 저장소의 열린 이슈 + 세션 상태 */
    list: (project: string, signal?: AbortSignal) =>
      getJson<OpenIssueList>(`/api/issues-list?project=${encodeURIComponent(project)}`, signal),
    /** 「이슈 목록」의 시작·다시 시작(대상이 아니면 검사 뒤 대상에 추가) */
    start: (project: string, number: number) => postForm<StartIssueResult>('/api/issues-start', { project, number }),
  },
  /** 활동 로그 한 줄의 본문(목록에는 본문이 없다). 없으면 null. */
  agentEvent: (id: number) => getJson<IssueEventView | null>(`/api/agent/events/${id}`),
  research: {
    overview: (limit: number) => getJson<ResearchOverview>(`/api/research?limit=${limit}`),
    options: () => getJson<ResearchOptions>('/api/research/options'),
    branches: (project: string) => getJson<ResearchBranches>(`/api/research/branches?project=${encodeURIComponent(project)}`),
    /** 스레드 상세(어느 항목 id 로 불러도 스레드 전체). `afterId` 다음 이벤트만. 없는 스레드면 null(404). */
    thread: async (id: number, afterId: number, limit: number): Promise<ResearchThread | null> => {
      try {
        return await getJson<ResearchThread>(`/api/research/${id}?afterId=${afterId}&limit=${limit}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          return null;
        }
        throw e;
      }
    },
    /** 질문 접수. `parentId` 가 있으면 후속 질문(프로젝트·모델은 첫 질문의 것). 프로젝트·첨부는 쉼표 구분. */
    submit: (form: {
      readonly question: string;
      readonly projects?: string;
      readonly model?: string;
      readonly effort?: string;
      readonly verify?: boolean;
      readonly kind?: 'doc' | 'issue';
      readonly parentId?: number;
      readonly attachments?: string;
    }) => postForm<ResearchSubmitResult>('/api/research', form),
    attach: (file: Blob) => postBytes<AttachResult>('/api/research/attach', file),
    abort: (id: number) => postForm<ResultText>(`/api/research/${id}/abort`),
  },
  routines: {
    list: () => getJson<RoutineList>('/api/routines'),
    /** 등록(id 없음)·수정. 프로젝트·요일은 쉼표 구분. 비운 모델·노력은 기본값, 검증을 빼면 기본값. */
    save: (form: Readonly<Record<string, string | number | boolean | undefined>>) => postForm<ActionResult>('/api/routines', form),
    remove: (id: number) => postForm<ActionResult>('/api/routines/delete', { id }),
    run: (id: number) => postForm<RoutineRunResult>('/api/routines/run', { id }),
  },
  workspaces: () => getJson<WorkspaceOverview>('/api/workspaces'),
  workspacesRecent: (limit: number) => getJson<WorkspaceThreadRow[]>(`/api/workspaces/recent?limit=${limit}`),
  /** 작업 공간 화면. 폴더·파일 보기는 받을 수 없는 입력이면 `{error}` 를 돌려준다(`getView`). */
  workspace: {
    threads: (id: number, limit = 100) => getJson<WorkspaceThreadRow[]>(`/api/workspaces/${id}/threads?limit=${limit}`),
    /** 대화 상세 + `afterId` 다음 활동 로그. 없는 대화면 null(404). */
    thread: async (threadId: number, afterId: number): Promise<WorkspaceThread | null> => {
      try {
        return await getJson<WorkspaceThread>(`/api/workspaces/threads/${threadId}?afterId=${afterId}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          return null;
        }
        throw e;
      }
    },
    /** 요청 접수(`threadId` 가 있으면 그 대화에 이어서, 비운 모델은 기본값). */
    ask: (id: number, question: string, threadId: number | null, model: string) =>
      postForm<WorkspaceAskResult>(`/api/workspaces/${id}/ask`, { question, threadId, model: model || null }),
    abort: (turnId: number) => postForm<ActionResult>(`/api/workspaces/turns/${turnId}/abort`),
    /** 「확인 후 실행」의 답. `remember` = 이번 요청이 끝날 때까지 같은 도구는 다시 묻지 않음, `message` = 거부할 때 전할 말. */
    decide: (approvalId: number, allow: boolean, remember: boolean, message: string | null) =>
      postForm<ActionResult>(`/api/workspaces/approvals/${approvalId}`, { allow, remember, message }),
    revert: (turnId: number) => postForm<ActionResult>(`/api/workspaces/turns/${turnId}/revert`),
    /** 등록(id 없음)·수정. MCP·스킬은 쉼표 구분 이름. */
    save: (form: {
      readonly id: number | null;
      readonly path: string;
      readonly name: string;
      readonly mode: string;
      readonly mcp: string;
      readonly skills: string;
    }) => postForm<WorkspaceSaveResult>('/api/workspaces', form),
    remove: (id: number) => postForm<ActionResult>(`/api/workspaces/${id}/delete`),
    browse: (dir: string) => getView<WorkspaceBrowse>(`/api/workspaces/browse?dir=${encodeURIComponent(dir)}`),
    tree: (id: number, dir: string) => getView<TreeResult>(`/api/workspaces/${id}/tree?dir=${encodeURIComponent(dir)}`),
    /** 파일 내용. `ifMtime` 이 지금 수정 시각과 같으면 내용 없이 `unchanged`. */
    file: (id: number, path: string, ifMtime: number) =>
      getView<FileResult>(`/api/workspaces/${id}/file?path=${encodeURIComponent(path)}${ifMtime > 0 ? `&ifMtime=${ifMtime}` : ''}`),
    diff: (id: number, path: string) => getView<GitDiffResult>(`/api/workspaces/${id}/diff?path=${encodeURIComponent(path)}`),
    turnDiff: (turnId: number, path: string) =>
      getView<TurnDiffResult>(`/api/workspaces/turns/${turnId}/diff?path=${encodeURIComponent(path)}`),
    names: (id: number) => getView<NamesResult>(`/api/workspaces/${id}/names`),
    /** 그림 파일 주소(png·jpg·gif·webp 만 — 문서 미리보기·그림 보기). `v` 는 캐시를 피하는 수정 시각. */
    rawUrl: (id: number, path: string, v?: number) => `/api/workspaces/${id}/raw?path=${encodeURIComponent(path)}${v ? `&v=${v}` : ''}`,
  },
  platform: () => getJson<PlatformInfo>('/api/platform'),
  /** 상단바 「플랫폼 전환」 메뉴: dev·research·video 가 이 PC 에 떠 있는지(메뉴를 열 때만 부른다). 모양은 부르는 쪽이 확인한다 */
  platforms: () => getJson<unknown>(PLATFORMS_PATH),
  platformTest: (port: string) => postForm<TestResult>('/api/platform/test', { port }),
  agentModels: () => getJson<AgentModelsInfo>('/api/agent-models'),
  /** 리뷰 두 칸은 뺄 수 있다 — 빠진 칸은 서버가 그대로 둔다(정한 적 없으면 계속 테스트 값을 따른다). */
  saveAgentModels: (m: Omit<AgentModels, 'reviewModel' | 'reviewEffort'> & Partial<Pick<AgentModels, 'reviewModel' | 'reviewEffort'>>) =>
    postForm<ResultText>('/api/agent-models', { ...m }),
  setSubagents: (on: boolean) => postForm<ResultText>('/api/agent-subagents', { on }),
  setTeams: (on: boolean) => postForm<ResultText>('/api/agent-teams', { on }),
  /** 「이슈 자동화」 구획: PR 전 두 확인(설계·리뷰)의 자동 통과 · PR 뒤 자동화 · 병합 뒤 브랜치 지우기. */
  issueAutomation: () => getJson<IssueAutomationView>('/api/issue-automation'),
  /** 「이슈 자동화」 구획: PR 전 두 확인의 자동 통과 · PR 뒤 자동화 · 병합 뒤 브랜치 지우기(켜고 끄기). */
  setIssueAutomation: (which: 'design' | 'review' | 'pr' | 'deleteBranch', on: boolean) =>
    postForm<ActionResult>('/api/issue-automation', { which, on }),
  /**
   * 「이슈 자동화」 구획의 숫자 칸: CI 대기 상한 5~1440분 · CI 수정 반복 상한 0~10회 · 리뷰 수정 반복 상한 0~5회,
   * 자동 병합(3.7.0)의 하루 상한 0~100건 · 줄 수 상한 1~20000 · 파일 수 상한 1~500. 범위 밖이면 `ok:false`.
   */
  setIssueAutomationValue: (
    which: 'ciTimeoutMin' | 'ciFixMax' | 'reviewFixMax' | 'mergeDailyCap' | 'maxDiffLines' | 'maxDiffFiles',
    value: number,
  ) => postForm<ActionResult>('/api/issue-automation', { which, value }),
  /** PR 리뷰 수준(3.6.0): `which=reviewLevel` + `value=off|low|medium` */
  setIssueReviewLevel: (value: IssueAutomationView['reviewLevel']) =>
    postForm<ActionResult>('/api/issue-automation', { which: 'reviewLevel', value }),
  /** 자동 병합 모드(3.7.0): `which=autoMerge` + `value=off|observe|on` */
  setAutoMerge: (value: IssueAutomationView['autoMerge']) => postForm<ActionResult>('/api/issue-automation', { which: 'autoMerge', value }),
  /** 사용자가 더한 위험 경로(글 전체 — 빈 글이면 사용자 줄 없음). 받지 않는 줄이 있으면 `ok:false` 와 몇 번째 줄인지 */
  setRiskPaths: (text: string) => postForm<ActionResult>('/api/issue-automation', { which: 'riskPaths', value: text }),
  /** 「예상하지 못한 병합」으로 멈춘 저장소의 자동 병합 다시 켜기 */
  resumeMerge: (project: string) => postForm<ActionResult>('/api/issue-automation', { which: 'mergeResume', project }),
  /** 자동 병합 관문의 통계(3.7.0, 기간 1~365일 — PR 을 올린 시각 기준) */
  issueAutomationStats: (days: number) => getJson<IssueAutomationStats>(`/api/issue-automation/stats?days=${days}`),
  /** 대상 프로젝트 한 개의 설정(개발·배포 브랜치·검사 명령·병합 방식·배포 브랜치로도 자동 병합). */
  projectSettings: {
    get: (path: string) => getJson<ProjectSettingsView>(`/api/project-settings?path=${encodeURIComponent(path)}`),
    /**
     * 빈 글은 그 값을 지운다(개발 = 기본 브랜치, 배포 = 자동, 검사 = .env·자동 감지). 보내지 않은 키는 그대로.
     * 병합 방식은 auto·merge·squash·rebase(auto = 저장소가 허용하는 것 중 merge → squash → rebase).
     * `autoMergeDeploy`(3.7.0)는 바꿀 때만 싣는다(켜는 것은 자동 병합을 약하게 하는 변경이라 서버가 정책 시각을 새로 적는다).
     */
    save: (
      path: string,
      values: {
        readonly devBranch?: string;
        readonly deployBranch?: string;
        readonly verifyCommand?: string;
        readonly mergeMethod?: string;
        readonly autoMergeDeploy?: boolean;
      },
    ) => postForm<ActionResult>('/api/project-settings', { path, ...values }),
  },
  projects: {
    list: (signal?: AbortSignal) => getJson<ProjectList>('/api/issues-projects', signal),
    add: (path: string) => postForm<ResultText>('/api/issues-projects/add', { path }),
    remove: (path: string) => postForm<ResultText>('/api/issues-projects/remove', { path }),
    set: (paths: readonly string[]) => postForm<SetProjectsResult>('/api/issues-projects/set', { path: paths }),
    repos: (refresh: boolean, signal?: AbortSignal) =>
      getJson<RepoListResult>(`/api/issues-repos${refresh ? '?refresh=true' : ''}`, signal),
  },
  skills: {
    list: () => getJson<SkillList>('/api/skills'),
    save: (s: { name: string; description: string; body: string; stages: string; enabled: boolean }) =>
      postForm<ActionResult>('/api/skills', s),
    defaults: () => postForm<ActionResult>('/api/skills/defaults'),
    remove: (name: string) => postForm<ActionResult>('/api/skills/delete', { name }),
  },
  mcp: {
    list: () => getJson<McpServerList>('/api/mcp-servers'),
    save: (m: Readonly<Record<string, string | boolean>>) => postForm<ActionResult>('/api/mcp-servers', m),
    remove: (name: string) => postForm<ActionResult>('/api/mcp-servers/delete', { name }),
  },
  importBundle: (json: unknown) => postJson<BundleImportResult>('/api/bundle/import', json),
  messengerNotify: () => getJson<MessengerNotify>('/api/messenger-notify'),
  setMessengerNotify: (key: string, on: boolean) => postForm<ActionResult>('/api/messenger-notify', { key, on }),
  maintain: {
    info: (limit = 30) => getJson<MaintainOverview>(`/api/maintain?limit=${limit}`),
    status: () => getJson<MaintainStatus>('/api/maintain/status'),
    /** 없는 대화면 null(404) */
    thread: async (id: number, afterId: number): Promise<MaintainThread | null> => {
      try {
        return await getJson<MaintainThread>(`/api/maintain/threads/${id}?afterId=${afterId}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          return null;
        }
        throw e;
      }
    },
    submit: (question: string, threadId: number | null, model: string) =>
      postForm<MaintainSubmit>('/api/maintain', { question, threadId, model }),
    abort: (id: number) => postForm<ActionResult>(`/api/maintain/${id}/abort`),
    push: () => postForm<ActionResult>('/api/maintain/push'),
  },
};

/** 오류를 사람이 읽을 글로. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
