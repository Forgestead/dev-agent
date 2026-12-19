import { afterEach, describe, expect, test } from 'bun:test';

import {
  AgentError,
  AgentTimeoutError,
  type ReviewFinding,
  type ReviewPass,
  type ReviewRequest,
  type ReviewRun,
  UsageLimitError,
} from '../src/agent/coding-agent.ts';
import { findingsOf } from '../src/issue/review-store.ts';
import {
  REASON_AUTOMATION_OFF,
  REASON_CI_PASSED,
  REASON_LOCAL_REVIEW_OFF,
  REASON_LOCAL_REVIEW_PASSED,
  REASON_LOCAL_TRIED_PASSED,
  REASON_REVIEW_EMPTY,
  REASON_REVIEW_OFF,
  REASON_REVIEW_PASSED,
  REASON_REVIEW_REPEAT,
  REASON_TRIED_PASSED,
  reasonReviewBroken,
  reasonReviewed,
  reasonReviewedBroken,
  reasonTriedFailed,
} from '../src/issue/texts.ts';
import {
  type AgentStep,
  ciRun,
  DESIGN,
  editing,
  fakeSha,
  type Harness,
  harness,
  type HarnessOptions,
  issue,
  result,
  SHA1,
  SUMMARY,
} from './support/issue-harness.ts';

/**
 * PR 리뷰(3.6.0) 상태 기계 시험: CI 통과 → PR_REVIEWING → 병합 대기 / 리뷰 지적 수정(PR_FIXING) → CI → 리뷰.
 * 리뷰 엔진은 가짜(`FakeAgent.review` — `reviewScript`)다. 가짜 git 은 푸시하면 작업트리가 깨끗해지게 켜 둔다(`pushCleans`) —
 * 리뷰는 PR head 그대로인 깨끗한 작업트리만 리뷰한다.
 */

const PASS = result('## 판정\nPASS\n## 근거\n- 요구 사항을 충족한다');
const FIXED = result('## 변경 요약\n- A.java: 널 확인 추가\n## 검증 결과\n- gradlew test 통과\n## 반박\n없음');
const BASE = 'ba5e'.padEnd(40, '0');

let open: Harness[] = [];

function setup(options: HarnessOptions = {}, issues = [issue(1)]): Harness {
  const h = harness(options);
  h.github.add('acme/shop', issues);
  h.automation.setPrAutomation(true); // 리뷰 수준은 기본값(low)
  h.git.pushCleans = true;
  open.push(h);
  return h;
}

afterEach(() => {
  for (const h of open) {
    h.close();
  }
  open = [];
});

function states(h: Harness, sessionId = 1): string[] {
  return h
    .eventsOf(sessionId)
    .filter((e) => e.kind === 'STATE')
    .map((e) => e.message ?? '');
}

function lastSent(h: Harness): string {
  return h.sent.at(-1)?.text ?? '';
}

async function check(h: Harness): Promise<void> {
  h.service.checkPrs();
  await h.settle();
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`기다림 초과: ${what}`);
}

/** 설계 → 수정 → 검증 → 리뷰 확인 「진행」 → 푸시 → PR → CI_WAIT. */
async function toCiWait(h: Harness, id = 1, next: readonly AgentStep[] = []): Promise<void> {
  h.agent.script.push(result(DESIGN));
  await h.service.scan();
  await h.settle();
  h.agent.script.push(result(SUMMARY), PASS);
  h.service.injectReply('진행', id);
  await h.settle();
  expect(h.session(id).state).toBe('REVIEW_WAIT');
  h.agent.script.push(...next);
  h.service.injectReply('진행', id);
  await h.settle();
  expect(h.session(id).state).toBe('CI_WAIT');
}

/** PR 의 CI 를 통과로 두고 한 번 확인한다(칸이 있으면 그 자리에서 리뷰가 돈다). */
async function passCi(h: Harness, pr = 1): Promise<void> {
  h.github.setPr(pr, { checks: [ciRun('test', 'SUCCESS')] });
  await check(h);
}

const finding = (over: Partial<ReviewFinding> = {}): ReviewFinding => ({
  file: 'A.java',
  line: 10,
  severity: 'important',
  summary: '널 확인이 빠져 로그인 요청이 500 으로 끝난다',
  scenario: 'user 가 null 인 요청',
  ...over,
});

const pass = (findings: readonly ReviewFinding[] | null, over: Partial<ReviewPass> = {}): ReviewPass => ({
  engine: 'code-review',
  ran: true,
  why: null,
  raw:
    findings === null
      ? null
      : findings.length === 0
        ? '(none)'
        : findings.map((f) => `${f.file}:${f.line} — ${f.severity} — ${f.summary}`).join('\n'),
  findings,
  capped: false,
  denials: 0,
  toolErrors: 0,
  ...over,
});

/** 리뷰 한 번의 답: 주 차례(+ 더 줄 차례). */
function reviewed(findings: readonly ReviewFinding[] | null, over: Partial<ReviewPass> = {}, more: readonly ReviewPass[] = []): ReviewRun {
  const main = pass(findings, over);
  return { passes: [main, ...more], result: result(main.raw ?? '', { turns: 2, toolCalls: 4 }) };
}

const CLEAN = (): ReviewRun => reviewed([]);
const reviewComments = (h: Harness): string[] => h.github.comments.map((c) => c.body).filter((b) => b.includes('Dev Agent 리뷰'));
const fixRuns = (h: Harness): number => h.agent.requests.filter((r) => r.stage === 'FIX').length;

describe('PR 리뷰: CI 통과 뒤', () => {
  test('통과 → 병합 대기 — 리뷰 요청·기록·PR 코멘트·알림 하나', async () => {
    const h = setup();
    await toCiWait(h);
    const sent = h.sent.length;
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'success',
      waitReason: REASON_REVIEW_PASSED,
      reviewFixRounds: 0,
      mergeManual: true,
    });
    expect(states(h).slice(-2)).toEqual(['CI_WAIT → PR_REVIEWING', 'PR_REVIEWING → MERGE_WAIT']);
    // 리뷰 요청: PR 작업트리·merge-base·수준 low·규칙 없음, 새 세션 id
    expect(h.agent.reviewRequests).toHaveLength(1);
    const req = h.agent.reviewRequests[0]!;
    expect(req).toMatchObject({ cwd: h.git.sessionDir('acme/shop', 1), base: BASE, level: 'low', rules: null });
    expect(req.sessionId).not.toBe(s.claudeSessionId);
    expect(h.git.calls).toContain('fetchBase develop');
    expect(h.git.calls).toContain('mergeBase origin/develop');
    // 기록 한 행
    const rows = h.reviews.listFor(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      round: 1,
      headSha: SHA1,
      baseSha: BASE,
      patchId: 'f00d'.padEnd(40, '0'),
      engine: 'code-review',
      level: 'low',
      ranOk: true,
      why: null,
      raw: '(none)',
      verdict: 'pass',
      rebuttal: null,
    });
    expect(h.service.reviewsOf(1)).toMatchObject([
      { round: 1, headSha: SHA1, verdict: 'pass', findings: [], engine: 'code-review', level: 'low' },
    ]);
    // PR 코멘트 하나
    expect(reviewComments(h)).toHaveLength(1);
    expect(h.github.comments.at(-1)).toMatchObject({ repo: 'acme/shop', number: 1 });
    expect(reviewComments(h)[0]).toStartWith('🤖 **Dev Agent 리뷰 1회차** · `abc1234` · code-review/low\n\n**판정: 통과**');
    // 알림은 병합 대기 하나(리뷰 통과를 따로 알리지 않는다)
    expect(h.sent).toHaveLength(sent + 1);
    expect(lastSent(h).split('\n')[0]).toBe('[이슈] 병합 대기 acme/shop#1: CI·리뷰 통과 — 자동 병합 꺼짐, 사람 확인');
    expect(h.sent.at(-1)!.wait).toMatchObject({ state: 'MERGE_WAIT', sha: SHA1 });
    expect(h.notifications.recent()[0]!.level).toBe('wait');
    // 실행 이름은 화면 스테퍼가 리뷰 칸으로 묶는 「PR 리뷰」로 시작한다(화면 계약)
    const log = h.log(1);
    expect(log).toContain('INFO CI 통과 — 리뷰 차례를 기다립니다');
    expect(log).toContain('CLAUDE ▶ PR 리뷰 1회차 시작 (haiku/low, 새 세션, 수준 low)');
    expect(log.some((l) => l.startsWith('CLAUDE ■ PR 리뷰 1회차 완료 · 2턴 · 도구 4회 · 토큰 in=100 out=20'))).toBe(true);
    expect(log).toContain('INFO PR 리뷰 1회차 판정: 통과');
    expect(log).toContain('REMOTE PR #1 에 리뷰 1회차 코멘트 남김');
  });

  test('지적 → 리뷰 지적 반영 → CI → 리뷰 통과', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(
      reviewed([
        finding(),
        finding({ line: 40, severity: 'nit', summary: '변수 이름이 모호하다', scenario: null }),
        finding({ file: 'B.java', summary: '범위 밖' }),
      ]),
    );
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    await passCi(h);
    // 리뷰가 지적 → 같은 수정 세션이 고쳐 새 head 로 CI 확인
    let s = h.session(1);
    expect(s).toMatchObject({
      state: 'CI_WAIT',
      headSha: fakeSha(2),
      ciState: 'pending',
      reviewFixRounds: 1,
      ciFixRounds: 0,
      waitReason: null,
    });
    expect(states(h).slice(-3)).toEqual(['CI_WAIT → PR_REVIEWING', 'PR_REVIEWING → PR_FIXING', 'PR_FIXING → CI_WAIT']);
    const req = h.agent.requests.at(-1)!;
    expect(req).toMatchObject({ stage: 'FIX', resume: true, sessionId: 'agent-session-1' });
    expect(req.prompt).toStartWith('PR #1(fix/1 → develop)을 리뷰한 결과 고쳐야 할 지적이 있습니다. 자동 수정 1/2회차입니다.');
    expect(req.prompt).toContain(
      '--- 고칠 지적(1건) ---\n- A.java:10 — 널 확인이 빠져 로그인 요청이 500 으로 끝난다 — 실패하는 경우: user 가 null 인 요청\n',
    );
    expect(req.prompt).toContain('--- 참고(고치지 않아도 됩니다) ---\n- A.java:40 — 변수 이름이 모호하다\n');
    expect(req.prompt).not.toContain('범위 밖');
    expect(req.prompt).toContain('## 반박');
    expect(h.git.calls).toContain('syncToRemote fix/1');
    expect(h.git.pushed.at(-1)).toEqual({ branch: 'fix/1', message: 'fix: 리뷰 지적 반영 (#1, 1회차)' });
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 리뷰 지적 반영 시작 acme/shop#1 (1/2회차)\n지적 1건'))).toBe(true);
    expect(lastSent(h)).toStartWith(
      '[이슈] 리뷰 지적 반영 푸시 acme/shop#1 (1회차) — head abc1235\nPR: https://github.com/acme/shop/pull/1',
    );
    expect(
      h.notifications
        .recent()
        .slice(0, 2)
        .map((n) => n.level),
    ).toEqual(['info', 'info']);
    // 실행 이름은 화면 스테퍼가 CI 칸 묶음으로 보는 「리뷰 지적 반영」으로 시작한다(화면 계약)
    expect(h.log(1)).toContain('CLAUDE ▶ 리뷰 지적 반영 1회차 시작 (sonnet/medium, 세션 이어서)');
    // 그 리뷰 행: 판정 fail, 수정으로 넘긴 지적에 「고침」
    const first = h.reviews.listFor(1)[0]!;
    expect(first).toMatchObject({ round: 1, headSha: SHA1, verdict: 'fail', why: '범위 밖 지적 1건(세지 않음)', rebuttal: null });
    expect(findingsOf(first).map((f) => [f.file, f.severity, f.inRange, f.disposition])).toEqual([
      ['A.java', 'important', true, 'fix'],
      ['A.java', 'nit', true, null],
      ['B.java', 'important', false, null],
    ]);
    expect(reviewComments(h)[0]).toContain('**판정: 지적 1건**');

    // 새 head 는 다시 CI → 리뷰
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    s = h.session(1);
    expect(s).toMatchObject({ state: 'MERGE_WAIT', headSha: fakeSha(2), waitReason: REASON_REVIEW_PASSED, reviewFixRounds: 1 });
    expect(h.agent.reviewRequests).toHaveLength(2);
    expect(h.reviews.listFor(1).map((r) => [r.round, r.headSha, r.verdict])).toEqual([
      [2, fakeSha(2), 'pass'],
      [1, SHA1, 'fail'],
    ]);
    expect(reviewComments(h)).toHaveLength(2);
    expect(h.log(1)).toContain('CLAUDE ▶ PR 리뷰 2회차 시작 (haiku/low, 새 세션, 수준 low)');
  });

  test('수정 세션이 반박하면(바꾼 것 없음) 사람에게 — 그 지적에 「반박」을 적는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    h.agent.script.push(result('## 변경 요약\n없음\n## 반박\nuser 는 필터에서 이미 확인한다(AuthFilter.java:22)'));
    await passCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      reviewFixRounds: 1,
      waitReason: '리뷰 지적에 반박 — 사람 판단: user 는 필터에서 이미 확인한다(AuthFilter.java:22)',
    });
    expect(h.git.pushed).toHaveLength(1);
    const row = h.reviews.listFor(1)[0]!;
    expect(row.rebuttal).toBe('user 는 필터에서 이미 확인한다(AuthFilter.java:22)');
    expect(findingsOf(row)[0]!.disposition).toBe('rebutted');
    // 바꾼 것도 반박도 없으면 「고칠 것을 찾지 못함」 — 처리는 적지 않는다
    const h2 = setup();
    await toCiWait(h2);
    h2.agent.reviewScript.push(reviewed([finding()]));
    h2.agent.script.push(FIXED);
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '고칠 것을 찾지 못함' });
    expect(findingsOf(h2.reviews.listFor(1)[0]!)[0]!.disposition).toBeNull();
  });

  test('앞에서 반박한 지적이 새 head 의 리뷰에 또 나오면 다시 고치게 하지 않고 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    h.agent.script.push(result('## 변경 요약\n없음\n## 반박\n의도된 동작입니다'));
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    // 사람이 다른 것을 고치게 한다 → 새 head → CI → 리뷰가 같은 지적(줄이 조금 밀림)을 또 낸다
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    h.service.injectReply('로그 문구를 한국어로 바꿔 주세요', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
    const fixes = fixRuns(h);
    h.agent.reviewScript.push(reviewed([finding({ line: 12, summary: '전혀 다른 말로 적은 같은 자리의 지적' })]));
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_REPEAT, reviewFixRounds: 1 });
    expect(fixRuns(h)).toBe(fixes);
    expect(h.reviews.listFor(1)[0]).toMatchObject({ round: 2, verdict: 'fail' });
  });

  test('리뷰 지적 수정 반복 상한을 다 쓰면 사람에게, 0 이면 리뷰 지적은 늘 사람에게', async () => {
    const h = setup();
    h.automation.setReviewFixMax(1);
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2), reviewFixRounds: 1 });
    h.agent.reviewScript.push(reviewed([finding({ line: 80, summary: '다른 자리의 새 지적: 세션을 닫지 않는다' })]));
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', reviewFixRounds: 1, waitReason: '리뷰 지적 — 자동 수정 1회를 다 씀' });
    expect(h.git.pushed).toHaveLength(2);

    const h2 = setup();
    h2.automation.setReviewFixMax(0);
    await toCiWait(h2);
    h2.agent.reviewScript.push(reviewed([finding()]));
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', reviewFixRounds: 0, waitReason: '리뷰 지적 — 자동 수정 0회를 다 씀' });
    expect(fixRuns(h2)).toBe(1); // 처음의 수정뿐
  });

  test('고쳤지만 일부는 반박했으면 고침으로 적고 반박 글도 남긴다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding(), finding({ line: 90, summary: '세션을 닫지 않는다' })]));
    h.agent.script.push(
      editing(h.git, ['A.java'], result('## 변경 요약\n- A.java: 널 확인\n## 반박\n90줄은 try-with-resources 가 닫습니다')),
    );
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
    const row = h.reviews.listFor(1)[0]!;
    expect(findingsOf(row).map((f) => f.disposition)).toEqual(['fix', 'fix']);
    expect(row.rebuttal).toBe('90줄은 try-with-resources 가 닫습니다');
  });

  test('처리·반박을 적으면 세션도 함께 고쳐 쓴다 — 화면은 세션의 상태·고친 시각이 바뀔 때만 리뷰 기록을 다시 읽는다(화면 계약)', async () => {
    // 반박: 병합 대기로 옮겨 가며 고친 시각이 바뀐다
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    let seen = 0;
    h.agent.script.push(() => {
      seen = h.session(1).updatedAt.getTime(); // 수정 세션이 도는 동안(PR_FIXING)의 고친 시각
      return result('## 변경 요약\n없음\n## 반박\n의도된 동작입니다');
    });
    await passCi(h);
    expect(findingsOf(h.reviews.listFor(1)[0]!)[0]!.disposition).toBe('rebutted');
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(1).updatedAt.getTime()).toBeGreaterThan(seen);
    // 고쳐 올린 직후 중단이 들어와 상태를 못 바꾸는 길에서도 세션을 쓴다(봇이 올린 SHA 를 적는다)
    const h2 = setup();
    await toCiWait(h2);
    h2.agent.reviewScript.push(reviewed([finding()]));
    h2.agent.script.push(editing(h2.git, ['A.java'], FIXED));
    let before = 0;
    h2.git.before.set('pushFollowUp', async () => {
      before = h2.session(1).updatedAt.getTime();
      await h2.service.abortSession(1);
    });
    await passCi(h2);
    expect(findingsOf(h2.reviews.listFor(1)[0]!)[0]!.disposition).toBe('fix');
    expect(h2.session(1).state).toBe('ABORTED');
    expect(JSON.parse(h2.session(1).pushedShas)).toEqual([SHA1, fakeSha(2)]);
    expect(h2.session(1).updatedAt.getTime()).toBeGreaterThan(before);
  });

  test('리뷰 지적 수정의 실패(시간 초과)는 CI 수정과 같이 사람에게 — 실패로 닫지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    h.agent.script.push(new AgentTimeoutError(false, 4 * 3_600_000, 12, 4 * 3_600_000));
    await passCi(h);
    const s = h.session(1);
    expect(s.state).toBe('MERGE_WAIT');
    expect(s.waitReason).toStartWith('수정 세션 실패: claude(agent) 타임아웃');
    expect(findingsOf(h.reviews.listFor(1)[0]!)[0]!.disposition).toBeNull();
  });

  test('CI 가 없어 검사 명령으로 통과한 PR 도 리뷰한다', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await check(h);
    h.clock.now += 3 * 60_000; // 2분 유예 지남
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'local_success', waitReason: REASON_LOCAL_REVIEW_PASSED });
    expect(h.log(1)).toContain('INFO 검사 명령 통과 — 리뷰 차례를 기다립니다');
    expect(h.agent.reviewRequests).toHaveLength(1);
  });

  test('병합 대기에서 사람이 고치게 한 새 head 도 CI 뒤에 리뷰한다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    h.service.injectReply('주석을 더해 주세요', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2), reviewFixRounds: 0 });
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.reviews.listFor(1).map((r) => [r.round, r.headSha])).toEqual([
      [2, fakeSha(2)],
      [1, SHA1],
    ]);
  });
});

describe('PR 리뷰: 온전하지 않은 리뷰·범위 밖 지적', () => {
  test('주 차례가 온전하지 않으면 한 번 더 — 두 번째가 온전하면 그것으로 판정한다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed(null, { ran: false, why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다' }), CLEAN());
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.agent.reviewRequests).toHaveLength(2);
    expect(h.agent.reviewRequests[0]!.sessionId).not.toBe(h.agent.reviewRequests[1]!.sessionId);
    expect(h.reviews.listFor(1)).toHaveLength(1); // 회차는 하나다
    expect(h.log(1)).toContain('ERROR 리뷰가 온전하지 않음(리뷰가 이 PR 범위의 diff 를 읽지 않았습니다) — 한 번 더 돌립니다');
    expect(h.log(1)).toContain('CLAUDE ▶ PR 리뷰 1회차 시작 (haiku/low, 새 세션, 수준 low, 다시)');
  });

  test('두 번 다 온전하지 않으면 판정 없이 사람에게 — 통과로 치지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    const broken = (): ReviewRun => reviewed(null, { ran: false, why: 'Skill 도구가 없습니다(슬래시 명령 꺼짐)', raw: null });
    h.agent.reviewScript.push(broken(), broken());
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewBroken('Skill 도구가 없습니다(슬래시 명령 꺼짐)') });
    expect(h.agent.reviewRequests).toHaveLength(2);
    expect(h.reviews.listFor(1)[0]).toMatchObject({ verdict: 'none', ranOk: false, why: 'Skill 도구가 없습니다(슬래시 명령 꺼짐)' });
    expect(reviewComments(h)[0]).toContain('**판정 없음** — Skill 도구가 없습니다(슬래시 명령 꺼짐). 사람이 확인해 주세요.');
    expect(h.log(1)).toContain('ERROR PR 리뷰 1회차 판정: 판정 없음 — Skill 도구가 없습니다(슬래시 명령 꺼짐)');
    expect(fixRuns(h)).toBe(1);
  });

  test('돌기는 했는데 원문을 읽지 못해도(findings 없음) 다시 돌리고, 끝내 못 읽으면 판정 없음', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed(null, { raw: '횡설수설' }), reviewed(null, { raw: '또 횡설수설' }));
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewBroken('리뷰 결과를 읽지 못했습니다') });
    expect(h.reviews.listFor(1)[0]).toMatchObject({ verdict: 'none', ranOk: false, raw: '또 횡설수설' });
  });

  test('범위 밖 파일의 지적만 있으면 통과, 범위 밖 지적이 출력 상한을 채웠으면 판정 없음', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding({ file: 'lib/Other.java' })]));
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.reviews.listFor(1)[0]).toMatchObject({ verdict: 'pass', why: '범위 밖 지적 1건(세지 않음)' });
    expect(reviewComments(h)[0]).toContain('| `lib/Other.java:10` | important | 범위 밖 — 세지 않음 |');

    const h2 = setup();
    await toCiWait(h2);
    const outside = [1, 2, 3, 4].map((n) => finding({ file: `lib/Other${n}.java` }));
    h2.agent.reviewScript.push(reviewed(outside, { capped: true }));
    await passCi(h2);
    const why = '범위 밖 지적 4건이 출력 상한을 채움 — 범위 안 지적이 밀려났을 수 있음';
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewBroken(why) });
    expect(h2.reviews.listFor(1)[0]).toMatchObject({ verdict: 'none', ranOk: true, why });
    expect(h2.agent.reviewRequests).toHaveLength(1); // 온전히 돌았으니 다시 돌리지 않는다
  });

  test('맞춤 규칙: 규칙 본문을 넘기고 규칙 차례의 지적도 센다 — 규칙 차례가 온전하지 않으면 판정 없음', async () => {
    const h = setup();
    h.rules.text = '## 로그\n토큰을 로그에 쓰지 않는다';
    await toCiWait(h);
    const rulePass = pass([finding({ line: 55, summary: '토큰을 로그에 쓴다' })], { engine: 'rules' });
    h.agent.reviewScript.push(reviewed([], {}, [rulePass]));
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    await passCi(h);
    expect(h.agent.reviewRequests[0]!.rules).toBe('## 로그\n토큰을 로그에 쓰지 않는다');
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2), reviewFixRounds: 1 });
    const row = h.reviews.listFor(1)[0]!;
    expect(row.raw).toBe('(none)\n\n--- rules ---\nA.java:55 — important — 토큰을 로그에 쓴다');
    expect(findingsOf(row)).toMatchObject([{ source: 'rules', file: 'A.java', line: 55, disposition: 'fix' }]);
    expect(reviewComments(h)[0]).toContain('| `A.java:55` | important (규칙) | 토큰을 로그에 쓴다 |');
    // 수정 세션에는 지적과 함께 그 규칙 본문이 간다 — 규칙은 저장소에 없어서, 지적만 받으면 「그런 규칙이 없다」며 반박한다(issue:smoke --rule 실측)
    const fixPrompt = h.agent.requests.at(-1)!.prompt;
    expect(fixPrompt).toContain('--- 이 프로젝트의 PR 리뷰 규칙 ---\n## 로그\n토큰을 로그에 쓰지 않는다\n');
    expect(fixPrompt).toContain('- [리뷰 규칙] A.java:55 — 토큰을 로그에 쓴다');

    const h2 = setup();
    h2.rules.text = '규칙';
    await toCiWait(h2);
    h2.agent.reviewScript.push(reviewed([], {}, [pass(null, { engine: 'rules', ran: false, why: '결과를 읽지 못했습니다' })]));
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: reasonReviewBroken('규칙 검토가 온전하지 않음: 결과를 읽지 못했습니다'),
    });
    expect(h2.agent.reviewRequests).toHaveLength(1); // 주 차례는 온전했다 — 다시 돌리지 않는다
    // 규칙을 줬는데 규칙 차례가 아예 돌아오지 않아도 통과로 치지 않는다
    const h3 = setup();
    h3.rules.text = '규칙';
    await toCiWait(h3);
    h3.agent.reviewScript.push(CLEAN());
    await passCi(h3);
    expect(h3.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewBroken('규칙 검토가 온전하지 않음') });
  });

  test('다시 돌릴 때 앞에서 온전했던 규칙 차례는 다시 돌리지 않는다', async () => {
    const h = setup();
    h.rules.text = '규칙';
    await toCiWait(h);
    const rulePass = pass([finding({ severity: 'nit', summary: '규칙: 이름' })], { engine: 'rules' });
    h.agent.reviewScript.push(reviewed(null, { raw: '읽지 못할 글' }, [rulePass]), CLEAN());
    await passCi(h);
    expect(h.agent.reviewRequests.map((r) => r.rules)).toEqual(['규칙', null]);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(findingsOf(h.reviews.listFor(1)[0]!)).toMatchObject([{ source: 'rules', severity: 'nit' }]);
  });
});

describe('PR 리뷰: 리뷰하지 않는 경우', () => {
  test('수준 off — 리뷰 없이 병합 대기(3.5.1 과 같다)', async () => {
    const h = setup();
    h.automation.setReviewLevel('off');
    await toCiWait(h);
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_REVIEW_OFF });
    expect(h.agent.reviewRequests).toHaveLength(0);
    expect(h.reviews.countFor(1)).toBe(0);
    expect(states(h).at(-1)).toBe('CI_WAIT → MERGE_WAIT');

    const h2 = setup();
    h2.automation.setReviewLevel('off');
    h2.verifier.command = 'npm test';
    await toCiWait(h2);
    await check(h2);
    h2.clock.now += 3 * 60_000;
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'local_success', waitReason: REASON_LOCAL_REVIEW_OFF });
  });

  test('PR 뒤 자동화를 껐으면 리뷰하지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.automation.setPrAutomation(false);
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_AUTOMATION_OFF });
    expect(h.agent.reviewRequests).toHaveLength(0);
  });

  test('리뷰 설정 파일을 바꾼 PR 은 리뷰 세션을 띄우지 않는다 — 대소문자·깊이·.gitattributes', async () => {
    for (const [files, shown] of [
      [['src/A.java', 'docs/Claude.md'], 'docs/Claude.md'],
      [['.claude/settings.json', 'A.java'], '.claude/settings.json'],
      [['A.java', 'sub/.gitattributes'], 'sub/.gitattributes'],
      // 이름을 바꿔 옮긴 것: 이름 바꾸기를 찾지 않은 목록에는 옛 이름이 남는다
      [['CLAUDE.md', 'docs/old.md'], 'CLAUDE.md'],
      [['AGENTS.md', 'pkg/REVIEW.md'], 'AGENTS.md, pkg/REVIEW.md'],
    ] as const) {
      const h = setup();
      await toCiWait(h);
      h.git.rangeFiles = [...files];
      await passCi(h);
      expect(h.session(1)).toMatchObject({
        state: 'MERGE_WAIT',
        waitReason: `리뷰 설정 파일이 바뀜(${shown}) — 자동 리뷰를 건너뜀, 사람 확인`,
      });
      expect(h.agent.reviewRequests).toHaveLength(0);
      expect(h.reviews.countFor(1)).toBe(0);
      expect(reviewComments(h)).toHaveLength(0);
    }
  });

  test('범위가 비었거나 변경이 너무 크면 리뷰하지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.git.rangeFiles = [];
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_EMPTY });
    expect(h.agent.reviewRequests).toHaveLength(0);

    const h2 = setup();
    await toCiWait(h2);
    h2.git.rangeLines = 8001;
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '변경이 커서 리뷰하지 않음(8001줄, 상한 8000줄) — 사람 확인' });
    expect(h2.agent.reviewRequests).toHaveLength(0);
    // 상한까지는 리뷰한다
    const h3 = setup();
    await toCiWait(h3);
    h3.git.rangeLines = 8000;
    h3.agent.reviewScript.push(CLEAN());
    await passCi(h3);
    expect(h3.agent.reviewRequests).toHaveLength(1);
  });

  test('바뀐 파일이 모두 시험 파일이면 low 대신 medium 으로 리뷰한다', async () => {
    const h = setup();
    await toCiWait(h);
    h.git.rangeFiles = ['src/test/java/ATest.java', 'web/a.test.ts'];
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    expect(h.agent.reviewRequests[0]!.level).toBe('medium');
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.reviews.listFor(1)[0]).toMatchObject({ level: 'medium', why: '시험 파일만 바뀌어 medium 으로', verdict: 'pass' });
    expect(reviewComments(h)[0]).toContain('code-review/medium');
    // 코드 파일이 섞여 있으면 설정 그대로, 설정이 medium 이면 medium
    const h2 = setup();
    await toCiWait(h2);
    h2.git.rangeFiles = ['src/test/java/ATest.java', 'A.java'];
    h2.agent.reviewScript.push(CLEAN());
    await passCi(h2);
    expect(h2.agent.reviewRequests[0]!.level).toBe('low');
    const h3 = setup();
    h3.automation.setReviewLevel('medium');
    await toCiWait(h3);
    h3.agent.reviewScript.push(CLEAN());
    await passCi(h3);
    expect(h3.agent.reviewRequests[0]!.level).toBe('medium');
    expect(h3.reviews.listFor(1)[0]).toMatchObject({ level: 'medium', why: null });
  });

  test('작업트리가 PR head 가 아니거나 안 올린 변경이 남아 있으면 리뷰하지 않는다(P7)', async () => {
    const h = setup();
    await toCiWait(h);
    h.git.treeHead = 'd'.repeat(40);
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(1).waitReason).toStartWith('리뷰하지 않음 — 작업트리가 PR head 와 다름');
    expect(h.agent.reviewRequests).toHaveLength(0);
    expect(h.log(1)).toContain('ERROR 리뷰하지 않음 — 작업트리 HEAD(ddddddd)가 PR head(abc1234)와 다름');

    const h2 = setup();
    await toCiWait(h2);
    h2.git.setWork(['A.java', 'B.java']); // 끊긴 수정이 남긴 변경
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '리뷰하지 않음 — 작업트리에 안 올린 변경이 남음: A.java, B.java',
    });
    expect(h2.agent.reviewRequests).toHaveLength(0);
    expect(h2.reviews.countFor(1)).toBe(0);
  });

  test('기준 브랜치를 받지 못하거나 merge-base 를 못 구하면 사람에게 — CI 확인으로 되돌리지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.git.failing.set('mergeBase', new Error('fatal: Not a valid object name origin/develop'));
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(1).waitReason).toBe(reasonReviewBroken('fatal: Not a valid object name origin/develop'));
    expect(h.log(1).some((l) => l.startsWith('ERROR PR 리뷰 중 오류: fatal: Not a valid object name'))).toBe(true);
    expect(h.agent.reviewRequests).toHaveLength(0);

    // 기준 브랜치 받기 실패(필수 체크가 있어 CI 판정은 기준 브랜치를 받지 않는다 — 리뷰의 범위 준비에서만 실패한다)
    const h2 = setup();
    h2.github.required = ['test'];
    await toCiWait(h2);
    h2.git.failing.set('fetchBase', new Error('fatal: unable to access origin'));
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'success',
      waitReason: reasonReviewBroken('기준 브랜치 develop 받기 실패: fatal: unable to access origin'),
    });
    expect(states(h2).slice(-2)).toEqual(['CI_WAIT → PR_REVIEWING', 'PR_REVIEWING → MERGE_WAIT']);
    expect(h2.git.calls).not.toContain('mergeBase origin/develop');
    expect(h2.agent.reviewRequests).toHaveLength(0);
    expect(h2.reviews.countFor(1)).toBe(0);
    // 다음 확인이 다시 리뷰로 집지 않는다
    h2.git.failing.delete('fetchBase');
    h2.clock.now += 11 * 60_000;
    await check(h2);
    expect(h2.session(1).state).toBe('MERGE_WAIT');
    expect(h2.agent.reviewRequests).toHaveLength(0);
  });
});

describe('PR 리뷰: 같은 head 를 다시 리뷰하지 않는다(P1)', () => {
  const UNKNOWN = { merged: false as const, status: -1, kind: 'UNKNOWN' as const, message: 'GitHub 연결 실패' };

  test('리뷰 통과 → 「병합」 응답을 못 받음 → 같은 head 의 CI 통과: 재리뷰 없이 병합 대기', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    h.github.mergeResults.push(UNKNOWN);
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: SHA1, ciState: 'pending' });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_REVIEW_PASSED });
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(h.reviews.countFor(1)).toBe(1);
    expect(reviewComments(h)).toHaveLength(1);
    expect(states(h).slice(-2)).toEqual(['MERGING → CI_WAIT', 'CI_WAIT → MERGE_WAIT']);
  });

  test('지적이 있던 head 도 다시 리뷰하지 않고, 사람이 병합하려던 PR 에 자동 수정을 더하지 않는다', async () => {
    const h = setup();
    h.automation.setReviewFixMax(0); // 지적 → 바로 사람에게
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding(), finding({ line: 70, summary: '둘째 지적: 세션 누수' })]));
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    h.automation.setReviewFixMax(2); // 그 뒤 상한을 올려도
    h.github.mergeResults.push(UNKNOWN);
    h.service.mergeFromPage(1, SHA1);
    await h.settle();
    expect(h.session(1).state).toBe('CI_WAIT');
    const fixes = fixRuns(h);
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewed(2), reviewFixRounds: 0 });
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(fixRuns(h)).toBe(fixes);
    expect(h.git.pushed).toHaveLength(1);
  });

  test('판정이 없던 리뷰(온전하지 않음)의 head 도 다시 리뷰하지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    const broken = (): ReviewRun => reviewed(null, { ran: false, why: '리뷰 결과를 읽지 못했습니다' });
    h.agent.reviewScript.push(broken(), broken());
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    h.github.mergeResults.push(UNKNOWN);
    h.service.mergeFromPage(1, SHA1);
    await h.settle();
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewedBroken('리뷰 결과를 읽지 못했습니다') });
    expect(h.agent.reviewRequests).toHaveLength(2);
  });

  test('판정을 적은 뒤 재기동: CI 확인으로 돌아가되 그 head 를 다시 리뷰하지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    // 행·코멘트를 쓴 뒤 전이 앞에서 꺼졌다고 치고 상태만 리뷰 중으로 되돌린다
    const s = h.session(1);
    s.state = 'PR_REVIEWING';
    s.waitReason = null;
    h.sessions.update(s);
    await h.service.start();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    expect(h.log(1)).toContain('INFO 봇 재기동 — PR 리뷰가 끊김: CI 를 다시 확인한 뒤 이어 갑니다');
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(reviewComments(h)).toHaveLength(1);
  });

  test('리뷰 중 재기동(판정 전): CI 표시를 pending 으로 — 첫 확인 전에는 스캔이 집어 리뷰하지 않는다(P19)', async () => {
    const h = setup();
    await toCiWait(h);
    const s = h.session(1);
    Object.assign(s, { state: 'PR_REVIEWING', ciState: 'success' });
    h.sessions.update(s);
    await h.service.start();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending', lastError: null });
    await h.service.scan(); // 칸 고르기가 돈다
    await h.settle();
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.agent.reviewRequests).toHaveLength(0);
    // 꺼져 있던 동안 GitHub 에서 병합됐으면 리뷰하지 않고 정리한다
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected' });
    expect(h.agent.reviewRequests).toHaveLength(0);
  });

  test('끝난 세션을 다시 시작하면 앞 실행의 리뷰 기록이 지워진다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    expect(h.reviews.countFor(1)).toBe(1);
    await h.service.abortSession(1);
    await h.settle();
    expect(h.session(1).state).toBe('ABORTED');
    h.agent.script.push(result(DESIGN));
    await h.service.command('acme/shop#1');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DESIGN_WAIT', reviewFixRounds: 0 });
    expect(h.reviews.countFor(1)).toBe(0);
    expect(h.service.reviewsOf(1)).toEqual([]);
  });
});

describe('PR 리뷰: 사람이 병합을 시도한 커밋은 리뷰·자동 수정하지 않는다', () => {
  // 리뷰 행 없이 병합 대기에 간 세션(리뷰 세션의 시간 초과·오류, 리뷰 전에 넘어간 CI 시간 초과 …)에서 「병합」의 응답을 못 받으면
  // 같은 head 로 CI_WAIT 에 돌아온다 — 거기서 리뷰·수정이 돌면 사람이 병합하려던 PR 에 봇 커밋이 붙는다
  const UNKNOWN = { merged: false as const, status: -1, kind: 'UNKNOWN' as const, message: 'GitHub 연결 실패' };

  async function mergeUnknown(h: Harness): Promise<void> {
    h.github.mergeResults.push(UNKNOWN);
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: SHA1, ciState: 'pending', mergeAttemptSha: SHA1 });
  }

  test('리뷰 시간 초과(행 없음) → 「병합」 응답을 못 받음 → 같은 head 의 CI 통과: 다시 리뷰하지 않고 푸시도 없다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(new AgentTimeoutError(false, 3_600_000, 40, 3_600_000));
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.reviews.countFor(1)).toBe(0);
    await mergeUnknown(h);
    const fixes = fixRuns(h);
    h.agent.reviewScript.push(reviewed([finding()])); // 돌았다면 지적 → 자동 수정 → 푸시
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      ciState: 'success',
      waitReason: REASON_TRIED_PASSED,
      reviewFixRounds: 0,
      ciFixRounds: 0,
    });
    expect(states(h).slice(-2)).toEqual(['MERGING → CI_WAIT', 'CI_WAIT → MERGE_WAIT']);
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(fixRuns(h)).toBe(fixes);
    expect(h.git.pushed).toHaveLength(1);
    expect(lastSent(h).split('\n')[0]).toBe('[이슈] 병합 대기 acme/shop#1: CI 통과 — 병합을 시도한 커밋이라 자동 리뷰 안 함, 사람 확인');
    // 사람이 다시 누르면 그 head 로 병합한다
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
  });

  test('리뷰 전에 넘어간 병합 대기(CI 시간 초과) → 「병합」 응답을 못 받음 → CI 통과: 첫 리뷰도 자동 수정도 돌지 않는다', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'timeout', waitReason: 'CI 시간 초과(30분)' });
    await mergeUnknown(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    const fixes = fixRuns(h);
    await passCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      ciState: 'success',
      waitReason: REASON_TRIED_PASSED,
      reviewFixRounds: 0,
    });
    expect(h.agent.reviewRequests).toHaveLength(0);
    expect(h.reviews.countFor(1)).toBe(0);
    expect(fixRuns(h)).toBe(fixes);
    expect(h.git.pushed).toHaveLength(1);
    // 통과로 알린 까닭이다 — 그대로 통과면 다시 알리지 않고, 늦게 실패하면 고쳐 알린다
    const sent = h.sent.length;
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).waitReason).toBe(REASON_TRIED_PASSED);
    expect(h.sent.length).toBe(sent);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('e2e', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: 'CI 결과가 바뀌었습니다 — 실패: e2e' });
    expect(h.sent.length).toBe(sent + 1);
    expect(fixRuns(h)).toBe(fixes);
  });

  test('병합을 시도한 커밋의 CI 가 실패로 보이면 고치지 않고 사람에게 — 수정 회차를 쓰지 않는다', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    await mergeUnknown(h);
    const fixes = fixRuns(h);
    h.agent.script.push(editing(h.git, ['A.java'], FIXED)); // 돌았다면 CI 수정 → 푸시
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE'), ciRun('lint', 'SUCCESS')] });
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      ciState: 'failure',
      ciFixRounds: 0,
      waitReason: 'CI 실패(test) — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인',
    });
    expect(states(h).slice(-2)).toEqual(['MERGING → CI_WAIT', 'CI_WAIT → MERGE_WAIT']);
    expect(fixRuns(h)).toBe(fixes);
    expect(h.git.pushed).toHaveLength(1);
    expect(h.notifications.recent()[0]!.level).toBe('wait');
    // 병합 대기의 10분 확인: 같은 실패면 그대로(다시 알리지 않는다), 실패한 체크 이름만 바뀌면 같은 꼴로 조용히 고친다
    const sent = h.sent.length;
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).waitReason).toBe(reasonTriedFailed(['test']));
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE'), ciRun('lint', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: reasonTriedFailed(['test', 'lint']) });
    expect(h.sent.length).toBe(sent);
    // 사람이 다시 돌려 통과하면 고쳐 알린다 — 리뷰는 돌리지 않는다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('lint', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(h.sent.length).toBe(sent + 1);
    expect(h.agent.reviewRequests).toHaveLength(0);
    expect(fixRuns(h)).toBe(fixes);
  });

  test('CI 가 없어 검사 명령으로 확인하는 PR 도 같다 — 통과·실패 모두 사람에게', async () => {
    for (const ok of [true, false]) {
      const h = setup();
      h.verifier.command = 'npm test';
      h.automation.setReviewFixMax(0);
      await toCiWait(h);
      h.agent.reviewScript.push(new AgentError('claude(agent) 실패 (exit=1): boom'));
      await check(h);
      h.clock.now += 3 * 60_000; // 2분 유예 지남
      await check(h);
      expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'local_success' });
      expect(h.reviews.countFor(1)).toBe(0);
      await mergeUnknown(h);
      h.verifier.local = { ...h.verifier.local, ok };
      const fixes = fixRuns(h);
      await check(h);
      h.clock.now += 3 * 60_000;
      await check(h);
      expect(h.session(1)).toMatchObject({
        state: 'MERGE_WAIT',
        headSha: SHA1,
        ciState: ok ? 'local_success' : 'local_failure',
        ciFixRounds: 0,
        waitReason: ok ? REASON_LOCAL_TRIED_PASSED : '검사 명령 실패(CI 없음) — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인',
      });
      expect(h.agent.reviewRequests).toHaveLength(1);
      expect(fixRuns(h)).toBe(fixes);
      expect(h.git.pushed).toHaveLength(1);
    }
  });

  test('칸을 받는 자리에서도 본다 — 판정 뒤에 병합 시도가 끼어든 꼴이어도 리뷰·수정을 시작하지 않는다', async () => {
    // 통과 상태로 리뷰 차례를 기다리던 세션
    const h = setup();
    await toCiWait(h);
    let s = h.session(1);
    Object.assign(s, { ciState: 'success', mergeAttemptSha: SHA1 });
    h.sessions.update(s);
    await h.service.scan(); // 칸 고르기가 돈다
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_TRIED_PASSED });
    expect(h.agent.reviewRequests).toHaveLength(0);
    expect(states(h).at(-1)).toBe('CI_WAIT → MERGE_WAIT');

    // 실패 상태로 수정 차례를 기다리던 세션
    const h2 = setup();
    await toCiWait(h2);
    s = h2.session(1);
    Object.assign(s, { ciState: 'failure', mergeAttemptSha: SHA1 });
    h2.sessions.update(s);
    const fixes = fixRuns(h2);
    await h2.service.scan();
    await h2.settle();
    expect(h2.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciFixRounds: 0,
      waitReason: 'CI 실패 — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인',
    });
    expect(fixRuns(h2)).toBe(fixes);
    expect(states(h2).at(-1)).toBe('CI_WAIT → MERGE_WAIT');
  });

  test('시도한 커밋이 아니면(새 head) 평소대로 리뷰한다 — 사람의 피드백으로 커밋이 더해진 뒤', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(new AgentError('claude(agent) 실패 (exit=1): boom'));
    await passCi(h);
    await mergeUnknown(h);
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_TRIED_PASSED });
    // 사람이 고치게 한다 → 새 head 는 병합을 시도한 커밋이 아니다
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    h.service.injectReply('주석을 더해 주세요', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2), mergeAttemptSha: SHA1 });
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.agent.reviewRequests).toHaveLength(2);
    expect(h.reviews.listFor(1).map((r) => r.headSha)).toEqual([fakeSha(2)]);
  });
});

describe('PR 리뷰: 리뷰 중의 중단·GitHub 쪽 끝맺음(P4)', () => {
  test('리뷰 중 중단: 리뷰 세션을 끝내고, 다시 돌리지 않고, 기록·리뷰 코멘트를 남기지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    let reviewSession = '';
    h.agent.reviewScript.push(async (req: ReviewRequest) => {
      reviewSession = req.sessionId;
      h.agent.killable.add(req.sessionId);
      expect(h.session(1).state).toBe('PR_REVIEWING');
      expect(await h.service.abortSession(1)).toBe('acme/shop#1 중단 요청을 접수했습니다. (실행 중이던 리뷰를 종료합니다)');
      throw new AgentError('claude(agent) 리뷰가 중단됨');
    });
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', lastError: '사용자 요청(대시보드)' });
    expect(h.agent.killed).toContain(reviewSession);
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(h.reviews.countFor(1)).toBe(0);
    expect(reviewComments(h)).toHaveLength(0);
    expect(h.github.comments.at(-1)!.body).toContain('자동 처리 중단');
    expect(h.log(1).some((l) => l.includes('PR 리뷰 끝 → 병합 대기'))).toBe(false);
    expect(h.log(1).some((l) => l.includes('PR 리뷰 실패'))).toBe(false);
  });

  test('끊긴 리뷰가 예외 없이 「온전하지 않음」으로 돌아와도 다시 돌리지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(async (req: ReviewRequest) => {
      h.agent.killable.add(req.sessionId);
      await h.service.abortSession(1);
      return reviewed(null, { ran: false, why: '리뷰가 끝나지 않았습니다' });
    });
    await passCi(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.agent.reviewRequests).toHaveLength(1); // 재시도 리뷰가 뜨지 않았다
    expect(h.reviews.countFor(1)).toBe(0);
    expect(reviewComments(h)).toHaveLength(0);
  });

  test('리뷰가 끝난 직후(기록 앞)에 온 중단도 기록·코멘트를 남기지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    h.git.before.set('patchId', async () => {
      await h.service.abortSession(1);
    });
    await passCi(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.reviews.countFor(1)).toBe(0);
    expect(reviewComments(h)).toHaveLength(0);
  });

  test('리뷰 중 GitHub 에서 병합되면 리뷰 세션을 끝내고 정리한다(unexpected) — 기록·코멘트 없음', async () => {
    const h = setup();
    await toCiWait(h);
    let reviewSession = '';
    h.agent.reviewScript.push(async (req: ReviewRequest) => {
      reviewSession = req.sessionId;
      h.agent.killable.add(req.sessionId);
      h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
      h.service.checkPrs();
      await until(() => h.session(1).state === 'MERGING', 'GitHub 병합을 알아챔');
      throw new AgentError('claude(agent) 리뷰가 중단됨');
    });
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected', mergeSha: 'e'.repeat(40) });
    expect(h.agent.killed).toContain(reviewSession);
    expect(h.log(1)).toContain('INFO GitHub 에서 PR 이 끝나 돌던 리뷰 세션을 종료');
    expect(h.reviews.countFor(1)).toBe(0);
    expect(reviewComments(h)).toHaveLength(0);
    expect(h.agent.reviewRequests).toHaveLength(1);
  });

  test('리뷰 중 PR 이 닫히면 리뷰를 끝내고 ABORTED', async () => {
    const h = setup();
    await toCiWait(h);
    let reviewSession = '';
    h.agent.reviewScript.push(async (req: ReviewRequest) => {
      reviewSession = req.sessionId;
      h.agent.killable.add(req.sessionId);
      h.github.setPr(1, { state: 'CLOSED' });
      h.service.checkPrs();
      await until(() => h.session(1).state === 'ABORTED', '닫힘을 알아챔');
      return CLEAN(); // 끝내는 신호가 늦어 결과가 돌아와도 쓰지 않는다
    });
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', lastError: 'PR 이 병합 없이 닫힘' });
    expect(h.agent.killed).toContain(reviewSession);
    expect(h.log(1)).toContain('INFO GitHub 에서 PR 이 끝나 돌던 리뷰 세션을 종료');
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(h.reviews.countFor(1)).toBe(0);
    expect(reviewComments(h)).toHaveLength(0);
  });

  test('리뷰 중 다른 사람의 커밋이 들어오면 리뷰를 끝내고 병합 대기 — 앞 head 의 리뷰를 쓰지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    const other = 'b'.repeat(40);
    let reviewSession = '';
    h.agent.reviewScript.push(async (req: ReviewRequest) => {
      reviewSession = req.sessionId;
      h.agent.killable.add(req.sessionId);
      h.github.setPr(1, { headRefOid: other });
      h.service.checkPrs();
      await until(() => h.session(1).state === 'MERGE_WAIT', '다른 커밋을 알아챔');
      return reviewed([finding()]); // 앞 head 의 지적 — 수정으로 넘기지 않는다
    });
    await passCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: other,
      waitReason: '다른 커밋이 들어옴(bbbbbbb) — 받아들일지 정해 주세요',
      reviewFixRounds: 0,
    });
    expect(h.agent.killed).toContain(reviewSession);
    expect(h.log(1)).toContain('INFO 다른 커밋이 들어와 돌던 리뷰 세션을 종료');
    expect(h.reviews.countFor(1)).toBe(0);
    expect(reviewComments(h)).toHaveLength(0);
    expect(fixRuns(h)).toBe(1);
  });

  test('프로세스가 뜨기 전에 온 중단: 첫 활동에서 리뷰 세션을 끝낸다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(async (req: ReviewRequest) => {
      await h.service.abortSession(1); // 아직 끝낼 프로세스가 없다(kill 이 false)
      expect(h.agent.killed).toContain(req.sessionId);
      h.agent.killable.add(req.sessionId);
      const before = h.agent.killed.length;
      req.listener?.('TOOL', 'Bash git diff', null); // 프로세스가 떠서 첫 활동이 온다
      expect(h.agent.killed.length).toBe(before + 1);
      throw new AgentError('claude(agent) 리뷰가 중단됨');
    });
    await passCi(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.log(1)).toContain('INFO 리뷰할 세션이 아니게 됨 — 뒤늦게 뜬 리뷰 세션 종료');
  });

  test('리뷰 중에는 실행 정보가 리뷰 세션의 것으로 보인다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push((req: ReviewRequest) => {
      h.agent.running.set(req.sessionId, { model: 'haiku', effort: 'low', stage: 'REVIEW', startedAt: 1000 });
      expect(h.service.runningInfo().get(1)).toEqual({ model: 'haiku', effort: 'low', stage: 'REVIEW', startedAt: 1000 });
      expect(h.service.slotIds()).toEqual([1]); // 리뷰는 칸을 쥔다
      // 칸을 쥔 PR 단계는 「PR 진행」에 또 세지 않는다 — 홈의 「진행 중 N · PR 진행 M」이 같은 세션을 두 번 세지 않게
      expect(h.service.prIds()).toEqual([]);
      expect(h.service.statusText()).toStartWith('진행 중 1/1건\n');
      h.agent.running.delete(req.sessionId);
      return CLEAN();
    });
    await passCi(h);
    expect(h.service.runningInfo().get(1)).toBeUndefined();
    // 병합 대기는 칸을 쥐지 않는 PR 단계다
    expect(h.service.slotIds()).toEqual([]);
    expect(h.service.prIds()).toEqual([1]);
    expect(h.service.statusText()).toStartWith('진행 중 0/1건 · PR 진행 1건\n');
  });
});

describe('PR 리뷰: 병합 대기의 CI 재확인(P5)', () => {
  test('리뷰 통과로 알린 병합 대기: 10분 확인이 통과 그대로면 까닭을 그대로 두고 다시 알리지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    const before = h.session(1);
    const sent = h.sent.length;
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_REVIEW_PASSED });
    expect(h.session(1).updatedAt.getTime()).toBe(before.updatedAt.getTime());
    // 통과한 체크가 하나 더 생겨도 까닭은 「CI·리뷰 통과」 그대로다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('lint', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ ciState: 'success', waitReason: REASON_REVIEW_PASSED });
    expect(h.sent.length).toBe(sent);
    expect(h.agent.reviewRequests).toHaveLength(1);
  });

  test('리뷰 통과로 알린 뒤 늦게 끝난 작업이 실패하면 고쳐 쓰고 다시 알린다 — 다시 통과하면 리뷰한 head 라 「CI·리뷰 통과」, 리뷰는 다시 돌리지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    await passCi(h);
    const passed = h.sent.at(-1)!.wait!;
    const sent = h.sent.length;
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('e2e', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: 'CI 결과가 바뀌었습니다 — 실패: e2e' });
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h)).toStartWith('[이슈] 병합 대기 acme/shop#1: CI 결과가 바뀌었습니다 — 실패: e2e');
    // 「CI·리뷰 통과」를 보고 누른 앞 버튼은 받지 않는다
    expect(h.service.replyFromChoice(passed.sessionId, passed.state, passed.generation, '병합', passed.sha ?? '')).not.toBeNull();
    await h.settle();
    expect(h.github.merges).toEqual([]);
    // 사람이 다시 돌려 통과 — 이 head 는 리뷰가 통과시킨 커밋이다: 「CI 통과(늦게 끝남) — 리뷰 안 함」이 아니라 그 판정의 까닭으로 알린다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('e2e', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_REVIEW_PASSED });
    expect(h.sent.length).toBe(sent + 2);
    expect(lastSent(h).split('\n')[0]).toBe('[이슈] 병합 대기 acme/shop#1: CI·리뷰 통과 — 자동 병합 꺼짐, 사람 확인');
    expect(h.agent.reviewRequests).toHaveLength(1);
    expect(fixRuns(h)).toBe(1);
    // 그 뒤의 확인은 통과 그대로 — 다시 쓰지도 알리지도 않는다
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).waitReason).toBe(REASON_REVIEW_PASSED);
    expect(h.sent.length).toBe(sent + 2);
  });

  test('리뷰한 적이 없는 head 가 병합 대기에서 늦게 통과하면 「리뷰 안 함」이라고 적는다 — 지적이 있던 head 면 그 판정대로', async () => {
    // 리뷰 전에 넘어간 병합 대기(CI 시간 초과) → 늦게 통과
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'timeout' });
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(lastSent(h).split('\n')[0]).toBe('[이슈] 병합 대기 acme/shop#1: CI 통과(늦게 끝남) — 리뷰 안 함, 사람 확인');
    expect(h.agent.reviewRequests).toHaveLength(0);

    // 지적이 있던 head(행 fail): 「병합」 응답을 못 받고 CI 가 오래 돌아 시간 초과 → 늦게 통과하면 「리뷰 지적 n건 — 이미 리뷰한 커밋」
    const h2 = setup();
    h2.automation.setReviewFixMax(0);
    h2.automation.setCiTimeoutMin(30);
    await toCiWait(h2);
    h2.agent.reviewScript.push(reviewed([finding()]));
    await passCi(h2);
    expect(h2.session(1).state).toBe('MERGE_WAIT');
    h2.github.mergeResults.push({ merged: false, status: -1, kind: 'UNKNOWN', message: 'GitHub 연결 실패' });
    h2.service.mergeFromPage(1, SHA1);
    await h2.settle();
    h2.github.setPr(1, { checks: [ciRun('test', null)] });
    h2.clock.now += 31 * 60_000;
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'timeout', waitReason: 'CI 시간 초과(30분)' });
    h2.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h2.clock.now += 11 * 60_000;
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: reasonReviewed(1) });
    expect(h2.agent.reviewRequests).toHaveLength(1);
  });

  test('통과 상태로 리뷰 차례를 기다리다 「체크를 읽지 못함」으로 넘어온 병합 대기: 다시 읽혀 통과면 까닭을 고쳐 쓰고 알린다', async () => {
    const h = setup();
    await toCiWait(h);
    h.usage.limited = true; // 한도 — 통과해도 리뷰로 집지 않는다
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'success' });
    // 체크만 읽지 못하는 응답이 10분 넘게 이어진다
    h.github.setPr(1, { checks: [], checksError: 'Resource not accessible by personal access token' });
    await check(h);
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success' });
    expect(h.session(1).waitReason).toStartWith('CI 결과를 읽지 못했습니다(토큰 권한을 확인하세요)');
    const unread = h.sent.at(-1)!.wait!;
    const sent = h.sent.length;
    // 다시 읽힌다(한도도 풀렸다) — 「읽지 못했습니다」가 남지 않는다. 리뷰는 돌리지 않는다(사람이 불려 와 있다)
    h.usage.limited = false;
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')], checksError: null });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h).split('\n')[0]).toBe('[이슈] 병합 대기 acme/shop#1: CI 통과(늦게 끝남) — 리뷰 안 함, 사람 확인');
    expect(h.sent.at(-1)!.wait!.generation).not.toBe(unread.generation);
    expect(h.log(1).some((l) => l.startsWith('REMOTE 병합 대기 중 CI 결과가 바뀜: CI 결과를 읽지 못했습니다'))).toBe(true);
    expect(h.agent.reviewRequests).toHaveLength(0);
    // 그 뒤의 확인은 그대로
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).waitReason).toBe(REASON_CI_PASSED);
    expect(h.sent.length).toBe(sent + 1);
  });

  test('통과 상태로 기다리다 「PR 상태를 읽지 못함」으로 넘어온 병합 대기도 같다', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.usage.limited = true;
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'success' });
    h.github.failing.set('pullStatus', new Error('GitHub API 401: Bad credentials'));
    await check(h);
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'success',
      waitReason: 'GitHub 에서 PR 상태를 읽지 못했습니다: GitHub API 401: Bad credentials',
    });
    const sent = h.sent.length;
    h.github.failing.delete('pullStatus');
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(h.sent.length).toBe(sent + 1);
    expect(h.agent.reviewRequests).toHaveLength(0);
  });

  test('리뷰에서 나온 다른 까닭(지적·반박)은 CI 가 바뀌어도 글은 그대로 — 통과에서 실패로 뒤집히면 그 까닭 그대로 한 번 다시 알린다', async () => {
    const h = setup();
    h.automation.setReviewFixMax(0);
    await toCiWait(h);
    h.agent.reviewScript.push(reviewed([finding()]));
    await passCi(h);
    const reason = h.session(1).waitReason;
    expect(reason).toBe('리뷰 지적 — 자동 수정 0회를 다 씀');
    const before = h.sent.at(-1)!.wait!; // CI 가 통과였을 때의 알림(「CI: 통과 1」)의 버튼
    const since = h.session(1).mergeWaitSince!.getTime();
    const sent = h.sent.length;
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    // 까닭 글은 지우지 않는다 — 표시만 실패로, 대기 세대를 올려 다시 알린다
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: reason, reviewFixRounds: 0, ciFixRounds: 0 });
    expect(h.session(1).mergeWaitSince!.getTime()).toBe(since);
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h).split('\n').slice(0, 2)).toEqual([
      '[이슈] 병합 대기 acme/shop#1: 리뷰 지적 — 자동 수정 0회를 다 씀',
      '⚠️ 앞 알림 뒤 CI 가 실패로 바뀌었습니다: test — 앞 알림의 병합 버튼은 더 받지 않습니다.',
    ]);
    expect(lastSent(h)).toContain('CI: 실패 1');
    expect(h.notifications.recent()[0]!.level).toBe('wait');
    expect(h.log(1)).toContain(
      'REMOTE 병합 대기 중 CI 가 실패로 바뀜(success → failure) — 까닭은 그대로 두고 다시 알림: 리뷰 지적 — 자동 수정 0회를 다 씀',
    );
    // 앞 알림의 [병합] 버튼·확인 카드는 먹지 않는다
    expect(h.service.staleWaitState(before.sessionId, before.state, before.generation)).toBe('MERGE_WAIT(새 결과)');
    expect(h.service.replyFromChoice(before.sessionId, before.state, before.generation, '병합', before.sha ?? '')).not.toBeNull();
    await h.settle();
    expect(h.github.merges).toEqual([]);
    // 같은 실패·실패한 체크 이름만 바뀐 것은 다시 알리지 않는다. 고치지도 않는다
    h.clock.now += 11 * 60_000;
    await check(h);
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE'), ciRun('e2e', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: reason });
    expect(h.sent.length).toBe(sent + 1);
    expect(fixRuns(h)).toBe(1);
    // 다시 통과해도 까닭은 그대로(리뷰 지적이 사람이 불려 온 이유다) — 표시만 고친다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('e2e', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: reason });
    expect(h.sent.length).toBe(sent + 1);
    // 새 알림의 버튼으로는 병합한다
    const now = h.sent.at(-1)!.wait!;
    expect(h.service.staleWaitState(now.sessionId, now.state, now.generation)).toBeNull();
  });

  test('리뷰를 건너뛴 병합 대기(리뷰 설정 파일)도 늦은 CI 실패를 다시 알린다 — 「CI 통과」가 실린 앞 알림의 버튼이 살아 있지 않게', async () => {
    const h = setup();
    h.git.rangeFiles = ['A.java', 'CLAUDE.md'];
    await toCiWait(h);
    await passCi(h);
    const reason = '리뷰 설정 파일이 바뀜(CLAUDE.md) — 자동 리뷰를 건너뜀, 사람 확인';
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: reason });
    const before = h.sent.at(-1)!.wait!;
    expect(h.sent.at(-1)!.text).toContain('CI: 통과 1');
    const sent = h.sent.length;
    // 뒤 작업의 체크가 늦게 생겨 실패한다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('late', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: reason });
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h).split('\n')[1]).toBe('⚠️ 앞 알림 뒤 CI 가 실패로 바뀌었습니다: late — 앞 알림의 병합 버튼은 더 받지 않습니다.');
    expect(h.service.staleWaitState(before.sessionId, before.state, before.generation)).toBe('MERGE_WAIT(새 결과)');
    expect(h.agent.reviewRequests).toHaveLength(0);
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent + 1); // 뒤집힐 때 한 번
  });

  test('통과였던 CI 가 다시 돌다가 실패해도(통과 → 도는 중 → 실패) 다시 알린다 — 통과한 적 없이 도는 중 → 실패는 조용히', async () => {
    const h = setup();
    h.git.rangeLines = 9000; // 커서 리뷰하지 않음
    await toCiWait(h);
    await passCi(h);
    const reason = h.session(1).waitReason;
    expect(reason).toBe('변경이 커서 리뷰하지 않음(9000줄, 상한 8000줄) — 사람 확인');
    const before = h.sent.at(-1)!.wait!;
    const sent = h.sent.length;
    h.github.setPr(1, { checks: [ciRun('test', null)] }); // 사람이 다시 돌렸다
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'pending', waitReason: reason });
    expect(h.sent.length).toBe(sent); // 도는 중은 조용히
    expect(h.service.staleWaitState(before.sessionId, before.state, before.generation)).toBeNull();
    h.github.setPr(1, { checks: [ciRun('test', 'CANCELLED')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: reason });
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h).split('\n')[1]).toBe('⚠️ 앞 알림 뒤 CI 가 취소로 바뀌었습니다: test — 앞 알림의 병합 버튼은 더 받지 않습니다.');
    expect(h.service.staleWaitState(before.sessionId, before.state, before.generation)).toBe('MERGE_WAIT(새 결과)');
    // 다시 돌려(도는 중) 또 실패 — 통과로 알린 적이 없는 도는 중 → 실패라 조용히
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.clock.now += 11 * 60_000;
    await check(h);
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ ciState: 'failure', waitReason: reason });
    expect(h.sent.length).toBe(sent + 1);
  });
});

describe('PR 리뷰: 한도·시간 초과·오류, 칸의 순서', () => {
  test('사용량 한도: CI 확인으로 되돌아가 통과 상태로 기다리고, 풀리면 다시 리뷰한다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(() => {
      h.usage.limited = true;
      h.usage.untilText = '05:20';
      throw new UsageLimitError("You've hit your session limit", new Date(Date.UTC(2026, 10, 16, 5, 20)), 3);
    });
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'success', waitReason: null });
    expect(states(h).slice(-2)).toEqual(['CI_WAIT → PR_REVIEWING', 'PR_REVIEWING → CI_WAIT']);
    expect(h.sent.some((m) => m.text.includes('Claude 사용량 한도에 도달했습니다'))).toBe(true);
    expect(h.reviews.countFor(1)).toBe(0);
    // 한도 동안의 확인은 집지 않는다
    await check(h);
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.agent.reviewRequests).toHaveLength(1);
    // 풀리면 다음 확인이 다시 집는다
    h.usage.limited = false;
    h.agent.reviewScript.push(CLEAN());
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.agent.reviewRequests).toHaveLength(2);
    expect(h.reviews.listFor(1).map((r) => r.round)).toEqual([1]);
  });

  test('시간 초과·오류는 사람에게 — CI 확인으로 되돌리지 않는다(1분마다 다시 리뷰하지 않게)', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(new AgentTimeoutError(false, 3_600_000, 40, 3_600_000));
    await passCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(1).waitReason).toStartWith('리뷰가 온전히 돌지 않음: claude(agent) 타임아웃 (60분 상한');
    expect(h.agent.reviewRequests).toHaveLength(1); // 예외는 다시 돌리지 않는다
    expect(h.reviews.countFor(1)).toBe(0);
    await check(h);
    expect(h.agent.reviewRequests).toHaveLength(1);

    const h2 = setup();
    await toCiWait(h2);
    h2.agent.reviewScript.push(new AgentError('claude(agent) 실패 (exit=1): boom'));
    await passCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonReviewBroken('claude(agent) 실패 (exit=1): boom') });
    // 까닭에 「실패」가 들어도 병합 대기 알림의 수준은 wait
    expect(h2.notifications.recent()[0]!.level).toBe('wait');
  });

  test('리뷰하는 사이 자동화를 껐으면 지적이 있어도 고치지 않고 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(() => {
      h.automation.setPrAutomation(false);
      return reviewed([finding()]);
    });
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_AUTOMATION_OFF, reviewFixRounds: 0 });
    expect(fixRuns(h)).toBe(1);
    expect(h.reviews.listFor(1)[0]).toMatchObject({ verdict: 'fail' });
  });

  test('리뷰 차례를 기다리는 사이 리뷰를 껐으면 칸을 받을 때 사람에게 넘긴다', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    await toCiWait(h, 1, [result(DESIGN)]); // #1 CI_WAIT → 칸이 비어 #2 분석 → DESIGN_WAIT(칸을 쥠)
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'success' }); // 칸이 없다
    expect(h.agent.reviewRequests).toHaveLength(0);
    h.automation.setReviewLevel('off');
    await h.service.abortSession(2);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_OFF });
    expect(h.agent.reviewRequests).toHaveLength(0);
  });

  test('칸이 나면 CI 실패 수정 → PR 리뷰 → 새 이슈 순서', async () => {
    const h = setup({}, [issue(1), issue(2), issue(3)]);
    const order: string[] = [];
    await toCiWait(h, 1, [result(DESIGN)]); // #1 CI_WAIT, #2 DESIGN_WAIT
    h.agent.script.push(editing(h.git, ['A.java'], result(SUMMARY)), PASS); // 가짜 git 의 작업트리는 하나다 — #1 의 푸시로 깨끗해진 것을 다시 바꾼다
    h.service.injectReply('진행', 2);
    await h.settle();
    h.agent.script.push(result(DESIGN)); // #2 가 CI_WAIT 로 가면 #3 분석
    h.service.injectReply('진행', 2);
    await h.settle();
    expect([1, 2, 3].map((n) => h.session(n).state)).toEqual(['CI_WAIT', 'CI_WAIT', 'DESIGN_WAIT']);
    // #1 은 CI 통과(리뷰 차례), #2 는 CI 실패(수정 차례) — 칸은 #3 이 쥐고 있다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.github.setPr(2, { checks: [ciRun('test', 'FAILURE')] });
    await check(h);
    expect([h.session(1).ciState, h.session(2).ciState]).toEqual(['success', 'failure']);
    expect(h.agent.reviewRequests).toHaveLength(0);
    h.github.add('acme/shop', [issue(1), issue(2), issue(3), issue(4)]); // 새 이슈
    await h.service.scan();
    await h.settle();
    expect(h.session(4).state).toBe('NEW');
    h.agent.script.push(
      () => {
        order.push('fix#2');
        h.git.setWork(['A.java']);
        h.git.treeHead = SHA1; // 가짜 git 의 HEAD 는 하나다 — 뒤이어 리뷰할 #1 의 작업트리가 #1 의 head 로 보이게
        return FIXED;
      },
      () => {
        order.push('analyze#4');
        return result(DESIGN);
      },
    );
    h.agent.reviewScript.push(() => {
      order.push('review#1');
      expect(h.session(4).state).toBe('NEW'); // 리뷰가 새 이슈보다 먼저 칸을 받았다
      return CLEAN();
    });
    await h.service.abortSession(3);
    await h.settle();
    expect(order).toEqual(['fix#2', 'review#1', 'analyze#4']);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(2)).toMatchObject({ state: 'CI_WAIT', ciFixRounds: 1 });
    expect(h.session(4).state).toBe('DESIGN_WAIT');
  });
});

describe('PR 리뷰: PR 코멘트', () => {
  test('코멘트가 실패해도 리뷰 결과는 그대로 쓴다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.reviewScript.push(CLEAN());
    h.github.failing.set('comment', new Error('GitHub API 403: Resource not accessible'));
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED });
    expect(h.reviews.countFor(1)).toBe(1);
    expect(h.log(1)).toContain('ERROR PR 리뷰 코멘트 실패(리뷰 결과는 그대로 씁니다): GitHub API 403: Resource not accessible');
  });

  test('모델이 쓴 글을 무르고(멘션·그림·표·절대 경로), 원문·시나리오는 싣지 않는다', async () => {
    const h = setup();
    h.automation.setReviewFixMax(0);
    await toCiWait(h);
    const dir = h.git.sessionDir('acme/shop', 1);
    h.agent.reviewScript.push(
      reviewed(
        [
          finding({
            summary: `@octocat 참고 ![x](https://evil.example/p?d=1) | ${dir}/A.java 의 버그 <b>굵게</b>. 둘째 문장은 싣지 않는다.`,
            scenario: '시나리오의 비밀 값 hunter2',
          }),
          finding({ file: `${dir}/B.java`, line: 3, severity: 'nit', summary: '절대 경로로 온 범위 밖 파일' }),
        ],
        { raw: '원문에만 있는 글 RAW-ONLY' },
      ),
    );
    await passCi(h);
    const body = reviewComments(h)[0]!;
    expect(body).toContain('**판정: 지적 1건**');
    expect(body).not.toContain('@octocat');
    expect(body).toContain('@​octocat');
    expect(body).not.toContain('![x](');
    expect(body).toContain('`https://evil.example/p?d=1`');
    expect(body).toContain('\\| …/A.java 의 버그 &lt;b&gt;굵게&lt;/b&gt;.');
    expect(body).not.toContain(dir);
    expect(body).not.toContain('둘째 문장');
    expect(body).not.toContain('hunter2');
    expect(body).not.toContain('RAW-ONLY');
    expect(body).toContain('| `…/B.java:3` | nit | 범위 밖 — 세지 않음 |');
    // 화면에는 원문·시나리오가 그대로 있다
    const view = h.service.reviewsOf(1)[0]!;
    expect(view.raw).toBe('원문에만 있는 글 RAW-ONLY');
    expect(view.findings[0]!.scenario).toBe('시나리오의 비밀 값 hunter2');
  });
});
