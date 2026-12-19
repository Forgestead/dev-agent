import { log } from '@forgestead/agent-core/log.ts';

import type { SelfChannel, WaitTarget } from '../issue/notifier.ts';
import { MERGE_WAIT, REVIEW_WAIT } from '../issue/session.ts';
import {
  ARG_BASE,
  ARG_GENERATION,
  ARG_REF,
  ARG_SESSION,
  ARG_SHA,
  ARG_STATE,
  type ChoiceRegistry,
  MENU_TTL_MS,
  WAIT_ABORT,
  WAIT_APPROVE,
  WAIT_DIFF,
  WAIT_FEEDBACK,
  WAIT_MERGE,
  WAIT_MERGE_CANCEL,
  WAIT_MERGE_CONFIRM,
  WAIT_TTL_MS,
  WAIT_VERIFY,
} from '../messenger/choices.ts';
import {
  describe,
  type MessengerService,
  NOTICE_ISSUE,
  NOTICE_RESEARCH,
  NOTICE_SYSTEM,
  NOTICE_WORKSPACE,
} from '../messenger/messenger-service.ts';
import type { Choice } from '../messenger/port.ts';
import type { ResearchChannel } from '../research/service.ts';
import type { WorkspaceChannel } from '../workspace/service.ts';

/**
 * 기능 모듈의 메신저 자리(이슈 `SelfChannel`·질의 `ResearchChannel`·작업 공간 `WorkspaceChannel`·시스템 알림)에 끼우는 구현.
 * 모두 플랫폼이 스스로 보내는 **알림**이라 유형별 끄기(`notifyOn`)를 따르고, 보낼 수 없으면(메신저 없음·Telegram 페어링 전) 보내지 않는다
 * — 보내면 매번 실패해 연동 상태가 down 으로 바뀌고 페어링 안내를 가린다.
 */

type Messenger = Pick<MessengerService, 'canSend' | 'notifyOn' | 'connect' | 'sendToSelf' | 'supportsChoices' | 'sendWithChoices'>;

/**
 * 확인 대기 버튼 줄(설계 확인: 진행·피드백·중단 / 리뷰 확인: 진행·diff·검증 + 피드백·중단 / 병합 대기: 병합·피드백·중단 —
 * GitHub 규칙이 막으면 병합 없이 / 메신저 글 「병합」의 확인 카드: 병합·취소). 버튼을 못 그리면 빈 목록(등록도 하지 않는다).
 */
export function waitRows(messenger: Pick<MessengerService, 'supportsChoices'>, registry: ChoiceRegistry, w: WaitTarget | null): Choice[][] {
  if (w === null || !messenger.supportsChoices()) {
    return [];
  }
  const args = { [ARG_SESSION]: String(w.sessionId), [ARG_STATE]: w.state, [ARG_GENERATION]: String(w.generation), [ARG_REF]: w.ref };
  if (w.confirmMerge === true) {
    // 메신저 글 「병합」의 확인(N1): [병합]의 확인 글과 같은 짝 — 먼저 누른 쪽만, [병합]은 보여 준 head 를 싣는다
    const mergeArgs = { ...args, [ARG_SHA]: w.sha ?? '', [ARG_BASE]: w.base ?? '' };
    const group = registry.newGroup();
    return [
      [
        { id: registry.register(WAIT_MERGE_CONFIRM, mergeArgs, MENU_TTL_MS, true, group), label: '병합' },
        { id: registry.register(WAIT_MERGE_CANCEL, mergeArgs, MENU_TTL_MS, true, group), label: '취소' },
      ],
    ];
  }
  const choice = (kind: string, label: string, once: boolean): Choice => ({ id: registry.register(kind, args, WAIT_TTL_MS, once), label });
  const feedback = choice(WAIT_FEEDBACK, '피드백', false);
  const abort = choice(WAIT_ABORT, '중단', false);
  if (w.state === MERGE_WAIT) {
    if (w.blocked === true) {
      return [[feedback, abort]]; // 봇의 병합 호출이 어차피 거부된다 — 알림 글의 PR 링크로(정한 것 (bi))
    }
    // [병합] 은 확인을 한 번 더 묻는다(확인 글에 보여 준 head 7자·대상 브랜치를 싣는다)
    const mergeArgs = { ...args, [ARG_SHA]: w.sha ?? '', [ARG_BASE]: w.base ?? '' };
    const merge: Choice = { id: registry.register(WAIT_MERGE, mergeArgs, WAIT_TTL_MS, false), label: '병합' };
    return [[merge, feedback, abort]];
  }
  const approve = choice(WAIT_APPROVE, '진행', true); // 병합 대기에는 [진행] 을 등록하지 않는다(쓰지 않는 선택지가 남지 않게)
  if (w.state === REVIEW_WAIT) {
    return [
      [approve, choice(WAIT_DIFF, 'diff', false), choice(WAIT_VERIFY, '검증', false)],
      [feedback, abort],
    ];
  }
  return [[approve, feedback, abort]];
}

/** 이슈 에이전트 알림. 확인 대기 알림(마지막 조각)에는 답변 버튼을 붙인다. */
export function issueChannel(messenger: Messenger, registry: ChoiceRegistry): SelfChannel {
  return {
    enabled: () => messenger.canSend() && messenger.notifyOn(NOTICE_ISSUE),
    async send(text, wait) {
      await messenger.connect();
      const rows = waitRows(messenger, registry, wait);
      if (rows.length === 0 && wait?.confirmMerge === true) {
        // 버튼을 못 그린다: 확인 없이 병합하지 않는다(N1)
        await messenger.sendToSelf(
          `${text}\n이 메신저는 버튼을 쓸 수 없어 여기서는 병합하지 않습니다 — 화면의 「병합」 버튼으로 병합하세요.`,
        );
      } else if (rows.length === 0) {
        await messenger.sendToSelf(text); // 버튼 없음: 보통 전송
      } else {
        await messenger.sendWithChoices(text, rows);
      }
    },
  };
}

/** 질의 알림(메신저로 접수한 질문의 완료). */
export function researchChannel(messenger: Messenger): ResearchChannel {
  return {
    enabled: () => messenger.canSend() && messenger.notifyOn(NOTICE_RESEARCH),
    send: (text) => messenger.sendToSelf(text),
  };
}

/** 작업 공간 알림(메신저로 보낸 요청의 결과·실행 전 확인). */
export function workspaceChannel(messenger: Messenger): WorkspaceChannel {
  return {
    enabled: () => messenger.canSend() && messenger.notifyOn(NOTICE_WORKSPACE),
    send: (text) => messenger.sendToSelf(text),
  };
}

/** 시스템 알림(시작·오류) — `AlertService` 의 `sendSelf`. 기다리지 않고 보낸다(실패는 로그만). */
export function systemSender(messenger: Messenger): (text: string) => void {
  return (text) => {
    if (!messenger.canSend() || !messenger.notifyOn(NOTICE_SYSTEM)) {
      return;
    }
    // Java AlertService 처럼 연결을 확인한 뒤 보낸다(연결이 있어야 보낼 수 있는 어댑터도 있다)
    messenger
      .connect()
      .then(() => messenger.sendToSelf(text))
      .catch((e: unknown) => log.warn(`시스템 알림 전송 실패: ${describe(e)}`));
  };
}
