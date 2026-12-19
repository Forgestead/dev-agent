import { afterEach, describe, expect, test } from 'bun:test';

import type { RunRequest, RunResult } from '../src/agent/coding-agent.ts';
import type { IssueSession } from '../src/issue/session.ts';
import { abortStateLabel } from '../src/issue/texts.ts';
import { DESIGN, type Harness, harness, issue, result, SUMMARY } from './support/issue-harness.ts';

/**
 * TC-037(T-039): 메신저 `이슈 중단`·화면의 중단이 대기열(NEW·PREPARING·READY) 세션도 멈춘다.
 * Java `AbortQueuedSessionTest` 를 옮긴 것이다(테스트마다 원래 메서드 이름을 주석으로 단다). 동시 처리 2.
 *
 * Java 는 스레드·래치로 겹침을 만들었다. 여기는 단일 스레드라 겹침이 `await` 지점에서만 생기므로,
 * 가짜 에이전트의 Promise 를 밖에서 풀어 주거나(문) 가짜의 호출 안에서 중단을 끼워 넣어 같은 순서를 만든다.
 * 선분석은 private 이라 직접 부르지 못한다 — 자리를 확인 대기 2건으로 채우고 스캔해서 선분석이 걸리게 한다.
 */

let open: Harness[] = [];

function setup(env: Record<string, string> = {}): Harness {
  const h = harness({ projects: ['acme/shop', 'acme/api'], env: { ISSUE_CONCURRENCY: '2', ...env } });
  h.github.add('acme/shop');
  h.github.add('acme/api');
  open.push(h);
  return h;
}

/** 선분석이 켜진 틀. */
function setupPrefetch(): Harness {
  return setup({ ISSUE_PREFETCH: 'true' });
}

afterEach(() => {
  for (const h of open) {
    h.close();
  }
  open = [];
});

// ---------------------------------------------------------------- 도우미

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 뒤에서 도는 알림 전송이 끝나게 한 박자 쉰다(`h.settle()` 은 작업 줄이 빌 때까지 기다리므로 줄을 붙잡아 둔 시험에서는 못 쓴다). */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function ref(s: Pick<IssueSession, 'projectPath' | 'issueNumber'>): string {
  return `${s.projectPath}#${s.issueNumber}`;
}

/** 세션을 그 상태로 바로 넣는다(GitHub 에도 같은 번호의 이슈를 둔다 — 분석·다시 시작이 조회한다). */
function add(h: Harness, projectPath: string, number: number, state: string, agentSessionId: string | null = null): IssueSession {
  const made = issue(number, { webUrl: `https://github.com/${projectPath}/issues/${number}` });
  h.github.issues.set(projectPath, [...(h.github.issues.get(projectPath) ?? []), made]);
  const s = h.sessions.insertIgnore({
    projectPath,
    issueNumber: number,
    issueTitle: made.title,
    issueUrl: made.webUrl,
    defaultBranch: 'develop',
    state,
  });
  if (s === null) {
    throw new Error(`세션 ${projectPath}#${number} 을 넣지 못했다`);
  }
  if (agentSessionId !== null) {
    s.claudeSessionId = agentSessionId;
    h.sessions.update(s);
  }
  return s;
}

/** 상태 전이만(`A → B`). */
function states(h: Harness, sessionId: number): string[] {
  return h
    .eventsOf(sessionId)
    .filter((e) => e.kind === 'STATE')
    .map((e) => e.message ?? '');
}

function cleanups(h: Harness, s: Pick<IssueSession, 'projectPath' | 'issueNumber'>): number {
  return h.git.calls.filter((c) => c === `cleanup ${ref(s)}`).length;
}

function sentWith(h: Harness, part: string): string[] {
  return h.sent.map((m) => m.text).filter((text) => text.includes(part));
}

/**
 * 중단 요청이 돌아온 시점에 이미 ABORTED 이고(작업 줄을 거치지 않았다), 전이 이벤트·작업트리 정리·중단 알림이 한 번씩 있었다.
 * 중단 요청 바로 다음에 부른다.
 */
async function expectAbortedWithNotice(h: Harness, s: IssueSession, from: string): Promise<void> {
  expect(h.session(s.id).state).toBe('ABORTED');
  const transition = h.eventsOf(s.id).find((e) => e.kind === 'STATE' && e.message === `${from} → ABORTED`);
  expect(transition).toBeDefined();
  expect(h.events.event(transition!.id)?.detail).toBe('ABORTED');
  expect(cleanups(h, s)).toBe(1);
  await tick(); // 알림 전송은 뒤에서 순서대로 나간다
  expect(sentWith(h, `중단됨 ${ref(s)}`)).toHaveLength(1);
  expect(sentWith(h, `다시 시작: 이슈 ${ref(s)}`)).toHaveLength(1);
}

/** 가짜 에이전트의 kill 에 끼어든다(원래 동작은 그대로 — 기록하고, `killable` 이면 true). */
function onKill(h: Harness, hook: (sessionId: string) => void): void {
  const kill = h.agent.kill.bind(h.agent);
  h.agent.kill = (sessionId) => {
    const killed = kill(sessionId);
    hook(sessionId);
    return killed;
  };
}

/** 확인 대기 2건으로 자리를 다 채운다 — 그 뒤의 NEW 는 분석이 아니라 선분석으로 간다. */
function fillSlots(h: Harness): void {
  add(h, 'acme/shop', 901, 'DESIGN_WAIT', 'filler-901');
  add(h, 'acme/shop', 902, 'DESIGN_WAIT', 'filler-902');
}

/** 에이전트 실행에서 멈춰 있는 선분석. */
interface PreRun {
  session: IssueSession;
  /** 선분석의 에이전트 실행이 시작되면 풀린다. */
  started: Promise<RunRequest>;
  /** 선분석의 에이전트 세션 id(시작된 뒤에 채워진다). */
  agentSessionId: string;
  /** 멈춰 있던 에이전트 실행이 늦게 성공으로 끝난다. */
  finishSuccessfully(): void;
}

/**
 * NEW 세션을 넣고, 에이전트 실행이 `finishSuccessfully` 까지 멈춰 있게 건다. 선분석을 거는 것(스캔)은 부르는 쪽이 한다.
 * `failOnKill`: kill 이 오면 프로세스가 죽어 에이전트 실행이 예외로 돌아온다.
 */
function prepareRun(h: Harness, number: number, options: { failOnKill?: boolean } = {}): PreRun {
  const session = add(h, 'acme/shop', number, 'NEW');
  const gate = deferred<RunResult>();
  const started = deferred<RunRequest>();
  const run: PreRun = {
    session,
    started: started.promise,
    agentSessionId: '',
    finishSuccessfully: () => gate.resolve(result(DESIGN)),
  };
  h.agent.script.push((request) => {
    run.agentSessionId = request.sessionId;
    h.agent.killable.add(request.sessionId); // 프로세스가 떠 있다 — kill 이 닿는다
    started.resolve(request);
    return gate.promise;
  });
  if (options.failOnKill === true) {
    onKill(h, (sessionId) => {
      if (sessionId === run.agentSessionId) {
        gate.reject(new Error('claude 프로세스 종료됨'));
      }
    });
  }
  return run;
}

/** 선분석을 걸어 에이전트 실행 중(PREPARING)에서 멈춘 상태를 만든다. */
async function startPreAnalysis(h: Harness, number: number, options: { failOnKill?: boolean } = {}): Promise<PreRun> {
  fillSlots(h);
  const run = prepareRun(h, number, options);
  await h.service.scan(); // 자리가 다 차 있으니 선분석이 걸린다
  await run.started;
  expect(run.agentSessionId).not.toBe('');
  const s = h.session(run.session.id);
  expect(s.state).toBe('PREPARING');
  expect(s.claudeSessionId).toBe(run.agentSessionId);
  return run;
}

/**
 * 남은 중단 표시가 없다. 표시(`#abortRequested`)는 밖에서 볼 수 없으므로 표시가 막는 것으로 확인한다:
 * 같은 세션을 다시 시작하면 선분석이 정상으로 끝나 READY 가 된다(표시가 남아 있으면 「중단 요청됨」으로 멈춰 PREPARING 에 남는다).
 */
async function expectNoAbortMark(h: Harness, s: IssueSession): Promise<void> {
  h.agent.script.push(result(DESIGN));
  expect(await h.service.command(ref(s))).toContain('큐에 넣었습니다');
  await h.settle();
  expect(h.session(s.id).state).toBe('READY');
  expect(states(h, s.id)).toEqual(['ABORTED → NEW', 'NEW → PREPARING', 'PREPARING → READY']);
}

/**
 * 동시 처리 2건을 모두 수정 중(에이전트 실행에서 멈춤)으로 만들어 작업 줄의 자리를 다 붙잡는다.
 * `release` 가 두 실행을 끝내고 줄이 빌 때까지 기다린다.
 */
async function occupyWorkers(h: Harness, numbers: readonly [number, number]): Promise<{ ids: number[]; release(): Promise<void> }> {
  h.github.issues.set(
    'acme/shop',
    numbers.map((n) => issue(n)),
  );
  h.agent.script.push(result(DESIGN), result(DESIGN));
  await h.service.scan();
  await h.settle();
  const working = numbers.map((n) => h.sessions.findByIssue('acme/shop', n)!);
  expect(working.map((s) => s.state)).toEqual(['DESIGN_WAIT', 'DESIGN_WAIT']);

  h.verifier.on = false;
  const gates = working.map(() => deferred<RunResult>());
  const started = working.map(() => deferred<void>());
  gates.forEach((gate, i) => {
    h.agent.script.push(() => {
      started[i]!.resolve();
      return gate.promise;
    });
  });
  for (const s of working) {
    h.service.injectReply('진행', s.id);
  }
  await Promise.all(started.map((d) => d.promise));
  const ids = working.map((s) => s.id);
  expect(h.service.busySessionIds().sort()).toEqual(ids); // 자리 2개가 모두 붙잡혔다
  expect(ids.map((id) => h.session(id).state)).toEqual(['FIXING', 'FIXING']);
  return {
    ids,
    release: async () => {
      for (const gate of gates) {
        gate.resolve(result(SUMMARY));
      }
      await h.settle();
    },
  };
}

// ---------------------------------------------------------------- TC-037

describe('대기열 세션 중단 (TC-037)', () => {
  // tc037_1_singleNewSessionIsAbortedByCommand
  test('TC-037-1: 하나뿐인 NEW 세션은 `중단` 명령으로 바로 중단된다', async () => {
    const h = setup();
    const s = add(h, 'acme/shop', 1, 'NEW');

    const out = await h.service.command('중단');

    expect(out).toContain('중단 요청을 접수');
    await expectAbortedWithNotice(h, s, 'NEW');
    expect(h.session(s.id).lastError).toBe('사용자 요청');
    expect(h.agent.killed).toEqual([]);
  });

  // tc037_2_singleReadySessionIsAbortedByCommand
  test('TC-037-2: 하나뿐인 READY 세션은 `중단` 명령으로 바로 중단된다', async () => {
    const h = setup();
    const s = add(h, 'acme/shop', 2, 'READY');

    await h.service.command('중단');

    await expectAbortedWithNotice(h, s, 'READY');
  });

  // tc037_3_preparingAbortKillsPreAnalysisAndLateResultDoesNotOverwrite
  test('TC-037-3: 선분석 중 중단은 선분석 프로세스를 끝내고, 늦게 온 결과가 상태를 덮지 않는다', async () => {
    const h = setupPrefetch();
    const run = await startPreAnalysis(h, 3);
    const id = run.session.id;

    await h.service.command('중단 acme/shop#3');

    expect(h.agent.killed).toEqual([run.agentSessionId]);
    expect(h.session(id).state).toBe('ABORTED');
    run.finishSuccessfully(); // 프로세스가 이미 끝난 뒤 늦게 성공 결과가 도착
    await h.settle();

    expect(h.session(id).state).toBe('ABORTED'); // READY 로 덮이지 않는다
    expect(states(h, id)).toContain('PREPARING → ABORTED');
    expect(states(h, id)).not.toContain('PREPARING → READY');
    expect(sentWith(h, '선분석 완료')).toEqual([]);
    expect(sentWith(h, '실패')).toEqual([]);
    expect(cleanups(h, run.session)).toBe(2); // 즉시 중단 1회 + 늦게 끝난 선분석의 잔여 정리 1회
  });

  // tc037_3_preparingAbortWhenKillStopsProcessDoesNotFailOrNotify
  test('TC-037-3: 선분석 중 중단으로 프로세스가 죽어도 실패로 처리하거나 실패를 알리지 않는다', async () => {
    const h = setupPrefetch();
    const run = await startPreAnalysis(h, 4, { failOnKill: true });
    const id = run.session.id;

    await h.service.command('중단 #4');
    await h.settle();

    expect(h.session(id).state).toBe('ABORTED');
    expect(h.agent.killed).toEqual([run.agentSessionId]);
    expect(sentWith(h, '실패')).toEqual([]);
    expect(sentWith(h, '중단됨')).toHaveLength(1);
    expect(states(h, id).filter((t) => t.includes('FAILED'))).toEqual([]);
    expect(h.alerts).toEqual([]);
  });

  // tc037_4_workingPlusNewWithoutArgAbortsNothingAndListsBoth
  test('TC-037-4: 작업 중 1건 + NEW 1건에서 대상 없는 `중단` 은 아무것도 멈추지 않고 둘을 나열한다', async () => {
    const h = setup();
    const working = add(h, 'acme/shop', 5, 'FIXING', 'claude-5');
    const queued = add(h, 'acme/api', 6, 'NEW');

    const out = await h.service.command('중단');
    await h.settle();

    expect(out).toContain('지정');
    expect(out).toContain('acme/shop#5 (수정 중)');
    expect(out).toContain('acme/api#6 (대기열)');
    expect(h.session(working.id).state).toBe('FIXING');
    expect(h.session(queued.id).state).toBe('NEW');
    expect(h.agent.killed).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  // tc037_5_abortWithRefTargetsOnlyTheNewSession
  test('TC-037-5: 대상을 붙인 `중단` 은 그 NEW 세션만 멈춘다', async () => {
    const h = setup();
    const working = add(h, 'acme/shop', 5, 'FIXING', 'claude-5');
    const queued = add(h, 'acme/api', 6, 'NEW');

    await h.service.command('중단 api#6');

    await expectAbortedWithNotice(h, queued, 'NEW');
    expect(h.session(working.id).state).toBe('FIXING');
    expect(h.agent.killed).toEqual([]);
  });

  // tc037_6_newSessionIsAbortedImmediatelyEvenWhenAllWorkersAreBusy
  test('TC-037-6: 작업 줄의 자리가 모두 붙잡혀 있어도 NEW 세션은 바로 중단된다', async () => {
    const h = setup();
    const busy = await occupyWorkers(h, [11, 12]);
    const queued = add(h, 'acme/api', 13, 'NEW');
    try {
      await h.service.command('중단 api#13');

      await expectAbortedWithNotice(h, queued, 'NEW'); // 작업이 끝나기 전에 이미 ABORTED
      expect(h.service.busySessionIds().sort()).toEqual(busy.ids);
      expect(busy.ids.map((id) => h.session(id).state)).toEqual(['FIXING', 'FIXING']);
    } finally {
      await busy.release();
    }
  });

  // tc037_7_dashboardAbortSessionUsesTheSameQueuedPath
  test('TC-037-7: 화면의 중단(abortSession)도 같은 대기열 경로를 탄다', async () => {
    const h = setup();
    const s = add(h, 'acme/shop', 7, 'NEW');

    const out = await h.service.abortSession(s.id);

    expect(out).toContain('중단 요청을 접수했습니다.');
    await expectAbortedWithNotice(h, s, 'NEW');
  });

  // tc037_8_abortedQueuedSessionRestartsAsNewAndIsNotAbortTargetAnymore
  test('TC-037-8: 중단된 대기열 세션은 다시 시작하면 NEW 가 되고, 중단된 채로는 중단 대상이 아니다', async () => {
    const h = setup();
    const s = add(h, 'acme/shop', 8, 'NEW');
    await h.service.command('중단');
    expect(h.session(s.id).state).toBe('ABORTED');
    expect(h.sessions.findAbortable()).toEqual([]);
    h.usage.limited = true; // 다시 시작한 직후 NEW 를 집어 가지 않게(시작 보류)

    const out = await h.service.command('acme/shop#8');
    await h.settle();

    expect(out).toContain('큐에 넣었습니다');
    expect(h.session(s.id).state).toBe('NEW');
    expect(h.sessions.findAbortable()).toHaveLength(1);
  });

  // tc037_9_onlyFinishedSessionsMeansNothingToAbort
  test('TC-037-9: 끝난 세션뿐이면 중단할 것이 없다', async () => {
    const h = setup();
    add(h, 'acme/shop', 9, 'DONE');
    add(h, 'acme/shop', 10, 'ABORTED');

    const out = await h.service.command('중단');
    await h.settle();

    expect(out).toBe('진행 중인 이슈가 없습니다.');
    expect(h.agent.killed).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  // tc037_10_singleWorkingSessionKeepsKillAndWorkerAbort
  test('TC-037-10: 작업 중인 세션 하나는 예전대로 프로세스를 끝내고 작업 줄에서 중단한다', async () => {
    const h = setup();
    const s = add(h, 'acme/shop', 14, 'FIXING', 'claude-14');
    h.agent.killable.add('claude-14');

    const out = await h.service.command('중단');

    expect(out).toContain('실행 중이던 작업을 종료합니다');
    expect(h.agent.killed).toEqual(['claude-14']);
    await h.settle(); // 작업 줄의 중단이 상태를 바꾼다
    expect(h.session(s.id).state).toBe('ABORTED');
    expect(states(h, s.id)).toContain('FIXING → ABORTED');
  });

  // tc037_queueStateLabelsAreHumanReadable
  test('TC-037: 대기열 상태를 사람이 읽는 말로 보여 준다', () => {
    expect(abortStateLabel('NEW')).toBe('대기열');
    expect(abortStateLabel('PREPARING')).toBe('선분석 중');
    expect(abortStateLabel('READY')).toBe('선분석 완료');
    expect(abortStateLabel('DESIGN_WAIT').trim()).not.toBe('');
  });
});

// ---------------------------------------------------------------- 재작업 R4·R5 겹침 시험 (T-039 반려 R1~R5)

describe('대기열 세션 중단: 선분석과 겹칠 때 (TC-037 R4·R5)', () => {
  // tc037_r4a_abortWhileApplyingWorkTypeKeepsAbortedAndNeverReady
  test('R4 ㉠: 분석 결과가 나온 뒤 작업 유형을 정하는 도중에 중단 → ABORTED 유지, READY·「선분석 완료」 없음', async () => {
    const h = setupPrefetch();
    const run = await startPreAnalysis(h, 21);
    const id = run.session.id;
    const branchName = h.git.branchName.bind(h.git);
    let abort: Promise<string> | null = null;
    h.git.branchName = (workType, issueNumber) => {
      if (abort === null) {
        // 작업 유형을 정하는 한가운데(브랜치 이름을 만드는 시점)에서 중단이 끼어든다 — 상태 바꾸기까지는 이 호출 안에서 끝난다
        abort = h.service.command('중단 #21');
        expect(h.session(id).state).toBe('ABORTED');
      }
      return branchName(workType, issueNumber);
    };

    run.finishSuccessfully();
    await h.settle();

    expect(abort).not.toBeNull();
    expect(await abort!).toContain('중단 요청을 접수');
    expect(h.session(id).state).toBe('ABORTED');
    expect(states(h, id)).not.toContain('PREPARING → READY');
    expect(sentWith(h, '선분석 완료')).toEqual([]);
    expect(sentWith(h, '실패')).toEqual([]);
    await expectNoAbortMark(h, run.session); // 남은 중단 표시가 없어야 한다
  });

  // tc037_r4b_abortRetriesWhenPrefetchClaimsNewBetweenReadAndClaim
  test('R4 ㉡: 중단이 NEW 로 읽은 직후 선분석이 NEW→PREPARING 을 선점해도 줄을 기다리지 않고 ABORTED', async () => {
    const h = setup();
    const busy = await occupyWorkers(h, [31, 32]);
    const queued = add(h, 'acme/api', 33, 'NEW');
    const find = h.sessions.find.bind(h.sessions);
    let flip = true;
    h.sessions.find = (id) => {
      const read = find(id);
      if (id === queued.id && flip) {
        flip = false;
        expect(h.sessions.claimState(id, 'NEW', 'PREPARING')).toBe(true); // 읽은 직후 선분석이 선점
      }
      return read;
    };
    try {
      await h.service.command('중단 api#33');

      expect(flip).toBe(false);
      expect(h.session(queued.id).state).toBe('ABORTED'); // 자리가 풀리기 전에 이미 ABORTED
      expect(h.service.busySessionIds().sort()).toEqual(busy.ids);
      expect(states(h, queued.id)).toEqual(['PREPARING → ABORTED']);
      expect(cleanups(h, queued)).toBe(1);
    } finally {
      await busy.release();
    }
  });

  // tc037_r4c_abortBeforeProcessSpawnKillsRightAfterSpawnAndLeavesNoMark
  test('R4 ㉢: 세션 id 저장 뒤·프로세스 생성 전에 온 중단 → 프로세스가 뜨자마자 끝내고 중단 표시가 남지 않는다', async () => {
    const h = setupPrefetch();
    fillSlots(h);
    const s = add(h, 'acme/shop', 41, 'NEW');
    let spawned = false;
    let killsAfterSpawn = 0;
    let agentSessionId = '';
    let abort: Promise<string> | null = null;
    onKill(h, () => {
      if (spawned) {
        killsAfterSpawn++;
      }
    });
    h.agent.script.push((request) => {
      agentSessionId = request.sessionId;
      expect(h.session(s.id).claudeSessionId).toBe(agentSessionId);
      abort = h.service.command('중단 #41'); // 세션 id 는 저장됐고 프로세스는 아직 없다 — 이때의 kill 은 닿지 않는다
      h.agent.killable.add(agentSessionId);
      spawned = true;
      request.listener?.('TEXT', '첫 활동', null); // 프로세스가 뜬 뒤 첫 스트림 이벤트
      if (killsAfterSpawn > 0) {
        throw new Error('claude 프로세스 종료됨');
      }
      return result(DESIGN);
    });

    await h.service.scan();
    await h.settle();

    expect(abort).not.toBeNull();
    await abort!;
    expect(killsAfterSpawn).toBe(1); // 뜨자마자 끝내야 한다
    expect(h.agent.killed).toEqual([agentSessionId, agentSessionId]); // 중단 시점(프로세스 없음, false) + 뜬 직후(종료)
    expect(h.session(s.id).state).toBe('ABORTED');
    expect(sentWith(h, '실패')).toEqual([]);
    expect(sentWith(h, '선분석 완료')).toEqual([]);
    await expectNoAbortMark(h, s); // 중단 표시에 id 가 남지 않아야 한다
  });

  // tc037_r5_nextPreAnalysisStartsRightAfterPreparingAbort
  test('R5: 선분석 중단으로 선분석이 끝나면 다음 NEW 의 선분석이 바로 걸린다', async () => {
    const h = setupPrefetch();
    fillSlots(h);
    const run = prepareRun(h, 53);
    const next = add(h, 'acme/shop', 54, 'NEW');
    h.agent.script.push(result(DESIGN)); // 54 의 선분석
    await h.service.scan(); // 53 선분석
    await run.started;

    await h.service.command('중단 acme/shop#53');
    expect(h.session(run.session.id).state).toBe('ABORTED');
    expect(h.session(next.id).state).toBe('NEW'); // 선분석 자리가 아직 53 에 붙잡혀 있다
    run.finishSuccessfully(); // 중단 호출이 끝난 뒤에야 선분석이 늦게 끝난다 — 이 시점의 후속은 선분석 종료 쪽 몫
    await h.settle();

    expect(states(h, next.id)).toContain('NEW → PREPARING');
  });
});
