import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { killTree } from '@forgestead/agent-core/platform/process-tree.ts';
import type { RunningProgram } from '@forgestead/agent-core/platform/running-build.ts';

import {
  AgentTimeoutError,
  type CodingAgent,
  inputTotal,
  isSessionMissing,
  type Overrides,
  type RunResult,
  tokensText,
  UsageLimitError,
} from '../agent/coding-agent.ts';
import type { MaintainOverview, MaintainStatus, MaintainThread } from '../api/maintain.ts';
import type { MaintainConfig } from '../config/maintain.ts';
import { CLAUDE, ERROR, INFO, type IssueEventBus, STATE } from '../issue/event-bus.ts';
import { WorkQueue } from '../issue/work-queue.ts';
import type { Notifications } from '../notify/notifications.ts';
import type { AgentModels } from '../setting/agent-settings.ts';
import {
  abbreviate,
  ABORTED,
  DONE,
  eventId,
  FAILED,
  isActive,
  isSourceRepo,
  type MaintainTurn,
  MODELS,
  NEW,
  parseStatus,
  RUNNING,
  SOURCE,
  turnView,
} from './maintain.ts';
import { devProgram } from './program.ts';
import { systemPrompt } from './prompts.ts';
import type { MaintainStore } from './store.ts';

export const MAX_QUESTION = 8000;
const GIT_TIMEOUT_MS = 20_000;
const PUSH_TIMEOUT_MS = 90_000;
const STATUS_CACHE_MS = 3000;

/** 저장소 상태(캐시하는 부분 — `status()` 가 활성 여부·작업 중 여부를 덧붙인다). */
type RepoStatus = Omit<Extract<MaintainStatus, { enabled: true }>, 'enabled' | 'busy'>;

/** git 실행 결과. */
export interface GitOut {
  readonly exit: number;
  readonly out: string;
  readonly err: string;
}

/** 저장소에서 git 을 돌린다(시험에서 바꿔 끼운다). */
export type GitFn = (repo: string, timeoutMs: number, args: readonly string[]) => Promise<GitOut>;

export interface MaintainServiceDeps {
  readonly config: MaintainConfig;
  /** 홈(실행한 폴더). `MAINTAIN_REPO_DIR` 가 비면 여기와 그 위 폴더에서 소스 저장소를 찾는다. */
  readonly home: string;
  /** 화면 포트(프롬프트의 로컬 API 주소). */
  readonly port: number;
  readonly store: MaintainStore;
  readonly agent: Pick<CodingAgent, 'run' | 'kill' | 'runInfo'>;
  readonly events: IssueEventBus;
  readonly notifications: Pick<Notifications, 'add'>;
  readonly models: () => AgentModels;
  readonly usage: { isLimited(): boolean; limitUntilText(): string | null };
  readonly git?: GitFn;
  readonly newId?: () => string;
  readonly now?: () => number;
  /**
   * 지금 도는 프로그램(「재시작 적용」 판정). `main.ts` 가 프로세스 시작 직후(다른 초기화 전) 만들어 넘긴다 —
   * 실행 파일 방식은 만들 때 파일 id 를 잡아 비교하므로, 늦게 만들면 그 사이 바꿔 넣은 새 파일이 기준이 된다.
   * 없으면 서비스를 만들 때 만든다(시험·스모크).
   */
  readonly program?: RunningProgram;
  /** 종료 코드 10 으로 끝나면 다시 띄워 주는 감시자가 있는가(없으면 「재시작」이 거부되니 버튼을 띄우지 않는다). */
  readonly supervised?: boolean;
  /**
   * 세션이 저장소 밖에서 쓰고 읽을 임시 파일 자리(절대 경로, 작업 디렉터리 아래 `maintain-tmp`). 세션의 파일 도구는 저장소와 이 자리
   * 안으로 묶인다(3.8.2). 없으면 저장소 밖에는 쓰지 못한다.
   */
  readonly scratchDir?: string | null;
}

/** 저장소 찾기 결과: 저장소 경로 또는 꺼진 이유. */
export function locateRepo(
  config: Pick<MaintainConfig, 'enabled' | 'repoDir'>,
  home: string,
): { repo: string | null; reason: string | null } {
  if (!config.enabled) {
    return { repo: null, reason: '꺼져 있습니다(MAINTAIN_ENABLED=false).' };
  }
  if (config.repoDir !== null) {
    const dir = resolve(config.repoDir);
    return isSourceRepo(dir)
      ? { repo: dir, reason: null }
      : { repo: null, reason: `MAINTAIN_REPO_DIR(${dir}) 가 플랫폼 소스 저장소가 아닙니다(.git · server/src/main.ts 필요).` };
  }
  // `bun run dev` 는 server/ 에서 돈다 — 홈 그 자체와 그 위 폴더를 본다
  for (const dir of [resolve(home), dirname(resolve(home))]) {
    if (isSourceRepo(dir)) {
      return { repo: dir, reason: null };
    }
  }
  return {
    repo: null,
    reason: '실행 위치에 플랫폼 소스 저장소가 없습니다. 소스를 받아 둔 경로를 .env 의 MAINTAIN_REPO_DIR 에 지정하면 켜집니다.',
  };
}

/** 상한을 넘긴 명령을 죽인 뒤 출력이 닫히기를 기다리는 시간. 지나면 기다리지 않고 실패로 끝낸다. */
const GIVE_UP_MS = 2000;

/**
 * 명령을 돌려 종료 코드와 출력을 받는다. 상한을 넘기면 **프로세스 트리째** 죽이고, 출력이 닫히기를 잠깐만 기다린 뒤 실패로 끝낸다 —
 * git 이 띄운 자손(ssh·git-remote-https·자격 증명 도우미)이 출력 파이프를 붙잡고 있으면 git 만 죽여서는 기다림이 끝나지 않는다
 * (그러면 「푸시」가 영영 돌아오지 않는다 — PR #10 리뷰).
 */
export async function runCommand(
  cmd: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  label: string,
): Promise<GitOut> {
  const child = Bun.spawn([...cmd], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  let giveUp: (() => void) | null = null;
  const gaveUp = new Promise<'gave-up'>((resolve) => (giveUp = () => resolve('gave-up')));
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
    void killTree(child.pid);
    graceTimer = setTimeout(() => giveUp?.(), GIVE_UP_MS);
  }, timeoutMs);
  try {
    const done = await Promise.race([
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]),
      gaveUp,
    ]);
    if (timedOut || done === 'gave-up') {
      throw new Error(`${label} 타임아웃(${Math.floor(timeoutMs / 1000)}초)`);
    }
    const [out, err, exit] = done;
    return { exit, out, err };
  } finally {
    clearTimeout(timer);
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
    }
  }
}

/** 자식 환경을 정리하고 git 을 돌린다. 자격 증명을 묻지 않고 실패하게 하고, 상한을 넘기면 죽인다. */
export const runGit: GitFn = (repo, timeoutMs, args) =>
  runCommand(
    ['git', '-c', 'core.quotepath=false', '-c', 'core.longpaths=true', ...args],
    repo,
    {
      ...cleanEnv(),
      GIT_TERMINAL_PROMPT: '0', // 자격 증명이 없으면 묻지 말고 실패
      GCM_INTERACTIVE: 'never',
      LC_ALL: 'C.UTF-8',
      GIT_OPTIONAL_LOCKS: '0', // 상태 조회가 세션의 git 작업과 인덱스 잠금을 다투지 않게
    },
    timeoutMs,
    `git ${args[0]}`,
  );

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 플랫폼 관리(자기 유지보수): 상단바 렌치 버튼의 채팅 창에서 받은 요청을, 이 플랫폼의 소스 저장소를 작업 디렉터리로 한 Claude 세션이
 * 처리한다 — 버그 확인·수정, 테스트·빌드, 커밋, 스킬 등록. Java `MaintainService` 를 옮긴 것이다(글은 TypeScript 백엔드에 맞게 고쳤다).
 * - 저장소: worktree 를 따로 두지 않고 소스 저장소에서 직접 고친다. 그래서 한 번에 한 요청만.
 * - 세션: 대화(스레드)마다 세션 하나, 이어지는 요청은 그 세션을 잇는다. 재시작 뒤에도 같은 세션으로 이어진다.
 * - 푸시는 세션이 하지 않는다(엔진이 `git push` 를 막는다): 사람이 커밋을 보고 창의 「푸시」 버튼({@link push})으로 올린다.
 * - 이벤트: 이슈 이벤트 버스를 쓰되 세션 id 공간을 20억 띄운다.
 * - 실행 파일만 받은 설치에는 소스 저장소가 없으므로 `MAINTAIN_REPO_DIR` 를 주지 않으면 꺼져 있고 버튼도 보이지 않는다.
 */
export class MaintainService {
  readonly #d: MaintainServiceDeps;
  /** 프로세스 시작 때 잡은 이 프로그램(「재시작 적용」 판정). */
  readonly #program: RunningProgram;
  readonly #repo: string | null;
  readonly #reason: string | null;
  readonly #queue = new WorkQueue(1);
  readonly #git: GitFn;
  readonly #newId: () => string;
  readonly #now: () => number;
  /** 이 프로세스가 접수해 돌리는(또는 줄 선) 차례. */
  #runningId: number | null = null;
  readonly #abortRequested = new Set<number>();
  #pushing = false;
  #statusCache: RepoStatus | null = null;
  #statusAt = 0;

  constructor(deps: MaintainServiceDeps) {
    this.#d = deps;
    const found = locateRepo(deps.config, deps.home);
    this.#repo = found.repo;
    this.#reason = found.reason;
    this.#git = deps.git ?? runGit;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#now = deps.now ?? Date.now;
    // 프로그램은 한 번만 잡는다. status() 마다 새로 만들면 실행 파일 id 를 늘 자기 자신과 비교해
    // 바꿔 넣은 실행 파일을 영영 알아보지 못한다(3.7.1 까지의 결함)
    this.#program = deps.program ?? devProgram();
  }

  get enabled(): boolean {
    return this.#repo !== null;
  }

  /** 요청을 처리하는 중인가(재시작 판단용). */
  busy(): boolean {
    return this.#runningId !== null;
  }

  /** 넣은 차례가 끝나기를 기다린다(테스트·종료용). */
  idle(): Promise<void> {
    return this.#queue.idle();
  }

  /**
   * 기동 정리: 진행 중이던 요청을 실패로 닫는다(중간 상태를 알 수 없다). 저장소의 변경과 세션은 남아 있어 이어서 요청할 수 있다.
   * 꺼져 있어도 한다 — 남으면 켠 뒤에도 새 요청을 받지 못한다.
   */
  start(): void {
    const { store, events } = this.#d;
    for (const t of store.findActive()) {
      const started = t.state === RUNNING;
      t.state = FAILED;
      t.lastError = started
        ? '플랫폼 재시작으로 중단되었습니다. 고치던 내용은 저장소에 남아 있으니 「이어서 진행해 줘」라고 보내면 같은 세션으로 계속합니다.'
        : '플랫폼 재시작으로 시작하지 못했습니다. 다시 보내 주세요.';
      t.finishedAt = new Date(this.#now());
      store.update(t);
      events.emit(eventId(t.id), ERROR, '플랫폼 재시작으로 중단됨');
    }
    if (this.enabled) {
      log.info(`플랫폼 관리 활성: 저장소 ${this.#repo}`);
    } else {
      log.info(`플랫폼 관리 비활성: ${this.#reason}`);
    }
  }

  // ---- 접수

  /**
   * 요청 접수. `threadId` 가 있으면 그 대화에 이어 붙인다(같은 세션). 저장소를 직접 고치므로 한 번에 한 요청만 받는다.
   * 받을 수 없으면 {@link InputError}(글을 그대로 사용자에게).
   */
  submit(question: string | null | undefined, threadId: number | null, model: string | null | undefined): MaintainTurn {
    const { store, events, usage } = this.#d;
    if (this.#repo === null) {
      throw new InputError(`플랫폼 관리를 쓸 수 없습니다: ${this.#reason}`);
    }
    const q = (question ?? '').trim();
    if (q === '') {
      throw new InputError('요청을 입력하세요.');
    }
    if (q.length > MAX_QUESTION) {
      throw new InputError(`요청이 너무 깁니다(${MAX_QUESTION}자 이내).`);
    }
    if (store.findActive().length > 0) {
      throw new InputError('앞선 요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 보내 주세요.');
    }
    if (this.#pushing) {
      // 푸시가 도는 동안 세션이 같은 저장소에서 커밋·브랜치를 바꾸면 올린 상태와 안내가 어긋난다
      throw new InputError('저장소를 올리는 중입니다. 끝난 뒤 보내 주세요.');
    }
    if (usage.isLimited()) {
      throw new InputError(`Claude 사용량 한도에 걸려 있습니다. 리셋(${usage.limitUntilText() ?? '시각 모름'}) 뒤에 보내 주세요.`);
    }
    let thread = 0;
    if (threadId !== null) {
      const prev = store.find(threadId);
      if (prev === null) {
        throw new InputError(`이어갈 대화를 찾을 수 없습니다: #${threadId}`);
      }
      thread = prev.threadId;
    }
    const t = store.insert(q, thread, this.normalizeModel(model));
    events.emit(eventId(t.id), STATE, '플랫폼 관리 요청 접수 → NEW', NEW);
    log.info(`플랫폼 관리 요청 #${t.id} thread=${t.threadId} model=${t.model ?? '(기본)'}`);
    this.#runningId = t.id;
    this.#queue.submit(() => this.#runTurn(t.id));
    return t;
  }

  /** 빈 값이면 설정의 기본 모델(없거나 고를 수 없는 값이면 null = 에이전트 설정의 「개발」 모델). */
  normalizeModel(model: string | null | undefined): string | null {
    const m = (model ?? '').trim().toLowerCase();
    if (m === '') {
      // 설정 값도 고를 수 있는 모델로만(대문자·오타가 화면의 선택지와 어긋나거나 엔진에서 대체 실행되지 않게)
      const configured = (this.#d.config.model ?? '').trim().toLowerCase();
      return MODELS.includes(configured) ? configured : null;
    }
    if (!MODELS.includes(m)) {
      throw new InputError(`모델은 [${MODELS.join(', ')}] 중 하나여야 합니다: ${model}`);
    }
    return m;
  }

  // ---- 실행

  async #runTurn(id: number): Promise<void> {
    const { store } = this.#d;
    let t: MaintainTurn | null = null;
    try {
      t = store.find(id);
      if (t === null || t.state !== NEW) {
        return;
      }
      await this.#run(t, this.#repo!);
    } catch (e) {
      log.warn(`플랫폼 관리 요청 #${id} 처리 오류: ${String(e)}`);
      if (t !== null) {
        this.#finish(t, FAILED, null, abbreviate(messageOf(e), 500));
      }
    } finally {
      // 어떤 경로로 끝났든 진행 중으로 남기지 않는다(남으면 새 요청을 받지 못한다)
      const now = store.find(id);
      if (now !== null && isActive(now)) {
        this.#finish(now, FAILED, null, '처리 중 오류로 끝났습니다. 다시 보내 주세요.');
      }
      if (this.#runningId === id) {
        this.#runningId = null;
      }
      this.#abortRequested.delete(id);
      this.#statusAt = 0; // 저장소 상태가 바뀌었을 수 있다
    }
  }

  /** 임시 파일 자리를 만들어 돌려준다. 정하지 않았거나 만들지 못하면 null(세션은 저장소 밖에 쓰지 못한다). */
  #scratch(): string | null {
    const dir = this.#d.scratchDir;
    if (dir == null || dir.trim() === '') {
      return null;
    }
    try {
      mkdirSync(dir, { recursive: true });
      return dir;
    } catch (e) {
      log.warn(`플랫폼 관리 임시 파일 자리를 만들지 못했습니다(${dir}): ${String(e)}`);
      return null;
    }
  }

  async #run(t: MaintainTurn, repo: string): Promise<void> {
    const { store, events, agent, config } = this.#d;
    const eid = eventId(t.id);
    const aborted = () => this.#abortRequested.has(t.id);
    if (aborted()) {
      this.#finish(t, ABORTED, null, '사용자 중단(시작 전)');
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
    const overrides: Overrides = {
      model: t.model,
      effort: config.effort,
      timeoutMs: config.timeoutMs,
      maxTurns: config.maxTurns,
      source: SOURCE,
    };
    const scratch = this.#scratch();
    const sys = systemPrompt(repo, this.#d.port, scratch);
    const run = (sessionId: string, again: boolean) =>
      agent.run({
        cwd: repo,
        sessionId,
        resume: again,
        allowedTools: config.tools,
        writeDirs: scratch === null ? [] : [scratch],
        systemAppend: sys,
        prompt: t.question,
        listener: (kind, message, d) => {
          events.emit(eid, kind, message, d);
        },
        stage: 'FIX',
        overrides,
      });
    events.emit(
      eid,
      CLAUDE,
      `▶ 플랫폼 관리 세션 ${resume ? '이어서 ' : ''}시작 (상한 ${Math.floor(config.timeoutMs / 60_000)}분/${config.maxTurns}턴)`,
      t.question,
    );
    try {
      let r: RunResult;
      try {
        r = await run(sid, resume);
      } catch (e) {
        if (e instanceof UsageLimitError || e instanceof AgentTimeoutError || !resume || aborted() || !isSessionMissing(e)) {
          throw e;
        }
        // 세션 파일이 없어졌다(정리됨·경로 이동): 맥락 없이 새 세션으로 한 번 더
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
      let text = r.text.trim();
      if (text.length > config.maxAnswerChars) {
        text = `${text.slice(0, config.maxAnswerChars)}\n\n…(답변이 길어 ${config.maxAnswerChars}자에서 잘랐습니다)`;
      }
      if (aborted()) {
        this.#finish(t, ABORTED, text === '' ? null : text, '사용자 중단');
        return;
      }
      if (r.error) {
        // 턴 상한 등: 작업은 저장소에 남아 있다
        this.#finish(
          t,
          FAILED,
          text === '' ? null : text,
          'Claude 가 오류로 끝났습니다(턴 상한일 수 있음). 「이어서 진행해 줘」로 계속할 수 있습니다.',
        );
        return;
      }
      this.#finish(t, DONE, text, null);
    } catch (e) {
      if (aborted()) {
        this.#finish(t, ABORTED, null, '사용자 중단 — 그때까지 고친 내용은 저장소에 남아 있습니다.');
      } else if (e instanceof UsageLimitError) {
        this.#finish(
          t,
          FAILED,
          null,
          `Claude 사용량 한도에 걸렸습니다(리셋 ${this.#d.usage.limitUntilText() ?? '시각 모름'}). 고치던 내용은 저장소에 남아 있으니 리셋 뒤 「이어서 진행해 줘」라고 보내세요.`,
        );
      } else if (e instanceof AgentTimeoutError) {
        this.#finish(t, FAILED, null, `${e.message} — 고치던 내용은 저장소에 남아 있습니다. 「이어서 진행해 줘」로 계속할 수 있습니다.`);
      } else {
        log.warn(`플랫폼 관리 요청 #${t.id} 실패: ${String(e)}`);
        this.#finish(t, FAILED, null, abbreviate(messageOf(e), 500));
      }
    }
  }

  #finish(t: MaintainTurn, state: string, answer: string | null, error: string | null): void {
    const { store, events, notifications } = this.#d;
    t.state = state;
    t.answerMd = answer;
    t.lastError = error;
    t.finishedAt = new Date(this.#now());
    store.update(t);
    const eid = eventId(t.id);
    if (error !== null) {
      events.emit(eid, ERROR, error);
    }
    events.emit(eid, STATE, `→ ${state}`, state);
    const done = state === DONE;
    const aborted = state === ABORTED;
    // 메신저와 무관하게 알림함에 남긴다(창을 닫아 두고 기다리는 경우). 링크 '#maintain' 은 화면(상단바의 알림함)이 채팅 창을 여는 신호
    notifications.add(
      SOURCE,
      done ? 'ok' : aborted ? 'warn' : 'err',
      `플랫폼 관리 ${done ? '완료' : aborted ? '중단' : '실패'}: ${abbreviate(t.question, 80)}`,
      error,
      '#maintain',
    );
  }

  /** 중단. 시작 전이면 바로 닫고, 실행 중이면 세션을 끊는다(그때까지 고친 내용은 저장소에 남는다). */
  abort(id: number): string {
    const { store, events, agent } = this.#d;
    const t = store.find(id);
    if (t === null) {
      return `요청을 찾을 수 없습니다: #${id}`;
    }
    if (!isActive(t)) {
      return `이미 끝난 요청입니다 (${t.state}).`;
    }
    if (this.#runningId !== id || t.state === NEW) {
      // 이 프로세스가 돌리지 않는 차례(앞 실행이 남긴 것)이거나 아직 시작 전: 끝낼 실행이 없으니 바로 닫는다.
      // 시작 전 차례의 실행은 NEW 가 아닌 것을 보고 그냥 끝난다(NEW 확인부터 RUNNING 기록까지 await 가 없다)
      this.#finish(t, ABORTED, null, t.state === NEW ? '사용자 중단(시작 전)' : '사용자 중단');
      return '중단했습니다.';
    }
    this.#abortRequested.add(id);
    const killed = t.claudeSessionId !== null && agent.kill(t.claudeSessionId);
    if (killed) {
      events.emit(eventId(id), INFO, '중단 요청 — 실행 중인 Claude 프로세스 종료');
    }
    return `중단을 요청했습니다.${killed ? ' 그때까지 고친 내용은 저장소에 남습니다.' : ''}`;
  }

  // ---- 조회

  /** 버튼·창의 기본 정보: 활성 여부, 실행 중인 요청, 대화 목록, 모델 선택지. 가볍다(git 호출 없음). */
  overview(limit: number): MaintainOverview {
    if (this.#repo === null) {
      return { enabled: false, reason: this.#reason ?? '' };
    }
    const { store, models, usage } = this.#d;
    const rid = this.#runningId;
    const rt = rid === null ? null : store.find(rid);
    const limited = usage.isLimited();
    return {
      enabled: true,
      runningId: rid,
      runningThread: rt === null ? null : rt.threadId,
      threads: store.threads(Math.max(1, Math.min(limit, 100))).map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
      models: MODELS,
      defaultModel: this.normalizeModel(null) ?? models().devModel,
      repo: this.#repo,
      limited,
      limitUntil: limited ? usage.limitUntilText() : null,
    };
  }

  /** 대화 상세: 차례 전부(답변 포함) + 마지막 차례의 활동 로그(`afterEventId` 이후). 없으면 null. */
  thread(threadId: number, afterEventId: number): MaintainThread | null {
    const { store, events, agent } = this.#d;
    const items = store.findThread(threadId);
    const last = items.at(-1);
    if (last === undefined) {
      return null;
    }
    const info = isActive(last) && last.claudeSessionId !== null ? agent.runInfo(last.claudeSessionId) : null;
    return {
      threadId,
      turns: items.map(turnView),
      liveId: last.id,
      events: events.events(eventId(last.id), afterEventId, 500),
      ...(info === null ? {} : { running: { model: info.model, effort: info.effort, startedAt: info.startedAt } }),
    };
  }

  // ---- 저장소 상태 · 푸시

  /** 창 아래 상태 줄: 브랜치·변경 파일·올리지 않은 커밋. 창이 열려 있을 때만 불린다(3초 캐시). */
  async status(): Promise<MaintainStatus> {
    if (this.#repo === null) {
      return { enabled: false, reason: this.#reason ?? '' };
    }
    let c = this.#statusCache;
    if (c === null || this.#now() - this.#statusAt > STATUS_CACHE_MS) {
      c = await this.#readStatus(this.#repo);
      this.#statusCache = c;
      this.#statusAt = this.#now();
    }
    return { enabled: true, ...c, busy: this.busy() };
  }

  async #readStatus(repo: string): Promise<RepoStatus> {
    const m: { -readonly [K in keyof RepoStatus]: RepoStatus[K] } = {};
    try {
      const st = await this.#git(repo, GIT_TIMEOUT_MS, ['status', '--porcelain=v1', '-b']);
      if (st.exit !== 0) {
        m.error = abbreviate(st.err, 300);
        return m;
      }
      const s = parseStatus(st.out);
      m.branch = s.branch;
      m.upstream = s.upstream;
      m.ahead = s.ahead;
      m.behind = s.behind;
      m.dirty = s.files.length;
      m.files = s.files.slice(0, 30);
      const head = await this.#git(repo, GIT_TIMEOUT_MS, ['log', '-1', '--format=%h %s']);
      m.head = head.exit === 0 ? head.out.trim() : '';
      if (s.ahead > 0) {
        const un = await this.#git(repo, GIT_TIMEOUT_MS, ['log', '--format=%h %s', '@{u}..HEAD']);
        m.unpushed =
          un.exit === 0
            ? un.out
                .trim()
                .split('\n')
                .filter((l) => l !== '')
                .slice(0, 20)
            : [];
      }
    } catch (e) {
      m.error = abbreviate(messageOf(e), 300);
    }
    // 띄운 뒤 프로그램(실행 파일·소스)이 바뀌었으면 다시 띄워야 반영된다 → 창에 「재시작 적용」.
    // 감시자 없이 띄웠으면(bun run dev·실행 파일 직접) 「재시작」이 거부되니 띄우지 않는다
    // 소스로 돌 때는 dev `server/src` 와 공통 코어의 `src` 를 함께 본다(`program.ts`)
    const program = this.#program;
    const built = program.builtAt();
    if (built !== null) {
      m.builtAt = Math.round(built);
      m.restartNeeded = this.#d.supervised === true && program.changed();
    }
    return m;
  }

  /** 현재 브랜치의 커밋을 origin 으로 올린다(강제 푸시 없음). 세션이 아니라 사람이 버튼으로 부른다. */
  async push(): Promise<{ ok: boolean; result: string }> {
    if (this.#repo === null) {
      return { ok: false, result: `플랫폼 관리를 쓸 수 없습니다: ${this.#reason}` };
    }
    if (this.busy()) {
      return { ok: false, result: '요청을 처리하는 중입니다. 끝난 뒤 올리세요.' };
    }
    if (this.#pushing) {
      return { ok: false, result: '올리는 중입니다.' };
    }
    this.#pushing = true;
    try {
      const st = await this.#git(this.#repo, GIT_TIMEOUT_MS, ['status', '--porcelain=v1', '-b']);
      if (st.exit !== 0) {
        return { ok: false, result: `git status 실패: ${abbreviate(st.err, 300)}` };
      }
      const s = parseStatus(st.out);
      if (s.branch.trim() === '' || s.branch.startsWith('HEAD')) {
        return { ok: false, result: '브랜치에 있지 않습니다(detached HEAD). 터미널에서 확인하세요.' };
      }
      // upstream 이 원격에서 지워졌으면(`[gone]`) ahead 가 0 이어도 올릴 것이 있다 — -u 로 다시 만든다
      if (s.upstream !== null && !s.gone && s.ahead === 0) {
        return { ok: false, result: '올릴 커밋이 없습니다.' };
      }
      const p = await this.#git(this.#repo, PUSH_TIMEOUT_MS, ['push', '-u', 'origin', s.branch]);
      this.#statusAt = 0;
      const text = `${p.err.trim()}\n${p.out.trim()}`.trim();
      if (p.exit !== 0) {
        log.warn(`플랫폼 저장소 푸시 실패(exit=${p.exit}): ${abbreviate(text, 400)}`);
        return { ok: false, result: `푸시 실패: ${abbreviate(text, 600)}` };
      }
      log.info(`플랫폼 저장소 푸시: ${s.branch} (${s.ahead}건)`);
      return { ok: true, result: `${s.branch} 브랜치를 origin 에 올렸습니다${s.ahead > 0 ? ` (커밋 ${s.ahead}건).` : '.'}` };
    } catch (e) {
      return { ok: false, result: `푸시 실패: ${abbreviate(messageOf(e), 400)}` };
    } finally {
      this.#pushing = false;
    }
  }
}
