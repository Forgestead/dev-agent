import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { AgentError, AgentTimeoutError, UsageLimitError } from '../src/agent/coding-agent.ts';
import type { WaitTarget } from '../src/issue/notifier.ts';
import { writeProjectSettings } from '../src/issue/project-settings.ts';
import { REASON_CI_PASSED, REASON_MERGE_UNKNOWN, REASON_REVIEW_OFF, reasonCheckError, reasonHeadBehind } from '../src/issue/texts.ts';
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
 * PR 뒤 자동화(3.5.0) 상태 기계 시험: PR 올리기 → CI_WAIT → CI 판정 → PR_FIXING / MERGE_WAIT → 병합 → DONE.
 * 가짜 GitHub 의 PR 상태는 가짜 git 의 푸시가 head 를 옮기고, 시험이 `setPr` 로 체크·병합 상태를 바꾼다.
 * PR 리뷰(3.6.0)는 꺼 두고 본다(리뷰 수준 off — CI 통과가 곧 병합 대기). 리뷰가 켜진 흐름은 `issue-pr-review.test.ts`.
 */

const PASS = result('## 판정\nPASS\n## 근거\n- 요구 사항을 충족한다');

let open: Harness[] = [];

function setup(options: HarnessOptions = {}, issues = [issue(1)]): Harness {
  const h = harness(options);
  h.github.add('acme/shop', issues);
  h.automation.setPrAutomation(true);
  h.automation.setReviewLevel('off');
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

/** 설계 → 수정 → 검증 → 리뷰 확인(REVIEW_WAIT)까지. */
async function toReviewWait(h: Harness, id = 1): Promise<void> {
  h.agent.script.push(result(DESIGN));
  await h.service.scan();
  await h.settle();
  h.agent.script.push(result(SUMMARY), PASS);
  h.service.injectReply('진행', id);
  await h.settle();
  expect(h.session(id).state).toBe('REVIEW_WAIT');
}

/**
 * 설계 → 수정 → 검증 → 리뷰 확인 「진행」 → 푸시 → PR → CI_WAIT.
 * `next`: CI_WAIT 로 칸이 비면 바로 시작되는 다음 이슈가 쓸 에이전트 답(보통 다음 이슈의 설계안) — 없으면 다음 이슈가 없어야 한다.
 */
async function toCiWait(h: Harness, id = 1, next: readonly AgentStep[] = []): Promise<void> {
  await toReviewWait(h, id);
  h.agent.script.push(...next);
  h.service.injectReply('진행', id);
  await h.settle();
  expect(h.session(id).state).toBe('CI_WAIT');
}

describe('PR 뒤 자동화: PR 올리기(S8)', () => {
  test('켜면 일반 PR 을 올리고 작업트리를 남긴 채 CI_WAIT 로 간다', async () => {
    const h = setup();
    await toCiWait(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      prAutomation: true,
      prNumber: 1,
      prUrl: 'https://github.com/acme/shop/pull/1',
      headSha: SHA1,
      commitSha: SHA1,
      ciState: 'pending',
      ciFixRounds: 0,
      mergeManual: false,
    });
    expect(JSON.parse(s.pushedShas)).toEqual([SHA1]);
    expect(s.ciSince).not.toBeNull();
    expect(h.github.pulls[0]).toMatchObject({ head: 'fix/1', base: 'develop', title: 'fix: 로그인 오류 수정', draft: false });
    expect(h.github.pulls[0]!.description).toContain('CI 를 확인한 뒤 병합 대기로 알립니다');
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(true); // 작업트리를 DONE 까지 둔다
    expect(states(h).slice(-2)).toEqual(['REVIEW_WAIT → PUSHING', 'PUSHING → CI_WAIT']);
    expect(lastSent(h)).toStartWith(
      '[이슈] PR 올림 acme/shop#1 — 이슈 1\nPR: https://github.com/acme/shop/pull/1 (head abc1234 → develop)',
    );
    expect(h.notifications.recent()[0]!.level).toBe('info');
    // 푸시 기록·코멘트는 짧은 SHA
    expect(h.log(1)).toContain('GIT 푸시 완료 abc1234 → origin/fix/1');
    expect(h.github.comments[0]!.body).toContain('`fix/1` (abc1234)');
  });

  test('CI_WAIT 는 칸을 차지하지 않는다 — 동시 1건이어도 다음 이슈를 바로 시작한다', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    h.agent.script.push(result(DESIGN));
    await h.service.scan();
    await h.settle();
    expect(h.session(2).state).toBe('NEW');
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.injectReply('진행', 1);
    await h.settle();
    h.agent.script.push(result(DESIGN)); // #2 의 분석
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    expect(h.service.slotIds()).toEqual([2]);
    expect(h.service.prIds()).toEqual([1]);
    const status = h.service.statusText();
    expect(status).toStartWith('진행 중 1/1건 · PR 진행 1건\n');
    expect(status).toContain('상태: CI_WAIT · 피드백 0회 · 브랜치 fix/1 · PR #1');
  });

  test('끄면(기본) 지금처럼 Draft PR → DONE, PR 번호는 남긴다', async () => {
    const h = setup();
    h.automation.setPrAutomation(false);
    await toReviewWait(h);
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', prAutomation: false, prNumber: 1, headSha: null });
    expect(h.github.pulls[0]).toMatchObject({ title: 'Draft: fix: 로그인 오류 수정', draft: true });
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
    expect(h.service.statusText()).toStartWith('진행 중인 이슈: 없음');
  });

  test('ISSUE_CREATE_PR=false 면 설정이 켜져 있어도 적용하지 않는다', async () => {
    const h = setup({ env: { ISSUE_CREATE_PR: 'false' } });
    await toReviewWait(h);
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', prAutomation: false });
    expect(h.service.prAutomationOn()).toBe(false);
    expect(h.github.pulls).toEqual([]);
  });

  test('푸시가 실패해 리뷰 확인으로 돌아가면 자동화 표시를 지운다 — 다시 올릴 때 그때의 설정을 뜬다', async () => {
    const h = setup();
    await toReviewWait(h);
    h.git.failing.set('commitAndPush', new Error('git push 실패: 권한 없음'));
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'REVIEW_WAIT', prAutomation: false, prNumber: null });
    h.git.failing.delete('commitAndPush');
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', prAutomation: true, prNumber: 1 });
  });

  test('자동화 세션의 PR 만들기가 실패하면 지금처럼 DONE, 자동화는 끈다', async () => {
    const h = setup();
    h.github.failing.set('openPullRequest', new Error('422 A pull request already exists'));
    await toReviewWait(h);
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', prAutomation: false, prNumber: null });
    expect(lastSent(h)).toContain('⚠️ PR 생성 실패: 422 A pull request already exists');
  });

  test('Diff: PR 단계는 지금 head 의 범위 diff — 어느 커밋의 것인지 함께 준다', async () => {
    const h = setup();
    await toCiWait(h);
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: `range develop...abc1234\n${h.git.diffText}`, head: SHA1, missing: false });
    expect(h.git.calls.some((c) => c.startsWith('fetchBase fix/1'))).toBe(false); // 되는 동안은 받지 않는다
  });

  test('Diff: 다른 커밋이 들어온 병합 대기 — 그 커밋이 없으면 PR 브랜치를 받아 다시 보고, 그래도 없으면 봇의 첫 커밋으로 대신하지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    const other = 'b'.repeat(40);
    h.github.setPr(1, { headRefOid: other });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: other, commitSha: SHA1 });
    // ① 받으면 보인다
    h.git.failing.set('rangeDiff', new Error('fatal: Invalid symmetric difference expression'));
    h.git.before.set('fetchBase', () => {
      h.git.failing.delete('rangeDiff');
    });
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: `range develop...bbbbbbb\n${h.git.diffText}`, head: other, missing: false });
    expect(h.git.calls).toContain('fetchBase fix/1');
    // ② 받아도 없다(또는 받기 실패): 「없음」과 그 head — git show <첫 커밋> 을 부르지 않는다
    h.git.before.delete('fetchBase');
    h.git.failing.set('rangeDiff', new Error('fatal: bad object'));
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: null, head: other, missing: true });
    h.git.failing.set('fetchBase', new Error('연결 끊김'));
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: null, head: other, missing: true });
    expect(h.git.calls.some((c) => c.startsWith('show '))).toBe(false);
    // 메신저의 「diff」도 다른 diff 로 대신하지 않는다
    h.service.deliverReply('diff');
    await h.settle();
    expect(lastSent(h)).toBe(
      '[이슈] acme/shop#1 diff\n(지금 head bbbbbbb 의 변경을 이 PC 에 받지 못했습니다 — GitHub 에서 확인해 주세요: https://github.com/acme/shop/pull/1)',
    );
  });

  test('Diff: 끝난 세션은 범위 diff 가 안 되면 첫 커밋으로 물러선다(받지 않는다)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1).state).toBe('DONE');
    h.git.failing.set('rangeDiff', new Error('bad object'));
    const fetches = h.git.calls.filter((c) => c.startsWith('fetchBase')).length;
    expect(await h.service.diffFor(1, 1000)).toEqual({ diff: `commit ${SHA1}\n${h.git.diffText}`, head: null, missing: false });
    expect(h.git.calls.filter((c) => c.startsWith('fetchBase')).length).toBe(fetches);
  });
});

describe('PR 전 대기의 「병합」(S8 — 병합 대기 처리가 생기기 전에도 피드백으로 읽지 않는다)', () => {
  test('리뷰 확인에서 「병합」은 피드백(추가 수정)이 아니다 — 안내만 하고 그대로 기다린다', async () => {
    const h = setup();
    await toReviewWait(h);
    const runs = h.agent.requests.length;
    h.service.injectReply('병합', 1);
    await h.settle();
    expect(h.agent.requests).toHaveLength(runs);
    expect(h.session(1)).toMatchObject({ state: 'REVIEW_WAIT', feedbackRounds: 0 });
    expect(lastSent(h)).toContain('acme/shop#1 는 아직 PR 전(REVIEW_WAIT)이라 병합할 수 없습니다');
  });

  test('메신저의 「merge」도 설계 확인에서 재설계로 읽지 않는다. 「피드백: 병합」은 피드백이다', async () => {
    const h = setup();
    h.agent.script.push(result(DESIGN));
    await h.service.scan();
    await h.settle();
    const runs = h.agent.requests.length;
    expect(h.service.deliverReply('merge')).toBe('DELIVERED');
    await h.settle();
    expect(h.agent.requests).toHaveLength(runs);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    h.agent.script.push(result(DESIGN));
    expect(h.service.deliverReply('피드백: 병합')).toBe('DELIVERED');
    await h.settle();
    expect(h.agent.requests).toHaveLength(runs + 1);
    expect(h.session(1)).toMatchObject({ state: 'DESIGN_WAIT', feedbackRounds: 1 });
  });
});

/** 한 번 확인하고 다 끝나기를 기다린다. */
async function check(h: Harness): Promise<void> {
  h.service.checkPrs();
  await h.settle();
}

/** 조건이 맞을 때까지 잠깐씩 기다린다(작업 줄을 다 기다리지 않는 시험 — 붙잡아 둔 작업이 있을 때). */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`기다림 초과: ${what}`);
}

describe('PR 확인(S9)', () => {
  test('CI 통과 → 병합 대기(리뷰 꺼짐, 사람 확인) — 대기 세대·SHA·기준 브랜치가 알림에 실린다', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: 'CI 통과 — 리뷰 꺼짐, 사람 확인', mergeManual: true });
    const sent = h.sent.at(-1)!;
    expect(sent.text.split('\n')[0]).toBe('[이슈] 병합 대기 acme/shop#1: CI 통과 — 리뷰 꺼짐, 사람 확인');
    expect(sent.text).toContain('CI: 통과 1');
    expect(sent.wait).toMatchObject({ sessionId: 1, state: 'MERGE_WAIT', sha: SHA1, base: 'develop', blocked: false });
    expect(sent.wait!.generation).toBeGreaterThan(2); // 설계·리뷰 대기 다음 세대
    expect(h.notifications.recent()[0]!.level).toBe('wait');
    const detail = JSON.parse(s.ciDetail!);
    expect(detail).toMatchObject({ headSha: SHA1, mergeState: 'CLEAN' });
    // 가짜 git 에 워크플로가 없어 「CI 없음」으로 읽혀도, 생긴 체크가 통과면 success 다
    expect(detail.presence).toEqual({ kind: 'none', names: [] });
    expect(detail.checks).toEqual([
      { name: 'test', outcome: 'pass', status: 'SUCCESS', required: false, url: 'https://github.com/acme/shop/actions/runs/1/job/4' },
    ]);
  });

  test('진행 중이면 머문다 — 같은 결과로는 다시 쓰지 않는다(updated_at 그대로)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    await check(h);
    const first = h.session(1);
    expect(first).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    await check(h);
    expect(h.session(1).updatedAt.getTime()).toBe(first.updatedAt.getTime());
  });

  test('CI 시간 상한: 진행 중인 채 상한을 넘으면 병합 대기', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'timeout', waitReason: 'CI 시간 초과(30분)' });
  });

  test('필수 체크가 있으면 그것만 기다리고, 「CI 있음」 판정은 head 마다 한 번', async () => {
    const h = setup();
    h.github.required = ['build'];
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('lint', 'FAILURE')] }); // 필수가 아니다
    await check(h);
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    expect(JSON.parse(h.session(1).ciDetail!).presence).toEqual({ kind: 'required', names: ['build'] });
    expect(h.github.calls.filter((c) => c.startsWith('requiredChecks'))).toHaveLength(1);
    h.github.setPr(1, { checks: [ciRun('lint', 'FAILURE'), ciRun('build', 'SUCCESS')] });
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
  });

  test('CI 가 있는데(워크플로) 체크가 10분 안에 안 생기면 사람에게', async () => {
    const h = setup();
    h.git.workflowFiles = [{ path: '.github/workflows/ci.yml', text: 'on: pull_request\njobs: {}' }];
    await toCiWait(h);
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    expect(JSON.parse(h.session(1).ciDetail!).presence).toEqual({ kind: 'workflow', names: ['.github/workflows/ci.yml'] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'no_run',
      waitReason: 'CI 가 돌지 않음(10분 안에 체크가 생기지 않음)',
    });
  });

  test('CI 가 없고 검사 명령도 없으면 2분 유예 뒤 「기계로 확인할 수 없음」', async () => {
    const h = setup();
    await toCiWait(h);
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT'); // 2분 유예
    h.clock.now += 3 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'none',
      waitReason: '기계로 확인할 수 없음(CI 도 검사 명령도 없음)',
    });
  });

  test('CI 실패: 로그 끝을 모아 두고 수정 차례를 기다린다, 상한이 0 이면 바로 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.logs.set(4, 'Error: expected 1 got 2');
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    // 한도 동안에는 칸이 있어도 수정을 시작하지 않는다 — CI_WAIT(failure)에 머문다(S11 뒤에도 이 시험이 그대로 맞게)
    h.usage.limited = true;
    await check(h);
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'CI_WAIT', ciState: 'failure' });
    expect(JSON.parse(s.ciDetail!).failure).toEqual({
      names: ['test'],
      logs: [{ name: 'test', tail: 'Error: expected 1 got 2', url: 'https://github.com/acme/shop/actions/runs/1/job/4' }],
    });
    // 칸을 기다리는 동안의 1분 확인은 같은 head·같은 실패면 로그를 다시 받지 않는다
    await check(h);
    expect(h.github.calls.filter((c) => c.startsWith('jobLogTail'))).toHaveLength(1);
    expect(h.session(1).updatedAt.getTime()).toBe(s.updatedAt.getTime());

    const h2 = setup();
    h2.automation.setCiFixMax(0);
    await toCiWait(h2);
    h2.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: 'CI 실패 — 자동 수정 0회를 다 씀' });
  });

  test('충돌(DIRTY)은 CI 보다 먼저 사람에게, 규칙이 막으면(BLOCKED) 병합 버튼 없음', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { mergeStateStatus: 'DIRTY', checks: [ciRun('test', null)] });
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '충돌 — 기준 브랜치와 겹칩니다. GitHub 에서 풀어 주세요(봇의 충돌 해결은 다음 판)',
    });
    expect(lastSent(h)).toContain('봇이 기준 브랜치를 합쳐 주지 않습니다');

    const h2 = setup();
    await toCiWait(h2);
    h2.github.setPr(1, { mergeStateStatus: 'BLOCKED', checks: [ciRun('test', 'SUCCESS')] });
    await check(h2);
    expect(h2.sent.at(-1)!.wait).toMatchObject({ blocked: true });
    expect(lastSent(h2)).toContain('GitHub 에서 직접 병합하세요');
  });

  test('다른 사람의 커밋: head 를 그 SHA 로 바꾸고 병합 대기, 푸시 목록에는 넣지 않는다 — CI 기록은 새 head 의 것(I2)', async () => {
    const h = setup();
    await toCiWait(h);
    const other = 'b'.repeat(40);
    h.github.setPr(1, { headRefOid: other, checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: other,
      ciState: null,
      waitReason: '다른 커밋이 들어옴(bbbbbbb) — 받아들일지 정해 주세요',
    });
    expect(JSON.parse(s.pushedShas)).toEqual([SHA1]);
    expect(h.sent.at(-1)!.wait).toMatchObject({ sha: other });
    const d = JSON.parse(s.ciDetail!);
    expect(d).toMatchObject({ headSha: other, presence: null, local: null, failure: null });
    expect(d.checks.map((c: { name: string; outcome: string }) => `${c.name}:${c.outcome}`)).toEqual(['test:pass']);
    expect(lastSent(h)).toContain('CI: 통과 1');
    // 병합 대기에서 같은 head 를 다시 봐도 다시 들어가지 않는다
    const gen = h.sent.at(-1)!.wait!.generation;
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.sent.filter((x) => x.wait?.state === 'MERGE_WAIT').at(-1)!.wait!.generation).toBe(gen);
  });

  test('병합 대기에 다른 커밋이 또 들어오면 같은 상태로 다시 들어가 세대를 올린다 — 앞 head 의 체크를 보이지 않는다(I2)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    const gen = h.sent.at(-1)!.wait!.generation;
    const other = 'e'.repeat(40);
    h.github.setPr(1, { headRefOid: other, checks: [ciRun('test', null)] });
    h.clock.now += 11 * 60_000;
    await check(h);
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'MERGE_WAIT', headSha: other, waitReason: '다른 커밋이 들어옴(eeeeeee) — 받아들일지 정해 주세요' });
    expect(states(h).at(-1)).toBe('MERGE_WAIT → MERGE_WAIT');
    expect(h.sent.at(-1)!.wait).toMatchObject({ sha: other });
    expect(h.sent.at(-1)!.wait!.generation).toBe(gen + 1);
    expect(JSON.parse(s.ciDetail!)).toMatchObject({ headSha: other, presence: null });
    expect(lastSent(h)).toContain('CI: 진행 중 1');
  });

  test('병합 대기의 10분 확인은 같은 head 의 체크를 새로 쓴다 — mergeState 가 UNKNOWN 이면 앞 값을 둔다(I2·N9)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    const before = h.session(1);
    expect(before.state).toBe('MERGE_WAIT');
    h.clock.now += 11 * 60_000;
    await check(h); // 바뀐 것이 없으면 쓰지 않는다
    expect(h.session(1).updatedAt.getTime()).toBe(before.updatedAt.getTime());
    // 기준 브랜치에 푸시가 있으면 GitHub 이 잠깐 UNKNOWN 을 준다 — 앞 값(CLEAN)을 두고 쓰지 않는다
    h.github.setPr(1, { mergeStateStatus: 'UNKNOWN' });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(JSON.parse(h.session(1).ciDetail!).mergeState).toBe('CLEAN');
    expect(h.session(1).updatedAt.getTime()).toBe(before.updatedAt.getTime());
    // 같은 head 에 통과한 체크가 하나 더 생기면 그것으로 바꿔 쓴다 — 상태·까닭·CI 표시는 그대로, 다시 알리지 않는다
    const sent = h.sent.length;
    h.github.setPr(1, { mergeStateStatus: 'CLEAN', checks: [ciRun('test', 'SUCCESS'), ciRun('lint', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: 'CI 통과 — 리뷰 꺼짐, 사람 확인' });
    const d = JSON.parse(s.ciDetail!);
    expect(d.checks.map((c: { name: string; outcome: string }) => `${c.name}:${c.outcome}`)).toEqual(['test:pass', 'lint:pass']);
    expect(d.presence).toEqual({ kind: 'none', names: [] }); // 같은 head — 앞 판정을 둔다
    expect(h.sent.length).toBe(sent);
  });

  test('병합 대기 중 같은 head 의 CI 가 실패로 바뀌면 표시·까닭을 고치고 한 번 알린다 — 고치지도 떠나지도 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    // 앞 작업만 끝난 틈에 「CI 통과」로 병합 대기에 갔다 — 뒤 작업의 체크는 그 뒤에 생겨 실패한다
    h.github.setPr(1, { checks: [ciRun('build', 'SUCCESS')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_REVIEW_OFF });
    const passed = h.sent.at(-1)!.wait!; // 「CI 통과」 알림의 버튼
    const since = h.session(1).mergeWaitSince!.getTime();
    const fixes = h.agent.requests.filter((r) => r.stage === 'FIX').length;
    h.github.setPr(1, { checks: [ciRun('build', 'SUCCESS'), ciRun('test', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'failure',
      ciFixRounds: 0,
      waitReason: 'CI 결과가 바뀌었습니다 — 실패: test',
    });
    expect(h.session(1).mergeWaitSince!.getTime()).toBe(since);
    expect(h.agent.requests.filter((r) => r.stage === 'FIX')).toHaveLength(fixes); // 수정 세션을 띄우지 않는다
    expect(lastSent(h)).toStartWith('[이슈] 병합 대기 acme/shop#1: CI 결과가 바뀌었습니다 — 실패: test');
    expect(lastSent(h)).toContain('CI: 통과 1 · 실패 1');
    expect(h.log(1)).toContain('REMOTE 병합 대기 중 CI 결과가 바뀜: CI 통과 — 리뷰 꺼짐, 사람 확인 → CI 결과가 바뀌었습니다 — 실패: test');
    // 「CI 통과」를 보고 누른 앞 버튼은 받지 않는다
    expect(h.service.replyFromChoice(passed.sessionId, passed.state, passed.generation, '병합', passed.sha ?? '')).not.toBeNull();
    await h.settle();
    expect(h.github.merges).toEqual([]);
    // 같은 결과로는 다시 알리지 않는다(10분마다 오지 않는다). 실패한 체크 이름만 바뀌면 까닭만 조용히 고친다
    const sent = h.sent.length;
    h.clock.now += 11 * 60_000;
    await check(h);
    h.github.setPr(1, { checks: [ciRun('build', 'SUCCESS'), ciRun('test', 'FAILURE'), ciRun('e2e', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent);
    expect(h.session(1).waitReason).toBe('CI 결과가 바뀌었습니다 — 실패: test, e2e');
    // 사람이 다시 돌린다: 도는 중(조용히) → 통과(다시 알림)
    h.github.setPr(1, { checks: [ciRun('build', 'SUCCESS'), ciRun('test', null), ciRun('e2e', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'pending', waitReason: 'CI 가 도는 중 — 끝나면 결과를 알립니다' });
    expect(h.sent.length).toBe(sent);
    h.github.setPr(1, { checks: [ciRun('build', 'SUCCESS'), ciRun('test', 'SUCCESS'), ciRun('e2e', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    // 실패·도는 중에서 통과로 바뀐 것은 「늦게 끝남」으로 적는다 — 리뷰를 돌리지 않고 사람에게(리뷰하지 않았다고 적는다)
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h)).toStartWith('[이슈] 병합 대기 acme/shop#1: CI 통과(늦게 끝남) — 리뷰 안 함, 사람 확인\n');
    // 바뀐 결과의 버튼으로 병합한다
    const card = h.sent.at(-1)!.wait!;
    expect(card.generation).not.toBe(passed.generation);
  });

  test('시간 초과로 넘긴 병합 대기: 도는 동안은 그대로, 끝나 통과하면 「CI 통과」로 고쳐 알린다', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'timeout', waitReason: 'CI 시간 초과(30분)' });
    const sent = h.sent.length;
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ ciState: 'timeout', waitReason: 'CI 시간 초과(30분)' });
    expect(h.sent.length).toBe(sent);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(h.sent.length).toBe(sent + 1);
    // 그 뒤의 확인은 통과 그대로 — 까닭을 다시 쓰지도 알리지도 않는다
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ ciState: 'success', waitReason: REASON_CI_PASSED });
    expect(h.sent.length).toBe(sent + 1);
  });

  test('CI 에서 나오지 않은 까닭(충돌 등)은 CI 가 바뀌어도 그대로 — 표시만 고치고 알리지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { mergeStateStatus: 'DIRTY', checks: [ciRun('test', null)] });
    await check(h);
    const reason = h.session(1).waitReason;
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'pending' });
    expect(reason).toStartWith('충돌');
    const sent = h.sent.length;
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: reason });
    expect(h.sent.length).toBe(sent);
    expect(h.log(1)).toContain('INFO 병합 대기의 CI 표시를 지금 체크로 고침: pending → failure');
  });

  test('병합 대기는 10분마다만 GitHub 을 읽는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    const n = () => h.github.calls.filter((c) => c.startsWith('pullStatus')).length;
    const before = n();
    await check(h);
    expect(n()).toBe(before);
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(n()).toBe(before + 1);
  });

  test('확인이 겹치지 않는다 — 앞 확인이 안 끝났으면 건너뛴다', async () => {
    const h = setup();
    await toCiWait(h);
    let release!: () => void;
    h.github.beforeStatus = () => new Promise<void>((r) => (release = r));
    h.service.checkPrs();
    h.service.checkPrs();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.github.calls.filter((c) => c.startsWith('pullStatus'))).toHaveLength(1);
    h.github.beforeStatus = null;
    release();
    await h.settle();
  });

  test('확인 중에 상태가 바뀌면 결과를 버린다(다시 읽기 + 상태·head 비교)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.github.beforeStatus = async () => {
      const s = h.session(1);
      s.headSha = 'c'.repeat(40); // 그 사이 봇이 새로 푸시했다고 치자
      h.sessions.update(s);
    };
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.log(1).some((l) => l.includes('확인 결과 버림'))).toBe(true);
  });

  test('자동화를 끄면: 진행 중이면 기다리고, 결과가 나면 「자동화 꺼짐」으로 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.automation.setPrAutomation(false);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: 'PR 뒤 자동화 꺼짐' });
  });

  test('GitHub 이 아직 봇의 앞 head 를 돌려주면 판정하지 않는다 — 앞 커밋의 결과가 새 head 에 붙지 않는다(I1)', async () => {
    const h = setup();
    await toCiWait(h);
    // 봇이 뒤따르는 커밋을 올렸다고 치자(CI 수정 푸시) — GitHub 은 아직 앞 head(SHA1)와 그 체크를 돌려준다
    const next = fakeSha(2);
    const s = h.session(1);
    s.headSha = next;
    s.pushedShas = JSON.stringify([SHA1, next]);
    h.sessions.update(s);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending', ciDetail: null });
    // 앞 커밋의 실패로 수정 차례를 잡지 않는다(헛 수정 회차 없음)
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending', ciFixRounds: 0, ciDetail: null });
    expect(h.github.calls.filter((c) => c.startsWith('jobLogTail'))).toEqual([]);
    // 빈 head 도 판정하지 않는다
    h.github.setPr(1, { headRefOid: '' });
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    // 10분 넘게 그대로면 사람에게
    h.github.setPr(1, { headRefOid: SHA1 });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: next, waitReason: reasonHeadBehind(SHA1) });
    expect(JSON.parse(h.session(1).pushedShas)).toEqual([SHA1, next]);

    // GitHub 이 새 head 를 반영하면 평소대로 판정한다
    const h2 = setup();
    await toCiWait(h2);
    const s2 = h2.session(1);
    s2.headSha = next;
    s2.pushedShas = JSON.stringify([SHA1, next]);
    h2.sessions.update(s2);
    h2.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h2);
    expect(h2.session(1).state).toBe('CI_WAIT');
    h2.github.setPr(1, { headRefOid: next, checks: [ciRun('test', 'SUCCESS')] });
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success' });
    expect(JSON.parse(h2.session(1).ciDetail!).headSha).toBe(next);
  });

  test('판정 중 오류는 한 번 남기고 병합 대기로 — CI_WAIT 에 머물지 않는다(I4)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.failing.set('jobLogTail', new Error('GitHub 502 Bad Gateway'));
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonCheckError('GitHub 502 Bad Gateway') });
    expect(h.log(1).filter((l) => l.startsWith('ERROR PR 확인 중 오류'))).toHaveLength(1);
    expect(lastSent(h)).toStartWith('[이슈] 병합 대기 acme/shop#1: 확인 중 오류: GitHub 502 Bad Gateway');
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.log(1).filter((l) => l.startsWith('ERROR PR 확인 중 오류'))).toHaveLength(1);
  });

  test('CI 유무를 보기 전에 기준 브랜치를 받는다, 받지 못하면 그 판정을 건너뛰고 다음에 다시(N6)', async () => {
    const h = setup();
    await toCiWait(h);
    await check(h);
    const fetchAt = h.git.calls.indexOf('fetchBase develop');
    expect(fetchAt).toBeGreaterThanOrEqual(0);
    expect(fetchAt).toBeLessThan(h.git.calls.indexOf('filesAt origin/develop'));

    const h2 = setup();
    h2.automation.setCiTimeoutMin(30);
    await toCiWait(h2);
    h2.git.failing.set('fetchBase', new Error('연결 끊김'));
    h2.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h2);
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending', ciDetail: null });
    expect(h2.log(1).filter((l) => l.startsWith('ERROR 기준 브랜치를 받지 못해'))).toHaveLength(1);
    h2.git.failing.delete('fetchBase');
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success' });

    // CI 상한 넘게 받지 못하면 사람에게(영원히 CI_WAIT 에 남지 않게)
    const h3 = setup();
    h3.automation.setCiTimeoutMin(30);
    await toCiWait(h3);
    h3.git.failing.set('fetchBase', new Error('연결 끊김'));
    await check(h3);
    expect(h3.session(1).state).toBe('CI_WAIT');
    h3.clock.now += 31 * 60_000;
    await check(h3);
    expect(h3.session(1).state).toBe('MERGE_WAIT');
    expect(h3.session(1).waitReason).toStartWith('확인 중 오류: 기준 브랜치 develop 받기 실패: 연결 끊김');
  });

  test('CI 유무: PR 이 처음 더한 워크플로·push 워크플로도 「있음」, 꺼진 것만 뺀다, 필수 체크를 못 읽으면 「있음」(N10)', async () => {
    const h = setup();
    h.git.workflowFiles = [
      { path: '.github/workflows/new.yml', text: 'on: pull_request\njobs: {}' },
      { path: '.github/workflows/push.yml', text: 'on: push\njobs: {}' },
    ];
    h.github.workflowsOff = new Set(); // 새 워크플로는 아직 등록 전이라 목록에 없다
    await toCiWait(h);
    await check(h);
    expect(JSON.parse(h.session(1).ciDetail!).presence).toEqual({
      kind: 'workflow',
      names: ['.github/workflows/new.yml', '.github/workflows/push.yml'],
    });

    const h2 = setup();
    h2.git.workflowFiles = [{ path: '.github/workflows/old.yml', text: 'on: pull_request\njobs: {}' }];
    h2.github.workflowsOff = new Set(['.github/workflows/old.yml']);
    await toCiWait(h2);
    await check(h2);
    expect(JSON.parse(h2.session(1).ciDetail!).presence).toEqual({ kind: 'none', names: [] });

    const h3 = setup();
    h3.github.failing.set('requiredChecks', new Error('GitHub API 403'));
    await toCiWait(h3);
    await check(h3);
    expect(JSON.parse(h3.session(1).ciDetail!).presence).toBeNull(); // 확인 실패는 기록하지 않는다
    expect(h3.log(1).some((l) => l.startsWith('ERROR CI 설정 확인 실패 — CI 가 있다고 봅니다(다음 확인에서 다시): GitHub API 403'))).toBe(
      true,
    );
    // CI 가 있다고 보므로 2분 유예가 지나도 「기계로 확인할 수 없음」으로 가지 않는다
    h3.clock.now += 3 * 60_000;
    await check(h3);
    expect(h3.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    expect(h3.log(1).filter((l) => l.startsWith('ERROR CI 설정 확인 실패'))).toHaveLength(1); // 같은 오류는 한 번만
  });

  test('CI 유무 확인이 한 번 실패해도 그 head 에 굳지 않는다 — 다음 확인이 다시 물어 로컬 검사로 간다', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.github.failing.set('requiredChecks', new Error('GitHub API 502'));
    await toCiWait(h);
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    expect(JSON.parse(h.session(1).ciDetail!).presence).toBeNull();
    // 다음 확인에서는 읽힌다: CI 가 없는 저장소 → 유예 뒤 정해 둔 검사 명령을 돌린다(「CI 가 돌지 않음」으로 가지 않는다)
    h.github.failing.delete('requiredChecks');
    h.clock.now += 3 * 60_000;
    await check(h);
    const s = h.session(1);
    expect(JSON.parse(s.ciDetail!).presence).toEqual({ kind: 'none', names: [] });
    expect(s).toMatchObject({ state: 'MERGE_WAIT', ciState: 'local_success' });
  });

  test('확인하는 사이 끝난 세션의 작업트리를 다시 만들지 않는다(N11)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.beforeStatus = () => {
      // 그 사이 중단돼 작업트리가 지워졌다
      const s = h.session(1);
      s.state = 'ABORTED';
      h.sessions.update(s);
      rmSync(h.git.sessionDir('acme/shop', 1), { recursive: true, force: true });
    };
    await check(h);
    expect(h.git.calls.filter((c) => c.startsWith('prepareFromBranch'))).toEqual([]);
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
    expect(h.session(1).state).toBe('ABORTED');

    // 다시 만드는 사이 끝나면 만든 것을 치운다
    const h2 = setup();
    await toCiWait(h2);
    rmSync(h2.git.sessionDir('acme/shop', 1), { recursive: true, force: true });
    h2.git.before.set('prepareFromBranch', () => {
      const s = h2.session(1);
      s.state = 'ABORTED';
      h2.sessions.update(s);
    });
    await check(h2);
    expect(h2.git.calls.filter((c) => c.startsWith('prepareFromBranch'))).toHaveLength(1);
    expect(existsSync(h2.git.sessionDir('acme/shop', 1))).toBe(false);

    // PR 단계면 작업트리가 없을 때 PR 브랜치에서 다시 만든다
    const h3 = setup();
    await toCiWait(h3);
    rmSync(h3.git.sessionDir('acme/shop', 1), { recursive: true, force: true });
    await check(h3);
    expect(h3.git.calls).toContain('prepareFromBranch acme/shop#1 fix/1');
    expect(existsSync(h3.git.sessionDir('acme/shop', 1))).toBe(true);
    expect(h3.log(1)).toContain('GIT 작업트리가 없어 PR 브랜치 fix/1 에서 다시 만듭니다');
  });
});

describe('GitHub 에서 처리된 PR(S9)', () => {
  test('병합 대기 중 GitHub 에서 병합 → human_github, 이슈 닫기·브랜치·작업트리 정리, DONE', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
    h.clock.now += 11 * 60_000;
    await check(h);
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'DONE', mergeKind: 'human_github', mergeSha: 'd'.repeat(40) });
    expect(s.mergedAt).not.toBeNull();
    expect(states(h).slice(-2)).toEqual(['MERGE_WAIT → MERGING', 'MERGING → DONE']);
    expect(h.github.closed).toEqual([{ repo: 'acme/shop', number: 1 }]);
    expect(h.github.comments.at(-1)!.body).toContain('`develop` 에 병합됨 (#1, ddddddd)');
    expect(h.github.deletedBranches).toEqual(['fix/1']);
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
    expect(lastSent(h)).toStartWith('[이슈] 완료 acme/shop#1 병합 → develop (ddddddd)');
    expect(h.notifications.recent()[0]!.level).toBe('ok');
  });

  test('CI_WAIT 중 봇이 부르지 않은 병합 → unexpected, 경고', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected' });
    expect(lastSent(h)).toStartWith('[이슈] 예상하지 못한 병합 acme/shop#1');
    expect(h.notifications.recent()[0]!.level).toBe('warn');
  });

  test('저장소가 병합 뒤 브랜치를 지우거나 설정을 끄면 지우지 않는다, 지우기 실패도 DONE', async () => {
    const h = setup();
    h.github.mergeOpts = { merge: true, squash: false, rebase: false, deleteBranchOnMerge: true };
    await toCiWait(h);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
    await check(h);
    expect(h.github.deletedBranches).toEqual([]);

    const h2 = setup();
    h2.automation.setDeleteBranch(false);
    await toCiWait(h2);
    h2.github.failing.set('closeIssue', new Error('403'));
    h2.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
    await check(h2);
    expect(h2.session(1).state).toBe('DONE');
    expect(h2.github.deletedBranches).toEqual([]);
    expect(h2.log(1).some((l) => l.startsWith('ERROR 이슈 닫기 실패'))).toBe(true);
  });

  test('병합 없이 닫힘 → ABORTED, 작업트리만 지운다(브랜치는 남긴다)', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { state: 'CLOSED' });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', lastError: 'PR 이 병합 없이 닫힘' });
    expect(h.github.deletedBranches).toEqual([]);
    expect(h.github.closed).toEqual([]);
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
  });

  test('PR 상태 읽기가 실패해도 세션은 그대로, 같은 오류는 한 번만 남긴다', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.failing.set('pullStatus', new Error('GitHub 502'));
    await check(h);
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.log(1).filter((l) => l.includes('PR 상태 읽기 실패'))).toHaveLength(1);
  });

  test('PR 상태 읽기가 CI 상한 넘게 계속 실패하면 병합 대기로 넘긴다 — 읽히면 다시 잰다', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', null)] });
    h.github.failing.set('pullStatus', new Error('GitHub 401 Bad credentials'));
    await check(h);
    h.clock.now += 20 * 60_000;
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    // 한 번 읽히면 실패 시간을 새로 잰다
    h.github.failing.delete('pullStatus');
    await check(h);
    h.github.failing.set('pullStatus', new Error('GitHub 401 Bad credentials'));
    await check(h);
    h.clock.now += 20 * 60_000; // 처음 실패부터는 40분, 다시 실패한 뒤로는 20분
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: 'GitHub 에서 PR 상태를 읽지 못했습니다: GitHub 401 Bad credentials',
      mergeManual: true,
    });
    expect(lastSent(h)).toStartWith('[이슈] 병합 대기 acme/shop#1: GitHub 에서 PR 상태를 읽지 못했습니다: GitHub 401 Bad credentials');
    // 병합 대기에서 계속 실패해도 같은 일을 다시 알리지 않는다
    const sent = h.sent.length;
    h.clock.now += 40 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent);
    expect(h.session(1).state).toBe('MERGE_WAIT');
  });

  test('병합 대기에서 PR 상태 읽기가 CI 상한 넘게 실패하면 상태는 두고 한 번 알린다(알림함)', async () => {
    const h = setup();
    h.automation.setCiTimeoutMin(30);
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    const sent = h.sent.length;
    h.github.failing.set('pullStatus', new Error('GitHub 404 Not Found'));
    h.clock.now += 11 * 60_000;
    await check(h); // 첫 실패
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent);
    h.clock.now += 21 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent + 1);
    expect(lastSent(h)).toStartWith(
      '[이슈] ⚠️ PR 상태를 읽지 못함 acme/shop#1 — 30분 넘게 GitHub 에서 읽지 못했습니다: GitHub 404 Not Found',
    );
    expect(h.notifications.recent()[0]).toMatchObject({ level: 'warn' });
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_OFF });
    h.clock.now += 40 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent + 1); // 이어지는 동안 한 번만
    // 읽히면 풀리고, 다시 오래 실패하면 다시 알린다
    h.github.failing.delete('pullStatus');
    h.clock.now += 11 * 60_000;
    await check(h);
    h.github.failing.set('pullStatus', new Error('GitHub 404 Not Found'));
    h.clock.now += 11 * 60_000;
    await check(h);
    h.clock.now += 31 * 60_000;
    await check(h);
    expect(h.sent.length).toBe(sent + 2);
  });

  test('체크만 읽지 못한 응답으로는 판정하지 않는다 — 10분 넘게 이어지면 사람에게, 병합·닫힘은 그대로 본다', async () => {
    const h = setup();
    h.verifier.command = 'npm test'; // 「체크 없음」으로 읽으면 유예 뒤 로컬 검사가 돈다
    await toCiWait(h);
    const unreadable = 'Resource not accessible by personal access token';
    h.github.setPr(1, { checks: [], checksError: unreadable });
    await check(h);
    h.clock.now += 3 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending' });
    expect(h.verifier.commandRuns).toHaveLength(0);
    // 읽힌 체크가 통과로 보여도 그 응답으로 「CI 통과」를 내지 않는다
    h.github.setPr(1, { checks: [ciRun('build', 'SUCCESS')], checksError: unreadable });
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.log(1).filter((l) => l.startsWith('ERROR CI 결과(체크)를 읽지 못함'))).toHaveLength(1);
    h.clock.now += 8 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: `CI 결과를 읽지 못했습니다(토큰 권한을 확인하세요): ${unreadable}`,
    });
    expect(h.agent.requests.filter((r) => r.stage === 'FIX')).toHaveLength(1); // 처음 수정 한 번뿐 — CI 수정은 돌지 않았다
    // 병합 대기: 읽지 못한 응답으로 CI 기록을 지우지 않고, 병합은 알아챈다
    const detail = h.session(1).ciDetail;
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).ciDetail).toBe(detail);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_github' });
  });

  test('체크를 읽지 못하다가 읽히면 평소대로 판정한다', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [], checksError: 'timeout' });
    await check(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')], checksError: null });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'success', waitReason: REASON_REVIEW_OFF });
  });

  test('끝맺음은 칸을 기다리는 그 세션의 답변 뒤에 줄 서지 않는다(N4)', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    await toCiWait(h, 1, [result(DESIGN)]); // #1 이 CI_WAIT 로 칸을 비우면 #2 가 바로 분석 → 설계 확인
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    // #2 의 재설계가 칸(동시 1)을 쥔 채 붙잡혀 있다
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.agent.script.push(async () => {
      await gate;
      return result(DESIGN);
    });
    h.service.injectReply('설계를 다시 해 주세요', 2);
    await until(() => h.service.busySessionIds().includes(2), '#2 재설계 시작');
    // #1 의 피드백은 바로 PR_FIXING 으로 바꾸고, 수정(Claude)은 칸을 기다린다(바쁨이 아니다)
    h.service.injectReply('피드백: 고쳐 주세요', 1);
    await until(() => h.session(1).state === 'PR_FIXING', '#1 PR_FIXING');
    // 그 사이 GitHub 에서 병합됐다
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
    h.service.checkPrs();
    await until(() => h.session(1).state === 'DONE', '#1 끝맺음');
    expect(h.session(1).mergeKind).toBe('unexpected'); // 봇이 병합을 부르지 않은 PR_FIXING 중의 병합
    expect(h.github.closed).toEqual([{ repo: 'acme/shop', number: 1 }]);
    expect(h.session(2).state).toBe('ANALYZING'); // #2 는 아직 붙잡혀 있다
    release();
    await h.settle();
    expect(h.session(1).state).toBe('DONE'); // 줄 서 있던 피드백 수정은 끝난 세션에 적용되지 않는다
    expect(h.log(1).some((l) => l.startsWith('INFO 줄 서 있던 피드백 수정 버림 — 세션이 DONE'))).toBe(true);
    expect(h.agent.requests.filter((r) => r.prompt.includes('고쳐 주세요'))).toEqual([]);
  });
});

describe('CI 가 없을 때 로컬 검사(S10)', () => {
  /** 첫 확인(2분 유예) → 3분 뒤 확인. */
  async function noCiCheck(h: Harness): Promise<void> {
    await check(h);
    h.clock.now += 3 * 60_000; // 2분 유예 지남
    await check(h);
  }

  test('명시한 검사 명령이 통과하면 병합 대기, 기준 브랜치를 받아 합친 임시 작업트리에서 돌리고 지운다', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    await toCiWait(h);
    await noCiCheck(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'local_success',
      waitReason: '검사 명령 통과(CI 없음) — 리뷰 꺼짐, 사람 확인',
    });
    expect(h.verifier.commandRuns).toHaveLength(1);
    expect(h.verifier.commandRuns[0]!.worktree).toBe(`${h.git.sessionDir('acme/shop', 1)}__check`);
    expect(h.git.calls).toEqual(expect.arrayContaining(['mergeTreeConflicts develop', 'checkTree develop', 'disposeCheck']));
    // 합치기 바로 앞에서 기준 브랜치를 받는다(N6 — 유예 동안 앞서간 base 와 합치게)
    expect(h.git.calls[h.git.calls.indexOf('mergeTreeConflicts develop') - 1]).toBe('fetchBase develop');
    expect(JSON.parse(s.ciDetail!).local).toMatchObject({ command: 'npm test', ok: true });
    expect(lastSent(h)).toContain('CI 없음 — 검사 명령 통과: npm test');
  });

  test('검사 명령이 시작조차 못 하면(실행 불가 — 건너뜀) 수정 회차를 쓰지 않고 병합 대기', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.verifier.local = {
      name: '검사 명령: npm test',
      ok: true,
      skipped: true,
      output: '실행 불가(spawn sh ENOENT) — 건너뜀',
      elapsedMs: 0,
    };
    await toCiWait(h);
    const runsBefore = h.agent.requests.length;
    await noCiCheck(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'none',
      ciFixRounds: 0,
      waitReason: '검사 명령을 실행하지 못함 — 실행 불가(spawn sh ENOENT)',
    });
    expect(h.agent.requests).toHaveLength(runsBefore); // 돌지도 않은 명령을 고치라고 하지 않는다
    expect(h.verifier.commandRuns).toHaveLength(1);
  });

  test('검사 명령이 실패하면 수정 차례, 같은 head 로는 다시 돌리지 않는다', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.verifier.local = { name: '검사 명령: npm test', ok: false, skipped: false, output: 'FAIL a.test.js', elapsedMs: 900 };
    await toCiWait(h);
    h.usage.limited = true; // 수정 차례를 기다리게 둔다(S11 뒤에도 이 시험이 그대로 맞게 — 한도 동안에는 집지 않는다)
    await noCiCheck(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'local_failure' });
    expect(JSON.parse(h.session(1).ciDetail!).local).toMatchObject({ command: 'npm test', ok: false, output: 'FAIL a.test.js' });
    await check(h);
    expect(h.verifier.commandRuns).toHaveLength(1);
  });

  test('검사 결과는 그 head 에만 — 새 head 면 다시 돌리고, GitHub 이 아직 앞 head 를 주면 돌리지 않는다(I1)', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.verifier.local = { name: '검사 명령: npm test', ok: false, skipped: false, output: 'FAIL', elapsedMs: 900 };
    await toCiWait(h);
    h.usage.limited = true;
    await noCiCheck(h);
    expect(h.session(1).ciState).toBe('local_failure');
    // 봇이 뒤따르는 커밋을 올렸다고 치자 — GitHub 은 아직 앞 head 를 준다
    const next = fakeSha(2);
    const s = h.session(1);
    s.headSha = next;
    s.pushedShas = JSON.stringify([SHA1, next]);
    s.ciState = 'pending';
    s.ciSince = new Date(h.clock.now - 3 * 60_000);
    h.sessions.update(s);
    await check(h);
    expect(h.verifier.commandRuns).toHaveLength(1);
    expect(h.session(1).ciState).toBe('pending');
    // GitHub 이 새 head 를 반영하면 앞 head 의 결과를 쓰지 않고 다시 돌린다
    h.github.setPr(1, { headRefOid: next });
    h.verifier.local = { name: '검사 명령: npm test', ok: true, skipped: false, output: 'ok', elapsedMs: 900 };
    await check(h);
    expect(h.verifier.commandRuns).toHaveLength(2);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'local_success' });
    expect(JSON.parse(h.session(1).ciDetail!)).toMatchObject({ headSha: next, local: { ok: true } });
  });

  test('기준 브랜치와 충돌하면 명령을 돌리지 않고 사람에게', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.git.conflicts = true;
    await toCiWait(h);
    await noCiCheck(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '충돌 — 기준 브랜치와 겹칩니다. GitHub 에서 풀어 주세요(봇의 충돌 해결은 다음 판)',
    });
    expect(h.verifier.commandRuns).toHaveLength(0);

    // 옛 git(merge-tree 판정 불가)이면 임시 작업트리의 합치기로 본다
    const h2 = setup();
    h2.verifier.command = 'npm test';
    h2.git.conflicts = null;
    h2.git.checkConflicted = true;
    await toCiWait(h2);
    await noCiCheck(h2);
    expect(h2.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '충돌 — 기준 브랜치와 겹칩니다. GitHub 에서 풀어 주세요(봇의 충돌 해결은 다음 판)',
    });
    expect(h2.verifier.commandRuns).toHaveLength(0);
    expect(h2.git.calls).toContain('disposeCheck');
  });

  test('다른 CI 설정 파일(Jenkinsfile)이 있으면 로컬 검사를 하지 않는다', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.git.otherCi = ['Jenkinsfile'];
    await toCiWait(h);
    await noCiCheck(h);
    expect(h.session(1).state).toBe('CI_WAIT');
    expect(h.verifier.commandRuns).toHaveLength(0);
    expect(JSON.parse(h.session(1).ciDetail!).presence).toEqual({ kind: 'other', names: ['Jenkinsfile'] });
  });

  test('검사 중에 상태가 바뀌면 검사를 멈추게 한다(aborted 가 DB 를 본다)', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    await toCiWait(h);
    h.verifier.during = () => {
      const s = h.session(1);
      s.state = 'ABORTED'; // 중단이 들어왔다고 치자
      h.sessions.update(s);
    };
    await noCiCheck(h);
    expect(h.verifier.commandRuns[0]!.aborted()).toBe(true);
    expect(h.git.calls).toContain('disposeCheck');
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.log(1).some((l) => l.startsWith('INFO 검사 명령'))).toBe(false); // 죽인 명령의 결과를 남기지 않는다
  });

  test('임시 작업트리를 만들지 못하면 한 번 남기고 사람에게 — 1분마다 되풀이하지 않는다(I4)', async () => {
    const h = setup();
    h.verifier.command = 'npm test';
    h.git.failing.set('checkTree', new Error('disk full'));
    await toCiWait(h);
    await noCiCheck(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonCheckError('disk full') });
    expect(h.log(1).filter((l) => l.startsWith('ERROR PR 확인 중 오류'))).toHaveLength(1);
    expect(h.verifier.commandRuns).toHaveLength(0);
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.log(1).filter((l) => l.startsWith('ERROR PR 확인 중 오류'))).toHaveLength(1);
    expect(h.git.calls.filter((c) => c.startsWith('checkTree'))).toHaveLength(1);
  });

  test('검사 명령은 한 번에 하나 — 여러 세션이 함께 CI 없음이어도 차례로 돈다(N7)', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    await toCiWait(h, 1, [result(DESIGN)]);
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.injectReply('진행', 2);
    await h.settle();
    h.service.injectReply('진행', 2);
    await h.settle();
    expect(h.session(2).state).toBe('CI_WAIT');
    h.verifier.command = 'npm test';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.verifier.during = () => gate;
    await check(h); // 2분 유예
    h.clock.now += 3 * 60_000;
    h.service.checkPrs();
    await until(() => h.verifier.commandRuns.length === 1, '첫 검사 명령');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.verifier.commandRuns).toHaveLength(1); // 둘째는 첫째가 끝나기를 기다린다
    h.service.checkPrs(); // 기다리는 동안의 다음 확인은 겹치지 않는다
    await new Promise((r) => setTimeout(r, 5));
    expect(h.verifier.commandRuns).toHaveLength(1);
    release();
    await h.settle();
    expect(h.verifier.commandRuns).toHaveLength(2);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(2).state).toBe('MERGE_WAIT');
  });
});

/** PR 수정 세션의 보고(고쳤다). */
const FIXED = result('## 변경 요약\n- A.java: 실패한 테스트가 기대하는 값으로 고침\n## 검증 결과\n- gradlew test 통과\n## 반박\n없음');
const limitError = () => new UsageLimitError("You've hit your session limit", new Date(Date.UTC(2026, 10, 16, 5, 20)), 3);

/** CI 를 실패로 두고 한 번 확인한다(칸이 있으면 그 자리에서 PR_FIXING → …). */
async function failCi(h: Harness): Promise<void> {
  h.github.logs.set(4, 'Error: expected 1 got 2');
  h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
  await check(h);
}

describe('PR 수정: CI 실패(S11)', () => {
  test('실패가 취소·낡음뿐이면 고칠 것이 없다 — 수정 회차를 쓰지 않고 사람에게, 진짜 실패가 섞이면 고친다', async () => {
    const h = setup();
    await toCiWait(h);
    const fixes = h.agent.requests.filter((r) => r.stage === 'FIX').length;
    h.github.setPr(1, { checks: [ciRun('test', 'CANCELLED'), ciRun('lint', 'STALE'), ciRun('build', 'SUCCESS')] });
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'failure',
      ciFixRounds: 0,
      waitReason: '체크가 취소되었습니다 — 다시 돌려 주세요: test, lint',
    });
    expect(h.agent.requests.filter((r) => r.stage === 'FIX')).toHaveLength(fixes);
    expect(lastSent(h)).toStartWith('[이슈] 병합 대기 acme/shop#1: 체크가 취소되었습니다 — 다시 돌려 주세요: test, lint');

    const h2 = setup();
    await toCiWait(h2);
    h2.agent.script.push(FIXED);
    h2.github.logs.set(4, 'Error: expected 1 got 2');
    h2.github.setPr(1, { checks: [ciRun('test', 'FAILURE'), ciRun('lint', 'CANCELLED')] });
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'CI_WAIT', ciFixRounds: 1 });
  });

  test('같은 수정 세션이 고쳐 같은 브랜치에 커밋을 더하고, 새 head 로 CI_WAIT', async () => {
    const h = setup();
    await toCiWait(h);
    const runs = h.verifier.runs.length;
    h.agent.script.push(FIXED);
    await failCi(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      state: 'CI_WAIT',
      ciFixRounds: 1,
      headSha: fakeSha(2),
      ciState: 'pending',
      ciDetail: null,
      waitReason: null,
    });
    expect(JSON.parse(s.pushedShas)).toEqual([SHA1, fakeSha(2)]);
    expect(states(h).slice(-2)).toEqual(['CI_WAIT → PR_FIXING', 'PR_FIXING → CI_WAIT']);
    const req = h.agent.requests.at(-1)!;
    expect(req).toMatchObject({ stage: 'FIX', resume: true, sessionId: 'agent-session-1' });
    expect(req.prompt).toContain('PR #1(fix/1 → develop)의 CI 가 실패했습니다. 자동 수정 1/2회차입니다.');
    expect(req.prompt).toContain('Error: expected 1 got 2');
    expect(h.git.calls).toContain('syncToRemote fix/1');
    expect(h.git.pushed.at(-1)).toEqual({ branch: 'fix/1', message: 'fix: CI 실패 수정 (#1, 1회차)' });
    expect(h.verifier.runs).toHaveLength(runs + 1); // PR 수정 뒤 봇 검사 한 번
    expect(h.sent.some((m) => m.text.startsWith('[이슈] CI 수정 시작 acme/shop#1 (1/2회차)'))).toBe(true);
    expect(lastSent(h)).toStartWith('[이슈] CI 수정 푸시 acme/shop#1 (1회차) — head abc1235\nPR: https://github.com/acme/shop/pull/1');
    expect(
      h.notifications
        .recent()
        .slice(0, 2)
        .map((n) => n.level),
    ).toEqual(['info', 'info']);
    // 실행 이름은 화면 스테퍼가 CI 단계로 묶는 「CI 수정」으로 시작한다(화면 계약)
    expect(h.log(1).some((l) => l.startsWith('CLAUDE ▶ CI 수정 1회차 시작'))).toBe(true);
  });

  test('칸이 나면 CI 실패 수정이 새 이슈보다 먼저', async () => {
    const h = setup({}, [issue(1), issue(2), issue(3)]);
    await toCiWait(h, 1, [result(DESIGN)]); // #1 CI_WAIT → 칸이 비어 #2 분석 → DESIGN_WAIT
    expect([h.session(1).state, h.session(2).state, h.session(3).state]).toEqual(['CI_WAIT', 'DESIGN_WAIT', 'NEW']);
    await failCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'failure', ciFixRounds: 0 }); // 칸이 없다(#2 가 쥠)
    h.agent.script.push(FIXED, result(DESIGN)); // #1 의 CI 수정, 그다음 #3 의 분석
    await h.service.abortSession(2);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
    expect(h.session(3).state).toBe('DESIGN_WAIT');
    expect(h.agent.requests.slice(-2).map((r) => r.stage)).toEqual(['FIX', 'ANALYZE']); // #1 수정이 #3 분석보다 먼저
  });

  test('반복 상한(기본 2회)을 다 쓰면 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    for (const n of [2, 3]) {
      h.agent.script.push(FIXED);
      await failCi(h);
      expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(n) });
    }
    await failCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciFixRounds: 2, waitReason: 'CI 실패 — 자동 수정 2회를 다 씀' });
    expect(h.git.pushed.slice(1).map((p) => p.message)).toEqual(['fix: CI 실패 수정 (#1, 1회차)', 'fix: CI 실패 수정 (#1, 2회차)']);
  });

  test('고칠 것이 없다는 반박은 사람에게 그대로, 반박도 없으면 「고칠 것을 찾지 못함」', async () => {
    const h = setup();
    await toCiWait(h);
    h.git.setWork([]); // 푸시한 뒤의 깨끗한 작업트리 — 수정 세션이 아무것도 바꾸지 않는다
    h.agent.script.push(result('## 변경 요약\n없음\n## 반박\n이 테스트는 시간대에 따라 흔들립니다(코드와 무관)'));
    await failCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '수정 세션이 고치지 않음(반박): 이 테스트는 시간대에 따라 흔들립니다(코드와 무관)',
    });
    expect(h.git.pushed).toHaveLength(1);

    const h2 = setup();
    await toCiWait(h2);
    h2.git.setWork([]);
    h2.agent.script.push(FIXED); // 반박 「없음」
    await failCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '고칠 것을 찾지 못함' });

    // 세션이 고치면(작업트리가 바뀐다) 올린다
    const h3 = setup();
    await toCiWait(h3);
    h3.git.setWork([]);
    h3.agent.script.push(editing(h3.git, ['A.java'], FIXED));
    await failCi(h3);
    expect(h3.session(1)).toMatchObject({ state: 'CI_WAIT', ciFixRounds: 1, headSha: fakeSha(2) });
  });

  test('CI 수정: 앞 회차가 남긴 변경만 있고 세션이 바꾸지 않은 채 반박하면 그 변경을 올리지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.git.setWork(['B.java']); // 앞에서 끊긴 수정이 남긴 안 올린 변경
    h.agent.script.push(result('## 변경 요약\n없음\n## 반박\n러너의 디스크가 가득 차 실패했습니다(코드와 무관)'));
    await failCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason:
        '수정 세션이 고치지 않음(반박): 러너의 디스크가 가득 차 실패했습니다(코드와 무관) — 앞 회차의 안 올린 변경은 올리지 않고 작업트리에 남김: B.java',
    });
    expect(h.git.pushed).toHaveLength(1);
  });

  test('봇 검사가 실패하면 같은 세션에 한 번 더 — 통과하면 푸시, 또 실패하면 사람에게', async () => {
    const bad = { name: '빌드', ok: false, skipped: false, output: 'error: cannot find symbol', elapsedMs: 10 };
    const good = { name: '빌드', ok: true, skipped: false, output: '', elapsedMs: 10 };
    const h = setup();
    await toCiWait(h);
    h.verifier.checks = [bad];
    let runs = 0;
    h.verifier.during = () => {
      if (++runs === 2) {
        h.verifier.checks = [good]; // 두 번째 검사는 통과
      }
    };
    h.agent.script.push(FIXED, FIXED);
    await failCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
    expect(h.agent.requests.at(-1)!.prompt).toContain('봇 검사를 돌렸더니 실패했습니다');
    expect(h.agent.requests.at(-1)!.prompt).toContain('cannot find symbol');
    expect(h.log(1).some((l) => l.startsWith('CLAUDE ▶ PR 검사 반영 시작'))).toBe(true);

    const h2 = setup();
    await toCiWait(h2);
    h2.verifier.checks = [bad];
    h2.agent.script.push(FIXED, FIXED);
    await failCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '봇 검사 실패(한 번 더 고쳐도) — 변경은 작업트리에 남김' });
    expect(h2.git.pushed).toHaveLength(1);
  });

  test('수정 세션의 시간 초과·한도·오류는 실패로 닫지 않고 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.script.push(new AgentTimeoutError(false, 240 * 60_000, 12, 240 * 60_000));
    await failCi(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.session(1).waitReason).toStartWith('수정 세션 실패: claude(agent) 타임아웃 (240분 상한');

    const h2 = setup();
    await toCiWait(h2);
    h2.agent.script.push(limitError());
    await failCi(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '사용량 한도로 멈춤' });

    const h3 = setup();
    await toCiWait(h3);
    h3.agent.script.push(result('API Error: 500', { error: true }));
    await failCi(h3);
    expect(h3.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '수정 세션 실패: API Error: 500 — 변경은 작업트리에 남김' });
    expect(h3.alerts).toEqual([]); // 실패 알림(alerts)·FAILED 가 아니다
  });

  test('사용량 한도 동안에는 집지 않고, 풀리면 집는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.usage.limited = true;
    await failCi(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'failure', ciFixRounds: 0 });
    h.usage.limited = false;
    h.agent.script.push(FIXED);
    await h.service.scan(); // 스캔 주기가 #startNextIfIdle 을 부른다
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciFixRounds: 1, headSha: fakeSha(2) });
  });

  test('수정 차례가 올 때 자동화가 꺼져 있으면 수정하지 않고 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.usage.limited = true;
    await failCi(h);
    h.automation.setPrAutomation(false);
    h.usage.limited = false;
    await h.service.scan();
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciFixRounds: 0, waitReason: 'PR 뒤 자동화 꺼짐' });
    expect(h.agent.requests.filter((r) => r.stage === 'FIX')).toHaveLength(1); // 처음 수정 하나뿐
  });

  test('원격과 맞추지 못하거나 푸시가 실패하면 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.git.syncResult = { result: 'failed', local: ['A.java'] };
    const before = h.agent.requests.length;
    await failCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '원격과 맞추지 못함(안 올린 변경: A.java) — 「피드백」으로 다시 시키거나 중단하세요',
    });
    expect(h.agent.requests).toHaveLength(before); // 고치지 않았다

    const h2 = setup();
    await toCiWait(h2);
    h2.git.failing.set('pushFollowUp', new Error('rejected (non-fast-forward)'));
    h2.agent.script.push(FIXED);
    await failCi(h2);
    expect(h2.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      waitReason: '푸시 실패: rejected (non-fast-forward) — 커밋을 풀어 변경을 작업트리에 남김',
    });
    // C7(가): 봇의 SHA 는 푸시 전에 적었고 실패해도 빼지 않는다 — 원격이 받았는데 응답만 잃었으면 그 head 를 봇의 것으로 읽는다
    expect(JSON.parse(h2.session(1).pushedShas)).toEqual([SHA1, fakeSha(2)]);
    expect(h2.git.lastSha).toBe(SHA1); // 커밋은 풀렸다

    // 커밋을 만들지 못한 것은 푸시 실패로 적지 않는다(PR #33 리뷰) — 올리지 않았고 봇의 SHA 도 적지 않는다
    const h3 = setup();
    await toCiWait(h3);
    h3.git.failing.set('commitFollowUp', new Error('pre-commit hook failed'));
    h3.agent.script.push(FIXED);
    await failCi(h3);
    expect(h3.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      waitReason: '커밋 실패: pre-commit hook failed — 올리지 않음, 변경은 작업트리에 남김',
    });
    expect(JSON.parse(h3.session(1).pushedShas)).toEqual([SHA1]);
    expect(h3.git.calls.some((c) => c.startsWith('pushFollowUp'))).toBe(false);
  });

  test('맞춰 보니 다른 커밋이 들어와 있으면 그 위에 덮어 올리지 않고 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    const other = 'e'.repeat(40);
    h.git.before.set('syncToRemote', () => {
      h.git.lastSha = other; // fetch 로 다른 사람의 커밋을 받았다
    });
    const before = h.agent.requests.length;
    await failCi(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: other,
      waitReason: '다른 커밋이 들어옴(eeeeeee) — 받아들일지 정해 주세요',
    });
    expect(JSON.parse(h.session(1).pushedShas)).toEqual([SHA1]);
    expect(h.agent.requests).toHaveLength(before);
  });

  test('작업트리를 다시 만들지 못하면 사람에게', async () => {
    const h = setup();
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    h.usage.limited = true;
    await check(h); // 수정 차례를 기다린다
    rmSync(h.git.sessionDir('acme/shop', 1), { recursive: true, force: true });
    h.git.failing.set('prepareFromBranch', new Error('clone 실패'));
    h.usage.limited = false;
    await h.service.scan();
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: '작업트리를 다시 만들지 못함: clone 실패' });
  });

  test('이어 쓸 수정 세션이 없으면 새 세션에 PR 맥락(범위 diff)을 넣어 다시', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.script.push(new AgentError('claude(agent) 실패 (exit=1): No conversation found with session ID: agent-session-1'), FIXED);
    await failCi(h);
    const [first, second] = h.agent.requests.slice(-2);
    expect(first).toMatchObject({ resume: true, sessionId: 'agent-session-1' });
    expect(second).toMatchObject({ resume: false, sessionId: 'agent-session-3', stage: 'FIX' });
    expect(second!.prompt).toContain('--- PR 변경(기준 브랜치와의 차이) ---\nrange develop...abc1234');
    expect(second!.prompt).toContain('CI 가 실패했습니다');
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', claudeSessionId: 'agent-session-3', headSha: fakeSha(2) });
  });

  test('수정 중 GitHub 에서 병합되면 돌던 수정을 끝내고 정리(unexpected), 커밋을 더하지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.killable.add('agent-session-1');
    h.agent.script.push(async () => {
      h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
      h.service.checkPrs();
      await until(() => h.session(1).state === 'MERGING', 'PR_FIXING → MERGING');
      return FIXED;
    });
    await failCi(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected', mergeSha: 'd'.repeat(40) });
    expect(h.agent.killed).toContain('agent-session-1');
    expect(h.git.calls.some((c) => c.startsWith('commitFollowUp'))).toBe(false);
    expect(states(h).slice(-2)).toEqual(['PR_FIXING → MERGING', 'MERGING → DONE']);
  });
});

/** toCiWait → CI 통과 → MERGE_WAIT(「CI 통과 — 리뷰 꺼짐, 사람 확인」). */
async function toMergeWait(h: Harness, next: readonly AgentStep[] = []): Promise<void> {
  await toCiWait(h, 1, next);
  h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
  await check(h);
  expect(h.session(1).state).toBe('MERGE_WAIT');
}

/** 메신저 글로 병합(N1): 글 → 확인 카드(보여 준 head) → 카드의 [병합]. 카드의 대기 정보를 돌려준다. */
async function mergeByMessenger(h: Harness, text = '병합'): Promise<WaitTarget> {
  expect(h.service.deliverReply(text)).toBe('DELIVERED');
  await h.settle();
  const card = h.sent.at(-1)!.wait!;
  expect(card).toMatchObject({ confirmMerge: true });
  expect(h.service.replyFromChoice(card.sessionId, card.state, card.generation, '병합', card.sha ?? '')).toBeNull();
  await h.settle();
  return card;
}

describe('병합 대기의 답과 사람 병합(S12)', () => {
  test('메신저 「병합」은 확인 카드부터(N1) — 카드의 [병합]이 보여 준 head 로 병합하고 이슈 닫기·브랜치·작업트리 정리, DONE(human_button)', async () => {
    const h = setup();
    await toMergeWait(h);
    const inbox = h.notifications.recent().length;
    expect(h.service.deliverReply('병합')).toBe('DELIVERED');
    await h.settle();
    const card = h.sent.at(-1)!;
    expect(card.text.split('\n')[0]).toBe('[이슈] 「acme/shop#1」 abc1234 를 develop 에 병합할까요?');
    expect(card.wait).toMatchObject({ sessionId: 1, state: 'MERGE_WAIT', sha: SHA1, base: 'develop', confirmMerge: true });
    expect(h.notifications.recent()).toHaveLength(inbox); // 확인 카드는 메신저에만
    expect(h.github.merges).toEqual([]); // 아직 병합하지 않았다
    expect(h.session(1).state).toBe('MERGE_WAIT');

    expect(h.service.replyFromChoice(1, 'MERGE_WAIT', card.wait!.generation, '병합', SHA1)).toBeNull();
    await h.settle();
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'DONE', mergeKind: 'human_button', mergeSha: 'f'.repeat(40), mergeAttemptSha: SHA1 });
    expect(s.mergeAttemptAt).not.toBeNull();
    expect(h.github.merges).toEqual([{ repo: 'acme/shop', number: 1, sha: SHA1, method: 'merge' }]);
    expect(states(h).slice(-3)).toEqual(['CI_WAIT → MERGE_WAIT', 'MERGE_WAIT → MERGING', 'MERGING → DONE']);
    expect(h.github.closed).toEqual([{ repo: 'acme/shop', number: 1 }]);
    expect(h.github.deletedBranches).toEqual(['fix/1']);
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
    expect(lastSent(h)).toStartWith('[이슈] 완료 acme/shop#1 병합 → develop (fffffff)');
  });

  test('확인한 head 가 지금 head 와 다르면 병합하지 않는다(N1)', async () => {
    const h = setup();
    await toMergeWait(h);
    h.service.deliverReply('병합');
    await h.settle();
    const card = h.sent.at(-1)!.wait!;
    expect(h.service.replyFromChoice(1, 'MERGE_WAIT', card.generation, '병합', 'c'.repeat(40))).toBeNull();
    await h.settle();
    expect(h.github.merges).toEqual([]);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', mergeAttemptSha: null });
    expect(lastSent(h)).toStartWith(
      '[이슈] ⚠️ 병합하지 않았습니다 acme/shop#1 — 확인하신 head(ccccccc)가 지금 PR head(abc1234)와 다릅니다',
    );
    // head 를 싣지 않은 버튼 답도 병합하지 않는다
    h.service.replyFromChoice(1, 'MERGE_WAIT', card.generation, '병합', '');
    await h.settle();
    expect(h.github.merges).toEqual([]);
    expect(lastSent(h)).toContain('확인하신 head(없음)');
  });

  test('「병합 acme/shop#1」 꼴도 받는다(대기가 하나여도 참조를 뗀다)', async () => {
    const h = setup();
    await toMergeWait(h);
    await mergeByMessenger(h, '병합 acme/shop#1');
    expect(h.session(1).state).toBe('DONE');
  });

  test('병합 대기와 PR 전 대기가 함께면 대상 없는 답은 어느 세션에도 가지 않는다(중단·피드백·진행·병합)', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    await toMergeWait(h, [result(DESIGN)]); // #1 병합 대기, #2 설계 확인 대기
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    const runs = h.agent.requests.length;
    const before = [states(h, 1).length, states(h, 2).length];
    for (const text of ['중단', '피드백: 변수 이름을 바꿔 주세요', '진행', '병합']) {
      expect(h.service.deliverReply(text)).toBe('NEEDS_REF');
      await h.settle();
    }
    expect([h.session(1).state, h.session(2).state]).toEqual(['MERGE_WAIT', 'DESIGN_WAIT']);
    expect([states(h, 1).length, states(h, 2).length]).toEqual(before);
    expect(h.agent.requests.length).toBe(runs); // 재설계·수정 세션이 돌지 않았다
    expect(h.github.merges).toEqual([]);
    expect(h.sent.some((m) => m.text.includes('답변 앞에 대상을 붙여 주세요'))).toBe(true);
  });

  test('대상을 붙이면 그 세션으로 간다 — 병합 대기 알림이 안내한 꼴 그대로', async () => {
    const h = setup({}, [issue(1), issue(2)]);
    await toMergeWait(h, [result(DESIGN)]);
    // PR 전 대기의 「병합」은 안내만
    expect(h.service.deliverReply('shop#2 병합')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    expect(lastSent(h)).toContain('아직 PR 전(DESIGN_WAIT)이라 병합할 수 없습니다');
    // 「<ref> 피드백: …」 → 병합 대기 세션만 고친다
    h.agent.script.push(FIXED);
    expect(h.service.deliverReply('acme/shop#1 피드백: 로그 메시지를 한국어로')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', feedbackRounds: 1 });
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    // 「<ref> 중단」 → PR 전 세션만 닫는다
    expect(h.service.deliverReply('acme/shop#2 중단')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(2).state).toBe('ABORTED');
    expect(h.session(1).state).toBe('CI_WAIT');
  });

  test('병합 대기 하나뿐이면 대상 없는 답도 받는다', async () => {
    const h = setup();
    await toMergeWait(h);
    expect(lastSent(h)).toContain('답변: 「병합 acme/shop#1」 / 「acme/shop#1 피드백: …」 / 「acme/shop#1 중단」');
    expect(h.service.deliverReply('중단')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(1).state).toBe('ABORTED');
  });

  test('병합 대기가 둘이면 대상 없는 답은 받지 않는다', async () => {
    const h = setup({ env: { ISSUE_CONCURRENCY: '2' } }, [issue(1), issue(2)]);
    h.agent.script.push(result(DESIGN), result(DESIGN));
    await h.service.scan();
    await h.settle();
    for (const id of [1, 2]) {
      h.agent.script.push(result(SUMMARY), PASS);
      h.service.injectReply('진행', id);
      await h.settle();
      h.service.injectReply('진행', id);
      await h.settle();
      h.github.setPr(id, { checks: [ciRun('test', 'SUCCESS')] });
    }
    await check(h);
    expect([h.session(1).state, h.session(2).state]).toEqual(['MERGE_WAIT', 'MERGE_WAIT']);
    expect(h.service.deliverReply('피드백: 이름을 바꿔 주세요')).toBe('NEEDS_REF');
    expect(h.service.deliverReply('병합')).toBe('NEEDS_REF');
    await h.settle();
    expect([h.session(1).state, h.session(2).state]).toEqual(['MERGE_WAIT', 'MERGE_WAIT']);
  });

  test('「진행」은 병합이 아니다, 화면 입력칸의 「병합」은 버튼으로 보낸다', async () => {
    const h = setup();
    await toMergeWait(h);
    expect(h.service.deliverReply('진행')).toBe('IGNORED');
    await h.settle();
    expect(h.session(1).state).toBe('MERGE_WAIT');
    // 메신저의 답 꼴과 화면의 버튼을 함께 안내한다(화면에서는 「병합」을 적어도 받지 않는다)
    expect(lastSent(h)).toContain(
      '「진행」은 병합으로 읽지 않습니다. 병합하려면 메신저에서 「병합 acme/shop#1」(화면에서는 「병합」 버튼), 고치게 하려면 「acme/shop#1 피드백: …」.',
    );
    expect(h.service.injectReply('병합', 1)).toBe('병합은 화면의 「병합」 버튼으로 해 주세요(보신 head 를 확인하고 병합합니다).');
    expect(h.github.merges).toEqual([]);
  });

  test('화면 입력칸의 「진행」·「검증」은 전달하지 않는다 — 「전달했습니다」로 답하지 않는다(화면 계약)', async () => {
    const h = setup();
    await toMergeWait(h);
    const sent = h.sent.length;
    const events = h.eventsOf(1).length;
    for (const text of ['진행', '승인', '검증만 다시']) {
      const answer = h.service.injectReply(text, 1);
      expect(answer).toBe('병합 대기에서는 「병합」 버튼 또는 피드백만 받습니다 — 고치게 하려면 내용을 적어 주세요.');
      expect(answer).not.toContain('전달했습니다');
    }
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', feedbackRounds: 0 });
    expect(h.sent.length).toBe(sent); // 「관리 페이지 답변」 알림도 남기지 않는다
    expect(h.eventsOf(1).length).toBe(events);
    // 메신저의 「검증」도 같다, 「피드백:」 을 붙이면 피드백이다
    expect(h.service.deliverReply('검증')).toBe('IGNORED');
    h.agent.script.push(FIXED);
    expect(h.service.deliverReply('피드백: 검증만 다시')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', feedbackRounds: 1 });
  });

  test('diff 는 범위 diff, 상태는 현황', async () => {
    const h = setup();
    await toMergeWait(h);
    h.service.deliverReply('diff');
    await h.settle();
    expect(lastSent(h)).toBe(`[이슈] acme/shop#1 diff\nrange develop...abc1234\n${h.git.diffText}`);
    h.service.deliverReply('상태');
    await h.settle();
    expect(lastSent(h)).toContain('상태: MERGE_WAIT');
  });

  test('피드백 → PR 에 커밋을 더한다(자동 회차는 세지 않는다, 원격 맞춤 없이 잇는다)', async () => {
    const h = setup();
    await toMergeWait(h);
    h.agent.script.push(FIXED);
    expect(h.service.deliverReply('피드백: 로그 메시지를 한국어로')).toBe('DELIVERED');
    await h.settle();
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'CI_WAIT', ciFixRounds: 0, feedbackRounds: 1, headSha: fakeSha(2) });
    expect(states(h).slice(-2)).toEqual(['MERGE_WAIT → PR_FIXING', 'PR_FIXING → CI_WAIT']);
    expect(h.agent.requests.at(-1)!.prompt).toContain('사용자 피드백:\n로그 메시지를 한국어로');
    expect(h.log(1).some((l) => l.startsWith('CLAUDE ▶ PR 피드백 반영 시작'))).toBe(true);
    expect(h.git.pushed.at(-1)!.message).toBe('fix: 피드백 반영 (#1)');
    expect(h.git.calls.some((c) => c.startsWith('syncToRemote'))).toBe(false);
    expect(lastSent(h)).toStartWith('[이슈] 피드백 반영 푸시 acme/shop#1 — head abc1235');
  });

  test('피드백이 질문이면(세션이 바꾸지 않고 반박) 올리지 않고 답을 까닭으로 알린다, 반박도 없으면 「고칠 것을 찾지 못함」', async () => {
    const h = setup();
    await toMergeWait(h);
    h.git.setWork([]); // PR 을 올린 뒤의 깨끗한 작업트리
    h.agent.script.push(result('## 변경 요약\n없음\n## 반박\n재시도 횟수는 설정 파일의 기본값(3)을 따릅니다'));
    expect(h.service.deliverReply('피드백: 재시도는 몇 번 하나요?')).toBe('DELIVERED');
    await h.settle();
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      feedbackRounds: 1,
      headSha: SHA1,
      waitReason: '수정 세션이 고치지 않음(반박): 재시도 횟수는 설정 파일의 기본값(3)을 따릅니다',
    });
    expect(h.git.pushed).toHaveLength(1);
    expect(states(h).slice(-2)).toEqual(['MERGE_WAIT → PR_FIXING', 'PR_FIXING → MERGE_WAIT']);
    expect(lastSent(h)).toStartWith(
      '[이슈] 병합 대기 acme/shop#1: 수정 세션이 고치지 않음(반박): 재시도 횟수는 설정 파일의 기본값(3)을 따릅니다',
    );
    expect(h.agent.requests.at(-1)!.prompt).not.toContain('앞 회차에서 올리지 못한 변경');

    h.agent.script.push(FIXED); // 바꾼 것도 반박도 없다
    h.service.deliverReply('피드백: 한 번 더 봐 주세요');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', feedbackRounds: 2, waitReason: '고칠 것을 찾지 못함' });
    expect(h.git.pushed).toHaveLength(1);

    // 세션이 고치면 올린다
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    h.service.deliverReply('피드백: 로그 메시지를 한국어로');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', feedbackRounds: 3, headSha: fakeSha(2) });
    expect(h.git.pushed.at(-1)!.message).toBe('fix: 피드백 반영 (#1)');
  });

  test('앞 회차의 안 올린 변경이 남은 병합 대기: 질문에 답만 한 회차는 그 변경을 「피드백 반영」으로 올리지 않는다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.git.setWork(['B.java']); // 끊긴 CI 수정이 남긴 반쯤 된 변경
    h.agent.script.push(result('## 변경 요약\n없음\n## 반박\n테스트가 기대하는 시간대가 러너와 달라 실패했습니다'));
    h.service.deliverReply('피드백: 왜 실패했는지 설명만 해 주세요');
    await h.settle();
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: SHA1,
      waitReason:
        '수정 세션이 고치지 않음(반박): 테스트가 기대하는 시간대가 러너와 달라 실패했습니다 — 앞 회차의 안 올린 변경은 올리지 않고 작업트리에 남김: B.java',
    });
    expect(h.git.pushed).toHaveLength(1); // 「피드백 반영」으로 올리지 않았다
    expect(h.agent.requests.at(-1)!.prompt).toContain('참고: 작업트리에 앞 회차에서 올리지 못한 변경(B.java)이 남아 있습니다');
    expect(
      h.log(1).some((l) => l.startsWith('INFO 수정 세션의 반박(이번 회차에 바꾼 것 없음 — 앞 회차의 안 올린 변경은 올리지 않음)')),
    ).toBe(true);

    // 「이어서 진행」: 세션이 더 바꾸지 않아도 반박이 없으면 남은 변경을 올린다(푸시 실패·한도로 끊긴 회차를 잇는 길)
    h.agent.script.push(FIXED);
    h.service.deliverReply('피드백: 이어서 진행');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
    expect(h.git.pushed.at(-1)!.message).toBe('fix: 피드백 반영 (#1)');
  });

  test('남은 변경 위에 세션이 더 고쳤으면 반박이 있어도 올린다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.git.setWork(['B.java']);
    h.agent.script.push(
      editing(
        h.git,
        ['B.java', 'C.java'],
        result('## 변경 요약\n- C.java: 로그 추가\n## 반박\n두 번째 요청은 범위 밖이라 하지 않았습니다'),
      ),
    );
    h.service.deliverReply('피드백: 로그를 더하고 전체 구조도 바꿔 주세요');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
  });

  test('화면 입력칸의 피드백도 같다 — 결과 글에 「전달했습니다」(화면 계약)', async () => {
    const h = setup();
    await toMergeWait(h);
    h.agent.script.push(FIXED);
    expect(h.service.injectReply('로그 메시지를 한국어로', 1)).toStartWith('acme/shop#1 에 답변을 전달했습니다: 로그 메시지를 한국어로');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', feedbackRounds: 1, headSha: fakeSha(2) });
  });

  test('다른 커밋이 든 병합 대기에 피드백 → 원격에 맞추며 안 올린 변경을 버리고 그 커밋을 받아들인다', async () => {
    const h = setup();
    await toCiWait(h);
    const other = 'b'.repeat(40);
    h.github.setPr(1, { headRefOid: other });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: other });
    h.git.syncResult = { result: 'reset', local: ['A.java'] };
    h.git.remoteHead = other; // 맞추기 전 원격 머리 = 사람이 본 head
    h.agent.script.push(FIXED);
    h.service.deliverReply('피드백: 받아들이고 이어서 고쳐 주세요');
    await h.settle();
    expect(h.git.calls).toContain('syncToRemote fix/1 hard');
    expect(h.log(1).some((l) => l.includes('안 올린 변경을 버림: A.java'))).toBe(true);
    expect(h.agent.requests.at(-1)!.prompt).toContain('앞 회차의 안 올린 변경(A.java)을 버렸습니다');
    const s = h.session(1);
    expect(JSON.parse(s.pushedShas)).toEqual([SHA1, other, fakeSha(2)]);
    expect(s).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
  });

  test('피드백의 원격 맞춤 앞에 낯선 커밋을 본다 — 사람이 본 뒤 또 들어온 커밋이면 고치지 않고 병합 대기(N8)', async () => {
    const h = setup();
    await toCiWait(h);
    const other = 'b'.repeat(40);
    h.github.setPr(1, { headRefOid: other });
    await check(h);
    const newer = 'c'.repeat(40);
    h.git.remoteHead = newer; // 사람이 본 head(bbbbbbb) 뒤에 또 들어왔다
    h.git.syncResult = { result: 'reset', local: ['A.java'] };
    const runs = h.agent.requests.length;
    h.service.deliverReply('피드백: 이어서 고쳐 주세요');
    await h.settle();
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'MERGE_WAIT', headSha: newer, waitReason: '다른 커밋이 들어옴(ccccccc) — 받아들일지 정해 주세요' });
    expect(JSON.parse(s.pushedShas)).toEqual([SHA1]); // 받아들이지 않았다
    expect(h.agent.requests).toHaveLength(runs); // 고치지 않았다
    expect(h.log(1).some((l) => l.includes('안 올린 변경을 버림'))).toBe(false);
    expect(h.sent.at(-1)!.wait).toMatchObject({ state: 'MERGE_WAIT', sha: newer });
  });

  test('화면 병합: 지금 head 와 같은 SHA 일 때만, 병합 대기일 때만', async () => {
    const h = setup();
    await toMergeWait(h);
    expect(h.service.mergeFromPage(1, 'c'.repeat(40))).toEqual({
      ok: false,
      result: 'PR head 가 바뀌었습니다(보신 것 ccccccc → 지금 abc1234). 화면을 새로고침해 바뀐 내용을 확인해 주세요.',
    });
    expect(h.service.mergeFromPage(1, SHA1)).toEqual({ ok: true, result: 'acme/shop#1 병합을 시작합니다(abc1234 → develop).' });
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
    expect(h.service.mergeFromPage(1, SHA1)).toEqual({
      ok: false,
      result: 'acme/shop#1(지금 DONE) 는 병합 대기가 아닙니다. 화면을 새로고침해 주세요.',
    });
    expect(h.service.mergeFromPage(99, SHA1)).toEqual({ ok: false, result: '세션 99 는 병합 대기가 아닙니다. 화면을 새로고침해 주세요.' });
  });

  test('병합 방식: 프로젝트 설정이 먼저, 비우면 저장소가 허용하는 것 중 merge → squash → rebase', async () => {
    const h = setup();
    writeProjectSettings(h.settings, 'acme/shop', { mergeMethod: 'squash' });
    await toMergeWait(h);
    await mergeByMessenger(h);
    expect(h.github.merges[0]!.method).toBe('squash');

    const h2 = setup();
    h2.github.mergeOpts = { merge: false, squash: false, rebase: true, deleteBranchOnMerge: false };
    await toMergeWait(h2);
    await mergeByMessenger(h2);
    expect(h2.github.merges[0]!.method).toBe('rebase');
  });

  test('병합 실패: 405 는 병합 대기(방식·보호·승인 안내와 GitHub 문구, 새 세대), 409 는 CI 를 다시 본다 — 시도 기록은 지운다(N3·N2)', async () => {
    const h = setup();
    await toMergeWait(h);
    const gen = h.sent.at(-1)!.wait!.generation;
    h.github.mergeResults.push({
      merged: false,
      status: 405,
      kind: 'NOT_MERGEABLE',
      message: 'GitHub 405 오류: Pull Request is not mergeable',
    });
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason:
        '병합 실패(405): GitHub 405 오류: Pull Request is not mergeable — 병합 방식(설정 → 대상 프로젝트)·브랜치 보호·승인 조건을 확인하세요',
      mergeAttemptSha: null,
      mergeAttemptAt: null,
    });
    expect(h.sent.at(-1)!.wait!.generation).toBeGreaterThan(gen);

    h.github.mergeResults.push({ merged: false, status: 409, kind: 'HEAD_CHANGED', message: 'Head branch was modified.' });
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', ciState: 'pending', mergeAttemptSha: null });
    expect(lastSent(h)).toStartWith('[이슈] ⚠️ 병합하지 못함 acme/shop#1 — PR head 가 바뀌었습니다');
    expect(h.notifications.recent()[0]!.level).toBe('warn');
  });

  test('병합 응답을 모르는데 GitHub 에서는 병합돼 있으면 정리한다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.mergeResults.push({ merged: false, status: 502, kind: 'UNKNOWN', message: 'Bad gateway' });
    h.github.beforeMerge = () => h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button', mergeSha: 'e'.repeat(40) });
  });

  test('병합 응답을 모르고 아직 병합 전으로 보이면 CI 를 다시 본다 — 그 뒤 그 head 로 병합된 것을 보면 human_button(N2)', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.mergeResults.push({ merged: false, status: -1, kind: 'UNKNOWN', message: 'GitHub 연결 실패' });
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', mergeAttemptSha: SHA1 });
    expect(lastSent(h)).toStartWith('[이슈] ⚠️ 병합하지 못함 acme/shop#1 — 결과를 알 수 없습니다');
    // GitHub 이 늦게 병합을 끝냈다 — 봇이 부르지 않은 병합(unexpected)으로 읽지 않는다
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button', mergeSha: 'e'.repeat(40) });
    expect(lastSent(h)).toStartWith('[이슈] 완료 acme/shop#1 병합 → develop (eeeeeee)');
  });

  test('병합이 거부됐는데 다른 head 로 병합돼 있으면 버튼의 병합으로 적지 않는다', async () => {
    const h = setup();
    await toMergeWait(h);
    // 사람이 본 head 뒤에 커밋이 들어왔고 그 커밋째 GitHub 에서 병합됐다 — 봇의 병합 호출은 409
    h.github.mergeResults.push({ merged: false, status: 409, kind: 'HEAD_CHANGED', message: 'Head branch was modified.' });
    h.github.beforeMerge = () =>
      h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40), headRefOid: 'b'.repeat(40) });
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_github', mergeSha: 'e'.repeat(40) });
  });

  test('병합 호출이 예외로 끝나면 병합 대기로 — 그 뒤 피드백 수정은 정상으로 끝난다(N5)', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.failing.set('mergePullRequest', new Error('boom'));
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '병합 처리 중 오류: boom — 병합됐는지 다음 확인이 봅니다',
      mergeAttemptSha: SHA1,
    });
    expect(h.log(1).some((l) => l.startsWith('ERROR 병합 처리 오류: boom'))).toBe(true);
    h.github.failing.delete('mergePullRequest');
    h.agent.script.push(FIXED);
    h.service.deliverReply('피드백: 다시 고쳐 주세요');
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
  });

  test('다른 커밋으로 다시 들어온 병합 대기에는 앞 버튼이 먹지 않는다', async () => {
    const h = setup();
    await toMergeWait(h);
    const old = h.sent.at(-1)!.wait!.generation;
    h.github.setPr(1, { headRefOid: 'b'.repeat(40) });
    h.clock.now += 11 * 60_000; // 병합 대기는 10분마다 읽는다
    await check(h);
    expect(h.service.replyFromChoice(1, 'MERGE_WAIT', old, '병합', SHA1)).toBe('MERGE_WAIT(새 결과)');
    await h.settle();
    expect(h.github.merges).toEqual([]);
  });

  test('병합 대기는 대기마다 재촉하지 않고 하루 한 번 묶어서 — 기다린 시간은 병합 대기에 들어간 때부터(N9)', async () => {
    const h = setup({ env: { ISSUE_WAIT_REMIND_MS: '3600000' } });
    await toMergeWait(h);
    expect(h.session(1).mergeWaitSince).not.toBeNull();
    const count = () => h.sent.filter((m) => m.text.includes('병합 대기 1건이 기다리고 있습니다')).length;
    h.clock.now += 5 * 3_600_000;
    // 10분 확인이 체크를 새로 써 updated_at 이 바뀐다 — 기다린 시간은 그것과 상관없다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('lint', 'SUCCESS')] });
    await check(h);
    expect(h.session(1).updatedAt.getTime()).toBeGreaterThan(h.session(1).mergeWaitSince!.getTime() + 4 * 3_600_000);
    h.service.remindWaiting();
    await h.settle();
    expect(count()).toBe(0); // 6시간 전
    h.clock.now += 2 * 3_600_000;
    h.service.remindWaiting();
    h.service.remindWaiting();
    await h.settle();
    expect(count()).toBe(1);
    expect(lastSent(h)).toContain('• acme/shop#1 (7시간)');
    expect(h.sent.filter((m) => m.text.includes('시간째 기다리고 있습니다'))).toEqual([]); // 세션별 재촉은 없다
    expect(h.sent.at(-1)!.wait).toBeNull(); // 버튼 없는 알림
    expect(h.notifications.recent()[0]!.level).toBe('wait');
    h.clock.now += 24 * 3_600_000;
    h.service.remindWaiting();
    await h.settle();
    expect(count()).toBe(2);
  });
});

describe('PR 단계의 중단·재기동·한도(S13)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 10));

  test('병합 대기에서 「중단」: PR 에 코멘트, PR·브랜치는 남기고 작업트리만 지운다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.service.deliverReply('중단');
    await h.settle();
    const s = h.session(1);
    expect(s).toMatchObject({ state: 'ABORTED', lastError: '사용자 요청' });
    expect(h.github.comments.at(-1)).toMatchObject({ repo: 'acme/shop', number: 1 });
    expect(h.github.comments.at(-1)!.body).toContain('자동 처리 중단 (사용자 요청)');
    expect(h.github.deletedBranches).toEqual([]);
    expect(h.github.closed).toEqual([]);
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
    expect(lastSent(h)).toStartWith('[이슈] 중단됨 acme/shop#1 (사용자 요청). PR·브랜치는 남겼습니다');
    expect(h.notifications.recent()[0]!.level).toBe('warn');
  });

  test('CI 확인 중 화면에서 중단하면 줄을 기다리지 않고 바로 닫는다', async () => {
    const h = setup();
    await toCiWait(h);
    expect(await h.service.abortSession(1)).toBe('acme/shop#1 중단 요청을 접수했습니다.');
    expect(h.session(1).state).toBe('ABORTED');
    await h.settle();
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h); // 끝난 세션은 더 읽지 않는다
    expect(h.session(1).state).toBe('ABORTED');
  });

  test('PR 수정 중 중단: 돌던 Claude 를 끝내고, 커밋을 더하지 않고, 원격에 맞추지 않고 지운다(정한 것 (ai))', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.killable.add('agent-session-1');
    h.agent.script.push(async () => {
      expect(await h.service.abortSession(1)).toBe('acme/shop#1 중단 요청을 접수했습니다. (실행 중이던 수정을 종료합니다)');
      return result('중단됨', { error: true });
    });
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', lastError: '사용자 요청(대시보드)' });
    expect(h.agent.killed).toContain('agent-session-1');
    expect(h.git.calls.some((c) => c.startsWith('commitFollowUp'))).toBe(false);
    expect(h.git.calls.filter((c) => c.startsWith('syncToRemote'))).toEqual(['syncToRemote fix/1']); // 수정 전 맞춤 하나뿐
    expect(existsSync(h.git.sessionDir('acme/shop', 1))).toBe(false);
    expect(h.log(1).some((l) => l.includes('PR 수정 멈춤'))).toBe(false); // 병합 대기로 가지 않았다
    expect(h.github.comments.at(-1)!.body).toContain('자동 처리 중단');
  });

  test('자리를 기다리는 사람 피드백도 중단하면 바로 닫는다 — 줄 선 수정은 상태를 보고 물러난다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.add('acme/shop', [issue(1), issue(2)]); // #2 는 #1 이 병합 대기에 간 뒤에 생긴다(앞의 스캔이 집지 않게)
    // #2 의 분석이 작업 줄 자리(동시 1)를 쥔 채 멈춰 있게 한다
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.git.before.set('prepare', () => gate);
    h.agent.script.push(result(DESIGN));
    await h.service.scan();
    await tick();
    expect(h.session(2).state).toBe('ANALYZING');
    h.service.deliverReply('acme/shop#1 피드백: 이름을 바꿔 주세요');
    await tick();
    expect(h.session(1).state).toBe('PR_FIXING'); // 칸 계산을 넘어 바로(정한 것 (g)) — Claude 는 자리를 기다린다
    const asked = h.agent.requests.length;
    expect(await h.service.abortSession(1)).toBe('acme/shop#1 중단 요청을 접수했습니다.');
    expect(h.session(1).state).toBe('ABORTED');
    h.git.before.delete('prepare');
    release();
    await h.settle();
    expect(h.session(2).state).toBe('DESIGN_WAIT');
    expect(h.agent.requests.slice(asked).map((r) => r.stage)).toEqual(['ANALYZE']); // #1 의 수정은 돌지 않았다
    expect(h.log(1)).toContain('INFO 줄 서 있던 피드백 수정 버림 — 세션이 ABORTED');
  });

  test('병합 호출 중의 중단: 병합되지 않았으면 ABORTED, 이미 병합됐으면 DONE', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.mergeResults.push({ merged: false, status: 405, kind: 'NOT_MERGEABLE', message: 'not allowed' });
    h.github.beforeMerge = async () => {
      expect(await h.service.abortSession(1)).toBe('acme/shop#1 는 병합 호출 중입니다. 호출이 끝나면 병합되지 않았을 때만 중단합니다.');
    };
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', lastError: '사용자 요청' });
    expect(h.github.merges).toHaveLength(1);
    expect(h.github.comments.at(-1)!.body).toContain('자동 처리 중단');

    const h2 = setup();
    await toMergeWait(h2);
    h2.github.beforeMerge = async () => {
      await h2.service.abortSession(1);
    };
    expect(h2.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h2.settle();
    expect(h2.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
    expect(h2.log(1).some((l) => l.includes('중단 요청이 늦어 이미 병합됨'))).toBe(true);
  });

  test('GitHub 에서 병합돼 정리하는 중(MERGING)에 온 중단은 적용할 것이 없다 — DONE 으로 끝나고 표시가 남지 않는다', async () => {
    const h = setup();
    await toMergeWait(h);
    let answer = '';
    h.github.beforeMergeOptions = async () => {
      h.github.beforeMergeOptions = null;
      answer = await h.service.abortSession(1); // 병합 뒤 정리(브랜치 지우기 전 저장소 설정 읽기) 중
    };
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(answer).toBe('acme/shop#1 는 병합 호출 중입니다. 호출이 끝나면 병합되지 않았을 때만 중단합니다.');
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_github' });
    expect(h.log(1)).toContain('INFO 중단 요청이 늦어 이미 병합됨 — 병합 뒤 정리를 마쳤습니다');
  });

  test('병합 요청을 보내기 바로 앞에서 중단을 다시 본다(I3) — 병합 방식을 읽는 사이 온 중단이면 병합하지 않는다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.beforeMergeOptions = async () => {
      expect(h.session(1).state).toBe('MERGING');
      expect(await h.service.abortSession(1)).toBe('acme/shop#1 는 병합 호출 중입니다. 호출이 끝나면 병합되지 않았을 때만 중단합니다.');
    };
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    expect(h.github.merges).toEqual([]);
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', lastError: '사용자 요청', mergeAttemptSha: null });
    expect(h.github.comments.at(-1)!.body).toContain('자동 처리 중단');
  });

  test('병합 결과를 모르면 중단을 적용하지 않는다 — 병합됐을 수 있으니 CI 를 다시 보고, 다시 중단하라고 알린다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.mergeResults.push({ merged: false, status: 0, kind: 'UNKNOWN', message: '연결 끊김' });
    h.github.beforeMerge = async () => {
      await h.service.abortSession(1);
      h.github.failing.set('pullStatus', new Error('GitHub 502 Bad Gateway'));
    };
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', mergeAttemptSha: SHA1 });
    expect(h.sent.some((m) => m.text.includes('중단 요청은 병합 결과를 알 수 없어 적용하지 않았습니다'))).toBe(true);
    // 다음 확인이 그 head 로 병합된 것을 보면 버튼의 병합으로 끝맺는다(N2)
    h.github.failing.delete('pullStatus');
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
  });

  test('병합 응답을 못 받았으면 다시 읽어 「아직 병합 전」이어도 중단을 적용하지 않는다 — 늦게 끝난 병합을 놓치지 않는다', async () => {
    const h = setup();
    await toMergeWait(h);
    h.github.mergeResults.push({ merged: false, status: 502, kind: 'UNKNOWN', message: 'Bad gateway' });
    h.github.beforeMerge = async () => {
      await h.service.abortSession(1);
    };
    expect(h.service.mergeFromPage(1, SHA1).ok).toBe(true);
    await h.settle();
    // 다시 읽기는 성공했고 병합 전이다 — 그래도 닫지 않고 시도 기록을 둔다
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', mergeAttemptSha: SHA1 });
    expect(h.sent.some((m) => m.text.includes('중단 요청은 병합 결과를 알 수 없어 적용하지 않았습니다'))).toBe(true);
    expect(h.github.comments.some((c) => c.body.includes('자동 처리 중단'))).toBe(false);
    // GitHub 이 늦게 병합을 끝냈다 — 이슈를 닫고 버튼의 병합으로 끝맺는다
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
    expect(h.github.closed).toEqual([{ repo: 'acme/shop', number: 1 }]);
  });

  test('푸시한 뒤 PR 을 올리는 사이 온 중단(N5): CI 확인으로 넘어간 바로 그 자리에서 PR 을 남긴 채 닫는다', async () => {
    const h = setup();
    await toReviewWait(h);
    h.git.before.set('commitAndPush', async () => {
      h.git.before.delete('commitAndPush');
      await h.service.abortSession(1); // PUSHING 중: 푸시는 끝까지 한다
    });
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'ABORTED', prNumber: 1 });
    expect(states(h).slice(-2)).toEqual(['PUSHING → CI_WAIT', 'CI_WAIT → ABORTED']);
    expect(h.log(1)).toContain('INFO 푸시 뒤에 온 중단 요청 — PR 을 남기고 닫습니다');
    expect(h.sent.some((m) => m.text.startsWith('[이슈] PR 올림'))).toBe(false); // CI 를 지켜본다는 알림은 보내지 않는다
    expect(h.github.comments.at(-1)!.body).toContain('자동 처리 중단');
    expect(h.github.closed).toEqual([]);
    expect(lastSent(h)).toContain('PR·브랜치는 남겼습니다');
    // CI 확인을 하지 않는다
    h.github.setPr(1, { checks: [ciRun('test', 'FAILURE')] });
    await check(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.agent.requests.filter((r) => r.stage === 'FIX')).toHaveLength(1); // 처음 수정 한 번뿐
  });

  test('다시 띄우면: CI 확인·병합 대기는 그대로, PR 수정 중은 병합 대기(안 올린 변경), 병합 중은 병합 대기로 돌려 다음 확인이 본다', async () => {
    const h = setup({ env: { ISSUE_CONCURRENCY: '4' } });
    const make = (n: number, state: string, extra: Record<string, unknown> = {}) => {
      const s = h.sessions.insertIgnore({
        projectPath: 'acme/shop',
        issueNumber: n,
        issueTitle: `이슈 ${n}`,
        issueUrl: '',
        defaultBranch: 'develop',
        state,
      })!;
      Object.assign(s, {
        prNumber: n,
        headSha: 'a'.repeat(40),
        pushedShas: JSON.stringify(['a'.repeat(40)]),
        prAutomation: true,
        branchName: `fix/${n}`,
        baseBranch: 'develop',
        prUrl: `https://github.com/acme/shop/pull/${n}`,
        claudeSessionId: `s-${n}`,
        ...extra,
      });
      h.sessions.update(s);
      return s;
    };
    const ci = make(1, 'CI_WAIT', { ciState: 'pending', ciSince: new Date(h.clock.now) });
    const waiting = make(2, 'MERGE_WAIT', { waitReason: REASON_REVIEW_OFF });
    const fixing = make(3, 'PR_FIXING');
    const merging = make(4, 'MERGING');
    const tried = make(5, 'MERGING', { headSha: 'b'.repeat(40), mergeAttemptSha: 'b'.repeat(40), mergeAttemptAt: new Date(h.clock.now) });
    mkdirSync(join(h.git.sessionDir('acme/shop', 3), '.git'), { recursive: true }); // 끊긴 수정의 작업트리
    h.git.changed = ['A.java'];
    await h.service.start();
    expect(h.session(ci.id).state).toBe('CI_WAIT');
    expect(h.session(waiting.id)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_OFF });
    expect(h.session(fixing.id)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: '재시작으로 수정이 끊김 — 안 올린 변경: A.java',
      mergeManual: true,
    });
    expect(h.session(merging.id)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_MERGE_UNKNOWN });
    expect(h.session(tried.id)).toMatchObject({ state: 'MERGE_WAIT', mergeAttemptSha: 'b'.repeat(40) });
    expect(existsSync(h.git.sessionDir('acme/shop', 3))).toBe(true); // PR 단계의 작업트리는 지우지 않는다
    expect(h.sessions.find(1)!.lastError).toBeNull();

    // 병합 중이던 것이 실제로 병합돼 있었으면 다음 확인이 정리한다 — 버튼이 그 head 로 병합을 시도했으면 버튼의 병합(N2)
    for (let n = 1; n <= 5; n++) {
      await h.github.openPullRequest('acme/shop', `fix/${n}`, 'develop', 't', 'd', false);
    }
    h.github.setPr(4, { state: 'MERGED', merged: true, mergeCommitSha: 'd'.repeat(40) });
    h.github.setPr(5, { state: 'MERGED', merged: true, mergeCommitSha: 'c'.repeat(40), headRefOid: 'b'.repeat(40) });
    await check(h);
    expect(h.session(merging.id)).toMatchObject({ state: 'DONE', mergeKind: 'human_github' });
    expect(h.session(tried.id)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
  });

  test('C7(가): 봇의 SHA 를 적고 푸시한 뒤 head 를 옮기기 전에 끊겼으면 다음 확인이 그 head 를 봇의 것으로 이어 간다', async () => {
    // 기록 뒤·푸시 뒤 재기동: PR_FIXING → 병합 대기(재시작) → 확인이 GitHub head X(봇이 적어 둔 것)를 보고 head 를 옮겨 다시 알린다
    const h = setup();
    await toCiWait(h);
    const x = fakeSha(2);
    const s = h.session(1);
    Object.assign(s, { state: 'PR_FIXING', pushedShas: JSON.stringify([SHA1, x]) });
    h.sessions.update(s);
    h.github.setPr(1, { headRefOid: x, checks: [ciRun('test', null)] });
    h.git.changed = [];
    await h.service.start();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: SHA1 });
    const waits = h.sent.filter((m) => m.wait !== null).length;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      headSha: x,
      ciState: 'pending',
      waitReason: '봇의 커밋(abc1235)이 올라가 있음 — CI 를 다시 봅니다',
    });
    expect(JSON.parse(h.session(1).pushedShas)).toEqual([SHA1, x]); // 다른 커밋으로 읽지 않았다
    const wait = h.sent.filter((m) => m.wait !== null);
    expect(wait).toHaveLength(waits + 1); // 같은 상태로 다시 — 새 head 의 버튼으로 다시 알린다
    expect(wait.at(-1)!.wait).toMatchObject({ state: 'MERGE_WAIT', sha: x });
    expect(h.log(1)).toContain('REMOTE 봇이 올린 커밋 abc1235 이(가) PR head — head 를 옮기고 CI 를 처음부터 봅니다');

    // 다음 확인(10분 뒤): 그 head 의 CI 가 통과하면 CI 까닭이라 통과로 고쳐 쓴다(리뷰는 다시 돌리지 않는다)
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: x, ciState: 'success', waitReason: REASON_CI_PASSED });

    // CI 확인 중이면 head 를 옮기고 CI 를 처음부터 — 병합 대기로 가지 않는다
    const h2 = setup();
    await toCiWait(h2);
    const s2 = h2.session(1);
    s2.pushedShas = JSON.stringify([SHA1, x]);
    h2.sessions.update(s2);
    h2.github.setPr(1, { headRefOid: x, checks: [ciRun('test', 'FAILURE')] });
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: x, ciState: 'pending', ciDetail: null, waitReason: null });
    expect(h2.agent.requests.filter((r) => r.stage === 'FIX')).toHaveLength(1); // 그 응답의 체크로 고치러 가지 않았다(처음 수정 하나뿐)
    h2.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h2);
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: x, waitReason: REASON_REVIEW_OFF });

    // 봇이 앞에 올린 SHA 로 돌아간 head(누가 되돌림·반영 전)는 지금처럼 판정하지 않는다
    const h3 = setup();
    await toCiWait(h3);
    const s3 = h3.session(1);
    Object.assign(s3, { headSha: x, pushedShas: JSON.stringify([SHA1, x]) });
    h3.sessions.update(s3);
    h3.github.setPr(1, { headRefOid: SHA1, checks: [ciRun('test', 'SUCCESS')] });
    await check(h3);
    expect(h3.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: x });
  });

  test('C7(가): 봇의 SHA 를 적은 뒤 푸시 전에 끊겼으면 원격 head 는 그대로 — 적어 둔 SHA 는 해가 없다', async () => {
    const h = setup();
    await toCiWait(h);
    const s = h.session(1);
    Object.assign(s, { state: 'PR_FIXING', pushedShas: JSON.stringify([SHA1, fakeSha(2)]) });
    h.sessions.update(s);
    h.git.changed = ['A.java'];
    await h.service.start();
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', headSha: SHA1, waitReason: '재시작으로 수정이 끊김 — 안 올린 변경: A.java' });
    expect(h.log(1).some((l) => l.includes('봇이 올린 커밋'))).toBe(false);
  });

  test('C7(가): 커밋한 사이 중단되면 올리지 않는다 — 봇의 SHA 도 적지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    h.agent.script.push(editing(h.git, ['A.java'], result('## 변경 요약\n- 고침')));
    h.git.before.set('commitFollowUp', async () => {
      await h.service.abortSession(1);
    });
    await failCi(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.git.calls.some((c) => c.startsWith('pushFollowUp'))).toBe(false);
    expect(JSON.parse(h.session(1).pushedShas)).toEqual([SHA1]);
    expect(h.log(1)).toContain('INFO 커밋 abc1235 은(는) 만들었지만 그 사이 중단·종료 — 올리지 않음');
  });

  test('병합 뒤 정리가 재기동으로 끊겼으면 적어 둔 판정을 두고 이슈 코멘트를 다시 달지 않는다', async () => {
    const h = setup();
    await toCiWait(h);
    // CI 확인 중에 누군가 GitHub 에서 병합 → 봇이 부르지 않은 병합으로 끝맺는 중(코멘트까지 달고) 프로세스가 죽었다
    const s = h.session(1);
    Object.assign(s, { state: 'MERGING', mergedAt: new Date(h.clock.now), mergeSha: 'e'.repeat(40), mergeKind: 'unexpected' });
    h.sessions.update(s);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    const comments = h.github.comments.length;
    await h.service.start();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_MERGE_UNKNOWN });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected', mergeSha: 'e'.repeat(40) });
    expect(h.github.comments.length).toBe(comments); // 「병합됨」 코멘트가 한 번 더 달리지 않는다
    expect(h.github.closed).toEqual([{ repo: 'acme/shop', number: 1 }]); // 닫기는 다시 한다
    expect(lastSent(h)).toStartWith('[이슈] 예상하지 못한 병합 acme/shop#1');
    expect(h.log(1)).toContain('REMOTE GitHub 에서 병합됨 — 봇이 부르지 않은 병합 (eeeeeee)');
  });

  test('사용량 한도여도 GitHub 읽기·병합은 돈다(정한 것 (u))', async () => {
    const h = setup();
    await toCiWait(h);
    h.usage.limited = true;
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    await mergeByMessenger(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
  });
});
