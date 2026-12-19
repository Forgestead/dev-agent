import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { afterEach, describe, expect, test } from 'bun:test';

import { FAILURE, GUIDE } from '../src/command/command-router.ts';
import { NOTICE_ISSUE, NOTIFY_OFF_KEY } from '../src/messenger/messenger-service.ts';
import { captureLogs, FakeMessengerPort, type MessengerHarness, messengerHarness } from './support/messenger-harness.ts';

/**
 * 명령 라우터(Java `MessengerCommandRouterTest`, TC-011): 자기 대화 글을 첫 단어로 나눈다(이슈 명령 / 리서치 접수 / 작업 공간 / 안내).
 * 알림 유형 끄기는 그대로 지켜진다(FR-205).
 *
 * 뺀 것: `workWordWithoutWorkspaceServiceFallsBackToReplyGuide` — Java 는 작업 공간 서비스 없이 라우터를 만들 수 있었고(옛 생성자,
 * 시험용) 그때 「작업 …」을 답변 후보로 넘겼다. TS 라우터는 작업 공간을 반드시 받으므로 그 경우가 없다(대신 「작업 상태」가 작업 공간으로
 * 가는지 본다). `tc011_noticeOffSkipsMessengerButKeepsNotificationBox` 는 확인 대기 알림 채널의 시험이라 `command-channels.test.ts` 로 옮겼다.
 */

let h: MessengerHarness;
afterEach(() => h?.close());

/** Java 의 3인자 생성자(고르기 메뉴 없음)와 같은 라우터 — 버튼을 못 그리는 가짜 어댑터. */
function setup(): MessengerHarness {
  h = messengerHarness({ port: new FakeMessengerPort(), menus: false });
  return h;
}

describe('명령 라우터', () => {
  test('「이슈 …」는 이슈 에이전트 명령으로, 답은 [이슈] 접두어로 자기 대화에', async () => {
    const { router, issues, port } = setup();
    issues.answers.set('스캔', '이슈 스캔 완료 — 새 이슈 없음');

    await router.route('이슈 스캔');

    expect(issues.commands).toEqual(['스캔']);
    expect(port.sent).toEqual(['[이슈] 이슈 스캔 완료 — 새 이슈 없음']);
    expect(issues.replies).toEqual([]);
  });

  test('「이슈」만 있어도 명령이다(앞뒤 빈칸 무시)', async () => {
    const { router, issues } = setup();
    issues.answers.set('', '도움말');
    await router.route('  이슈  ');
    expect(issues.commands).toEqual(['']);
  });

  test('「질문 …」은 리서치 접수', async () => {
    const { router, research, port } = setup();
    research.answers.set('batch: 스케줄 목록', '#7 접수');

    await router.route('질문 batch: 스케줄 목록');

    expect(research.submits).toEqual(['batch: 스케줄 목록']);
    expect(port.sent).toEqual(['[질의] #7 접수']);
  });

  test('「작업 …」·「새작업 …」은 작업 공간으로, 답은 [작업] 접두어로', async () => {
    const { router, workspaces, issues, port } = setup();
    workspaces.answers.set('paper: 표 채워 줘|false', '「paper」 접수');
    workspaces.answers.set('infra: 디스크 확인|true', '「infra」 접수 (새 대화');

    await router.route('작업 paper: 표 채워 줘');
    await router.route('새작업 infra: 디스크 확인');

    expect(workspaces.calls).toEqual([
      ['paper: 표 채워 줘', false],
      ['infra: 디스크 확인', true],
    ]);
    expect(port.sent).toEqual(['[작업] 「paper」 접수', '[작업] 「infra」 접수 (새 대화']);
    expect(issues.replies).toEqual([]);
  });

  test('「작업 상태」는 답변 후보가 아니라 작업 공간 명령이다', async () => {
    const { router, workspaces, issues, port } = setup();
    workspaces.answers.set('상태|false', '진행 중인 작업 없음');

    await router.route('작업 상태');

    expect(workspaces.calls).toEqual([['상태', false]]);
    expect(issues.replies).toEqual([]);
    expect(port.sent).toEqual(['[작업] 진행 중인 작업 없음']);
  });

  test('작업 공간의 사용법 오류는 [작업] 접두어로 답하고, 그 밖의 오류는 일반 안내', async () => {
    const { router, workspaces, port } = setup();
    workspaces.answers.set('|false', new InputError('작업 공간 이름을 적어 주세요'));
    workspaces.answers.set('x: y|false', new Error('내부 오류 /secret/path'));

    await router.route('작업');
    await router.route('작업 x: y');

    expect(port.sent).toEqual(['[작업] 작업 공간 이름을 적어 주세요', FAILURE]);
  });

  test('리서치 사용법 오류는 예외 대신 답으로', async () => {
    const { router, research, port } = setup();
    research.answers.set('모호한 글', new InputError('프로젝트를 지정하세요'));

    await router.route('질의 모호한 글');

    expect(port.sent).toEqual(['[질의] 프로젝트를 지정하세요']);
  });

  test('대기 세션이 없을 때 모르는 글에는 명령 안내 한 번', async () => {
    const { router, issues, research, port } = setup();

    await router.route('오늘 점심 뭐 먹지');

    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toContain('이슈');
    expect(port.sent[0]).toContain('질문');
    expect(port.sent[0]).toContain('이슈 중단'); // 작업 중인 세션을 멈추는 명령도 안내한다
    expect(port.sent[0]).toBe(GUIDE);
    expect(issues.commands).toEqual([]);
    expect(research.submits).toEqual([]);
  });

  test('대기 중 모르는 글은 이슈 에이전트의 안내에 맡긴다', async () => {
    const { router, issues, port } = setup();
    issues.outcomes.set('잡담입니다', 'IGNORED');

    await router.route('잡담입니다');

    expect(port.sent).toEqual([]); // 대기 단계당 1회 안내는 IssueAgentService 가 한다
  });

  test('답변 글은 이슈 에이전트로 넘긴다', async () => {
    const { router, issues, port } = setup();
    issues.outcomes.set('진행', 'DELIVERED');

    await router.route('진행');

    expect(issues.replies).toEqual(['진행']);
    expect(port.sent).toEqual([]);
  });

  test('@AI 키워드는 더 이상 명령이 아니다', async () => {
    const { router, issues } = setup();

    await router.route('@AI 이슈 스캔');

    expect(issues.commands).toEqual([]);
    expect(issues.replies).toEqual(['@AI 이슈 스캔']); // 키워드 처리가 없으니 일반 글이다
  });

  test('첫 단어가 통째로 맞아야 명령이다', async () => {
    const { router, issues } = setup();
    await router.route('이슈목록 보여줘');
    expect(issues.commands).toEqual([]);
  });

  test('빈 글·빈칸뿐인 글은 아무것도 하지 않는다', async () => {
    const { router, issues, port } = setup();
    await router.route('   ');
    await router.route(null);
    expect(issues.replies).toEqual([]);
    expect(port.sent).toEqual([]);
  });

  test('명령 처리 실패는 내부 내용 없이 일반 안내로 답하고, 로그에도 글을 남기지 않는다', async () => {
    const { router, issues, port } = setup();
    issues.answers.set('스캔 비밀글ZZ', new Error('jdbc:postgresql://secret-host/db 연결 실패'));
    const logs = captureLogs();
    try {
      await router.route('이슈 스캔 비밀글ZZ');
    } finally {
      logs.restore();
    }

    expect(port.sent).toEqual([FAILURE]);
    expect(port.sent[0]).not.toContain('secret-host');
    for (const line of logs.lines()) {
      expect(line).not.toContain('secret-host');
      expect(line).not.toContain('비밀글ZZ');
    }
    expect(logs.lines().some((l) => l.includes('메신저 명령 처리 실패(분류 이슈, 길이 11): Error'))).toBe(true);
  });

  test('오류 안내 전송마저 실패해도 예외가 새지 않는다', async () => {
    const { router, issues, port } = setup();
    issues.answers.set('스캔', new Error('boom'));
    port.sendSelf = () => Promise.reject(new Error('전송 실패'));

    await router.route('이슈 스캔'); // 던지지 않는다

    expect(issues.commands).toEqual(['스캔']);
  });

  test('이슈 알림을 꺼도 명령의 답은 보낸다', async () => {
    const { router, issues, settings, port } = setup();
    settings.set(NOTIFY_OFF_KEY, NOTICE_ISSUE);
    issues.answers.set('상태', '진행 중 없음');

    await router.route('이슈 상태');

    expect(port.sent).toEqual(['[이슈] 진행 중 없음']); // 사용자가 친 명령의 답은 알림이 아니다
  });
});
