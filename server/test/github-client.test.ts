import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { githubConfig } from '../src/config/github.ts';
import {
  classify,
  EXPIRATION_HEADER,
  GitHubClient,
  GitHubError,
  isSuccess,
  isTrustedAssociation,
  MAX_LOG_BYTES,
  MAX_RESPONSE_BYTES,
  ownerRepo,
  pickMethod,
  readTail,
} from '../src/issue/github-client.ts';
import { FakeGitHubServer, json } from './support/fake-github.ts';

/** 가짜 HTTP 서버만 쓴다(실제 GitHub 호출 없음). */
const TOKEN = 'test-token-value-123'; // 시험용 가짜 값

let server: FakeGitHubServer;
beforeEach(() => {
  server = new FakeGitHubServer();
});
afterEach(() => {
  server.close();
});

const client = (trustedOnly = true, token: string | undefined = TOKEN) => new GitHubClient(githubConfig(token, server.url, trustedOnly));

async function failure(run: () => Promise<unknown>): Promise<GitHubError> {
  const e = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(GitHubError);
  return e as GitHubError;
}

describe('GitHub 클라이언트', () => {
  test('저장소: 기본 브랜치와 주소를 읽고 토큰을 Bearer 로 보낸다', async () => {
    server.on(
      'GET /repos/own/repo',
      json(
        200,
        '{"id": 42, "full_name": "own/repo", "default_branch": "trunk", "clone_url": "https://github.com/own/repo.git", "html_url": "https://github.com/own/repo", "owner": {"type": "User"}}',
      ),
    );
    const p = await client().project('own/repo');
    expect(p).toEqual({
      id: 42,
      path: 'own/repo',
      defaultBranch: 'trunk',
      httpUrl: 'https://github.com/own/repo.git',
      webUrl: 'https://github.com/own/repo',
      ownerType: 'User',
    });
    expect(server.last.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('저장소: 응답에 주소가 없으면 설정의 웹 주소로 만든다', async () => {
    server.on('GET /repos/own/repo', json(200, '{"id": 1}'));
    const p = await client().project('own/repo');
    expect(p.httpUrl).toBe(`${server.url}/own/repo.git`);
    expect(p.defaultBranch).toBe('main');
  });

  test('열린 이슈: PR 을 빼고 라벨을 질의로 보낸다', async () => {
    server.on(
      'GET /repos/own/repo/issues',
      json(
        200,
        `[{"number": 1, "title": "이슈", "body": null, "html_url": "https://github.com/own/repo/issues/1",
           "labels": [{"name": "ai-fix"}, {"name": "bug"}], "user": {"login": "alice"}, "created_at": "2026-01-01T00:00:00Z"},
          {"number": 2, "title": "PR 입니다", "html_url": "https://github.com/own/repo/pull/2",
           "pull_request": {"url": "x"}, "labels": [{"name": "ai-fix"}], "user": {"login": "bob"}},
          {"number": 3, "title": "다음 이슈", "body": "본문", "html_url": "https://github.com/own/repo/issues/3", "labels": [], "user": {"login": "carol"}}]`,
      ),
    );
    const issues = await client().openIssues('own/repo', 'ai-fix');
    expect(issues.map((i) => i.iid)).toEqual([1, 3]);
    expect(issues[0]!.description).toBe(''); // body: null → 빈 글
    expect(issues[0]!.labels).toEqual(['ai-fix', 'bug']);
    expect(issues[0]!.author).toBe('alice');
    expect(issues[0]!.state).toBe('open');
    expect(server.last.pathAndQuery).toContain('state=open');
    expect(server.last.pathAndQuery).toContain('labels=ai-fix');
  });

  test('열린 이슈: 라벨이 비면 질의에 넣지 않고, 라벨의 특수 문자는 인코딩한다', async () => {
    server.on('GET /repos/own/repo/issues', json(200, '[]'));
    await client().openIssues('own/repo', ' ');
    expect(server.last.pathAndQuery).not.toContain('labels=');
    await client().openIssues('own/repo', 'ai fix&state=all');
    expect(server.last.pathAndQuery).toContain('labels=ai%20fix%26state%3Dall');
  });

  test('최근 열린 이슈: 갱신 순으로 받고 개수를 자른다', async () => {
    server.on('GET /repos/own/repo/issues', json(200, '[{"number": 1}, {"number": 2}, {"number": 3}]'));
    expect((await client().recentOpenIssues('own/repo', 2)).map((i) => i.iid)).toEqual([1, 2]);
    expect(server.last.pathAndQuery).toContain('sort=updated&direction=desc');
  });

  test('이슈 단건: 풀 리퀘스트면 거부한다', async () => {
    server.on('GET /repos/own/repo/issues/9', json(200, '{"number": 9, "title": "PR", "pull_request": {"url": "x"}}'));
    await expect(client().issue('own/repo', 9)).rejects.toThrow('풀 리퀘스트');
  });

  test('이슈 단건: 작성자 관계와 상태를 싣는다', async () => {
    server.on(
      'GET /repos/own/repo/issues/3',
      json(
        200,
        '{"number": 3, "title": "t", "body": "b", "html_url": "u", "labels": [], "user": {"login": "x"}, "author_association": "NONE", "created_at": "2026-01-01T00:00:00Z", "state": "closed"}',
      ),
    );
    const issue = await client().issue('own/repo', 3);
    expect(issue.authorAssociation).toBe('NONE');
    expect(issue.state).toBe('closed');
  });

  test('401: 원인을 알리되 토큰은 싣지 않는다', async () => {
    server.on('GET /repos/own/repo', json(401, '{"message": "Bad credentials"}'));
    const e = await failure(() => client().project('own/repo'));
    expect(e.kind).toBe('UNAUTHORIZED');
    expect(e.status).toBe(401);
    expect(e.message).toContain('401');
    expect(e.message).toContain('Bad credentials');
    expect(e.message).not.toContain(TOKEN);
  });

  test('서버가 토큰을 되돌려 보내도 가린다', async () => {
    server.on('GET /repos/own/repo', json(401, `{"message": "invalid ${TOKEN} given"}`));
    const e = await failure(() => client().project('own/repo'));
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).toContain('***');
  });

  test('넘겨주는 응답(3xx)은 성공이 아니다 — 이름이 바뀐 저장소', async () => {
    const moved = json(301, '{"message": "Moved Permanently", "url": "https://api.github.com/repositories/1"}', {
      location: 'https://api.github.com/repositories/1',
    });
    server.on('GET /repos/own/old/issues', moved).on('POST /repos/own/old/issues/1/comments', moved).on('GET /repos/own/old', moved);

    const e = await failure(() => client().openIssues('own/old', 'ai-fix'));
    expect(e.status).toBe(301);
    expect(e.kind).toBe('OTHER');
    expect(e.message).toBe('GitHub 301 저장소가 옮겨졌거나 이름이 바뀜(새 이름으로 다시 등록하세요): Moved Permanently');
    expect((await failure(() => client().comment('own/old', 1, '글'))).status).toBe(301);
    expect(await client().probeRepo('own/old')).toMatchObject({ ok: false, status: 301 });
    expect(isSuccess(200) && isSuccess(201) && isSuccess(204)).toBe(true);
    expect(isSuccess(304) || isSuccess(199)).toBe(false);
  });

  test('404·403 은 접근 불가, 한도는 따로', async () => {
    server
      .on('GET /repos/own/hidden', json(404, '{"message": "Not Found"}'))
      .on('GET /repos/own/limited', json(403, '{"message": "API rate limit exceeded"}', { 'x-ratelimit-remaining': '0' }))
      .on('GET /repos/own/secondary', json(429, '{"message": "slow down"}'))
      .on('GET /repos/own/denied', json(403, '{"message": "Resource not accessible by personal access token"}'))
      .on('GET /repos/own/html', { status: 502, body: '<html>Bad Gateway</html>' });
    expect((await failure(() => client().project('own/hidden'))).kind).toBe('NOT_ACCESSIBLE');
    expect((await failure(() => client().project('own/limited'))).kind).toBe('RATE_LIMITED');
    expect((await failure(() => client().project('own/secondary'))).kind).toBe('RATE_LIMITED');
    expect((await failure(() => client().project('own/denied'))).kind).toBe('NOT_ACCESSIBLE');
    // JSON 이 아닌 본문은 문구 없이 상태 코드만
    expect((await failure(() => client().project('own/html'))).message).toBe('GitHub 502 오류');
  });

  test('실패 종류 가르기', () => {
    expect(classify(403, false, true, '')).toBe('RATE_LIMITED');
    expect(classify(403, false, false, 'You have exceeded a secondary rate limit')).toBe('RATE_LIMITED');
    expect(classify(403, false, false, null)).toBe('NOT_ACCESSIBLE');
    expect(classify(422, false, false, '')).toBe('REJECTED');
    expect(classify(409, true, false, '')).toBe('REJECTED');
    expect(classify(500, false, false, '')).toBe('OTHER');
  });

  test('브랜치: 404 면 없음', async () => {
    server.on('GET /repos/own/repo/branches/main', json(200, '{"name": "main"}'));
    expect(await client().branchExists('own/repo', 'main')).toBe(true);
    expect(await client().branchExists('own/repo', 'nope')).toBe(false);
    expect(await client().branchExists('own/repo', ' ')).toBe(false);
  });

  test('브랜치 목록: 검색어로 거른다', async () => {
    server.on('GET /repos/own/repo/branches', json(200, '[{"name":"main"},{"name":"feature/Login"},{"name":"fix/1"}]'));
    expect(await client().branches('own/repo', 'login')).toEqual(['feature/Login']);
    expect(await client().branches('own/repo', null)).toHaveLength(3);
  });

  test('이슈 등록: 라벨을 배열로 보낸다', async () => {
    server.on(
      'POST /repos/own/repo/issues',
      json(201, '{"number": 5, "title": "t", "html_url": "https://github.com/own/repo/issues/5", "labels": [{"name":"ai-fix"}]}'),
    );
    const created = await client().createIssue('own/repo', 't', '본문', 'ai-fix, bug');
    expect(created.iid).toBe(5);
    expect(JSON.parse(server.last.body)).toEqual({ title: 't', body: '본문', labels: ['ai-fix', 'bug'] });
    await client().createIssue('own/repo', 't', null, ' ');
    expect(JSON.parse(server.last.body)).toEqual({ title: 't', body: '' });
  });

  test('이슈 코멘트 조회·작성', async () => {
    server
      .on(
        'GET /repos/own/repo/issues/7/comments',
        json(200, '[{"user": {"login": "alice"}, "author_association": "OWNER", "body": "재현됨"}]'),
      )
      .on('POST /repos/own/repo/issues/7/comments', json(201, '{"id": 1}'));
    expect(await client().issueNotes('own/repo', 7, 30)).toEqual(['alice: 재현됨']);
    await client().comment('own/repo', 7, '푸시했습니다');
    expect(JSON.parse(server.last.body)).toEqual({ body: '푸시했습니다' });
  });

  test('PR 은 Draft 로, 받은 base 로 만든다', async () => {
    server.on('POST /repos/own/repo/pulls', json(201, '{"number": 8, "html_url": "https://github.com/own/repo/pull/8"}'));
    const pr = await client().openPullRequest('own/repo', 'fix/12', 'trunk', 'Draft: fix: 제목', '본문', true);
    expect(pr.url).toBe('https://github.com/own/repo/pull/8');
    expect(JSON.parse(server.last.body)).toEqual({ title: 'Draft: fix: 제목', head: 'fix/12', base: 'trunk', body: '본문', draft: true });
  });

  test('PR 만들기: 번호와 주소를 돌려주고 draft 를 인자로 받는다', async () => {
    server.on('POST /repos/own/repo/pulls', json(201, '{"number": 8, "html_url": "https://github.com/own/repo/pull/8"}'));
    expect(await client().openPullRequest('own/repo', 'fix/12', 'develop', 'fix: 제목', '본문', false)).toEqual({
      url: 'https://github.com/own/repo/pull/8',
      number: 8,
    });
    expect(JSON.parse(server.last.body)).toEqual({ title: 'fix: 제목', head: 'fix/12', base: 'develop', body: '본문', draft: false });
  });

  test('PR 실패(422): 원인을 남기고 던진다', async () => {
    server.on(
      'POST /repos/own/repo/pulls',
      json(422, '{"message": "Validation Failed", "errors": [{"message": "A pull request already exists"}]}'),
    );
    const e = await failure(() => client().openPullRequest('own/repo', 'fix/12', 'main', 't', 'b', true));
    expect(e.kind).toBe('REJECTED');
    expect(e.status).toBe(422);
    expect(e.message).toContain('Validation Failed');
    expect(e.message).not.toContain(TOKEN);
  });

  test('점검: 만료 헤더를 돌려주고 예외를 던지지 않는다', async () => {
    server
      .on('GET /user', json(200, '{"login": "alice"}', { [EXPIRATION_HEADER]: '2026-12-31 03:46:04 UTC' }))
      .on('GET /repos/own/gone', json(404, '{"message": "Not Found"}'));
    const ok = await client().probe('/user');
    const gone = await client().probeRepo('own/gone');
    expect(ok).toMatchObject({ ok: true, kind: null, tokenExpiration: '2026-12-31 03:46:04 UTC' });
    expect(gone).toMatchObject({ ok: false, kind: 'NOT_ACCESSIBLE', status: 404, tokenExpiration: null });
  });

  test('점검: 받아들이는 권한 머리글을 돌려준다(빠진 권한 안내용)', async () => {
    server.on(
      'GET /repos/own/repo/actions/workflows',
      json(403, '{"message":"Resource not accessible by personal access token"}', { 'X-Accepted-GitHub-Permissions': 'actions=read' }),
    );
    const p = await client().probe('/repos/own/repo/actions/workflows?per_page=1');
    expect(p).toMatchObject({ ok: false, status: 403, acceptedPermissions: 'actions=read' });
    // 머리글이 없거나 응답이 없으면 null, 형식이 틀린 저장소도
    expect((await client().probe('/user')).acceptedPermissions).toBeNull();
    expect((await client().probeRepo('../etc')).acceptedPermissions).toBeNull();
  });

  test('응답이 없으면 무한정 기다리지 않고 제한 시간에 실패한다', async () => {
    server.on('GET /repos/own/slow', { status: 200, body: '{"id": 1}', delayMs: 3_000 });
    const fast = new GitHubClient(githubConfig(TOKEN, server.url), { timeoutMs: 300 });
    const started = Date.now();
    const e = await failure(() => fast.project('own/slow'));
    expect(e.kind).toBe('NETWORK');
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(e.message).not.toContain(TOKEN);
  });

  test('저장소 이름은 호출 전에 확인한다', async () => {
    for (const repo of ['../etc/passwd', 'justname', 'a/b/c', 'own/repo?x=1', 'own/re po']) {
      await expect(client().project(repo)).rejects.toThrow('owner/repo');
    }
    expect(server.requests).toHaveLength(0);
  });

  test('토큰이 없으면 Authorization 헤더를 보내지 않는다', async () => {
    server.on('GET /repos/own/repo', json(200, '{"id": 1, "full_name": "own/repo"}'));
    await client(true, '').project('own/repo');
    expect(server.last.authorization).toBeNull();
  });
});

describe('GitHub 클라이언트의 보호', () => {
  test('신뢰 작성자는 OWNER·MEMBER·COLLABORATOR 뿐', () => {
    expect(isTrustedAssociation('OWNER')).toBe(true);
    expect(isTrustedAssociation('member')).toBe(true);
    expect(isTrustedAssociation('COLLABORATOR')).toBe(true);
    for (const other of ['CONTRIBUTOR', 'NONE', 'FIRST_TIMER', '', null]) {
      expect(isTrustedAssociation(other)).toBe(false);
    }
  });

  const notes = () =>
    server.on(
      'GET /repos/own/repo/issues/3/comments',
      json(
        200,
        `[{"user": {"login": "owner"}, "author_association": "OWNER", "body": "믿는 글"},
          {"user": {"login": "stranger"}, "author_association": "NONE", "body": "주입 시도"},
          {"user": {"login": "contrib"}, "author_association": "CONTRIBUTOR", "body": "기여자 글"},
          {"user": {"login": "member"}, "author_association": "MEMBER", "body": "멤버 글"}]`,
      ),
    );

  test('코멘트는 기본으로 신뢰 작성자의 것만 남긴다', async () => {
    notes();
    expect(await client(true).issueNotes('own/repo', 3, 30)).toEqual(['owner: 믿는 글', 'member: 멤버 글']);
  });

  test('신뢰 확인을 끄면 코멘트를 모두 남긴다', async () => {
    notes();
    expect(await client(false).issueNotes('own/repo', 3, 30)).toHaveLength(4);
    expect(client(true).requiresTrustedAuthor()).toBe(true);
    expect(client(false).requiresTrustedAuthor()).toBe(false);
  });

  test('저장소 이름의 . 과 .. 조각을 거부한다', () => {
    for (const repo of ['../repo', 'own/..', './.']) {
      expect(() => ownerRepo(repo)).toThrow();
    }
    expect(ownerRepo(' own/repo.v2 ')).toEqual(['own', 'repo.v2']);
  });

  test('점검: 형식이 틀린 저장소는 GitHub 를 부르지 않는다', async () => {
    const p = await client().probeRepo('own/repo/../../user');
    expect(p.ok).toBe(false);
    expect(p.kind).toBe('REJECTED');
    expect(server.requests).toHaveLength(0);
  });

  test('너무 큰 응답은 거부한다', async () => {
    server.on('GET /repos/own/repo/issues/3/comments', json(200, `[${'1,'.repeat(MAX_RESPONSE_BYTES / 2 + 10)}1]`));
    expect((await failure(() => client().issueNotes('own/repo', 3, 30))).kind).toBe('NETWORK');
  });

  test('내 저장소 목록: 오류 글에 토큰이 없다', async () => {
    for (const status of [401, 403, 500]) {
      server.on('GET /user/repos', json(status, `{"message":"denied ${TOKEN}"}`));
      const e = await failure(() => client().ownRepos());
      expect(e.message).not.toContain(TOKEN);
      expect(e.message).toContain('***');
    }
    expect(server.last.authorization).toBe(`Bearer ${TOKEN}`); // 토큰은 헤더로만 간다
  });

  test('내 저장소 목록: 토큰이 없으면 요청 전에 실패한다', async () => {
    const e = await failure(() => client(true, '').ownRepos());
    expect(e.kind).toBe('UNAUTHORIZED');
    expect(server.requests).toHaveLength(0);
  });

  test('https 가 아닌 주소로는 토큰도 요청도 보내지 않는다', async () => {
    let called = 0;
    const insecure = new GitHubClient(githubConfig(TOKEN, 'http://git.example.invalid'), {
      fetch: (async () => {
        called++;
        return new Response('{}');
      }) as unknown as typeof fetch,
    });
    const e = await failure(() => insecure.project('own/repo'));
    expect(e.kind).toBe('NETWORK');
    expect(e.message).toContain('https');
    expect(called).toBe(0);
  });

  test('다른 곳으로 넘기는 응답을 따라가지 않는다', async () => {
    const other = new FakeGitHubServer();
    try {
      other.on('GET /stolen', json(200, '{"id": 9}'));
      server.on('GET /repos/own/moved', { status: 302, body: '', headers: { Location: `${other.url}/stolen` } });
      await expect(client().project('own/moved')).rejects.toThrow('GitHub 302 저장소가 옮겨졌거나 이름이 바뀜');
      await Bun.sleep(50);
      expect(other.requests).toHaveLength(0);
    } finally {
      other.close();
    }
  });
});

describe('내 저장소 목록', () => {
  const page = (n: number, owner = 'User') =>
    `[${Array.from({ length: n }, (_, i) => `{"full_name":"me/r${i}","owner":{"type":"${owner}"},"default_branch":"main","private":true,"updated_at":"2026-01-01T00:00:00Z","html_url":"https://github.com/me/r${i}"}`).join(',')}]`;

  test('개인 소유만 남기고, 100개 미만이면 한 쪽에서 멈춘다', async () => {
    server.on(
      'GET /user/repos',
      json(
        200,
        `[{"full_name":"me/a","owner":{"type":"User"},"archived":true,"fork":true},{"full_name":"org/b","owner":{"type":"Organization"}}]`,
      ),
    );
    const list = await client().ownRepos();
    expect(list.truncated).toBe(false);
    expect(list.repos).toEqual([
      { path: 'me/a', defaultBranch: 'main', isPrivate: false, archived: true, fork: true, updatedAt: '', webUrl: '' },
    ]);
    expect(server.requests).toHaveLength(1);
    expect(server.last.pathAndQuery).toBe('/user/repos?affiliation=owner&sort=updated&per_page=100&page=1');
  });

  test('다음 쪽 링크가 있는 동안 이어 받는다', async () => {
    server
      .on('GET /user/repos?affiliation=owner&sort=updated&per_page=100&page=1', json(200, page(100), { Link: '<x>; rel="next"' }))
      .on('GET /user/repos?affiliation=owner&sort=updated&per_page=100&page=2', json(200, page(3)));
    const list = await client().ownRepos();
    expect(list.repos).toHaveLength(103);
    expect(list.truncated).toBe(false);
    expect(server.requests).toHaveLength(2);
  });

  test('100개여도 다음 쪽 링크가 없으면 멈춘다', async () => {
    server.on('GET /user/repos', json(200, page(100)));
    expect((await client().ownRepos()).repos).toHaveLength(100);
    expect(server.requests).toHaveLength(1);
  });

  test('상한 쪽 수에서 잘리면 알린다', async () => {
    server.on('GET /user/repos', json(200, page(100), { Link: '<x>; rel="next"' }));
    const list = await client().ownRepos();
    expect(server.requests).toHaveLength(10);
    expect(list.repos).toHaveLength(1000);
    expect(list.truncated).toBe(true);
  });
});

describe('PR 뒤 자동화 호출', () => {
  const HEAD = 'a'.repeat(40);
  const node = (name: string, conclusion: string) =>
    `{"__typename":"CheckRun","name":"${name}","status":"COMPLETED","conclusion":"${conclusion}","isRequired":false,"detailsUrl":null,"databaseId":1}`;
  const gql = (nodes: string[], next: string | null) =>
    json(
      200,
      `{"data":{"repository":{"pullRequest":{"state":"OPEN","merged":false,"headRefOid":"${HEAD}","baseRefName":"develop","mergeStateStatus":"BLOCKED","mergeCommit":null,
      "commits":{"nodes":[{"commit":{"oid":"${HEAD}","statusCheckRollup":{"state":"PENDING","contexts":{"pageInfo":{"hasNextPage":${next !== null},"endCursor":${next === null ? 'null' : `"${next}"`}},
      "nodes":[${nodes.join(',')}]}}}}]}}}}}`,
    );

  test('PR 상태: GraphQL 을 쪽 넘겨 읽고 미리보기 머리글·변수를 보낸다', async () => {
    server.queue('POST /graphql', gql([node('a', 'SUCCESS')], 'C1'), gql([node('b', 'FAILURE')], null));
    const st = await client().pullStatus('own/repo', 8);
    expect(st.checks.map((c) => c.name)).toEqual(['a', 'b']);
    expect(st).toMatchObject({ headRefOid: HEAD, baseRef: 'develop', mergeStateStatus: 'BLOCKED', truncated: false });
    const posts = server.requests.filter((r) => r.pathAndQuery === '/graphql');
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[0]!.body).variables).toEqual({ owner: 'own', name: 'repo', number: 8, cursor: null });
    expect(JSON.parse(posts[1]!.body).variables.cursor).toBe('C1');
    expect(posts[0]!.accept).toContain('application/vnd.github.merge-info-preview+json');
    expect(posts[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('PR 상태: 5쪽을 넘으면 거기서 멈추고 다 못 읽었다고 적는다', async () => {
    server.queue('POST /graphql', ...Array.from({ length: 6 }, (_, i) => gql([node(`c${i}`, 'SUCCESS')], `C${i + 1}`)));
    const st = await client().pullStatus('own/repo', 8);
    expect(st.checks).toHaveLength(5);
    expect(st.truncated).toBe(true);
  });

  test('PR 상태: 쪽을 넘기는 사이 head 가 바뀌면 두 커밋의 체크를 섞지 않고 실패한다', async () => {
    const pushed = gql([node('b', 'SUCCESS')], null);
    server.queue('POST /graphql', gql([node('a', 'FAILURE')], 'C1'), { ...pushed, body: pushed.body.replaceAll(HEAD, 'b'.repeat(40)) });
    const e = await failure(() => client().pullStatus('own/repo', 8));
    expect(e.message).toContain('PR head 가 바뀌었습니다');
    expect(server.requests).toHaveLength(2);
  });

  test('PR 상태: 200 에 errors 가 있으면 실패', async () => {
    server.on('POST /graphql', json(200, '{"errors":[{"message":"Something went wrong"}]}'));
    const e = await failure(() => client().pullStatus('own/repo', 8));
    expect(e.message).toContain('GraphQL 오류: Something went wrong');
  });

  test('PR 상태: PR 은 읽혔는데 errors 가 섞였으면(부분 오류) 실패가 아니라 체크 오류로 돌려준다 — 글에 토큰이 없다', async () => {
    const partial = (errors: string, next: string | null) => {
      const body = JSON.parse(gql([node('a', 'SUCCESS')], next).body) as Record<string, unknown>;
      return json(200, JSON.stringify({ ...body, errors: JSON.parse(errors) }));
    };
    server.on(
      'POST /graphql',
      partial(
        `[{"type":"FORBIDDEN","path":["repository","pullRequest","commits"],"message":"Resource not accessible\\n by ${TOKEN}"}]`,
        null,
      ),
    );
    const st = await client().pullStatus('own/repo', 8);
    expect(st).toMatchObject({ state: 'OPEN', headRefOid: HEAD, mergeStateStatus: 'BLOCKED', truncated: false });
    expect(st.checks.map((c) => c.name)).toEqual(['a']);
    expect(st.checksError).toBe('Resource not accessible by ***');
    // 뒤 쪽에서 난 오류도 남는다
    server.queue('POST /graphql', gql([node('a', 'SUCCESS')], 'C1'), partial('[{"message":"둘째 쪽을 읽지 못함"}]', null));
    expect((await client().pullStatus('own/repo', 8)).checksError).toBe('둘째 쪽을 읽지 못함');
    // 오류가 없으면 null
    server.queue('POST /graphql', gql([node('a', 'SUCCESS')], null));
    expect((await client().pullStatus('own/repo', 8)).checksError).toBeNull();
  });

  test('PR 상태: 2xx 가 아니면 실패, 오류 글에 토큰이 없다', async () => {
    server.on('POST /graphql', json(502, `{"message":"bad gateway ${TOKEN}"}`));
    const e = await failure(() => client().pullStatus('own/repo', 8));
    expect(e.status).toBe(502);
    expect(e.message).not.toContain(TOKEN);
  });

  test('필수 체크: rulesets(쪽을 넘겨)와 고전 보호를 합친다, 규칙 API 가 없으면(404 — 옛 GHES) 고전 보호만', async () => {
    const rule = (context: string) =>
      `{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"${context}"}]}}`;
    const first = Array.from({ length: 100 }, (_, i) => (i === 0 ? rule('test') : '{"type":"deletion"}')).join(',');
    server
      .on('GET /repos/own/repo/rules/branches/develop?per_page=100&page=1', json(200, `[${first}]`))
      .on('GET /repos/own/repo/rules/branches/develop?per_page=100&page=2', json(200, `[${rule('lint')}]`))
      .on(
        'GET /repos/own/repo/branches/develop',
        json(
          200,
          '{"name":"develop","protected":true,"protection":{"required_status_checks":{"contexts":["test","build"],"checks":[{"context":"e2e"}]}}}',
        ),
      );
    expect((await client().requiredChecks('own/repo', 'develop')).sort()).toEqual(['build', 'e2e', 'lint', 'test']);
    server.on('GET /repos/own/repo/branches/main', json(200, '{"name":"main","protected":false}'));
    expect(await client().requiredChecks('own/repo', 'main')).toEqual([]); // 규칙 API 404 + 보호 없음
  });

  test('필수 체크: 규칙을 쓸 수 없는 요금제의 403(무료 요금제의 비공개 저장소)은 「규칙 없음」 — 고전 보호만 본다', async () => {
    // 실제 GitHub 의 응답 그대로(2026-12 실측)
    const upgrade =
      '{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/repos/rules#get-rules-for-a-branch","status":"403"}';
    server
      .on('GET /repos/own/repo/rules/branches/develop', json(403, upgrade))
      .on(
        'GET /repos/own/repo/branches/develop',
        json(
          200,
          '{"name":"develop","protected":false,"protection":{"enabled":false,"required_status_checks":{"enforcement_level":"off","contexts":[],"checks":[]}}}',
        ),
      );
    expect(await client().requiredChecks('own/repo', 'develop')).toEqual([]);
    // 같은 403 이라도 브랜치 읽기에서 나오면 던진다(규칙 API 에서만 「규칙 없음」으로 읽는다)
    server.on('GET /repos/own/repo/rules/branches/main', json(403, upgrade)).on('GET /repos/own/repo/branches/main', json(403, upgrade));
    expect((await failure(() => client().requiredChecks('own/repo', 'main'))).status).toBe(403);
  });

  test('필수 체크: 읽지 못하면 삼키지 않고 던진다 — 부르는 쪽이 「모름」(CI 있음)으로 본다', async () => {
    server.on('GET /repos/own/repo/rules/branches/main', json(403, `{"message":"Resource not accessible ${TOKEN}"}`));
    const e = await failure(() => client().requiredChecks('own/repo', 'main'));
    expect(e.status).toBe(403);
    expect(e.message).not.toContain(TOKEN);
    // 규칙 API 가 404 여도 브랜치를 읽지 못하면 던진다
    server.on('GET /repos/own/repo/branches/gone', json(404, '{"message":"Branch not found"}'));
    expect((await failure(() => client().requiredChecks('own/repo', 'gone'))).status).toBe(404);
  });

  test('브랜치 이름의 / 는 경로에 그대로 둔다(%2F 로 바꾸지 않는다) — 그 밖의 특수 문자는 조각마다 인코딩', async () => {
    server
      .on('GET /repos/own/repo/rules/branches/release/1.0', json(200, '[]'))
      .on('GET /repos/own/repo/branches/release/1.0', json(200, '{"name":"release/1.0"}'));
    expect(await client().requiredChecks('own/repo', 'release/1.0')).toEqual([]);
    expect(await client().branchExists('own/repo', 'release/1.0')).toBe(true);
    expect(await client().branchExists('own/repo', 'feat/a#b')).toBe(false); // 404
    expect(server.requests.map((r) => r.pathAndQuery)).toEqual([
      '/repos/own/repo/rules/branches/release/1.0?per_page=100&page=1',
      '/repos/own/repo/branches/release/1.0',
      '/repos/own/repo/branches/release/1.0',
      '/repos/own/repo/branches/feat/a%23b',
    ]);
    // 경로를 바꾸는 조각은 보내지 않는다
    expect((await failure(() => client().requiredChecks('own/repo', 'a/../b'))).message).toContain('브랜치 이름이 올바르지 않습니다');
    expect(server.requests).toHaveLength(4);
  });

  test('워크플로: 꺼진(disabled_*) 경로만 쪽을 넘겨 끝까지 모은다, 실패면 null', async () => {
    const many = Array.from(
      { length: 100 },
      (_, i) => `{"path":".github/workflows/w${i}.yml","state":"${i === 5 ? 'disabled_inactivity' : 'active'}"}`,
    ).join(',');
    server
      .on('GET /repos/own/repo/actions/workflows?per_page=100&page=1', json(200, `{"total_count":102,"workflows":[${many}]}`))
      .on(
        'GET /repos/own/repo/actions/workflows?per_page=100&page=2',
        json(
          200,
          '{"total_count":102,"workflows":[{"path":".github/workflows/old.yml","state":"disabled_manually"},{"path":".github/workflows/gone.yml","state":"deleted"}]}',
        ),
      );
    expect([...(await client().disabledWorkflows('own/repo'))!].sort()).toEqual(['.github/workflows/old.yml', '.github/workflows/w5.yml']);
    expect(await client().disabledWorkflows('own/other')).toBeNull();
  });

  test('작업 로그: 넘겨받은 주소를 토큰 없이 받아 끝 N줄만', async () => {
    server
      .on('GET /repos/own/repo/actions/jobs/55/logs', json(302, '', { Location: `${server.url}/blob/55.txt` }))
      .on('GET /blob/55.txt', { status: 200, body: Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n') });
    const tail = await client().jobLogTail('own/repo', 55, 3);
    expect(tail).toBe('line 297\nline 298\nline 299');
    const blob = server.requests.find((r) => r.pathAndQuery === '/blob/55.txt')!;
    expect(blob.authorization).toBeNull(); // 토큰을 넘긴 주소로 보내지 않는다
  });

  test('작업 로그: 넘긴 주소가 http(로컬 아님)이거나 받기가 실패하면 null', async () => {
    server.on('GET /repos/own/repo/actions/jobs/56/logs', json(302, '', { Location: 'http://logs.example.invalid/56' }));
    expect(await client().jobLogTail('own/repo', 56, 3)).toBeNull();
    expect(await client().jobLogTail('own/repo', 57, 3)).toBeNull(); // 404
    expect(server.requests.some((r) => r.pathAndQuery.includes('example.invalid'))).toBe(false);
  });

  test('작업 로그: 상한보다 큰 로그도 끝부분만 읽는다', async () => {
    const big = `${'x'.repeat(MAX_LOG_BYTES)}\nlast line`;
    server
      .on('GET /repos/own/repo/actions/jobs/58/logs', json(302, '', { Location: `${server.url}/blob/58.txt` }))
      .on('GET /blob/58.txt', { status: 200, body: big });
    expect(await client().jobLogTail('own/repo', 58, 1)).toBe('last line');
  });

  test('작업 로그: 받는 상한을 넘으면 거기까지의 끝을 로그의 끝인 것처럼 주지 않는다(null)', async () => {
    const body = (chunks: string[]) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) {
              controller.enqueue(new TextEncoder().encode(c));
            }
            controller.close();
          },
        }),
      );
    const text = (bytes: Uint8Array | null) => (bytes === null ? null : new TextDecoder().decode(bytes));
    // 상한 안: 끝 keep 바이트
    expect(text(await readTail(body(['aaaa', 'bbbb', 'cc']), 4, 10))).toBe('bbcc');
    expect(text(await readTail(body(['aaaa', 'bbbb', 'cc']), 100, 10))).toBe('aaaabbbbcc');
    // 상한을 넘음: 앞 12바이트의 끝('cccc')은 로그의 끝('END')이 아니다
    expect(await readTail(body(['aaaa', 'bbbb', 'cccc', 'END']), 4, 10)).toBeNull();
    expect(text(await readTail(new Response(null), 4, 10))).toBe('');
  });

  test('병합: sha·방식을 보내고 응답 코드를 나눈다', async () => {
    server.on(
      'PUT /repos/own/repo/pulls/8/merge',
      json(200, `{"sha":"${'m'.repeat(40)}","merged":true,"message":"Pull Request successfully merged"}`),
    );
    expect(await client().mergePullRequest('own/repo', 8, HEAD, 'squash')).toEqual({ merged: true, sha: 'm'.repeat(40) });
    expect(JSON.parse(server.last.body)).toEqual({ sha: HEAD, merge_method: 'squash' });

    const cases: [number, string][] = [
      [409, 'HEAD_CHANGED'],
      [405, 'NOT_MERGEABLE'],
      [422, 'REJECTED'],
      [403, 'FORBIDDEN'],
      [404, 'REJECTED'],
      [502, 'UNKNOWN'],
    ];
    for (const [status, kind] of cases) {
      server.on('PUT /repos/own/repo/pulls/9/merge', json(status, `{"message":"Head branch was modified ${TOKEN}"}`));
      const r = await client().mergePullRequest('own/repo', 9, HEAD, 'merge');
      expect(r, String(status)).toMatchObject({ merged: false, status, kind });
      expect(r.merged ? '' : r.message).not.toContain(TOKEN);
    }
  });

  test('병합: 연결 실패도 예외 없이 UNKNOWN', async () => {
    const fast = new GitHubClient(githubConfig(TOKEN, server.url), { timeoutMs: 200 });
    server.on('PUT /repos/own/repo/pulls/10/merge', { status: 200, body: '{}', delayMs: 1_000 });
    expect(await fast.mergePullRequest('own/repo', 10, HEAD, 'merge')).toMatchObject({ merged: false, status: -1, kind: 'UNKNOWN' });
  });

  test('이슈 닫기·브랜치 지우기·저장소 병합 옵션', async () => {
    server
      .on('PATCH /repos/own/repo/issues/12', json(200, '{"number":12,"state":"closed"}'))
      .on('DELETE /repos/own/repo/git/refs/heads/fix/12', { status: 204, body: '' })
      .on('DELETE /repos/own/repo/git/refs/heads/fix/13', json(422, '{"message":"Reference does not exist"}'))
      .on(
        'GET /repos/own/repo',
        json(200, '{"id":1,"allow_merge_commit":false,"allow_squash_merge":true,"allow_rebase_merge":true,"delete_branch_on_merge":true}'),
      );
    await client().closeIssue('own/repo', 12);
    expect(JSON.parse(server.requests.find((r) => r.method === 'PATCH')!.body)).toEqual({ state: 'closed', state_reason: 'completed' });
    expect(await client().deleteBranch('own/repo', 'fix/12')).toBe(true); // 경로의 / 는 그대로 둔다
    expect(await client().deleteBranch('own/repo', 'fix/13')).toBe(false);
    expect(await client().mergeOptions('own/repo')).toEqual({ merge: false, squash: true, rebase: true, deleteBranchOnMerge: true });
  });

  test('저장소 병합 옵션: 쓰기 권한이 없어 값이 빠지면 null', async () => {
    server.on('GET /repos/own/repo', json(200, '{"id":1}'));
    expect(await client().mergeOptions('own/repo')).toEqual({ merge: null, squash: null, rebase: null, deleteBranchOnMerge: null });
  });

  test('병합 방식 고르기: 설정 → 허용된 것 merge → squash → rebase → 모르면 merge', () => {
    const opts = (merge: boolean | null, squash: boolean | null, rebase: boolean | null) => ({
      merge,
      squash,
      rebase,
      deleteBranchOnMerge: null,
    });
    expect(pickMethod('rebase', opts(true, true, true))).toBe('rebase');
    expect(pickMethod(null, opts(false, true, true))).toBe('squash');
    expect(pickMethod(null, opts(false, false, true))).toBe('rebase');
    expect(pickMethod(null, opts(null, null, null))).toBe('merge');
    expect(pickMethod(null, null)).toBe('merge');
  });
});
