import { log } from '@forgestead/agent-core/log.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import type { IssueAgentService } from '../issue/agent-service.ts';
import { ARG_PROJECT, ASK_PROJECT, type ChoiceRegistry, ISSUE_REPO, MENU_TTL_MS, REMOVE_PICK } from '../messenger/choices.ts';
import { describe, type MessengerService } from '../messenger/messenger-service.ts';
import type { Choice } from '../messenger/port.ts';
import type { ResearchService } from '../research/service.ts';
import type { WorkspaceService } from '../workspace/service.ts';
import { PFX as WORK_PREFIX } from '../workspace/workspace.ts';

export const ISSUE_PREFIX = '[이슈] ';
export const RESEARCH_PREFIX = '[질의] ';
const CMD_ISSUE = '이슈';
const CMD_QUESTION = '질문';
const CMD_QUESTION_ALIAS = '질의';
const CMD_WORK = '작업';
const CMD_WORK_NEW = '새작업';

export const GUIDE = `[안내] 쓸 수 있는 명령입니다.
• 이슈 스캔 · 이슈 상태 · 이슈 목록 · 이슈 owner/repo#12 — 이슈 에이전트
• 이슈 중단 [repo#n] — 작업 중·대기열 이슈 세션 멈춤
• 질문 <저장소>: <질문> — 소스를 훑어 문서로 답하는 리서치 접수
• 작업 <작업 공간>: <요청> · 새작업 … · 작업 상태 · 작업 허용 / 거부 <이유> · 작업 중단 — 작업 공간
• (확인 대기 중일 때) 진행 · 중단 · diff · 상태 · 피드백: … — 대기가 2건 이상이면 앞에 repo#n`;
export const FAILURE = '명령을 처리하지 못했습니다. 로그를 확인해 주세요.';
export const REMOVE_PICK_GUIDE = `${ISSUE_PREFIX}뺄 프로젝트를 고르세요. (직접: 이슈 프로젝트 삭제 owner/repo)`;

const FIRST_WORD = /^(\S+)(?:\s+([\s\S]*))?$/;
/** 「이슈 프로젝트 삭제」(대상 없음). */
const REMOVE_PROJECT_NO_ARG = /^프로젝트\s+(삭제|제거|remove)$/i;

export const MAX_MENU_PROJECTS = 20;
const PER_ROW = 2;

/**
 * 인자 없는 명령(질문·이슈·이슈 프로젝트 삭제)에 붙이는 대상 프로젝트 고르기 메뉴(Java `MessengerMenus`).
 * 메신저가 버튼을 못 그리거나 대상 프로젝트가 없으면 아무것도 보내지 않고 false — 부르는 쪽이 글만 보낸다.
 */
export class MessengerMenus {
  readonly #messenger: Pick<MessengerService, 'supportsChoices' | 'sendWithChoices'>;
  readonly #registry: ChoiceRegistry;
  readonly #projects: () => readonly string[];

  constructor(
    messenger: Pick<MessengerService, 'supportsChoices' | 'sendWithChoices'>,
    registry: ChoiceRegistry,
    projects: () => readonly string[],
  ) {
    this.#messenger = messenger;
    this.#registry = registry;
    this.#projects = projects;
  }

  /** 글 + 대상 프로젝트 버튼(최대 20개, 한 줄에 2개). 보냈으면 true. */
  async sendWithProjects(text: string, kind: string): Promise<boolean> {
    if (!this.#messenger.supportsChoices()) {
      return false;
    }
    const projects = this.#projects();
    if (projects.length === 0) {
      return false;
    }
    const rows: Choice[][] = [];
    let row: Choice[] = [];
    for (const project of projects.slice(0, MAX_MENU_PROJECTS)) {
      row.push({ id: this.#registry.register(kind, { [ARG_PROJECT]: project }, MENU_TTL_MS, true), label: project });
      if (row.length === PER_ROW) {
        rows.push(row);
        row = [];
      }
    }
    if (row.length > 0) {
      rows.push(row);
    }
    await this.#messenger.sendWithChoices(text, rows);
    return true;
  }
}

export interface CommandRouterDeps {
  readonly messenger: Pick<MessengerService, 'sendToSelf'>;
  readonly issues: Pick<IssueAgentService, 'command' | 'deliverReply'>;
  readonly research: Pick<ResearchService, 'submitFromMessenger'>;
  readonly workspaces: Pick<WorkspaceService, 'messengerCommand'>;
  /** null 이면 고르기 버튼 없이 글만. */
  readonly menus: MessengerMenus | null;
}

/**
 * 자기 대화로 온 글을 첫 단어로 나누는 명령 라우터(Java `MessengerCommandRouter` 와 같은 글).
 * - `이슈 …` → 이슈 에이전트 명령, 답은 `[이슈]` 접두어로
 * - `질문 …`·`질의 …` → 리서치 접수, 답은 `[질의]`
 * - `작업 …`·`새작업 …` → 작업 공간(요청·상태·허용/거부·중단), 답은 `[작업]`
 * - 그 밖 → 확인 대기 답변 후보. 대기 세션이 없으면 명령 안내
 * 사용자가 보낸 명령의 답은 알림이 아니므로 항상 보낸다(알림 유형 끄기 대상 아님). 알 수 없는 글에 모델이 답하는 일은 없다.
 */
export class CommandRouter {
  readonly #d: CommandRouterDeps;

  constructor(deps: CommandRouterDeps) {
    this.#d = deps;
  }

  /** 자기 대화의 글 하나를 처리한다. 처리 실패는 밖으로 새지 않고 일반 오류 안내로 답한다. */
  async route(text: string | null | undefined): Promise<void> {
    const body = (text ?? '').trim();
    if (body === '') {
      return;
    }
    const m = FIRST_WORD.exec(body);
    const word = m?.[1] ?? body;
    const rest = (m?.[2] ?? '').trim();
    try {
      switch (word) {
        case CMD_ISSUE:
          await this.#issue(rest);
          break;
        case CMD_QUESTION:
        case CMD_QUESTION_ALIAS:
          await this.#question(rest);
          break;
        case CMD_WORK:
        case CMD_WORK_NEW:
          await this.#work(rest, word === CMD_WORK_NEW);
          break;
        default:
          await this.#reply(body);
      }
    } catch (e) {
      // 글 내용은 남기지 않는다: 분류(명령 단어면 그 단어, 아니면 기타)·길이·오류 이름만
      log.warn(`메신저 명령 처리 실패(분류 ${kindOf(word)}, 길이 ${body.length}): ${describe(e)}`);
      await this.#sendQuietly(FAILURE);
    }
  }

  /** 인자 없는 `이슈`·`이슈 프로젝트 삭제` 는 대상 프로젝트 고르기 버튼을 붙인다. 못 붙이면 글만. */
  async #issue(rest: string): Promise<void> {
    const { menus, issues, messenger } = this.#d;
    if (
      menus !== null &&
      REMOVE_PROJECT_NO_ARG.test(rest.replace(/\s+/g, ' ')) &&
      (await menus.sendWithProjects(REMOVE_PICK_GUIDE, REMOVE_PICK))
    ) {
      return;
    }
    const text = ISSUE_PREFIX + (await issues.command(rest));
    if (menus === null || rest !== '' || !(await menus.sendWithProjects(text, ISSUE_REPO))) {
      await messenger.sendToSelf(text);
    }
  }

  /** 인자 없는 `질문` 은 사용법 글에 대상 프로젝트 고르기 버튼을 붙인다. */
  async #question(rest: string): Promise<void> {
    const { menus, messenger } = this.#d;
    const text = RESEARCH_PREFIX + (await this.#submitResearch(rest));
    if (menus === null || rest !== '' || !(await menus.sendWithProjects(text, ASK_PROJECT))) {
      await messenger.sendToSelf(text);
    }
  }

  async #submitResearch(rest: string): Promise<string> {
    try {
      return await this.#d.research.submitFromMessenger(rest);
    } catch (e) {
      if (e instanceof InputError) {
        return e.message; // 사용법 오류는 사용자에게 보여 주는 글이다
      }
      throw e;
    }
  }

  /** 작업 공간 명령: 접수·상태·허용/거부·중단. 결과와 실행 전 확인은 작업 공간이 알림(`workspace` 유형)으로 보낸다. */
  async #work(rest: string, fresh: boolean): Promise<void> {
    let reply: string;
    try {
      reply = this.#d.workspaces.messengerCommand(rest, fresh);
    } catch (e) {
      if (!(e instanceof InputError)) {
        throw e;
      }
      reply = e.message;
    }
    await this.#d.messenger.sendToSelf(WORK_PREFIX + reply);
  }

  async #reply(body: string): Promise<void> {
    if (this.#d.issues.deliverReply(body) === 'NO_WAITING') {
      await this.#d.messenger.sendToSelf(GUIDE);
    }
  }

  async #sendQuietly(text: string): Promise<void> {
    try {
      await this.#d.messenger.sendToSelf(text);
    } catch (e) {
      log.warn(`메신저 오류 안내 전송 실패: ${describe(e)}`);
    }
  }
}

function kindOf(word: string): string {
  return [CMD_ISSUE, CMD_QUESTION, CMD_QUESTION_ALIAS, CMD_WORK, CMD_WORK_NEW].includes(word) ? word : '기타';
}
