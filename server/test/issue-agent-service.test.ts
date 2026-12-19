import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { AgentTimeoutError, type RunRequest, type RunResult, UsageLimitError } from '../src/agent/coding-agent.ts';
import { parseIssueSpec } from '../src/issue/agent-service.ts';
import { DESIGN, type Harness, harness, type HarnessOptions, issue, result, SHA1, SUMMARY } from './support/issue-harness.ts';

const PASS = result('## 판정\nPASS\n## 근거\n- 요구 사항을 충족한다');
const FAIL = result('## 판정\nFAIL\n## 근거\n- 널 처리가 빠졌다\n## 수정 요청\n- A.java 의 널 확인');

let open: Harness[] = [];

function setup(options: HarnessOptions = {}, issues = [issue(1)]): Harness {
  const h = harness(options);
  h.github.add('acme/shop', issues);
  open.push(h);
  return h;
}

afterEach(() => {
  for (const h of open) {
    h.close();
  }
  open = [];
});

/** 상태 전이만(`A → B`). */
function states(h: Harness, sessionId = 1): string[] {
  return h
    .eventsOf(sessionId)
    .filter((e) => e.kind === 'STATE')
    .map((e) => e.message ?? '');
}

/** 스캔해서 설계 확인 대기까지. */
async function toDesignWait(h: Harness): Promise<void> {
  h.agent.script.push(result(DESIGN));
  await h.service.scan();
  await h.settle();
  expect(h.session(1).state).toBe('DESIGN_WAIT');
}

/** 설계 승인 → 수정 → 검증 통과 → 리뷰 확인 대기까지. */
async function toReviewWait(h: Harness): Promise<void> {
  await toDesignWait(h);
  h.agent.script.push(result(SUMMARY), PASS);
  expect(h.service.deliverReply('진행')).toBe('DELIVERED');
  await h.settle();
  expect(h.session(1).state).toBe('REVIEW_WAIT');
}

function lastSent(h: Harness): string {
  return h.sent.at(-1)?.text ?? '';
}

describe('이슈 참조 읽기', () => {
  test('owner/repo#n · repo#n · #n · 이슈 URL', () => {
    expect(parseIssueSpec('acme/shop#12')).toEqual({ path: 'acme/shop', number: 12 });
    expect(parseIssueSpec('shop#7')).toEqual({ path: 'shop', number: 7 });
    expect(parseIssueSpec('#3')).toEqual({ path: null, number: 3 });
    expect(parseIssueSpec('https://github.com/acme/shop/issues/45')).toEqual({ path: 'acme/shop', number: 45 });
    expect(parseIssueSpec('이것 좀 봐 https://github.example.com/a-b/c.d/issues/9 부탁')).toEqual({ path: 'a-b/c.d', number: 9 });
    expect(parseIssueSpec('그냥 글')).toBeNull();
    // PR 주소는 이슈가 아니다
    expect(parseIssueSpec('https://github.com/acme/shop/pull/45')).toBeNull();
  });
});

describe('이슈 에이전트: 처음부터 Draft PR 까지', () => {
  test('스캔 → 분석 → 설계 확인 → 수정 → 검증 → 리뷰 확인 → 푸시 → 완료', async () => {
    const h = setup();
    await toDesignWait(h);

    // 분석: 새 세션, 분석 도구, 기본 브랜치 기준 작업트리
    expect(h.git.calls).toContain('prepare acme/shop#1 develop');
    const analyze = h.agent.requests[0]!;
    expect(analyze.stage).toBe('ANALYZE');
    expect(analyze.resume).toBe(false);
    expect(analyze.sessionId).toBe('agent-session-1');
    expect(analyze.allowedTools).toEqual(h.config.analyzeTools);
    expect(analyze.cwd).toBe(h.git.sessionDir('acme/shop', 1));
    expect(analyze.prompt).toContain('--- 이슈 #1 ---');
    expect(analyze.systemAppend).toContain("'acme/shop'");

    const s = h.session(1);
    expect(s.designText).toBe(DESIGN);
    expect(s.workType).toBe('fix');
    expect(s.baseBranch).toBe('develop');
    expect(s.claudeSessionId).toBe('agent-session-1');

    // 설계안 알림: 확인 대기 대상(버튼용)이 실린다
    const design = h.sent.at(-1)!;
    expect(design.text).toContain('[이슈] 설계안 acme/shop#1 — 이슈 1');
    expect(design.text).toContain('## 브랜치 계획\nfix/1 ← develop 기준, PR → develop');
    expect(design.text).toContain('👉 답변: 「진행」(설계대로 수정)');
    expect(design.wait).toEqual({ sessionId: 1, ref: 'acme/shop#1', state: 'DESIGN_WAIT', generation: 1 });

    // 설계 승인 → 수정 → 검증 → 리뷰 확인
    h.agent.script.push(result(SUMMARY), PASS);
    expect(h.service.deliverReply('진행')).toBe('DELIVERED');
    await h.settle();

    const fix = h.agent.requests[1]!;
    expect(fix.stage).toBe('FIX');
    expect(fix.resume).toBe(true);
    expect(fix.sessionId).toBe('agent-session-1');
    expect(fix.allowedTools).toEqual(h.config.fixTools);
    const review = h.agent.requests[2]!;
    expect(review.stage).toBe('VERIFY');
    expect(review.resume).toBe(false);
    expect(review.sessionId).toBe('agent-session-2'); // 리뷰어는 새 세션
    expect(review.allowedTools).toEqual(h.config.verify.tools);
    expect(review.prompt).toBe('리뷰 요청 #1 1회차');
    expect(h.verifier.runs).toHaveLength(1);
    expect(h.verifier.runs[0]!.changed).toEqual(['A.java']);

    const reviewed = h.session(1);
    expect(reviewed.state).toBe('REVIEW_WAIT');
    expect(reviewed.changeSummary).toBe(SUMMARY);
    expect(reviewed.verifyRounds).toBe(1);
    expect(reviewed.verifyResult).toStartWith('✅ 검증 통과 (1회차)\n\n## 봇 검사\n');
    expect(reviewed.verifyResult).toContain('## 독립 리뷰\n## 판정\nPASS');
    const reviewMsg = h.sent.at(-1)!;
    expect(reviewMsg.text).toContain('[이슈] 수정 완료 acme/shop#1');
    expect(reviewMsg.text).toContain(
      '## 검증\n✅ 검증 통과 (1회차)\n리뷰어 근거: - 요구 사항을 충족한다\n자세한 검사 결과: http://localhost:8777/agent#s=1 (검증 탭)',
    );
    expect(reviewMsg.text).toContain('## git diff --stat\nA.java | 2 +-');
    expect(reviewMsg.wait).toEqual({ sessionId: 1, ref: 'acme/shop#1', state: 'REVIEW_WAIT', generation: 2 });

    // 리뷰 승인 → 푸시 → Draft PR → 이슈 코멘트 → 완료
    expect(h.service.deliverReply('진행')).toBe('DELIVERED');
    await h.settle();

    const done = h.session(1);
    expect(done.state).toBe('DONE');
    expect(done.branchName).toBe('fix/1');
    expect(done.commitSha).toBe(SHA1);
    expect(done.prUrl).toBe('https://github.com/acme/shop/pull/1');
    expect(h.git.pushed).toEqual([{ branch: 'fix/1', message: 'fix: 로그인 오류 수정\n\n널 확인을 추가했다.\n\nResolves #1' }]);
    expect(h.github.pulls).toHaveLength(1);
    const pr = h.github.pulls[0]!;
    expect(pr).toMatchObject({ repo: 'acme/shop', head: 'fix/1', base: 'develop', title: 'Draft: fix: 로그인 오류 수정', draft: true });
    expect(pr.description).toStartWith(
      '이슈: #1\n브랜치 `fix/1` (develop 기준) → `develop`\n\n## 변경 요약\n- A.java: 널 확인 추가\n\n## 검증 결과\n- gradlew test 통과',
    );
    expect(pr.description).not.toContain('Resolves'); // 닫기는 커밋 메시지가 한다
    expect(h.github.comments).toHaveLength(1);
    expect(h.github.comments[0]!.body).toContain(':robot: 수정 브랜치를 푸시했습니다: `fix/1` (abc1234)');
    expect(h.github.comments[0]!.body).toContain('PR: https://github.com/acme/shop/pull/1');
    expect(lastSent(h)).toBe(
      '[이슈] 완료 acme/shop#1 — 이슈 1\n브랜치: fix/1 (abc1234)\nhttps://github.com/acme/shop/tree/fix/1\nPR: https://github.com/acme/shop/pull/1',
    );
    // 작업트리를 치웠다
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);

    expect(states(h)).toEqual([
      'NEW → ANALYZING',
      'ANALYZING → DESIGN_WAIT',
      'DESIGN_WAIT → FIXING',
      'FIXING → VERIFYING',
      'VERIFYING → REVIEW_WAIT',
      'REVIEW_WAIT → PUSHING',
      'PUSHING → DONE',
    ]);
    // 화면이 읽는 고정 형식
    const log = h.log(1);
    expect(log).toContain('CLAUDE ▶ 분석 시작 (opus/high, 새 세션)');
    expect(log).toContain('CLAUDE ▶ 코드 수정 시작 (sonnet/medium, 세션 이어서)');
    expect(log).toContain('CLAUDE ▶ 독립 리뷰 시작 (haiku/low, 새 세션)');
    expect(log).toContain('CLAUDE ■ 코드 수정 완료 · 3턴 · 도구 5회 · 토큰 in=100 out=20 · 12s');
    expect(log).toContain('GIT 푸시 완료 abc1234 → origin/fix/1');
    expect(log).toContain('REMOTE Draft PR 생성: https://github.com/acme/shop/pull/1');
    // 알림함에도 남는다(메신저와 독립)
    expect(h.notifications.recent().some((n) => n.title.includes('완료 acme/shop#1'))).toBe(true);
  });

  test('스캔: 이미 세션이 있는 이슈·신뢰할 수 없는 작성자는 넣지 않는다', async () => {
    const h = setup({}, [issue(1), issue(2, { authorAssociation: 'NONE', author: 'stranger' }), issue(3, { labels: ['bug'] })]);
    h.agent.script.push(result(DESIGN));
    expect(await h.service.scan()).toBe(1);
    await h.settle();
    expect(await h.service.scan()).toBe(0);
    expect(h.sessions.recent(10).map((s) => s.issueNumber)).toEqual([1]);
    expect(h.sent[0]!.text).toBe('[이슈] 큐 추가: acme/shop#1 — 이슈 1\nhttps://github.com/acme/shop/issues/1');
  });

  test('꺼져 있으면 아무것도 하지 않는다', async () => {
    const h = setup({ env: { ISSUE_ENABLED: 'false' } });
    await h.service.start();
    expect(await h.service.scan()).toBe(0);
    expect(h.service.deliverReply('진행')).toBe('NO_WAITING');
    expect(h.service.injectReply('진행')).toBe('이슈 에이전트가 비활성 상태입니다.');
    expect(await h.service.command('상태')).toBe('이슈 에이전트가 비활성 상태입니다 (ISSUE_ENABLED=false).');
    expect(h.service.activeSessions()).toEqual([]);
    expect(h.github.calls).toEqual([]);
  });

  test('검증이 꺼져 있으면 수정 뒤 바로 리뷰 확인', async () => {
    const h = setup();
    h.verifier.on = false;
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(states(h).slice(-2)).toEqual(['DESIGN_WAIT → FIXING', 'FIXING → REVIEW_WAIT']);
    expect(lastSent(h)).not.toContain('## 검증\n');
  });

  test('PR·코멘트 실패는 완료를 막지 않고 알림에 적는다', async () => {
    const h = setup();
    await toReviewWait(h);
    h.github.failing.set('openPullRequest', new Error('GitHub API 422: 이미 있는 PR'));
    h.github.failing.set('comment', new Error('GitHub API 403'));
    h.service.deliverReply('진행');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('DONE');
    expect(s.prUrl).toBeNull();
    expect(lastSent(h)).toContain('\n⚠️ PR 생성 실패: GitHub API 422: 이미 있는 PR\n⚠️ 이슈 코멘트 실패: GitHub API 403');
  });

  test('같은 이름의 원격 브랜치가 있으면 -ai 를 붙인다', async () => {
    const h = setup();
    await toReviewWait(h);
    h.git.remoteBranches.add('fix/1');
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).branchName).toBe('fix/1-ai');
    expect(h.github.pulls[0]!.head).toBe('fix/1-ai');
  });
});

describe('이슈 에이전트: 확인 답변', () => {
  test('설계 피드백 → 같은 세션에서 다시 설계, 피드백의 작업 유형이 먼저', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(DESIGN.replace('fix 로그인 오류 수정', 'feature 새 기능')));
    expect(h.service.deliverReply('피드백: 작업 유형: refactor 로 해 줘')).toBe('DELIVERED');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('DESIGN_WAIT');
    expect(s.feedbackRounds).toBe(1);
    expect(s.workType).toBe('refactor');
    const revise = h.agent.requests[1]!;
    expect(revise.resume).toBe(true);
    expect(revise.stage).toBe('ANALYZE');
    expect(revise.prompt).toStartWith('사용자 피드백:\n');
    expect(lastSent(h)).toStartWith('[이슈] 설계안(수정 1) acme/shop#1\n\n');
    expect(lastSent(h)).toContain('refactor/1 ← develop 기준');
    expect(h.sent.at(-1)!.wait?.generation).toBe(2);
  });

  test('리뷰 피드백 → 추가 수정 → 다시 리뷰 확인', async () => {
    const h = setup();
    await toReviewWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.deliverReply('피드백: 테스트도 추가해 줘');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('REVIEW_WAIT');
    expect(s.feedbackRounds).toBe(1);
    expect(s.verifyRounds).toBe(2);
    expect(h.agent.requests[3]!.prompt).toStartWith('사용자 피드백:\n');
    expect(h.agent.requests[3]!.prompt).toContain('테스트도 추가해 줘');
    expect(h.log(1)).toContain('CLAUDE ▶ 추가 수정 1 시작 (sonnet/medium, 세션 이어서)');
    expect(h.git.pushed).toEqual([]);
  });

  test('화면의 「진행」+ 코멘트: 설계 확인에서는 추가 지시, 리뷰 확인에서는 푸시하지 않고 추가 수정', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    expect(h.service.injectReply('진행', 1, '로그도 남겨 줘')).toBe('acme/shop#1 에 답변을 전달했습니다: 진행 + 코멘트: 로그도 남겨 줘');
    await h.settle();
    expect(h.agent.requests[1]!.prompt).toEndWith(
      '사용자가 설계를 승인하면서 남긴 추가 지시(설계안과 어긋나면 이 지시가 우선):\n로그도 남겨 줘',
    );
    expect(h.session(1).state).toBe('REVIEW_WAIT');

    h.agent.script.push(result(SUMMARY), PASS);
    h.service.injectReply('진행', 1, '주석도 고쳐 줘');
    await h.settle();
    expect(h.git.pushed).toEqual([]);
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.agent.requests[3]!.prompt).toStartWith('사용자 피드백:\n주석도 고쳐 줘');
    expect(h.log(1)).toContain('INFO 진행과 함께 온 코멘트 — 푸시 전에 반영합니다(수정·검증 뒤 다시 리뷰 확인)');
  });

  test('화면 답변: 대상 세션이 대기 중이 아니면 받지 않는다', async () => {
    const h = setup();
    expect(h.service.injectReply('진행')).toBe('확인을 기다리는 세션이 없습니다.');
    expect(h.service.injectReply('진행', 9)).toBe('세션 9 은(는) 진행 중이 아닙니다. 화면을 새로고침해 주세요.');
    await toDesignWait(h);
    expect(h.service.injectReply('  ', 1)).toBe('답변 내용이 비어 있습니다.');
    // 접두어 없는 글도 화면에서는 피드백이다
    h.agent.script.push(result(DESIGN));
    expect(h.service.injectReply('캐시도 고려해 줘', 1)).toBe('acme/shop#1 에 답변을 전달했습니다: 캐시도 고려해 줘');
    await h.settle();
    expect(h.session(1).feedbackRounds).toBe(1);
  });

  test('메신저 글: 명령·「피드백:」만 답변으로 인정하고 나머지는 무시한다(안내는 단계당 한 번)', async () => {
    const h = setup();
    expect(h.service.deliverReply('진행')).toBe('NO_WAITING');
    await toDesignWait(h);
    const before = h.sent.length;
    expect(h.service.deliverReply('오늘 점심 뭐 먹을까요 다들')).toBe('IGNORED');
    expect(h.service.deliverReply('저녁은 뭐 먹을까요 다들')).toBe('IGNORED');
    expect(h.service.deliverReply('ㅋ')).toBe('IGNORED');
    await h.settle();
    expect(h.sent.length).toBe(before + 1);
    expect(lastSent(h)).toContain('방금 메시지는 적용하지 않았습니다: 「오늘 점심 뭐 먹을까요 다들」');
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.agent.requests).toHaveLength(1);
  });

  test('「상태」「diff」는 단계를 바꾸지 않는다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.service.deliverReply('상태');
    await h.settle();
    expect(lastSent(h)).toStartWith('[이슈] 진행 중 1/1건\n• acme/shop#1 — 이슈 1\n  상태: DESIGN_WAIT');
    h.service.deliverReply('diff');
    await h.settle();
    expect(lastSent(h)).toBe('[이슈] acme/shop#1 diff\n(아직 수정 전입니다)');
    expect(h.session(1).state).toBe('DESIGN_WAIT');
  });

  test('「검증」: 수정 없이 검증만 다시', async () => {
    const h = setup();
    await toReviewWait(h);
    h.agent.script.push(PASS);
    h.service.deliverReply('검증');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('REVIEW_WAIT');
    expect(s.verifyRounds).toBe(2);
    expect(s.feedbackRounds).toBe(0);
    expect(h.agent.requests).toHaveLength(4); // 분석·수정·리뷰·리뷰 — 수정은 다시 돌지 않았다
    expect(states(h).slice(-2)).toEqual(['REVIEW_WAIT → VERIFYING', 'VERIFYING → REVIEW_WAIT']);
  });

  test('검증을 말하는 피드백은 검증 재실행이 아니라 피드백이다', async () => {
    const h = setup();
    await toReviewWait(h);
    // 잘못을 짚는 글, 「피드백:」 을 붙여 쓴 글(접두어를 떼면 명령처럼 읽혀도), 화면 입력 — 모두 추가 수정으로 간다
    const feedback: [() => unknown, string][] = [
      [() => h.service.deliverReply('피드백: 검증 로직이 틀렸어요'), '검증 로직이 틀렸어요'],
      [() => h.service.deliverReply('피드백: 검증 단계 설명을 README 에 써 줘'), '검증 단계 설명을 README 에 써 줘'],
      [() => h.service.injectReply('입력값 검증이 빠졌어요', 1), '입력값 검증이 빠졌어요'],
    ];
    let round = 0;
    for (const [send, text] of feedback) {
      h.agent.script.push(result(SUMMARY), PASS);
      send();
      await h.settle();
      round += 1;
      expect(h.session(1).state).toBe('REVIEW_WAIT');
      expect(h.session(1).feedbackRounds).toBe(round);
      const fix = h.agent.requests.at(-2)!;
      expect(fix.stage).toBe('FIX');
      expect(fix.prompt).toContain(text);
    }
  });

  test('낡은 버튼: 대기 상태·세대가 다르면 적용하지 않는다', async () => {
    const h = setup();
    await toDesignWait(h);
    expect(h.service.staleWaitState(1, 'DESIGN_WAIT', 1)).toBeNull();
    expect(h.service.staleWaitState(9, 'DESIGN_WAIT', 1)).toBe('없음');
    // 피드백으로 새 설계안이 나온 뒤: 같은 상태지만 세대가 다르다
    h.agent.script.push(result(DESIGN));
    h.service.deliverReply('피드백: 다시');
    await h.settle();
    expect(h.service.replyFromChoice(1, 'DESIGN_WAIT', 1, '진행')).toBe('DESIGN_WAIT(새 결과)');
    expect(h.service.staleWaitState(1, 'REVIEW_WAIT', 2)).toBe('DESIGN_WAIT');
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    // 지금 세대의 버튼은 적용된다
    h.agent.script.push(result(SUMMARY), PASS);
    expect(h.service.replyFromChoice(1, 'DESIGN_WAIT', 2, '진행')).toBeNull();
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });

  test('피드백 처리 중에 들어온 「진행」은 새 결과에 적용하지 않는다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(DESIGN));
    expect(h.service.deliverReply('피드백: 다시 봐 줘')).toBe('DELIVERED');
    expect(h.service.deliverReply('진행')).toBe('DELIVERED'); // 같은 세대로 접수된다
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.agent.requests).toHaveLength(2);
    expect(h.sent.some((m) => m.text.includes('앞 답변을 처리하는 사이 새 결과가 나와 이 답변은 적용하지 않았습니다: 「진행」'))).toBe(
      true,
    );
  });

  test('「진행」이 두 번 오면 뒤의 것은 버린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.deliverReply('진행');
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.git.pushed).toEqual([]); // 둘째 「진행」이 리뷰를 승인하지 않았다
    expect(h.sent.some((m) => m.text.includes('앞선 답변으로 단계가 바뀌어 이 답변은 적용하지 않았습니다: 「진행」'))).toBe(true);
  });

  test('대기 세션이 둘이면 답변 앞에 대상이 있어야 한다', async () => {
    const h = setup({ env: { ISSUE_CONCURRENCY: '2' } }, [issue(1), issue(7)]);
    h.agent.script.push(result(DESIGN), result(DESIGN));
    await h.service.scan();
    await h.settle();
    expect(h.sessions.findWaiting().map((s) => s.issueNumber)).toEqual([1, 7]);

    expect(h.service.deliverReply('진행')).toBe('NEEDS_REF');
    expect(h.service.deliverReply('진행')).toBe('NEEDS_REF'); // 안내는 한 번만
    await h.settle();
    expect(h.sent.filter((m) => m.text.includes('답변 앞에 대상을 붙여 주세요')).length).toBe(1);
    expect(lastSent(h)).toContain('확인 대기 중인 이슈가 2건이라 답변 앞에 대상을 붙여 주세요.');
    expect(lastSent(h)).toContain('(대기: #1(shop), #7(shop))');
    expect(h.service.injectReply('진행')).toBe('확인 대기 중인 세션이 2건입니다. 대상 세션을 지정해 주세요: acme/shop#1, acme/shop#7');

    h.agent.script.push(result(SUMMARY), PASS);
    expect(h.service.deliverReply('#7 진행')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.session(2).state).toBe('REVIEW_WAIT');
  });

  test('확인 대기가 길어지면 간격마다 다시 알린다', async () => {
    const h = setup({ env: { ISSUE_WAIT_REMIND_MS: '3600000' } });
    await toDesignWait(h);
    const before = h.sent.length;
    h.service.remindWaiting();
    await h.settle();
    expect(h.sent.length).toBe(before); // 아직 한 시간이 안 됐다
    h.clock.now += 2 * 3_600_000;
    h.service.remindWaiting();
    h.service.remindWaiting(); // 방금 알렸으면 다시 알리지 않는다
    await h.settle();
    expect(h.sent.length).toBe(before + 1);
    expect(lastSent(h)).toStartWith('[이슈] ⏰ acme/shop#1 설계안 확인을 2시간째 기다리고 있습니다.');
    expect(h.sent.at(-1)!.wait).toEqual({ sessionId: 1, ref: 'acme/shop#1', state: 'DESIGN_WAIT', generation: 1 });
  });
});

describe('이슈 에이전트: 검증 실패', () => {
  test('리뷰어 FAIL → 같은 수정 세션에 자동 재수정 → 통과', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), FAIL, result(SUMMARY), PASS);
    h.service.deliverReply('진행');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('REVIEW_WAIT');
    expect(s.verifyRounds).toBe(2);
    expect(s.feedbackRounds).toBe(0); // 자동 재수정은 사용자 피드백 회차가 아니다
    const auto = h.agent.requests[3]!;
    expect(auto.stage).toBe('FIX');
    expect(auto.resume).toBe(true);
    expect(auto.sessionId).toBe('agent-session-1');
    expect(auto.prompt).toStartWith('자동 검증에서 실패했습니다.');
    expect(auto.prompt).toContain('## 독립 리뷰\n## 판정\nFAIL');
    expect(h.sent.some((m) => m.text === '[이슈] 검증 실패 → 자동 재수정 1/2 (acme/shop#1)')).toBe(true);
    expect(h.log(1)).toContain('ERROR ❌ 검증 실패 (1회차) — 리뷰어 FAIL');
    expect(s.verifyResult).toStartWith('✅ 검증 통과 (2회차)');
  });

  test('봇 검사 실패가 상한까지 이어지면 실패 내역과 함께 리뷰 확인으로 올린다', async () => {
    const h = setup({ env: { ISSUE_VERIFY_MAX_RETRIES: '1' } });
    h.verifier.checks = [{ name: '빌드', ok: false, skipped: false, output: 'error: 컴파일 실패', elapsedMs: 4000 }];
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS, result(SUMMARY), PASS);
    h.service.deliverReply('진행');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('REVIEW_WAIT');
    expect(s.verifyRounds).toBe(2);
    expect(s.verifyResult).toStartWith('❌ 검증 실패 (2회차)');
    expect(lastSent(h)).toContain('❌ 검증 실패 (2회차) — 자동 재수정 상한(1회) 도달. 실패 내역을 보고 피드백을 주거나 중단해 주세요.');
    expect(h.log(1)).toContain('ERROR [FAIL] 빌드 (4s)');
    expect(h.log(1)).toContain('ERROR ❌ 검증 실패 (2회차) — 봇 검사 실패');
  });

  test('리뷰어 판정을 읽지 못하면 봇 검사 결과만으로 통과시킨다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), result('잘 모르겠습니다'));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).verifyResult).toContain('## 독립 리뷰 (판정 불명)\n잘 모르겠습니다');
    expect(lastSent(h)).toContain('✅ 검증 통과 (1회차) — 리뷰어 판정을 읽지 못해 봇 검사 결과만 반영');
  });

  test('리뷰어가 상한을 넘기거나 오류로 끝나도 끝난 수정을 버리지 않는다', async () => {
    for (const failure of [new AgentTimeoutError(false, 3_600_000, 40, 3_600_000), new Error('claude(agent) 실패 (exit=1)')]) {
      const h = setup();
      await toDesignWait(h);
      h.agent.script.push(result(SUMMARY), failure);
      h.service.deliverReply('진행');
      await h.settle();

      const s = h.session(1);
      expect(s.state).toBe('REVIEW_WAIT');
      expect(s.verifyResult).toStartWith('✅ 검증 통과 (1회차)');
      expect(s.verifyResult).toContain('## 독립 리뷰 (판정 불명)\n(리뷰어 실행 실패 — 판정 없음) ');
      expect(h.git.calls.some((c) => c.startsWith('cleanup'))).toBe(false); // 작업트리가 남아 있다
      expect(h.alerts).toEqual([]);
      expect(h.log(1).some((line) => line.startsWith('ERROR 독립 리뷰 실패(판정 없이 진행): '))).toBe(true);
      expect(lastSent(h)).toContain('리뷰어 판정을 읽지 못해 봇 검사 결과만 반영');
    }
  });

  test('리뷰어를 끄면 봇 검사만 한다', async () => {
    const h = setup({ env: { ISSUE_VERIFY_REVIEWER: 'false' } });
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.agent.requests).toHaveLength(2);
    expect(h.session(1).verifyResult).not.toContain('독립 리뷰');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });
});

describe('이슈 에이전트: 중단·실패', () => {
  test('확인 대기에서 「중단」 → ABORTED, 작업트리 정리', async () => {
    const h = setup();
    await toDesignWait(h);
    h.service.deliverReply('중단');
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('ABORTED');
    expect(s.lastError).toBe('사용자 요청');
    expect(h.git.calls).toContain('cleanup acme/shop#1');
    expect(lastSent(h)).toBe('[이슈] 중단됨 acme/shop#1 (사용자 요청). 작업트리를 정리했습니다. 다시 시작: 이슈 acme/shop#1');
    expect(await h.service.abortSession(1)).toBe('acme/shop#1 는 이미 종료된 세션입니다 (ABORTED).');
    expect(await h.service.abortSession(99)).toBe('세션을 찾을 수 없습니다.');
  });

  test('수정 중 중단: 에이전트를 끝내고, 그 실패를 중단으로 읽는다', async () => {
    const h = setup();
    await toDesignWait(h);
    let release!: (r: RunResult) => void;
    let fail!: (e: Error) => void;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    h.agent.script.push(
      () =>
        new Promise<RunResult>((resolve, reject) => {
          release = resolve;
          fail = reject;
          started();
        }),
    );
    h.agent.killable.add('agent-session-1');
    h.service.deliverReply('진행');
    await running;
    expect(h.session(1).state).toBe('FIXING');
    expect(h.service.busySessionIds()).toEqual([1]);
    expect(h.service.injectReply('진행', 1)).toBe('acme/shop#1 는 지금 FIXING 단계라 답변을 받지 않습니다.');

    expect(await h.service.abortSession(1)).toBe('acme/shop#1 중단 요청을 접수했습니다. (실행 중이던 작업을 종료합니다)');
    expect(h.agent.killed).toEqual(['agent-session-1']);
    fail(new Error('claude(agent) 실패 (exit=143)'));
    await h.settle();
    void release;

    const s = h.session(1);
    expect(s.state).toBe('ABORTED');
    expect(h.alerts).toEqual([]); // 실패로 알리지 않는다
    expect(states(h).at(-1)).toBe('FIXING → ABORTED');
    expect(h.log(1)).toContain('INFO 중단 요청 — 실행 중인 Claude 프로세스 종료');
  });

  test('푸시 직전에 들어온 중단: 커밋·푸시하지 않고 중단한다', async () => {
    const h = setup();
    await toReviewWait(h);
    // 「진행」 뒤 원격 브랜치를 확인하는 동안 중단이 들어온다
    h.git.before.set('remoteBranchExists', async () => {
      expect(h.session(1).state).toBe('PUSHING');
      expect(await h.service.abortSession(1)).toStartWith('acme/shop#1 중단 요청을 접수했습니다.');
    });
    h.service.deliverReply('진행');
    await h.settle();

    expect(h.session(1).state).toBe('ABORTED');
    expect(h.git.pushed).toEqual([]);
    expect(h.github.pulls).toEqual([]);
    expect(h.alerts).toEqual([]);
    expect(states(h).slice(-2)).toEqual(['REVIEW_WAIT → PUSHING', 'PUSHING → ABORTED']);
  });

  test('푸시 전 요약을 만드는 세션도 중단이 끝낸다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(new AgentTimeoutError(false, 1, 1, 1)); // 요약 없이 리뷰 확인으로
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');

    h.agent.script.push(async (request) => {
      h.agent.killable.add(request.sessionId);
      expect(await h.service.abortSession(1)).toBe('acme/shop#1 중단 요청을 접수했습니다. (실행 중이던 작업을 종료합니다)');
      expect(h.agent.killed).toContain(request.sessionId);
      throw new Error('claude(agent) 실패 (exit=143)');
    });
    h.service.deliverReply('진행');
    await h.settle();

    expect(h.session(1).state).toBe('ABORTED');
    expect(h.git.pushed).toEqual([]);
  });

  test('분석 실패 → FAILED, 오류 알림, 다음 건으로', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    h.agent.script.push(new Error('claude(agent) 실패 (exit=1): 알 수 없는 오류'), result(DESIGN));
    await h.service.scan();
    await h.settle();
    const s = h.session(1);
    expect(s.state).toBe('FAILED');
    expect(s.lastError).toBe('분석 단계: claude(agent) 실패 (exit=1): 알 수 없는 오류');
    expect(h.alerts).toEqual(['이슈 에이전트 acme/shop#1 분석 단계']);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 실패 acme/shop#1 (분석 단계)\n'))).toBe(true);
    // 자리가 비어 다음 건이 바로 시작됐다
    expect(h.session(2).state).toBe('DESIGN_WAIT');
  });

  test('에이전트가 오류 결과를 돌려주면 분석 실패', async () => {
    const h = setup();
    h.agent.script.push(result('API Error: 500', { error: true }));
    await h.service.scan();
    await h.settle();
    expect(h.session(1).state).toBe('FAILED');
    expect(h.session(1).lastError).toBe('분석 단계: 분석 실패: API Error: 500');
  });

  test('분석 시작 때 작성자를 다시 확인한다(스캔 뒤 바뀐 이슈)', async () => {
    const h = setup();
    h.agent.script.push(result(DESIGN));
    h.git.before.set('prepare', () => {});
    const original = h.github.issues.get('acme/shop')!;
    await h.service.scan(); // 세션은 만들어졌고 분석은 뒤에서 돈다
    h.github.issues.set('acme/shop', [issue(1, { authorAssociation: 'NONE', author: 'stranger' })]);
    await h.settle();
    void original;
    expect(h.session(1).state).toBe('FAILED');
    expect(h.session(1).lastError).toContain('신뢰할 수 없는 작성자의 이슈라 분석하지 않습니다');
    expect(h.agent.requests).toEqual([]);
  });

  test('푸시 실패는 세션을 죽이지 않는다 — 리뷰 확인으로 돌아가 다시 시도', async () => {
    const h = setup();
    await toReviewWait(h);
    h.git.failing.set('commitAndPush', new Error('git push 실패: 권한 없음'));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(lastSent(h)).toStartWith('[이슈] ⚠️ 푸시 실패 acme/shop#1\ngit push 실패: 권한 없음\n변경은 보존되어 있습니다.');
    h.git.failing.clear();
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('DONE');
  });

  test('작업트리에 변경이 없으면 푸시하지 않는다', async () => {
    const h = setup();
    await toReviewWait(h);
    h.git.stat = '';
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(lastSent(h)).toBe("[이슈] 작업트리에 변경이 없어 푸시할 내용이 없습니다. 피드백을 주시거나 '중단'해 주세요.");
    expect(h.git.pushed).toEqual([]);
  });

  test('다시 띄우면: 작업 중이던 세션은 실패로, 대기 중인 세션은 그대로, 선분석은 큐로', async () => {
    const h = setup({ env: { ISSUE_CONCURRENCY: '3' } });
    const make = (n: number, state: string) =>
      h.sessions.insertIgnore({
        projectPath: 'acme/shop',
        issueNumber: n,
        issueTitle: `이슈 ${n}`,
        issueUrl: '',
        defaultBranch: 'develop',
        state,
      })!;
    const fixing = make(1, 'FIXING');
    const waiting = make(2, 'REVIEW_WAIT');
    const preparing = make(3, 'PREPARING');
    await h.service.start();
    expect(h.session(fixing.id).state).toBe('FAILED');
    expect(h.session(fixing.id).lastError).toBe('봇 재기동으로 중단됨(상태 FIXING)');
    expect(h.session(waiting.id).state).toBe('REVIEW_WAIT');
    expect(h.session(preparing.id).state).toBe('NEW');
    expect(h.git.calls.filter((c) => c.startsWith('cleanup'))).toEqual(['cleanup acme/shop#1', 'cleanup acme/shop#3']);
    expect(h.log(waiting.id)).toEqual(['INFO 봇 재기동 — 대기 상태 유지, 답변을 계속 받습니다']);
  });
});

describe('이슈 에이전트: 상한·사용량 한도', () => {
  const limit = () => new UsageLimitError("You've hit your session limit", new Date(Date.UTC(2026, 10, 16, 5, 20)), 3);

  test('분석 중 한도 → 큐로 되돌리고, 한도 동안은 새로 시작하지 않는다', async () => {
    const h = setup();
    h.agent.script.push(limit());
    await h.service.scan();
    await h.settle();
    expect(h.session(1).state).toBe('NEW');
    expect(h.alerts).toEqual(['Claude 사용량 한도 (리셋 null)']); // 한도 알림 한 번뿐 — 실패로 알리지 않는다
    expect(states(h)).toEqual(['NEW → ANALYZING', 'ANALYZING → NEW']);

    h.usage.limited = true;
    await h.service.scan();
    await h.settle();
    expect(h.session(1).state).toBe('NEW');
    expect(h.agent.requests).toHaveLength(1);

    h.usage.limited = false;
    h.agent.script.push(result(DESIGN));
    await h.service.scan();
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
  });

  test('스캔 라벨이 비어 있어도 주기가 큐의 세션을 다시 시작한다', async () => {
    const h = setup({ env: { ISSUE_LABEL: '' } });
    h.agent.script.push(limit());
    expect(await h.service.command('acme/shop#1')).toContain('acme/shop#1');
    await h.settle();
    expect(h.session(1).state).toBe('NEW'); // 한도로 큐에 되돌아갔다

    h.agent.script.push(result(DESIGN));
    expect(await h.service.scan()).toBe(0); // 라벨로 찾지는 않는다
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
  });

  test('수정 중 한도 + 변경 있음 → 리뷰 확인에 두고, 한도가 풀리면 자동으로 잇는다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(limit());
    h.service.deliverReply('진행');
    await h.settle();
    const paused = h.session(1);
    expect(paused.state).toBe('REVIEW_WAIT');
    expect(paused.changeSummary).toStartWith('## 중단 안내\n⏱ Claude 사용량 한도 도달');
    expect(h.log(1).some((l) => l.startsWith('ERROR 수정 단계 중단: Claude 사용량 한도 도달'))).toBe(true);

    h.agent.script.push(result(SUMMARY), PASS);
    await h.service.scan(); // 주기 스캔이 한도가 풀린 것을 보고 잇는다
    await h.settle();
    const resumed = h.session(1);
    expect(resumed.state).toBe('REVIEW_WAIT');
    expect(resumed.changeSummary).toBe(SUMMARY);
    expect(h.agent.requests[2]!.prompt).toStartWith('사용자 피드백:\n이어서 진행 — 사용량 한도로 중단됐던 작업을');
    expect(h.sent.some((m) => m.text === '[이슈] 사용량 한도가 풀려 acme/shop#1 을(를) 자동으로 이어갑니다 (수정 계속).')).toBe(true);
  });

  test('수정 중 한도 + 변경 없음 → 설계 확인으로 되돌린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.git.stat = '';
    h.usage.untilText = '14:20';
    h.agent.script.push(limit());
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(lastSent(h)).toBe('[이슈] 사용량 한도로 수정을 시작하지 못했습니다 acme/shop#1. 리셋(14:20) 후 「진행」으로 다시 시작하세요.');
    expect(h.alerts).toEqual(['Claude 사용량 한도 (리셋 14:20)']);
  });

  test('리뷰어가 한도에 걸리면 판정 없이 리뷰 확인으로 올리고, 풀리면 검증을 다시 돌린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), limit());
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.session(1).verifyResult).toContain('(리뷰어 실행 불가 — 사용량 한도 도달, 판정 없음.');

    h.agent.script.push(PASS);
    await h.service.scan();
    await h.settle();
    expect(h.session(1).verifyRounds).toBe(2);
    expect(h.session(1).verifyResult).toContain('## 독립 리뷰\n## 판정\nPASS');
    expect(h.sent.some((m) => m.text.endsWith('(검증 재실행).'))).toBe(true);
  });

  test('수정 상한 초과: 변경을 보존한 채 리뷰 확인으로, 「진행」이면 요약을 새로 만들어 푸시한다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(new AgentTimeoutError(false, 4 * 3_600_000, 120, 4 * 3_600_000));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.session(1).changeSummary).toContain('이어서 하려면 「피드백: 이어서 진행」');
    expect(h.alerts).toEqual([]);

    h.agent.script.push(result(SUMMARY));
    h.service.deliverReply('진행');
    await h.settle();
    const done = h.session(1);
    expect(done.state).toBe('DONE');
    const regen = h.agent.requests[2]!;
    expect(regen.stage).toBe('ANALYZE');
    expect(regen.resume).toBe(false);
    expect(regen.prompt).toStartWith('작업트리의 변경을 보고 보고서를 작성하세요(코드를 수정하지 마세요).');
    expect(h.git.pushed[0]!.message).toStartWith('fix: 로그인 오류 수정\n');
    expect(done.changeSummary).toStartWith(`${SUMMARY}\n\n## 중단 안내\n⏱`);
  });

  test('수정 상한 초과 + 변경 없음 → 실패', async () => {
    const h = setup();
    await toDesignWait(h);
    h.git.stat = '';
    h.agent.script.push(new AgentTimeoutError(true, 45 * 60_000, 2, 50 * 60_000));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('FAILED');
    expect(h.alerts).toEqual(['이슈 에이전트 acme/shop#1 FIXING 단계']);
  });

  test('요약이 없는데 요약 생성도 실패하면 기본 커밋 제목으로 올린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(new AgentTimeoutError(false, 1, 1, 1));
    h.service.deliverReply('진행');
    await h.settle();
    h.agent.script.push(new Error('요약 세션 실패'));
    h.service.deliverReply('진행');
    await h.settle();
    expect(h.session(1).state).toBe('DONE');
    expect(h.git.pushed[0]!.message).toBe('fix: 이슈 1 (#1)\n\nResolves #1');
  });
});

describe('이슈 에이전트: 큐와 선분석', () => {
  test('동시 처리 1건: 앞 건이 끝나야 다음 건이 시작된다', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    h.agent.script.push(result(DESIGN));
    expect(await h.service.scan()).toBe(2);
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.session(2).state).toBe('NEW');
    expect(h.service.statusText()).toBe(
      '진행 중 1/1건\n• acme/shop#1 — 이슈 1\n  상태: DESIGN_WAIT · 피드백 0회\n다음 대기: acme/shop#2 — 이슈 2',
    );
    expect(h.service.nextSession()?.id).toBe(2);
    expect(h.service.activeSession()?.id).toBe(1);

    h.agent.script.push(result(DESIGN));
    h.service.deliverReply('중단');
    await h.settle();
    expect(h.session(2).state).toBe('DESIGN_WAIT');
  });

  test('선분석: 확인을 기다리는 동안 다음 건을 미리 분석하고, 자리가 나면 바로 보여 준다', async () => {
    const h = setup({ env: { ISSUE_PREFETCH: 'true' } }, [issue(1), issue(2)]);
    // 분석과 선분석이 함께 돈다 — 어느 쪽이 먼저 에이전트를 부르는지에 기대지 않는다
    const byIssue = (request: RunRequest) =>
      result(request.prompt.includes('--- 이슈 #2 ---') ? DESIGN.replace('fix 로그인 오류 수정', 'feature 둘째') : DESIGN);
    h.agent.script.push(byIssue, byIssue);
    await h.service.scan();
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    const ready = h.session(2);
    expect(ready.state).toBe('READY');
    expect(ready.workType).toBe('feature');
    expect(states(h, 2)).toEqual(['NEW → PREPARING', 'PREPARING → READY']);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 다음 이슈 선분석 완료: acme/shop#2'))).toBe(true);
    expect(h.service.statusText()).toEndWith('다음 대기: acme/shop#2 — 이슈 2 (설계 준비됨)');

    h.service.deliverReply('중단');
    await h.settle();
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    expect(h.agent.requests).toHaveLength(2); // 다시 분석하지 않았다
    expect(lastSent(h)).toStartWith('[이슈] 설계안 acme/shop#2 — 이슈 2');
    expect(h.log(2)).toContain('INFO 선분석 결과 제시 — 사용자 확인 대기');
  });

  test('대기열의 세션은 줄을 기다리지 않고 바로 중단된다', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    h.agent.script.push(result(DESIGN));
    await h.service.scan();
    await h.settle();
    expect(await h.service.abortSession(2)).toBe('acme/shop#2 중단 요청을 접수했습니다.');
    expect(h.session(2).state).toBe('ABORTED');
    expect(h.session(2).lastError).toBe('사용자 요청(대시보드)');
    expect(states(h, 2)).toEqual(['NEW → ABORTED']);
  });
});

describe('이슈 에이전트: 명령과 화면', () => {
  test('`이슈 owner/repo#n`: 수동 시작, 끝난 세션은 처음부터 다시', async () => {
    const h = setup({}, [issue(1, { labels: [] })]);
    expect(await h.service.command('')).toStartWith('이슈 에이전트 명령:');
    expect(await h.service.command('엉뚱한 글')).toStartWith('이슈를 인식하지 못했습니다. 형식: owner/repo#123 또는 이슈 URL\n');
    expect(await h.service.command('other/repo#1')).toStartWith("대상 프로젝트에서 'other/repo' 를 찾지 못했습니다: [acme/shop]");
    expect(await h.service.command('shop#9')).toStartWith('이슈 조회 실패: ');

    h.agent.script.push(result(DESIGN));
    expect(await h.service.command('shop#1')).toBe('acme/shop#1 (이슈 1) 를 큐에 넣었습니다. 곧 분석을 시작합니다.');
    await h.settle();
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(await h.service.command('acme/shop#1')).toBe('acme/shop#1 는 이미 진행 중입니다 (상태 DESIGN_WAIT).');

    expect(await h.service.command('중단')).toBe('acme/shop#1 중단 요청을 접수했습니다.');
    await h.settle();
    expect(h.session(1).state).toBe('ABORTED');
    expect(await h.service.command('중단')).toBe('진행 중인 이슈가 없습니다.');

    h.agent.script.push(result(DESIGN));
    expect(await h.service.command('https://github.com/acme/shop/issues/1')).toBe(
      'acme/shop#1 (이슈 1) 를 큐에 넣었습니다. 곧 분석을 시작합니다.',
    );
    await h.settle();
    const again = h.session(1);
    expect(again.state).toBe('DESIGN_WAIT');
    expect(again.lastError).toBeNull();
    // 앞 실행의 활동 로그는 지운다
    expect(h.log(1)[0]).toBe('INFO 수동 재시작 (이슈 https://github.com/acme/shop/issues/1)');
    expect(states(h)).toEqual(['ABORTED → NEW', 'NEW → ANALYZING', 'ANALYZING → DESIGN_WAIT']);
  });

  test('`이슈 스캔·목록·프로젝트`', async () => {
    const h = setup({}, []);
    expect(await h.service.command('스캔')).toBe("이슈 스캔 완료 — 새 이슈 없음(대상 1개 프로젝트, 라벨 'ai-fix').");
    expect(await h.service.command('목록')).toBe('세션 이력이 없습니다.');
    expect(await h.service.command('프로젝트')).toStartWith('대상 프로젝트(1개): acme/shop\n');
    h.github.issues.set('acme/shop', [issue(1)]);
    h.agent.script.push(result(DESIGN));
    expect(await h.service.command('scan')).toBe('이슈 스캔 완료 — 1건 큐 추가.');
    await h.settle();
    expect(await h.service.command('목록')).toBe('최근 세션:\n• acme/shop#1 [DESIGN_WAIT] 이슈 1');
  });

  test('화면에서 이슈 등록: 바로 시작하면 라벨을 붙여 만들고 큐에 넣는다', async () => {
    const h = setup({}, []);
    expect(await h.service.createIssue('acme/shop', '  ', '', true)).toEqual({ ok: false, result: '제목을 입력해 주세요.' });
    expect(await h.service.createIssue('acme/shop', 'x'.repeat(256), '', true)).toEqual({ ok: false, result: '제목은 255자까지입니다.' });
    expect((await h.service.createIssue('other/repo', '제목', '', true)).ok).toBe(false);

    const plain = await h.service.createIssue('shop', '문서 오타', '본문', false);
    expect(plain).toEqual({
      ok: true,
      ref: 'acme/shop#100',
      url: 'https://github.com/acme/shop/issues/100',
      result: 'acme/shop#100 이슈를 등록했습니다(라벨 없음 — 에이전트는 시작하지 않습니다).',
    });
    expect(h.github.created[0]).toEqual({ repo: 'acme/shop', title: '문서 오타', description: '본문', labels: null });
    expect(h.sessions.recent(10)).toEqual([]);

    h.agent.script.push(result(DESIGN));
    const started = await h.service.createIssue('acme/shop', '로그인 오류', '', true);
    expect(started.ok).toBe(true);
    expect(started.result).toBe('이슈를 등록했습니다. acme/shop#101 (로그인 오류) 를 큐에 넣었습니다. 곧 분석을 시작합니다.');
    expect(h.github.created[1]!.labels).toBe('ai-fix');
    await h.settle();
    expect(h.sessions.findByIssue('acme/shop', 101)?.state).toBe('DESIGN_WAIT');
  });

  test('이슈 목록: 세션 상태와 처리할 수 없는 사유를 붙인다', async () => {
    const h = setup({}, [issue(1), issue(2, { authorAssociation: 'NONE', author: 'stranger' })]);
    await toDesignWait(h);
    const list = await h.service.openIssueList('shop');
    expect(list.ok).toBe(true);
    if (!list.ok) {
      return;
    }
    expect(list).toMatchObject({ project: 'acme/shop', target: true, archived: false, label: 'ai-fix' });
    expect(list.issues[0]).toEqual({
      iid: 1,
      title: '이슈 1',
      labels: ['ai-fix'],
      author: 'me',
      webUrl: 'https://github.com/acme/shop/issues/1',
      sessionId: 1,
      state: 'DESIGN_WAIT',
      active: true,
    });
    expect(list.issues[1]!.blocked).toContain('작성자 stranger 의 저장소 관계(NONE)');
    expect(list.issues[1]!.sessionId).toBeUndefined();
  });

  test('변경 내용 조회: 수정 중·리뷰 확인은 작업트리 diff, 푸시 뒤는 커밋', async () => {
    const h = setup();
    await toDesignWait(h);
    expect((await h.service.diffFor(1, 1000)).diff).toBeNull(); // 아직 수정 전
    expect(await h.service.diffFor(99, 1000)).toEqual({ diff: null, head: null, missing: false });
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.deliverReply('진행');
    await h.settle();
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: h.git.diffText, head: null, missing: false });
    h.service.deliverReply('diff');
    await h.settle();
    expect(lastSent(h)).toBe(`[이슈] acme/shop#1 diff\n${h.git.diffText}`);
    h.service.deliverReply('진행');
    await h.settle();
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: `commit ${SHA1}\n${h.git.diffText}`, head: null, missing: false });
    expect(existsSync(join(h.git.repoDir('acme/shop'), '.git'))).toBe(true);
  });

  test('실행 정보: 도는 에이전트 세션(리뷰어 포함)을 세션 id 로 돌려준다', async () => {
    const h = setup();
    await toDesignWait(h);
    expect(h.service.runningInfo().size).toBe(0);
    const info = { model: 'sonnet', effort: 'medium', stage: 'FIX' as const, startedAt: 1 };
    h.agent.running.set('agent-session-1', info);
    expect([...h.service.runningInfo()]).toEqual([[1, info]]);
    expect(h.service.concurrency()).toBe(1);
    expect(h.service.isBusy()).toBe(false);
  });

  test('참고 저장소: 분석 때 받아 두고 시스템 프롬프트로 안내한다', async () => {
    const h = setup({ projects: ['acme/shop', 'acme/lib'] }, [issue(1, { description: '## 참고 저장소\n- acme/lib' })]);
    h.github.add('acme/lib', [], { defaultBranch: 'main' });
    await toDesignWait(h);
    expect(h.git.calls).toContain('prepareReference acme/lib@main');
    const request: RunRequest = h.agent.requests[0]!;
    expect(request.systemAppend).toContain('참고 저장소(읽기 전용)');
    expect(request.systemAppend).toContain('- acme/lib (main 브랜치): ');
    // 작업 디렉터리 밖에서 읽을 수 있는 곳은 참고 저장소뿐이다(3.8.2)
    expect(request.readDirs).toEqual([resolve(join(h.git.root, 'acme__lib__ref', 'main'))]);
    expect(request.writeDirs ?? []).toEqual([]);
  });

  test('참고 저장소: 수정·검증 리뷰어·변경 요약 세션에도 같은 자리를 연다(PR #46 검수 — 시험 빈틈)', async () => {
    const h = setup({ projects: ['acme/shop', 'acme/lib'] }, [issue(1, { description: '## 참고 저장소\n- acme/lib' })]);
    h.github.add('acme/lib', [], { defaultBranch: 'main' });
    const ref = [resolve(join(h.git.root, 'acme__lib__ref', 'main'))];
    // 수정 → 검증(독립 리뷰어)
    await toReviewWait(h);
    const [analyze, fix, verify] = h.agent.requests;
    expect([analyze!.stage, fix!.stage, verify!.stage]).toEqual(['ANALYZE', 'FIX', 'VERIFY']);
    for (const req of [analyze!, fix!, verify!]) {
      expect(req.readDirs, req.stage).toEqual(ref);
    }
    // 요약이 없는 채 「진행」하면 요약 세션(ANALYZE)이 다시 돈다 — 그 세션도 같은 자리
    const s = h.session(1);
    s.changeSummary = null;
    h.sessions.update(s);
    h.agent.script.push(result(SUMMARY));
    h.service.deliverReply('진행');
    await h.settle();
    const regen = h.agent.requests.at(-1)!;
    expect(regen.prompt).toStartWith('작업트리의 변경을 보고 보고서를 작성하세요');
    expect(regen.readDirs).toEqual(ref);
  });

  test('참고 저장소가 없으면 밖의 읽을 자리도 없다(분석·수정·검증·변경 요약 모두 같은 길)', async () => {
    const h = setup();
    await toDesignWait(h);
    expect(h.agent.requests[0]!.readDirs).toEqual([]);
  });
});
