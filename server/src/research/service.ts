import { resolve } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import {
  type CodingAgent,
  inputTotal,
  isSessionMissing,
  type Overrides,
  type RunResult,
  tokensText,
  UsageLimitError,
} from '../agent/coding-agent.ts';
import type { ResearchOverview } from '../api/lists.ts';
import type { ResearchBranches, ResearchOptions, ResearchThread } from '../api/research.ts';
import type { IssueConfig } from '../config/issue.ts';
import type { ResearchConfig } from '../config/research.ts';
import { CLAUDE, ERROR, GIT, INFO, type IssueEventBus, STATE } from '../issue/event-bus.ts';
import type { GitRunner } from '../issue/git-runner.ts';
import type { GitHubClient, Project } from '../issue/github-client.ts';
import { parseVerdict } from '../issue/verify.ts';
import type { Notifications } from '../notify/notifications.ts';
import type { AgentModels } from '../setting/agent-settings.ts';
import type { ResearchAttachments } from './attachments.ts';
import {
  ABORTED,
  DONE,
  EFFORTS,
  eventId,
  FAILED,
  isActive,
  isIssueDraft,
  jobView,
  MODELS,
  NEW,
  projectList,
  type ResearchJob,
  RUNNING,
} from './job.ts';
import type { ResearchJobStore } from './job-store.ts';
import {
  firstPrompt,
  followupPrompt,
  issueDraftPrompt,
  type Ref,
  refsNote,
  reviseIssuePrompt,
  revisePrompt,
  systemPrompt,
  verifierPrompt,
  verifierSystem,
} from './prompts.ts';
import { abbreviate, parseMessengerCommand, plain, section, splitEntry } from './texts.ts';

/**
 * 질의(리서치) 워크플로우: 「Batch job 목록 정리해줘」 같은 질문을 받아 대상 프로젝트의 읽기 전용 worktree 에서
 * 세션이 소스를 훑고 마크다운 문서로 답한다. 코드 수정·빌드 없음.
 *
 * - 저장소: `GitRunner.prepareReference` 의 detached worktree 를 쓰므로 이슈 세션과 간섭이 없다. 여러 프로젝트를 함께 볼 수 있다.
 * - 세션: 첫 질문은 새 세션, 후속 질문은 첫 질문의 세션을 이어 쓴다(이미 읽은 코드를 다시 읽지 않는다).
 * - 실행: 한 번에 하나(이슈의 작업 줄과 따로). 사용량 한도 동안은 대기열에 두고 풀리면 주기 작업이 다시 시작한다.
 * - 이벤트: 이슈의 이벤트 버스를 그대로 쓰되 세션 id 를 `EVENT_BASE` 만큼 띄운다(화면의 실시간 스트림을 함께 쓴다).
 *
 * 겹침: 질의 객체는 실행하는 쪽(`#run`)만 고친다. 중단은 표시(`#abortRequested`)만 남기고 실행이 다음 확인 지점에서 끝낸다 —
 * 대기열의 질의만 중단이 직접 닫는다(실행은 집자마자 `await` 없이 RUNNING 으로 바꾸므로 그 사이에 끼어들 수 없다).
 */

const PFX = '[질의] ';
export const MAX_QUESTION = 4000;

/** 메신저의 자기 대화. 메신저를 옮길 때 구현을 끼운다(질의 알림을 껐으면 `enabled` 가 false). */
export interface ResearchChannel {
  enabled(): boolean;
  send(text: string): void | Promise<void>;
}

export const NO_RESEARCH_CHANNEL: ResearchChannel = {
  enabled: () => false,
  send: () => {},
};

/** 질문 접수 값. */
export interface SubmitInput {
  readonly question: string | null | undefined;
  /** 새 질의의 대상(`group/repo`·마지막 마디·`@브랜치`). 후속 질문이면 쓰지 않는다. */
  readonly projects?: readonly string[] | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  /** 있으면 그 스레드의 후속 질문(프로젝트·모델·노력은 첫 질문의 값). */
  readonly parentId?: number | null;
  /** 끝나면 메신저로 알릴지. */
  readonly notify?: boolean;
  /** 접수 경로(dashboard / messenger / routine). */
  readonly requester?: string | null;
  /** 2차 검증. 없으면 새 질의는 설정 기본값, 후속 질문은 첫 질문의 값. */
  readonly verify?: boolean | null;
  /** 결과 형식(`issue` 면 이슈 초안). 항목마다 따로이며 후속 질문이 물려받지 않는다. */
  readonly kind?: string | null;
  /** 화면이 먼저 올려 둔 첨부 이미지의 임시 이름. 항목마다 따로다. */
  readonly attachments?: readonly string[] | null;
}

export interface ResearchServiceDeps {
  readonly config: ResearchConfig;
  readonly issue: Pick<IssueConfig, 'enabled' | 'analyzeTools'>;
  /** 화면 포트(알림 글의 주소에 쓴다). */
  readonly port: number;
  readonly jobs: ResearchJobStore;
  readonly agent: Pick<CodingAgent, 'run' | 'kill' | 'runInfo'>;
  readonly git: Pick<GitRunner, 'prepareReference' | 'referenceChanges' | 'resetReference'>;
  readonly github: Pick<GitHubClient, 'branches' | 'branchExists'>;
  /** 대상 프로젝트 목록과 저장소 정보(이슈 에이전트와 같은 목록을 쓴다). */
  readonly projects: { projects(): string[]; project(path: string): Promise<Project> };
  readonly events: Pick<IssueEventBus, 'emit' | 'eventsIn'>;
  readonly models: () => AgentModels;
  readonly usage: { isLimited(): boolean; limitUntilText(): string | null };
  readonly notifications: Pick<Notifications, 'add'>;
  readonly attachments: ResearchAttachments;
  readonly channel?: ResearchChannel;
  readonly newId?: () => string;
  readonly now?: () => number;
}

export class ResearchService {
  readonly #d: ResearchServiceDeps;
  readonly #channel: ResearchChannel;
  readonly #newId: () => string;
  readonly #now: () => number;

  #runningId: number | null = null;
  readonly #abortRequested = new Set<number>();
  /** 검증자처럼 본 세션과 따로 도는 세션의 id(중단 때 함께 끝낸다). */
  readonly #sideSessions = new Map<number, string>();
  #limitLogged = false;
  #pump: Promise<void> = Promise.resolve();

  constructor(deps: ResearchServiceDeps) {
    this.#d = deps;
    this.#channel = deps.channel ?? NO_RESEARCH_CHANNEL;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#now = deps.now ?? Date.now;
  }

  /** 질의는 GitHub 연결(이슈 에이전트 설정)을 함께 쓴다 — 둘 다 켜져 있어야 한다. */
  get enabled(): boolean {
    return this.#d.config.enabled && this.#d.issue.enabled;
  }

  /** 질의를 실행 중인가(재시작해도 되는지 볼 때 쓴다). */
  busy(): boolean {
    return this.#runningId !== null;
  }

  /** 기동 정리: 실행 중이던 질의는 중간 상태를 알 수 없으므로 실패로 닫는다(후속 질문으로 같은 세션을 이어 갈 수는 있다). */
  start(): void {
    // 꺼진 채 띄워도 닫는다 — 남겨 두면 화면에 영영 「실행 중」으로 보이고 중단도 먹지 않는다
    const { jobs, events } = this.#d;
    for (const j of jobs.findByState(RUNNING)) {
      j.state = FAILED;
      j.lastError = '봇 재기동으로 중단됨';
      j.finishedAt = new Date(this.#now());
      jobs.update(j);
      events.emit(eventId(j.id), ERROR, '봇 재기동으로 중단됨');
    }
    if (!this.enabled) {
      log.info('질의 워크플로우 비활성(RESEARCH_ENABLED=false 또는 ISSUE_ENABLED=false)');
      return;
    }
    this.kick();
  }

  /** 돌던 실행이 다 끝날 때까지 기다린다(테스트용). */
  async idle(): Promise<void> {
    await this.#pump;
  }

  // ---------------------------------------------------------------- 접수

  /**
   * 질문 접수. `parentId` 가 있으면 그 스레드의 후속 질문이다(첫 질문의 세션을 잇고, 프로젝트·모델·노력을 물려받는다).
   * 받을 수 없는 입력은 {@link InputError}(메시지를 그대로 사용자에게 보여 준다).
   */
  async submit(input: SubmitInput): Promise<ResearchJob> {
    const { jobs, events, attachments, config } = this.#d;
    if (!this.enabled) {
      throw new InputError('질의 워크플로우가 비활성 상태입니다(research.enabled / issue.enabled).');
    }
    const q = (input.question ?? '').trim();
    if (q === '') {
      throw new InputError('질문을 입력하세요.');
    }
    if (q.length > MAX_QUESTION) {
      throw new InputError(`질문이 너무 깁니다(${MAX_QUESTION}자 이내).`);
    }
    const images = attachments.check(input.attachments);
    const parentId = input.parentId ?? null;
    const base = {
      question: q,
      notify: input.notify ?? false,
      requester: input.requester ?? null,
      kind: input.kind === null || input.kind === undefined || input.kind.trim() === '' ? 'doc' : input.kind.trim(),
    };
    let job: ResearchJob;
    if (parentId !== null) {
      // 이 가지에는 `await` 가 없다: 확인(앞 질문이 끝났는가)과 넣기 사이에 다른 접수가 끼어들지 못한다
      const parent = jobs.find(parentId);
      if (parent === null) {
        throw new InputError(`이어갈 질의를 찾을 수 없습니다: #${parentId}`);
      }
      const root = parent.rootId === parent.id ? parent : jobs.find(parent.rootId);
      const thread = root === null ? [] : jobs.findThread(root.id);
      const last = thread.at(-1);
      if (root === null || last === undefined) {
        throw new InputError(`이어갈 질의를 찾을 수 없습니다: #${parentId}`);
      }
      if (isActive(last)) {
        throw new InputError('이 스레드의 이전 질문이 아직 진행 중입니다. 끝난 뒤 이어서 질문하세요.');
      }
      if (root.claudeSessionId === null || root.claudeSessionId.trim() === '') {
        throw new InputError('이 스레드는 이어갈 세션이 없습니다(첫 질문이 실행되지 않았음). 새 질의로 올려 주세요.');
      }
      job = jobs.insert({
        ...base,
        parentId: last.id,
        rootId: root.id,
        projects: root.projects,
        model: root.model,
        effort: root.effort,
        claudeSessionId: root.claudeSessionId,
        verify: input.verify ?? root.verify,
      });
    } else {
      const model = this.normalizeModel(input.model);
      const effort = this.normalizeEffort(input.effort);
      const ps = await this.normalizeProjects(input.projects ?? [], true);
      if (ps.length === 0) {
        throw new InputError('대상 프로젝트를 하나 이상 고르세요.');
      }
      // 브랜치를 확인하는 동안(`await`) 첨부 파일이 없어졌을 수 있다 → 넣기 직전에 다시 본다
      attachments.check(images);
      job = jobs.insert({
        ...base,
        parentId: null,
        rootId: 0,
        projects: ps.join(','),
        model,
        effort,
        claudeSessionId: null,
        verify: input.verify ?? config.verify,
      });
    }
    if (images.length > 0) {
      try {
        job.attachments = attachments.claim(job.id, images).join(',');
      } catch (e) {
        // 거부로 답하는 질문이 대기열에 남아 이미지 없이 돌지 않게 지운다(여기까지 `await` 가 없어 아직 아무도 집지 않았다)
        attachments.delete(job.id);
        jobs.delete(job.id);
        throw e;
      }
      jobs.setAttachments(job.id, job.attachments);
    }
    const eid = eventId(job.id);
    events.emit(eid, STATE, `${parentId === null ? '리서치 접수' : '후속 질문 접수'} → NEW`, NEW);
    if (images.length > 0) {
      events.emit(eid, INFO, `첨부 이미지 ${images.length}개`);
    }
    events.emit(eid, INFO, `질문: ${abbreviate(q, 300)}`, q);
    log.info(`질의 접수 #${job.id} root=${job.rootId} projects=${job.projects} model=${job.model}/${job.effort} by=${base.requester}`);
    this.kick();
    return job;
  }

  /** 브랜치 선택용: 프로젝트의 기본 브랜치와 브랜치 목록(최근 갱신 순). 대상 프로젝트만 조회한다. */
  async branches(
    project: string | null | undefined,
    search: string | null | undefined,
  ): Promise<Extract<ResearchBranches, { project: string }>> {
    const ps = await this.normalizeProjects([splitEntry(project).path], false);
    if (ps.length === 0) {
      throw new InputError('프로젝트를 지정하세요.');
    }
    const p = await this.#d.projects.project(ps[0]!);
    const names = [...(await this.#d.github.branches(p.path, search))];
    if (search === null || search === undefined || search.trim() === '') {
      const at = names.indexOf(p.defaultBranch);
      if (at >= 0) {
        names.splice(at, 1);
        names.unshift(p.defaultBranch); // 기본 브랜치를 맨 앞에
      }
    }
    return { project: p.path, defaultBranch: p.defaultBranch, branches: names };
  }

  /**
   * 대상 프로젝트 정리: 화면의 대상 프로젝트 중에서만, 경로 전체나 마지막 마디(batch)로 가리킬 수 있다.
   * 항목 뒤에 `@branch` 를 붙이면 그 브랜치를 조사한다(없으면 기본 브랜치). 돌려주는 항목은 `경로` 또는 `경로@브랜치`.
   *
   * @param checkBranch 브랜치가 원격에 있는지 GitHub 에 확인할지(접수 때 true)
   */
  async normalizeProjects(wanted: readonly (string | null | undefined)[] | null | undefined, checkBranch: boolean): Promise<string[]> {
    const { projects, github } = this.#d;
    const allowed = projects.projects();
    const out: string[] = [];
    for (const w of wanted ?? []) {
      const entry = splitEntry(w);
      const key = entry.path;
      let branch = entry.branch;
      if (key === '') {
        continue;
      }
      let hit = allowed.find((a) => a.toLowerCase() === key.toLowerCase()) ?? null;
      if (hit === null) {
        const tails = allowed.filter((a) => a.slice(a.lastIndexOf('/') + 1).toLowerCase() === key.toLowerCase());
        if (tails.length === 1) {
          hit = tails[0]!;
        } else if (tails.length > 1) {
          throw new InputError(`'${key}' 에 해당하는 프로젝트가 여러 개입니다: [${tails.join(', ')}] — 전체 경로로 지정하세요.`);
        }
      }
      if (hit === null) {
        throw new InputError(
          `'${key}' 는 대상 프로젝트가 아닙니다. 관리 페이지 '대상 프로젝트' 에 먼저 등록하세요: [${allowed.join(', ')}]`,
        );
      }
      if (branch !== null && checkBranch) {
        const p = await projects.project(hit);
        if (branch === p.defaultBranch) {
          branch = null; // 기본 브랜치는 표기를 생략해 하나로 맞춘다
        } else if (!(await github.branchExists(p.path, branch))) {
          throw new InputError(`'${hit}' 에 '${branch}' 브랜치가 없습니다.`);
        }
      }
      // 같은 프로젝트의 다른 브랜치를 함께 넣는 것은 허용한다(브랜치 간 비교 질의). 완전히 같은 항목만 한 번으로.
      const item = branch === null ? hit : `${hit}@${branch}`;
      if (!out.includes(item)) {
        out.push(item);
      }
    }
    return out;
  }

  normalizeModel(model: string | null | undefined): string {
    const m = (model ?? '').trim().toLowerCase();
    if (m === '') {
      return this.#d.config.model ?? this.#d.models().designModel;
    }
    if (!MODELS.includes(m)) {
      throw new InputError(`모델은 [${MODELS.join(', ')}] 중 하나여야 합니다: ${model}`);
    }
    return m;
  }

  normalizeEffort(effort: string | null | undefined): string {
    const e = (effort ?? '').trim().toLowerCase();
    if (e === '') {
      return this.#d.config.effort ?? this.#d.models().designEffort;
    }
    if (!EFFORTS.includes(e)) {
      throw new InputError(`노력 단계는 [${EFFORTS.join(', ')}] 중 하나여야 합니다: ${effort}`);
    }
    return e;
  }

  // ---------------------------------------------------------------- 실행

  /** 대기열을 본다. 이미 도는 중이면 그 실행이 끝난 뒤 이어서 본다. */
  kick(): void {
    this.#pump = this.#pump.then(() => this.#drain()).catch((e: unknown) => log.error(`질의 실행 줄 오류: ${String(e)}`));
  }

  /** 주기 작업: 한도로 기다리는 대기열을 다시 본다(풀리면 자동으로 시작). */
  tick(): void {
    if (this.enabled) {
      this.kick();
    }
  }

  async #drain(): Promise<void> {
    const { jobs, usage, events } = this.#d;
    for (;;) {
      const next = jobs.findNextNew();
      if (next === null) {
        return;
      }
      if (usage.isLimited()) {
        if (!this.#limitLogged) {
          this.#limitLogged = true;
          events.emit(eventId(next.id), INFO, `Claude 사용량 한도 — 리셋(${usage.limitUntilText()}) 뒤 자동 시작`);
        }
        return;
      }
      this.#limitLogged = false;
      this.#runningId = next.id;
      let again = true;
      try {
        again = await this.#run(next);
      } catch (e) {
        log.error(`질의 #${next.id} 처리 중 오류: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        again = false; // 같은 질의를 곧바로 다시 집지 않는다(주기 작업이 다시 본다)
      } finally {
        this.#runningId = null;
        this.#abortRequested.delete(next.id);
      }
      if (!again) {
        return;
      }
    }
  }

  /** 질의 하나를 돌린다. 돌려주는 값: 대기열의 다음 것을 바로 이어서 볼지(한도로 되돌렸으면 false — 주기 작업이 다시 본다). */
  async #run(j: ResearchJob): Promise<boolean> {
    const { jobs, events, projects, git, agent, attachments, config, issue, usage } = this.#d;
    const eid = eventId(j.id);
    const aborted = () => this.#abortRequested.has(j.id);
    if (aborted()) {
      this.#finish(j, ABORTED, null, '사용자 중단(시작 전)');
      return true;
    }
    const resume = j.parentId !== null;
    let sid = resume && j.claudeSessionId !== null ? j.claudeSessionId : this.#newId();
    // 여기까지 `await` 가 없다: 대기열에서 집은 질의가 RUNNING 이 되기 전에는 중단이 끼어들 수 없다
    j.state = RUNNING;
    j.startedAt = new Date(this.#now());
    j.claudeSessionId = sid;
    jobs.update(j);
    events.emit(eid, STATE, 'NEW → RUNNING', RUNNING);
    const refs: Ref[] = [];
    try {
      for (const item of projectList(j.projects)) {
        const entry = splitEntry(item); // 경로 + (선택) 브랜치. 브랜치가 없으면 기본 브랜치
        const p = await projects.project(entry.path);
        const branch = entry.branch ?? p.defaultBranch;
        const dir = await git.prepareReference(p.path, p.httpUrl, branch);
        refs.push({ path: p.path, branch, dir });
        events.emit(eid, GIT, `저장소 준비(읽기 전용): ${p.path} @${branch} → ${dir}`);
      }
      if (aborted()) {
        this.#finish(j, ABORTED, null, '사용자 중단');
        return true;
      }
      const cwd = refs[0]!.dir;
      const sys = systemPrompt(refs);
      const asked = j.question + attachments.promptNote(j); // 첨부 이미지가 있으면 경로 안내를 덧붙인다
      const prompt = isIssueDraft(j) ? issueDraftPrompt(asked, resume) : resume ? followupPrompt(asked) : firstPrompt(asked);
      const overrides: Overrides = {
        model: j.model,
        effort: j.effort,
        timeoutMs: config.timeoutMs,
        maxTurns: config.maxTurns,
        source: 'research',
      };
      events.emit(
        eid,
        CLAUDE,
        `▶ 질의 ${resume ? '이어서 ' : ''}시작 (${j.model}/${j.effort}, 상한 ${Math.floor(config.timeoutMs / 60_000)}분/${config.maxTurns}턴)`,
        prompt,
      );
      const run = (sessionId: string, again: boolean, text: string) =>
        agent.run({
          cwd,
          sessionId,
          resume: again,
          allowedTools: issue.analyzeTools,
          readDirs: this.#readDirs(j, refs),
          systemAppend: sys,
          prompt: text,
          listener: (kind, message, detail) => {
            events.emit(eid, kind, message, detail);
          },
          stage: 'ANALYZE',
          overrides,
        });
      let r: RunResult;
      try {
        r = await run(sid, resume, prompt);
      } catch (e) {
        if (!resume || aborted() || !isSessionMissing(e)) {
          throw e;
        }
        // 이어 쓸 세션이 없다(첫 질문이 Claude 에 닿기 전에 끝났거나 세션 파일이 정리됐다): 새 세션으로 처음부터 묻고,
        // 스레드의 다음 질문이 이 세션을 잇도록 첫 질문에도 적는다
        sid = this.#newId();
        j.claudeSessionId = sid;
        jobs.update(j);
        const root = jobs.find(j.rootId);
        if (root !== null) {
          root.claudeSessionId = sid;
          jobs.update(root);
        }
        events.emit(eid, INFO, '이전 대화 세션을 찾지 못해 새 세션으로 시작합니다(앞선 대화 맥락 없음)');
        r = await run(sid, false, isIssueDraft(j) ? issueDraftPrompt(asked, false) : firstPrompt(asked));
      }
      await this.#guard(refs, eid);
      if (aborted()) {
        this.#finish(j, ABORTED, null, '사용자 중단');
        return true;
      }
      j.turns = r.turns;
      j.inputTokens = inputTotal(r);
      j.outputTokens = r.outputTokens;
      j.elapsedMs = r.elapsedMs;
      events.emit(
        eid,
        CLAUDE,
        `■ 질의 완료 · ${r.turns}턴 · ${tokensText(r)} · ${Math.floor(r.elapsedMs / 1000)}s${r.error ? ' · 오류' : ''}`,
        r.text,
      );
      if (r.error) {
        this.#finish(j, FAILED, null, `Claude 오류: ${abbreviate(r.text, 400)}`);
        return true;
      }
      let text = r.text.trim();
      if (j.verify) {
        text = await this.#verifyAndRevise(j, refs, cwd, sid, sys, overrides, text);
        if (aborted()) {
          this.#finish(j, ABORTED, null, '사용자 중단');
          return true;
        }
      }
      if (text.length > config.maxResultChars) {
        text = `${text.slice(0, config.maxResultChars)}\n\n…(결과가 길어 ${config.maxResultChars}자에서 잘랐습니다)`;
      }
      this.#finish(j, DONE, text, null);
      return true;
    } catch (e) {
      await this.#guard(refs, eid);
      if (aborted()) {
        this.#finish(j, ABORTED, null, '사용자 중단');
        return true;
      }
      if (e instanceof UsageLimitError) {
        // 한도: 질문을 대기열에 되돌려 풀린 뒤 다시 시작한다(첫 질문이면 세션을 새로 시작해도 된다)
        j.state = NEW;
        j.lastError = e.message;
        j.startedAt = null;
        jobs.update(j);
        events.emit(eid, STATE, `RUNNING → NEW (사용량 한도, 리셋 ${usage.limitUntilText()} 뒤 자동 재시작)`, NEW);
        log.warn(`질의 #${j.id} 사용량 한도로 보류: ${e.message}`);
        return false;
      }
      log.warn(`질의 #${j.id} 실패: ${String(e)}`);
      this.#finish(j, FAILED, null, abbreviate(e instanceof Error ? e.message : String(e), 500));
      return true;
    }
  }

  /**
   * 2차 검증: 독립 검증자(새 세션, 「테스트」 모델, 읽기 전용)가 문서를 소스와 대조해 PASS/FAIL 을 낸다.
   * FAIL 이면 지적을 작성 세션에 돌려보내 한 번 고친다(작성자는 지적을 다시 확인해 맞는 것만 반영한다).
   * 검증 자체가 실패해도 원 문서는 살린다. 돌려주는 값은 최종 문서이고, 검증 결과는 `verifyState`(PASS/FIXED/FAIL/SKIPPED)·`verifyMd` 에 남는다.
   */
  async #verifyAndRevise(
    j: ResearchJob,
    refs: readonly Ref[],
    cwd: string,
    sid: string,
    sys: string,
    overrides: Overrides,
    document: string,
  ): Promise<string> {
    const { events, agent, attachments, config, issue } = this.#d;
    const eid = eventId(j.id);
    const listener = (kind: string, message: string, detail: string | null) => {
      events.emit(eid, kind, message, detail);
    };
    const m = this.#d.models();
    const verifierOverrides: Overrides = {
      model: m.verifyModel,
      effort: m.verifyEffort,
      timeoutMs: config.timeoutMs,
      maxTurns: config.maxTurns,
      source: 'research',
    };
    let v: RunResult;
    const verifierSession = this.#newId();
    this.#sideSessions.set(j.id, verifierSession);
    try {
      const prompt = verifierPrompt(j.question + attachments.promptNote(j), document);
      events.emit(eid, CLAUDE, `▶ 2차 검증 시작 (${m.verifyModel}/${m.verifyEffort}, 독립 세션)`, prompt);
      v = await agent.run({
        cwd,
        sessionId: verifierSession,
        resume: false,
        allowedTools: issue.analyzeTools,
        readDirs: this.#readDirs(j, refs),
        systemAppend: verifierSystem() + refsNote(refs),
        prompt,
        listener,
        stage: 'ANALYZE',
        overrides: verifierOverrides,
      });
      await this.#guard(refs, eid);
      addCost(j, v);
    } catch (e) {
      await this.#guard(refs, eid);
      j.verifyState = 'SKIPPED';
      j.verifyMd = `검증을 실행하지 못했습니다: ${abbreviate(messageOf(e), 300)}`;
      events.emit(eid, ERROR, `2차 검증 실행 실패(문서는 그대로 제공): ${abbreviate(messageOf(e), 200)}`);
      return document;
    } finally {
      this.#sideSessions.delete(j.id);
    }
    const verdict = v.error ? 'UNKNOWN' : parseVerdict(v.text);
    events.emit(eid, CLAUDE, `■ 2차 검증 완료 · ${verdict} · ${v.turns}턴 · ${tokensText(v)} · ${Math.floor(v.elapsedMs / 1000)}s`, v.text);
    j.verifyMd = v.text;
    if (verdict === 'PASS') {
      j.verifyState = 'PASS';
      return document;
    }
    if (verdict === 'UNKNOWN') {
      j.verifyState = 'SKIPPED';
      return document;
    }
    if (this.#abortRequested.has(j.id)) {
      return document; // 중단됐으면 고치는 세션을 띄우지 않는다(부르는 쪽이 중단으로 닫는다)
    }
    const problems = section(v.text, '문제').trim() === '' ? v.text : section(v.text, '문제');
    try {
      const prompt = isIssueDraft(j) ? reviseIssuePrompt(problems) : revisePrompt(problems);
      events.emit(eid, CLAUDE, `▶ 검증 지적 반영 시작 (${j.model}/${j.effort}, 작성 세션 이어서)`, prompt);
      const r2 = await agent.run({
        cwd,
        sessionId: sid,
        resume: true,
        allowedTools: issue.analyzeTools,
        readDirs: this.#readDirs(j, refs),
        systemAppend: sys,
        prompt,
        listener,
        stage: 'ANALYZE',
        overrides,
      });
      await this.#guard(refs, eid);
      addCost(j, r2);
      events.emit(
        eid,
        CLAUDE,
        `■ 검증 지적 반영 완료 · ${r2.turns}턴 · ${tokensText(r2)} · ${Math.floor(r2.elapsedMs / 1000)}s${r2.error ? ' · 오류' : ''}`,
        r2.text,
      );
      if (!r2.error && r2.text.trim() !== '') {
        j.verifyState = 'FIXED';
        return r2.text.trim();
      }
    } catch (e) {
      await this.#guard(refs, eid);
      events.emit(eid, ERROR, `검증 지적 반영 실패(원 문서 제공): ${abbreviate(messageOf(e), 200)}`);
    }
    j.verifyState = 'FAIL';
    return document;
  }

  #finish(j: ResearchJob, state: string, result: string | null, error: string | null): void {
    const { jobs, events, notifications } = this.#d;
    const from = j.state; // 대기열에서 닫는 질의는 NEW 에서 바로 끝난다
    j.state = state;
    j.resultMd = result;
    j.lastError = error;
    j.finishedAt = new Date(this.#now());
    jobs.update(j);
    const eid = eventId(j.id);
    if (error !== null) {
      events.emit(eid, ERROR, error);
    }
    events.emit(eid, STATE, `${from} → ${state}`, state);
    const done = state === DONE;
    const aborted = state === ABORTED;
    notifications.add(
      'research',
      done ? 'ok' : aborted ? 'warn' : 'err',
      `리서치 #${j.id} ${done ? '완료' : aborted ? '중단' : '실패'}: ${abbreviate(j.question, 80)}`,
      error,
      `/research#r=${j.rootId}`,
    );
    if (j.notify) {
      this.#notifySelf(j);
    }
  }

  /** 메신저로 접수한 질문의 끝을 자기 대화로 알린다. 알림함에는 `#finish` 가 이미 남겼다. */
  #notifySelf(j: ResearchJob): void {
    if (!this.#channel.enabled()) {
      return;
    }
    const link = `http://localhost:${this.#d.port}/research#r=${j.rootId}`;
    let text: string;
    if (j.state === DONE) {
      const summary = section(j.resultMd, '요약');
      text = `${PFX}#${j.id} 완료: ${abbreviate(j.question, 80)}\n${plain(summary.trim() === '' ? abbreviate(j.resultMd, 600) : summary)}\n전체 문서: ${link}`;
    } else {
      text = `${PFX}#${j.id} ${j.state === ABORTED ? '중단' : '실패'}: ${abbreviate(j.question, 80)}${j.lastError === null ? '' : `\n${j.lastError}`}\n${link}`;
    }
    void Promise.resolve()
      .then(() => this.#channel.send(text))
      // 오류 이름만: 메신저 어댑터의 오류 글에는 자격 증명이 든 주소가 있을 수 있다
      .catch((e: unknown) => log.warn(`질의 알림 전송 실패(무시): ${e instanceof Error ? e.name : typeof e}`));
  }

  /**
   * 세션이 작업 디렉터리(첫 저장소) 밖에서 읽을 폴더: 나머지 저장소의 worktree 와 **스레드의 이 질의까지의 모든** 첨부 폴더. 엔진은 이 밖의
   * 작업 디렉터리 밖을 읽기 도구로 열지 않는다(3.8.2). 후속 질문은 뿌리 세션을 이어 쓰므로 앞 질문의 첨부 경로가 세션 맥락에 남아 있다 —
   * 「그 스크린샷 다시 봐」가 앞 질문의 첨부를 읽을 수 있어야 한다. 지운 첨부(보관 기간이 지난 스레드)는 `readDir` 가 빼고 돌려준다.
   */
  #readDirs(j: ResearchJob, refs: readonly Ref[]): string[] {
    const { jobs, attachments } = this.#d;
    const thread = jobs.findThread(j.rootId).filter((x) => x.id <= j.id);
    const asked = thread.some((x) => x.id === j.id) ? thread : [...thread, j];
    const attach = [...new Set(asked.map((x) => attachments.readDir(x)).filter((d): d is string => d !== null))];
    return [...refs.slice(1).map((r) => resolve(r.dir)), ...attach];
  }

  /** 실행 뒤 참고 worktree 에 변경이 생겼으면 되돌린다(읽기 전용 약속을 어긴 것). */
  async #guard(refs: readonly Ref[], eid: number): Promise<void> {
    for (const r of refs) {
      try {
        const changes = await this.#d.git.referenceChanges(r.dir);
        if (changes.trim() !== '') {
          await this.#d.git.resetReference(r.dir);
          this.#d.events.emit(eid, ERROR, `⚠ 저장소 ${r.path} 에 변경이 생겨 되돌렸습니다(읽기 전용)`, changes);
        }
      } catch (e) {
        log.warn(`질의 참고 저장소 ${r.path} 검사 실패: ${String(e)}`);
      }
    }
  }

  abort(id: number): string {
    const { jobs, agent, events } = this.#d;
    const j = jobs.find(id);
    if (j === null) {
      return `질의를 찾을 수 없습니다: #${id}`;
    }
    if (!isActive(j)) {
      return `#${id} 는 이미 종료된 질의입니다 (${j.state}).`;
    }
    if (j.state === NEW && this.#runningId !== id) {
      this.#finish(j, ABORTED, null, '사용자 중단(대기열)');
      return `#${id} 중단 요청을 접수했습니다.`;
    }
    if (this.#runningId !== id) {
      // RUNNING 인데 이 프로세스가 돌리고 있지 않다(기동 정리 전에 남은 것): 기다릴 실행이 없으니 바로 닫는다
      this.#finish(j, ABORTED, null, '사용자 중단');
      return `#${id} 중단 요청을 접수했습니다.`;
    }
    this.#abortRequested.add(id);
    let killed = j.claudeSessionId !== null && agent.kill(j.claudeSessionId);
    const side = this.#sideSessions.get(id);
    if (side !== undefined) {
      killed = agent.kill(side) || killed;
    }
    if (killed) {
      events.emit(eventId(id), INFO, '중단 요청 — 실행 중인 Claude 프로세스 종료');
    }
    return `#${id} 중단 요청을 접수했습니다.${killed ? ' (실행 중이던 질의를 종료합니다)' : ''}`;
  }

  // ---------------------------------------------------------------- 첨부

  /** 화면이 올린 이미지를 임시 보관하고 이름을 돌려준다(접수 때 그 이름을 함께 보낸다). */
  stageAttachment(data: Uint8Array | null | undefined): string {
    if (!this.enabled) {
      throw new InputError('질의 워크플로우가 비활성 상태입니다.');
    }
    return this.#d.attachments.stage(data);
  }

  attachmentFile(jobId: number, name: string): string | null {
    return this.#d.attachments.file(jobId, name);
  }

  /**
   * 첨부 이미지 정리: 스레드가 끝나고(진행 중인 항목 없음, 마지막 항목의 종료 기준) `RESEARCH_ATTACHMENT_KEEP_DAYS` 일이 지난 질의의
   * 이미지 파일을 지운다. 후속 질문을 하면 기준 시각이 그만큼 밀린다. 질문·결과 문서는 그대로 두고 파일과 첨부 표시만 없앤다.
   * 돌려주는 값: 지운 질의 수.
   */
  sweepAttachments(): number {
    const { config, attachments, jobs } = this.#d;
    const days = config.attachmentKeepDays;
    if (!this.enabled || days <= 0) {
      return 0;
    }
    const cutoff = this.#now() - days * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const id of attachments.jobIds()) {
      try {
        const j = jobs.find(id);
        let expired: boolean;
        if (j === null) {
          expired = attachments.folderTime(id) < cutoff; // 기록이 없는 폴더: 폴더 나이로
        } else {
          const doneAt = jobs.threadDoneAt(j.rootId);
          expired = doneAt !== null && doneAt.getTime() < cutoff;
        }
        if (expired && attachments.delete(id)) {
          removed++;
          if (j !== null) {
            jobs.setAttachments(id, null);
          }
        }
      } catch (e) {
        log.warn(`질의 #${id} 첨부 정리 실패(다음 주기에 다시): ${String(e)}`);
      }
    }
    if (removed > 0) {
      log.info(`리서치 첨부 이미지 정리: ${removed}건(스레드 종료 후 ${days}일 경과)`);
    }
    return removed;
  }

  // ---------------------------------------------------------------- 조회

  overview(limit: number): ResearchOverview {
    const { jobs, agent, usage } = this.#d;
    const roots = jobs.findRoots(Math.max(1, Math.min(limit, 200)));
    const sum = new Map(jobs.summaries(roots.map((r) => r.id)).map((s) => [s.id, s]));
    const threads = roots.map((r) => {
      const s = sum.get(r.id);
      return {
        id: r.id,
        question: r.question,
        projects: projectList(r.projects),
        model: r.model,
        effort: r.effort,
        state: s?.state ?? r.state,
        followups: s?.followups ?? 0,
        verify: r.verify,
        verifyState: r.verifyState,
        kind: r.kind,
        requester: r.requester,
        createdAt: r.createdAt.toISOString(),
        updatedAt: (s?.updatedAt ?? r.updatedAt).toISOString(),
      };
    });
    let running: ResearchOverview['running'];
    if (this.#runningId !== null) {
      const job = jobs.find(this.#runningId);
      const info = job === null ? null : (agent.runInfo(job.claudeSessionId) ?? agent.runInfo(this.#sideSessions.get(job.id) ?? null));
      if (job !== null && info !== null) {
        running = { id: job.id, rootId: job.rootId, model: info.model, effort: info.effort, startedAt: info.startedAt };
      }
    }
    const limited = usage.isLimited();
    return {
      enabled: this.enabled,
      threads,
      runningId: this.#runningId,
      ...(running === undefined ? {} : { running }),
      limited,
      limitUntil: limited ? usage.limitUntilText() : null,
    };
  }

  /** 스레드 상세: 첫 질문과 후속 항목 전부(결과 본문 포함) + 이벤트(모든 항목, id 순). 없으면 null. */
  thread(anyId: number, afterEventId: number, limit: number): ResearchThread | null {
    const { jobs, events } = this.#d;
    const j = jobs.find(anyId);
    if (j === null) {
      return null;
    }
    const items = jobs.findThread(j.rootId);
    const eventIds = items.map((x) => eventId(x.id));
    return { rootId: j.rootId, items: items.map(jobView), eventIds, events: events.eventsIn(eventIds, afterEventId, limit) };
  }

  find(id: number): ResearchJob | null {
    return this.#d.jobs.find(id);
  }

  options(): ResearchOptions {
    const { config, projects } = this.#d;
    const m = this.#d.models();
    return {
      enabled: this.enabled,
      projects: projects.projects(),
      models: [...MODELS],
      efforts: [...EFFORTS],
      defaultModel: config.model ?? m.designModel,
      defaultEffort: config.effort ?? m.designEffort,
      timeoutMin: Math.floor(config.timeoutMs / 60_000),
      maxTurns: config.maxTurns,
      defaultVerify: config.verify,
    };
  }

  // ---------------------------------------------------------------- 메신저

  /** 메신저의 `질문 …` 명령: 접수하고 한 줄 안내를 돌려준다. 읽지 못하면 사용법. */
  async submitFromMessenger(text: string | null | undefined): Promise<string> {
    const allowed = this.#d.projects.projects();
    const parsed = parseMessengerCommand(text, allowed);
    if (parsed === null) {
      return (
        '사용법: 질문 <프로젝트[@브랜치][,프로젝트…]>: <질문>  예) 질문 batch: 스케줄 job 목록을 표로 정리해줘 / 질문 batch@develop: …' +
        (allowed.length === 1 ? "  (대상 프로젝트가 1개면 '프로젝트:' 생략 가능)" : '') +
        `\n대상 프로젝트: [${allowed.join(', ')}]`
      );
    }
    const j = await this.submit({ question: parsed.question, projects: parsed.projects, notify: true, requester: 'messenger' });
    return (
      `#${j.id} 접수 (${projectList(j.projects).join(', ')} · ${j.model}/${j.effort}). ` +
      `소스를 훑어 문서로 정리한 뒤 알려드립니다(보통 5~20분). 진행: http://localhost:${this.#d.port}/research#r=${j.id}`
    );
  }
}

function addCost(j: ResearchJob, r: RunResult): void {
  j.turns += r.turns;
  j.inputTokens += inputTotal(r);
  j.outputTokens += r.outputTokens;
  j.elapsedMs += r.elapsedMs;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
