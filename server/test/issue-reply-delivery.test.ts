import { afterEach, describe, expect, test } from 'bun:test';

import type { RunRequest, RunResult } from '../src/agent/coding-agent.ts';
import { DESIGN, type Harness, harness, type HarnessOptions, issue, result, SUMMARY } from './support/issue-harness.ts';

/**
 * 메신저로 온 글이 확인 대기 세션에 전달되는 규칙(Java `ReplyDeliveryTest`, TC-012)과
 * 메신저 버튼이 만든 답변(Java `ChoiceReplyTest`, TC-035 ⑤⑦).
 *
 * Java 는 저장소·이벤트 버스를 목으로 두고 「전달됐는가」만 본다. 여기서는 진짜 저장소 위에서 스캔 → 분석으로 대기 상태를 만들고,
 * 전달 뒤의 처리(수정·검증)도 가짜 에이전트로 끝까지 돌린다 — 그래서 전달 여부에 더해 그 답변이 실제로 적용됐는지도 본다.
 */

const PASS = result('## 판정\nPASS\n## 근거\n- 요구 사항을 충족한다');

/** 「새 결과가 나와 적용하지 않았다」는 안내의 한 대목(Java `STALE_NOTICE`). */
const STALE_NOTICE = '새 결과를 확인하고 다시 답해';

let open: Harness[] = [];

function setup(options: HarnessOptions = {}): Harness {
  const h = harness(options);
  open.push(h);
  return h;
}

afterEach(async () => {
  for (const h of open) {
    await h.settle();
    h.close();
  }
  open = [];
});

/** 단계에 맞는 답을 하는 가짜 에이전트 한 걸음(세션 둘이 함께 돌아 부르는 순서가 섞여도 된다). */
function byStage(request: RunRequest): RunResult {
  if (request.stage === 'VERIFY') {
    return PASS;
  }
  return result(request.stage === 'ANALYZE' ? DESIGN : SUMMARY);
}

function script(h: Harness, steps: number): void {
  for (let i = 0; i < steps; i++) {
    h.agent.script.push(byStage);
  }
}

/** 세션에 전달된 답변들(REPLY 이벤트의 본문 = 접두어를 뗀 답변). */
function replies(h: Harness, sessionId: number): (string | null)[] {
  return h
    .eventsOf(sessionId)
    .filter((e) => e.kind === 'REPLY')
    .map((e) => h.events.event(e.id)?.detail ?? null);
}

/** 상태 전이만(`A → B`). */
function states(h: Harness, sessionId = 1): string[] {
  return h
    .eventsOf(sessionId)
    .filter((e) => e.kind === 'STATE')
    .map((e) => e.message ?? '');
}

/** 설계 승인이 적용됐는가 — 적용되면 수정 단계(FIXING)로 넘어간다. */
function approvals(h: Harness, sessionId = 1): number {
  return states(h, sessionId).filter((s) => s === 'DESIGN_WAIT → FIXING').length;
}

function sentContaining(h: Harness, part: string): number {
  return h.sent.filter((m) => m.text.includes(part)).length;
}

/** 세션 1 = acme/shop#7, 설계 확인 대기(세대 1). */
async function oneWaiting(options: HarnessOptions = {}): Promise<Harness> {
  const h = setup(options);
  h.github.add('acme/shop', [issue(7)]);
  script(h, 1);
  await h.service.scan();
  await h.settle();
  expect(h.session(1).state).toBe('DESIGN_WAIT');
  return h;
}

/** 세션 1 = acme/shop#7 설계 확인 대기, 세션 2 = acme/api#3 리뷰 확인 대기. */
async function twoWaiting(): Promise<Harness> {
  const h = setup({ projects: ['acme/shop', 'acme/api'], env: { ISSUE_CONCURRENCY: '2' } });
  h.github.add('acme/shop', [issue(7)]);
  h.github.add('acme/api', [issue(3)]);
  script(h, 2);
  await h.service.scan();
  await h.settle();
  script(h, 2);
  expect(h.service.deliverReply('api#3 진행')).toBe('DELIVERED');
  await h.settle();
  expect(h.sessions.findWaiting().map((s) => `${s.id} ${s.projectPath}#${s.issueNumber} ${s.state}`)).toEqual([
    '1 acme/shop#7 DESIGN_WAIT',
    '2 acme/api#3 REVIEW_WAIT',
  ]);
  return h;
}

// ---------------------------------------------------------------- 답변 전달 (ReplyDeliveryTest)

describe('확인 답변 전달(TC-012)', () => {
  // Java: tc012_oneWaitingSession_approveAndFeedbackAreDelivered_chatterIsIgnored
  test('대기 세션 1건: 「진행」과 「피드백: …」은 전달하고 잡담은 무시한다', async () => {
    const h = await oneWaiting();
    script(h, 2);

    expect(h.service.deliverReply('진행')).toBe('DELIVERED');
    expect(h.service.deliverReply('피드백: 로그를 한 줄 더 남겨 주세요')).toBe('DELIVERED');
    expect(h.service.deliverReply('오늘 날씨가 정말 좋네요 여러분')).toBe('IGNORED');

    expect(replies(h, 1)).toEqual(['진행', '로그를 한 줄 더 남겨 주세요']);
    await h.settle();
    expect(replies(h, 1)).toEqual(['진행', '로그를 한 줄 더 남겨 주세요']);
    expect(approvals(h)).toBe(1); // 전달된 「진행」이 적용됐다
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });

  // Java: tc012_ignoredChatterGuidesOnlyOncePerWaitStage
  test('무시한 잡담의 안내는 대기 단계당 한 번만 보낸다', async () => {
    const h = await oneWaiting();
    const before = h.sent.length;

    h.service.deliverReply('오늘 날씨가 정말 좋네요 여러분');
    h.service.deliverReply('점심은 뭘 먹을까요 다들 같이');
    await h.settle();

    expect(h.sent.length).toBe(before + 1);
    expect(h.sent.at(-1)!.text).toContain('방금 메시지는 적용하지 않았습니다: 「오늘 날씨가 정말 좋네요 여러분」');
    expect(replies(h, 1)).toEqual([]);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
  });

  // Java: tc012_twoWaitingSessions_replyWithoutRefGetsGuideAndIsNotDelivered
  test('대기 세션 2건: 대상 없는 답변은 안내만 하고 전달하지 않는다', async () => {
    const h = await twoWaiting();
    const before = h.sent.length;

    expect(h.service.deliverReply('진행')).toBe('NEEDS_REF');
    await h.settle();

    expect(h.sent.length).toBe(before + 1);
    expect(h.sent.at(-1)!.text).toContain('확인 대기 중인 이슈가 2건이라 답변 앞에 대상을 붙여 주세요.');
    expect(replies(h, 1)).toEqual([]);
    expect(replies(h, 2)).toEqual(['진행']); // 준비 때 리뷰 확인까지 올린 답변뿐이다
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.session(2).state).toBe('REVIEW_WAIT');
    expect(h.git.pushed).toEqual([]);
  });

  // Java: tc012_twoWaitingSessions_replyWithRefGoesToThatSessionOnly
  test('대기 세션 2건: 대상을 붙인 답변은 그 세션에만 간다', async () => {
    const h = await twoWaiting();
    script(h, 4);

    expect(h.service.deliverReply('shop#7 진행')).toBe('DELIVERED');
    expect(h.service.deliverReply('#3 피드백: 이름을 바꿔 주세요')).toBe('DELIVERED');

    expect(replies(h, 1)).toEqual(['진행']);
    expect(replies(h, 2)).toEqual(['진행', '이름을 바꿔 주세요']);
    await h.settle();
    // 세션 1 은 설계 승인으로 수정까지, 세션 2 는 피드백으로 추가 수정(푸시하지 않음)
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.session(1).feedbackRounds).toBe(0);
    expect(h.session(2).state).toBe('REVIEW_WAIT');
    expect(h.session(2).feedbackRounds).toBe(1);
    expect(h.git.pushed).toEqual([]);
  });

  // Java: tc012_noWaitingSession
  test('대기 세션이 없으면 NO_WAITING 이고 아무것도 남기지 않는다', async () => {
    const h = setup();
    h.usage.limited = true; // 큐에만 넣어 둔다(확인 대기가 아닌 세션)
    h.github.add('acme/shop', [issue(7)]);
    await h.service.scan();
    await h.settle();
    expect(h.session(1).state).toBe('NEW');
    const events = h.log(1);
    const sent = h.sent.length;

    expect(h.service.deliverReply('진행')).toBe('NO_WAITING');
    await h.settle();

    expect(h.log(1)).toEqual(events);
    expect(h.sent.length).toBe(sent);
  });

  // Java: tc012_disabledAgentHasNoWaitingSession
  test('에이전트가 꺼져 있으면 대기 세션이 있어도 NO_WAITING', async () => {
    const h = setup({ env: { ISSUE_ENABLED: 'false' } });
    const s = h.sessions.insertIgnore({
      projectPath: 'acme/shop',
      issueNumber: 7,
      issueTitle: '이슈 7',
      issueUrl: '',
      defaultBranch: 'develop',
      state: 'DESIGN_WAIT',
    })!;

    expect(h.service.deliverReply('진행')).toBe('NO_WAITING');
    await h.settle();

    expect(h.log(s.id)).toEqual([]);
    expect(h.session(s.id).state).toBe('DESIGN_WAIT');
  });
});

// ---------------------------------------------------------------- 낡은 답변 버리기 (ReplyDeliveryTest — 세대 검사)

describe('확인 답변: 낡은 답변 버리기(TC-012 세대 검사)', () => {
  // Java: tc012_approveTwice_secondIsDiscarded
  test('「진행」이 두 번 오면 뒤의 것은 버린다', async () => {
    const h = await oneWaiting();
    script(h, 2);

    expect(h.service.deliverReply('진행')).toBe('DELIVERED');
    expect(h.service.deliverReply('진행')).toBe('DELIVERED');
    await h.settle();

    expect(approvals(h)).toBe(1);
    expect(replies(h, 1)).toEqual(['진행', '진행']);
    // 둘째도 처리 차례까지 갔고(버렸다는 안내), 그것이 다음 단계(리뷰)를 승인하지 않았다
    expect(sentContaining(h, '앞선 답변으로 단계가 바뀌어 이 답변은 적용하지 않았습니다: 「진행」')).toBe(1);
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.git.pushed).toEqual([]);
  });

  // Java: tc012_feedbackThenApprove_backInSameWaitState_approvalIsDiscardedWithNotice
  test('피드백 뒤의 「진행」: 같은 대기 상태로 돌아와도 새 설계를 승인하지 않고 안내한다', async () => {
    const h = await oneWaiting();
    script(h, 1); // 피드백 반영 설계 한 번뿐 — 승인이 적용되면 수정 단계가 준비된 답 없이 실패한다

    expect(h.service.deliverReply('피드백: 이름을 바꿔 주세요')).toBe('DELIVERED');
    expect(h.service.deliverReply('진행')).toBe('DELIVERED');
    await h.settle();

    expect(sentContaining(h, STALE_NOTICE)).toBe(1);
    expect(approvals(h)).toBe(0); // 사용자가 보지 못한 새 설계를 승인하지 않는다
    expect(states(h).slice(-2)).toEqual(['DESIGN_WAIT → ANALYZING', 'ANALYZING → DESIGN_WAIT']);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.session(1).feedbackRounds).toBe(1);
    expect(h.agent.requests).toHaveLength(2);
  });

  // Java: tc012_dashboardReplyGoesThroughTheSameGenerationCheck
  test('화면 답변도 같은 세대 검사를 거친다', async () => {
    const h = await oneWaiting();
    script(h, 1);

    // 메신저 피드백이 접수됐지만 아직 돌기 전(작업 중 표시가 없다) — 화면의 「진행」이 같은 세대로 접수된다
    expect(h.service.deliverReply('피드백: 이름을 바꿔 주세요')).toBe('DELIVERED');
    expect(h.service.injectReply('진행', 1)).toBe('acme/shop#7 에 답변을 전달했습니다: 진행');
    await h.settle();

    expect(sentContaining(h, STALE_NOTICE)).toBe(1);
    expect(approvals(h)).toBe(0);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.agent.requests).toHaveLength(2);
  });

  // Java: tc012_waitStateReEnteredWhileReadingState_staleApprovalIsDiscardedOnce — 옮기지 않았다.
  // 「상태 조회(findWaiting) 도중에 다른 스레드가 같은 대기 상태로 다시 들어온다」는 겹침이다. 여기서는 deliverReply 가
  // 처음부터 끝까지 동기(저장소 조회도 동기)라 세대 읽기와 상태 조회 사이에 다른 작업이 끼어들 수 없다.
});

// ---------------------------------------------------------------- 메신저 버튼 답변 (ChoiceReplyTest)

describe('메신저 버튼 답변(TC-035 ⑤⑦)', () => {
  // Java: tc035_matchingStateAndGenerationIsDeliveredThroughHandleReply
  test('버튼을 만든 때의 대기 상태·세대 그대로면 답변으로 전달된다', async () => {
    const h = await oneWaiting();
    script(h, 2);

    expect(h.service.replyFromChoice(1, 'DESIGN_WAIT', 1, '진행')).toBeNull();

    expect(replies(h, 1)).toEqual(['진행']);
    await h.settle();
    expect(approvals(h)).toBe(1);
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });

  // Java: tc035_newResultAfterButton_sameState_isStaleAndNotApplied
  test('버튼 뒤에 새 결과가 나왔으면 같은 상태여도 적용하지 않는다', async () => {
    const h = await oneWaiting();
    script(h, 1);
    h.service.deliverReply('피드백: 다시 봐 주세요'); // 세대 2: 피드백 반영 뒤 새 설계
    await h.settle();
    expect(h.sent.at(-1)!.wait).toEqual({ sessionId: 1, ref: 'acme/shop#7', state: 'DESIGN_WAIT', generation: 2 });

    const stale = h.service.replyFromChoice(1, 'DESIGN_WAIT', 1, '진행');
    await h.settle();

    expect(stale).toBe('DESIGN_WAIT(새 결과)');
    expect(replies(h, 1)).toEqual(['다시 봐 주세요']); // 버튼 답변은 남지 않았다
    expect(approvals(h)).toBe(0);
    expect(h.service.staleWaitState(1, 'DESIGN_WAIT', 1)).toBe('DESIGN_WAIT(새 결과)');
  });

  // Java: tc035_alreadyProgressedSessionIsStaleWithItsCurrentState
  test('이미 다음 단계로 넘어간 세션이면 지금 상태를 돌려준다', async () => {
    const h = await oneWaiting();
    let release!: (r: RunResult) => void;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    h.agent.script.push(
      () =>
        new Promise<RunResult>((resolve) => {
          release = resolve;
          started();
        }),
      byStage,
    );
    h.service.deliverReply('진행');
    await running; // 수정 단계의 에이전트가 도는 중
    expect(h.session(1).state).toBe('FIXING');

    expect(h.service.replyFromChoice(1, 'REVIEW_WAIT', 1, 'diff')).toBe('FIXING');

    expect(replies(h, 1)).toEqual(['진행']);
    release(result(SUMMARY));
    await h.settle();
    expect(replies(h, 1)).toEqual(['진행']);
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });

  // Java: tc035_missingSessionIsStale
  test('없는 세션이면 「없음」', async () => {
    const h = await oneWaiting();

    expect(h.service.replyFromChoice(99, 'DESIGN_WAIT', 1, '진행')).toBe('없음');
    await h.settle();

    expect(replies(h, 1)).toEqual([]);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
  });

  // Java: tc035_freshButtonIsNotStale
  test('방금 만든 버튼은 낡지 않았다', async () => {
    const h = await oneWaiting();

    expect(h.service.staleWaitState(1, 'DESIGN_WAIT', 1)).toBeNull();
  });
});
