import { afterEach, describe, expect, test } from 'bun:test';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import {
  ABORTED,
  ANALYZING,
  CI_WAIT,
  DESIGN_WAIT,
  DONE,
  FAILED,
  FIXING,
  holdsSlot,
  isPrStage,
  isWaiting,
  MERGE_WAIT,
  MERGING,
  NEW,
  PR_FIXING,
  PR_POLL_STATES,
  PR_REVIEWING,
  PREPARING,
  READY,
  REVIEW_WAIT,
} from '../src/issue/session.ts';
import { IssueSessionStore, type NewSession, sessionView } from '../src/issue/session-store.ts';

const databases: AppDatabase[] = [];
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

/** 시각이 호출마다 1초씩 가는 저장소. */
function store(): IssueSessionStore {
  const d = openMemoryDatabase();
  databases.push(d);
  let t = Date.UTC(2026, 10, 16, 0, 0, 0);
  return new IssueSessionStore(d.db, () => (t += 1000));
}

const issue = (n: number, state: string = NEW, project = 'acme/shop'): NewSession => ({
  projectPath: project,
  issueNumber: n,
  issueTitle: `이슈 ${n}`,
  issueUrl: `https://github.com/${project}/issues/${n}`,
  defaultBranch: 'main',
  state,
});

describe('이슈 세션 저장소', () => {
  test('넣고 찾는다. 같은 이슈는 다시 넣지 않는다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1))!;
    expect(a.id).toBeGreaterThan(0);
    expect(a.state).toBe(NEW);
    expect(a.feedbackRounds).toBe(0);
    expect(a.verifyRounds).toBe(0);
    expect(s.insertIgnore(issue(1))).toBeNull();
    // 다른 프로젝트의 같은 번호는 다른 이슈다
    expect(s.insertIgnore(issue(1, NEW, 'acme/api'))).not.toBeNull();
    expect(s.find(a.id)).toEqual(a);
    expect(s.findByIssue('acme/shop', 1)?.id).toBe(a.id);
    expect(s.findByIssue('acme/shop', 2)).toBeNull();
    expect(s.find(999)).toBeNull();
  });

  test('통째로 쓰고 고친 시각을 올린다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1))!;
    const before = a.updatedAt.getTime();
    a.state = DESIGN_WAIT;
    a.designText = '## 설계';
    a.claudeSessionId = 'sess-1';
    a.workType = 'fix';
    a.baseBranch = 'develop';
    a.verifyRounds = 2;
    a.issueTitle = '바뀐 제목';
    expect(s.update(a)).toBe(true);
    expect(a.updatedAt.getTime()).toBeGreaterThan(before);
    const read = s.find(a.id)!;
    expect(read).toEqual(a);
    expect(read.createdAt.getTime()).toBe(a.createdAt.getTime());
  });

  test('updateIf: DB 상태가 기대와 다르면 쓰지 않는다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1, PREPARING))!;
    // 그 사이 사용자가 중단했다
    const other = s.find(a.id)!;
    other.state = ABORTED;
    s.update(other);

    a.state = READY;
    a.designText = '늦게 온 선분석';
    expect(s.updateIf(a, PREPARING)).toBe(false);
    expect(s.find(a.id)!.state).toBe(ABORTED);
    expect(s.find(a.id)!.designText).toBeNull();

    const b = s.insertIgnore(issue(2, PREPARING))!;
    b.state = READY;
    expect(s.updateIf(b, PREPARING)).toBe(true);
    expect(s.find(b.id)!.state).toBe(READY);
  });

  test('claimState: 한 번만 선점된다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1))!;
    expect(s.claimState(a.id, NEW, ANALYZING)).toBe(true);
    expect(s.claimState(a.id, NEW, PREPARING)).toBe(false);
    expect(s.find(a.id)!.state).toBe(ANALYZING);
  });

  test('restartIfFinished: 끝난 세션만 NEW 로 되돌리고 결과를 비운다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1))!;
    Object.assign(a, {
      state: DONE,
      claudeSessionId: 'sess',
      branchName: 'fix/1',
      designText: '설계',
      changeSummary: '요약',
      commitSha: 'abc',
      prUrl: 'https://x/pr/1',
      lastError: '오류',
      feedbackRounds: 3,
      verifyRounds: 2,
      verifyResult: '보고',
      workType: 'fix',
      baseBranch: 'develop',
      prNumber: 7,
      headSha: 'a'.repeat(40),
      pushedShas: JSON.stringify(['a'.repeat(40)]),
      prAutomation: true,
      ciState: 'success',
      ciSince: new Date(Date.UTC(2026, 10, 16)),
      ciDetail: '{"headSha":"x"}',
      ciFixRounds: 2,
      reviewFixRounds: 1,
      mergeManual: true,
      waitReason: '까닭',
      mergedAt: new Date(Date.UTC(2026, 10, 17)),
      mergeSha: 'b'.repeat(40),
      mergeKind: 'human_button',
      mergeAttemptSha: 'c'.repeat(40),
      mergeAttemptAt: new Date(Date.UTC(2026, 10, 17, 1)),
      mergeWaitSince: new Date(Date.UTC(2026, 10, 16, 2)),
      mergeGate: '{"headSha":"a"}',
      mergeAttemptKind: 'auto',
      prOpenedAt: new Date(Date.UTC(2026, 10, 15)),
    });
    s.update(a);
    // 통째로 쓰기가 새 열도 쓴다
    expect(s.find(a.id)).toEqual(a);
    expect(s.restartIfFinished(a.id, '새 제목')).toBe(true);
    const r = s.find(a.id)!;
    expect(r.state).toBe(NEW);
    expect(r.issueTitle).toBe('새 제목');
    expect([r.claudeSessionId, r.branchName, r.designText, r.changeSummary, r.commitSha, r.prUrl, r.lastError]).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(r.feedbackRounds).toBe(0);
    // 앞 실행의 검증 기록도 남지 않는다(회차가 남으면 새 실행의 자동 재수정이 돌지 않는다)
    expect([r.verifyRounds, r.verifyResult, r.workType, r.baseBranch]).toEqual([0, null, null, null]);
    // PR 뒤 기록도 비운다(새 실행은 새 PR·새 head 로 처음부터)
    expect([r.prNumber, r.headSha, r.pushedShas, r.prAutomation, r.ciState, r.ciSince, r.ciDetail, r.ciFixRounds]).toEqual([
      null,
      null,
      '[]',
      false,
      null,
      null,
      null,
      0,
    ]);
    expect(r.reviewFixRounds).toBe(0);
    expect([r.mergeManual, r.waitReason, r.mergedAt, r.mergeSha, r.mergeKind]).toEqual([false, null, null, null, null]);
    // 병합 시도 기록(N2)·병합 대기 시작 시각(N9)도
    expect([r.mergeAttemptSha, r.mergeAttemptAt, r.mergeWaitSince]).toEqual([null, null, null]);
    // 자동 병합 관문의 기록(3.7.0)도
    expect([r.mergeGate, r.mergeAttemptKind, r.prOpenedAt]).toEqual([null, null, null]);
    // 두 번째 요청은 거부(이미 다시 시작됨)
    expect(s.restartIfFinished(a.id, '또')).toBe(false);

    const b = s.insertIgnore(issue(2, FIXING))!;
    expect(s.restartIfFinished(b.id, 'x')).toBe(false);
    for (const state of [ABORTED, FAILED]) {
      const c = s.insertIgnore(issue(10 + state.length, state))!;
      expect(s.restartIfFinished(c.id, 'x')).toBe(true);
    }
  });

  test('상태별 조회', () => {
    const s = store();
    const queued = s.insertIgnore(issue(1, NEW))!;
    const queued2 = s.insertIgnore(issue(2, NEW))!;
    const preparing = s.insertIgnore(issue(3, PREPARING))!;
    const ready = s.insertIgnore(issue(4, READY))!;
    const design = s.insertIgnore(issue(5, DESIGN_WAIT))!;
    const fixing = s.insertIgnore(issue(6, FIXING))!;
    const review = s.insertIgnore(issue(7, REVIEW_WAIT))!;
    s.insertIgnore(issue(8, DONE));
    s.insertIgnore(issue(9, ABORTED));
    s.insertIgnore(issue(10, FAILED));

    expect(s.findActiveAll().map((x) => x.id)).toEqual([design.id, fixing.id, review.id]);
    expect(s.findAbortable().map((x) => x.id)).toEqual([queued.id, queued2.id, preparing.id, ready.id, design.id, fixing.id, review.id]);
    expect(s.findWaiting().map((x) => x.id)).toEqual([design.id, review.id]);
    expect(s.findNextNew()?.id).toBe(queued.id);
    expect(s.findReady()?.id).toBe(ready.id);
    expect(s.findPreparing()?.id).toBe(preparing.id);
    // 가장 최근에 바뀐 활성 세션
    expect(s.findActive()?.id).toBe(review.id);
    design.lastError = '방금 고침';
    s.update(design);
    expect(s.findActive()?.id).toBe(design.id);
  });

  test('활성 세션이 없으면 null', () => {
    const s = store();
    s.insertIgnore(issue(1, NEW));
    s.insertIgnore(issue(2, DONE));
    expect(s.findActive()).toBeNull();
    expect(s.findReady()).toBeNull();
    expect(s.findWaiting()).toEqual([]);
  });

  test('최근 목록: 경량 조회는 긴 본문을 뺀다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1))!;
    const b = s.insertIgnore(issue(2))!;
    a.designText = '긴 설계';
    a.changeSummary = '긴 요약';
    a.verifyResult = '긴 보고';
    a.lastError = '오류';
    s.update(a);

    expect(s.recent(10).map((x) => x.id)).toEqual([a.id, b.id]);
    expect(s.recent(1).map((x) => x.id)).toEqual([a.id]);
    expect(s.recent(10)[0]!.designText).toBe('긴 설계');

    const light = s.recentLight(10);
    expect(light.map((x) => x.id)).toEqual([a.id, b.id]);
    expect(light[0]!.designText).toBeNull();
    expect(light[0]!.changeSummary).toBeNull();
    expect(light[0]!.verifyResult).toBeNull();
    expect(light[0]!.lastError).toBe('오류');
    expect(Object.keys(light[0]!).sort()).toEqual(Object.keys(a).sort());
  });

  test('화면 모양: 시각은 ISO 문자열, 파생 값 포함', () => {
    const s = store();
    const a = s.insertIgnore(issue(1, DESIGN_WAIT))!;
    const v = sessionView(a);
    expect(v.createdAt).toBe(a.createdAt.toISOString());
    expect(v.updatedAt.endsWith('Z')).toBe(true);
    expect([v.waiting, v.active, v.pending]).toEqual([true, true, false]);
    expect(sessionView(s.insertIgnore(issue(2, READY))!).pending).toBe(true);
    expect(sessionView(s.insertIgnore(issue(3, DONE))!).active).toBe(false);
  });

  test('PR 뒤 상태: 대기·칸·PR 단계 판정', () => {
    expect(isWaiting({ state: MERGE_WAIT })).toBe(true);
    expect([CI_WAIT, PR_FIXING, MERGING].map((state) => isWaiting({ state }))).toEqual([false, false, false]);
    // 칸: CI_WAIT·MERGE_WAIT 는 차지하지 않는다(§1-2). 대기열·선분석·끝난 것도 아니다
    expect([ANALYZING, DESIGN_WAIT, FIXING, REVIEW_WAIT, PR_FIXING, MERGING].map((state) => holdsSlot({ state }))).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect([NEW, PREPARING, READY, CI_WAIT, MERGE_WAIT, DONE, ABORTED, FAILED].map((state) => holdsSlot({ state }))).toEqual(
      Array(8).fill(false),
    );
    expect([CI_WAIT, PR_FIXING, MERGE_WAIT, MERGING].every((state) => isPrStage({ state }))).toBe(true);
    expect(isPrStage({ state: REVIEW_WAIT })).toBe(false);
    // PR 리뷰(3.6.0): PR 단계이고 칸을 쥐고 사람을 기다리지 않는다. 확인 주기가 읽고 PR 작업트리를 쓴다
    expect([isPrStage({ state: PR_REVIEWING }), holdsSlot({ state: PR_REVIEWING }), isWaiting({ state: PR_REVIEWING })]).toEqual([
      true,
      true,
      false,
    ]);
    expect(PR_POLL_STATES).toEqual([CI_WAIT, PR_REVIEWING, PR_FIXING, MERGE_WAIT]);
  });

  test('findWaiting 은 병합 대기도, findInStates 는 고른 상태만 오래된 순으로', () => {
    const s = store();
    const a = s.insertIgnore(issue(1, MERGE_WAIT))!;
    const b = s.insertIgnore(issue(2, DESIGN_WAIT))!;
    const c = s.insertIgnore(issue(3, CI_WAIT))!;
    s.insertIgnore(issue(4, FIXING));
    expect(s.findWaiting().map((x) => x.id)).toEqual([a.id, b.id]);
    expect(s.findInStates([CI_WAIT, MERGE_WAIT]).map((x) => x.id)).toEqual([a.id, c.id]);
    expect(s.findInStates([])).toEqual([]);
  });

  test('새 열의 기본값과 목록용 조회는 ci_detail·merge_gate 를 싣지 않는다', () => {
    const s = store();
    const a = s.insertIgnore(issue(1))!;
    expect([a.prNumber, a.headSha, a.pushedShas, a.prAutomation, a.ciFixRounds, a.mergeManual]).toEqual([
      null,
      null,
      '[]',
      false,
      0,
      false,
    ]);
    expect([a.mergeGate, a.mergeAttemptKind, a.prOpenedAt]).toEqual([null, null, null]);
    Object.assign(a, { state: CI_WAIT, ciDetail: '{"big":true}', mergeGate: '{"big":true}', ciSince: new Date(Date.UTC(2026, 10, 16, 1)) });
    s.update(a);
    const light = s.recentLight(10)[0]!;
    expect(light.ciDetail).toBeNull();
    expect(light.mergeGate).toBeNull();
    expect(light.ciSince?.toISOString()).toBe('2026-11-16T01:00:00.000Z');
    const view = sessionView(s.find(a.id)!);
    expect(view.ciSince).toBe('2026-11-16T01:00:00.000Z');
    expect(view.mergedAt).toBeNull();
    expect([view.mergeAttemptSha, view.mergeAttemptAt, view.mergeWaitSince]).toEqual([null, null, null]);
    Object.assign(a, {
      mergeAttemptAt: new Date(Date.UTC(2026, 10, 16, 2)),
      mergeWaitSince: new Date(Date.UTC(2026, 10, 16, 3)),
      prOpenedAt: new Date(Date.UTC(2026, 10, 16, 4)),
    });
    s.update(a);
    const later = sessionView(s.find(a.id)!);
    expect([later.mergeAttemptAt, later.mergeWaitSince, later.prOpenedAt]).toEqual([
      '2026-11-16T02:00:00.000Z',
      '2026-11-16T03:00:00.000Z',
      '2026-11-16T04:00:00.000Z',
    ]);
  });
});
