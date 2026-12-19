import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { afterEach, describe, expect, test } from 'bun:test';

import { ALREADY, CANCELED, EXPIRED, issueLabel, LABEL_MAX } from '../src/command/choice-router.ts';
import { NOTICE_ISSUE, NOTIFY_OFF_KEY } from '../src/messenger/messenger-service.ts';
import type { Choice } from '../src/messenger/port.ts';
import {
  captureLogs,
  incoming,
  issue,
  type MessengerHarness,
  messengerHarness,
  replyKey,
  type WithChoices,
} from './support/messenger-harness.ts';

/**
 * 메신저 선택 버튼(Java `MessengerChoiceRouterTest`, TC-035): 고르기 흐름 ①~③, 확인 대기 버튼 ④, 만료·두 번 누름·지난 버튼·
 * 미지원·`/` 답장·로그.
 *
 * 옮긴 곳이 다른 것: 확인 대기 버튼 줄 모양(tc035_4)·알림 끔(tc035_9)·긴 알림 분할(tc035_11)은 `channels.ts` 의 시험이라
 * `command-channels.test.ts` 에 있다.
 * 바꾼 것: 「두 스레드가 같은 버튼을 동시에」(tc035_6) 는 스레드가 없으므로 두 `handle` 을 기다리지 않고 겹쳐 부르는 것으로 옮겼다.
 */

const SHOP = 'acme/shop';
const API = 'acme/api';
const DESIGN = 'DESIGN_WAIT';
const REVIEW = 'REVIEW_WAIT';
const MERGE = 'MERGE_WAIT';
const HEAD = 'c'.repeat(40);
const FIXING_STATE = 'FIXING';
const URL_SAFE_16 = /^[A-Za-z0-9_-]{16}$/;

let h: MessengerHarness;
afterEach(() => h?.close());

function setup(): MessengerHarness {
  h = messengerHarness();
  h.projects = [SHOP, API];
  h.research.answers.set('', '사용법: 질문 <프로젝트>: <질문>');
  h.issues.answers.set('', '이슈 에이전트 명령: …');
  h.issues.answers.set('프로젝트 삭제', '삭제할 프로젝트를 적어 주세요');
  return h;
}

// ---- 도우미

function press(c: Choice | string, messageId: string): Promise<void> {
  return h.choices.handle(incoming(messageId, '', typeof c === 'string' ? c : c.id));
}

function replyTo(inputId: string, body: string): Promise<void> {
  return h.choices.handle(incoming('900', body, inputId));
}

function flat(rows: readonly (readonly Choice[])[]): Choice[] {
  return rows.flatMap((r) => [...r]);
}

function byLabel(rows: readonly (readonly Choice[])[], label: string): Choice {
  const found = flat(rows).find((c) => c.label === label);
  if (found === undefined) {
    throw new Error(`버튼 없음: ${label}`);
  }
  return found;
}

function labels(rows: readonly (readonly Choice[])[]): string[][] {
  return rows.map((r) => r.map((c) => c.label));
}

function lastChoiceSend(): WithChoices {
  return h.port.choiceSends.at(-1)!;
}

function lastPlain(): string {
  return h.port.sent.at(-1)!;
}

async function sendWait(state: string, generation: number): Promise<WithChoices> {
  const before = h.port.choiceSends.length;
  await h.sendWait('[이슈] 확인해 주세요', { sessionId: 7, ref: 'acme/shop#7', state, generation });
  expect(h.port.choiceSends).toHaveLength(before + 1);
  return lastChoiceSend();
}

function count(list: readonly string[], item: string): number {
  return list.filter((x) => x === item).length;
}

// ---- ① ~ ③ 고르기

describe('고르기 ①~③', () => {
  test('인자 없는 명령에는 프로젝트 버튼(한 줄에 둘, 서로 다른 16자 id)', async () => {
    const { router, port } = setup();
    await router.route('질문');
    await router.route('이슈');
    await router.route('이슈 프로젝트 삭제');

    expect(port.choiceSends).toHaveLength(3);
    expect(port.choiceSends[0]!.text).toBe('[질의] 사용법: 질문 <프로젝트>: <질문>'); // 지금과 같은 글
    expect(port.choiceSends[1]!.text).toBe('[이슈] 이슈 에이전트 명령: …');
    expect(port.choiceSends[2]!.text).toContain('뺄 프로젝트를 고르세요');
    const ids = new Set<string>();
    for (const send of port.choiceSends) {
      expect(send.rows).toHaveLength(1);
      expect(send.rows[0]!.map((c) => c.label)).toEqual([SHOP, API]);
      for (const c of send.rows[0]!) {
        expect(c.id).toMatch(URL_SAFE_16);
        ids.add(c.id);
      }
    }
    expect(ids.size).toBe(6);
    expect(port.sent).toEqual([]);
  });

  test('프로젝트 버튼은 20개까지', async () => {
    const { router } = setup();
    h.projects = Array.from({ length: 25 }, (_, i) => `acme/r${i}`);

    await router.route('질문');

    const rows = lastChoiceSend().rows;
    expect(flat(rows)).toHaveLength(20);
    expect(rows).toHaveLength(10);
  });

  test('대상 프로젝트가 없으면 글만', async () => {
    const { router, port } = setup();
    h.projects = [];

    await router.route('질문');
    await router.route('이슈 프로젝트 삭제');

    expect(port.choiceSends).toEqual([]);
    expect(port.sent).toEqual(['[질의] 사용법: 질문 <프로젝트>: <질문>', '[이슈] 삭제할 프로젝트를 적어 주세요']);
  });

  test('인자 있는 명령은 글만', async () => {
    const { router, port, research, issues } = setup();
    research.answers.set('shop: 뭐야', '#1 접수');
    issues.answers.set('스캔', '스캔 완료');

    await router.route('질문 shop: 뭐야');
    await router.route('이슈 스캔');

    expect(port.choiceSends).toEqual([]);
    expect(port.sent).toEqual(['[질의] #1 접수', '[이슈] 스캔 완료']);
  });

  test('① 프로젝트를 누르면 버튼 줄을 지우고 답장을 청하며, 답장(줄바꿈 그대로)으로 질문을 접수한다', async () => {
    const { router, port, research } = setup();
    await router.route('질문');
    const shop = byLabel(lastChoiceSend().rows, SHOP);
    research.answers.set(`${SHOP}: 첫 줄\n둘째 줄`, '#5 접수');

    await press(shop, 'm10');

    expect(port.cleared).toEqual(['m10']);
    expect(port.prompts).toHaveLength(1);
    expect(port.prompts[0]!.text).toContain(SHOP);
    expect(port.prompts[0]!.inputId).toMatch(URL_SAFE_16);

    await replyTo(port.prompts[0]!.inputId, '첫 줄\n둘째 줄');

    expect(research.submits).toContain(`${SHOP}: 첫 줄\n둘째 줄`);
    expect(lastPlain()).toBe('[질의] #5 접수');
    await replyTo(port.prompts[0]!.inputId, '또 한 번'); // 입력은 한 번 접수하면 끝
    expect(lastPlain()).toBe('이미 처리한 버튼입니다');
    expect(research.submits).not.toContain(`${SHOP}: 또 한 번`);
  });

  test('① 같은 프로젝트를 두 번 누르면 이미 처리함', async () => {
    const { router, port } = setup();
    await router.route('질문');
    const shop = byLabel(lastChoiceSend().rows, SHOP);

    await press(shop, 'm10');
    await press(shop, 'm10');

    expect(lastPlain()).toBe('이미 처리한 버튼입니다');
    expect(port.prompts).toHaveLength(1);
  });

  test('② 이슈 프로젝트: 최근 열린 이슈 10건, 긴 제목은 줄이고, 고르면 그 이슈를 시작한다', async () => {
    const { router, port, issues } = setup();
    await router.route('이슈');
    issues.openIssues.set(
      SHOP,
      Array.from({ length: 10 }, (_, k) =>
        issue(k + 1, k + 1 === 3 ? '아주 아주 아주 아주 아주 아주 아주 아주 긴 제목입니다 정말로' : `제목 ${k + 1}`),
      ),
    );
    issues.answers.set('acme/shop#3', '시작: acme/shop#3');

    await press(byLabel(port.choiceSends[0]!.rows, SHOP), 'm20');

    expect(issues.picks).toEqual([[SHOP, 10]]);
    expect(port.cleared).toEqual(['m20']);
    const list = lastChoiceSend();
    expect(list.rows).toHaveLength(10);
    for (const r of list.rows) {
      expect(r).toHaveLength(1);
    }
    expect(list.rows[0]![0]!.label).toBe('#1 제목 1');
    const third = list.rows[2]![0]!;
    expect(third.label).toHaveLength(32);
    expect(third.label.startsWith('#3 아주')).toBe(true);

    await press(third, 'm21');

    expect(issues.commands).toContain('acme/shop#3');
    expect(lastPlain()).toBe('[이슈] 시작: acme/shop#3');
    expect(port.cleared).toEqual(['m20', 'm21']);
  });

  test('이슈 이름표: 서로게이트 짝을 쪼개지 않고, 보이지 않는 문자를 빼고, JSON 으로 내보낼 수 있다(tc035_12)', () => {
    const cut = `${'a'.repeat(27)}😀😀😀`; // "#1 " 뒤 29번째 자리에 이모지가 걸린다
    const onlyEmoji = '😀'.repeat(60);
    const invisible = 'a\nb‮c​d e';
    const unpaired = 'ab\uD83Dcd';
    const open = [issue(1, cut), issue(2, onlyEmoji), issue(3, invisible), issue(4, unpaired), issue(5, '​\n '), issue(6, null)];

    const out = open.map(issueLabel);

    for (const l of out) {
      expect([...l].length).toBeLessThanOrEqual(LABEL_MAX);
      expect(l.isWellFormed()).toBe(true); // 짝 없는 서로게이트 없음
    }
    expect(out[0]!.endsWith('…')).toBe(true);
    expect(out[1]!.endsWith('…')).toBe(true);
    expect([...out[1]!]).toHaveLength(32);
    expect(out[2]).toBe('#3 abcde');
    expect(out[3]).toBe('#4 abcd');
    expect(out[4]).toBe('#5');
    expect(out[5]).toBe('#6');
    expect(JSON.parse(JSON.stringify(out))).toEqual(out); // 예외 없이 오간다
  });

  test('② GitHub 조회 실패는 원인 없이 답하고, 열린 이슈가 없으면 글로 답한다', async () => {
    const { router, port, issues } = setup();
    await router.route('이슈');
    const shop = byLabel(port.choiceSends[0]!.rows, SHOP);
    const api = byLabel(port.choiceSends[0]!.rows, API);
    issues.openIssues.set(SHOP, new Error('401 Bad credentials token=ghp_SECRET'));
    issues.openIssues.set(API, []);

    await press(shop, 'm1');
    expect(lastPlain()).toContain('가져오지 못했습니다');
    expect(lastPlain()).not.toContain('SECRET');
    await press(api, 'm1');
    expect(lastPlain()).toContain('열린 이슈가 없습니다');
    expect(port.choiceSends).toHaveLength(1); // 새 선택지 없음
  });

  test('③ 프로젝트 빼기 확인: [빼기] 면 빼고, 두 버튼 줄을 모두 지운다', async () => {
    const { router, port, issues } = setup();
    await router.route('이슈 프로젝트 삭제');
    issues.answers.set('프로젝트 삭제 acme/shop', '삭제함');

    await press(byLabel(port.choiceSends[0]!.rows, SHOP), 'm30');
    const confirm = lastChoiceSend();
    expect(confirm.text).toContain('「acme/shop」를 대상에서 뺄까요?');
    expect(labels(confirm.rows)).toEqual([['빼기', '취소']]);

    await press(byLabel(confirm.rows, '빼기'), 'm31');

    expect(issues.commands).toContain('프로젝트 삭제 acme/shop');
    expect(lastPlain()).toBe('[이슈] 삭제함');
    expect(port.cleared).toEqual(['m30', 'm31']);
  });

  test('③ [취소] 면 빼지 않는다', async () => {
    const { router, port, issues } = setup();
    await router.route('이슈 프로젝트 삭제');
    await press(byLabel(port.choiceSends[0]!.rows, SHOP), 'm30');

    await press(byLabel(lastChoiceSend().rows, '취소'), 'm31');

    expect(issues.commands).not.toContain('프로젝트 삭제 acme/shop');
    expect(lastPlain()).toBe(CANCELED);
    expect(port.cleared).toEqual(['m30', 'm31']);
  });
});

// ---- ④ 확인 대기 버튼

describe('확인 대기 버튼 ④', () => {
  test('[진행]·[diff]·[검증]은 버튼의 세션·세대로 간다(대상 지정 불필요), [진행]만 버튼 줄을 지운다', async () => {
    const { port, issues } = setup();
    const review = await sendWait(REVIEW, 4);

    await press(byLabel(review.rows, 'diff'), 'm40');
    await press(byLabel(review.rows, 'diff'), 'm40'); // 여러 번 누를 수 있다
    await press(byLabel(review.rows, '검증'), 'm40');
    await press(byLabel(review.rows, '진행'), 'm40');

    expect(count(issues.choiceReplies, replyKey(7, REVIEW, 4, 'diff'))).toBe(2);
    expect(count(issues.choiceReplies, replyKey(7, REVIEW, 4, '검증'))).toBe(1);
    expect(count(issues.choiceReplies, replyKey(7, REVIEW, 4, '진행'))).toBe(1);
    expect(issues.replies).toEqual([]);
    expect(port.cleared).toEqual(['m40']);
  });

  test('대기 세션이 둘이면 버튼은 각자의 세션으로 간다', async () => {
    const { port, issues } = setup();
    await h.sendWait('a', { sessionId: 1, ref: 'acme/shop#1', state: DESIGN, generation: 1 });
    await h.sendWait('b', { sessionId: 2, ref: 'acme/api#2', state: REVIEW, generation: 5 });

    await press(byLabel(port.choiceSends[0]!.rows, '진행'), 'm1');
    await press(byLabel(port.choiceSends[1]!.rows, '진행'), 'm2');

    expect(issues.choiceReplies).toEqual([replyKey(1, DESIGN, 1, '진행'), replyKey(2, REVIEW, 5, '진행')]);
  });

  test('[피드백]은 답장을 청하고, 답장은 「피드백: …」으로 간다 — 버튼은 다시 눌러도 된다', async () => {
    const { port, issues } = setup();
    const design = await sendWait(DESIGN, 3);

    await press(byLabel(design.rows, '피드백'), 'm50');

    expect(port.prompts).toHaveLength(1);
    expect(port.prompts[0]!.text).toContain('acme/shop#7');
    await replyTo(port.prompts[0]!.inputId, '이름을 바꿔 주세요\n그리고 테스트도');

    expect(issues.choiceReplies).toEqual([replyKey(7, DESIGN, 3, '피드백: 이름을 바꿔 주세요\n그리고 테스트도')]);
    await press(byLabel(design.rows, '피드백'), 'm50');
    expect(port.prompts).toHaveLength(2);
  });

  test('[중단]은 다시 묻고, [중단] 확인은 중단하며 두 버튼 줄을 지우고, [취소]는 아무것도 하지 않는다', async () => {
    const { port, issues } = setup();
    const design = await sendWait(DESIGN, 3);

    await press(byLabel(design.rows, '중단'), 'm60');

    const ask = lastChoiceSend();
    expect(ask.text).toContain('「acme/shop#7」를 중단할까요?');
    expect(issues.choiceReplies).toEqual([]);
    await press(byLabel(ask.rows, '취소'), 'm61');
    expect(issues.choiceReplies).toEqual([]);
    expect(port.cleared).toEqual(['m61']);

    await press(byLabel(design.rows, '중단'), 'm60'); // 다시 묻기
    await press(byLabel(lastChoiceSend().rows, '중단'), 'm62');

    expect(issues.choiceReplies).toEqual([replyKey(7, DESIGN, 3, '중단')]);
    expect(port.cleared).toEqual(['m61', 'm62', 'm60']);
  });

  test('짝 버튼: [취소] 뒤의 [중단]은 아무것도 하지 않는다', async () => {
    const { port, issues } = setup();
    const design = await sendWait(DESIGN, 3);
    await press(byLabel(design.rows, '중단'), 'm60');
    const ask = lastChoiceSend();
    await press(byLabel(ask.rows, '취소'), 'm61');
    const sent = port.sent.length;

    await press(byLabel(ask.rows, '중단'), 'm62');

    expect(issues.choiceReplies).toEqual([]);
    expect(port.sent).toHaveLength(sent + 1);
    expect(lastPlain()).toBe(ALREADY);
  });

  test('짝 버튼: [중단] 뒤의 [취소]는 「취소했습니다」라고 하지 않는다', async () => {
    const { port, issues } = setup();
    const design = await sendWait(DESIGN, 3);
    await press(byLabel(design.rows, '중단'), 'm60');
    const ask = lastChoiceSend();
    await press(byLabel(ask.rows, '중단'), 'm62');

    await press(byLabel(ask.rows, '취소'), 'm61');

    expect(count(issues.choiceReplies, replyKey(7, DESIGN, 3, '중단'))).toBe(1);
    expect(lastPlain()).toBe(ALREADY);
    expect(port.sent.some((t) => t.includes(CANCELED))).toBe(false);
  });

  test('짝 버튼: 빼기 확인도 [취소] 뒤 [빼기]는 아무것도, [빼기] 뒤 [취소]는 취소 안내 없음', async () => {
    const { router, port, issues } = setup();
    await router.route('이슈 프로젝트 삭제');
    await press(byLabel(port.choiceSends[0]!.rows, SHOP), 'm30');
    const confirm = lastChoiceSend();
    await press(byLabel(confirm.rows, '취소'), 'm31');

    await press(byLabel(confirm.rows, '빼기'), 'm32');

    expect(issues.commands).not.toContain('프로젝트 삭제 acme/shop');
    expect(lastPlain()).toBe(ALREADY);

    await router.route('이슈 프로젝트 삭제');
    await press(byLabel(lastChoiceSend().rows, SHOP), 'm40');
    const second = lastChoiceSend();
    await press(byLabel(second.rows, '빼기'), 'm41');
    const canceledBefore = port.sent.filter((t) => t.includes(CANCELED)).length;

    await press(byLabel(second.rows, '취소'), 'm42');

    expect(port.sent.filter((t) => t.includes(CANCELED))).toHaveLength(canceledBefore);
    expect(lastPlain()).toBe(ALREADY);
  });
});

describe('병합 대기 버튼(§1-4)', () => {
  async function sendMergeWait(): Promise<WithChoices> {
    await h.sendWait('[이슈] 병합 대기', { sessionId: 7, ref: 'acme/shop#7', state: MERGE, generation: 3, sha: HEAD, base: 'develop' });
    return lastChoiceSend();
  }

  test('[병합]은 「<ref> <SHA7> 를 <branch> 에 병합할까요?」 확인을 거쳐 「병합」을 보내고 두 버튼 줄을 지운다', async () => {
    const { port, issues } = setup();
    const wait = await sendMergeWait();
    expect(labels(wait.rows)).toEqual([['병합', '피드백', '중단']]);

    await press(byLabel(wait.rows, '병합'), 'm70');

    const ask = lastChoiceSend();
    expect(ask.text).toBe('[이슈] 「acme/shop#7」 ccccccc 를 develop 에 병합할까요?');
    expect(labels(ask.rows)).toEqual([['병합', '취소']]);
    expect(issues.choiceReplies).toEqual([]);

    await press(byLabel(ask.rows, '병합'), 'm71');

    expect(issues.choiceReplies).toEqual([replyKey(7, MERGE, 3, '병합')]);
    expect(issues.mergeShas).toEqual([HEAD]); // 보여 준 head 를 실어 보낸다 — 서비스가 지금 head 와 비교한다(N1)
    expect(port.cleared).toEqual(['m71', 'm70']);
    // 확인 버튼은 한 번만
    await press(byLabel(ask.rows, '병합'), 'm71');
    expect(count(issues.choiceReplies, replyKey(7, MERGE, 3, '병합'))).toBe(1);
    expect(lastPlain()).toBe(ALREADY);
  });

  test('[취소]는 병합하지 않는다', async () => {
    const { port, issues } = setup();
    const wait = await sendMergeWait();
    await press(byLabel(wait.rows, '병합'), 'm70');
    await press(byLabel(lastChoiceSend().rows, '취소'), 'm71');
    expect(issues.choiceReplies).toEqual([]);
    expect(port.cleared).toEqual(['m71']);
    expect(lastPlain()).toBe(CANCELED);
  });

  test('지난 [병합]: 누를 때 대기 세대가 바뀌었으면 묻지 않고, 확인 사이에 바뀌었으면 보내지 않고 알린다', async () => {
    const { port, issues } = setup();
    const wait = await sendMergeWait();
    issues.staleWaits.set(`7|${MERGE}|3`, 'MERGE_WAIT(새 결과)');

    await press(byLabel(wait.rows, '병합'), 'm70');

    expect(lastPlain()).toBe('지난 확인 버튼입니다 — acme/shop#7는 지금 MERGE_WAIT(새 결과). 최신 알림의 버튼을 쓰세요');
    expect(port.choiceSends).toHaveLength(1); // 확인 글을 보내지 않았다
    expect(port.cleared).toEqual(['m70']);

    issues.staleWaits.delete(`7|${MERGE}|3`);
    await press(byLabel(wait.rows, '병합'), 'm72');
    issues.staleReplies.set(replyKey(7, MERGE, 3, '병합'), 'CI_WAIT');
    await press(byLabel(lastChoiceSend().rows, '병합'), 'm73');

    expect(lastPlain()).toBe('지난 확인 버튼입니다 — acme/shop#7는 지금 CI_WAIT. 최신 알림의 버튼을 쓰세요');
    expect(port.cleared).toEqual(['m70', 'm73', 'm72']);
  });

  test('메신저 글 「병합」의 확인 카드: [병합]은 보여 준 head 를 실어 보내고, 짝인 [취소]는 그 뒤에 먹지 않는다(N1)', async () => {
    const { port, issues } = setup();
    h.notifier.sendConfirm('[이슈] 「acme/shop#7」 ccccccc 를 develop 에 병합할까요?', {
      sessionId: 7,
      ref: 'acme/shop#7',
      state: MERGE,
      generation: 3,
      sha: HEAD,
      base: 'develop',
      confirmMerge: true,
    });
    await h.notifier.flush();
    const card = lastChoiceSend();
    await press(byLabel(card.rows, '병합'), 'm80');
    expect(issues.choiceReplies).toEqual([replyKey(7, MERGE, 3, '병합')]);
    expect(issues.mergeShas).toEqual([HEAD]);
    expect(port.cleared).toEqual(['m80']);
    await press(byLabel(card.rows, '취소'), 'm80');
    expect(lastPlain()).toBe(ALREADY);
    expect(issues.choiceReplies).toHaveLength(1);
  });

  test('메신저 글 「병합」의 확인 카드: [취소]는 병합하지 않는다(N1)', async () => {
    const { port, issues } = setup();
    h.notifier.sendConfirm('[이슈] 「acme/shop#7」 ccccccc 를 develop 에 병합할까요?', {
      sessionId: 7,
      ref: 'acme/shop#7',
      state: MERGE,
      generation: 3,
      sha: HEAD,
      base: 'develop',
      confirmMerge: true,
    });
    await h.notifier.flush();
    await press(byLabel(lastChoiceSend().rows, '취소'), 'm81');
    expect(issues.choiceReplies).toEqual([]);
    expect(port.cleared).toEqual(['m81']);
    expect(lastPlain()).toBe(CANCELED);
  });

  test('GitHub 규칙이 막은 병합 대기에는 [병합] 버튼이 없다', async () => {
    setup();
    await h.sendWait('[이슈] 병합 대기', {
      sessionId: 7,
      ref: 'acme/shop#7',
      state: MERGE,
      generation: 3,
      sha: HEAD,
      base: 'develop',
      blocked: true,
    });
    expect(labels(lastChoiceSend().rows)).toEqual([['피드백', '중단']]);
  });
});

// ---- 판정: 모름·만료·이미 씀·지난 버튼

describe('판정', () => {
  test('모르는 버튼·만료된 버튼은 만료 안내 + 버튼 줄 지우기', async () => {
    const { router, port } = setup();
    await press('zzzzzzzzzzzzzzzz', 'm70');
    expect(lastPlain()).toBe('이 버튼은 만료됐습니다(재시작했거나 시간이 지남). 명령으로 다시 해 주세요 — /help');
    expect(lastPlain()).toBe(EXPIRED);
    expect(port.cleared).toEqual(['m70']);

    await router.route('질문');
    const shop = byLabel(lastChoiceSend().rows, SHOP);
    h.now += 30 * 60_000; // 메뉴 30분
    await press(shop, 'm71');
    expect(lastPlain().startsWith('이 버튼은 만료됐습니다')).toBe(true);
    expect(port.cleared).toEqual(['m70', 'm71']);
    expect(port.prompts).toEqual([]);
  });

  test('확인 대기 버튼은 72시간, 답장 입력은 10분 산다', async () => {
    const { port, issues } = setup();
    const design = await sendWait(DESIGN, 3);
    h.now += 72 * 3_600_000 - 1;
    await press(byLabel(design.rows, '진행'), 'm80');
    expect(issues.choiceReplies).toEqual([replyKey(7, DESIGN, 3, '진행')]);

    await press(byLabel(design.rows, '피드백'), 'm81');
    const inputId = port.prompts[0]!.inputId;
    h.now += 10 * 60_000;
    await replyTo(inputId, '늦은 피드백');

    expect(lastPlain()).toBe('입력 시간이 지났습니다 — 다시 골라 주세요');
    expect(issues.choiceReplies).not.toContain(replyKey(7, DESIGN, 3, '피드백: 늦은 피드백'));

    h.now += 1; // 72시간 경과
    await press(byLabel(design.rows, '피드백'), 'm82');
    expect(lastPlain().startsWith('이 버튼은 만료됐습니다')).toBe(true);
  });

  test('한 번만 쓰는 버튼을 두 번 누르면 한 번만 처리한다', async () => {
    const { issues } = setup();
    const design = await sendWait(DESIGN, 3);
    const approve = byLabel(design.rows, '진행');

    await press(approve, 'm90');
    await press(approve, 'm90');

    expect(count(issues.choiceReplies, replyKey(7, DESIGN, 3, '진행'))).toBe(1);
    expect(lastPlain()).toBe('이미 처리한 버튼입니다');
  });

  test('같은 버튼의 두 눌림이 겹쳐 처리돼도 한 번만 처리한다(Java: 두 스레드)', async () => {
    const { issues } = setup();
    const design = await sendWait(DESIGN, 3);
    const approve = byLabel(design.rows, '진행');

    await Promise.all([press(approve, 'm91'), press(approve, 'm91')]);

    expect(count(issues.choiceReplies, replyKey(7, DESIGN, 3, '진행'))).toBe(1);
  });

  test('지난 [진행]은 적용하지 않고 지금 상태로 답한다', async () => {
    const { port, issues } = setup();
    const design = await sendWait(DESIGN, 3);
    issues.staleReplies.set(replyKey(7, DESIGN, 3, '진행'), 'FIXING');

    await press(byLabel(design.rows, '진행'), 'm100');

    expect(lastPlain()).toBe('지난 확인 버튼입니다 — acme/shop#7는 지금 FIXING. 최신 알림의 버튼을 쓰세요');
    expect(port.cleared).toEqual(['m100']);
  });

  test('진행 뒤의 지난 [diff], 지난 [피드백] 눌림, 답장 사이에 지나간 피드백', async () => {
    const { port, issues } = setup();
    const review = await sendWait(REVIEW, 4);
    issues.staleReplies.set(replyKey(7, REVIEW, 4, 'diff'), 'PUSHING');
    await press(byLabel(review.rows, 'diff'), 'm110');
    expect(lastPlain()).toContain('지난 확인 버튼입니다');
    expect(lastPlain()).toContain('PUSHING');
    expect(port.cleared).toEqual(['m110']);

    issues.staleWaits.set(`7|${REVIEW}|4`, 'REVIEW_WAIT(새 결과)');
    await press(byLabel(review.rows, '피드백'), 'm111');
    expect(lastPlain()).toContain('REVIEW_WAIT(새 결과)');
    expect(port.prompts).toEqual([]); // 지난 버튼에는 입력을 받지 않는다

    issues.staleWaits.delete(`7|${REVIEW}|4`);
    await press(byLabel(review.rows, '피드백'), 'm112');
    const inputId = port.prompts[0]!.inputId;
    issues.staleReplies.set(replyKey(7, REVIEW, 4, '피드백: 옛 결과 기준'), 'REVIEW_WAIT(새 결과)'); // 답장 사이 새 결과
    await replyTo(inputId, '옛 결과 기준');
    expect(lastPlain().startsWith('지난 확인 버튼입니다')).toBe(true);
  });

  test('지난 [중단]을 누르면 확인을 묻지 않고 지금 상태로 답한다', async () => {
    const { port } = setup();
    const design = await sendWait(DESIGN, 3);
    h.issues.staleWaits.set(`7|${DESIGN}|3`, FIXING_STATE);

    await press(byLabel(design.rows, '중단'), 'm63');

    expect(lastPlain()).toBe(`지난 확인 버튼입니다 — acme/shop#7는 지금 ${FIXING_STATE}. 최신 알림의 버튼을 쓰세요`);
    expect(port.cleared).toEqual(['m63']);
    expect(port.choiceSends).toHaveLength(1); // 확인 글을 보내지 않았다
  });
});

// ---- ⑧ 미지원 · ⑬ `/` 답장 · 처리 실패

describe('미지원·답장·실패', () => {
  test('⑧ 버튼을 못 그리는 메신저는 선택지 없이 글만, 등록도 하지 않는다', async () => {
    const { router, port, registry } = setup();
    port.supports = false;
    await router.route('질문');
    await router.route('이슈');
    await router.route('이슈 프로젝트 삭제');
    await h.sendWait('[이슈] 확인해 주세요', { sessionId: 7, ref: 'acme/shop#7', state: DESIGN, generation: 3 });

    expect(port.choiceCalls()).toBe(0);
    expect(registry.size()).toBe(0);
    expect(port.sent).toEqual([
      '[질의] 사용법: 질문 <프로젝트>: <질문>',
      '[이슈] 이슈 에이전트 명령: …',
      '[이슈] 삭제할 프로젝트를 적어 주세요',
      '[이슈] 확인해 주세요',
    ]);
  });

  test('⑬ `/` 로 시작하는 답장은 명령으로 넘기지 않고 입력도 소모하지 않는다', async () => {
    const { router, port, issues, research } = setup();
    await router.route('질문');
    await press(byLabel(lastChoiceSend().rows, SHOP), 'm120');
    const inputId = port.prompts[0]!.inputId;
    const sent = port.sent.length;

    await replyTo(inputId, '/help');

    expect(issues.replies).toEqual([]); // 어댑터가 변환하지 않은 원문은 라우터로 넘기지 않는다
    expect(research.submits.some((s) => s.startsWith(SHOP))).toBe(false);
    expect(port.sent).toHaveLength(sent); // 답도 하지 않는다
    research.answers.set(`${SHOP}: 진짜 질문`, '#9 접수');
    await replyTo(inputId, '진짜 질문'); // 입력이 소모되지 않았으므로 그대로 접수된다
    expect(lastPlain()).toBe('[질의] #9 접수');
  });

  test('답장 입력의 사용법 오류는 [질의] 접두어로 답한다', async () => {
    const { router, port, research } = setup();
    await router.route('질문');
    await press(byLabel(lastChoiceSend().rows, SHOP), 'm1');
    research.answers.set(`${SHOP}: x`, new InputError('질문이 너무 짧습니다'));

    await replyTo(port.prompts[0]!.inputId, 'x');

    expect(lastPlain()).toBe('[질의] 질문이 너무 짧습니다');
  });

  test('처리 중 오류는 밖으로 새지 않고 일반 안내로 답한다', async () => {
    const { router, port, issues } = setup();
    await router.route('이슈');
    issues.openIssues.set(SHOP, [issue(3, '제목')]);
    await press(byLabel(lastChoiceSend().rows, SHOP), 'm1');
    issues.answers.set('acme/shop#3', new Error('내부 오류 /secret'));

    await press(byLabel(lastChoiceSend().rows, '#3 제목'), 'm2');

    expect(lastPlain()).toBe('명령을 처리하지 못했습니다. 로그를 확인해 주세요.');
    expect(port.cleared).toEqual(['m1', 'm2']);
  });

  test('버튼 줄 지우기가 실패해도 처리는 이어진다', async () => {
    const { router, port, research } = setup();
    port.clearChoices = () => Promise.reject(new Error('지우기 실패'));
    await router.route('질문');
    research.answers.set(`${SHOP}: q`, '#2 접수');

    await press(byLabel(lastChoiceSend().rows, SHOP), 'm1');
    await replyTo(port.prompts[0]!.inputId, 'q');

    expect(lastPlain()).toBe('[질의] #2 접수');
  });
});

// ---- 로그

describe('로그', () => {
  test('버튼 경로는 버튼 id·글자·답장 글·이슈 제목을 로그에 남기지 않는다', async () => {
    const { router, port, issues, research } = setup();
    const logs = captureLogs();
    try {
      issues.openIssues.set(SHOP, [issue(3, '비밀스러운 이슈 제목ZZ')]);
      issues.answers.set('acme/shop#3', '시작했습니다');
      research.answers.set(`${SHOP}: 비밀 질문내용QQ`, '접수');
      await router.route('이슈');
      const shopRepo = byLabel(lastChoiceSend().rows, SHOP);
      await press(shopRepo, 'm130');
      const pick = byLabel(lastChoiceSend().rows, '#3 비밀스러운 이슈 제목ZZ');
      await press(pick, 'm131');
      await press(pick, 'm131');
      await press('unknown-id-123456', 'm132');
      await router.route('질문');
      await press(byLabel(lastChoiceSend().rows, SHOP), 'm133');
      await replyTo(port.prompts[0]!.inputId, '비밀 질문내용QQ');
      const design = await sendWait(DESIGN, 3);
      await press(byLabel(design.rows, '피드백'), 'm134');
      await replyTo(port.prompts[1]!.inputId, '피드백내용WW');
    } finally {
      logs.restore();
    }

    const secrets = ['비밀스러운', '이슈 제목ZZ', '비밀 질문내용QQ', '피드백내용WW', 'unknown-id-123456'];
    for (const s of port.choiceSends) {
      secrets.push(...flat(s.rows).map((c) => c.id));
    }
    secrets.push(...port.prompts.map((p) => p.inputId));
    expect(logs.lines().length).toBeGreaterThan(0);
    for (const line of logs.lines()) {
      for (const secret of secrets) {
        expect(line).not.toContain(secret);
      }
    }
  });
});

// 이슈 알림 끄기(tc035_9)는 command-channels.test.ts — 여기서는 끈 상태에서도 버튼 답이 오가는지만 본다
describe('알림을 꺼도', () => {
  test('사용자가 누른 버튼의 답은 보낸다(알림이 아니다)', async () => {
    const { router, port, settings } = setup();
    settings.set(NOTIFY_OFF_KEY, NOTICE_ISSUE);
    await router.route('이슈 프로젝트 삭제');
    await press(byLabel(lastChoiceSend().rows, SHOP), 'm1');
    await press(byLabel(lastChoiceSend().rows, '취소'), 'm2');
    expect(lastPlain()).toBe(CANCELED);
  });
});
