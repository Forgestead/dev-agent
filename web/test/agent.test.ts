import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { IssueSessionView, MergeGateItemView, MergeGateView, PrReviewFindingView, PrReviewView } from '@api/agent.ts';
import type { IssueEventView } from '@api/common.ts';
import { describe, expect, test } from 'bun:test';

import {
  diffTotals,
  diffTree,
  fileBodyHtml,
  fileMatches,
  type Highlighter,
  HL_MAX_LINES,
  hlFile,
  hlLang,
  hlPrepare,
  hlSplit,
  parseDiff,
} from '../src/screens/agent/diff.ts';
import { md, verifyMd } from '../src/screens/agent/md.ts';
import {
  abortConfirm,
  actionView,
  addLiveEvent,
  branchUrl,
  byId,
  diffHeadView,
  filterChoices,
  fontIndex,
  GATE_ITEM_NAMES,
  hashSession,
  incrementalVerdict,
  initialRepo,
  initialSession,
  issueAction,
  mergeCardView,
  mergeConfirm,
  mergeGateSummary,
  mergeGateView,
  mergeSession,
  parseCiDetail,
  parseHash,
  parseMergeGate,
  prView,
  refSession,
  reloadNeed,
  replyDelivered,
  repoEntries,
  repoEntryName,
  repoStatus,
  reviewRound,
  reviewsView,
  riderView,
  startConfirm,
  statsOf,
  stepModels,
  stepOfLabel,
  stepsView,
  subagentList,
  workspaceDraft,
} from '../src/screens/agent/view.ts';

const T0 = Date.UTC(2026, 11, 5, 1, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

function session(over: Partial<IssueSessionView> = {}): IssueSessionView {
  return {
    id: 1,
    projectPath: 'acme/shop',
    issueNumber: 12,
    issueTitle: '로그인 오류',
    issueUrl: 'https://github.com/acme/shop/issues/12',
    defaultBranch: 'main',
    state: 'DESIGN_WAIT',
    claudeSessionId: null,
    branchName: null,
    designText: null,
    changeSummary: null,
    commitSha: null,
    prUrl: null,
    lastError: null,
    feedbackRounds: 0,
    verifyRounds: 0,
    verifyResult: null,
    workType: null,
    baseBranch: null,
    prNumber: null,
    headSha: null,
    pushedShas: '[]',
    prAutomation: false,
    ciState: null,
    ciSince: null,
    ciDetail: null,
    ciFixRounds: 0,
    reviewFixRounds: 0,
    mergeManual: false,
    waitReason: null,
    mergedAt: null,
    mergeSha: null,
    mergeKind: null,
    mergeAttemptSha: null,
    mergeAttemptAt: null,
    mergeWaitSince: null,
    mergeGate: null,
    mergeAttemptKind: null,
    prOpenedAt: null,
    createdAt: iso(T0),
    updatedAt: iso(T0 + 60_000),
    waiting: true,
    active: true,
    pending: false,
    ...over,
  };
}

function ev(id: number, kind: string, message: string, over: Partial<IssueEventView> = {}): IssueEventView {
  return { id, sessionId: 1, kind, message, detail: null, hasDetail: false, createdAt: iso(T0 + id * 1000), ...over };
}

// ---------------------------------------------------------------- 주소 · 처음 고를 세션

describe('주소의 세션', () => {
  const sessions = [
    session({ id: 3, projectPath: 'acme/shop', issueNumber: 12 }),
    session({ id: 7, projectPath: 'acme/api', issueNumber: 3 }),
  ];

  test('#s= 는 id, #ref= 는 풀어서 목록에서 찾는다', () => {
    expect(parseHash('#s=42')).toEqual({ kind: 'id', id: 42 });
    expect(parseHash('#ref=acme%2Fapi%233')).toEqual({ kind: 'ref', ref: 'acme/api#3' });
    expect(parseHash('#ref=%E0%A4%A')).toEqual({ kind: 'ref', ref: '%E0%A4%A' }); // 잘못된 % 표기는 글자 그대로
    expect(parseHash('')).toBeNull();
    expect(hashSession('#ref=acme%2Fapi%233', sessions)).toBe(7);
    expect(hashSession('#ref=acme/api#3', sessions)).toBe(7);
    expect(hashSession('#ref=acme%2Fnone%231', sessions)).toBeNull();
    expect(refSession('acme/shop#12', sessions)).toBe(3);
    expect(refSession('acme/shop#1', sessions)).toBeNull();
    // #s= 는 목록에 없어도 그 id(오래된 세션 — 이슈 목록의 「보기」·홈의 링크)
    expect(hashSession('#s=99', sessions)).toBe(99);
  });

  test('처음 고를 세션: 주소(목록에 있을 때) → 대표 세션 → 맨 위, 지워진 세션은 빼고', () => {
    const ov = { sessions, activeId: 7 };
    expect(initialSession('#s=3', ov)).toBe(3);
    expect(initialSession('#s=99', ov)).toBe(7);
    expect(initialSession('', { sessions, activeId: null })).toBe(3);
    expect(initialSession('#ref=acme%2Fshop%2312', { sessions, activeId: null })).toBe(3);
    expect(initialSession('', ov, 7)).toBe(3);
    expect(initialSession('#s=3', { sessions, activeId: null }, 3)).toBe(7);
    expect(initialSession('', { sessions: [], activeId: null })).toBeNull();
    expect(initialSession('', { sessions: [session({ id: 5 })], activeId: 5 }, 5)).toBeNull();
  });
});

describe('세션 목록의 프로젝트 거르기', () => {
  test('대상 프로젝트 + 세션의 프로젝트가 둘 이상일 때만, 고른 값이 없으면 전체', () => {
    expect(filterChoices(['acme/shop'], [session()], 'acme/shop')).toEqual({ show: false, value: '', options: [] });
    const f = filterChoices(
      ['acme/shop', 'acme/api'],
      [session(), session({ id: 2 }), session({ id: 3, projectPath: 'old/repo' })],
      'acme/api',
    );
    expect(f.show).toBe(true);
    expect(f.value).toBe('acme/api');
    expect(f.options).toEqual([
      { value: '', label: '전체 프로젝트 (3)' },
      { value: 'acme/shop', label: 'shop (2)' },
      { value: 'acme/api', label: 'api (0)' },
      { value: 'old/repo', label: 'repo (1)' },
    ]);
    // 목록에서 빠진 프로젝트를 골라 두었으면 전체(고른 값은 저장한 채로 둔다 — 다시 나타나면 다시 걸린다)
    expect(filterChoices(['a/b', 'c/d'], [], 'x/y').value).toBe('');
  });
});

// ---------------------------------------------------------------- 이벤트 합치기

describe('세션 상세와 실시간 이벤트 합치기', () => {
  const s = session();

  test('id 순으로, 겹치지 않게(id 없는 이벤트는 받은 자리 — 앞에 있던 이벤트 바로 뒤에)', () => {
    const out = byId([
      ev(1, 'INFO', 'a'),
      ev(3, 'INFO', 'c'),
      ev(0, 'INFO', 'x'),
      ev(3, 'INFO', 'c2'),
      ev(0, 'INFO', 'y'),
      ev(2, 'INFO', 'b'),
    ]);
    expect(out.map((e) => e.message)).toEqual(['a', 'b', 'c', 'x', 'y']);
    expect(byId([ev(0, 'INFO', 'first'), ev(1, 'INFO', 'a')]).map((e) => e.message)).toEqual(['first', 'a']);
  });

  test('기록에 실패한 실시간 이벤트(id 0)는 뒤에 온 이벤트들 아래에 깔리지 않는다', () => {
    let d = mergeSession(null, 1, s, [ev(1, 'STATE', 'a'), ev(2, 'INFO', 'b')], true);
    d = addLiveEvent(d, ev(0, 'ERROR', '기록 실패한 오류'));
    d = addLiveEvent(d, ev(3, 'TOOL', 'Read'));
    d = addLiveEvent(d, ev(4, 'TOOL', 'Edit'));
    // 놓쳤던 것까지 증분으로 읽어 합쳐도 오류는 받은 자리(2 뒤)에 남는다
    d = mergeSession(d, 1, s, [ev(3, 'TOOL', 'Read'), ev(4, 'TOOL', 'Edit'), ev(5, 'STATE', 'c')], false);
    expect(d.events.map((e) => e.message)).toEqual(['a', 'b', '기록 실패한 오류', 'Read', 'Edit', 'c']);
  });

  test('실시간 이벤트는 조회 커서를 옮기지 않고, 늦게 온 조회 결과는 id 순으로 끼워 넣는다', () => {
    let d = mergeSession(null, 1, s, [ev(1, 'STATE', 'a'), ev(2, 'INFO', 'b')], true);
    expect(d.lastEventId).toBe(2);
    d = addLiveEvent(d, ev(5, 'INFO', 'live'));
    expect(d.lastEventId).toBe(2);
    expect(addLiveEvent(d, ev(5, 'INFO', 'live'))).toBe(d); // 이미 있다
    expect(addLiveEvent(d, ev(9, 'INFO', 'x', { sessionId: 2 }))).toBe(d); // 다른 세션
    // 증분 조회: 놓쳤던 3·4 와 이미 받은 5 — 겹침 없이 id 순
    d = mergeSession(d, 1, s, [ev(3, 'INFO', 'c'), ev(4, 'INFO', 'd'), ev(5, 'INFO', 'live')], false);
    expect(d.events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);
    expect(d.lastEventId).toBe(5);
  });

  test('처음부터 읽으면 조회 결과가 기준이고 그보다 새 실시간 이벤트만 남긴다, 다른 세션이면 새로', () => {
    let d = mergeSession(null, 1, s, [ev(1, 'INFO', 'a')], true);
    d = addLiveEvent(d, ev(8, 'INFO', 'live'));
    const full = mergeSession(d, 1, s, [ev(1, 'INFO', 'a'), ev(2, 'INFO', 'b')], true);
    expect(full.events.map((e) => e.id)).toEqual([1, 2, 8]);
    expect(full.lastEventId).toBe(2);
    const other = mergeSession(d, 2, session({ id: 2 }), [ev(20, 'INFO', 'z', { sessionId: 2 })], true);
    expect(other.events.map((e) => e.id)).toEqual([20]);
    // 이벤트가 하나도 없는 세션: 커서 0, 다시 읽어도 그대로(끝없이 다시 읽지 않는다)
    const empty = mergeSession(null, 3, session({ id: 3 }), [], true);
    expect(empty.lastEventId).toBe(0);
    expect(mergeSession(empty, 3, session({ id: 3 }), [], false).lastEventId).toBe(0);
  });

  test('리뷰 기록은 조회 응답의 것으로 통째로 바꾸고, 응답에 없으면 같은 세션의 것을 둔다(실시간 이벤트는 건드리지 않는다)', () => {
    const row = (id: number) => ({ id, round: id }) as PrReviewView;
    let d = mergeSession(null, 1, s, [ev(1, 'INFO', 'a')], true, [row(1)]);
    expect(d.reviews.map((r) => r.id)).toEqual([1]);
    d = addLiveEvent(d, ev(2, 'INFO', 'b'));
    expect(d.reviews.map((r) => r.id)).toEqual([1]);
    d = mergeSession(d, 1, s, [], false, [row(2), row(1)]);
    expect(d.reviews.map((r) => r.id)).toEqual([2, 1]);
    expect(mergeSession(d, 1, s, [], false).reviews.map((r) => r.id)).toEqual([2, 1]); // 옛 서버·깨진 응답: 그대로
    expect(mergeSession(d, 1, s, [], true, []).reviews).toEqual([]); // 다시 시작한 세션: 서버가 행을 지웠다
    expect(mergeSession(d, 2, session({ id: 2 }), [], true).reviews).toEqual([]); // 다른 세션의 것을 물려받지 않는다
  });

  test('다시 읽을지: 같으면 안 읽고, 끝난 세션이 다시 시작됐으면 처음부터', () => {
    expect(reloadNeed({ state: 'FIXING', updatedAt: 'a' }, { state: 'FIXING', updatedAt: 'a' })).toBe('none');
    expect(reloadNeed({ state: 'FIXING', updatedAt: 'a' }, { state: 'FIXING', updatedAt: 'b' })).toBe('inc');
    expect(reloadNeed({ state: 'FIXING', updatedAt: 'a' }, { state: 'FAILED', updatedAt: 'b' })).toBe('inc');
    expect(reloadNeed({ state: 'DONE', updatedAt: 'a' }, { state: 'NEW', updatedAt: 'b' })).toBe('full');
  });

  test('증분 응답: 처음부터 읽는 중이면 버리고, 끝난 세션이 다시 시작됐으면 합치지 않고 처음부터', () => {
    expect(incrementalVerdict({ state: 'FIXING' }, { state: 'VERIFYING' }, false)).toBe('apply');
    expect(incrementalVerdict({ state: 'FIXING' }, { state: 'FAILED' }, false)).toBe('apply');
    expect(incrementalVerdict({ state: 'DONE' }, { state: 'DONE' }, false)).toBe('apply');
    // 상태 이벤트 뒤의 증분 응답이 목록 조회보다 먼저 와도 다시 시작을 알아본다(합치면 앞 회차 로그가 남고 목록 조회는 진행 중 ↔ 진행 중을 본다)
    expect(incrementalVerdict({ state: 'FAILED' }, { state: 'NEW' }, false)).toBe('full');
    expect(incrementalVerdict({ state: 'ABORTED' }, { state: 'ANALYZING' }, false)).toBe('full');
    // 같은 세션을 처음부터 읽는 중: 그 결과가 이 응답에 밀려 버려지지 않게
    expect(incrementalVerdict({ state: 'FAILED' }, { state: 'NEW' }, true)).toBe('drop');
    expect(incrementalVerdict({ state: 'FIXING' }, { state: 'FIXING' }, true)).toBe('drop');
  });
});

// ---------------------------------------------------------------- 단계 · 아바타 · 합계 · 확인 카드

describe('진행 단계', () => {
  const states = (...list: string[]) => list.map((st, i) => ev(i + 1, 'STATE', `→ ${st}`, { detail: st, createdAt: iso(T0 + i * 60_000) }));

  test('단계마다 머문 시간·현재 단계(확인 대기는 wait)·진행선', () => {
    const v = stepsView({ state: 'DESIGN_WAIT' }, states('ANALYZING', 'DESIGN_WAIT'), T0 + 90_000);
    expect(v.steps.map((x) => x.cls)).toEqual(['done', 'cur wait', '', '', '', '', '']);
    expect(v.steps[0]?.mark).toBe('✓');
    expect(v.steps[0]?.du).toBe('1m 00s');
    expect(v.steps[1]?.du).toBe('30s');
    expect(v.progress).toBeCloseTo(1 / 6);
    // 선분석이 끝나 기다리는 세션(READY)은 설계 확인이 지금 단계지만 wait 가 아니다
    expect(stepsView({ state: 'READY' }, [], T0).steps[1]?.cls).toBe('cur');
    const done = stepsView({ state: 'DONE' }, states('ANALYZING', 'DONE'), T0 + 999_000);
    expect(done.steps.every((x) => x.cls === 'done')).toBe(true);
    expect(done.progress).toBe(1);
  });

  test('실패하면 마지막으로 들어간 단계에 !, 앞 단계는 완료', () => {
    const v = stepsView(
      { state: 'FAILED' },
      [...states('ANALYZING', 'DESIGN_WAIT', 'FIXING'), ev(9, 'STATE', '→ FAILED', { detail: 'FAILED' })],
      T0,
    );
    expect(v.steps.map((x) => x.cls)).toEqual(['done', 'done', 'fail', '', '', '', '']);
    expect(v.steps[2]?.mark).toBe('!');
    expect(v.progress).toBeCloseTo(2 / 6);
    // 상태 이벤트의 detail 이 없으면 글의 → 뒤
    const legacy = stepsView({ state: 'ABORTED' }, [ev(1, 'STATE', 'NEW → ANALYZING'), ev(2, 'STATE', 'ANALYZING → ABORTED')], T0);
    expect(legacy.steps[0]?.cls).toBe('fail');
  });

  test('단계별 모델: 「▶ … 시작 (모델/노력」 + 대체 실행 경고', () => {
    const events = [
      ev(1, 'CLAUDE', '▶ 분석 시작 (sonnet/high, 새 세션)'),
      ev(2, 'CLAUDE', '▶ 코드 수정 시작 (fable/max, 세션 이어서)'),
      ev(3, 'ERROR', "⚠ 모델 'fable' 사용 불가(권한 없음 또는 미지원) → 'opus' 로 대체 실행"),
      ev(4, 'CLAUDE', '▶ 독립 리뷰 시작 (haiku/low, 새 세션)'),
      ev(5, 'CLAUDE', '▶ 코드 수정 시작 (opus/max, 세션 이어서)'),
      ev(6, 'CLAUDE', '▶ 알 수 없는 일 시작 (opus/max)'),
    ];
    const m = stepModels(events);
    expect(m.get('ANALYZING')).toEqual({ model: 'sonnet', effort: 'high', runs: 1 });
    expect(m.get('FIXING')).toEqual({ model: 'opus', effort: 'max', runs: 2 });
    expect(m.get('VERIFYING')?.model).toBe('haiku');
    expect(stepsView({ state: 'REVIEW_WAIT' }, events, T0).steps[2]?.title).toBe('opus / max · 2회 실행');
    // 순서는 마지막으로 돌린 순서: 피드백으로 수정을 다시 돌렸으면 수정이 맨 뒤
    expect([...m.keys()]).toEqual(['ANALYZING', 'VERIFYING', 'FIXING']);
  });

  test('대기 중 아바타는 마지막으로 돌린 단계의 모델(앞서 돌린 다른 단계가 아니라)', () => {
    const events = [
      ev(1, 'CLAUDE', '▶ 분석 시작 (opus/high)'),
      ev(2, 'CLAUDE', '▶ 코드 수정 시작 (sonnet/high)'),
      ev(3, 'CLAUDE', '▶ 독립 리뷰 시작 (haiku/low)'),
      ev(4, 'CLAUDE', '▶ 코드 수정 시작 (sonnet/high, 세션 이어서)'), // 피드백 → 수정이 상한을 넘겨 리뷰 확인으로
    ];
    expect(riderView({ state: 'REVIEW_WAIT' }, null, events, T0)?.model).toBe('sonnet');
  });

  test('시계가 막 온 상태 이벤트보다 앞서도 머문 시간이 줄거나 음수가 되지 않는다', () => {
    const st = (id: number, s: string, at: number) => ev(id, 'STATE', `→ ${s}`, { detail: s, createdAt: iso(at) });
    // 수정 1회차 60초 → 확인 대기 → 수정 2회차가 T0+200s 에 시작, 시계는 아직 T0+197s
    const events = [st(1, 'FIXING', T0), st(2, 'REVIEW_WAIT', T0 + 60_000), st(3, 'FIXING', T0 + 200_000)];
    const v = stepsView({ state: 'FIXING' }, events, T0 + 197_000);
    expect(v.steps[2]?.du).toBe('1m 00s');
    // 처음 들어간 단계면 비어 있다(음수를 그리지 않는다)
    expect(stepsView({ state: 'ANALYZING' }, [st(1, 'ANALYZING', T0 + 5_000)], T0).steps[0]?.du).toBe('');
  });

  test('아바타: 실행 중이면 그 단계에서 다음 쪽으로(최대 85%), 대기면 마지막 모델로 서 있고, 끝나면 없다', () => {
    const run = riderView({ state: 'FIXING' }, { model: 'sonnet', effort: 'high', stage: 'FIX', startedAt: T0 }, [], T0 + 40 * 60_000);
    expect(run?.mode).toBe('run');
    expect(run?.info).toBe('sonnet · high · 개발 · 코드 수정');
    // 개발 단계(2번째 칸) + 1-e^-1 ≈ 0.632
    expect(run?.left).toBe(`calc(10px + (100% - 20px) * ${(2 + 0.5 + (1 - Math.exp(-1))) / 7})`);
    expect(run?.elapsed).toBe(`40m 00s · ${Math.round(((1 - Math.exp(-1)) / 0.85) * 100)}%`);
    const long = riderView({ state: 'FIXING' }, { model: 'opus', effort: 'max', stage: 'FIX', startedAt: T0 }, [], T0 + 10 * 3_600_000);
    expect(long?.elapsed.endsWith('· 100%')).toBe(true);
    const idle = riderView(
      { state: 'REVIEW_WAIT' },
      null,
      [ev(1, 'CLAUDE', '▶ 분석 시작 (sonnet/high)'), ev(2, 'CLAUDE', '▶ 독립 리뷰 시작 (haiku/low)')],
      T0,
    );
    expect(idle).toMatchObject({ mode: 'idle', model: 'haiku', info: 'haiku · 리뷰 확인 대기', elapsed: '' });
    expect(riderView({ state: 'NEW' }, null, [], T0)?.model).toBe('opus');
    expect(riderView({ state: 'DONE' }, null, [], T0)).toBeNull();
  });

  test('합계: 실행 완료 이벤트의 토큰 합, 걸린 시간은 첫 이벤트부터', () => {
    const events = [
      ev(1, 'CLAUDE', '▶ 분석 시작 (sonnet/high)', { createdAt: iso(T0) }),
      ev(2, 'TOOL', 'Read a.ts'),
      ev(3, 'CLAUDE', '■ 분석 완료 · 3턴 · 도구 1회 · 토큰 in=1500 out=200 · 12s'),
      ev(4, 'CLAUDE', '■ 코드 수정 완료 · 토큰 in=2500000 out=800'),
      ev(5, 'CLAUDE', '■ 옛 형식 $0.33'),
    ];
    const st = statsOf(session({ state: 'DONE', updatedAt: iso(T0 + 125_000) }), events, T0 + 999_999);
    expect(st).toEqual({ elapsed: '2m 05s', claudeRuns: 3, tools: 1, tokens: '↑2.5M ↓1.0k' });
    expect(statsOf(session(), [], T0 + 30_000).tokens).toBe('—');
    expect(statsOf(session(), [], T0 + 30_000).elapsed).toBe('30s');
  });

  test('확인 카드: 대표 세션이 아니거나 앞 답변을 처리하는 중이면 막는다', () => {
    const ov = { activeIds: [1], busyIds: [] as number[] };
    expect(actionView(session(), ov)).toEqual({
      show: true,
      waiting: true,
      blocked: false,
      note: '메신저 자기방에서는 「진행」「중단」「diff」「피드백: …」 만 인정됩니다',
    });
    expect(actionView(session(), { activeIds: [1], busyIds: [1] })).toMatchObject({
      blocked: true,
      note: '이전 답변을 처리하는 중입니다…',
    });
    expect(actionView(session(), { activeIds: [2, 1], busyIds: [] }).note).toContain('repo#1 진행');
    expect(actionView(session(), { activeIds: [2], busyIds: [] }).blocked).toBe(true);
    expect(actionView(session(), null).blocked).toBe(true);
    expect(actionView(session({ state: 'FIXING' }), ov)).toMatchObject({ show: true, waiting: false, note: '' });
    expect(actionView(session({ state: 'DONE' }), ov).show).toBe(false);
  });

  test('브랜치 주소는 http(s) 이슈 주소에서만', () => {
    expect(branchUrl('https://github.com/acme/shop/issues/12', 'fix/12')).toBe('https://github.com/acme/shop/tree/fix/12');
    expect(branchUrl('javascript:alert(1)//issues/1', 'x')).toBeNull();
    expect(branchUrl(null, 'x')).toBeNull();
  });
});

describe('서브 에이전트', () => {
  test('설명으로 시작·완료를 짝짓고(병렬), 결과가 없으면 작업 중이면 실행 중·아니면 결과 미기록', () => {
    const events = [
      ev(1, 'TOOL', 'Agent 파일 찾기', { createdAt: iso(T0) }),
      ev(2, 'TOOL', 'Task 테스트 실행', { createdAt: iso(T0 + 1000) }),
      ev(3, 'TOOL', 'Agent 문서 읽기', { createdAt: iso(T0 + 2000) }),
      ev(4, 'TOOL_RESULT', '↳ Agent 완료 (테스트 실행) · 30s', { detail: '결과   여러\n줄' }),
      ev(5, 'TOOL_RESULT', '⚠ Agent 완료 (파일 찾기) · 12s · 오류'),
    ];
    const list = subagentList(events, true, T0 + 60_000);
    expect(list.map((x) => [x.desc, x.status, x.sec, x.detailId])).toEqual([
      ['파일 찾기', 'err', 12, 5],
      ['테스트 실행', 'done', 30, 4],
      ['문서 읽기', 'run', 58, 3],
    ]);
    expect(list[1]?.summary).toBe('결과 여러 줄');
    expect(subagentList(events, false, T0)[2]?.status).toBe('lost');
  });
});

describe('작업 공간으로 넘겨줄 글', () => {
  test('이슈·상태·브랜치·PR 과 기록(길면 잘라서)', () => {
    const d = workspaceDraft(
      session({
        state: 'REVIEW_WAIT',
        branchName: 'fix/12',
        prUrl: 'https://x/pr/1',
        designText: 'a'.repeat(7001),
        changeSummary: '변경\r\n요약',
        verifyResult: '  ',
      }),
    );
    expect(d.from).toBe('이슈 shop#12 기록');
    expect(d.text).toStartWith('아래는 이슈 acme/shop#12 「로그인 오류」 의 에이전트 작업 기록입니다.');
    expect(d.text).toContain('이슈: https://github.com/acme/shop/issues/12\n상태: 리뷰 확인 대기\n브랜치: fix/12\nPR: https://x/pr/1');
    expect(d.text).toContain(`## 설계안\n${'a'.repeat(7000)}\n…(이하 생략)`);
    expect(d.text).toContain('## 변경 요약\n변경\n요약');
    expect(d.text).not.toContain('## 검증 결과');
  });
});

// ---------------------------------------------------------------- 이슈 목록 창

describe('이슈 목록 창', () => {
  const repos = [
    { path: 'me/alpha', private: true, archived: false },
    { path: 'me/old', private: false, archived: true },
    { path: 'Acme/Shop', private: false, archived: false },
  ];

  test('대상(★) 먼저, 그다음 대상이 아닌 내 저장소(대소문자 무시)', () => {
    const list = repoEntries(['acme/shop', 'other/x'], repos);
    expect(list.map((e) => [e.path, e.target, e.mine])).toEqual([
      ['acme/shop', true, true],
      ['other/x', true, false],
      ['me/alpha', false, true],
      ['me/old', false, true],
    ]);
    expect(list[2]?.isPrivate).toBe(true);
    expect(repoEntryName(list[2]!)).toBe('alpha');
    expect(repoEntryName(list[1]!)).toBe('other/x');
  });

  test('처음 고를 저장소: 마지막으로 본 것 → 목록 거르기 → 첫 대상 → 맨 위', () => {
    const list = repoEntries(['acme/shop'], repos);
    expect(initialRepo(list, 'ME/ALPHA', '')).toBe('me/alpha');
    expect(initialRepo(list, 'gone/x', 'me/old')).toBe('me/old');
    expect(initialRepo(list, '', '')).toBe('acme/shop');
    expect(initialRepo(repoEntries([], repos), '', '')).toBe('me/alpha');
    expect(initialRepo([], '', '')).toBe('');
  });

  test('상태 줄·이슈 버튼·시작 확인 문구', () => {
    const e = repoEntries([], repos)[1]!;
    expect(repoStatus({ archived: false, target: false, label: 'ai-fix' }, e).kind).toBe('archived');
    expect(repoStatus({ archived: false, target: true, label: 'ai-fix' }, e).text).toContain("'ai-fix' 라벨 이슈 자동 처리 중 · 보관된");
    expect(repoStatus({ archived: false, target: false, label: 'ai-fix' }, repoEntries([], repos)[0]!).text).toBe(
      '대상 아님 — 시작하면 대상에 추가됩니다',
    );

    expect(issueAction({ active: true }, false).kind).toBe('go');
    expect(issueAction({ state: 'DONE', active: false }, false)).toMatchObject({ kind: 'go', label: '보기' });
    expect(issueAction({ blocked: '신뢰 작성자가 아님' }, false).kind).toBe('none');
    expect(issueAction({}, false)).toEqual({ kind: 'start', label: '시작', disabled: false, primary: true });
    expect(issueAction({ state: 'FAILED', active: false }, false)).toEqual({
      kind: 'start',
      label: '다시 시작',
      disabled: false,
      primary: false,
    });
    expect(issueAction({}, true)).toMatchObject({ disabled: true, primary: false });

    const d = {
      project: 'me/alpha',
      target: false,
      label: 'ai-fix',
      issues: [{ labels: ['ai-fix'] }, { labels: [] }, { labels: ['bug', 'ai-fix'] }],
    };
    expect(startConfirm({ iid: 5 }, { ...d, target: true })).toBe('');
    const both = startConfirm({ iid: 5, state: 'FAILED' }, d);
    expect(both).toContain('me/alpha#5 를 처음부터 다시 시작할까요?');
    expect(both).toContain('지금 목록에 2건');
  });
});

test('글자 크기 단계: 옛 값(s·m·l)도 읽고 범위 밖은 0', () => {
  expect(fontIndex(null)).toBe(0);
  expect(fontIndex('2')).toBe(2);
  expect(fontIndex('m')).toBe(1);
  expect(fontIndex('9')).toBe(3);
  expect(fontIndex('x')).toBe(0);
});

// ---------------------------------------------------------------- 보고서 마크다운

/** 이 변환기가 만드는 태그의 모양 전부. 결과에서 지우고 나면 `<`·`>`·`"` 가 하나도 남지 않아야 한다. */
const OWN_TAGS =
  /<\/?(?:section|h2|h3|ul|li|p|b|em|code|pre|div|span)>|<\/(?:ol|a)>|<section class="msec(?: warn)?">|<ol start="\d+">|<div class="(?:sub|vb (?:ok|err)|lbl)">|<span class="(?:tg (?:ok|err|warn|gray)|vd (?:ok|err))">|<pre class="commit">|<a href="https?:\/\/[^"<>\s]*" target="_blank" rel="noopener">/g;
const leftover = (html: string) => html.replace(OWN_TAGS, '');

describe('에이전트 보고서 마크다운', () => {
  const NASTY = [
    '<img src=x onerror=alert(1)>',
    '## <script>alert(1)</script>',
    '- [OK] "><svg onload=alert(1)>',
    '[<b>]',
    '```\n</code></pre><img src=x>\n```',
    '## 커밋 메시지\nfix: <b>"x"</b>',
    'https://a.com/"onmouseover="alert(1)',
    '**https://a.com/" x="y**',
    '`<b onclick=x>`',
    '1) [FAIL] <i>',
    '✅ <img>',
    '\u00001\u0000 https://x.com \u00000\u0000',
  ];
  for (const src of NASTY) {
    test(`태그·속성을 끼워 넣지 못한다: ${JSON.stringify(src).slice(0, 50)}`, () => {
      const html = md(src);
      expect(leftover(html)).not.toMatch(/[<>"]/);
      expect(html).not.toMatch(/href="(?!https?:\/\/)/);
      expect(html).not.toContain('\u0000');
    });
  }

  test('절마다 카드(확인 필요·위험·수정 요청은 강조), 커밋 메시지는 줄바꿈 그대로', () => {
    const html = md('## 원인\n본문\n## 확인 필요\n- a\n## 커밋 메시지\nfix: 제목\n\n본문 줄');
    expect(html).toBe(
      '<section class="msec"><h2>원인</h2><p>본문</p></section>' +
        '<section class="msec warn"><h2>확인 필요</h2><ul><li>a</li></ul></section>' +
        '<section class="msec"><h2>커밋 메시지</h2><pre class="commit">fix: 제목\n\n본문 줄</pre></section>',
    );
  });

  test('들여쓴 목록은 중첩, 빈 줄로는 번호 목록을 닫지 않는다, 항목에 딸린 들여쓴 줄', () => {
    const html = md('1. 하나\n   - 아래\n\n2. 둘\n   이어진 설명');
    expect(html).toBe('<ol start="1"><li>하나<ul><li>아래</li></ul></li><li>둘<div class="sub">이어진 설명</div></li></ol>');
  });

  test('배지: 항목의 [OK]/[FAIL], PASS/FAIL 한 줄, 절 밖의 ✅/❌ 줄, [라벨] 한 줄', () => {
    expect(md('- [OK] 빌드\n- [SKIP] JSP\n- [NOPE] 그대로')).toBe(
      '<ul><li><span class="tg ok">OK</span>빌드</li><li><span class="tg gray">SKIP</span>JSP</li><li>[NOPE] 그대로</li></ul>',
    );
    expect(md('PASS')).toBe('<p><span class="vd ok">PASS</span></p>');
    expect(md('❌ 검증 실패 (2회차)')).toBe('<div class="vb err">❌ 검증 실패 (2회차)</div>');
    expect(md('## 결과\n✅ 통과')).toBe('<section class="msec"><h2>결과</h2><p>✅ 통과</p></section>');
    expect(md('[봇 검사]')).toBe('<div class="lbl">봇 검사</div>');
  });

  test('검증 보고: 「독립 리뷰」 아래의 ## 절은 소제목으로 내린다', () => {
    const html = verifyMd('✅ 통과\n## 봇 검사\n- [OK] 빌드\n## 독립 리뷰\n## 판정\nPASS\n## 근거\n- 좋다');
    expect(html).toContain('<section class="msec"><h2>독립 리뷰</h2><h3>판정</h3><p><span class="vd ok">PASS</span></p><h3>근거</h3>');
    expect(html).toContain('<section class="msec"><h2>봇 검사</h2>');
  });
});

// ---------------------------------------------------------------- Diff

const DIFF = [
  'commit abc123',
  'Author: me',
  '',
  'diff --git a/src/A.java b/src/A.java',
  'index 1..2 100644',
  '--- a/src/A.java',
  '+++ b/src/A.java',
  '@@ -10,3 +10,4 @@ class A',
  ' int a = 1;',
  '-int b = 2;',
  '+int b = 3;',
  '+int c = 4;',
  '\\ No newline at end of file',
  'diff --git a/web/new.ts b/web/new.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/web/new.ts',
  '@@ -0,0 +1 @@',
  '+export const x = 1;',
  'diff --git a/img.png b/img.png',
  'deleted file mode 100644',
  'Binary files a/img.png and /dev/null differ',
  'diff --git a/old/name.md b/doc/name.md',
  'rename from old/name.md',
  'rename to doc/name.md',
  '',
].join('\r\n');

describe('Diff 나누기 · 트리', () => {
  test('파일마다 줄·추가/삭제 수·표시(신규·바이너리·이름 변경), 첫 파일 앞은 머리', () => {
    const p = parseDiff(DIFF);
    expect(p.head).toEqual(['commit abc123', 'Author: me', '']);
    expect(p.files.map((f) => [f.path, f.tag, f.add, f.del, f.lines.length])).toEqual([
      ['src/A.java', '', 2, 1, 6],
      ['web/new.ts', '신규', 1, 0, 2],
      ['img.png', '바이너리', 0, 0, 0], // 삭제된 바이너리는 뒤의 「Binary files」 가 이긴다(옛 화면과 같다)
      ['doc/name.md', '이름 변경', 0, 0, 0],
    ]);
    expect(diffTotals(p.files)).toEqual({ add: 3, del: 1, lines: 8 });
    expect(fileMatches(p.files[0]!, ' a.JAVA ')).toBe(true);
    expect(fileMatches(p.files[0]!, 'zzz')).toBe(false);
  });

  test('트리: 폴더는 이름순, 파일 없이 하위 폴더 하나만 가진 폴더는 한 줄로 합친다', () => {
    const files = parseDiff(
      ['src/main/java/a/A.java', 'src/main/java/a/B.java', 'src/test/T.java', 'README.md']
        .map((p) => `diff --git a/${p} b/${p}\n@@ -1 +1 @@\n+x`)
        .join('\n'),
    ).files;
    const t = diffTree(files);
    expect(t.files.map((x) => x.name)).toEqual(['README.md']);
    expect(t.dirs.map((d) => d.name)).toEqual(['src']);
    const src = t.dirs[0]!;
    expect(src.dirs.map((d) => d.name)).toEqual(['main/java/a', 'test']);
    expect(src.dirs[0]!.files.map((x) => [x.name, x.i])).toEqual([
      ['A.java', 0],
      ['B.java', 1],
    ]);
  });
});

describe('Diff 줄 그리기 · 문법 강조', () => {
  test('줄 번호(수정 전/후)·hunk·메타, 글자는 이스케이프', () => {
    const f = parseDiff('diff --git a/x.txt b/x.txt\n@@ -5,2 +7,2 @@\n <a>\n-"old"\n+&new\n\\ No newline').files[0]!;
    expect(fileBodyHtml(f, null, false)).toBe(
      '<div class="w"><div class="l hunk">@@ -5,2 +7,2 @@</div>' +
        '<div class="l"><i>5</i><i>7</i> &lt;a&gt;</div>' +
        '<div class="l del"><i>6</i><i></i>-&quot;old&quot;</div>' +
        '<div class="l add"><i></i><i>8</i>+&amp;new</div>' +
        '<div class="l meta">\\ No newline</div></div>',
    );
    expect(fileBodyHtml({ lines: [] }, null, false)).toContain('표시할 줄이 없습니다');
    expect(fileBodyHtml({ lines: [] }, null, true)).toContain('큰 파일 — 문법 강조 생략');
  });

  test('강조 결과를 줄로 나눌 때 줄을 넘는 span 은 닫았다 다시 연다, 허용 밖 태그·짝 불일치는 거부', () => {
    expect(hlSplit('<span class="hljs-comment">/* a\nb */</span> x')).toEqual([
      '<span class="hljs-comment">/* a</span>',
      '<span class="hljs-comment">b */</span> x',
    ]);
    expect(hlSplit('<span class="language-css"><span class="hljs-attr">a</span>\n</span>')).toEqual([
      '<span class="language-css"><span class="hljs-attr">a</span></span>',
      '<span class="language-css"></span>',
    ]);
    expect(() => hlSplit('<img src=x>')).toThrow('unexpected markup');
    expect(() => hlSplit('<span class="hljs-x" onclick="a">y</span>')).toThrow();
    expect(() => hlSplit('</span>')).toThrow('unbalanced span');
    expect(() => hlSplit('<span class="hljs-x">open')).toThrow('unbalanced span');
  });

  /** 가짜 강조기: 줄마다 `<span class="hljs-x">…</span>` 로 감싼다(글자는 이스케이프) */
  const fake = (out?: (code: string) => string): Highlighter => ({
    getLanguage: (n) => n === 'java' || n === 'typescript',
    highlight: (code) => ({
      value: out
        ? out(code)
        : code
            .split('\n')
            .map((l) => `<span class="hljs-x">${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</span>`)
            .join('\n'),
    }),
  });

  test('hunk 마다 수정 전·후 쪽을 따로 칠해 줄에 붙인다(공통 줄은 수정 후 쪽)', () => {
    const f = parseDiff('diff --git a/A.java b/A.java\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n@@ -9 +9 @@\n+<t>').files[0]!;
    const calls: string[] = [];
    const rows = hlFile(
      f,
      'java',
      fake(
        (c) => (
          calls.push(c),
          c
            .split('\n')
            .map((l) => `<span class="hljs-x">${l.replace(/</g, '&lt;')}</span>`)
            .join('\n')
        ),
      ),
    );
    expect(calls).toEqual(['ctx\nold', 'ctx\nnew', '<t>']); // 두 번째 hunk 는 수정 전 쪽이 비어 칠하지 않는다
    expect(rows).toEqual([
      null,
      '<span class="hljs-x">ctx</span>',
      '<span class="hljs-x">old</span>',
      '<span class="hljs-x">new</span>',
      null,
      '<span class="hljs-x">&lt;t></span>',
    ]);
    expect(fileBodyHtml(f, rows, false)).toContain('<div class="l del"><i>2</i><i></i>-<span class="hljs-x">old</span></div>');
  });

  test('칠할지: 모르는 확장자·확장자 없음은 평문, 큰 파일은 생략, 결과가 이상하면 평문 + 이유', () => {
    const hl = fake();
    expect(hlLang('src/A.JAVA', hl)).toBe('java');
    expect(hlLang('Makefile', hl)).toBeNull();
    expect(hlLang('a.xyz', hl)).toBeNull();
    expect(hlLang('a.py', hl)).toBeNull(); // 라이브러리에 없는 언어
    expect(hlLang('a.java', null)).toBeNull();
    const big = parseDiff(
      `diff --git a/B.java b/B.java\n@@ -0,0 +1 @@\n${Array.from({ length: HL_MAX_LINES }, (_, i) => `+int v${i};`).join('\n')}`,
    ).files[0]!;
    expect(hlPrepare(big, hl)).toEqual({ rows: null, big: true, fail: null });
    const small = parseDiff('diff --git a/A.java b/A.java\n@@ -1,2 +1,2 @@\n c\n-a\n+b').files[0]!;
    expect(
      hlPrepare(
        small,
        fake(() => '<img>\n<b>'),
      ).fail,
    ).toBe('unexpected markup');
    expect(
      hlPrepare(
        small,
        fake(() => 'one line only'),
      ).fail,
    ).toBe('line count mismatch');
    expect(
      hlPrepare(small, {
        getLanguage: () => true,
        highlight: () => {
          throw new Error('boom');
        },
      }).fail,
    ).toBe('exception');
    expect(hlPrepare(small, null)).toEqual({ rows: null, big: false, fail: null });
  });

  // 실제 highlight.js(서버에 고정해 둔 배포본)로: 여러 줄 주석이 줄마다 이어지고, 악성 글은 글자 그대로
  const VENDOR = join(import.meta.dir, '../../server/static/vendor/highlight');
  const real = new Function(`${readFileSync(join(VENDOR, 'highlight.min.js'), 'utf8')}; return hljs;`)() as Highlighter & {
    registerLanguage(n: string, f: unknown): void;
  };
  new Function('hljs', readFileSync(join(VENDOR, 'groovy.min.js'), 'utf8'))(real);

  test('실제 highlight.js: 여러 줄 주석·JSX·script/style 이 줄로 나뉘고 줄마다 span 짝이 맞는다', () => {
    const cases: [string, string[]][] = [
      ['Demo.java', [' /* block', '  * middle */', '-int a = 1;', '+String s = "x";']],
      ['View.tsx', ['+return <section className="b"><span>{n}</span></section>;']],
      ['page.html', ['+<style>.k { color: red; }</style>', '+<script>const v = 1;</script>']],
      ['build.gradle', ["+implementation 'a:b:1'"]],
      ['evil.js', ["+const a = '</span><script>window.__x=1</script>';", '+const c = "\\"><svg onload=x>";']],
    ];
    for (const [path, body] of cases) {
      const f = parseDiff(`diff --git a/${path} b/${path}\n@@ -1,9 +1,9 @@\n${body.join('\n')}`).files[0]!;
      const r = hlPrepare(f, real);
      expect(r.fail, path).toBeNull();
      expect(r.rows?.filter((x) => x !== null).length, path).toBe(body.length);
      const html = fileBodyHtml(f, r.rows, false);
      for (const line of html.split('<div class="l').slice(2)) {
        expect((line.match(/<span/g) ?? []).length, `${path}: ${line}`).toBe((line.match(/<\/span>/g) ?? []).length);
      }
      expect(html).not.toMatch(/<(?:script|img|svg|style)\b/);
    }
    const java = parseDiff('diff --git a/D.java b/D.java\n@@ -1,3 +1,3 @@\n /* a\n  * b */\n int x;').files[0]!;
    const rows = hlPrepare(java, real).rows ?? [];
    expect(rows[1]).toStartWith('<span class="hljs-comment">');
    expect(rows[2]).toStartWith('<span class="hljs-comment">');
  });
});

describe('PR 뒤 자동화(3.5.0)', () => {
  const st = (id: number, s: string, at: number) => ev(id, 'STATE', `→ ${s}`, { detail: s, createdAt: iso(at) });
  const SHA = 'abc1234' + '0'.repeat(33);
  const JOB = 'https://github.com/acme/shop/actions/runs/1/job/4';
  // 서버가 실제로 만드는 짝만 쓴다: CI 상태 success ↔ 필수 체크 통과, failure ↔ 필수 체크 실패(병합 대기 중에도 새 체크에 맞춰 고친다)
  const detail = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      headSha: SHA,
      mergeState: 'CLEAN',
      presence: { kind: 'workflow', names: ['.github/workflows/ci.yml'] },
      checks: [
        { name: 'test', outcome: 'pass', status: 'SUCCESS', required: true, url: JOB },
        { name: 'lint', outcome: 'pass', status: 'SUCCESS', required: false, url: 'javascript:alert(1)' },
      ],
      local: null,
      failure: null,
      ...over,
    });
  /** 필수 체크 `test` 가 실패한 결과 */
  const failedDetail = (over: Record<string, unknown> = {}) =>
    detail({
      mergeState: 'BLOCKED',
      checks: [
        { name: 'test', outcome: 'fail', status: 'FAILURE', required: true, url: JOB },
        { name: 'lint', outcome: 'pass', status: 'SUCCESS', required: false, url: 'javascript:alert(1)' },
      ],
      failure: { names: ['test'], logs: [{ name: 'test', tail: 'Error: expected 1 got 2', url: JOB }] },
      ...over,
    });
  const pr = (over: Partial<IssueSessionView> = {}) =>
    session({
      state: 'MERGE_WAIT',
      prAutomation: true,
      prNumber: 34,
      prUrl: 'https://github.com/acme/shop/pull/34',
      branchName: 'fix/12',
      baseBranch: 'develop',
      headSha: SHA,
      ciState: 'success',
      ciDetail: detail(),
      waitReason: 'CI·리뷰 통과 — 자동 병합 꺼짐, 사람 확인',
      ...over,
    });
  /** 자동 수정을 다 쓰고 CI 실패로 들어온 병합 대기 */
  const failing = (over: Partial<IssueSessionView> = {}) =>
    pr({ ciState: 'failure', ciFixRounds: 2, ciDetail: failedDetail(), waitReason: 'CI 실패 — 자동 수정 2회를 다 씀', ...over });

  test('스테퍼: 자동화 세션은 CI·리뷰·병합 확인 칸이 더 있고(열 칸), PR 수정은 CI 칸(n회차), 병합 중은 병합 확인 칸', () => {
    const events = [
      st(1, 'PUSHING', T0),
      st(2, 'CI_WAIT', T0 + 60_000),
      st(3, 'PR_FIXING', T0 + 120_000),
      st(4, 'CI_WAIT', T0 + 180_000),
      st(5, 'PR_FIXING', T0 + 240_000),
    ];
    const v = stepsView({ state: 'PR_FIXING', prAutomation: true, ciFixRounds: 2 }, events, T0 + 270_000);
    expect(v.steps.map((x) => x.k)).toEqual([
      'ANALYZING',
      'DESIGN_WAIT',
      'FIXING',
      'VERIFYING',
      'REVIEW_WAIT',
      'PUSHING',
      'CI_WAIT',
      'PR_REVIEWING',
      'MERGE_WAIT',
      'DONE',
    ]);
    expect(v.steps.map((x) => x.n).slice(-4)).toEqual(['CI', '리뷰', '병합 확인', '완료']);
    expect(v.steps[6]).toMatchObject({ cls: 'cur', round: '2회차', du: '3m 30s' }); // CI_WAIT 2분 + PR_FIXING 1분 30초
    expect(v.steps[5]?.cls).toBe('done');
    expect(v.steps[7]).toMatchObject({ cls: '', round: '', du: '' }); // 리뷰 칸: 아직 가지 않았다
    expect(v.progress).toBeCloseTo(6 / 9);
    expect(stepsView({ state: 'MERGE_WAIT', prAutomation: true }, [], T0).steps[8]?.cls).toBe('cur wait');
    expect(stepsView({ state: 'MERGING', prAutomation: true }, [], T0).steps[8]?.cls).toBe('cur');
    // 끝난 세션: 모두 지나간 칸. 리뷰 기록·리뷰에 머문 시간이 없으면 리뷰 칸은 「지나감」(✓ 가 아니다)
    expect(stepsView({ state: 'DONE', prAutomation: true }, [], T0).steps.every((x) => x.cls.startsWith('done'))).toBe(true);
    expect(stepsView({ state: 'DONE', prAutomation: true }, [], T0, [{ round: 1 }]).steps.every((x) => x.cls === 'done')).toBe(true);
    // 끈 세션·옛 행은 일곱 칸 그대로, 회차 없음
    const off = stepsView({ state: 'DONE', prAutomation: false }, [], T0);
    expect(off.steps).toHaveLength(7);
    expect(off.steps.every((x) => x.round === '')).toBe(true);
    // 중단은 마지막으로 들어간 칸에 !(PR 수정 → CI 칸)
    const aborted = stepsView(
      { state: 'ABORTED', prAutomation: true },
      [st(1, 'CI_WAIT', T0), st(2, 'PR_FIXING', T0 + 1), st(3, 'ABORTED', T0 + 2)],
      T0 + 3,
    );
    expect(aborted.steps[6]?.cls).toBe('fail');
    expect(aborted.steps[5]?.cls).toBe('done');
  });

  test('스테퍼(3.6.0): PR 리뷰 중은 리뷰 칸(리뷰 n회차), 리뷰 지적 수정은 CI 칸으로 돌아가고 CI 칸의 회차는 자동 PR 수정 전체', () => {
    const run = (id: number, label: string) => ev(id, 'CLAUDE', `▶ ${label} 시작 (sonnet/high)`);
    // CI → 리뷰 1회차(지적) → 리뷰 지적 수정 → CI → 리뷰 2회차(도는 중)
    const events = [
      st(1, 'CI_WAIT', T0),
      st(2, 'PR_REVIEWING', T0 + 60_000),
      run(3, 'PR 리뷰 1회차'),
      st(4, 'PR_FIXING', T0 + 90_000),
      run(5, '리뷰 지적 반영 1회차'),
      st(6, 'CI_WAIT', T0 + 150_000),
      st(7, 'PR_REVIEWING', T0 + 210_000),
      run(8, 'PR 리뷰 2회차'),
    ];
    const s = { state: 'PR_REVIEWING', prAutomation: true, ciFixRounds: 1, reviewFixRounds: 1 };
    const v = stepsView(s, events, T0 + 230_000, [{ round: 1 }]);
    expect(v.steps[7]).toMatchObject({ k: 'PR_REVIEWING', n: '리뷰', cls: 'cur', round: '2회차', du: '50s' }); // 30초 + 20초
    expect(v.steps[6]).toMatchObject({ cls: 'done', round: '2회차', du: '3m 00s' }); // CI 수정 1 + 리뷰 지적 수정 1, CI_WAIT 1분 + PR_FIXING 1분 + CI_WAIT 1분
    expect(v.steps[7]?.title).toBe('sonnet / high · 2회 실행');
    expect(v.steps[6]?.title).toBe('sonnet / high · 1회 실행');
    expect(v.steps[3]?.title).toBeNull(); // 「리뷰」 글자에 끌려 검증 칸으로 가지 않는다
    expect(v.progress).toBeCloseTo(7 / 9);
    // 리뷰 회차: 기록의 가장 큰 회차와 활동 줄 중 큰 쪽(도는 중인 회차는 기록이 아직 없다)
    expect(reviewRound(events, [{ round: 1 }])).toBe(2);
    expect(reviewRound([], [{ round: 3 }, { round: 2 }])).toBe(3);
    expect(reviewRound([run(1, 'PR 리뷰 4회차 (다시)'), ev(2, 'INFO', '▶ PR 리뷰 9회차 시작')], [])).toBe(4); // 실행 줄(CLAUDE)만
    expect(reviewRound([], [])).toBe(0);
    // 리뷰 지적 수정 중: CI 칸이 지금 칸이고 리뷰 칸은 머문 시간만 남는다
    const fixing = stepsView({ state: 'PR_FIXING', prAutomation: true, reviewFixRounds: 1 }, events.slice(0, 5), T0 + 100_000, [
      { round: 1 },
    ]);
    expect(fixing.steps[6]).toMatchObject({ cls: 'cur', round: '1회차' });
    expect(fixing.steps[7]).toMatchObject({ cls: '', round: '1회차', du: '30s' });
    // 리뷰 없이 병합 대기로 간 세션(리뷰 수준 끔·CI 실패): 리뷰 칸은 시간·회차 없이 지나간다
    const skipped = stepsView(
      { state: 'MERGE_WAIT', prAutomation: true },
      [st(1, 'CI_WAIT', T0), st(2, 'MERGE_WAIT', T0 + 60_000)],
      T0 + 70_000,
    );
    expect(skipped.steps[7]).toMatchObject({ cls: 'done skip', mark: '–', title: '리뷰하지 않고 지나감', round: '', du: '' }); // ✓ 는 「리뷰 통과」로 읽힌다
    // 리뷰를 거쳐 온 병합 대기는 ✓
    const passed = stepsView(
      { state: 'MERGE_WAIT', prAutomation: true },
      [st(1, 'CI_WAIT', T0), st(2, 'PR_REVIEWING', T0 + 60_000), st(3, 'MERGE_WAIT', T0 + 90_000)],
      T0 + 95_000,
      [{ round: 1 }],
    );
    expect(passed.steps[7]).toMatchObject({ cls: 'done', mark: '✓' });
    // 일곱 칸 세션에는 리뷰 회차가 붙지 않는다
    expect(stepsView({ state: 'DONE', prAutomation: false }, events, T0, [{ round: 1 }]).steps.every((x) => x.round === '')).toBe(true);
    // 리뷰 중 중단은 리뷰 칸에 !
    const aborted = stepsView(
      { state: 'ABORTED', prAutomation: true },
      [st(1, 'CI_WAIT', T0), st(2, 'PR_REVIEWING', T0 + 1), st(3, 'ABORTED', T0 + 2)],
      T0 + 3,
    );
    expect(aborted.steps[7]?.cls).toBe('fail');
    expect(aborted.steps[6]?.cls).toBe('done');
  });

  test('활동 줄의 단계: PR 수정은 CI 칸(코드 수정·검증으로 가지 않는다), 아바타도 CI 칸', () => {
    expect(stepOfLabel('CI 수정 1회차')).toBe('CI_WAIT');
    expect(stepOfLabel('PR 피드백 반영')).toBe('CI_WAIT');
    expect(stepOfLabel('PR 검사 반영')).toBe('CI_WAIT');
    expect(stepOfLabel('코드 수정')).toBe('FIXING');
    expect(stepOfLabel('검증 반영 수정 1')).toBe('FIXING');
    expect(stepOfLabel('설계 수정 2')).toBe('ANALYZING'); // 재설계 — 「수정」 글자에 끌려 코드 수정 칸으로 가지 않는다
    // 3.6.0: 이름의 앞머리로만 매긴다(회차·덧붙임 글자가 달라도) — 「리뷰」·「수정」 낱말 규칙보다 먼저
    expect(stepOfLabel('PR 리뷰 1회차')).toBe('PR_REVIEWING');
    expect(stepOfLabel('PR 리뷰 2회차 (다시)')).toBe('PR_REVIEWING');
    expect(stepOfLabel('리뷰 지적 반영 1회차')).toBe('CI_WAIT');
    expect(stepOfLabel('리뷰 지적 수정')).toBe('CI_WAIT');
    expect(stepOfLabel('독립 리뷰')).toBe('VERIFYING'); // PR 전의 독립 리뷰어는 검증 칸 그대로
    const run = riderView(
      { state: 'PR_FIXING', prAutomation: true },
      { model: 'sonnet', effort: 'high', stage: 'FIX', startedAt: T0 },
      [],
      T0,
    );
    expect(run?.left).toBe(`calc(10px + (100% - 20px) * ${6.5 / 10})`);
    expect(riderView({ state: 'MERGE_WAIT', prAutomation: true }, null, [], T0)?.left).toBe(`calc(10px + (100% - 20px) * ${8.5 / 10})`);
    // PR 리뷰: 아바타는 리뷰 칸에(실행 단계 REVIEW), 실행 정보가 아직 없어도 상태의 칸에
    const review = riderView(
      { state: 'PR_REVIEWING', prAutomation: true },
      { model: 'opus', effort: 'medium', stage: 'REVIEW', startedAt: T0 },
      [],
      T0,
    );
    expect(review).toMatchObject({
      mode: 'run',
      model: 'opus',
      left: `calc(10px + (100% - 20px) * ${7.5 / 10})`,
      info: 'opus · medium · 리뷰 · PR 리뷰',
    });
    expect(riderView({ state: 'PR_REVIEWING', prAutomation: true }, null, [], T0)).toMatchObject({
      mode: 'idle',
      left: `calc(10px + (100% - 20px) * ${7.5 / 10})`,
      info: 'opus · PR 리뷰 중',
    });
    // 실행 단계가 다른 이름으로 와도(모르는 단계·VERIFY) PR 리뷰 중의 아바타는 리뷰 칸이다 — 검증 칸으로 돌아가지 않는다
    const other = riderView(
      { state: 'PR_REVIEWING', prAutomation: true },
      { model: 'opus', effort: 'medium', stage: 'VERIFY', startedAt: T0 },
      [],
      T0,
    );
    expect(other?.left).toBe(`calc(10px + (100% - 20px) * ${7.5 / 10})`);
  });

  describe('PR 탭의 리뷰 절(3.6.0)', () => {
    const finding = (over: Partial<PrReviewFindingView> = {}): PrReviewFindingView => ({
      source: 'code-review',
      file: 'src/stats.js',
      line: 12,
      severity: 'important',
      summary: '빈 배열이면 0 으로 나눈다',
      scenario: 'mean([]) 가 NaN 을 돌려준다',
      inRange: true,
      disposition: null,
      ...over,
    });
    const review = (over: Partial<PrReviewView> = {}): PrReviewView => ({
      id: 1,
      round: 1,
      headSha: SHA,
      engine: 'code-review',
      level: 'low',
      ranOk: true,
      why: null,
      verdict: 'fail',
      findings: [finding()],
      rebuttal: null,
      raw: 'src/stats.js:12 — important — 빈 배열이면 0 으로 나눈다',
      denials: 0,
      createdAt: iso(T0),
      ...over,
    });

    test('회차마다(최근 위) 엔진/수준·SHA·판정·지적 수, 지금 head 의 리뷰인지', () => {
      const NEXT = 'ddddddd' + '1'.repeat(33);
      const v = reviewsView(
        [
          review(),
          review({ id: 2, round: 2, headSha: NEXT, verdict: 'pass', findings: [], engine: 'builtin', level: 'medium', raw: '[]' }),
        ],
        { headSha: NEXT },
      );
      expect(v.map((r) => [r.title, r.engine, r.sha7, r.current, r.verdict, r.verdictCls, r.counts])).toEqual([
        ['리뷰 2회차', '내장 리뷰어 · medium', 'ddddddd', true, '통과', 'ok', '지적 없음'],
        ['리뷰 1회차', '/code-review · low', 'abc1234', false, '지적 있음', 'err', '지적 1건 · 병합을 막는 지적 1건'],
      ]);
      expect(v[1]).toMatchObject({ incomplete: false, why: null, rebuttal: null, headSha: SHA });
      expect(v[1]?.findings).toEqual([
        {
          severity: '중요',
          severityCls: 'err',
          where: 'src/stats.js:12',
          summary: '빈 배열이면 0 으로 나눈다',
          scenario: 'mean([]) 가 NaN 을 돌려준다',
          source: null,
          outOfRange: false,
          disposition: null,
        },
      ]);
      expect(reviewsView([], { headSha: SHA })).toEqual([]);
    });

    test('지적: 범위 안을 심각도 순으로 먼저, 범위 밖은 뒤에 「세지 않음」, 처리(고침·반박), 맞춤 규칙의 지적은 이름표', () => {
      const v = reviewsView(
        [
          review({
            findings: [
              finding({ severity: 'nit', summary: 'n', line: null, scenario: '' }),
              finding({ severity: 'important', summary: 'out', file: 'src/median.js', inRange: false, disposition: 'fix' }),
              finding({ severity: 'pre_existing', summary: 'p', source: 'rules' }),
              finding({ severity: 'important', summary: 'a', disposition: 'fix' }),
              finding({ severity: 'important', summary: 'b', disposition: 'rebutted' }),
            ],
            rebuttal: '## 반박\nb 는 호출하는 쪽이 빈 배열을 거른다',
          }),
        ],
        { headSha: SHA },
      )[0]!;
      expect(v.findings.map((f) => [f.summary, f.severity, f.outOfRange, f.disposition?.[0] ?? null, f.source])).toEqual([
        ['a', '중요', false, '고침', null],
        ['b', '중요', false, '반박', null],
        ['p', '기존 버그', false, null, '맞춤 규칙'],
        ['n', '사소', false, null, null],
        ['out', '중요', true, '세지 않음', null], // 범위 밖은 처리 값이 있어도 「세지 않음」
      ]);
      expect(v.findings[3]).toMatchObject({ where: 'src/stats.js', scenario: null }); // 줄을 모르면 파일만, 빈 시나리오는 없음
      expect(v.counts).toBe('지적 5건 · 병합을 막는 지적 2건 · 범위 밖 1건');
      expect(v.rebuttal).toContain('호출하는 쪽');
    });

    test('온전히 돌지 못한 회차: 판정 없음 + 까닭, 덧붙임만 있는 회차는 온전한 것', () => {
      const broken = reviewsView(
        [review({ ranOk: false, verdict: 'none', why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다', findings: [], raw: null })],
        { headSha: SHA },
      )[0]!;
      expect(broken).toMatchObject({
        incomplete: true,
        verdict: '판정 없음',
        verdictCls: 'wait',
        why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다',
        raw: null,
        counts: '지적 없음',
      });
      const note = reviewsView([review({ verdict: 'pass', level: 'medium', why: '시험 파일만 바뀌어 medium 으로', findings: [] })], {
        headSha: SHA,
      })[0]!;
      expect(note).toMatchObject({ incomplete: false, why: '시험 파일만 바뀌어 medium 으로', engine: '/code-review · medium' });
    });

    test('모델이 쓴 글은 글자 그대로 넘긴다(HTML 을 만들지 않는다) — 태그·속성을 끼워 넣지 못한다', () => {
      const xss = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
      const v = reviewsView(
        [
          review({
            why: xss,
            raw: xss,
            rebuttal: xss,
            findings: [finding({ file: `"><svg onload=alert(1)>.js`, summary: xss, scenario: `[x](javascript:alert(1)) ${xss}` })],
          }),
        ],
        { headSha: SHA },
      )[0]!;
      // 받은 글자와 한 글자도 다르지 않다 — 화면은 이것을 React 의 글 노드로만 그린다(PrPane.tsx 에 dangerouslySetInnerHTML 이 없다)
      expect(v.why).toBe(xss);
      expect(v.raw).toBe(xss);
      expect(v.rebuttal).toBe(xss);
      expect(v.findings[0]).toMatchObject({
        where: `"><svg onload=alert(1)>.js:12`,
        summary: xss,
        scenario: `[x](javascript:alert(1)) ${xss}`,
      });
      const src = readFileSync(join(import.meta.dir, '../src/screens/agent/PrPane.tsx'), 'utf8');
      expect(src.replace(/^\s*(\/?\*|\/\/).*$/gm, '')).not.toContain('dangerouslySetInnerHTML');
      expect(src).not.toContain('innerHTML =');
    });

    test('모양이 다른 값(옛 행·깨진 JSON)에 화면이 내려가지 않는다', () => {
      expect(reviewsView(null, { headSha: SHA })).toEqual([]);
      expect(reviewsView(undefined, { headSha: SHA })).toEqual([]);
      const odd = {
        id: 9,
        round: 1,
        headSha: null,
        engine: 'other',
        level: 'high',
        ranOk: true,
        why: '',
        verdict: 'maybe',
        findings: 'x',
        rebuttal: 3,
        raw: '',
        createdAt: '',
      } as unknown as PrReviewView;
      const withBad = review({
        findings: [
          null,
          { severity: 'blocker', file: null, line: '3', summary: null, scenario: 7, inRange: true } as unknown as PrReviewFindingView,
        ] as PrReviewFindingView[],
      });
      const v = reviewsView([null as unknown as PrReviewView, odd, withBad], { headSha: null });
      expect(v).toHaveLength(2);
      expect(v.find((r) => r.id === 9)).toMatchObject({
        engine: 'other · high',
        sha7: '—',
        current: false,
        verdict: 'maybe',
        verdictCls: 'gray',
        why: null,
        findings: [],
        rebuttal: null,
        raw: null,
        counts: '지적 없음',
      });
      expect(v.find((r) => r.id === 1)?.findings).toEqual([
        {
          severity: 'blocker',
          severityCls: 'gray',
          where: '(파일 없음)',
          summary: '',
          scenario: null,
          source: null,
          outOfRange: false,
          disposition: null,
        },
      ]);
    });
  });

  test('PR 탭: PR·head·CI 체크·실패 로그 끝, http(s) 가 아닌 주소는 링크로 만들지 않는다', () => {
    const v = prView(pr(), T0)!;
    expect(v).toMatchObject({
      url: 'https://github.com/acme/shop/pull/34',
      title: 'PR #34 · fix/12 → develop',
      head: 'abc1234',
      ci: 'CI 통과',
      ciCls: 'ok',
      presence: '워크플로: .github/workflows/ci.yml',
      mergeState: '병합 가능 (CLEAN)',
      reason: 'CI·리뷰 통과 — 자동 병합 꺼짐, 사람 확인',
      merged: null,
      stale: null,
    });
    expect(v.checks.map((c) => [c.name, c.cls, c.link])).toEqual([
      ['test', 'ok', JOB],
      ['lint', 'ok', null],
    ]);
    expect(v.logs).toEqual([]);
    // 필수 체크가 실패한 병합 대기: 배지·체크·병합 상태·로그 끝이 같은 말을 한다
    const f = prView(failing(), T0)!;
    expect(f).toMatchObject({
      ci: 'CI 실패 · CI 수정 2회',
      ciCls: 'err',
      mergeState: '보호 규칙에 막힘 (BLOCKED)',
      reason: 'CI 실패 — 자동 수정 2회를 다 씀',
    });
    expect(f.checks.map((c) => [c.name, c.cls, c.required])).toEqual([
      ['test', 'err', true],
      ['lint', 'ok', false],
    ]);
    expect(f.logs).toEqual([{ name: 'test', tail: 'Error: expected 1 got 2', url: JOB }]);
    expect(prView(pr({ state: 'DONE', mergeKind: 'human_button', mergeSha: 'f'.repeat(40), mergedAt: null }), T0)).toMatchObject({
      reason: null,
      merged: '사람이 병합(병합 버튼·메신저) · fffffff',
    });
    // CI 를 기다리는 중: 까닭은 병합 대기에서만
    const waitingCi = detail({
      mergeState: 'UNKNOWN',
      checks: [{ name: 'test', outcome: 'pending', status: 'IN_PROGRESS', required: true, url: JOB }],
    });
    expect(prView(pr({ state: 'CI_WAIT', ciState: 'pending', ciDetail: waitingCi, waitReason: null }), T0)).toMatchObject({
      ci: 'CI 도는 중',
      ciCls: 'run',
      mergeState: 'GitHub 이 계산 중 (UNKNOWN)',
      reason: null,
    });
    expect(prView(session(), T0)).toBeNull(); // PR 전
    // 깨진 값·옛 행은 빈 자료로(화면이 내려가지 않게)
    expect(parseCiDetail('{')).toBeNull();
    expect(parseCiDetail('{"headSha":"x"}')).toBeNull();
    expect(prView(pr({ ciDetail: 'not json' }), T0)).toMatchObject({ checks: [], logs: [], presence: null, mergeState: null, stale: null });
  });

  test('PR 탭(고침 I2): 저장된 체크가 지금 head 의 것이 아니면 보여 주지 않고 「이 커밋의 CI 결과 없음」', () => {
    const NEXT = 'ddddddd' + '1'.repeat(33);
    const v = prView(pr({ headSha: NEXT, ciState: null, waitReason: '다른 커밋이 들어옴(ddddddd)' }), T0)!;
    expect(v).toMatchObject({
      head: 'ddddddd',
      ci: '이 커밋의 CI 결과 없음',
      ciCls: 'gray',
      checks: [],
      logs: [],
      local: null,
      presence: null,
    });
    expect(v.stale).toBe('head ddddddd 의 CI 결과가 아직 없습니다 — 저장된 체크는 앞 커밋(abc1234)의 것이라 보여 주지 않습니다.');
    expect(v.mergeState).toBeNull(); // 병합 상태도 앞 커밋 때 읽은 값이다 — 줄을 비운다
    // 로컬 검사 결과도 그 커밋의 것만
    const local = { command: './gradlew test', ok: true, output: 'BUILD SUCCESSFUL', elapsedMs: 42_000 };
    expect(prView(pr({ ciState: 'local_success', ciDetail: detail({ local }) }), T0)?.local).toEqual({
      command: './gradlew test',
      ok: true,
      output: 'BUILD SUCCESSFUL',
      elapsed: '42s',
    });
    expect(prView(pr({ headSha: NEXT, ciState: 'local_success', ciDetail: detail({ local }) }), T0)?.local).toBeNull();
    // CI 상태 칸이 비었어도(낯선 커밋으로 다시 들어온 병합 대기) 지금 head 의 체크가 있으면 체크로 판정한다
    expect(prView(pr({ ciState: null, ciDetail: failedDetail() }), T0)).toMatchObject({ ci: 'CI 실패', ciCls: 'err' });
    expect(prView(pr({ ciState: null }), T0)).toMatchObject({ ci: 'CI 통과', ciCls: 'ok' });
    expect(prView(pr({ ciState: null, ciDetail: null }), T0)).toMatchObject({ ci: 'CI 확인 전', ciCls: 'gray', stale: null });
    // head 를 모르는 옛 행은 그대로 믿는다
    expect(prView(pr({ headSha: null }), T0)?.checks).toHaveLength(2);
  });

  test('답변 결과: 「전달했습니다」가 있을 때만 성공 — 받지 않은 답의 안내는 오류로 보이고 입력을 남긴다', () => {
    expect(replyDelivered('acme/shop#12 에 답변을 전달했습니다: 로그 메시지를 한국어로')).toBe(true);
    // 병합 대기의 입력칸: 「병합」은 버튼으로, 「진행」·「검증」은 병합이 아니다(서버가 적용하지 않고 안내만 돌려준다)
    expect(replyDelivered('병합은 화면의 「병합」 버튼으로 해 주세요(보신 head 를 확인하고 병합합니다).')).toBe(false);
    expect(replyDelivered('병합 대기에서는 「병합」 버튼 또는 피드백만 받습니다 — 고치게 하려면 내용을 적어 주세요.')).toBe(false);
    expect(replyDelivered('acme/shop#12 는 지금 CI_WAIT 단계라 답변을 받지 않습니다.')).toBe(false);
    expect(replyDelivered('acme/shop#12 의 이전 답변을 처리하는 중입니다. 잠시 후 다시 시도하세요.')).toBe(false);
    expect(replyDelivered('')).toBe(false);
    expect(replyDelivered(undefined)).toBe(false);
  });

  test('중단 확인 글: PR 을 올린 뒤에는 PR·브랜치가 남고 세션만 닫는다고 말한다', () => {
    const before = abortConfirm(session({ state: 'FIXING' }));
    expect(before).toBe('acme/shop#12 를 중단할까요?\n작업트리의 변경은 버려집니다. 실행 중인 작업은 즉시 종료됩니다.');
    expect(abortConfirm(session({ state: 'REVIEW_WAIT' }))).toBe(before);
    expect(abortConfirm(session({ state: 'PUSHING' }))).toBe(before); // 푸시 전까지는 PR 이 없다
    for (const state of ['CI_WAIT', 'PR_FIXING', 'MERGE_WAIT', 'MERGING']) {
      const t = abortConfirm(pr({ state }));
      expect(t).toStartWith('acme/shop#12 의 자동 처리를 중단할까요?\n');
      expect(t).toContain('PR 과 브랜치는 그대로 남고 이 세션만 닫습니다');
      expect(t).not.toContain('작업트리의 변경은 버려집니다.');
      expect(t.includes('병합되지 않았을 때만 중단됩니다')).toBe(state === 'MERGING');
    }
    // 어느 세션인지 모를 때(홈의 「중단」 명령)
    expect(abortConfirm(null)).toStartWith('진행 중인 이슈를 중단할까요?');
  });

  test('Diff 탭 머리: PR 단계의 diff 는 어느 커밋의 것인지, 이 PC 에 없으면 GitHub 에서 보라고, 세션의 head 와 다르면 묵은 응답', () => {
    const NEXT = 'ddddddd' + '1'.repeat(33);
    // 작업트리·커밋 diff(PR 단계가 아님)는 머리 없음
    expect(diffHeadView({ head: null, missing: false }, pr())).toBeNull();
    expect(diffHeadView({}, pr())).toBeNull(); // 두 칸이 없는 응답
    // 범위 diff: 「병합 abc1234」 버튼과 맞춰 볼 커밋
    expect(diffHeadView({ head: SHA, missing: false }, pr())).toEqual({
      kind: 'head',
      sha7: 'abc1234',
      full: SHA,
      now: null,
      text: 'PR 의 전체 변경(develop 와의 차이)',
      prUrl: 'https://github.com/acme/shop/pull/34',
    });
    expect(mergeCardView(pr()).sha7).toBe('abc1234');
    // 다른 사람의 커밋이 들어왔는데 이 PC 에 그 커밋이 없다: 다른 커밋의 diff 로 대신하지 않는다
    const other = pr({ headSha: NEXT, ciState: null, waitReason: '다른 커밋이 들어옴(ddddddd) — 받아들일지 정해 주세요' });
    const missing = diffHeadView({ head: NEXT, missing: true }, other)!;
    expect(missing).toMatchObject({ kind: 'missing', sha7: 'ddddddd', full: NEXT, prUrl: 'https://github.com/acme/shop/pull/34' });
    expect(missing.text).toContain('head ddddddd 의 변경이 없어');
    expect(missing.text).toContain('GitHub 에서 변경 내용을 확인하세요');
    expect(diffHeadView({ head: NEXT, missing: true }, { ...other, prUrl: 'javascript:alert(1)' })?.prUrl).toBeNull(); // 링크는 http(s) 만
    expect(diffHeadView({ head: null, missing: true }, other)).toMatchObject({ kind: 'missing', sha7: 'ddddddd' }); // SHA 가 빠진 응답은 세션의 head 로
    // 받은 diff 가 세션의 지금 head 와 다른 커밋의 것(그 사이 head 가 바뀜) — 못 받은 것보다 먼저 알린다
    const stale = diffHeadView({ head: SHA, missing: false }, other)!;
    expect(stale).toMatchObject({ kind: 'mismatch', sha7: 'abc1234', now: 'ddddddd' });
    expect(stale.text).toContain('head abc1234 의 것인데 세션의 지금 head 는 ddddddd');
    expect(diffHeadView({ head: SHA, missing: true }, other)?.kind).toBe('mismatch');
    // head 를 모르는 세션(옛 행)은 받은 것을 그대로 보인다
    expect(diffHeadView({ head: SHA, missing: false }, pr({ headSha: null }))?.kind).toBe('head');
  });

  test('병합 카드: 보호 규칙에 막혔거나 충돌이면 알리고, 확인 글에 SHA·기준 브랜치, CI 줄은 지금 head 의 것만', () => {
    expect(mergeCardView(pr())).toEqual({
      sha7: 'abc1234',
      base: 'develop',
      blocked: false,
      dirty: false,
      prUrl: 'https://github.com/acme/shop/pull/34',
      ci: 'CI 통과 · 체크 2/2 통과',
      gate: null, // 관문 평가가 없는 세션(자동 병합 끔·옛 행)
    });
    // 실패한 체크: 필수는 「필수」를 달아 필수가 아닌 실패와 달리 읽힌다
    expect(mergeCardView(failing()).ci).toBe('CI 실패 · 체크 1/2 통과 · 실패: test(필수)');
    const optionalFail = detail({
      mergeState: 'UNSTABLE',
      checks: [
        { name: 'test', outcome: 'pass', status: 'SUCCESS', required: true, url: null },
        { name: 'lint', outcome: 'fail', status: 'FAILURE', required: false, url: null },
      ],
    });
    expect(mergeCardView(pr({ ciDetail: optionalFail })).ci).toBe('CI 통과 · 체크 1/2 통과 · 실패: lint'); // 필수만 보는 판정은 통과
    const bothFail = failedDetail({
      checks: [
        { name: 'test', outcome: 'fail', status: 'FAILURE', required: true, url: null },
        { name: 'lint', outcome: 'fail', status: 'TIMED_OUT', required: false, url: null },
      ],
    });
    expect(mergeCardView(failing({ ciDetail: bothFail })).ci).toBe('CI 실패 · 체크 0/2 통과 · 실패: test(필수), lint');
    // 병합 상태·막힘·충돌도 지금 head 의 결과에서만: 앞 커밋의 BLOCKED·DIRTY 로 「병합」 버튼을 바꾸지 않는다
    const NEXT = 'ddddddd' + '1'.repeat(33);
    expect(mergeCardView(pr({ headSha: NEXT })).ci).toBe('이 커밋(ddddddd)의 CI 결과 없음');
    expect(mergeCardView(pr({ headSha: NEXT, ciDetail: detail({ mergeState: 'BLOCKED' }) }))).toMatchObject({
      sha7: 'ddddddd',
      blocked: false,
      dirty: false,
    });
    expect(mergeCardView(pr({ headSha: NEXT, ciDetail: detail({ mergeState: 'DIRTY' }) })).dirty).toBe(false);
    expect(mergeCardView(pr({ ciDetail: null }))).toMatchObject({ blocked: false, dirty: false, ci: 'CI 통과' });
    expect(
      mergeCardView(pr({ ciState: 'none', ciDetail: detail({ checks: [], failure: null, presence: { kind: 'none', names: [] } }) })).ci,
    ).toBe('CI 없음 · 기계로 확인할 수 없음');
    expect(mergeCardView(pr({ ciDetail: detail({ mergeState: 'BLOCKED' }) })).blocked).toBe(true);
    expect(mergeCardView(pr({ ciDetail: detail({ mergeState: 'DIRTY' }) })).dirty).toBe(true);
    expect(mergeConfirm(pr())).toBe(
      'acme/shop#12 의 PR #34 를 develop 에 병합할까요?\nhead abc1234 — PR head 가 이 SHA 그대로일 때만 병합합니다. 병합하면 이슈를 닫고, 설정에 따라 브랜치를 지웁니다.',
    );
    const ov = { activeIds: [1], busyIds: [] };
    expect(actionView(pr(), ov)).toEqual({
      show: true,
      waiting: true,
      blocked: false,
      note: '메신저 자기방에서는 「병합」「중단」「diff」「피드백: …」 만 인정됩니다(「진행」은 병합이 아닙니다)',
    });
    expect(actionView(pr(), { activeIds: [2, 1], busyIds: [] }).note).toContain('병합 shop#12');
  });

  describe('PR 탭의 병합 관문 절(3.7.0)', () => {
    const NEXT = 'ddddddd' + '1'.repeat(33);
    const PREV = 'bbbbbbb' + '2'.repeat(33);
    const item = (key: MergeGateItemView['key'], ok: boolean, detail: string | null = null, name?: string): MergeGateItemView => ({
      key,
      name: name ?? GATE_ITEM_NAMES[key],
      ok,
      detail,
    });
    const passAll = (): MergeGateItemView[] => [
      item('target', true, 'develop ← fix/12'),
      item('same', true, 'abc1234'),
      item('ci', true, '필수 체크 1개 통과'),
      item('review', true, 'code-review/low · 거부 0'),
      item('risk', true, '3파일 · 42줄'),
      item('state', true, 'CLEAN'),
      item('brake', true, '오늘 1/10'),
    ];
    const gate = (over: Partial<MergeGateView> = {}): string =>
      JSON.stringify({ headSha: SHA, mode: 'observe', wouldMerge: true, items: passAll(), at: iso(T0), ...over } satisfies MergeGateView);
    /** 위험 규칙·병합 가능 상태에 걸린 평가 */
    const held = (over: Partial<MergeGateView> = {}): string =>
      gate({
        wouldMerge: false,
        items: passAll().map((x) =>
          x.key === 'risk'
            ? item('risk', false, '위험 경로: .github/workflows/ci.yml')
            : x.key === 'state'
              ? item('state', false, 'BEHIND')
              : x,
        ),
        ...over,
      });

    test('관찰 모드: 「자동이었다면 병합/보류」 머리, 항목마다 통과·걸림과 근거, 걸린 항목 이름', () => {
      const v = mergeGateView(pr({ mergeGate: gate() }))!;
      expect(v).toMatchObject({
        title: '관찰 모드 — 자동이었다면 병합',
        cls: 'ok',
        mode: 'observe',
        wouldMerge: true,
        sha7: 'abc1234',
        current: true,
        ciChanged: false,
        note: null,
        first: null,
        held: [],
      });
      expect(v.rows.map((r) => [r.key, r.name, r.badge, r.cls, r.detail])).toEqual([
        ['target', '자동 병합 대상', '통과', 'ok', 'develop ← fix/12'],
        ['same', '같은 변경', '통과', 'ok', 'abc1234'],
        ['ci', 'CI 통과', '통과', 'ok', '필수 체크 1개 통과'],
        ['review', '리뷰 통과', '통과', 'ok', 'code-review/low · 거부 0'],
        ['risk', '위험 규칙', '통과', 'ok', '3파일 · 42줄'],
        ['state', '병합 가능 상태', '통과', 'ok', 'CLEAN'],
        ['brake', '브레이크', '통과', 'ok', '오늘 1/10'],
      ]);
      const h = mergeGateView(pr({ mergeGate: held() }))!;
      expect(h).toMatchObject({ title: '관찰 모드 — 자동이었다면 보류', cls: 'wait', held: ['위험 규칙', '병합 가능 상태'] });
      expect(h.rows.filter((r) => !r.ok).map((r) => [r.badge, r.cls, r.detail])).toEqual([
        ['걸림', 'wait', '위험 경로: .github/workflows/ci.yml'],
        ['걸림', 'wait', 'BEHIND'],
      ]);
    });

    test('켬: 「자동 병합 조건 통과/보류」, 자동 병합으로 끝났으면 「자동 병합함」, 병합 기록은 「자동 병합」', () => {
      expect(mergeGateView(pr({ mergeGate: held({ mode: 'on' }) }))?.title).toBe('자동 병합 보류');
      expect(mergeGateView(pr({ mergeGate: gate({ mode: 'on' }) }))?.title).toBe('자동 병합 조건 통과');
      const done = pr({ state: 'DONE', mergeGate: gate({ mode: 'on' }), mergeKind: 'auto', mergeSha: 'f'.repeat(40), mergedAt: null });
      expect(mergeGateView(done)?.title).toBe('자동 병합 조건 통과 · 자동 병합함');
      expect(prView(done, T0)?.merged).toBe('자동 병합 · fffffff');
      // 관찰 모드로 평가한 세션을 사람이 병합했으면 「자동 병합함」을 붙이지 않는다
      expect(mergeGateView(pr({ state: 'DONE', mergeGate: gate(), mergeKind: 'human_button' }))?.title).toBe(
        '관찰 모드 — 자동이었다면 병합',
      );
    });

    test('앞 커밋의 평가, 평가 뒤 CI 가 바뀜, 첫 평가가 다르면 그 한 줄', () => {
      // 평가 뒤 다른 커밋이 들어왔다: 지금 head 는 관문을 지나지 않았다
      const old = mergeGateView(pr({ headSha: NEXT, ciState: null, mergeGate: gate() }))!;
      expect(old).toMatchObject({ current: false, ciChanged: false, sha7: 'abc1234' });
      expect(old.note).toBe('이 평가는 앞 커밋(abc1234)의 것입니다 — 지금 head ddddddd 는 관문을 지나지 않았습니다.');
      // 같은 head 인데 CI 가 통과가 아니게 됐다(늦게 끝난 작업이 실패): 표의 CI 판정은 평가 때의 것
      const ci = mergeGateView(pr({ ciState: 'failure', ciDetail: failedDetail(), mergeGate: gate() }))!;
      expect(ci).toMatchObject({ current: true, ciChanged: true });
      expect(ci.note).toBe('평가한 뒤 CI 가 바뀌었습니다(지금: CI 실패) — 표의 CI 판정은 평가 때의 것입니다.');
      expect(mergeGateView(pr({ ciState: 'local_success', mergeGate: gate() }))?.ciChanged).toBe(false); // 검사 명령의 통과도 통과
      expect(mergeGateView(pr({ ciState: null, mergeGate: gate() }))?.note).toContain('지금: CI 확인 전');
      // 첫 평가: 같은 head·같은 결론이면 줄이 없다, 다르면 한 줄
      expect(mergeGateView(pr({ mergeGate: gate({ first: { headSha: SHA, wouldMerge: true, at: iso(T0) } }) }))?.first).toBeNull();
      const first = mergeGateView(pr({ mergeGate: held({ first: { headSha: PREV, wouldMerge: true, at: iso(T0) } }) }))!;
      expect(first.first).toStartWith('처음 평가: bbbbbbb · 조건 모두 통과');
      expect(mergeGateView(pr({ mergeGate: gate({ first: { headSha: SHA, wouldMerge: false, at: '' } }) }))?.first).toBe(
        '처음 평가: abc1234 · 보류',
      );
    });

    test('깨진 JSON·모양이 다른 값이면 절을 숨기고(null), 항목의 모르는 값은 걸린 것으로 읽는다', () => {
      expect(parseMergeGate(null)).toBeNull();
      expect(parseMergeGate('')).toBeNull();
      expect(parseMergeGate('{')).toBeNull();
      expect(parseMergeGate('[]')).toBeNull();
      expect(parseMergeGate('null')).toBeNull();
      expect(parseMergeGate(JSON.stringify({ headSha: SHA, mode: 'off', wouldMerge: true, items: [], at: '' }))).toBeNull(); // off 는 평가하지 않는다
      expect(parseMergeGate(JSON.stringify({ headSha: SHA, mode: 'on', wouldMerge: 'yes', items: [], at: '' }))).toBeNull();
      expect(parseMergeGate(JSON.stringify({ headSha: SHA, mode: 'on', wouldMerge: true, items: {}, at: '' }))).toBeNull();
      expect(mergeGateView(pr({ mergeGate: 'not json' }))).toBeNull();
      expect(mergeGateView(pr())).toBeNull(); // 평가 없음(목록·자동 병합 끔)
      const odd = JSON.stringify({
        headSha: SHA,
        mode: 'on',
        wouldMerge: false,
        items: [null, { key: 'brake', ok: 'true', detail: 7 }, { key: 'zzz', name: '', ok: true, detail: '' }],
        at: '',
        first: 'x',
      });
      const v = mergeGateView(pr({ mergeGate: odd }))!;
      expect(v.rows.map((r) => [r.key, r.name, r.ok, r.detail])).toEqual([
        ['brake', '브레이크', false, null], // ok 가 참(true)이 아니면 걸림, 글이 아닌 근거는 없음
        ['zzz', 'zzz', true, null], // 이름이 없으면 key
      ]);
      expect(v).toMatchObject({ first: null, at: '' });
    });

    test('근거는 서버가 만든 글 그대로(HTML 을 만들지 않는다) — 태그·속성을 끼워 넣지 못한다', () => {
      const xss = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
      const v = mergeGateView(pr({ mergeGate: held({ items: [item('risk', false, `위험 경로: ${xss}`, `위험 ${xss}`)] }) }))!;
      expect(v.rows[0]).toMatchObject({ name: `위험 ${xss}`, detail: `위험 경로: ${xss}` });
      expect(v.held).toEqual([`위험 ${xss}`]);
      const src = readFileSync(join(import.meta.dir, '../src/screens/agent/PrPane.tsx'), 'utf8');
      expect(src.replace(/^\s*(\/?\*|\/\/).*$/gm, '')).not.toContain('dangerouslySetInnerHTML');
    });

    test('병합 대기 카드의 관문 한 줄: 결론과 걸린 항목 이름, 앞 커밋의 평가면 그렇다고', () => {
      expect(mergeCardView(pr({ mergeGate: held() })).gate).toBe('병합 관문: 관찰 모드 — 자동이었다면 보류(위험 규칙, 병합 가능 상태)');
      expect(mergeCardView(pr({ mergeGate: held({ mode: 'on' }) })).gate).toBe('병합 관문: 자동 병합 보류(위험 규칙, 병합 가능 상태)');
      expect(mergeCardView(pr({ mergeGate: gate() })).gate).toBe('병합 관문: 관찰 모드 — 자동이었다면 병합');
      expect(mergeCardView(pr({ headSha: NEXT, mergeGate: held() })).gate).toBe(
        '병합 관문: 앞 커밋(abc1234) 평가 · 관찰 모드 — 자동이었다면 보류(위험 규칙, 병합 가능 상태)',
      );
      expect(mergeGateSummary(pr({ mergeGate: '{' }))).toBeNull();
    });

    test('자동 병합을 시도했으나 결과를 모름: 지금 head 그대로인 병합 대기·CI 확인에만 안내', () => {
      const tried = { mergeAttemptKind: 'auto', mergeAttemptSha: SHA, mergeAttemptAt: iso(T0) } as const;
      expect(prView(pr(tried), T0)?.autoAttempt).toStartWith('자동 병합을 시도했으나 결과를 확인하지 못했습니다(head abc1234');
      expect(prView(pr({ ...tried, state: 'CI_WAIT' }), T0)?.autoAttempt).not.toBeNull();
      expect(prView(pr({ ...tried, mergeAttemptKind: 'human' }), T0)?.autoAttempt).toBeNull(); // 사람의 「병합」
      expect(prView(pr({ ...tried, mergeAttemptKind: null }), T0)?.autoAttempt).toBeNull(); // 옛 행은 사람
      expect(prView(pr({ ...tried, headSha: NEXT }), T0)?.autoAttempt).toBeNull(); // 그 뒤 다른 커밋
      expect(prView(pr({ ...tried, state: 'MERGING' }), T0)?.autoAttempt).toBeNull(); // 병합 중은 따로 보인다
      expect(prView(pr({ ...tried, state: 'DONE' }), T0)?.autoAttempt).toBeNull();
    });
  });
});
