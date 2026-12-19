import { log } from '@forgestead/agent-core/log.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import type { IssueAgentService } from '../issue/agent-service.ts';
import type { Issue } from '../issue/github-client.ts';
import { shortSha } from '../issue/texts.ts';
import {
  ARG_BASE,
  ARG_GENERATION,
  ARG_MESSAGE,
  ARG_NUMBER,
  ARG_PROJECT,
  ARG_REF,
  ARG_SESSION,
  ARG_SHA,
  ARG_STATE,
  ASK_PROJECT,
  type ChoiceEntry,
  type ChoiceRegistry,
  INPUT_ASK,
  INPUT_FEEDBACK,
  INPUT_TTL_MS,
  ISSUE_PICK,
  ISSUE_REPO,
  MENU_TTL_MS,
  REMOVE_CANCEL,
  REMOVE_CONFIRM,
  REMOVE_PICK,
  WAIT_ABORT,
  WAIT_ABORT_CANCEL,
  WAIT_ABORT_CONFIRM,
  WAIT_APPROVE,
  WAIT_DIFF,
  WAIT_FEEDBACK,
  WAIT_MERGE,
  WAIT_MERGE_CANCEL,
  WAIT_MERGE_CONFIRM,
  WAIT_VERIFY,
} from '../messenger/choices.ts';
import { describe, type MessengerService } from '../messenger/messenger-service.ts';
import type { Choice, IncomingMessage } from '../messenger/port.ts';
import type { ResearchService } from '../research/service.ts';
import { FAILURE, ISSUE_PREFIX, RESEARCH_PREFIX } from './command-router.ts';

export const EXPIRED = '이 버튼은 만료됐습니다(재시작했거나 시간이 지남). 명령으로 다시 해 주세요 — /help';
export const ALREADY = '이미 처리한 버튼입니다';
export const INPUT_EXPIRED = '입력 시간이 지났습니다 — 다시 골라 주세요';
export const CANCELED = '취소했습니다.';
export const ISSUE_PICK_LIMIT = 10;
export const LABEL_MAX = 32;

/** 제어·서식·줄/문단 구분 문자와 짝 없는 서로게이트를 뺀다(코드 포인트 단위). */
function stripInvisible(s: string): string {
  return [...s].filter((ch) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(ch)).join('');
}

/** `#12 제목` — 제목의 제어·서식 문자를 빼고, 32자(코드 포인트)를 넘으면 줄인다. */
export function issueLabel(is: Pick<Issue, 'iid' | 'title'>): string {
  const title = stripInvisible(is.title ?? '').trim();
  const label = title === '' ? `#${is.iid}` : `#${is.iid} ${title}`;
  const points = [...label];
  return points.length <= LABEL_MAX ? label : `${points.slice(0, LABEL_MAX - 1).join('')}…`;
}

export function staleText(e: ChoiceEntry, currentState: string): string {
  return `지난 확인 버튼입니다 — ${e.args[ARG_REF]}는 지금 ${currentState}. 최신 알림의 버튼을 쓰세요`;
}

export interface ChoiceRouterDeps {
  readonly messenger: Pick<MessengerService, 'sendWithChoices' | 'promptSelf' | 'clearChoices'>;
  readonly registry: ChoiceRegistry;
  readonly issues: Pick<IssueAgentService, 'command' | 'replyFromChoice' | 'staleWaitState' | 'openIssuesForPick'>;
  readonly research: Pick<ResearchService, 'submitFromMessenger'>;
}

/**
 * 버튼 눌림·답장 입력 처리(Java `MessengerChoiceRouter` 와 같은 글). 수신 루프가 `choiceId` 가 있는 글을 넘긴다.
 * 등록부에서 id 의 뜻을 찾아(모름·만료·이미 씀이면 안내) 동작 종류별로 실행한다. 확인 대기 답변은 이슈 에이전트의 `replyFromChoice`
 * (기존 답변 경로)로만 보낸다. 로그에는 동작 종류만 남긴다(버튼 id·글자·답장 글·이슈 제목 금지). 사용자가 누른 것에 대한 답이므로
 * 알림 유형 끄기 대상이 아니다(항상 전송).
 */
export class ChoiceRouter {
  readonly #d: ChoiceRouterDeps;

  constructor(deps: ChoiceRouterDeps) {
    this.#d = deps;
  }

  /** 선택지 글 하나를 처리한다. 실패는 밖으로 새지 않고 일반 오류 안내로 답한다. */
  async handle(m: IncomingMessage): Promise<void> {
    const reply = m.body.trim() !== '';
    let kind = '?';
    try {
      if (reply) {
        kind = 'input';
        await this.#input(m);
      } else {
        kind = await this.#press(m);
      }
    } catch (e) {
      log.warn(`선택지 처리 실패(choice=${kind}): ${describe(e)}`);
      await this.#quietly(() => this.#say(FAILURE));
    }
  }

  // ---- 답장 입력

  async #input(m: IncomingMessage): Promise<void> {
    const body = m.body.trim();
    if (body.startsWith('/')) {
      // 어댑터가 바꾸지 않은 원문 — 명령 라우터로 넘기지 않고 입력도 소모하지 않는다
      return;
    }
    const found = this.#d.registry.claim(m.choiceId);
    if (found.status === 'UNKNOWN' || found.status === 'EXPIRED') {
      log.info('choice=input.expired');
      await this.#say(INPUT_EXPIRED);
    } else if (found.status === 'USED') {
      await this.#say(ALREADY);
    } else {
      const e = found.entry!;
      log.info(`choice=${e.kind}`);
      if (e.kind === INPUT_ASK) {
        await this.#submitQuestion(e.args[ARG_PROJECT]!, body);
      } else if (e.kind === INPUT_FEEDBACK) {
        await this.#sendReply(e, `피드백: ${body}`, null, false);
      } else {
        await this.#say(EXPIRED);
      }
    }
  }

  async #submitQuestion(project: string, body: string): Promise<void> {
    let result: string;
    try {
      result = await this.#d.research.submitFromMessenger(`${project}: ${body}`);
    } catch (e) {
      if (!(e instanceof InputError)) {
        throw e;
      }
      result = e.message; // 사용법 오류는 사용자에게 보여 주는 글이다
    }
    await this.#say(RESEARCH_PREFIX + result);
  }

  // ---- 버튼 눌림

  /** @returns 로그용 동작 종류 */
  async #press(m: IncomingMessage): Promise<string> {
    const found = this.#d.registry.claim(m.choiceId);
    if (found.status === 'UNKNOWN' || found.status === 'EXPIRED') {
      log.info('choice=expired');
      await this.#say(EXPIRED);
      await this.#clear(m.id);
      return 'expired';
    }
    if (found.status === 'USED') {
      log.info('choice=used');
      await this.#say(ALREADY);
      return 'used';
    }
    const e = found.entry!;
    log.info(`choice=${e.kind}`);
    await this.#runPress(e, m.id);
    return e.kind;
  }

  async #runPress(e: ChoiceEntry, msgId: string): Promise<void> {
    if (e.kind.startsWith('wait.')) {
      await this.#waitPress(e, msgId);
      return;
    }
    switch (e.kind) {
      case ASK_PROJECT:
        await this.#askQuestionInput(e, msgId);
        return;
      case ISSUE_REPO:
        await this.#listIssues(e, msgId);
        return;
      case ISSUE_PICK:
        await this.#clear(msgId);
        await this.#say(ISSUE_PREFIX + (await this.#d.issues.command(`${e.args[ARG_PROJECT]}#${e.args[ARG_NUMBER]}`)));
        return;
      case REMOVE_PICK:
        await this.#confirmRemove(e, msgId);
        return;
      case REMOVE_CONFIRM:
        await this.#clear(msgId);
        await this.#say(ISSUE_PREFIX + (await this.#d.issues.command(`프로젝트 삭제 ${e.args[ARG_PROJECT]}`)));
        return;
      case REMOVE_CANCEL:
        await this.#cancel(msgId);
        return;
      default:
        await this.#say(EXPIRED);
        await this.#clear(msgId);
    }
  }

  // ① 질문
  async #askQuestionInput(e: ChoiceEntry, msgId: string): Promise<void> {
    const project = e.args[ARG_PROJECT]!;
    await this.#clear(msgId);
    const inputId = this.#d.registry.register(INPUT_ASK, { [ARG_PROJECT]: project }, INPUT_TTL_MS, true);
    await this.#d.messenger.promptSelf(`「${project}」 질문을 입력하세요 — 이 글에 답장으로, 10분 안에`, inputId);
  }

  // ② 이슈
  async #listIssues(e: ChoiceEntry, msgId: string): Promise<void> {
    const project = e.args[ARG_PROJECT]!;
    await this.#clear(msgId);
    let open: Issue[];
    try {
      open = await this.#d.issues.openIssuesForPick(project, ISSUE_PICK_LIMIT);
    } catch (err) {
      log.warn(`열린 이슈 조회 실패: ${describe(err)}`);
      await this.#say(`${ISSUE_PREFIX}「${project}」 열린 이슈를 가져오지 못했습니다.`);
      return;
    }
    if (open.length === 0) {
      await this.#say(`${ISSUE_PREFIX}「${project}」 열린 이슈가 없습니다.`);
      return;
    }
    const rows: Choice[][] = open.map((is) => [
      {
        id: this.#d.registry.register(ISSUE_PICK, { [ARG_PROJECT]: project, [ARG_NUMBER]: String(is.iid) }, MENU_TTL_MS, true),
        label: issueLabel(is),
      },
    ]);
    await this.#d.messenger.sendWithChoices(
      `${ISSUE_PREFIX}${project} 열린 이슈 — 시작할 이슈를 고르세요. (직접: 이슈 ${project}#번호)`,
      rows,
    );
  }

  // ③ 프로젝트 빼기
  async #confirmRemove(e: ChoiceEntry, msgId: string): Promise<void> {
    const project = e.args[ARG_PROJECT]!;
    await this.#clear(msgId);
    const args = { [ARG_PROJECT]: project };
    const group = this.#d.registry.newGroup(); // [빼기]/[취소] 중 먼저 누른 쪽만 처리
    const yes = this.#d.registry.register(REMOVE_CONFIRM, args, MENU_TTL_MS, true, group);
    const no = this.#d.registry.register(REMOVE_CANCEL, args, MENU_TTL_MS, true, group);
    await this.#d.messenger.sendWithChoices(`${ISSUE_PREFIX}「${project}」를 대상에서 뺄까요?`, [
      [
        { id: yes, label: '빼기' },
        { id: no, label: '취소' },
      ],
    ]);
  }

  async #cancel(msgId: string): Promise<void> {
    await this.#clear(msgId);
    await this.#say(CANCELED);
  }

  // ④ 확인 대기 답변
  async #waitPress(e: ChoiceEntry, msgId: string): Promise<void> {
    switch (e.kind) {
      case WAIT_APPROVE:
        await this.#sendReply(e, '진행', msgId, true); // 처리하면 그 알림의 버튼 줄을 지운다
        return;
      case WAIT_DIFF:
        await this.#sendReply(e, 'diff', msgId, false);
        return;
      case WAIT_VERIFY:
        await this.#sendReply(e, '검증', msgId, false);
        return;
      case WAIT_FEEDBACK:
        await this.#askFeedbackInput(e, msgId);
        return;
      case WAIT_ABORT:
        await this.#askAbortConfirm(e, msgId);
        return;
      case WAIT_ABORT_CONFIRM:
        await this.#confirmAbort(e, msgId);
        return;
      case WAIT_ABORT_CANCEL:
        await this.#cancel(msgId);
        return;
      case WAIT_MERGE:
        await this.#askMergeConfirm(e, msgId);
        return;
      case WAIT_MERGE_CONFIRM:
        await this.#confirmMerge(e, msgId);
        return;
      case WAIT_MERGE_CANCEL:
        await this.#cancel(msgId);
        return;
      default:
        await this.#say(EXPIRED);
        await this.#clear(msgId);
    }
  }

  /**
   * 그 세션·그 대기 세대에 답을 보낸다. 지난 버튼이면 안내 + 눌린 글의 버튼 줄 지우기.
   * @param msgId 눌린 버튼이 달린 글 id(답장 입력이면 null)
   * @param clearIfApplied 전달했을 때도 그 글의 버튼 줄을 지울지([진행])
   */
  async #sendReply(e: ChoiceEntry, reply: string, msgId: string | null, clearIfApplied: boolean): Promise<void> {
    const stale = this.#d.issues.replyFromChoice(sessionOf(e), e.args[ARG_STATE]!, generationOf(e), reply);
    if (stale !== null) {
      await this.#say(staleText(e, stale));
      await this.#clear(msgId);
    } else if (clearIfApplied) {
      await this.#clear(msgId);
    }
  }

  async #askFeedbackInput(e: ChoiceEntry, msgId: string): Promise<void> {
    const stale = this.#staleOf(e);
    if (stale !== null) {
      await this.#say(staleText(e, stale));
      await this.#clear(msgId);
      return;
    }
    const inputId = this.#d.registry.register(INPUT_FEEDBACK, e.args, INPUT_TTL_MS, true);
    await this.#d.messenger.promptSelf(`「${e.args[ARG_REF]}」 피드백을 입력하세요 — 이 글에 답장으로, 10분 안에`, inputId);
  }

  async #askAbortConfirm(e: ChoiceEntry, msgId: string): Promise<void> {
    const stale = this.#staleOf(e);
    if (stale !== null) {
      await this.#say(staleText(e, stale));
      await this.#clear(msgId);
      return;
    }
    const args = { ...e.args, [ARG_MESSAGE]: msgId }; // 확인한 뒤 원래 알림의 버튼 줄도 지운다
    const group = this.#d.registry.newGroup(); // [중단]/[취소] 중 먼저 누른 쪽만 처리
    const yes = this.#d.registry.register(WAIT_ABORT_CONFIRM, args, MENU_TTL_MS, true, group);
    const no = this.#d.registry.register(WAIT_ABORT_CANCEL, args, MENU_TTL_MS, true, group);
    await this.#d.messenger.sendWithChoices(`${ISSUE_PREFIX}「${e.args[ARG_REF]}」를 중단할까요?`, [
      [
        { id: yes, label: '중단' },
        { id: no, label: '취소' },
      ],
    ]);
  }

  async #askMergeConfirm(e: ChoiceEntry, msgId: string): Promise<void> {
    const stale = this.#staleOf(e);
    if (stale !== null) {
      await this.#say(staleText(e, stale));
      await this.#clear(msgId);
      return;
    }
    const args = { ...e.args, [ARG_MESSAGE]: msgId }; // 확인한 뒤 원래 알림의 버튼 줄도 지운다
    const group = this.#d.registry.newGroup(); // [병합]/[취소] 중 먼저 누른 쪽만 처리
    const yes = this.#d.registry.register(WAIT_MERGE_CONFIRM, args, MENU_TTL_MS, true, group);
    const no = this.#d.registry.register(WAIT_MERGE_CANCEL, args, MENU_TTL_MS, true, group);
    await this.#d.messenger.sendWithChoices(
      `${ISSUE_PREFIX}「${e.args[ARG_REF]}」 ${shortSha(e.args[ARG_SHA])} 를 ${e.args[ARG_BASE] ?? ''} 에 병합할까요?`,
      [
        [
          { id: yes, label: '병합' },
          { id: no, label: '취소' },
        ],
      ],
    );
  }

  /**
   * 확인한 병합: 그 대기 세대 그대로일 때만 「병합」을 보낸다(다른 커밋이 들어오면 대기 세대가 오른다, 정한 것 (h)·(k)).
   * 보여 준 head 도 실어 보낸다 — 서비스가 지금 head 와 한 번 더 비교한다(N1). 병합 대기 알림의 [병합]·메신저 글 「병합」의 확인 카드가 여기로 온다.
   */
  async #confirmMerge(e: ChoiceEntry, confirmMsgId: string): Promise<void> {
    const stale = this.#d.issues.replyFromChoice(sessionOf(e), e.args[ARG_STATE]!, generationOf(e), '병합', e.args[ARG_SHA] ?? '');
    if (stale !== null) {
      await this.#say(staleText(e, stale));
    }
    await this.#clear(confirmMsgId);
    const original = e.args[ARG_MESSAGE];
    if (original !== undefined && original !== '') {
      await this.#clear(original);
    }
  }

  async #confirmAbort(e: ChoiceEntry, confirmMsgId: string): Promise<void> {
    const stale = this.#d.issues.replyFromChoice(sessionOf(e), e.args[ARG_STATE]!, generationOf(e), '중단');
    if (stale !== null) {
      await this.#say(staleText(e, stale));
    }
    await this.#clear(confirmMsgId); // 확인 글(지난 버튼이어도 버튼 줄은 한 번만 지운다)
    const original = e.args[ARG_MESSAGE];
    if (original !== undefined && original !== '') {
      await this.#clear(original); // 원래 알림
    }
  }

  #staleOf(e: ChoiceEntry): string | null {
    return this.#d.issues.staleWaitState(sessionOf(e), e.args[ARG_STATE]!, generationOf(e));
  }

  // ---- 전송

  /** 버튼 없는 답(본문을 로그에 남기지 않는 전송). */
  #say(text: string): Promise<void> {
    return this.#d.messenger.sendWithChoices(text, []);
  }

  async #clear(messageId: string | null | undefined): Promise<void> {
    if (messageId == null || messageId === '') {
      return;
    }
    await this.#quietly(() => this.#d.messenger.clearChoices(messageId));
  }

  async #quietly(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      log.warn(`선택지 후처리 실패: ${describe(e)}`);
    }
  }
}

function sessionOf(e: ChoiceEntry): number {
  return Number(e.args[ARG_SESSION]);
}

function generationOf(e: ChoiceEntry): number {
  return Number(e.args[ARG_GENERATION]);
}
