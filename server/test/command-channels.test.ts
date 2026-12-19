import { afterEach, describe, expect, test } from 'bun:test';

import { researchChannel, systemSender, waitRows, workspaceChannel } from '../src/command/channels.ts';
import {
  ChoiceRegistry,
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
} from '../src/messenger/choices.ts';
import { NOTICE_ISSUE, NOTICE_RESEARCH, NOTICE_SYSTEM, NOTICE_WORKSPACE, NOTIFY_OFF_KEY } from '../src/messenger/messenger-service.ts';
import type { Choice } from '../src/messenger/port.ts';
import { ChoiceFakePort, FakeMessengerPort, type MessengerHarness, messengerHarness } from './support/messenger-harness.ts';

/**
 * 기능 모듈의 메신저 자리(`channels.ts`). 이슈 확인 대기 버튼 줄은 Java 에서 `IssueNotifier.waitRows` 였고 그 시험은
 * `MessengerChoiceRouterTest`(tc035_4·tc035_9·tc035_11)와 `MessengerCommandRouterTest`(알림 끔) 안에 있었다 — 여기로 옮겼다.
 * 이슈 알림은 진짜 `IssueNotifier` 에 `issueChannel` 을 꽂아 돌린다(전송은 뒤에서 차례로 — `flush` 로 기다린다).
 */

const DESIGN = 'DESIGN_WAIT';
const REVIEW = 'REVIEW_WAIT';
const WAIT = { sessionId: 7, ref: 'acme/shop#7', state: DESIGN, generation: 3 };
/** 메신저 글 「병합」의 확인 카드(N1). */
const CARD = {
  sessionId: 1,
  ref: 'acme/shop#1',
  state: 'MERGE_WAIT',
  generation: 3,
  sha: 'c'.repeat(40),
  base: 'develop',
  confirmMerge: true,
};

let h: MessengerHarness;
afterEach(() => h?.close());

function labels(rows: readonly (readonly Choice[])[]): string[][] {
  return rows.map((r) => r.map((c) => c.label));
}

describe('확인 대기 버튼 줄(waitRows)', () => {
  test('설계 확인은 [진행·피드백·중단], 리뷰 확인은 [진행·diff·검증] + [피드백·중단] — 글은 그대로(tc035_4)', async () => {
    h = messengerHarness();
    await h.sendWait('[이슈] 확인해 주세요', WAIT);
    const design = h.port.choiceSends.at(-1)!;
    expect(design.text).toBe('[이슈] 확인해 주세요'); // 글은 지금과 같다
    expect(labels(design.rows)).toEqual([['진행', '피드백', '중단']]);

    await h.sendWait('[이슈] 확인해 주세요', { ...WAIT, state: REVIEW, generation: 4 });
    const review = h.port.choiceSends.at(-1)!;
    expect(labels(review.rows)).toEqual([
      ['진행', 'diff', '검증'],
      ['피드백', '중단'],
    ]);
    expect(h.box).toHaveLength(2); // 알림함에는 그대로
    expect(h.port.sent).toEqual([]);
  });

  test('버튼의 뜻: 세션·상태·세대·참조를 싣고, 72시간 살며, [진행]만 한 번만 쓴다', () => {
    const clock = { now: 5_000 };
    const registry = new ChoiceRegistry(() => clock.now);
    const port = new ChoiceFakePort();
    const rows = waitRows({ supportsChoices: () => port.supportsChoices() }, registry, { ...WAIT, state: REVIEW, generation: 4 });

    const entries = rows.flat().map((c) => registry.peek(c.id).entry!);
    expect(entries.map((e) => e.kind)).toEqual([WAIT_APPROVE, WAIT_DIFF, WAIT_VERIFY, WAIT_FEEDBACK, WAIT_ABORT]);
    for (const e of entries) {
      expect(e.args).toEqual({ session: '7', state: REVIEW, generation: '4', ref: 'acme/shop#7' });
      expect(e.expiresAt).toBe(5_000 + WAIT_TTL_MS);
      expect(e.once).toBe(e.kind === WAIT_APPROVE);
    }
  });

  test('병합 대기: [병합] [피드백] [중단], 병합 버튼은 보여 준 head·대상 브랜치를 싣고, 규칙이 막으면 병합 버튼 없음', () => {
    const registry = new ChoiceRegistry();
    const merge = { sessionId: 1, ref: 'acme/shop#1', state: 'MERGE_WAIT', generation: 3, sha: 'c'.repeat(40), base: 'develop' };
    const rows = waitRows({ supportsChoices: () => true }, registry, merge);
    expect(labels(rows)).toEqual([['병합', '피드백', '중단']]);
    const entries = rows.flat().map((c) => registry.peek(c.id).entry!);
    expect(entries.map((e) => e.kind)).toEqual([WAIT_MERGE, WAIT_FEEDBACK, WAIT_ABORT]);
    expect(entries[0]!.args).toEqual({
      session: '1',
      state: 'MERGE_WAIT',
      generation: '3',
      ref: 'acme/shop#1',
      sha: 'c'.repeat(40),
      base: 'develop',
    });
    expect(entries[0]!.once).toBe(false); // 확인 글에서 한 번 더 묻는다
    expect(entries[1]!.args).toEqual({ session: '1', state: 'MERGE_WAIT', generation: '3', ref: 'acme/shop#1' });
    expect(registry.size()).toBe(3); // [진행] 을 등록하지 않는다

    const blocked = new ChoiceRegistry();
    expect(labels(waitRows({ supportsChoices: () => true }, blocked, { ...merge, blocked: true }))).toEqual([['피드백', '중단']]);
    expect(blocked.size()).toBe(2);
  });

  test('메신저 글 「병합」의 확인 카드: [병합][취소] 둘, 보여 준 head·대상 브랜치를 싣고 한 번만 — 알림함에는 남기지 않는다(N1)', async () => {
    h = messengerHarness();
    h.notifier.sendConfirm('[이슈] 「acme/shop#1」 ccccccc 를 develop 에 병합할까요?', CARD);
    await h.notifier.flush();
    const sent = h.port.choiceSends.at(-1)!;
    expect(sent.text).toBe('[이슈] 「acme/shop#1」 ccccccc 를 develop 에 병합할까요?');
    expect(labels(sent.rows)).toEqual([['병합', '취소']]);
    const entries = sent.rows.flat().map((c) => h.registry.peek(c.id).entry!);
    expect(entries.map((e) => e.kind)).toEqual([WAIT_MERGE_CONFIRM, WAIT_MERGE_CANCEL]);
    for (const e of entries) {
      expect(e.args).toEqual({
        session: '1',
        state: 'MERGE_WAIT',
        generation: '3',
        ref: 'acme/shop#1',
        sha: 'c'.repeat(40),
        base: 'develop',
      });
      expect(e.once).toBe(true);
      expect(e.expiresAt).toBe(h.now + MENU_TTL_MS);
    }
    expect(h.box).toEqual([]);
  });

  test('버튼을 못 그리는 메신저면 확인 카드 대신 「화면에서 병합하세요」 — 등록하지 않는다(N1)', async () => {
    h = messengerHarness({ port: new FakeMessengerPort() });
    h.notifier.sendConfirm('[이슈] 「acme/shop#1」 ccccccc 를 develop 에 병합할까요?', CARD);
    await h.notifier.flush();
    expect(h.port.sent).toEqual([
      '[이슈] 「acme/shop#1」 ccccccc 를 develop 에 병합할까요?\n이 메신저는 버튼을 쓸 수 없어 여기서는 병합하지 않습니다 — 화면의 「병합」 버튼으로 병합하세요.',
    ]);
    expect(h.registry.size()).toBe(0);
    expect(h.box).toEqual([]);
  });

  test('대기 알림이 아니거나 버튼을 못 그리면 빈 줄이고 등록도 하지 않는다', () => {
    const registry = new ChoiceRegistry();
    expect(waitRows({ supportsChoices: () => true }, registry, null)).toEqual([]);
    expect(waitRows({ supportsChoices: () => false }, registry, WAIT)).toEqual([]);
    expect(registry.size()).toBe(0);
  });

  test('이슈 알림을 끄면 글도 버튼도 보내지 않고 등록도 하지 않지만 알림함에는 남는다(tc035_9)', async () => {
    h = messengerHarness();
    h.settings.set(NOTIFY_OFF_KEY, NOTICE_ISSUE);

    await h.sendWait('[이슈] 확인해 주세요', WAIT);

    expect(h.port.choiceCalls()).toBe(0);
    expect(h.port.sent).toEqual([]);
    expect(h.registry.size()).toBe(0);
    expect(h.box).toEqual(['[이슈] 확인해 주세요']);
  });

  test('이슈 알림을 끄면 보통 알림도 메신저로 가지 않고 알림함에만 남는다(Java 명령 라우터 시험)', async () => {
    h = messengerHarness({ port: new FakeMessengerPort(), menus: false });
    h.settings.set(NOTIFY_OFF_KEY, NOTICE_ISSUE);

    h.notifier.sendSelf('[이슈] 확인 대기');
    await h.notifier.flush();

    expect(h.box).toEqual(['[이슈] 확인 대기']);
    expect(h.port.sent).toEqual([]);
  });

  test('긴 알림은 나눠 보내고 버튼은 마지막 조각에만 — 등록도 마지막 조각 몫만(tc035_11)', async () => {
    h = messengerHarness();
    const text = `${'긴 줄입니다 '.repeat(30)}\n`.repeat(8); // 500자 분할 상한을 넘는다

    await h.sendWait(text, { ...WAIT, state: REVIEW, generation: 4 });

    expect(h.port.sent.length).toBeGreaterThanOrEqual(2); // 앞 조각은 버튼 없이
    expect(h.port.choiceSends).toHaveLength(1);
    expect(h.port.choiceSends[0]!.rows.flat().length).toBeGreaterThan(0);
    expect(h.port.choiceSends[0]!.text.length).toBeGreaterThan(0);
    expect(h.registry.size()).toBe(5); // 진행·diff·검증·피드백·중단
  });

  test('보통 이슈 알림(대기 아님)에는 버튼이 없다', async () => {
    h = messengerHarness();
    h.notifier.sendSelf('[이슈] 완료 acme/shop#7');
    await h.notifier.flush();
    expect(h.port.sent).toEqual(['[이슈] 완료 acme/shop#7']);
    expect(h.port.choiceSends).toEqual([]);
    expect(h.registry.size()).toBe(0);
  });

  test('메신저가 없으면 이슈 알림을 보내지 않는다(알림함에만)', async () => {
    const none = new FakeMessengerPort();
    none.provider = 'none';
    none.sendable = false; // 메신저 없음: 보낼 곳이 없다
    h = messengerHarness({ port: none });
    await h.sendWait('[이슈] 확인해 주세요', WAIT);
    expect(none.sent).toEqual([]);
    expect(none.choiceSends).toEqual([]);
    expect(h.box).toEqual(['[이슈] 확인해 주세요']);
  });
});

describe('질의·작업 공간·시스템 알림 채널', () => {
  test('질의·작업 공간: 메신저가 있고 그 유형이 켜져 있을 때만 보낸다', async () => {
    h = messengerHarness();
    const research = researchChannel(h.messenger);
    const workspace = workspaceChannel(h.messenger);
    expect(research.enabled()).toBe(true);
    expect(workspace.enabled()).toBe(true);

    await research.send('[질의] #1 완료');
    await workspace.send('[작업] 끝');
    expect(h.port.sent).toEqual(['[질의] #1 완료', '[작업] 끝']);

    h.settings.set(NOTIFY_OFF_KEY, `${NOTICE_RESEARCH},${NOTICE_WORKSPACE}`);
    expect(research.enabled()).toBe(false);
    expect(workspace.enabled()).toBe(false);
  });

  test('질의·작업 공간: 메신저가 없으면 꺼져 있다', () => {
    const none = new FakeMessengerPort();
    none.provider = 'none';
    none.sendable = false; // 메신저 없음: 보낼 곳이 없다
    h = messengerHarness({ port: none });
    expect(researchChannel(h.messenger).enabled()).toBe(false);
    expect(workspaceChannel(h.messenger).enabled()).toBe(false);
  });

  test('시스템 알림: 켜져 있으면 보내고, 끄면 보내지 않으며, 전송 실패는 밖으로 새지 않는다', async () => {
    h = messengerHarness();
    const send = systemSender(h.messenger);
    // Java AlertService 처럼 연결을 확인한 뒤 보낸다
    const order: string[] = [];
    h.port.connect = async () => void order.push('connect');
    const sendSelf = h.port.sendSelf.bind(h.port);
    h.port.sendSelf = (text: string) => (order.push('send'), sendSelf(text));

    send('[봇 오류] 무엇 — 시각');
    await Bun.sleep(1);
    expect(h.port.sent).toEqual(['[봇 오류] 무엇 — 시각']);
    expect(order).toEqual(['connect', 'send']);

    h.settings.set(NOTIFY_OFF_KEY, NOTICE_SYSTEM);
    send('[봇 오류] 꺼짐');
    await Bun.sleep(1);
    expect(h.port.sent).toHaveLength(1);

    h.settings.set(NOTIFY_OFF_KEY, '');
    h.port.sendSelf = () => Promise.reject(new Error('네트워크'));
    expect(() => send('[봇 오류] 실패')).not.toThrow();
    await Bun.sleep(1); // 거부가 처리되기를(처리되지 않은 거부가 없어야 한다)
  });
});
