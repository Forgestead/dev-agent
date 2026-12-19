import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import {
  AgentTimeoutError,
  type AskDecision,
  type CodingAgent,
  inputTotal,
  isSessionMissing,
  type Overrides,
  type Permission,
  type RunResult,
  tokensText,
  UsageLimitError,
} from '../agent/coding-agent.ts';
import type { McpChoice, SkillChoice, WorkspaceOverview, WorkspaceThreadRow } from '../api/lists.ts';
import type { Crumb, TurnDiffResult, WorkspaceBrowse, WorkspaceThread } from '../api/workspace.ts';
import type { WorkspaceConfig } from '../config/workspace.ts';
import { CLAUDE, ERROR, INFO, type IssueEventBus, REPLY, STATE } from '../issue/event-bus.ts';
import { WorkQueue } from '../issue/work-queue.ts';
import type { Notifications } from '../notify/notifications.ts';
import type { AgentModels } from '../setting/agent-settings.ts';
import type { WorkspaceApprovals } from './approvals.ts';
import type { WorkspaceCheckpoints } from './checkpoints.ts';
import * as files from './files.ts';
import { bashLimitMinutes, systemPrompt } from './prompts.ts';
import type { ThreadRow, WorkspaceStore } from './store.ts';
import {
  abbreviate,
  ABORTED,
  ASK,
  BYPASS,
  checkPath,
  detail,
  DONE,
  eventId,
  FAILED,
  indexOfColon,
  isActive,
  match,
  mcpList,
  MODELS,
  MODES,
  names,
  NEW,
  ORIGIN_MESSENGER,
  PFX,
  RUNNING,
  samePath,
  shortenPath,
  skillList,
  SOURCE,
  summarize,
  turnView,
  type Workspace,
  type WorkspaceTurn,
} from './workspace.ts';

/** 확인 대기 상한: 에이전트 무응답 상한(45분)보다 짧아야 답이 없을 때 세션이 죽지 않고 「거부」로 이어진다. */
export const ASK_WAIT_MS = 40 * 60_000;
/** 「확인 후 실행」에서 묻지 않는 도구: 폴더 안을 읽고 찾는 것만(웹 접근·수정·실행은 확인을 거친다). */
export const READ_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob', 'LS'];
/** 요청 길이 상한. 리서치 결과를 붙여 넘기는 경우가 있어 넉넉히 둔다. */
export const MAX_QUESTION = 24_000;
export const MAX_WORKSPACES = 50;

/** 작업 공간의 파일 작업(그동안 같은 작업 공간의 다른 일을 받지 않는다) — 안내 글에 「… 중입니다」로 들어간다. */
const REVERTING = '파일을 되돌리는';
const DROPPING = '되돌리기 지점을 지우는';
const MESSENGER_ANSWER_CHARS = 1800;

const USAGE = `사용법
· 작업 <작업 공간>: <요청> — 그 작업 공간의 마지막 대화에 이어서 요청(작업 공간이 하나면 이름 생략 가능)
· 새작업 <작업 공간>: <요청> — 새 대화로 요청
· 작업 상태 — 진행 중인 요청과 실행 전 확인 대기
· 작업 허용 / 작업 거부 <이유> — 메신저로 시킨 요청의 실행 전 확인 중 가장 오래 기다린 것에 답하기
· 작업 중단 [작업 공간] — 진행 중인 요청 중단
요청이 허용·거부·중단·상태·목록으로 시작하면 이름을 붙여 「작업 <작업 공간>: …」으로 보내세요(명령으로 읽힙니다).`;

/** 메신저 자기 대화(작업 공간 알림). 메신저를 옮길 때 구현을 끼운다 — 그때까지 `NO_WORKSPACE_CHANNEL`. */
export interface WorkspaceChannel {
  /** 작업 공간 알림을 보내는가(메신저가 있고, 메신저 탭에서 이 유형을 끄지 않았다). */
  enabled(): boolean;
  send(text: string): void | Promise<void>;
}

export const NO_WORKSPACE_CHANNEL: WorkspaceChannel = {
  enabled: () => false,
  send: () => {},
};

export type { McpChoice, SkillChoice } from '../api/lists.ts';

/** 고를 수 있는 사용자 정의 MCP 서버·플랫폼 스킬(설정 탭에서 등록). 그 기능을 옮길 때 끼운다. */
export interface WorkspaceCatalog {
  mcpServers(): readonly McpChoice[];
  /** 지금 등록된 MCP 서버 이름(고른 목록이 없는 옛 행이 「전부」로 쓴다). */
  mcpNames(): readonly string[];
  skills(): readonly SkillChoice[];
}

export interface SaveInput {
  readonly name?: string | null;
  readonly path: string | null | undefined;
  readonly mode?: string | null;
  /** 실을 MCP 서버 이름(쉼표 구분, 비우면 싣지 않음). */
  readonly mcp?: string | null;
  /** 실을 플랫폼 스킬 이름(쉼표 구분). */
  readonly skills?: string | null;
}

export interface WorkspaceServiceDeps {
  readonly config: WorkspaceConfig;
  /** 메신저 글의 화면 주소에 쓰는 포트. */
  readonly port: number;
  readonly store: WorkspaceStore;
  readonly agent: Pick<CodingAgent, 'run' | 'kill' | 'runInfo'>;
  readonly events: IssueEventBus;
  readonly notifications: Pick<Notifications, 'add'>;
  readonly approvals: WorkspaceApprovals;
  readonly checkpoints: WorkspaceCheckpoints;
  readonly models: () => AgentModels;
  /** 한도 시각 글은 걸린 적이 없으면 null(`UsageLog` 와 같다). */
  readonly usage: { isLimited(): boolean; limitUntilText(): string | null };
  /** null 이면 MCP·스킬을 아직 옮기지 않았다: 고를 것이 없고, 저장할 때 기존 선택을 그대로 둔다. */
  readonly catalog?: WorkspaceCatalog | null;
  readonly channel?: WorkspaceChannel;
  /** 사용자 홈(홈 자체를 등록하지 못하게·찾아보기의 시작). 기본 OS 의 홈. */
  readonly home?: string;
  readonly newId?: () => string;
  readonly now?: () => number;
}

/** 대화 상세(모양은 화면과 함께 쓰는 `api/workspace.ts`). */
export type ThreadDetail = WorkspaceThread;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 작업 공간: 사용자가 등록한 폴더를 작업 디렉터리로 한 Claude 세션과 대화하며 일한다 — 파일 수정, 명령·실험 실행, 질문.
 * Java `WorkspaceService` 를 옮긴 것이다(글은 같다).
 * - 저장소: worktree 없이 등록한 폴더에서 직접 일한다. 같은 작업 공간은 한 번에 한 요청, 서로 다른 작업 공간은 `concurrency` 만큼 동시에.
 * - 세션: 대화(스레드)마다 세션 하나, 이어지는 요청은 그 세션을 잇는다.
 * - 권한: bypass(묻지 않고 실행) / ask(읽기·검색 밖의 도구는 실행 전에 화면·메신저에서 확인 — 엔진의 `decide` 콜백 → {@link WorkspaceApprovals}).
 * - 이벤트: 이슈 이벤트 버스를 쓰되 세션 id 공간을 30억 띄운다(`EVENT_BASE`).
 *
 * 겹침: DB 연산은 동기라 `await` 없는 구간은 끼어들 수 없다. 접수(`submit`)는 동기다. 비동기 구간 — 실행, 되돌리기(`revert`),
 * 폴더를 바꾼 저장·해제의 지점 지우기 — 에서 같은 작업 공간의 일이 겹치지 않게 「파일 작업 중」을 따로 기억한다.
 */
export class WorkspaceService {
  readonly #d: WorkspaceServiceDeps;
  readonly #queue: WorkQueue;
  readonly #channel: WorkspaceChannel;
  readonly #home: string;
  readonly #newId: () => string;
  readonly #now: () => number;
  /** 접수했거나 돌고 있는 차례(줄 서 있는 것도 센다 — 재시작이 대기 중인 요청을 실패로 만들지 않게). */
  readonly #busy = new Set<number>();
  readonly #abortRequested = new Set<number>();
  /** 실행 직전의 폴더 스냅샷. 끝날 때 비교해 바뀐 파일을 남긴다. */
  readonly #snapshots = new Map<number, files.Snapshot>();
  /** 되돌리기 지점을 준비한 차례(사본을 맞추는 데 성공한 것만 끝날 때 떼어 둔다). */
  readonly #checkpointed = new Set<number>();
  /** 확인 필요 알림을 이미 남긴 차례. */
  readonly #askNotified = new Set<number>();
  /**
   * 되돌리기·지점 지우기가 도는 작업 공간 → 하는 일(안내 글에 넣는다: 「파일을 되돌리는」·「되돌리기 지점을 지우는」).
   * 그동안 새 요청·다른 되돌리기·폴더 변경·해제를 받지 않는다.
   */
  readonly #fileWork = new Map<number, string>();

  constructor(deps: WorkspaceServiceDeps) {
    this.#d = deps;
    this.#queue = new WorkQueue(deps.config.concurrency);
    this.#channel = deps.channel ?? NO_WORKSPACE_CHANNEL;
    this.#home = deps.home ?? homedir();
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#now = deps.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.#d.config.enabled;
  }

  /** 접수했거나 돌고 있는 요청 수(재시작 판단용). */
  busy(): number {
    return this.#busy.size;
  }

  /** 넣은 차례가 모두 끝나기를 기다린다(테스트·종료용). */
  idle(): Promise<void> {
    return this.#queue.idle();
  }

  /**
   * 기동 정리: 이 프로세스가 돌리지 않는 진행 중 차례(앞 실행이 남긴 것)를 실패로 닫는다. 꺼져 있어도 한다 — 남으면 그 작업 공간에
   * 새 요청을 못 보내고, 켠 뒤에도 영영 「작업 중」으로 보인다.
   */
  start(): void {
    const { store, events } = this.#d;
    for (const t of store.findActive()) {
      const started = t.state === RUNNING;
      t.state = FAILED;
      t.lastError = started
        ? '플랫폼 재시작으로 중단되었습니다. 그때까지 고친 내용은 폴더에 남아 있으니 「이어서 진행해 줘」라고 보내면 같은 세션으로 계속합니다.'
        : '플랫폼 재시작으로 시작하지 못했습니다. 다시 보내 주세요.';
      t.finishedAt = new Date(this.#now());
      store.update(t);
      events.emit(eventId(t.id), ERROR, '플랫폼 재시작으로 중단됨');
    }
    if (!this.enabled) {
      log.info('작업 공간 비활성(WORKSPACE_ENABLED=false)');
      return;
    }
    log.info(`작업 공간 활성: 등록 ${store.workspaces().length}개, 동시 ${this.#d.config.concurrency}건`);
  }

  #requireEnabled(): void {
    if (!this.enabled) {
      throw new InputError('작업 공간이 꺼져 있습니다(WORKSPACE_ENABLED=false).');
    }
  }

  // ---- 권한: 확인 후 실행(ask)

  /** 엔진이 부른다: 사용자에게 묻고 답을 기다린다(최대 {@link ASK_WAIT_MS}). 활동 로그에 대기·결과를 남겨 화면이 알 수 있게 한다. */
  async #askUser(turnId: number, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<AskDecision> {
    const { store, events, notifications, approvals } = this.#d;
    const turn = store.find(turnId);
    const ws = turn === null ? null : store.findWorkspace(turn.workspaceId);
    // 작업 공간 안의 경로는 상대 경로로 줄여 보여 준다(긴 절대 경로에 파일 이름이 묻힌다)
    const sum = ws === null ? summarize(input) : shortenPath(summarize(input), ws.path);
    const eid = eventId(turnId);
    events.emit(eid, INFO, `확인 대기 — ${tool}${sum === '' ? '' : `: ${abbreviate(sum, 120)}`}`);
    if (turn !== null && ws !== null) {
      // 다른 탭을 보고 있어도 알 수 있게 알림함에 남긴다(요청 하나에 한 번만 — 확인마다 남기면 시끄럽다)
      if (!this.#askNotified.has(turnId)) {
        this.#askNotified.add(turnId);
        notifications.add(
          SOURCE,
          'warn',
          `${ws.name} 확인 필요: ${tool}${sum === '' ? '' : ` ${abbreviate(sum, 60)}`}`,
          '실행 전 확인을 기다리고 있습니다. 답이 없으면 40분 뒤 거부로 처리됩니다.',
          `/workspace#w=${ws.id}&t=${turn.threadId}`,
        );
      }
      // 메신저로 시킨 일이면 확인도 메신저로 묻는다(확인마다 — 답해야 다음으로 넘어간다)
      if (turn.origin === ORIGIN_MESSENGER) {
        this.#notifySelf(
          `${PFX}${ws.name} 실행 전 확인: ${tool}${sum === '' ? '' : `\n${abbreviate(sum, 400)}`}\n→ 작업 허용  /  작업 거부 <이유>  (40분 안에 답이 없으면 거부)`,
        );
      }
    }
    const d = await approvals.wait(turnId, tool, sum, detail(input), ASK_WAIT_MS, signal);
    events.emit(eid, REPLY, `${d.allow ? '허용 — ' : '거부 — '}${tool}${d.message ? ` (${abbreviate(d.message, 120)})` : ''}`);
    return d;
  }

  /** 화면의 허용/거부. */
  decide(approvalId: number, allow: boolean, remember: boolean, message: string | null | undefined): boolean {
    return this.#d.approvals.decide(approvalId, allow, remember, message);
  }

  // ---- 폴더 찾아보기(등록할 폴더 고르기)

  /** 찾아보기를 시작할 위치: 설정한 기본 폴더 → 사용자 홈. */
  #browseStart(): string {
    const base = this.#d.config.baseDir;
    return base !== null && isDirectory(base) ? base : this.#home;
  }

  /** 폴더 한 단계(하위 폴더 이름만) + 바로 가기(기본 폴더·홈·바탕 화면·문서·다운로드·등록한 작업 공간의 상위 폴더). */
  browse(dir: string | null | undefined): WorkspaceBrowse {
    this.#requireEnabled();
    const start = this.#browseStart();
    const found = files.browse(dir, start);
    const sc = new Map<string, string>();
    if (start !== this.#home) {
      sc.set(start, '기본 폴더');
    }
    sc.set(this.#home, '홈');
    for (const [folder, label] of [
      ['Desktop', '바탕 화면'],
      ['Documents', '문서'],
      ['Downloads', '다운로드'],
    ] as const) {
      const p = join(this.#home, folder);
      if (isDirectory(p) && !sc.has(p)) {
        sc.set(p, label);
      }
    }
    const all = this.#d.store.workspaces();
    for (const w of all) {
      const parent = dirname(w.path);
      if (parent !== w.path && isDirectory(parent) && !sc.has(parent)) {
        sc.set(parent, basename(parent) === '' ? parent : basename(parent));
      }
    }
    const shortcuts: Crumb[] = [...sc].slice(0, 8).map(([path, name]) => ({ name, path }));
    // 지금 위치를 그대로 등록할 수 있는가(루트·홈 자체는 안 된다)
    const cur = found.dir;
    let selectable: boolean;
    let reason: string | undefined;
    try {
      checkPath(cur, this.#home);
      selectable = true;
    } catch (e) {
      selectable = false;
      reason = messageOf(e);
    }
    for (const w of all) {
      if (samePath(w.path, cur)) {
        selectable = false;
        reason = `이미 등록된 폴더입니다: ${w.name}`;
      }
    }
    return { ...found, shortcuts, selectable, ...(reason === undefined ? {} : { reason }) };
  }

  // ---- 작업 공간 등록

  /**
   * 등록(id 없음) 또는 수정. 실행 중인 작업 공간은 경로·권한·MCP 를 바꿀 수 없다. 폴더를 바꾸면 예전 폴더의 되돌리기 지점을 버린다
   * (남겨 두면 되돌리기가 옛 폴더의 파일을 새 폴더에 써 넣는다). 받을 수 없는 입력은 {@link InputError}.
   */
  async save(id: number | null, input: SaveInput): Promise<Workspace> {
    this.#requireEnabled();
    const { store, checkpoints, catalog } = this.#d;
    const real = checkPath(input.path, this.#home);
    const m = (input.mode ?? '').trim() === '' ? BYPASS : input.mode!.trim().toLowerCase();
    if (!MODES.includes(m)) {
      throw new InputError(`권한은 [${MODES.join(', ')}] 중 하나여야 합니다: ${input.mode}`);
    }
    let n = (input.name ?? '').trim();
    if (n === '') {
      n = basename(real);
    }
    if (n.length > 80) {
      throw new InputError('이름이 너무 깁니다(80자 이내).');
    }
    const all = store.workspaces();
    for (const o of all) {
      if ((id === null || o.id !== id) && samePath(o.path, real)) {
        throw new InputError(`이미 등록된 폴더입니다: ${o.name}`);
      }
    }
    let w: Workspace | null = null;
    if (id === null) {
      if (all.length >= MAX_WORKSPACES) {
        throw new InputError(`작업 공간은 ${MAX_WORKSPACES}개까지 등록할 수 있습니다.`);
      }
    } else {
      w = store.findWorkspace(id);
      if (w === null) {
        throw new InputError(`작업 공간을 찾을 수 없습니다: #${id}`);
      }
      const busy = this.#fileWork.get(id);
      if (busy !== undefined) {
        throw new InputError(`${busy} 중입니다. 끝난 뒤 바꾸세요.`);
      }
    }
    // 고른 MCP 서버·스킬: 지금 등록돼 있는 이름만 남긴다. 목록이 아직 없으면(그 기능을 옮기기 전) 기존 선택을 **그대로** 둔다 —
    // 고른 목록이 없는 옛 행(mcp_servers NULL + ops_mcp = 「등록된 서버 전부」)도 NULL 그대로 둬야 뜻이 바뀌지 않는다
    let mcp: { mcpServers: string | null; opsMcp: boolean };
    let skillCsv: string | null;
    const keep = catalog === null || catalog === undefined;
    if (keep) {
      mcp = w === null ? { mcpServers: '', opsMcp: false } : { mcpServers: w.mcpServers, opsMcp: w.opsMcp };
      skillCsv = w === null ? '' : w.skills;
    } else {
      const knownMcp = new Set(catalog.mcpServers().map((x) => x.name));
      const csv = names(input.mcp)
        .filter((x) => knownMcp.has(x))
        .join(',');
      mcp = { mcpServers: csv, opsMcp: csv !== '' };
      const knownSkills = new Set(catalog.skills().map((x) => x.name));
      skillCsv = names(input.skills)
        .filter((x) => knownSkills.has(x))
        .join(',');
    }
    if (w !== null && store.findActiveIn(w.id).length > 0) {
      const sameMcp = keep || names(mcp.mcpServers).join(',') === mcpList(w, catalog.mcpNames()).join(',');
      if (!samePath(w.path, real) || m !== w.mode || !sameMcp) {
        throw new InputError('요청을 처리하는 중에는 폴더·권한·MCP 를 바꿀 수 없습니다. 끝난 뒤 바꾸세요.');
      }
    }
    const values = { name: n, path: real, mode: m, mcpServers: mcp.mcpServers, opsMcp: mcp.opsMcp, skills: skillCsv };
    if (w === null) {
      const saved = store.insertWorkspace(values);
      log.info(`작업 공간 등록 #${saved.id} ${saved.name} (${saved.path}, ${saved.mode})`);
      return saved;
    }
    const moved = !samePath(w.path, real);
    const saved = store.updateWorkspace(w.id, values)!;
    if (moved) {
      this.#fileWork.set(w.id, DROPPING);
      try {
        await checkpoints.drop(w.id);
      } finally {
        this.#fileWork.delete(w.id);
      }
      log.info(`작업 공간 #${w.id} 폴더 변경 → 되돌리기 지점 삭제 (${saved.path})`);
    }
    return saved;
  }

  /** 등록 해제: 대화 기록·활동 로그·되돌리기 지점만 지우고 폴더는 건드리지 않는다. */
  async delete(id: number): Promise<string> {
    this.#requireEnabled();
    const { store, events, checkpoints } = this.#d;
    const w = store.findWorkspace(id);
    if (w === null) {
      throw new InputError(`작업 공간을 찾을 수 없습니다: #${id}`);
    }
    if (store.findActiveIn(id).length > 0) {
      throw new InputError('요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 지우세요.');
    }
    const busy = this.#fileWork.get(id);
    if (busy !== undefined) {
      throw new InputError(`${busy} 중입니다. 끝난 뒤 지우세요.`);
    }
    // 대화 기록을 지운다고 안내하므로 활동 로그(요청·도구 상세·답변이 들어 있다)도 함께 지운다
    for (const turnId of store.deleteWorkspace(id)) {
      events.clear(eventId(turnId));
    }
    this.#fileWork.set(id, DROPPING);
    try {
      await checkpoints.drop(id); // 되돌리기 지점(파일 사본)도 남기지 않는다
    } finally {
      this.#fileWork.delete(id);
    }
    log.info(`작업 공간 등록 해제 #${id} ${w.name}`);
    return `「${w.name}」 등록을 해제했습니다. 폴더와 파일은 그대로 있습니다.`;
  }

  // ---- 접수

  /**
   * 요청 접수. `threadId` 가 있으면 그 대화에 이어 붙인다(같은 세션). 폴더를 직접 고치므로 작업 공간마다 한 번에 한 요청.
   * `origin` 이 `messenger` 면 끝났을 때·확인이 필요할 때 메신저로 알린다(화면은 null). 받을 수 없는 입력은 {@link InputError}.
   * `await` 가 없다: 확인(앞선 요청이 끝났는가)과 넣기 사이에 다른 접수가 끼어들지 못한다.
   */
  submit(
    workspaceId: number,
    question: string | null | undefined,
    threadId: number | null,
    model: string | null,
    origin: string | null = null,
  ): WorkspaceTurn {
    this.#requireEnabled();
    const { store, events, usage } = this.#d;
    const w = store.findWorkspace(workspaceId);
    if (w === null) {
      throw new InputError(`작업 공간을 찾을 수 없습니다: #${workspaceId}`);
    }
    if (!isDirectory(w.path)) {
      throw new InputError(`폴더가 없습니다: ${w.path} — 옮겼다면 작업 공간 설정에서 경로를 고치세요.`);
    }
    const q = (question ?? '').trim();
    if (q === '') {
      throw new InputError('요청을 입력하세요.');
    }
    if (q.length > MAX_QUESTION) {
      throw new InputError(`요청이 너무 깁니다(${MAX_QUESTION}자 이내).`);
    }
    if (store.findActiveIn(workspaceId).length > 0) {
      throw new InputError('이 작업 공간에서 앞선 요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 보내 주세요.');
    }
    const fileWork = this.#fileWork.get(workspaceId);
    if (fileWork !== undefined) {
      throw new InputError(`이 작업 공간의 ${fileWork} 중입니다. 끝난 뒤 보내 주세요.`);
    }
    if (usage.isLimited()) {
      throw new InputError(`Claude 사용량 한도에 걸려 있습니다. 리셋(${usage.limitUntilText() ?? '시각 모름'}) 뒤에 보내 주세요.`);
    }
    let thread = 0;
    if (threadId !== null) {
      const first = store.find(threadId);
      if (first === null || first.workspaceId !== workspaceId) {
        throw new InputError(`이어갈 대화를 찾을 수 없습니다: #${threadId}`);
      }
      thread = first.threadId;
    }
    const t = store.insert({ workspaceId, threadId: thread, question: q, model: this.normalizeModel(model), origin });
    events.emit(eventId(t.id), STATE, '작업 공간 요청 접수 → NEW', NEW);
    log.info(`작업 공간 요청 #${t.id} ws=${workspaceId} thread=${t.threadId} model=${t.model ?? '(기본)'}`);
    this.#busy.add(t.id);
    this.#queue.submitFor(workspaceId, () => this.#runTurn(t.id));
    return t;
  }

  /** 빈 값이면 설정의 기본 모델(없으면 null = 에이전트 설정의 「개발」 모델). */
  normalizeModel(model: string | null | undefined): string | null {
    const m = (model ?? '').trim().toLowerCase();
    if (m === '') {
      return this.#d.config.model;
    }
    if (!MODELS.includes(m)) {
      throw new InputError(`모델은 [${MODELS.join(', ')}] 중 하나여야 합니다: ${model}`);
    }
    return m;
  }

  // ---- 실행

  async #runTurn(id: number): Promise<void> {
    const { store } = this.#d;
    let t: WorkspaceTurn | null = null;
    let w: Workspace | null = null;
    try {
      t = store.find(id);
      if (t === null || t.state !== NEW) {
        return;
      }
      w = store.findWorkspace(t.workspaceId);
      if (w === null) {
        await this.#finish(t, null, FAILED, null, '작업 공간이 등록 해제되었습니다.');
        return;
      }
      await this.#run(t, w);
    } catch (e) {
      log.warn(`작업 공간 요청 #${id} 처리 오류: ${String(e)}`);
      if (t !== null) {
        try {
          await this.#finish(t, w, FAILED, null, abbreviate(messageOf(e), 500));
        } catch (again) {
          log.warn(`작업 공간 요청 #${id} 실패 기록 오류: ${String(again)}`);
        }
      }
    } finally {
      // 어떤 경로로 끝났든 진행 중 상태로 남기지 않는다(남으면 그 작업 공간에 새 요청을 못 보낸다)
      try {
        const now = store.find(id);
        if (now !== null && isActive(now)) {
          now.state = FAILED;
          now.lastError = '처리 중 오류로 끝났습니다. 다시 보내 주세요.';
          now.finishedAt = new Date(this.#now());
          store.update(now);
        }
      } catch (e) {
        log.warn(`작업 공간 요청 #${id} 마무리 오류: ${String(e)}`);
      }
      this.#busy.delete(id);
      this.#abortRequested.delete(id);
      this.#d.approvals.close(id); // 남은 확인 대기는 거부로 닫는다
      this.#askNotified.delete(id);
      this.#snapshots.delete(id);
      this.#checkpointed.delete(id);
    }
  }

  async #run(t: WorkspaceTurn, w: Workspace): Promise<void> {
    const { store, events, agent, config, approvals, checkpoints, catalog } = this.#d;
    const eid = eventId(t.id);
    const aborted = () => this.#abortRequested.has(t.id);
    if (aborted()) {
      await this.#finish(t, w, ABORTED, null, '사용자 중단(시작 전)');
      return;
    }
    const dir = w.path;
    if (!isDirectory(dir)) {
      await this.#finish(t, w, FAILED, null, `폴더가 없습니다: ${w.path}`);
      return;
    }
    const prev = store.lastSession(t.threadId, t.id);
    const resume = prev !== null && prev.trim() !== '';
    let sid = resume ? prev : this.#newId();
    t.state = RUNNING;
    t.startedAt = new Date(this.#now());
    t.claudeSessionId = sid;
    store.update(t);
    events.emit(eid, STATE, 'NEW → RUNNING', RUNNING);
    const before = await files.snapshot(dir);
    if (before !== null) {
      this.#snapshots.set(t.id, before);
      // 되돌리기 지점: 폴더의 사본을 지금 상태와 맞춰 둔다(달라진 파일만 복사 — 처음 한 번만 오래 걸린다). 큰 폴더는 건너뛴다
      const t0 = this.#now();
      if (await checkpoints.sync(w.id, dir, before)) {
        this.#checkpointed.add(t.id);
        const ms = this.#now() - t0;
        if (ms > 3000) {
          events.emit(eid, INFO, `되돌리기 지점 준비 ${Math.floor(ms / 1000)}초(파일 ${before.size}개)`);
        }
      }
    }
    // 화면에서 앞선 요청의 변경을 되돌렸으면 세션은 그 사실을 모른다 — 이번 요청 앞에 알려 준다
    let question = t.question;
    const undone = this.#revertedSince(t);
    if (undone.length > 0) {
      question =
        `(참고: 사용자가 화면에서 앞선 요청의 파일 변경을 요청 전 상태로 되돌렸습니다 — ${undone.join(' / ')}` +
        `. 기억하고 있는 파일 내용이 지금과 다를 수 있으니 필요한 파일은 다시 읽고 진행하세요.)\n\n${question}`;
    }
    const sys = systemPrompt(w, dir, bashLimitMinutes(config.timeoutMs));
    let permission: Permission;
    if (w.mode === ASK) {
      approvals.open(t.id);
      permission = { mode: 'ask', decide: (tool, input, ctx) => this.#askUser(t.id, tool, input, ctx.signal) };
    } else {
      permission = { mode: 'bypass' };
    }
    const overrides: Overrides = {
      model: t.model,
      effort: config.effort,
      timeoutMs: config.timeoutMs,
      maxTurns: config.maxTurns,
      source: SOURCE,
      access: { permission, mcpServers: mcpList(w, catalog?.mcpNames() ?? []), skills: skillList(w) },
    };
    const run = (sessionId: string, again: boolean) =>
      agent.run({
        cwd: dir,
        sessionId,
        resume: again,
        allowedTools: READ_TOOLS, // bypass 에서는 뜻이 없다(전부 실행). ask 에서는 이 목록만 묻지 않고 허용
        systemAppend: sys,
        prompt: question,
        listener: (kind, message, d) => {
          events.emit(eid, kind, message, d);
        },
        stage: 'FIX',
        overrides,
      });
    events.emit(
      eid,
      CLAUDE,
      `▶ 작업 공간 「${w.name}」 세션 ${resume ? '이어서 ' : ''}시작 (상한 ${Math.floor(config.timeoutMs / 60_000)}분/${config.maxTurns}턴)`,
      t.question,
    );
    // 여기부터 `agent.run` 까지 `await` 가 없다: 중단은 이 확인 앞에 오거나(세션을 띄우지 않는다), 뒤에 오면 엔진이 그 세션을 끊는다
    if (aborted()) {
      await this.#finish(t, w, ABORTED, null, '사용자 중단(시작 전)');
      return;
    }
    try {
      let r: RunResult;
      try {
        r = await run(sid, resume);
      } catch (e) {
        if (e instanceof UsageLimitError || e instanceof AgentTimeoutError || !resume || aborted() || !isSessionMissing(e)) {
          throw e;
        }
        // 세션 파일이 없어졌다(정리됨·폴더 이동): 맥락 없이 새 세션으로 한 번 더
        sid = this.#newId();
        t.claudeSessionId = sid;
        store.update(t);
        events.emit(eid, INFO, '이전 대화 세션을 찾지 못해 새 세션으로 시작합니다(앞선 대화 맥락 없음)');
        r = await run(sid, false);
      }
      t.turns = r.turns;
      t.inputTokens = inputTotal(r);
      t.outputTokens = r.outputTokens;
      t.elapsedMs = r.elapsedMs;
      events.emit(
        eid,
        CLAUDE,
        `■ 완료 · ${r.turns}턴 · ${tokensText(r)} · ${Math.floor(r.elapsedMs / 1000)}s${r.error ? ' · 오류' : ''}`,
        r.text,
      );
      // 답은 어떻게 끝났든 같은 상한으로 자른다(중단한 차례도 — 대화 상세는 화면이 2초마다 다시 받는다)
      let text = r.text.trim();
      if (text.length > config.maxAnswerChars) {
        text = `${text.slice(0, config.maxAnswerChars)}\n\n…(답변이 길어 ${config.maxAnswerChars}자에서 잘랐습니다)`;
      }
      if (aborted()) {
        await this.#finish(t, w, ABORTED, text === '' ? null : text, '사용자 중단');
        return;
      }
      if (r.error) {
        // 턴 상한 등: 작업은 폴더에 남아 있다
        await this.#finish(
          t,
          w,
          FAILED,
          text === '' ? null : text,
          'Claude 가 오류로 끝났습니다(턴 상한일 수 있음). 「이어서 진행해 줘」로 계속할 수 있습니다.',
        );
        return;
      }
      await this.#finish(t, w, DONE, text, null);
    } catch (e) {
      if (aborted()) {
        await this.#finish(t, w, ABORTED, null, '사용자 중단 — 그때까지 고친 내용은 폴더에 남아 있습니다.');
      } else if (e instanceof UsageLimitError) {
        await this.#finish(
          t,
          w,
          FAILED,
          null,
          `Claude 사용량 한도에 걸렸습니다(리셋 ${this.#d.usage.limitUntilText() ?? '시각 모름'}). 그때까지 고친 내용은 폴더에 남아 있으니 리셋 뒤 「이어서 진행해 줘」라고 보내세요.`,
        );
      } else if (e instanceof AgentTimeoutError) {
        await this.#finish(
          t,
          w,
          FAILED,
          null,
          `${e.message} — 그때까지 고친 내용은 폴더에 남아 있습니다. 「이어서 진행해 줘」로 계속할 수 있습니다.`,
        );
      } else {
        log.warn(`작업 공간 요청 #${t.id} 실패: ${String(e)}`);
        await this.#finish(t, w, FAILED, null, abbreviate(messageOf(e), 500));
      }
    }
  }

  async #finish(t: WorkspaceTurn, w: Workspace | null, state: string, answer: string | null, error: string | null): Promise<void> {
    const { store, events, notifications, checkpoints } = this.#d;
    t.state = state;
    t.answerMd = answer;
    t.lastError = error;
    t.finishedAt = new Date(this.#now());
    // 이번 차례에 바뀐 파일: 실행 직전 스냅샷과 지금을 비교(셸로 바꾼 것도 잡힌다). 실패·중단이어도 남긴다
    const before = this.#snapshots.get(t.id);
    this.#snapshots.delete(t.id);
    let changedCount = 0;
    if (before !== undefined && w !== null) {
      try {
        const after = await files.snapshot(w.path);
        const ch = files.changes(before, after);
        t.changed = ch.length === 0 ? null : ch.join('\n');
        changedCount = ch.length;
        if (ch.length > 0 && this.#checkpointed.delete(t.id)) {
          // 바뀐 파일의 요청 전·후 내용을 떼어 둔다(그 차례의 변경분 보기·되돌리기). 목록은 잘리지 않은 전체로
          await checkpoints.capture(w.id, t.id, w.path, files.changes(before, after, Number.MAX_SAFE_INTEGER));
        }
      } catch (e) {
        log.warn(`작업 공간 요청 #${t.id} 변경 기록 실패: ${String(e)}`);
      }
    }
    store.update(t);
    const eid = eventId(t.id);
    if (error !== null) {
      events.emit(eid, ERROR, error);
    }
    events.emit(eid, STATE, `→ ${state}`, state);
    const done = state === DONE;
    const aborted = state === ABORTED;
    // 메신저와 무관하게 알림함에 남긴다(다른 탭을 보며 기다리는 경우). 링크는 그 대화로
    notifications.add(
      SOURCE,
      done ? 'ok' : aborted ? 'warn' : 'err',
      `${w === null ? '작업 공간' : w.name} ${done ? '완료' : aborted ? '중단' : '실패'}: ${abbreviate(t.question, 80)}`,
      error,
      `/workspace#w=${t.workspaceId}&t=${t.threadId}`,
    );
    // 메신저로 들어온 요청은 답도 메신저로(자리를 비운 채 시킨 일의 결과). 길면 앞부분만 — 전체는 화면에
    if (t.origin === ORIGIN_MESSENGER) {
      this.#notifySelf(this.messengerResult(t, w, changedCount));
    }
  }

  /** 메신저로 보내는 결과 글: 상태 한 줄 + 답변 앞부분 + 화면 주소. */
  messengerResult(t: WorkspaceTurn, w: Pick<Workspace, 'name'> | null, changedCount: number): string {
    const state = t.state === DONE ? '완료' : t.state === ABORTED ? '중단' : '실패';
    let s = `${PFX}${w === null ? '작업 공간' : w.name} ${state}`;
    if (t.elapsedMs > 0) {
      s += ` · ${Math.max(1, Math.floor(t.elapsedMs / 60_000))}분`;
    }
    if (changedCount > 0) {
      s += ` · 바뀐 파일 ${changedCount}`;
    }
    if (t.lastError !== null && t.lastError.trim() !== '') {
      s += `\n${abbreviate(t.lastError, 300)}`;
    }
    if (t.answerMd !== null && t.answerMd.trim() !== '') {
      s += `\n\n${abbreviate(t.answerMd, MESSENGER_ANSWER_CHARS)}`;
    }
    return `${s}\n\n전체: ${this.#link(t.workspaceId, t.threadId)}`;
  }

  #link(workspaceId: number, threadId: number): string {
    return `http://localhost:${this.#d.port}/workspace#w=${workspaceId}&t=${threadId}`;
  }

  #notifySelf(text: string): void {
    try {
      if (!this.#channel.enabled()) {
        return;
      }
      // 오류 이름만: 메신저 어댑터의 오류 글에는 자격 증명이 든 주소가 있을 수 있다
      void Promise.resolve(this.#channel.send(text)).catch((e: unknown) =>
        log.warn(`작업 공간 메신저 알림 실패: ${e instanceof Error ? e.name : typeof e}`),
      );
    } catch (e) {
      log.warn(`작업 공간 메신저 알림 실패: ${e instanceof Error ? e.name : typeof e}`);
    }
  }

  // ---- 메신저 명령(작업 …): 자리를 비운 채 작업 공간에 일을 시킨다

  /**
   * 메신저 명령 처리(자기 대화에서만 불린다). `text` 는 「작업」·「새작업」 뒤의 글, `fresh` 는 새 대화로 시작할지.
   * 돌려주는 글을 그대로 자기 대화에 답한다.
   */
  messengerCommand(text: string | null | undefined, fresh: boolean): string {
    if (!this.enabled) {
      return '작업 공간이 꺼져 있습니다.';
    }
    const { store, approvals } = this.#d;
    const t = (text ?? '').trim();
    const all = store.workspaces();
    const nameList = () => all.map((w) => w.name).join(', ');
    if (t === '' || t === '목록' || t === '도움말') {
      return `${all.length === 0 ? '등록된 작업 공간이 없습니다. 화면의 「작업 공간」 탭에서 폴더를 등록하세요.' : `작업 공간: ${nameList()}`}\n${USAGE}`;
    }
    if (t === '상태') {
      return this.#messengerStatus();
    }
    if (t === '허용' || t === '거부' || t.startsWith('거부 ')) {
      const allow = t === '허용';
      // 메신저로 시킨 차례의 확인에만 답한다 — 메신저가 물은 것은 그것뿐이고, 화면에서 시작한 요청의 확인을 대신 허용하면 안 된다
      const fromMessenger = new Set(
        store
          .findActive()
          .filter((x) => x.origin === ORIGIN_MESSENGER)
          .map((x) => x.id),
      );
      const p = approvals.oldestIn(fromMessenger);
      if (p === null) {
        return `기다리는 실행 전 확인이 없습니다.${approvals.oldest() === null ? '' : '\n화면에서 시작한 요청의 확인은 화면(작업 공간 탭)에서 답해 주세요.'}`;
      }
      approvals.decide(p.id, allow, false, allow ? null : t.slice(2).trim());
      let left = 0;
      for (const [turnId, n] of approvals.waitingTurns()) {
        if (fromMessenger.has(turnId)) {
          left += n;
        }
      }
      return `${allow ? '허용했습니다 — ' : '거부했습니다 — '}${p.tool}${p.summary === '' ? '' : `: ${abbreviate(p.summary, 120)}`}${left > 0 ? `\n아직 ${left}건이 더 기다립니다(작업 상태).` : ''}`;
    }
    if (t === '중단' || t.startsWith('중단 ')) {
      let active = store.findActive();
      const name = t.slice(2).trim();
      if (name !== '') {
        const w = match(all, name);
        if (w === null) {
          // 「중단 버튼이 …」처럼 이 낱말로 시작하는 요청일 수 있다 — 조용히 "없음"으로 답하지 않고 보내는 방법을 알린다
          return `작업 공간을 찾을 수 없습니다: ${name}\n이 낱말로 시작하는 요청이라면 「작업 <작업 공간>: <요청>」으로 보내 주세요.\n작업 공간: ${nameList()}`;
        }
        active = active.filter((x) => x.workspaceId === w.id);
      }
      if (active.length === 0) {
        return '진행 중인 요청이 없습니다.';
      }
      if (active.length > 1) {
        return `진행 중인 요청이 ${active.length}건입니다. 작업 공간을 적어 주세요: 작업 중단 <작업 공간>`;
      }
      return this.abort(active[0]!.id);
    }
    const colon = indexOfColon(t);
    let w: Workspace | null;
    let q: string;
    if (colon < 0) {
      if (all.length !== 1) {
        return `어느 작업 공간인지 적어 주세요: 작업 <작업 공간>: <요청>\n작업 공간: ${nameList()}`;
      }
      w = all[0]!;
      q = t;
    } else {
      const name = t.slice(0, colon).trim();
      q = t.slice(colon + 1).trim();
      w = name === '' && all.length === 1 ? all[0]! : match(all, name);
      if (w === null && all.length === 1) {
        // 이름이 아니라 요청 글 안의 콜론이었다
        w = all[0]!;
        q = t;
      }
      if (w === null) {
        return `작업 공간을 찾을 수 없습니다: ${name}\n작업 공간: ${nameList()}`;
      }
    }
    if (q === '') {
      return USAGE;
    }
    try {
      const thread = fresh ? null : store.lastThread(w.id);
      const turn = this.submit(w.id, q, thread, null, ORIGIN_MESSENGER);
      return (
        `「${w.name}」 접수 (${thread === null ? '새 대화' : '이어서'} · ${w.mode === ASK ? '확인 후 실행 — 실행 전 확인이 필요하면 여기로 묻습니다' : '바로 실행'}). 끝나면 알려 드립니다.\n` +
        `진행: ${this.#link(w.id, turn.threadId)}`
      );
    } catch (e) {
      if (e instanceof InputError) {
        return e.message;
      }
      throw e;
    }
  }

  #messengerStatus(): string {
    const { store, approvals } = this.#d;
    const active = store.findActive();
    if (active.length === 0) {
      return '진행 중인 요청이 없습니다.';
    }
    const lines: string[] = [];
    for (const a of active) {
      const w = store.findWorkspace(a.workspaceId);
      lines.push(`· ${w === null ? `#${a.workspaceId}` : w.name} — ${a.state === NEW ? '대기' : '작업 중'}: ${abbreviate(a.question, 60)}`);
      for (const p of approvals.pending(a.id)) {
        lines.push(`   확인 대기 ${p.tool}${p.summary === '' ? '' : `: ${abbreviate(p.summary, 100)}`}`);
      }
    }
    return lines.join('\n');
  }

  // ---- 차례별 되돌리기

  /** 이 대화에서, 세션이 마지막으로 돈 뒤에 사용자가 되돌린 차례들(요청 앞부분). 세션에 알려 줄 것이 없으면 빈 목록. */
  #revertedSince(t: WorkspaceTurn): string[] {
    const thread = this.#d.store.findThread(t.threadId);
    // 세션이 마지막으로 돈 때: 실제로 시작한 차례만 본다(`lastSession` 과 같은 기준). 시작 전에 끝난 차례(중단·폴더 없음)를
    // 넣으면 그 뒤의 되돌리기만 남고, 그 앞의 되돌리기는 세션이 듣지 못한 채 빠진다
    let lastRun: number | null = null;
    for (const x of thread) {
      if (x.id < t.id && x.startedAt !== null && x.finishedAt !== null) {
        lastRun = x.finishedAt.getTime();
      }
    }
    const out: string[] = [];
    for (const x of thread) {
      if (x.id < t.id && x.revertedAt !== null && lastRun !== null && x.revertedAt.getTime() >= lastRun) {
        out.push(`「${abbreviate(x.question, 60)}」`);
      }
    }
    return out;
  }

  /**
   * 그 차례가 바꾼 파일을 요청 전 상태로 되돌린다(그 차례가 남긴 상태 그대로인 파일만 — 이후에 또 바뀐 파일은 건너뛴다).
   * 그 작업 공간에서 요청을 처리하거나 다른 되돌리기가 도는 중에는 하지 않는다(그동안 새 요청도 받지 않는다).
   */
  async revert(turnId: number): Promise<string> {
    this.#requireEnabled();
    const { store, events, checkpoints } = this.#d;
    const t = store.find(turnId);
    if (t === null) {
      throw new InputError(`요청을 찾을 수 없습니다: #${turnId}`);
    }
    if (store.findActiveIn(t.workspaceId).length > 0) {
      throw new InputError('이 작업 공간에서 요청을 처리하는 중입니다. 끝난 뒤 되돌리세요.');
    }
    const busy = this.#fileWork.get(t.workspaceId);
    if (busy !== undefined) {
      throw new InputError(`이 작업 공간의 ${busy} 중입니다. 끝난 뒤 되돌리세요.`);
    }
    const root = this.root(t.workspaceId);
    this.#fileWork.set(t.workspaceId, REVERTING);
    let r: { restored: string[]; skipped: string[] };
    try {
      r = await checkpoints.revert(t.workspaceId, turnId, root);
    } finally {
      this.#fileWork.delete(t.workspaceId);
    }
    if (r.restored.length > 0) {
      store.markReverted(turnId);
    }
    events.emit(eventId(turnId), INFO, `되돌리기 — ${r.restored.length}개 되돌림, ${r.skipped.length}개 건너뜀`);
    log.info(`작업 공간 요청 #${turnId} 되돌리기: ${r.restored.length}개 되돌림, ${r.skipped.length}개 건너뜀`);
    let s = r.restored.length === 0 ? '되돌린 파일이 없습니다.' : `파일 ${r.restored.length}개를 요청 전 상태로 되돌렸습니다.`;
    if (r.skipped.length > 0) {
      s += `\n건너뜀 ${r.skipped.length}개: ${r.skipped.slice(0, 5).join(', ')}${r.skipped.length > 5 ? ' …' : ''}`;
    }
    return s;
  }

  /** 그 차례에서 이 파일이 바뀐 내용(요청 전 → 요청 후). 되돌리기 지점이 없으면 {@link InputError}. */
  async turnDiff(turnId: number, path: string): Promise<TurnDiffResult> {
    this.#requireEnabled();
    const t = this.#d.store.find(turnId);
    const sides = t === null ? null : this.#d.checkpoints.sides(t.workspaceId, turnId, path.trim().replaceAll('\\', '/'));
    if (sides === null) {
      throw new InputError('이 요청에서 바뀐 내용을 보관하고 있지 않습니다(오래되었거나 큰 폴더).');
    }
    if (sides.before === null && sides.after === null) {
      throw new InputError('큰 파일이라 내용을 보관하지 않았습니다.');
    }
    const kind = sides.before === null ? 'A' : sides.after === null ? 'D' : 'M';
    return { ...(await files.fileDiff(sides.before, sides.after)), path, turn: turnId, kind };
  }

  /** 폴더 전체의 파일 경로(화면의 「파일 찾기」용). */
  names(workspaceId: number): Promise<{ files: string[]; more: boolean }> {
    return files.names(this.root(workspaceId));
  }

  /** 중단. 대기 중이면 시작하지 않고, 실행 중이면 세션을 끊는다(그때까지 고친 내용은 폴더에 남는다). */
  abort(id: number): string {
    const { store, events, agent, approvals } = this.#d;
    const t = store.find(id);
    if (t === null) {
      return `요청을 찾을 수 없습니다: #${id}`;
    }
    if (!isActive(t)) {
      return `이미 끝난 요청입니다 (${t.state}).`;
    }
    if (!this.#busy.has(id)) {
      // 이 프로세스가 돌리지 않는 차례(앞 실행이 남긴 것): 끝낼 실행이 없으니 바로 닫는다
      t.state = ABORTED;
      t.lastError = '사용자 중단';
      t.finishedAt = new Date(this.#now());
      store.update(t);
      events.emit(eventId(id), STATE, '→ ABORTED', ABORTED);
      return '중단했습니다.';
    }
    if (t.state === NEW) {
      // 빈자리를 기다리며 줄 서 있는 차례: 바로 닫는다(남겨 두면 차례가 올 때까지 그 작업 공간에 새 요청을 못 보낸다).
      // 시작 전이라 `#finish` 는 await 없이 DB 까지 쓴다 — 줄의 `#runTurn` 은 NEW 가 아닌 것을 보고 그냥 끝낸다
      this.#finish(t, store.findWorkspace(t.workspaceId), ABORTED, null, '사용자 중단(시작 전)').catch((e: unknown) =>
        log.warn(`작업 공간 요청 #${id} 중단 기록 오류: ${String(e)}`),
      );
      return '중단했습니다.';
    }
    this.#abortRequested.add(id);
    approvals.close(id); // 확인을 기다리던 실행은 거부로 풀어 준다
    if (t.claudeSessionId !== null && agent.kill(t.claudeSessionId)) {
      events.emit(eventId(id), INFO, '중단 요청 — 실행 중인 Claude 프로세스 종료');
    }
    return '중단을 요청했습니다. 그때까지 고친 내용은 폴더에 남습니다.';
  }

  // ---- 조회

  /** 홈 화면용: 모든 작업 공간의 최근 대화. */
  recent(limit: number): WorkspaceThreadRow[] {
    return this.enabled ? this.#d.store.recentThreads(Math.max(1, Math.min(limit, 50))).map(threadRowView) : [];
  }

  /** 화면의 기본 정보: 작업 공간 목록(실행 중 여부·폴더 존재)과 모델·MCP·스킬 선택지. 가볍다(프로세스 호출 없음). */
  overview(): WorkspaceOverview {
    if (!this.enabled) {
      return { enabled: false, reason: '꺼져 있습니다(WORKSPACE_ENABLED=false).' };
    }
    const { store, approvals, catalog, usage, config } = this.#d;
    const active = new Map<number, WorkspaceTurn>();
    for (const t of store.findActive()) {
      active.set(t.workspaceId, t);
    }
    const waitingNow = approvals.waitingTurns();
    const allMcp = catalog?.mcpNames() ?? [];
    const workspaces = store.workspaces().map((w) => {
      const a = active.get(w.id);
      return {
        id: w.id,
        name: w.name,
        path: w.path,
        mode: w.mode,
        mcp: mcpList(w, allMcp),
        skills: skillList(w),
        exists: isDirectory(w.path),
        runningThread: a === undefined ? null : a.threadId,
        waiting: a === undefined ? 0 : (waitingNow.get(a.id) ?? 0), // 사용자 확인을 기다리는 건수
      };
    });
    const limited = usage.isLimited();
    return {
      enabled: true,
      workspaces,
      models: MODELS,
      defaultModel: config.model ?? this.#d.models().devModel,
      mcpServers: catalog?.mcpServers() ?? [],
      skills: catalog?.skills() ?? [],
      limited,
      limitUntil: limited ? usage.limitUntilText() : null,
    };
  }

  /** 작업 공간의 대화 목록. */
  threads(workspaceId: number, limit: number): WorkspaceThreadRow[] {
    return this.enabled ? this.#d.store.threads(workspaceId, Math.max(1, Math.min(limit, 200))).map(threadRowView) : [];
  }

  /** 대화 상세: 차례 전부(답변 포함) + 마지막 차례의 활동 로그(`afterEventId` 이후). 없으면 null. */
  thread(threadId: number, afterEventId: number): ThreadDetail | null {
    if (!this.enabled) {
      return null;
    }
    const { store, checkpoints, events, approvals, agent } = this.#d;
    const items = store.findThread(threadId);
    const last = items.at(-1);
    if (last === undefined) {
      return null;
    }
    const live = isActive(last);
    const info = live ? agent.runInfo(last.claudeSessionId) : null;
    return {
      threadId,
      workspaceId: last.workspaceId,
      turns: items.map((x) => turnView(x, x.changed !== null && checkpoints.has(x.workspaceId, x.id))),
      liveId: last.id,
      events: events.events(eventId(last.id), afterEventId, 500),
      pending: live ? approvals.pending(last.id) : [], // 사용자 확인을 기다리는 도구 실행
      ...(info === null ? {} : { running: { model: info.model, effort: info.effort, startedAt: info.startedAt } }),
    };
  }

  // ---- 폴더 보기(읽기 전용)

  /** 등록된 작업 공간의 폴더(없으면 {@link InputError}). 화면의 파일 패널이 이 루트 안만 본다. */
  root(workspaceId: number): string {
    this.#requireEnabled();
    const w = this.#d.store.findWorkspace(workspaceId);
    if (w === null) {
      throw new InputError(`작업 공간을 찾을 수 없습니다: #${workspaceId}`);
    }
    if (!isDirectory(w.path)) {
      throw new InputError(`폴더가 없습니다: ${w.path}`);
    }
    return w.path;
  }

  tree(workspaceId: number, dir: string | null | undefined): files.ListResult {
    return files.list(this.root(workspaceId), dir);
  }

  file(workspaceId: number, path: string | null | undefined, ifMtime: number): files.FileResult {
    return files.read(this.root(workspaceId), path, ifMtime);
  }

  diff(workspaceId: number, path: string | null | undefined): Promise<files.GitDiffResult> {
    return files.gitDiff(this.root(workspaceId), path);
  }

  /** 그림 파일의 실제 경로(그림 형식이 아니거나 너무 크면 {@link InputError}). */
  image(workspaceId: number, path: string | null | undefined): string {
    return files.imageFile(this.root(workspaceId), path);
  }
}

/** 대화 목록 한 줄의 응답 모양(Java `ThreadRow` 와 같은 이름 — 시각은 ISO 글). */
function threadRowView(r: ThreadRow): WorkspaceThreadRow {
  return {
    workspaceId: r.workspaceId,
    workspace: r.workspace,
    id: r.id,
    turns: r.turns,
    title: r.title,
    state: r.state,
    updatedAt: r.updatedAt.toISOString(),
  };
}
