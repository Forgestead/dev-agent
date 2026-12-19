import { afterEach, describe, expect, test } from 'bun:test';

import type { ReviewPass, ReviewRequest, ReviewRun } from '../src/agent/coding-agent.ts';
import type { AutoMergeMode } from '../src/api/agent.ts';
import { KEY_MERGE_DAILY_CAP, KEY_MERGE_POLICY_AT, KEY_RISK_PATHS } from '../src/issue/automation.ts';
import { parseMergeGate, type RangeFile } from '../src/issue/merge-gate.ts';
import { type RawValues, writeProjectSettings } from '../src/issue/project-settings.ts';
import {
  REASON_AUTO_MERGE_HEAD,
  REASON_AUTO_MERGE_UNKNOWN,
  REASON_AUTOMATION_OFF,
  REASON_MERGE_UNKNOWN,
  REASON_OBSERVE_WOULD_MERGE,
  REASON_REVIEW_PASSED,
  reasonAutoMergeError,
  reasonAutoMergeFailed,
  reasonGateHeld,
  reasonObserveHold,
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
 * 자동 병합 관문(3.7.0) 시험: 리뷰 통과 → 관문 → (on·모두 통과) 자동 병합 / (observe·걸림) 병합 대기.
 * 저장소·이벤트·설정은 진짜(메모리 DB), GitHub·git·에이전트만 가짜다. 프로젝트 설정에 개발·배포 브랜치를 적어 두어야 대상 항목이 지난다.
 */

const PASS = result('## 판정\nPASS\n## 근거\n- 요구 사항을 충족한다');
const FIXED = result('## 변경 요약\n- A.java: 널 확인 추가\n## 검증 결과\n- gradlew test 통과\n## 반박\n없음');
const MERGE_SHA = 'f'.repeat(40);
const BRANCHES: RawValues = { devBranch: 'develop', deployBranch: 'main' };

let open: Harness[] = [];

function setup(mode: AutoMergeMode = 'on', options: HarnessOptions = {}, issues = [issue(1)], branches: RawValues = BRANCHES): Harness {
  const h = harness({ autoMerge: mode, ...options });
  h.github.add('acme/shop', issues);
  writeProjectSettings(h.settings, 'acme/shop', branches);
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
  for (let i = 0; i < 500; i++) {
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

/** PR 의 CI 를 통과로 두고 한 번 확인한다(칸이 있으면 그 자리에서 리뷰·관문이 돈다). */
async function passCi(h: Harness, pr = 1): Promise<void> {
  h.github.setPr(pr, { checks: [ciRun('test', 'SUCCESS')] });
  await check(h);
}

const pass = (over: Partial<ReviewPass> = {}): ReviewPass => ({
  engine: 'code-review',
  ran: true,
  why: null,
  raw: '(none)',
  findings: [],
  capped: false,
  denials: 0,
  toolErrors: 0,
  ...over,
});

/** 지적 없는 리뷰 한 번(주 차례만). */
function clean(over: Partial<ReviewPass> = {}): ReviewRun {
  return { passes: [pass(over)], result: result('(none)', { turns: 2, toolCalls: 4 }) };
}

/** 리뷰가 끝나기 직전에 할 일(관문 바로 앞의 변화를 흉내 낸다). */
function cleanAfter(
  fn: (request: ReviewRequest) => void | Promise<void>,
  over: Partial<ReviewPass> = {},
): (request: ReviewRequest) => Promise<ReviewRun> {
  return async (request) => {
    await fn(request);
    return clean(over);
  };
}

function gateOf(h: Harness, id = 1) {
  return parseMergeGate(h.session(id).mergeGate);
}

function itemOf(h: Harness, key: string, id = 1) {
  const item = gateOf(h, id)?.items.find((i) => i.key === key);
  if (item === undefined) {
    throw new Error(`관문 항목 ${key} 없음`);
  }
  return item;
}

function heldOf(h: Harness, id = 1): string[] {
  return (gateOf(h, id)?.items ?? []).filter((i) => !i.ok).map((i) => i.key);
}

function file(path: string, over: Partial<RangeFile> = {}): RangeFile {
  return { path, added: 1, deleted: 0, binary: false, kind: 'file', modeChanged: false, ...over };
}

/** 세션 하나를 끝까지(리뷰 통과 → 관문) 돌린다. `before` 는 리뷰가 끝나기 직전에 부른다. */
async function reviewAndGate(
  h: Harness,
  before: ((request: ReviewRequest) => void | Promise<void>) | null = null,
  over: Partial<ReviewPass> = {},
): Promise<void> {
  await toCiWait(h);
  h.agent.reviewScript.push(before === null ? clean(over) : cleanAfter(before, over));
  await passCi(h);
}

describe('자동 병합 관문: 모드', () => {
  test('on · 모두 통과 → 보여 준 head 로 자동 병합 → DONE(auto) · 이슈 닫기 · 브랜치 지우기', async () => {
    const h = setup('on');
    await reviewAndGate(h);
    const s = h.session(1);
    expect(s).toMatchObject({
      state: 'DONE',
      mergeKind: 'auto',
      mergeSha: MERGE_SHA,
      mergeAttemptSha: SHA1,
      mergeAttemptKind: 'auto',
      mergeManual: false,
    });
    expect(states(h).slice(-3)).toEqual(['CI_WAIT → PR_REVIEWING', 'PR_REVIEWING → MERGING', 'MERGING → DONE']);
    expect(h.github.merges).toEqual([{ repo: 'acme/shop', number: 1, sha: SHA1, method: 'merge' }]);
    expect(h.github.closed).toEqual([{ repo: 'acme/shop', number: 1 }]);
    expect(h.github.deletedBranches).toEqual(['fix/1']);
    const gate = gateOf(h)!;
    expect(gate).toMatchObject({ headSha: SHA1, mode: 'on', wouldMerge: true });
    expect(gate.first).toBeUndefined();
    expect(gate.items.map((i) => [i.key, i.ok])).toEqual([
      ['target', true],
      ['same', true],
      ['ci', true],
      ['review', true],
      ['risk', true],
      ['state', true],
      ['brake', true],
    ]);
    expect(itemOf(h, 'target').detail).toBe('개발 develop → 배포 main');
    expect(itemOf(h, 'brake').detail).toBe('오늘 자동 병합 0건(하루 상한 10건)');
    expect(h.log(1)).toContain('INFO 자동 병합 관문: 모두 통과');
    expect(h.log(1)).toContain('REMOTE 자동 병합 요청 PR #1 head abc1234 → develop (merge)');
    expect(lastSent(h)).toStartWith('[이슈] 완료 acme/shop#1 자동 병합 → develop (fffffff) — 이슈 1');
    // 병합 대기 알림은 없다(사람을 부르지 않았다)
    expect(h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT')).toEqual([]);
  });

  test('병합 방식은 저장소가 허용하는 것 중에서 고른다', async () => {
    const h = setup('on');
    h.github.mergeOpts = { merge: false, squash: true, rebase: true, deleteBranchOnMerge: true };
    await reviewAndGate(h);
    expect(h.github.merges).toEqual([{ repo: 'acme/shop', number: 1, sha: SHA1, method: 'squash' }]);
    expect(h.github.deletedBranches).toEqual([]); // 저장소가 지운다
  });

  test('off 면 관문을 평가하지 않는다 — 지금과 같은 병합 대기', async () => {
    const h = setup('off');
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_REVIEW_PASSED, mergeGate: null });
    expect(h.git.calls.some((c) => c.startsWith('rangeShape'))).toBe(false);
    expect(h.github.merges).toEqual([]);
    const wait = h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT').at(-1)!;
    expect(wait.text).not.toContain('자동 병합 관문');
  });

  test('observe · 모두 통과 → 병합하지 않고 「자동이었다면 병합」, 관문 줄이 알림에 실린다', async () => {
    const h = setup('observe');
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: REASON_OBSERVE_WOULD_MERGE,
      mergeAttemptSha: null,
      mergeManual: true,
    });
    expect(h.github.merges).toEqual([]);
    expect(gateOf(h)).toMatchObject({ headSha: SHA1, mode: 'observe', wouldMerge: true });
    const wait = h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT').at(-1)!;
    expect(wait.text).toContain('자동 병합 관문(관찰 모드): 자동이었다면 병합');
    expect(wait.wait).toMatchObject({ sha: SHA1 }); // 사람의 병합 버튼은 그대로
    expect(h.log(1)).toContain('INFO 자동 병합 관문(관찰 모드): 자동이었다면 병합');
  });

  test('observe · 다시 평가하면 앞 평가를 first 로 잇는다(병합 대기를 거친 세션은 대상에서 걸린다)', async () => {
    const h = setup('observe');
    await reviewAndGate(h);
    const first = gateOf(h)!;
    h.agent.script.push(editing(h.git, ['A.java'], FIXED));
    h.service.injectReply('주석을 더해 주세요', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', headSha: fakeSha(2) });
    h.agent.reviewScript.push(clean());
    await passCi(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonObserveHold(['자동 병합 대상']) });
    const gate = gateOf(h)!;
    expect(gate).toMatchObject({ headSha: fakeSha(2), wouldMerge: false, first: { headSha: SHA1, wouldMerge: true, at: first.at } });
    expect(itemOf(h, 'target').detail).toBe('병합 대기를 거친 세션');
    const wait = h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT').at(-1)!;
    expect(wait.text).toContain('자동 병합 관문(관찰 모드): 자동이었다면 보류\n· 자동 병합 대상 — 병합 대기를 거친 세션');
  });

  test('on · 걸린 항목이 있으면 보류 — 병합 대기 까닭에 항목 이름, 알림에 detail', async () => {
    const h = setup('on');
    h.git.rangeFiles = ['package.json', 'A.java'];
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['위험 규칙']), mergeAttemptSha: null });
    expect(h.github.merges).toEqual([]);
    expect(itemOf(h, 'risk')).toMatchObject({ ok: false, detail: '위험 경로: package.json' });
    const wait = h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT').at(-1)!;
    expect(wait.text).toContain('자동 병합 관문: 보류\n· 위험 규칙 — 위험 경로: package.json');
    expect(h.log(1)).toContain('INFO 자동 병합 관문: 보류 — 위험 규칙');
  });

  test('PR 본문·「PR 올림」 알림: on 이면 봇이 병합한다고, observe·off 면 사람이 병합한다고 적는다', async () => {
    for (const mode of ['on', 'observe', 'off'] as const) {
      const h = setup(mode);
      await toCiWait(h);
      const body = h.github.pulls[0]!.description;
      const sent = h.sent.find((m) => m.text.startsWith('[이슈] PR 올림'))!.text;
      if (mode === 'on') {
        expect(body).toContain('CI 와 리뷰를 확인하고 조건을 모두 지나면 봇이 병합합니다(아니면 병합 대기로 알립니다).');
        expect(body).not.toContain('병합은 사람이 합니다');
        expect(sent).toContain('\nCI·리뷰를 지켜보다가 자동 병합 조건을 모두 지나면 봇이 병합합니다(아니면 병합 대기로 알립니다).');
      } else {
        expect(body).toContain('CI 를 확인한 뒤 병합 대기로 알립니다(병합은 사람이 합니다).');
        expect(sent).toContain('\nCI 를 지켜보다가 통과하면 병합 대기로 알립니다.');
      }
    }
  });
});

describe('자동 병합 관문: 평가하는 사이의 변화', () => {
  test('리뷰 중에 PR 뒤 자동화를 끄면 관문을 평가하지 않는다', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => h.automation.setPrAutomation(false));
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_AUTOMATION_OFF, mergeGate: null });
    expect(h.github.merges).toEqual([]);
  });

  test('관문이 PR 상태를 읽는 사이 설정이 바뀌면 바뀐 값으로 판정한다(모드 off · observe · 멈춤 · 정책 시각 · 대상에서 뺌)', async () => {
    const cases: { name: string; change: (h: Harness) => void; reason: string; gate: boolean }[] = [
      { name: 'off', change: (h) => h.settings.set('issue_auto_merge', 'off'), reason: REASON_REVIEW_PASSED, gate: false },
      { name: 'observe', change: (h) => h.settings.set('issue_auto_merge', 'observe'), reason: REASON_OBSERVE_WOULD_MERGE, gate: true },
      {
        name: '멈춤',
        change: (h) => void h.automation.pauseMerge('acme/shop', '손으로 멈춤', new Date(h.clock.now)),
        reason: reasonGateHeld(['브레이크']),
        gate: true,
      },
      {
        name: '정책 시각',
        change: (h) => h.automation.touchPolicy(new Date(h.clock.now + 60_000)),
        reason: reasonGateHeld(['자동 병합 대상']),
        gate: true,
      },
      // 대상 프로젝트에서 뺀 저장소(PR #33 리뷰) — 저장값을 바로 바꾼다(프로젝트 삭제 API 는 비동기)
      {
        name: '대상에서 뺌',
        change: (h) => h.settings.set('projects', 'acme/other'),
        reason: reasonGateHeld(['자동 병합 대상']),
        gate: true,
      },
    ];
    for (const c of cases) {
      const h = setup('on');
      let changed = false;
      h.github.beforeStatus = () => {
        if (!changed && h.session(1).state === 'PR_REVIEWING') {
          changed = true;
          c.change(h);
        }
      };
      await reviewAndGate(h);
      expect([c.name, h.session(1).state, h.session(1).waitReason]).toEqual([c.name, 'MERGE_WAIT', c.reason]);
      expect([c.name, h.session(1).mergeGate !== null]).toEqual([c.name, c.gate]);
      expect(h.github.merges).toEqual([]);
    }
  });

  test('PR 의 기준 브랜치가 세션 기준과 다르면 보류', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => h.github.setPr(1, { baseRef: 'main' }));
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['자동 병합 대상']) });
    expect(itemOf(h, 'target').detail).toBe('PR 기준 브랜치(main)가 세션 기준(develop)과 다름');
  });

  test('관문이 읽은 PR 이 이미 병합됐으면 병합 요청을 보내지 않고 끝맺는다 — 봇이 부르지 않은 병합이라 이 저장소를 멈춘다', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) }));
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected', mergeSha: 'e'.repeat(40), mergeGate: null });
    expect(h.github.merges).toEqual([]);
    expect(h.log(1)).toContain('REMOTE 자동 병합 관문: PR 이 이미 병합됨 — 끝맺습니다');
    expect(h.automation.mergePaused()).toMatchObject([
      { project: 'acme/shop', reason: '예상하지 못한 병합 acme/shop#1 — 봇이 부르지 않았는데 병합됨' },
    ]);
    expect(lastSent(h)).toStartWith('[이슈] 예상하지 못한 병합 acme/shop#1');
    expect(lastSent(h)).toContain('⚠️ 이 저장소의 자동 병합을 멈췄습니다');
  });

  test('관문이 읽은 PR 이 닫혔으면 ABORTED', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => h.github.setPr(1, { state: 'CLOSED' }));
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.github.merges).toEqual([]);
    expect(h.automation.mergePaused()).toEqual([]);
  });

  test('PR 상태를 읽지 못하면 관문 평가 오류 — 병합하지 않는다', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => void h.github.failing.set('pullStatus', new Error('502')));
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['관문 평가 오류']) });
    expect(h.log(1).some((l) => l.startsWith('ERROR 자동 병합 관문 평가 오류 — 병합하지 않고 사람에게: 502'))).toBe(true);
    expect(h.github.merges).toEqual([]);
    // 관찰 모드면 「자동이었다면 보류(관문 평가 오류)」
    const h2 = setup('observe');
    await reviewAndGate(h2, () => void h2.github.failing.set('pullStatus', new Error('502')));
    expect(h2.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonObserveHold(['관문 평가 오류']) });
  });

  test('사용량 한도여도 관문·자동 병합은 돈다(Claude 를 쓰지 않는다)', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => {
      h.usage.limited = true;
    });
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
  });
});

describe('자동 병합 관문: GitHub 의 병합 가능 상태', () => {
  test('UNKNOWN 이면 10초 뒤 다시 읽고, CLEAN 이 되면 병합한다', async () => {
    const h = setup('on');
    h.sleeps.hook = () => h.github.setPr(1, { mergeStateStatus: 'CLEAN' });
    await reviewAndGate(h, () => h.github.setPr(1, { mergeStateStatus: 'UNKNOWN' }));
    expect(h.sleeps.calls).toEqual([10_000]);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(itemOf(h, 'state').detail).toBe('CLEAN');
    expect(h.log(1)).toContain('INFO 자동 병합 관문: 병합 가능 상태를 GitHub 이 아직 계산 중(UNKNOWN) — 10초 뒤 다시 읽습니다');
  });

  test('두 번 더 읽어도 UNKNOWN 이면 보류 — 판정은 마지막 응답 하나로', async () => {
    const h = setup('on');
    await reviewAndGate(h, () => h.github.setPr(1, { mergeStateStatus: 'UNKNOWN' }));
    expect(h.sleeps.calls).toEqual([10_000, 10_000]);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['병합 가능 상태']) });
    expect(itemOf(h, 'state').detail).toBe('UNKNOWN(3번 읽음)');
  });

  test('BLOCKED·BEHIND 는 보류', async () => {
    for (const st of ['BLOCKED', 'BEHIND', 'DIRTY']) {
      const h = setup('on');
      await reviewAndGate(h, () => h.github.setPr(1, { mergeStateStatus: st }));
      expect([st, h.session(1).waitReason]).toEqual([st, reasonGateHeld(['병합 가능 상태'])]);
      expect(itemOf(h, 'state').detail).toBe(st);
    }
  });

  test('UNKNOWN 을 기다리는 사이 중단하면 깨어나 물러난다 — 다시 읽지 않고 병합하지 않는다', async () => {
    const h = setup('on');
    const seen = { woke: null as boolean | null, reads: -1 };
    const reads = () => h.github.calls.filter((c) => c.startsWith('pullStatus')).length;
    h.sleeps.hook = async (_ms, signal) => {
      seen.reads = reads();
      void h.service.abortSession(1); // 기다리지 않는다 — 중단은 관문 작업이 물러나기를 기다린다
      if (signal !== undefined && !signal.aborted) {
        await new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(undefined));
          setTimeout(() => resolve(undefined), 1000);
        });
      }
      seen.woke = signal?.aborted ?? false;
    };
    await reviewAndGate(h, () => h.github.setPr(1, { mergeStateStatus: 'UNKNOWN' }));
    await h.settle();
    expect(seen.woke).toBe(true); // 1초 상한이 아니라 중단 신호로 깨어났다
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.sleeps.calls).toEqual([10_000]);
    expect(reads()).toBe(seen.reads); // 깨어난 뒤 PR 상태를 다시 읽지 않았다
    expect(h.github.merges).toEqual([]);
    expect(h.session(1).mergeGate).toBeNull();
  });
});

describe('자동 병합: 병합 요청의 결과', () => {
  test('409(head 바뀜) → 병합 대기, 시도 기록을 지우고 다시 자동 병합하지 않는다', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 409, kind: 'HEAD_CHANGED', message: 'Head branch was modified' });
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: REASON_AUTO_MERGE_HEAD,
      mergeAttemptSha: null,
      mergeAttemptKind: null,
    });
    expect(h.github.merges).toHaveLength(1);
    expect(h.log(1)).toContain('ERROR 자동 병합 실패(409 HEAD_CHANGED): Head branch was modified');
  });

  test('409 뒤 다시 읽으니 다른 head 로 병합돼 있으면 봇이 부르지 않은 병합 — 이 저장소의 자동 병합을 멈춘다', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 409, kind: 'HEAD_CHANGED', message: 'Head branch was modified' });
    h.github.beforeMerge = () =>
      h.github.setPr(1, { state: 'MERGED', merged: true, headRefOid: 'c'.repeat(40), mergeCommitSha: 'd'.repeat(40) });
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected', mergeSha: 'd'.repeat(40) });
    expect(h.automation.mergePaused().map((p) => p.project)).toEqual(['acme/shop']);
    expect(lastSent(h)).toContain('⚠️ 이 저장소의 자동 병합을 멈췄습니다');
  });

  test('응답을 못 받으면(UNKNOWN) 병합 대기 — 시도 기록을 두고, 다음 확인이 그 head 로 병합된 것을 보면 자동 병합으로 적는다', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 502, kind: 'UNKNOWN', message: 'Bad Gateway' });
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: REASON_AUTO_MERGE_UNKNOWN,
      mergeAttemptSha: SHA1,
      mergeAttemptKind: 'auto',
    });
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto', mergeSha: 'e'.repeat(40) });
    expect(h.automation.mergePaused()).toEqual([]);
  });

  test('응답을 못 받은 뒤 사람이 병합하면 사람의 버튼으로 적는다', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 502, kind: 'UNKNOWN', message: 'Bad Gateway' });
    await reviewAndGate(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.service.mergeFromPage(1, SHA1)).toMatchObject({ ok: true });
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button', mergeAttemptKind: 'human' });
  });

  test('응답을 못 받은 자동 병합을 GitHub 이 늦게 끝냈는데 사람이 「병합」을 누르면, 요청을 보내지 않고 자동 병합으로 적는다(PR #33 리뷰)', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 502, kind: 'UNKNOWN', message: 'Bad Gateway' });
    await reviewAndGate(h);
    const attemptAt = h.session(1).mergeAttemptAt!.getTime();
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40), mergedAt: new Date(attemptAt + 5_000) });
    expect(h.service.mergeFromPage(1, SHA1)).toMatchObject({ ok: true });
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto', mergeSha: 'e'.repeat(40) });
    expect(h.github.merges).toHaveLength(1); // 사람의 요청은 보내지 않았다
    expect(h.log(1)).toContain('REMOTE 병합 요청 전에 읽어 보니 이미 병합됨 (eeeeeee) — 요청을 보내지 않습니다');
  });

  test('응답을 못 받은 자동 병합의 head 를 한참 뒤 사람이 GitHub 에서 병합하면 사람의 GitHub 병합으로 적는다 — 시도 뒤 2분 안이면 자동 병합(PR #33 리뷰)', async () => {
    for (const [after, kind] of [
      [10 * 60_000, 'human_github'],
      [60_000, 'auto'],
    ] as const) {
      const h = setup('on');
      h.github.mergeResults.push({ merged: false, status: 502, kind: 'UNKNOWN', message: 'Bad Gateway' });
      await reviewAndGate(h);
      const attemptAt = h.session(1).mergeAttemptAt!.getTime();
      h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40), mergedAt: new Date(attemptAt + after) });
      h.clock.now += 11 * 60_000;
      await check(h);
      expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: kind });
      expect(h.automation.mergePaused()).toEqual([]);
    }
  });

  test('422·405 거부 → 까닭에 GitHub 문구를 싣고 병합 대기', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 422, kind: 'NOT_MERGEABLE', message: 'Base branch was modified' });
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: reasonAutoMergeFailed(422, 'Base branch was modified'),
      mergeAttemptSha: null,
    });
    expect(h.session(1).waitReason).toBe('자동 병합을 GitHub 이 거부함(422: Base branch was modified) — 사람 확인');
  });

  test('병합 몸통의 예외 → 병합 대기(시도 기록은 둔다 — 병합됐는지는 다음 확인이 본다)', async () => {
    const h = setup('on');
    h.github.failing.set('mergePullRequest', new Error('boom'));
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      waitReason: reasonAutoMergeError('boom'),
      mergeAttemptSha: SHA1,
      mergeAttemptKind: 'auto',
    });
    expect(h.log(1).some((l) => l.startsWith('ERROR 자동 병합 처리 오류: boom'))).toBe(true);
  });

  test('병합 호출 중의 중단: 거부됐으면 닫고, 병합됐으면 DONE', async () => {
    const h = setup('on');
    h.github.mergeResults.push({ merged: false, status: 405, kind: 'NOT_MERGEABLE', message: 'Method not allowed' });
    h.github.beforeMerge = async () => {
      await h.service.abortSession(1);
    };
    await reviewAndGate(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.session(1).mergeAttemptSha).toBeNull();

    const h2 = setup('on');
    h2.github.beforeMerge = async () => {
      await h2.service.abortSession(1);
    };
    await reviewAndGate(h2);
    expect(h2.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(h2.log(1)).toContain('INFO 중단 요청이 늦어 이미 병합됨 — 병합 뒤 정리를 마쳤습니다');
  });
});

describe('자동 병합: 하루 상한', () => {
  test('다른 세션이 자동 병합 중이면 그것도 센다 — 상한 1 이면 둘째는 보류', async () => {
    const h = setup('on', { env: { ISSUE_CONCURRENCY: '2' } }, [issue(1), issue(2)]);
    h.settings.set(KEY_MERGE_DAILY_CAP, '1');
    h.agent.script.push(result(DESIGN), result(DESIGN));
    await h.service.scan();
    await h.settle();
    for (const id of [1, 2]) {
      h.agent.script.push(editing(h.git, ['A.java'], result(SUMMARY)), PASS);
      h.service.injectReply('진행', id);
      await h.settle();
      h.service.injectReply('진행', id);
      await h.settle();
      expect(h.session(id).state).toBe('CI_WAIT');
    }
    // 가짜 git 의 HEAD 는 하나다 — 세션마다 그 세션의 head 로 보이게
    const heads = new Map([
      [h.git.sessionDir('acme/shop', 1), h.session(1).headSha!],
      [h.git.sessionDir('acme/shop', 2), h.session(2).headSha!],
    ]);
    h.git.headSha = async (dir: string) => heads.get(dir) ?? '';
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    h.github.beforeMerge = () => held; // 첫 자동 병합을 붙잡는다
    const review = async (req: ReviewRequest): Promise<ReviewRun> => {
      if (req.cwd === h.git.sessionDir('acme/shop', 2)) {
        await until(() => h.session(1).state === 'MERGING', '#1 자동 병합 중');
      }
      return clean();
    };
    h.agent.reviewScript.push(review, review);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    h.github.setPr(2, { checks: [ciRun('test', 'SUCCESS')] });
    h.service.checkPrs();
    await until(() => h.session(2).state === 'MERGE_WAIT', '#2 병합 대기');
    expect(h.session(1).state).toBe('MERGING');
    expect(h.session(2).waitReason).toBe(reasonGateHeld(['브레이크']));
    expect(itemOf(h, 'brake', 2).detail).toBe('오늘 자동 병합 1건(하루 상한 1건)');
    release();
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(h.github.merges.map((m) => m.number)).toEqual([1]);
  });

  test('하루 상한은 이 PC 시간대의 자정부터 센다(어제 자동 병합은 세지 않는다)', async () => {
    for (const yesterday of [true, false]) {
      const h = setup('on');
      h.settings.set(KEY_MERGE_DAILY_CAP, '1');
      await toCiWait(h);
      const midnight = new Date(h.clock.now);
      midnight.setHours(0, 0, 0, 0);
      const done = h.sessions.insertIgnore({
        projectPath: 'acme/shop',
        issueNumber: 2,
        issueTitle: '이슈 2',
        issueUrl: '',
        defaultBranch: 'develop',
        state: 'DONE',
      })!;
      Object.assign(done, {
        mergeKind: 'auto',
        mergedAt: new Date(midnight.getTime() + (yesterday ? -1000 : 0)),
        mergeSha: 'e'.repeat(40),
      });
      h.sessions.update(done);
      h.agent.reviewScript.push(clean());
      await passCi(h);
      if (yesterday) {
        expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
      } else {
        expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['브레이크']) });
        expect(itemOf(h, 'brake').detail).toBe('오늘 자동 병합 1건(하루 상한 1건)');
      }
    }
  });

  test('결과를 모르는 오늘의 자동 병합 시도(병합 대기에 남은 세션)도 센다 — GitHub 이 늦게 병합할 수 있다(PR #33 리뷰)', async () => {
    for (const yesterday of [true, false]) {
      const h = setup('on');
      h.settings.set(KEY_MERGE_DAILY_CAP, '1');
      await toCiWait(h);
      const midnight = new Date(h.clock.now);
      midnight.setHours(0, 0, 0, 0);
      const other = h.sessions.insertIgnore({
        projectPath: 'acme/shop',
        issueNumber: 2,
        issueTitle: '이슈 2',
        issueUrl: '',
        defaultBranch: 'develop',
        state: 'MERGE_WAIT',
      })!;
      Object.assign(other, {
        mergeAttemptKind: 'auto',
        mergeAttemptSha: 'e'.repeat(40),
        mergeAttemptAt: new Date(midnight.getTime() + (yesterday ? -1000 : 0)),
      });
      h.sessions.update(other);
      h.agent.reviewScript.push(clean());
      await passCi(h);
      if (yesterday) {
        expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
      } else {
        expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['브레이크']) });
        expect(itemOf(h, 'brake').detail).toBe('오늘 자동 병합 1건(하루 상한 1건)');
      }
    }
  });

  test('상한 0 이면 자동 병합하지 않는다', async () => {
    const h = setup('on');
    h.settings.set(KEY_MERGE_DAILY_CAP, '0');
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['브레이크']) });
  });
});

describe('자동 병합: 재기동과 옛 행', () => {
  function merging(h: Harness, kind: 'auto' | null): void {
    const s = h.session(1);
    Object.assign(s, { state: 'MERGING', mergeAttemptSha: SHA1, mergeAttemptAt: new Date(h.clock.now), mergeAttemptKind: kind });
    h.sessions.update(s);
  }

  test('자동 병합 중(MERGING)에 끊겼으면 병합 대기로 — 그 head 로 병합돼 있으면 다음 확인이 자동 병합으로 적는다', async () => {
    const h = setup('on');
    await toCiWait(h);
    merging(h, 'auto');
    await h.service.start();
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_MERGE_UNKNOWN, mergeAttemptKind: 'auto' });
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(h.automation.mergePaused()).toEqual([]);
    expect(lastSent(h)).toStartWith('[이슈] 완료 acme/shop#1 자동 병합 → develop');
  });

  test('자동 병합 중에 끊겼고 병합되지 않았으면 병합 대기에 남는다 — CI 가 다시 통과해도 다시 리뷰·자동 병합하지 않는다', async () => {
    const h = setup('on');
    await toCiWait(h);
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS')] });
    merging(h, 'auto');
    await h.service.start();
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: REASON_MERGE_UNKNOWN });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).state).toBe('MERGE_WAIT');
    expect(h.agent.reviewRequests).toHaveLength(0);
    expect(h.github.merges).toEqual([]);
  });

  test('옛 행(merge_attempt_kind 가 NULL)의 시도는 사람의 버튼으로 읽는다', async () => {
    const h = setup('on');
    await toCiWait(h);
    merging(h, null);
    await h.service.start();
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'human_button' });
  });
});

describe('봇이 부르지 않은 병합(CI 확인 중)', () => {
  test('on 이면 이 저장소의 자동 병합을 멈추고, observe·off 면 멈추지 않는다', async () => {
    for (const mode of ['on', 'observe', 'off'] as const) {
      const h = setup(mode);
      await toCiWait(h);
      h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
      await check(h);
      expect([mode, h.session(1).state, h.session(1).mergeKind]).toEqual([mode, 'DONE', 'unexpected']);
      expect([mode, h.automation.mergePaused().length]).toEqual([mode, mode === 'on' ? 1 : 0]);
      expect([mode, lastSent(h).includes('⚠️ 이 저장소의 자동 병합을 멈췄습니다')]).toEqual([mode, mode === 'on']);
    }
  });

  test('이미 멈춘 저장소면 항목을 더하지 않고 멈춰 있다고 알린다', async () => {
    const h = setup('on');
    h.automation.pauseMerge('acme/shop', '손으로 멈춤', new Date(h.clock.now));
    await toCiWait(h);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await check(h);
    expect(h.automation.mergePaused()).toMatchObject([{ reason: '손으로 멈춤' }]);
    expect(lastSent(h)).toContain('⚠️ 이 저장소의 자동 병합은 멈춰 있습니다(설정 → 이슈 자동화).');
  });

  test('끝맺다가 재기동으로 끊긴 세션(재진입)은 다시 멈추지 않는다', async () => {
    const h = setup('on');
    await toCiWait(h);
    const s = h.session(1);
    Object.assign(s, { state: 'MERGING', mergedAt: new Date(h.clock.now), mergeSha: 'e'.repeat(40), mergeKind: 'unexpected' });
    h.sessions.update(s);
    h.github.setPr(1, { state: 'MERGED', merged: true, mergeCommitSha: 'e'.repeat(40) });
    await h.service.start();
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'unexpected' });
    expect(h.automation.mergePaused()).toEqual([]);
  });

  test('멈춘 저장소는 관문의 브레이크에 걸린다', async () => {
    const h = setup('on');
    h.automation.pauseMerge('ACME/shop/', '예상하지 못한 병합', new Date(h.clock.now));
    await reviewAndGate(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', waitReason: reasonGateHeld(['브레이크']) });
    expect(itemOf(h, 'brake').detail).toBe('이 저장소의 자동 병합이 멈춤');
  });
});

describe('자동 병합 관문: 항목', () => {
  test('CI 없이 검사 명령으로 통과한 PR 은 체크가 없으면 지나고, 체크가 생겼으면 보류', async () => {
    for (const appeared of [false, true]) {
      const h = setup('on');
      h.verifier.command = 'npm test';
      await toCiWait(h);
      h.agent.reviewScript.push(appeared ? cleanAfter(() => h.github.setPr(1, { checks: [ciRun('build', null)] })) : clean());
      await check(h);
      h.clock.now += 3 * 60_000; // 2분 유예 지남
      await check(h);
      if (appeared) {
        expect(h.session(1)).toMatchObject({
          state: 'MERGE_WAIT',
          ciState: 'local_success',
          waitReason: reasonGateHeld(['CI 통과'], true),
        });
        expect(itemOf(h, 'ci').detail).toBe('검사 명령 통과 뒤 체크가 생김(도는 중: build)');
      } else {
        expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto', ciState: 'local_success' });
        expect(itemOf(h, 'ci').detail).toBe('검사 명령 통과(CI 없음)');
      }
    }
  });

  test('리뷰: 관문을 지켜보면 low 리뷰에 시험 파일이 섞일 때 medium 으로 리뷰한다(off 면 그대로 low)', async () => {
    const h = setup('on');
    h.git.rangeFiles = ['A.java', 'test/ATest.java'];
    await reviewAndGate(h);
    expect(h.agent.reviewRequests[0]!.level).toBe('medium');
    expect(h.reviews.listFor(1)[0]).toMatchObject({ level: 'medium', why: '시험 파일 1개가 있어 medium 으로(자동 병합 관문)' });
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(itemOf(h, 'review').detail).toBe('code-review/medium · 거부 0');

    const off = setup('off');
    off.git.rangeFiles = ['A.java', 'test/ATest.java'];
    await reviewAndGate(off);
    expect(off.agent.reviewRequests[0]!.level).toBe('low');
  });

  test('리뷰: 거부가 있는 통과·내장 리뷰어의 통과는 보류', async () => {
    const h = setup('on');
    await reviewAndGate(h, null, { denials: 2 });
    expect(h.session(1).waitReason).toBe(reasonGateHeld(['리뷰 통과']));
    expect(itemOf(h, 'review').detail).toBe('거부 2건이 있는 통과');

    const h2 = setup('on');
    await reviewAndGate(h2, null, { engine: 'builtin' });
    expect(h2.session(1).waitReason).toBe(reasonGateHeld(['리뷰 통과']));
    expect(itemOf(h2, 'review').detail).toBe('내장 리뷰어의 통과');
  });

  test('리뷰: 거부가 아닌 도구 오류(돌았다가 실패한 명령)는 관문을 막지 않는다 — 덧붙임에만 남는다', async () => {
    // 실제 GitHub 실측(2026-12-07): low /code-review 의 pathspec 오류를 거부로 세어 늘 보류했다
    const h = setup('on');
    await reviewAndGate(h, null, { toolErrors: 1 });
    expect(h.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(itemOf(h, 'review')).toMatchObject({ ok: true, detail: 'code-review/low · 거부 0' });
    expect(h.reviews.listFor(1)[0]).toMatchObject({ denials: 0, why: '도구 오류 1건' });
  });

  test('위험 규칙: 이진·서브모듈·한 줄짜리 큰 파일·줄 수 상한·사용자 위험 경로·범위를 읽지 못함', async () => {
    const cases: { name: string; prep: (h: Harness) => void; detail: string }[] = [
      {
        name: '이진',
        prep: (h) => {
          h.git.rangeFiles = ['logo.png'];
          h.git.shapeValue = { files: [file('logo.png', { added: 0, binary: true })], bytes: 120 };
        },
        detail: '이진 파일: logo.png',
      },
      {
        name: '서브모듈',
        prep: (h) => {
          h.git.rangeFiles = ['vendor/lib'];
          h.git.shapeValue = { files: [file('vendor/lib', { kind: 'gitlink' })], bytes: 120 };
        },
        detail: '서브모듈: vendor/lib',
      },
      {
        name: '한 줄 큰 파일',
        prep: (h) => {
          h.git.rangeFiles = ['A.min.js'];
          h.git.shapeValue = { files: [file('A.min.js')], bytes: 100_001 };
        },
        detail: 'diff 100001바이트(상한 100000바이트)',
      },
      {
        name: '줄 수',
        prep: (h) => {
          h.git.rangeLines = 600;
        },
        detail: '변경 600줄(상한 500줄)',
      },
      {
        name: '사용자 위험 경로',
        prep: (h) => {
          h.settings.set(KEY_RISK_PATHS, 'secrets/');
          h.git.rangeFiles = ['secrets/a.txt'];
        },
        detail: '위험 경로: secrets/a.txt',
      },
      {
        name: '읽지 못함',
        prep: (h) => void h.git.failing.set('rangeShape', new TypeError('x')),
        detail: '범위를 읽지 못함(TypeError)',
      },
    ];
    for (const c of cases) {
      const h = setup('on');
      c.prep(h);
      await reviewAndGate(h);
      expect([c.name, h.session(1).waitReason]).toEqual([c.name, reasonGateHeld(['위험 규칙'])]);
      expect([c.name, itemOf(h, 'risk').detail]).toEqual([c.name, c.detail]);
    }
  });

  test('대상: 배포 브랜치를 추측했으면 (추측), 개발 브랜치와 같거나 개발 브랜치를 정하지 않았으면 보류, 배포 브랜치 자동 병합을 허용하면 지난다', async () => {
    const guessed = setup('on', {}, [issue(1)], { devBranch: 'develop' });
    guessed.github.branchNames.set('acme/shop', ['develop', 'main']);
    await reviewAndGate(guessed);
    expect(guessed.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(itemOf(guessed, 'target').detail).toBe('개발 develop → 배포 main(추측)');

    const same = setup('on', {}, [issue(1)], { devBranch: 'develop' });
    await reviewAndGate(same);
    expect(same.session(1).waitReason).toBe(reasonGateHeld(['자동 병합 대상']));
    expect(itemOf(same, 'target').detail).toBe('개발 브랜치가 배포 브랜치(develop)와 같음');

    const unsaved = setup('on', {}, [issue(1)], {});
    unsaved.github.branchNames.set('acme/shop', ['develop', 'main']);
    await reviewAndGate(unsaved);
    expect(unsaved.session(1).waitReason).toBe(reasonGateHeld(['자동 병합 대상']));
    expect(itemOf(unsaved, 'target').detail).toBe('개발 브랜치를 프로젝트 설정에 정하세요');

    const deploy = setup('on', {}, [issue(1)], { autoMergeDeploy: true });
    await reviewAndGate(deploy);
    expect(deploy.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });
    expect(itemOf(deploy, 'target').detail).toBe('개발 develop → 배포 develop(추측) · 배포 브랜치 자동 병합 허용');
  });

  test('대상: 이슈가 닫혔거나 읽지 못하면 보류', async () => {
    const closed = setup('on');
    await reviewAndGate(closed, () => {
      closed.github.issues.set('acme/shop', [issue(1, { state: 'closed' })]);
    });
    expect(closed.session(1).waitReason).toBe(reasonGateHeld(['자동 병합 대상']));
    expect(itemOf(closed, 'target').detail).toBe('이슈가 닫힘');

    const failed = setup('on');
    await reviewAndGate(failed, () => void failed.github.failing.set('issue', new RangeError('down')));
    expect(failed.session(1).waitReason).toBe(reasonGateHeld(['자동 병합 대상']));
    expect(itemOf(failed, 'target').detail).toBe('이슈를 읽지 못함(RangeError)');
  });

  test('대상: 정책 시각이 PR 을 올리기 전이면 지나고, 뒤거나 읽지 못하면 보류', async () => {
    const before = setup('on');
    before.settings.set(KEY_MERGE_POLICY_AT, String(before.clock.now - 60_000));
    await reviewAndGate(before);
    expect(before.session(1)).toMatchObject({ state: 'DONE', mergeKind: 'auto' });

    const broken = setup('on');
    broken.settings.set(KEY_MERGE_POLICY_AT, 'abc');
    await reviewAndGate(broken);
    expect(broken.session(1).waitReason).toBe(reasonGateHeld(['자동 병합 대상']));
    expect(itemOf(broken, 'target').detail).toBe('자동 병합 정책 시각을 읽지 못함');

    const after = setup('on');
    await reviewAndGate(after, () => after.automation.touchPolicy(new Date(after.clock.now)));
    expect(itemOf(after, 'target').detail).toBe('PR 을 올린 뒤 자동 병합 설정이 바뀜');
  });

  test('대상: hotfix 는 보류', async () => {
    const h = setup('on');
    h.agent.script.push(result(DESIGN.replace('fix 로그인 오류 수정', 'hotfix 로그인 오류 수정')));
    await h.service.scan();
    await h.settle();
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.injectReply('진행', 1);
    await h.settle();
    h.service.injectReply('진행', 1);
    await h.settle();
    expect(h.session(1)).toMatchObject({ state: 'CI_WAIT', workType: 'hotfix', baseBranch: 'main' });
    h.agent.reviewScript.push(clean());
    await passCi(h);
    expect(h.session(1).waitReason).toBe(reasonGateHeld(['자동 병합 대상']));
    expect(itemOf(h, 'target').detail).toBe('세션 기준(main)이 지금 개발 브랜치(develop)와 다름 · hotfix 작업');
  });
});

describe('병합 대기의 관문 까닭', () => {
  test('통과 계열이다 — CI 가 늦게 실패하면 다시 알리고, 다시 통과하면 관문 까닭으로 돌아온다(다시 평가하지 않는다)', async () => {
    const h = setup('observe');
    await reviewAndGate(h);
    expect(h.session(1).waitReason).toBe(REASON_OBSERVE_WOULD_MERGE);
    const gate = h.session(1).mergeGate;
    const waits = h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT').length;
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('late', 'FAILURE')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({ state: 'MERGE_WAIT', ciState: 'failure', waitReason: 'CI 결과가 바뀌었습니다 — 실패: late' });
    const again = h.sent.filter((m) => m.wait?.state === 'MERGE_WAIT');
    expect(again).toHaveLength(waits + 1);
    expect(again.at(-1)!.text).not.toContain('자동 병합 관문'); // 실패로 바뀐 알림에 「자동이었다면 병합」을 싣지 않는다
    h.github.setPr(1, { checks: [ciRun('test', 'SUCCESS'), ciRun('late', 'SUCCESS')] });
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1)).toMatchObject({
      state: 'MERGE_WAIT',
      ciState: 'success',
      waitReason: REASON_OBSERVE_WOULD_MERGE,
      mergeGate: gate,
    });
    expect(h.agent.reviewRequests).toHaveLength(1);
    // 같은 통과가 이어지면 그대로 둔다
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).waitReason).toBe(REASON_OBSERVE_WOULD_MERGE);
  });

  test('보류로 알린 까닭(on)도 통과가 이어지면 그대로 둔다', async () => {
    const h = setup('on');
    h.git.rangeFiles = ['package.json'];
    await reviewAndGate(h);
    expect(h.session(1).waitReason).toBe(reasonGateHeld(['위험 규칙']));
    h.clock.now += 11 * 60_000;
    await check(h);
    expect(h.session(1).waitReason).toBe(reasonGateHeld(['위험 규칙']));
    expect(h.github.merges).toEqual([]);
  });
});
