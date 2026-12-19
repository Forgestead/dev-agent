import { describe, expect, test } from 'bun:test';

import {
  checkOutcome,
  ciFailureText,
  graphqlUrl,
  jobIdOf,
  matchList,
  mergePages,
  parseCiDetail,
  parsePullStatusPage,
  PULL_STATUS_QUERY,
  type RollupCheck,
  rollupVerdict,
  tailLines,
  toCheckViews,
  workflowApplies,
  workflowsApplying,
} from '../src/issue/ci.ts';

const HEAD = 'a'.repeat(40);
const run = (name: string, status: string, conclusion: string | null, extra: Partial<RollupCheck> = {}): RollupCheck => ({
  kind: 'run',
  name,
  status,
  conclusion,
  required: false,
  url: `https://github.com/o/r/actions/runs/1/job/${name.length}`,
  runId: name.length,
  ...extra,
});
const ctx = (name: string, state: string, extra: Partial<RollupCheck> = {}): RollupCheck => ({
  kind: 'status',
  name,
  status: null,
  conclusion: state,
  required: false,
  url: 'https://ci.example/1',
  runId: null,
  ...extra,
});

/** GraphQL 응답 한 쪽(필요한 것만). */
function page(
  nodes: unknown[],
  opts: {
    oid?: string;
    head?: string;
    next?: string | null;
    rollup?: 'null';
    merged?: boolean;
    mergeState?: string;
    base?: string | null;
  } = {},
) {
  const rollup =
    opts.rollup === 'null'
      ? null
      : {
          state: 'PENDING',
          contexts: { pageInfo: { hasNextPage: (opts.next ?? null) !== null, endCursor: opts.next ?? null }, nodes },
        };
  return {
    data: {
      repository: {
        pullRequest: {
          state: opts.merged ? 'MERGED' : 'OPEN',
          merged: opts.merged ?? false,
          headRefOid: opts.head ?? HEAD,
          baseRefName: opts.base === undefined ? 'develop' : opts.base,
          mergeStateStatus: opts.mergeState ?? 'CLEAN',
          mergeCommit: opts.merged ? { oid: 'm'.repeat(40) } : null,
          commits: { nodes: [{ commit: { oid: opts.oid ?? HEAD, statusCheckRollup: rollup } }] },
        },
      },
    },
  };
}

describe('GraphQL 상태 읽기', () => {
  test('CheckRun·StatusContext 를 한 모양으로 읽는다', () => {
    const p = parsePullStatusPage(
      page(
        [
          {
            __typename: 'CheckRun',
            name: 'test',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            isRequired: true,
            detailsUrl: 'https://github.com/o/r/actions/runs/9/job/77',
            databaseId: 77,
          },
          { __typename: 'StatusContext', context: 'ci/jenkins', state: 'PENDING', isRequired: false, targetUrl: 'https://jenkins/x' },
        ],
        { next: 'CUR1' },
      ),
    );
    expect(p.next).toBe('CUR1');
    expect(p.status).toMatchObject({
      state: 'OPEN',
      merged: false,
      headRefOid: HEAD,
      baseRef: 'develop',
      mergeStateStatus: 'CLEAN',
      mergeCommitSha: null,
      truncated: false,
    });
    expect(p.status.checks).toEqual([
      {
        kind: 'run',
        name: 'test',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        required: true,
        url: 'https://github.com/o/r/actions/runs/9/job/77',
        runId: 77,
        suiteRunning: false,
      },
      { kind: 'status', name: 'ci/jenkins', status: null, conclusion: 'PENDING', required: false, url: 'https://jenkins/x', runId: null },
    ]);
  });

  test('rollup 이 null 이면 체크 없음, 다른 커밋의 결과는 버린다(§2-2)', () => {
    expect(parsePullStatusPage(page([], { rollup: 'null' })).status.checks).toEqual([]);
    const stale = parsePullStatusPage(
      page(
        [
          {
            __typename: 'CheckRun',
            name: 'x',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            isRequired: false,
            detailsUrl: null,
            databaseId: 1,
          },
        ],
        { oid: 'b'.repeat(40), next: 'CUR' },
      ),
    );
    expect(stale.status.checks).toEqual([]);
    expect(stale.next).toBeNull();
  });

  test('PR 의 기준 브랜치(baseRefName)를 읽고, 없거나 빈 글이면 null', () => {
    expect(parsePullStatusPage(page([], { base: 'main' })).status.baseRef).toBe('main');
    expect(parsePullStatusPage(page([], { base: null })).status.baseRef).toBeNull();
    expect(parsePullStatusPage(page([], { base: '' })).status.baseRef).toBeNull();
  });

  test('병합 시각(mergedAt)을 Date 로 읽고, 없거나 읽지 못하면 null(PR #33 리뷰 — 응답 모른 자동 병합과 사람 병합을 가른다)', () => {
    const withAt = (v: unknown) => {
      const p = page([], { merged: true });
      (p.data.repository.pullRequest as Record<string, unknown>).mergedAt = v;
      return parsePullStatusPage(p).status.mergedAt;
    };
    expect(withAt('2026-12-07T12:00:05Z')).toEqual(new Date(Date.UTC(2026, 11, 7, 12, 0, 5)));
    expect([withAt(null), withAt(''), withAt('어제'), withAt(17)]).toEqual([null, null, null, null]);
    expect(PULL_STATUS_QUERY).toContain(' mergedAt ');
  });

  test('병합된 PR 은 병합 커밋을 돌려준다', () => {
    expect(parsePullStatusPage(page([], { merged: true })).status).toMatchObject({
      merged: true,
      state: 'MERGED',
      mergeCommitSha: 'm'.repeat(40),
    });
  });

  test('HTTP 200 에 errors 가 있거나 모양이 틀리면 실패로 본다', () => {
    expect(() => parsePullStatusPage({ errors: [{ message: 'Field mergeStateStatus requires preview' }] })).toThrow(
      'GraphQL 오류: Field mergeStateStatus requires preview',
    );
    expect(() => parsePullStatusPage({ data: { repository: { pullRequest: null } } })).toThrow('PR 을 찾지 못했습니다');
    expect(() => parsePullStatusPage('x')).toThrow();
  });

  test('PR 은 읽혔는데 errors 가 섞인 응답(부분 오류)은 던지지 않고 체크 오류로 싣는다', () => {
    const checkRun = {
      __typename: 'CheckRun',
      name: 'build',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      isRequired: false,
      detailsUrl: null,
      databaseId: 1,
    };
    const forbidden = {
      type: 'FORBIDDEN',
      path: ['repository', 'pullRequest', 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'],
      message: '  Resource not accessible by personal access token ',
    };
    // 체크를 통째로 못 읽음: PR 상태(병합됨)는 그대로 읽힌다
    const merged = parsePullStatusPage({ ...page([], { rollup: 'null', merged: true }), errors: [forbidden, { message: '둘째' }] });
    expect(merged.status).toMatchObject({
      state: 'MERGED',
      merged: true,
      headRefOid: HEAD,
      mergeCommitSha: 'm'.repeat(40),
      checks: [],
      checksError: 'Resource not accessible by personal access token',
    });
    expect(merged.next).toBeNull();
    // 읽힌 체크는 남긴다(한 필드만 못 읽은 경우), 오류 글은 200자까지
    const partial = parsePullStatusPage({ ...page([checkRun], { next: 'C' }), errors: [{ message: 'x'.repeat(300) }] });
    expect(partial.status.checks.map((c) => c.name)).toEqual(['build']);
    expect(partial.status.checksError).toBe('x'.repeat(200));
    expect(partial.next).toBe('C');
    // 글이 없는 오류 항목
    expect(parsePullStatusPage({ ...page([]), errors: [{}] }).status.checksError).toBe('알 수 없는 오류');
    // 오류가 없으면 null
    expect(parsePullStatusPage(page([checkRun])).status.checksError).toBeNull();
  });

  test('errors 가 있어도 PR 자체를 못 읽었으면 던진다', () => {
    const errors = [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 8.' }];
    expect(() => parsePullStatusPage({ data: { repository: { pullRequest: null } }, errors })).toThrow(
      'GraphQL 오류: Could not resolve to a PullRequest',
    );
    expect(() => parsePullStatusPage({ data: null, errors })).toThrow('GraphQL 오류: Could not resolve');
    // 핵심 값(state·headRefOid)이 빠졌다
    expect(() =>
      parsePullStatusPage({
        data: { repository: { pullRequest: { state: 'OPEN', headRefOid: null } } },
        errors: [{ message: 'head 를 읽지 못함' }],
      }),
    ).toThrow('GraphQL 오류: head 를 읽지 못함');
    expect(() => parsePullStatusPage({ data: { repository: { pullRequest: { state: 'OPEN' } } } })).toThrow('GraphQL 응답 모양이 다릅니다');
  });

  test('작업 id 는 체크 주소에서 먼저 읽고 databaseId 는 그다음이다(32비트를 넘는 id)', () => {
    const node = (detailsUrl: string | null, databaseId: unknown) => ({
      __typename: 'CheckRun',
      name: 'test',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      isRequired: false,
      detailsUrl,
      databaseId,
    });
    const runIdOf = (detailsUrl: string | null, databaseId: unknown) =>
      parsePullStatusPage(page([node(detailsUrl, databaseId)])).status.checks[0]!.runId;
    // 주소의 작업 id 가 이긴다 — databaseId 가 넘쳐 null 이거나 다른 값이어도
    expect(runIdOf('https://github.com/o/r/actions/runs/17000000001/job/48123456789', null)).toBe(48123456789);
    expect(runIdOf('https://github.com/o/r/actions/runs/9/job/77?pr=3', 5)).toBe(77);
    expect(runIdOf('https://git.example.com/o/r/actions/runs/9/job/78/', 5)).toBe(78);
    // Actions 주소가 아니면 databaseId
    expect(runIdOf('https://ci.example/build/12', 31)).toBe(31);
    expect(runIdOf(null, 31)).toBe(31);
    expect(runIdOf('https://github.com/o/r/actions/runs/9', 31)).toBe(31);
    // 안전한 정수가 아니면 쓰지 않는다
    expect(runIdOf(null, 2 ** 60)).toBeNull();
    expect(runIdOf(null, 1.5)).toBeNull();
    expect(runIdOf(null, '77')).toBeNull();
    expect(runIdOf('https://github.com/o/r/actions/runs/9/job/99999999999999999999', null)).toBeNull();
    expect(jobIdOf('https://github.com/o/r/actions/runs/9/job/12abc')).toBeNull();
  });

  test('워크플로 실행이 끝나지 않은 체크를 표시한다 — 실행이 없는 suite·suite 가 없는 응답은 끝난 것으로', () => {
    expect(PULL_STATUS_QUERY).toContain('checkSuite{status workflowRun{id}}');
    const node = (checkSuite: unknown) => ({
      __typename: 'CheckRun',
      name: 'build',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      isRequired: false,
      detailsUrl: null,
      databaseId: 1,
      checkSuite,
    });
    const running = (checkSuite: unknown) => parsePullStatusPage(page([node(checkSuite)])).status.checks[0]!.suiteRunning;
    expect(running({ status: 'IN_PROGRESS', workflowRun: { id: 'WFR_1' } })).toBe(true);
    expect(running({ status: 'QUEUED', workflowRun: { id: 'WFR_1' } })).toBe(true);
    expect(running({ status: 'COMPLETED', workflowRun: { id: 'WFR_1' } })).toBe(false);
    // 워크플로 실행이 없는 앱의 suite 는 QUEUED 로 남아도 기다리지 않는다
    expect(running({ status: 'QUEUED', workflowRun: null })).toBe(false);
    // suite 를 주지 않는 응답(가짜 GitHub·옛 GHES)
    expect(running(undefined)).toBe(false);
    expect(running(null)).toBe(false);
  });

  test('쪽 합치기: 어느 쪽의 체크 오류든 남긴다', () => {
    const a = parsePullStatusPage(page([], { next: 'C' })).status;
    const b = parsePullStatusPage({ ...page([]), errors: [{ message: '둘째 쪽 오류' }] }).status;
    expect(mergePages(a, [b], false).checksError).toBe('둘째 쪽 오류');
    expect(mergePages(b, [a], false).checksError).toBe('둘째 쪽 오류');
    expect(mergePages(a, [a], false).checksError).toBeNull();
    // checksError 가 없는 값(가짜가 만든 것)도 null 로
    const { checksError: _dropped, ...bare } = a;
    expect(mergePages(bare, [], false).checksError).toBeNull();
  });

  test('쪽 합치기: 체크를 잇고 다 읽지 못했는지 단다', () => {
    const first = parsePullStatusPage(
      page(
        [
          {
            __typename: 'CheckRun',
            name: 'a',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            isRequired: false,
            detailsUrl: null,
            databaseId: 1,
          },
        ],
        { next: 'C' },
      ),
    ).status;
    const second = parsePullStatusPage(
      page([{ __typename: 'StatusContext', context: 'b', state: 'SUCCESS', isRequired: false, targetUrl: null }]),
    ).status;
    const merged = mergePages(first, [second], true);
    expect(merged.checks.map((c) => c.name)).toEqual(['a', 'b']);
    expect(merged.truncated).toBe(true);
    expect(merged.headRefOid).toBe(HEAD);
  });
});

describe('rollup 판정', () => {
  test('결론 읽기: 통과는 SUCCESS·NEUTRAL·SKIPPED, 진행 중, 그 밖은 실패', () => {
    expect(['SUCCESS', 'NEUTRAL', 'SKIPPED'].map((c) => checkOutcome(run('a', 'COMPLETED', c)))).toEqual(['pass', 'pass', 'pass']);
    expect(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING'].map((s) => checkOutcome(run('a', s, null)))).toEqual(Array(4).fill('pending'));
    expect(
      ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].map((c) =>
        checkOutcome(run('a', 'COMPLETED', c)),
      ),
    ).toEqual(Array(6).fill('fail'));
    expect(
      [ctx('a', 'SUCCESS'), ctx('a', 'PENDING'), ctx('a', 'EXPECTED'), ctx('a', 'FAILURE'), ctx('a', 'ERROR')].map(checkOutcome),
    ).toEqual(['pass', 'pending', 'pending', 'fail', 'fail']);
  });

  test('체크도 필수도 없으면 none, 생긴 체크 전부를 본다', () => {
    expect(rollupVerdict([], [], false)).toEqual({ kind: 'none' });
    expect(rollupVerdict([run('a', 'COMPLETED', 'SUCCESS'), ctx('b', 'SUCCESS')], [], false)).toEqual({ kind: 'success' });
    expect(rollupVerdict([run('a', 'COMPLETED', 'SUCCESS'), run('b', 'IN_PROGRESS', null)], [], false)).toEqual({
      kind: 'pending',
      waiting: ['b'],
    });
    const f = rollupVerdict([run('a', 'COMPLETED', 'FAILURE'), run('b', 'IN_PROGRESS', null)], [], false);
    expect(f.kind).toBe('failure'); // 하나라도 실패면 다른 것을 기다리지 않는다
  });

  test('필수 체크가 있으면 그것만 본다 — 아직 안 생긴 필수는 진행 중', () => {
    const checks = [run('lint', 'COMPLETED', 'FAILURE'), run('test', 'COMPLETED', 'SUCCESS')];
    expect(rollupVerdict(checks, ['test'], false)).toEqual({ kind: 'success' }); // lint 는 필수가 아니다
    expect(rollupVerdict(checks, ['test', 'build'], false)).toEqual({ kind: 'pending', waiting: ['build'] });
    // GraphQL 의 isRequired 도 필수로 친다
    expect(
      rollupVerdict([run('lint', 'COMPLETED', 'FAILURE', { required: true }), run('test', 'COMPLETED', 'SUCCESS')], [], false).kind,
    ).toBe('failure');
    // 필수만 있고 체크가 하나도 없으면 none 이 아니라 진행 중(기다린다)
    expect(rollupVerdict([], ['test'], false)).toEqual({ kind: 'pending', waiting: ['test'] });
  });

  test('통과한 체크라도 워크플로 실행이 끝나지 않았으면 진행 중 — 뒤 작업(needs)의 체크가 아직 없는 틈', () => {
    const building = run('build', 'COMPLETED', 'SUCCESS', { suiteRunning: true });
    expect(rollupVerdict([building], [], false)).toEqual({ kind: 'pending', waiting: ['build (워크플로 진행 중)'] });
    // 실행이 끝나면 통과
    expect(
      rollupVerdict([run('build', 'COMPLETED', 'SUCCESS', { suiteRunning: false }), run('test', 'COMPLETED', 'SUCCESS')], [], false),
    ).toEqual({ kind: 'success' });
    // 실패는 실행이 끝나기를 기다리지 않는다
    expect(rollupVerdict([building, run('lint', 'COMPLETED', 'FAILURE', { suiteRunning: true })], [], false).kind).toBe('failure');
    // 다른 워크플로의 체크는 끝났어도, 하나가 돌고 있으면 기다린다
    expect(rollupVerdict([building, ctx('ci/jenkins', 'SUCCESS'), run('docs', 'COMPLETED', 'SKIPPED')], [], false).kind).toBe('pending');
    // 필수 체크가 있으면 그것만 본다: 필수가 아닌 체크의 워크플로는 기다리지 않고, 필수 체크의 워크플로는 기다린다
    expect(rollupVerdict([building, run('test', 'COMPLETED', 'SUCCESS')], ['test'], false)).toEqual({ kind: 'success' });
    expect(rollupVerdict([building, run('test', 'COMPLETED', 'SUCCESS')], ['build'], false)).toEqual({
      kind: 'pending',
      waiting: ['build (워크플로 진행 중)'],
    });
    expect(rollupVerdict([run('build', 'COMPLETED', 'SUCCESS', { suiteRunning: true, required: true })], [], false).kind).toBe('pending');
  });

  test('다 읽지 못했으면(500개 넘음) 통과로 치지 않는다(정한 것 (q))', () => {
    expect(rollupVerdict([run('a', 'COMPLETED', 'SUCCESS')], [], true)).toEqual({ kind: 'pending', waiting: [] });
  });
});

describe('워크플로 파일(§2-1)', () => {
  const changed = ['src/a.ts', 'docs/readme.md'];
  test('on 의 세 모양과 YAML 1.1 의 on → true', () => {
    expect(workflowApplies('on: pull_request\njobs: {}', 'pull_request', 'main', changed)).toBe(true);
    expect(workflowApplies('on: [push, pull_request]\njobs: {}', 'pull_request', 'main', changed)).toBe(true);
    expect(workflowApplies('on:\n  push:\n    branches: [main]\njobs: {}', 'pull_request', 'main', changed)).toBe(false);
    expect(workflowApplies('true:\n  pull_request:\njobs: {}', 'pull_request', 'main', changed)).toBe(true);
    expect(workflowApplies('jobs: {}', 'pull_request', 'main', changed)).toBe(false);
  });

  test('branches·branches-ignore 는 PR 의 base 와 맞춘다(! 은 순서대로)', () => {
    const w = (f: string) => `on:\n  pull_request:\n${f}\njobs: {}`;
    expect(workflowApplies(w('    branches: [main]'), 'pull_request', 'develop', changed)).toBe(false);
    expect(workflowApplies(w('    branches: ["release/**", develop]'), 'pull_request', 'develop', changed)).toBe(true);
    expect(workflowApplies(w('    branches: ["**", "!develop"]'), 'pull_request', 'develop', changed)).toBe(false);
    expect(workflowApplies(w('    branches-ignore: [develop]'), 'pull_request', 'develop', changed)).toBe(false);
  });

  test('paths·paths-ignore 는 바꾼 파일과 맞춘다', () => {
    const w = (f: string) => `on:\n  pull_request:\n${f}\njobs: {}`;
    expect(workflowApplies(w('    paths: ["src/**"]'), 'pull_request', 'main', changed)).toBe(true);
    expect(workflowApplies(w('    paths: ["server/**"]'), 'pull_request', 'main', changed)).toBe(false);
    expect(workflowApplies(w('    paths-ignore: ["docs/**"]'), 'pull_request', 'main', ['docs/a.md'])).toBe(false);
    expect(workflowApplies(w('    paths-ignore: ["docs/**"]'), 'pull_request', 'main', changed)).toBe(true);
  });

  test('거르기 패턴: GitHub 문서의 예 — glob 과 뜻이 같은 것은 판정하고, 갈리는 것은 모름(null)', () => {
    const cases: [string, string, boolean | null][] = [
      // 브랜치
      ['feature/*', 'feature/my-branch', true],
      ['feature/*', 'feature/a/b', false],
      ['feature/**', 'feature/a/b', true],
      ['main', 'main', true],
      ['releases/mona-the-octocat', 'main', false],
      ['*', 'main', true],
      ['*', 'releases/1', false],
      ['**', 'all/the/branches', true],
      ['*feature', 'mona-feature', true],
      ['v2*', 'v2.9', true],
      ['v2*', 'v1.9', false],
      ['v[12].[0-9]', 'v1.9', true],
      // 경로
      ['*', 'README.md', true],
      ['*', '.gitignore', true],
      ['*.jsx?', 'page.js', null], // ? = 앞 글자 0~1회
      ['**', 'js/index.js', true],
      ['*.js', 'app.js', true],
      ['*.js', 'js/app.js', false],
      ['**.js', 'src/js/app.js', null], // GitHub 은 맞다(glob 은 아니다)
      ['docs/*', 'docs/README.md', true],
      ['docs/*', 'docs/a/b.md', false],
      ['docs/**', 'docs/mona/octocat.txt', true],
      ['docs/**/*.md', 'docs/hello.md', true],
      ['docs/**/*.md', 'docs/a/markdown/file.md', true],
      ['**/docs/**', 'docs/hello.md', true],
      ['**/docs/**', 'dir/docs/my-file.txt', true],
      ['**/README.md', 'README.md', true],
      ['**/README.md', 'js/README.md', true],
      ['**/*src/**', 'my-src/code/js/app.js', true],
      ['**/*-post.md', 'path/their-post.md', true],
      ['**/migrate-*.sql', 'db/sept/migrate-v1.sql', true],
      ['**/migrate-*.sql', 'db/schema.sql', false],
      // 뜻이 갈리는 문법
      ['v[12].[0-9]+.[0-9]+', 'v1.10.1', null], // + = 앞 글자 1회 이상
      ['releases/**-alpha', 'releases/beta/3-alpha', null],
      ['a**', 'a/b', null],
      ['***', 'a/b', null],
      ['{main,develop}', 'main', null], // GitHub 에는 묶음이 없다
      ['[!a]bc', 'xbc', null],
      ['[^a]bc', 'xbc', null],
      ['[ab', 'a', null],
      ['a\\*', 'a*', null],
      ['', '', null],
    ];
    for (const [pattern, value, expected] of cases) {
      expect([pattern, value, matchList([pattern], value)]).toEqual([pattern, value, expected]);
    }
  });

  test('거르기 목록: ! 는 순서대로, 모르는 패턴이 결과를 바꿀 수 있을 때만 모름', () => {
    expect(matchList(['*.md', '!README.md'], 'README.md')).toBe(false);
    expect(matchList(['*.md', '!README.md'], 'a.md')).toBe(true);
    expect(matchList(['*.md', '!README.md', 'README*'], 'README.md')).toBe(true);
    expect(matchList([], 'main')).toBe(false);
    // 모르는 패턴 뒤에 확실히 맞는 것이 오면 확정된다
    expect(matchList(['**.js', 'src/**'], 'src/a.js')).toBe(true);
    expect(matchList(['**.js', 'docs/**'], 'src/a.js')).toBeNull();
    expect(matchList(['**', '!**.js'], 'src/a.js')).toBeNull(); // 빠졌을 수도 있다
    expect(matchList(['docs/**', '!**.js'], 'src/a.js')).toBe(false); // 뺄 것이 없었다
    expect(matchList(['**.js', '!src/**'], 'src/a.js')).toBe(false);
    // 글이 아닌 항목(YAML 이 숫자로 읽은 `1.0`)은 원래 글자를 모른다
    expect(matchList([1], '1.0')).toBeNull();
    expect(matchList(['!!a'], 'a')).toBe(false); // 뺄 것이 없으면 그대로 안 맞음
  });

  test('모르는 패턴은 워크플로가 도는 쪽으로 읽는다 — branches·paths 와 -ignore 모두', () => {
    const w = (f: string, event = 'pull_request') => `on:\n  ${event}:\n${f}\njobs: {}`;
    // 그대로 glob 에 넘기면 「안 맞음」이던 것들(GitHub 에서는 돈다)
    expect(workflowApplies(w('    paths: ["**.ts"]'), 'pull_request', 'main', ['src/a.ts'])).toBe(true);
    expect(workflowApplies(w('    branches: ["v[12].[0-9]+.[0-9]+"]'), 'pull_request', 'v1.10.1', changed)).toBe(true);
    expect(workflowApplies(w('    branches: ["release/**-rc"]', 'push'), 'push', 'release/2/1-rc', changed)).toBe(true);
    // 모르는 ! 패턴이 뺐을 수도 있는 경우에도 돈다고 본다
    expect(workflowApplies(w('    paths: ["**", "!**.md"]'), 'pull_request', 'main', ['docs/a.md'])).toBe(true);
    expect(workflowApplies(w('    branches: ["**", "!rel+"]'), 'pull_request', 'main', changed)).toBe(true);
    // -ignore: 확실히 빠질 때만 돌지 않는다
    expect(workflowApplies(w('    branches-ignore: ["{main,develop}"]'), 'pull_request', 'main', changed)).toBe(true);
    expect(workflowApplies(w('    branches-ignore: [main]'), 'pull_request', 'main', changed)).toBe(false);
    expect(workflowApplies(w('    paths-ignore: ["**.md"]'), 'pull_request', 'main', ['docs/a.md'])).toBe(true);
    expect(workflowApplies(w('    paths-ignore: ["**/*.md", "**.txt"]'), 'pull_request', 'main', ['docs/a.md', 'b/c.txt'])).toBe(true);
    expect(workflowApplies(w('    paths-ignore: ["**/*.md"]'), 'pull_request', 'main', ['docs/a.md'])).toBe(false);
    // 확실히 안 맞는 것은 그대로 돌지 않는다
    expect(workflowApplies(w('    paths: ["server/**", "!**/*.md"]'), 'pull_request', 'main', ['docs/a.md'])).toBe(false);
    expect(workflowApplies(w('    paths: ["**.ts"]'), 'pull_request', 'main', [])).toBe(false); // 바꾼 파일이 없다
  });

  test('types 에 opened·synchronize·reopened 가 없으면 돌지 않는다, 못 읽는 YAML 은 돈다고 본다', () => {
    expect(workflowApplies('on:\n  pull_request:\n    types: [labeled]\njobs: {}', 'pull_request', 'main', changed)).toBe(false);
    expect(workflowApplies('on:\n  pull_request:\n    types: [opened, synchronize]\njobs: {}', 'pull_request', 'main', changed)).toBe(true);
    expect(workflowApplies('on: [pull_request\n  ::: 깨진 글', 'pull_request', 'main', changed)).toBe(true);
  });

  test('pull_request 는 PR head 의 파일, pull_request_target 은 base 의 파일, 꺼진 워크플로만 뺀다', () => {
    const head = [
      { path: '.github/workflows/ci.yml', text: 'on: pull_request\njobs: {}' },
      { path: '.github/workflows/t.yml', text: 'on: pull_request_target\njobs: {}' },
    ];
    const base = [
      { path: '.github/workflows/t.yml', text: 'on: push\njobs: {}' },
      { path: '.github/workflows/label.yml', text: 'on: pull_request_target\njobs: {}' },
    ];
    expect(workflowsApplying(head, base, 'main', changed, null, 'fix/1')).toEqual([
      '.github/workflows/ci.yml',
      '.github/workflows/label.yml',
    ]);
    expect(workflowsApplying(head, base, 'main', changed, new Set(['.github/workflows/label.yml']), 'fix/1')).toEqual([
      '.github/workflows/ci.yml',
    ]);
    // 등록 목록에 없는 경로(이 PR 이 처음 더한 워크플로)는 빼지 않는다 — 꺼진 목록이 비어도 그대로
    expect(workflowsApplying(head, base, 'main', changed, new Set(), 'fix/1')).toEqual([
      '.github/workflows/ci.yml',
      '.github/workflows/label.yml',
    ]);
  });

  test('push 워크플로도 PR 브랜치 푸시에 돌면 친다 — branches 는 PR 브랜치로 보고, 태그만 거르면 돌지 않는다', () => {
    expect(workflowApplies('on: push\njobs: {}', 'push', 'fix/1', changed)).toBe(true);
    expect(workflowApplies('on: [push]\njobs: {}', 'push', 'fix/1', changed)).toBe(true);
    expect(workflowApplies('on:\n  push:\n    branches: [main]\njobs: {}', 'push', 'fix/1', changed)).toBe(false);
    expect(workflowApplies('on:\n  push:\n    branches: ["fix/**"]\njobs: {}', 'push', 'fix/1', changed)).toBe(true);
    expect(workflowApplies('on:\n  push:\n    tags: ["v*"]\njobs: {}', 'push', 'fix/1', changed)).toBe(false);
    expect(workflowApplies('on:\n  push:\n    tags: ["v*"]\n    branches: ["**"]\njobs: {}', 'push', 'fix/1', changed)).toBe(true);
    expect(workflowApplies('on:\n  push:\n    paths: ["server/**"]\njobs: {}', 'push', 'fix/1', changed)).toBe(false);
    const head = [{ path: '.github/workflows/push.yml', text: 'on:\n  push:\n    branches: ["**"]\njobs: {}' }];
    expect(workflowsApplying(head, [], 'main', changed, null, 'fix/1')).toEqual(['.github/workflows/push.yml']);
    // base 의 push 워크플로는 PR 에서 돌지 않는다(head 의 파일이 돈다)
    expect(workflowsApplying([], head, 'main', changed, null, 'fix/1')).toEqual([]);
  });
});

describe('그 밖', () => {
  test('GraphQL 주소: github.com 과 GHES', () => {
    expect(graphqlUrl('https://api.github.com')).toBe('https://api.github.com/graphql');
    expect(graphqlUrl('https://git.example.com/api/v3/')).toBe('https://git.example.com/api/graphql');
    expect(graphqlUrl('http://127.0.0.1:5000')).toBe('http://127.0.0.1:5000/graphql');
  });

  test('로그 끝 N줄', () => {
    expect(tailLines('a\nb\r\nc\n', 2)).toBe('b\nc');
    expect(tailLines('', 5)).toBe('');
  });

  test('화면용 체크 줄과 수정 프롬프트용 실패 글', () => {
    const views = toCheckViews([run('test', 'COMPLETED', 'FAILURE', { required: true }), run('lint', 'IN_PROGRESS', null)]);
    expect(views).toEqual([
      { name: 'test', outcome: 'fail', status: 'FAILURE', required: true, url: 'https://github.com/o/r/actions/runs/1/job/4' },
      { name: 'lint', outcome: 'pending', status: 'IN_PROGRESS', required: false, url: 'https://github.com/o/r/actions/runs/1/job/4' },
    ]);
    const text = ciFailureText({
      checks: views,
      local: null,
      failure: { names: ['test'], logs: [{ name: 'test', tail: 'Error: expected 1', url: null }] },
    });
    expect(text).toContain('## 실패한 CI 체크\n- test (FAILURE, 필수)');
    expect(text).toContain('## 로그 끝: test\n```text\nError: expected 1\n```');
    expect(
      ciFailureText({ checks: [], local: { command: 'npm test', ok: false, output: 'FAIL a.test', elapsedMs: 10 }, failure: null }),
    ).toContain('## 실패한 검사 명령: npm test\n```text\nFAIL a.test\n```');
  });

  test('ci_detail 읽기: 모양이 틀리면 null', () => {
    expect(parseCiDetail(null)).toBeNull();
    expect(parseCiDetail('{')).toBeNull();
    expect(parseCiDetail('{"x":1}')).toBeNull();
    expect(
      parseCiDetail(JSON.stringify({ headSha: HEAD, mergeState: null, presence: null, checks: [], local: null, failure: null }))?.headSha,
    ).toBe(HEAD);
  });
});
