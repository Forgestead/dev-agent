import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import type { OpenIssueList, StartIssueResult } from '../src/issue/agent-service.ts';
import { GitHubError, type Issue, type Project, type Repo } from '../src/issue/github-client.ts';
import { MAX_PROJECTS, REPO_FAILURE_CACHE_MS } from '../src/issue/projects.ts';
import { isActive, type IssueSession } from '../src/issue/session.ts';
import { DESIGN, type Harness, harness, issue, result } from './support/issue-harness.ts';

/**
 * 대상이 아닌 내 저장소의 이슈 목록 조회와 「시작 = 검사 → 대상 추가 → 시작」. Java `IssueStartTest`(TC-030)의 사례를 옮겼다.
 *
 * Java 는 가짜 HTTP 서버 + 진짜 GitHub 클라이언트를 쓰지만 여기서는 시험 틀의 가짜 GitHub(`FakeGitHub`)를 쓴다.
 * 그래서 요청 수는 `calls` 로 세고, 클라이언트가 맡는 일(PR 걸러 내기·토큰이 응답 글에 없는지)은 여기서 다시 보지 않는다
 * (`github-client.test.ts`·`issue-projects.test.ts` 가 진짜 클라이언트로 확인한다).
 */

let open: Harness[] = [];

/** 대상 프로젝트가 `targets` 인 시험 틀(기본: 대상 없음). */
function setup(targets: string[] = []): Harness {
  const h = harness({ projects: targets });
  open.push(h);
  return h;
}

afterEach(async () => {
  for (const h of open) {
    await h.settle(); // 뒤에 걸린 스캔·다음 건 시작이 닫힌 DB 를 건드리지 않게
    h.close();
  }
  open = [];
});

/**
 * 큐에 들어간 세션이 분석으로 넘어가지 않게 둔다(사용량 한도 동안은 새 세션을 시작하지 않는다).
 * Java 시험의 목 저장소가 다음 NEW 세션을 돌려주지 않아 세션이 NEW 에 머무는 것과 같은 효과다.
 */
function holdQueue(h: Harness): void {
  h.usage.limited = true;
}

function repo(path: string, archived = false): Repo {
  return {
    path,
    defaultBranch: 'main',
    isPrivate: true,
    archived,
    fork: false,
    updatedAt: '2026-11-20T01:02:03Z',
    webUrl: `https://github.com/${path}`,
  };
}

/** 내 저장소 목록(`GET /user/repos`)의 답. */
function ownRepos(h: Harness, ...repos: Repo[]): void {
  h.github.ownRepoList = { repos, truncated: false };
}

/** 라벨 없는 이슈(Java `issueJson(n, state, assoc, false, "")`). */
function plain(n: number, overrides: Partial<Issue> = {}): Issue {
  return issue(n, { title: `제목 ${n}`, labels: [], author: 'writer', ...overrides });
}

/** 이름이 `name` 인 가짜 GitHub 호출들. */
function calls(h: Harness, name: string): string[] {
  return h.github.calls.filter((c) => c.startsWith(`${name} `));
}

function allSessions(h: Harness): IssueSession[] {
  return h.sessions.recent(100);
}

function insert(h: Harness, path: string, number: number, state: string): IssueSession {
  const s = h.sessions.insertIgnore({
    projectPath: path,
    issueNumber: number,
    issueTitle: `제목 ${number}`,
    issueUrl: '',
    defaultBranch: 'main',
    state,
  });
  if (s === null) {
    throw new Error(`세션 ${path}#${number} 을 넣지 못했다`);
  }
  return s;
}

/** 목록 조회가 성공했는지 확인하고 성공 쪽 모양으로 좁힌다. */
function listed(res: OpenIssueList): Extract<OpenIssueList, { ok: true }> {
  if (!res.ok) {
    throw new Error(`목록 조회 실패: ${res.result}`);
  }
  return res;
}

/** 시작이 거부됐고 대상 목록이 `targets` 그대로다. */
function expectRejected(h: Harness, res: StartIssueResult, messagePart: string, targets: string[] = []): void {
  expect(res.ok).toBe(false);
  expect(res.added).toBe(false);
  expect(res.result).toContain(messagePart);
  expect(h.projects.projects()).toEqual(targets);
}

// ---------------------------------------------------------------- ① 이슈 목록

describe('이슈 목록(TC-030 ①)', () => {
  // Java: tc030_1_listTargetRepoHasTargetTrueAndBlockedMarkOnlyOnUntrustedIssue
  test('대상 저장소: target=true, 처리할 수 없는 이슈에만 blocked 를 단다', async () => {
    const h = setup(['me/mine']);
    // PR 은 클라이언트가 목록에서 뺀다(Java 사례의 3번) — 여기 가짜에는 이슈만 넣는다
    h.github.add('me/mine', [plain(1), plain(2, { authorAssociation: 'NONE' })], { defaultBranch: 'main' });

    const res = listed(await h.service.openIssueList('me/mine'));

    expect(res.target).toBe(true);
    expect(res.archived).toBe(false);
    expect(res.issues).toHaveLength(2);
    expect('blocked' in res.issues[0]!).toBe(false); // 처리할 수 있으면 넣지 않는다
    expect(res.issues[1]!.blocked).toContain('OWNER/MEMBER/COLLABORATOR');
  });

  // Java: tc030_1_listOwnRepoNotTargetWorksAndKeepsTargetListAndUsesRepoCache
  test('대상이 아닌 내 저장소: 조회되고, 대상 목록은 그대로이며, 저장소 목록은 캐시를 쓴다', async () => {
    const h = setup();
    ownRepos(h, repo('me/Other'));
    h.github.add('me/Other', [plain(5)]);

    const first = listed(await h.service.openIssueList('me/other')); // 대소문자 무시
    const second = await h.service.openIssueList('ME/OTHER');

    expect(first.target).toBe(false);
    expect(first.project).toBe('me/Other'); // 정규 경로
    expect(second.ok).toBe(true);
    expect(calls(h, 'ownRepos')).toHaveLength(1); // 목록 확인은 60초 캐시
    expect(h.projects.projects()).toEqual([]); // 조회만으로 대상이 늘지 않는다
    expect(calls(h, 'project')).toEqual([]); // 저장소 단건 조회(저장소 정보 기억) 없음
    expect(calls(h, 'recentOpenIssues')).toEqual(['recentOpenIssues me/Other 50', 'recentOpenIssues me/Other 50']);
  });

  // Java: tc030_1_listOtherPersonsRepoRejectedWithoutIssueLookup
  test('다른 사람의 저장소: 이슈를 조회하지 않고 거부한다', async () => {
    const h = setup();
    ownRepos(h, repo('me/mine'));

    const res = await h.service.openIssueList('someone/else');

    expect(res.ok).toBe(false);
    expect(res.ok ? '' : res.result).toContain('someone/else');
    expect(h.github.calls).toEqual(['ownRepos ']); // someone/else 로 나간 호출이 없다
  });

  // Java: tc030_1_listReportsRepoListFailureReasonWhenNoToken
  test('토큰이 없으면 목록을 못 읽는 이유를 알린다', async () => {
    const h = setup();
    h.github.hasToken = () => false;

    const res = await h.service.openIssueList('me/other');

    expect(res.ok).toBe(false);
    expect(res.ok ? '' : res.result).toContain('GITHUB_TOKEN');
    expect(h.github.calls).toEqual([]);
  });

  // Java: tc030_1_listArchivedFlagComesFromRepoList
  test('보관 여부는 내 저장소 목록에서 온다', async () => {
    const h = setup();
    ownRepos(h, repo('me/old', true));
    h.github.add('me/old', []);

    const res = listed(await h.service.openIssueList('me/old'));

    expect(res.archived).toBe(true);
    expect(res.issues).toEqual([]);
  });
});

// ---------------------------------------------------------------- ③ 시작: 정상

describe('이슈 시작(TC-030 ③)', () => {
  // Java: tc030_3_startOnNonTargetOwnRepoAddsTargetAndQueuesSession
  test('대상이 아닌 내 저장소: 대상에 추가하고 세션을 큐에 넣는다', async () => {
    const h = setup();
    holdQueue(h);
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5)]);

    const res = await h.service.startIssue('me/other', 5);

    expect(res.ok).toBe(true);
    expect(res.added).toBe(true);
    expect(res.ref).toBe('me/other#5');
    expect(res.result).toStartWith('me/other 를 대상 프로젝트에 추가했습니다. me/other#5 (제목 5) 를 큐에 넣었습니다.');
    expect(h.projects.projects()).toEqual(['me/other']);
    expect(allSessions(h)).toHaveLength(1);
    expect(h.sessions.findByIssue('me/other', 5)?.state).toBe('NEW');
    await h.settle();
    expect(h.sessions.findByIssue('me/other', 5)?.state).toBe('NEW'); // 추가 뒤에 걸린 스캔이 세션을 또 만들지 않았다
    expect(allSessions(h)).toHaveLength(1);
  });

  // ---- 실패: 대상 목록이 그대로여야 한다

  // Java: tc030_3_startRejectsArchivedRepoAndKeepsTargets
  test('보관된 저장소는 거부하고 대상 목록을 그대로 둔다', async () => {
    const h = setup(['me/keep']);
    ownRepos(h, repo('me/old', true));

    const res = await h.service.startIssue('me/old', 1);

    expectRejected(h, res, '보관', ['me/keep']);
    expect(h.github.calls).toEqual(['ownRepos ']); // me/old 로 나간 호출(저장소·이슈 조회)이 없다
  });

  // Java: tc030_3_startRejectsMissingIssue
  test('없는 이슈는 거부한다', async () => {
    const h = setup(['me/keep']);
    ownRepos(h, repo('me/other')); // 이슈를 넣지 않았다 → 가짜 GitHub 가 404

    expectRejected(h, await h.service.startIssue('me/other', 99), '이슈 조회 실패', ['me/keep']);
  });

  // Java: tc030_3_startRejectsClosedIssue
  test('닫힌 이슈는 거부한다', async () => {
    const h = setup();
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5, { state: 'closed' })]);

    expectRejected(h, await h.service.startIssue('me/other', 5), '닫힌');
  });

  // Java: tc030_3_startRejectsPullRequest
  test('풀 리퀘스트는 거부한다', async () => {
    const h = setup();
    ownRepos(h, repo('me/other'));
    // 진짜 클라이언트는 단건 조회의 답이 PR 이면 이 글로 던진다(github-client.ts 의 issue)
    h.github.failing.set('issue', new Error('me/other#5 는 이슈가 아니라 풀 리퀘스트입니다.'));

    expectRejected(h, await h.service.startIssue('me/other', 5), '풀 리퀘스트');
  });

  // Java: tc030_3_startRejectsUntrustedAuthor
  test('신뢰할 수 없는 작성자의 이슈는 거부한다', async () => {
    const h = setup();
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5, { authorAssociation: 'NONE' })]);

    expectRejected(h, await h.service.startIssue('me/other', 5), 'OWNER/MEMBER/COLLABORATOR');
  });

  // Java: tc030_3_startRejectsIssueWithActiveSession
  test('이미 진행 중인 세션이 있는 이슈는 거부한다', async () => {
    const h = setup();
    holdQueue(h);
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5)]);
    insert(h, 'me/other', 5, 'ANALYZING');

    expectRejected(h, await h.service.startIssue('me/other', 5), '이미 진행 중');
  });

  // Java: tc030_3_startRejectsOrganizationOwnedRepoEvenIfListSaysUser
  test('목록에는 있어도 저장소 조회가 조직 소유라고 하면 거부한다', async () => {
    const h = setup();
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5)], { ownerType: 'Organization' });

    expectRejected(h, await h.service.startIssue('me/other', 5), '조직');
    expect(allSessions(h)).toEqual([]);
  });

  // Java: tc030_3_startRejectsWhenTargetLimitReached
  test('대상이 상한이면 거부한다', async () => {
    const full = Array.from({ length: MAX_PROJECTS }, (_, i) => `me/t${i}`);
    const h = setup(full);
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5)]);

    const res = await h.service.startIssue('me/other', 5);

    expectRejected(h, res, '최대 50', full);
    expect(h.projects.projects()).toHaveLength(MAX_PROJECTS);
    expect(allSessions(h)).toEqual([]);
  });

  // Java: tc030_3_startRejectsOtherPersonsRepoAndBadNumber
  test('다른 사람의 저장소·잘못된 번호·잘못된 경로는 GitHub 조회 없이 거부한다', async () => {
    const h = setup();
    ownRepos(h, repo('me/mine'));

    expectRejected(h, await h.service.startIssue('someone/else', 1), 'someone/else');
    expectRejected(h, await h.service.startIssue('me/mine', 0), '번호');
    expectRejected(h, await h.service.startIssue('not-a-path', 1), 'not-a-path');
    expect(calls(h, 'project')).toEqual([]);
    expect(calls(h, 'issue')).toEqual([]);
    expect(calls(h, 'recentOpenIssues')).toEqual([]);
  });

  // Java: tc030_3_startWithoutTokenFailsWithReasonAndKeepsTargets
  test('토큰이 없으면 이유를 알리고 대상 목록을 그대로 둔다', async () => {
    const h = setup(['me/keep']);
    h.github.hasToken = () => false;

    const res = await h.service.startIssue('me/other', 5);

    expectRejected(h, res, 'GITHUB_TOKEN', ['me/keep']);
    expect(h.github.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------- ④ 대상 저장소

describe('이슈 시작: 대상 저장소(TC-030 ④)', () => {
  // Java: tc030_4_startOnTargetRepoDoesNotAddAndRestartResetsFinishedSession
  test('대상 저장소는 추가하지 않고, 끝난 세션은 다시 시작하면 처음으로 되돌린다', async () => {
    const h = setup(['me/mine']);
    holdQueue(h);
    h.github.add('me/mine', [plain(7)]);

    const first = await h.service.startIssue('me/mine', 7);
    expect(first.ok).toBe(true);
    expect(first.added).toBe(false);
    expect(h.projects.projects()).toEqual(['me/mine']);
    expect(calls(h, 'ownRepos')).toEqual([]); // 대상이면 내 저장소 목록을 보지 않는다

    const s = h.sessions.findByIssue('me/mine', 7)!;
    h.sessions.update({ ...s, state: 'DONE', lastError: 'old' });
    const again = await h.service.startIssue('me/mine', 7);

    expect(again.ok).toBe(true);
    expect(again.added).toBe(false);
    const restarted = h.session(s.id);
    expect(restarted.state).toBe('NEW');
    expect(restarted.lastError).toBeNull();
    expect(allSessions(h)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- ⑤ 스캔과 겹쳐도 세션은 하나

describe('이슈 시작: 스캔과 겹칠 때(TC-030 ⑤·R3)', () => {
  // Java: tc030_5_scanAfterAddPicksSameIssueButSessionStaysSingle
  test('추가 뒤 스캔이 같은 이슈를 집어도 세션은 하나다', async () => {
    const h = setup();
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5, { labels: ['ai-fix'] })]);
    h.agent.script.push(result(DESIGN));

    const res = await h.service.startIssue('me/other', 5);
    expect(await h.service.scan()).toBe(0); // 추가 직후 걸린 스캔과 같은 일을 직접 한 번 더
    await h.settle();

    expect(res.ok).toBe(true);
    expect(calls(h, 'openIssues').length).toBeGreaterThanOrEqual(2); // 시작이 건 스캔 + 직접 부른 스캔
    expect(allSessions(h)).toHaveLength(1);
    expect(allSessions(h).filter(isActive)).toHaveLength(1);
    expect(h.agent.requests).toHaveLength(1); // 분석도 한 번만 돌았다
    expect(h.sessions.findByIssue('me/other', 5)?.state).toBe('DESIGN_WAIT');
  });

  // Java: tc030_r3_newSessionSneakedInBetweenAddAndStartIsOkAlreadyQueued
  test('추가와 시작 사이에 스캔이 먼저 큐에 넣었으면 「이미 큐에 있습니다」로 성공을 알린다', async () => {
    const h = setup();
    holdQueue(h);
    ownRepos(h, repo('me/other'));
    h.github.add('me/other', [plain(5)]);
    // ③의 세션 확인(없음) 뒤, ④ 추가가 저장소를 확인하는 사이에 스캔이 NEW 세션을 만든 상황
    const lookup = h.github.project.bind(h.github);
    let sneaked: IssueSession | null = null;
    h.github.project = async (path: string): Promise<Project> => {
      sneaked ??= insert(h, 'me/other', 5, 'NEW');
      return lookup(path);
    };

    const res = await h.service.startIssue('me/other', 5);

    expect(res.ok).toBe(true);
    expect(res.added).toBe(true);
    expect(res.result).toBe('me/other 를 대상 프로젝트에 추가했습니다. me/other#5 는 이미 큐에 있습니다.');
    // 세션을 새로 만들지 않았다: 끼어든 세션 하나뿐이고 「수동 시작」 기록도 없다
    expect(allSessions(h).map((s) => s.id)).toEqual([sneaked!.id]);
    expect(h.log(sneaked!.id)).toEqual([]);
    await h.settle();
    expect(h.session(sneaked!.id).state).toBe('NEW');
  });
});

// ---------------------------------------------------------------- R1: 끝난 세션 다시 시작은 조건부 쓰기

describe('이슈 시작: 끝난 세션 다시 시작(TC-030 R1)', () => {
  // Java: tc030_r1_restartRejectedWhenConditionalUpdateHitsNothing
  test('조건부 쓰기가 아무것도 바꾸지 못하면 거부하고 아무것도 지우지 않는다', async () => {
    const h = setup(['me/mine']);
    holdQueue(h);
    h.github.add('me/mine', [plain(7)]);
    const s = insert(h, 'me/mine', 7, 'DONE');
    h.sessions.update({ ...s, claudeSessionId: 'keep-me' });
    h.events.emit(s.id, 'INFO', '앞 회차의 기록');
    // 그 사이 다른 요청이 먼저 다시 시작했다 — 한 스레드에서는 확인과 쓰기 사이에 끼어들 수 없어 쓰기의 결과를 바꿔 만든다
    spyOn(h.sessions, 'restartIfFinished').mockReturnValue(false);
    const cleared = spyOn(h.events, 'clear');
    const updated = spyOn(h.sessions, 'update');

    const res = await h.service.startIssue('me/mine', 7);
    await h.settle();

    expect(res.ok).toBe(false);
    expect(res.result).toContain('이미 진행 중');
    expect(cleared).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();
    const kept = h.session(s.id);
    expect(kept.claudeSessionId).toBe('keep-me');
    expect(kept.state).toBe('DONE');
    expect(h.log(s.id)).toEqual(['INFO 앞 회차의 기록']);
  });

  // TS 에서 실제로 생기는 겹침: 저장소 정보를 기다리는(await) 사이에 다른 요청이 같은 세션을 다시 시작했다
  test('저장소 조회를 기다리는 사이 다른 요청이 먼저 다시 시작했으면 거부하고 그 세션을 건드리지 않는다', async () => {
    const h = setup(['me/mine']);
    holdQueue(h);
    h.github.add('me/mine', [plain(7)]);
    const s = insert(h, 'me/mine', 7, 'DONE');
    const lookup = h.github.project.bind(h.github);
    h.github.project = async (path: string): Promise<Project> => {
      h.sessions.restartIfFinished(s.id, '다른 요청이 넣은 제목'); // 다른 요청이 이겼다
      h.sessions.claimState(s.id, 'NEW', 'ANALYZING');
      return lookup(path);
    };
    const cleared = spyOn(h.events, 'clear');

    const res = await h.service.startIssue('me/mine', 7);
    await h.settle();

    expect(res.ok).toBe(false);
    expect(res.added).toBe(false);
    expect(res.result).toBe('me/mine#7 는 이미 진행 중입니다 (상태 ANALYZING).');
    expect(cleared).not.toHaveBeenCalled();
    expect(h.session(s.id).issueTitle).toBe('다른 요청이 넣은 제목');
  });

  // Java: tc030_r1_restartFinishedSessionWhenConditionalUpdateHits
  test('조건부 쓰기가 맞으면 끝난 세션을 다시 시작하고 앞 회차의 기록을 지운다', async () => {
    const h = setup(['me/mine']);
    holdQueue(h);
    h.github.add('me/mine', [plain(7)]);
    const s = insert(h, 'me/mine', 7, 'FAILED');
    h.events.emit(s.id, 'INFO', '앞 회차의 기록');
    const cleared = spyOn(h.events, 'clear');
    const updated = spyOn(h.sessions, 'update');

    const res = await h.service.startIssue('me/mine', 7);
    await h.settle();

    expect(res.ok).toBe(true);
    expect(h.session(s.id).state).toBe('NEW');
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveBeenCalledWith(s.id);
    expect(updated).not.toHaveBeenCalled(); // 세션을 통째로 쓰지 않는다(조건부 쓰기 하나뿐)
    expect(h.log(s.id)).toEqual(['INFO 수동 재시작 (이슈 me/mine#7)', 'STATE FAILED → NEW']);
  });
});

// ---------------------------------------------------------------- R2: 목록 조회 실패도 30초 기억

describe('이슈 목록: 내 저장소 목록 조회 실패(TC-030 R2)', () => {
  // Java: tc030_r2_repoListFailureIsCachedForThirtySeconds
  test('실패도 30초 동안 기억해 GitHub 를 다시 부르지 않는다', async () => {
    const h = setup();
    h.github.failing.set('ownRepos', new GitHubError('OTHER', 500, 'GitHub API 500: boom'));

    const a = await h.service.openIssueList('me/other');
    const b = await h.service.openIssueList('me/other');

    expect(a.ok).toBe(false);
    expect(a.ok ? '' : a.result).toContain('GitHub API 500: boom');
    expect(b).toEqual(a);
    expect(calls(h, 'ownRepos')).toHaveLength(1);

    h.clock.now += REPO_FAILURE_CACHE_MS; // 30초가 지나면 다시 묻는다
    await h.service.openIssueList('me/other');
    expect(calls(h, 'ownRepos')).toHaveLength(2);
  });
});
