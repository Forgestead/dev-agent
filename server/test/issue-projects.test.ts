import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { githubConfig } from '../src/config/github.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { GitHubClient } from '../src/issue/github-client.ts';
import { projectSettingsOf, readProjectSettings, writeProjectSettings } from '../src/issue/project-settings.ts';
import {
  IssueProjects,
  MAX_PROJECTS,
  MAX_REQUEST_PATHS,
  PROJECT_CACHE_MS,
  projectPolicyChanges,
  type ProjectsGitHub,
  readIssueProjects,
  REPO_FAILURE_CACHE_MS,
  type RepoListResult,
  writeIssueProjects,
} from '../src/issue/projects.ts';
import { DONE, FIXING, REVIEW_WAIT } from '../src/issue/session.ts';
import { IssueSessionStore } from '../src/issue/session-store.ts';
import { Settings } from '../src/setting/settings.ts';
import { FakeGitHubServer, json, type Reply } from './support/fake-github.ts';

/**
 * 대상 프로젝트 목록과 「GitHub에서 고르기」. Java `RepoPickerTest`(TC-026)의 사례 + 설정 저장 규칙(`SettingServiceLegacyKeyTest`).
 * 가짜 HTTP 서버와 메모리 DB 만 쓴다(실제 GitHub 호출 없음).
 */
const TOKEN = 'test-token-value-123'; // 시험용 가짜 값
const PAGE_KEY = 'GET /user/repos?affiliation=owner&sort=updated&per_page=100&page=';
const CONFIG = { projects: [] as string[], label: 'ai-fix' };

let server: FakeGitHubServer;
let database: AppDatabase;
let settings: Settings;
let sessions: IssueSessionStore;
let scans: number;
let now: number;
let projects: IssueProjects;

beforeEach(() => {
  server = new FakeGitHubServer();
  database = openMemoryDatabase();
  settings = new Settings(database.db);
  sessions = new IssueSessionStore(database.db);
  scans = 0;
  now = 1_000_000;
  projects = newProjects(TOKEN);
});
afterEach(() => {
  server.close();
  database.close();
});

function newProjects(
  token: string | undefined,
  config: { projects: string[]; label: string } = CONFIG,
  github?: ProjectsGitHub,
): IssueProjects {
  const client = github ?? new GitHubClient(githubConfig(token, server.url));
  const p = new IssueProjects(config, client, settings, sessions, () => now);
  p.setOnAdded(() => {
    scans++;
  });
  return p;
}

/** 저장된 대상 목록(`bot_setting.projects`)을 그대로 읽는다. */
const stored = (): string[] => (settings.get('projects') ?? '').split(',').filter((s) => s !== '');
/** 저장된 대상 목록을 통째로 바꾼다. */
const store = (...paths: string[]): void => settings.set('projects', paths.join(','));

function repoJson(path: string, ownerType: string, archived: boolean, fork: boolean, isPrivate: boolean): string {
  return JSON.stringify({
    full_name: path,
    default_branch: 'trunk',
    private: isPrivate,
    archived,
    fork,
    updated_at: '2026-11-20T01:02:03Z',
    html_url: `https://github.com/${path}`,
    owner: { type: ownerType },
  });
}

function page(prefix: string, count: number): string {
  const items: string[] = [];
  for (let i = 0; i < count; i++) {
    items.push(repoJson(`me/${prefix}${i}`, 'User', false, false, false));
  }
  return `[${items.join(',')}]`;
}

const withNext = (reply: Reply): Reply => ({
  ...reply,
  headers: {
    ...reply.headers,
    Link: '<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=9>; rel="last"',
  },
});

function stubProject(path: string, id: number, ownerType = 'User', delayMs = 0): void {
  server.on(`GET /repos/${path}`, {
    ...json(
      200,
      JSON.stringify({ id, full_name: path, default_branch: 'main', html_url: `https://github.com/${path}`, owner: { type: ownerType } }),
    ),
    delayMs,
  });
}

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i);
const reason = (res: RepoListResult): string => (res.ok ? '' : res.reason);

describe('대상 프로젝트 — 내 저장소 목록(TC-026 ①)', () => {
  test('쪽을 이어 붙이고 조직 저장소를 빼고 지금 대상을 표시한다', async () => {
    const first = [
      repoJson('me/priv', 'User', false, false, true),
      repoJson('org/orgrepo', 'Organization', false, false, false),
      repoJson('me/old', 'User', true, true, false),
    ];
    for (const i of range(97)) {
      first.push(repoJson(`me/r${i}`, 'User', false, false, false));
    }
    server.on(`${PAGE_KEY}1`, withNext(json(200, `[${first.join(',')}]`)));
    server.on(`${PAGE_KEY}2`, json(200, `[${repoJson('Me/Second', 'User', false, false, false)}]`));
    store('me/PRIV');

    const res = await projects.repoList(false);

    expect(res.ok).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.pathAndQuery).toContain('affiliation=owner');
    expect(server.requests[0]!.pathAndQuery).toContain('per_page=100');
    const list = res.repos;
    expect(list).toHaveLength(100); // 99 + 1 (조직 1개 제외)
    expect(list.some((r) => r.path === 'org/orgrepo')).toBe(false);
    expect(list[0]).toEqual({
      path: 'me/priv',
      defaultBranch: 'trunk',
      private: true,
      archived: false,
      fork: false,
      updatedAt: '2026-11-20T01:02:03Z',
      webUrl: 'https://github.com/me/priv',
      selected: true, // 대소문자 무시
    });
    expect(list[1]!.archived).toBe(true);
    expect(list[1]!.fork).toBe(true);
    expect(list[1]!.selected).toBe(false);
    expect(res.truncated).toBe(false);
    expect(res.max).toBe(50);
    // 화면이 읽는 키와 순서(Java 의 LinkedHashMap 과 같다)
    expect(Object.keys(res)).toEqual(['max', 'ok', 'repos', 'truncated']);
    expect(Object.keys(list[0]!)).toEqual(['path', 'defaultBranch', 'private', 'archived', 'fork', 'updatedAt', 'webUrl', 'selected']);
  });

  test('10쪽에서 멈추고 잘렸음을 알린다', async () => {
    for (let p = 1; p <= 12; p++) {
      server.on(`${PAGE_KEY}${p}`, withNext(json(200, page(`p${p}_`, 100))));
    }

    const res = await projects.repoList(false);

    expect(server.requests).toHaveLength(10);
    expect(res.repos).toHaveLength(1000);
    expect(res.truncated).toBe(true);
  });

  test('쪽이 꽉 찼어도 next 링크가 없으면 멈춘다', async () => {
    server.on(`${PAGE_KEY}1`, json(200, page('a', 100)));

    const res = await projects.repoList(false);

    expect(server.requests).toHaveLength(1);
    expect(res.repos).toHaveLength(100);
    expect(res.truncated).toBe(false);
  });

  test('60초 동안 캐시를 쓰고 refresh 는 캐시를 건너뛴다', async () => {
    server.on(`${PAGE_KEY}1`, json(200, page('a', 2)));

    await projects.repoList(false);
    await projects.repoList(false);
    expect(server.requests).toHaveLength(1);

    store('me/a0');
    const third = await projects.repoList(false); // 캐시여도 selected 는 지금 목록으로
    expect(server.requests).toHaveLength(1);
    expect(third.repos[0]!.selected).toBe(true);

    now += 11_000; // R4: 마지막 시도 10초 뒤부터 refresh 허용
    await projects.repoList(true);
    expect(server.requests).toHaveLength(2);

    now += 61_000;
    await projects.repoList(false);
    expect(server.requests).toHaveLength(3);
  });

  test('동시에 온 조회는 GitHub 를 한 번만 부른다', async () => {
    server.on(`${PAGE_KEY}1`, { ...json(200, page('a', 2)), delayMs: 30 });

    const [a, b] = await Promise.all([projects.repoList(false), projects.repoList(false)]);

    expect(a.ok && b.ok).toBe(true);
    expect(b.repos).toHaveLength(2);
    expect(server.requests).toHaveLength(1);
  });
});

describe('대상 프로젝트 — 목록 조회 오류(TC-026 ②)', () => {
  test('토큰이 없으면 GitHub 를 부르지 않고 실패한다', async () => {
    const noToken = newProjects('');

    const res = await noToken.repoList(false);

    expect(res.ok).toBe(false);
    expect(reason(res)).toContain('토큰');
    expect(server.requests).toHaveLength(0);
    expect(res.repos).toHaveLength(0);
    expect(Object.keys(res)).toEqual(['max', 'ok', 'reason', 'repos', 'truncated']);
  });

  test('401 과 403 을 구분하고 토큰을 싣지 않는다', async () => {
    server.on(`${PAGE_KEY}1`, json(401, JSON.stringify({ message: `Bad credentials ${TOKEN}` })));
    const r401 = await projects.repoList(true);
    expect(r401.ok).toBe(false);
    expect(reason(r401)).toContain('유효하지 않거나 만료');

    now += 11_000;
    server.on(`${PAGE_KEY}1`, json(403, JSON.stringify({ message: `Resource not accessible ${TOKEN}` })));
    const r403 = await projects.repoList(true);
    expect(r403.ok).toBe(false);
    expect(reason(r403)).toContain('권한이 부족');
    expect(reason(r403)).toContain('***');

    now += 11_000;
    server.on(`${PAGE_KEY}1`, json(500, '{"message":"boom"}'));
    const r500 = await projects.repoList(true);
    expect(r500.ok).toBe(false);
    expect(reason(r500)).toContain('가져오지 못했습니다');

    for (const r of [r401, r403, r500]) {
      const text = JSON.stringify(r);
      expect(text).not.toContain(TOKEN);
      expect(text.toLowerCase()).not.toContain('bearer');
    }
  });

  test('GitHub 가 준 실패가 아니면 오류 글을 싣지 않는다', async () => {
    const broken: ProjectsGitHub = {
      hasToken: () => true,
      project: () => Promise.reject(new Error(`내부 오류 ${TOKEN}`)),
      ownRepos: () => Promise.reject(new Error(`내부 오류 ${TOKEN}`)),
      branchExists: () => Promise.reject(new Error(`내부 오류 ${TOKEN}`)),
    };
    const p = newProjects(TOKEN, CONFIG, broken);

    const res = await p.repoList(false);
    const set = await p.setProjects(['me/x']);

    expect(reason(res)).toBe('GitHub 저장소 목록을 가져오지 못했습니다.');
    expect(set.rejected).toEqual([{ path: 'me/x', reason: 'GitHub 에서 찾지 못했습니다.' }]);
  });

  test('실패는 잠깐만 기억하고 그 뒤에는 다시 시도한다', async () => {
    server.on(`${PAGE_KEY}1`, json(401, '{"message":"x"}'));
    await projects.repoList(false);
    server.on(`${PAGE_KEY}1`, json(200, page('a', 1)));

    expect((await projects.repoList(false)).ok).toBe(false); // R2: 30초 안에는 실패를 그대로(GitHub 재호출 없음)
    expect(server.requests).toHaveLength(1);
    now += REPO_FAILURE_CACHE_MS + 1;
    const res = await projects.repoList(false); // 30초 뒤에는 다시 시도

    expect(res.ok).toBe(true);
  });
});

describe('대상 프로젝트 — 일괄 저장(TC-026 ③)', () => {
  test('새 것은 넣고 빠진 것은 빼고 잘못된 것은 거부하며 스캔은 한 번만 건다', async () => {
    store('me/keep', 'me/drop');
    stubProject('me/newone', 7);
    stubProject('me/another', 8);

    const res = await projects.setProjects(['ME/keep', 'me/newone', 'me/ghost', 'not a repo', 'me/another', 'me/newone']);

    expect(stored()).toEqual(['me/keep', 'me/newone', 'me/another']);
    expect(res.added).toEqual(['me/newone', 'me/another']);
    expect(res.removed).toEqual(['me/drop']);
    expect(res.rejected.map((r) => r.path)).toEqual(['not a repo', 'me/ghost']);
    expect(scans).toBe(1); // 추가가 둘이어도 스캔은 한 번
    expect(res.result).toContain('추가 2');
    expect(res.result).toBe('대상 프로젝트 3개: 추가 2 · 삭제 1 · 거부 2 (진행 중인 세션은 끝까지 진행됩니다)');
    // 기존 대상(me/keep)은 GitHub 확인을 다시 하지 않는다
    expect(server.requests.some((r) => r.pathAndQuery.includes('me/keep'))).toBe(false);
    expect(Object.keys(res)).toEqual(['ok', 'result', 'added', 'removed', 'rejected']);
  });

  test('상한을 넘으면 GitHub 를 부르지 않고 전부 거부한다', async () => {
    store('me/keep');
    const wanted = range(MAX_PROJECTS + 1).map((i) => `me/r${i}`);

    const res = await projects.setProjects(wanted);

    expect(stored()).toEqual(['me/keep']);
    expect(server.requests).toHaveLength(0);
    expect(scans).toBe(0);
    expect(res.added).toHaveLength(0);
    expect(res.result).toContain('최대 50개');
  });

  test('올바른 경로가 상한을 넘어 전부 거부하면 ok=false', async () => {
    const wanted = range(MAX_PROJECTS + 1).map((i) => `me/r${i}`);

    expect((await projects.setProjects(wanted)).ok).toBe(false);
  });

  test('요청 원소 수가 상한을 넘어 전부 거부하면 ok=false', async () => {
    const wanted = range(MAX_REQUEST_PATHS + 1).map((i) => `me/r${i}`);

    expect((await projects.setProjects(wanted)).ok).toBe(false);
  });

  test('보통 저장·일부 거부·변화 없음은 ok=true', async () => {
    store('me/keep');
    stubProject('me/newone', 7);

    expect((await projects.setProjects(['me/keep', 'me/newone'])).ok).toBe(true);
    expect((await projects.setProjects(['me/keep', 'me/newone', 'me/ghost'])).ok).toBe(true);
    expect((await projects.setProjects(['me/keep', 'me/newone'])).ok).toBe(true);
  });

  test('딱 상한만큼은 받는다', async () => {
    const wanted = range(MAX_PROJECTS).map((i) => `me/r${i}`);
    wanted.forEach((path, i) => stubProject(path, i + 1));

    const res = await projects.setProjects(wanted);

    expect(stored()).toHaveLength(50);
    expect(res.added).toHaveLength(50);
    expect(scans).toBe(1);
  });

  test('경로 없이 보내면 대상을 비우고 스캔하지 않는다', async () => {
    store('me/a', 'me/b');

    const res = await projects.setProjects(null);

    expect(stored()).toHaveLength(0);
    expect(res.removed).toEqual(['me/a', 'me/b']);
    expect(scans).toBe(0);
  });

  test('거부만 있으면 아무것도 바꾸지 않고 스캔하지 않는다', async () => {
    store('me/keep');

    const res = await projects.setProjects(['me/keep', 'me/ghost']);

    expect(stored()).toEqual(['me/keep']);
    expect(scans).toBe(0);
    expect(res.rejected).toHaveLength(1);
    expect(res.removed).toHaveLength(0);
  });

  test('하나씩 추가도 상한에서 막힌다', async () => {
    store(...range(MAX_PROJECTS).map((i) => `me/r${i}`));
    stubProject('me/extra', 99);

    const msg = await projects.addProject('me/extra');

    expect(msg).toContain('최대 50개');
    expect(stored()).toHaveLength(50);
    expect(scans).toBe(0);
  });
});

describe('대상 프로젝트 — 구성 묶음 합치기(TC-026 R1)', () => {
  test('기존 대상은 두고 올바른 것만 더하며 스캔은 한 번만 건다', async () => {
    store('me/local');
    stubProject('me/a', 1);
    stubProject('me/b', 2);
    stubProject('org/o', 3, 'Organization');

    const note = await projects.mergeProjects(['me/a', 'a/b/c', 'org/o', 'me/ghost', 'ME/LOCAL', 'me/b']);

    expect(stored()).toEqual(['me/local', 'me/a', 'me/b']); // 기존 대상은 지우지 않는다
    expect(scans).toBe(1);
    expect(note).toContain('추가 2');
    expect(note).toContain('거부 3');
    expect(note).toBe('대상 프로젝트 추가 2 · 거부 3 — owner/repo 형식이 아닙니다.');
    expect(server.requests.some((r) => r.pathAndQuery.includes('me/local'))).toBe(false);
  });

  test('합쳐서 상한을 넘으면 아무것도 바꾸지 않는다', async () => {
    store(...range(MAX_PROJECTS).map((i) => `me/r${i}`));
    stubProject('me/extra', 99);

    const note = await projects.mergeProjects(['me/extra']);

    expect(stored()).toHaveLength(50);
    expect(stored()).not.toContain('me/extra');
    expect(scans).toBe(0);
    expect(note).toContain('최대 50개');
  });

  test('토큰이 없으면 새 것은 거부하고 기존 대상은 둔다', async () => {
    const noToken = newProjects('');
    store('me/local');

    const note = await noToken.mergeProjects(['me/new']);

    expect(stored()).toEqual(['me/local']);
    expect(scans).toBe(0);
    expect(note).toContain('거부 1');
  });

  test('한 번에 받을 수 있는 수를 넘으면 합치지 않는다', async () => {
    const note = await projects.mergeProjects(range(MAX_REQUEST_PATHS + 1).map((i) => `me/r${i}`));

    expect(note).toBe('대상 프로젝트 101개가 한 번에 받을 수 있는 100개를 넘어 합치지 않았습니다');
    expect(server.requests).toHaveLength(0);
  });
});

describe('대상 프로젝트 — 조직 저장소(TC-026 R2)', () => {
  test('추가·일괄 저장 모두 조직 저장소를 거부하되 이미 있던 것은 둔다', async () => {
    stubProject('org/o', 3, 'Organization');
    stubProject('me/ok', 4);
    store('org/old'); // 이미 저장된 것은 다시 검사하지 않는다

    const msg = await projects.addProject('org/o');
    const res = await projects.setProjects(['org/old', 'org/o', 'me/ok']);

    expect(msg).toContain('조직 저장소');
    expect(stored()).toEqual(['org/old', 'me/ok']);
    expect(res.added).toEqual(['me/ok']);
    expect(res.rejected).toEqual([{ path: 'org/o', reason: '조직 저장소는 대상으로 할 수 없습니다.' }]);
    expect(server.requests.some((r) => r.pathAndQuery.includes('org/old'))).toBe(false);
  });
});

describe('대상 프로젝트 — 요청 크기(TC-026 R3)', () => {
  test('너무 큰 요청은 처리하기 전에 거부한다', async () => {
    store('me/keep');
    const wanted = range(MAX_REQUEST_PATHS + 1).map((i) => `x${i % 3}`); // 표기도 틀리고 중복 — 처리되기 전에 거부돼야 한다

    const res = await projects.setProjects(wanted);

    expect(stored()).toEqual(['me/keep']);
    expect(res.rejected).toHaveLength(0);
    expect(res.result).toContain('최대 100개');
    expect(server.requests).toHaveLength(0);
    expect(MAX_REQUEST_PATHS).toBe(100);
  });
});

describe('대상 프로젝트 — 새로고침 간격(TC-026 R4)', () => {
  test('10초 안의 refresh 는 캐시를 돌려주고 호출하지 않는다', async () => {
    server.on(`${PAGE_KEY}1`, json(200, page('a', 2)));
    await projects.repoList(false);
    now += 5_000;

    const cached = await projects.repoList(true);

    expect(cached.ok).toBe(true);
    expect(server.requests).toHaveLength(1);
    now += 6_000;
    await projects.repoList(true);
    expect(server.requests).toHaveLength(2);
  });

  test('실패한 시도도 간격에 들어가고 캐시가 없으면 잠시 뒤에 하라고 답한다', async () => {
    server.on(`${PAGE_KEY}1`, json(500, '{"message":"boom"}'));
    await projects.repoList(true);
    now += 3_000;

    const res = await projects.repoList(true);

    expect(res.ok).toBe(false);
    expect(reason(res)).toContain('잠시 뒤');
    expect(server.requests).toHaveLength(1);
  });
});

describe('대상 프로젝트 — 저장 규칙(bot_setting.projects)', () => {
  test('저장된 값이 ISSUE_PROJECTS 보다 먼저다', () => {
    const p = newProjects(TOKEN, { projects: ['env/a', ' env/b ', 'env/a', ''], label: 'ai-fix' });
    expect(p.projects()).toEqual(['env/a', 'env/b']); // 저장된 값이 없으면 설정값(공백·빈 항목·중복 정리)

    store('db/x');
    expect(p.projects()).toEqual(['db/x']);
  });

  test('비운 목록은 ISSUE_PROJECTS 로 되살아나지 않는다', async () => {
    const p = newProjects(TOKEN, { projects: ['env/a'], label: 'ai-fix' });

    await p.setProjects([]);

    expect(settings.get('projects')).toBe('');
    expect(p.projects()).toEqual([]);
  });

  test('쉼표로 이어 저장하고 공백·빈 항목·중복을 뺀다', () => {
    writeIssueProjects(settings, [' o/a ', '', 'o/b', 'o/a']);

    expect(settings.get('projects')).toBe('o/a,o/b');
    expect(readIssueProjects(settings, [])).toEqual(['o/a', 'o/b']);
  });

  test('돌려준 목록을 고쳐도 저장된 값은 그대로다', () => {
    store('o/a');

    projects.projects().push('o/b');

    expect(projects.projects()).toEqual(['o/a']);
  });

  test('새 키가 있으면 옛 키(gitlab_projects)를 보지 않는다 (T-011)', () => {
    settings.set('gitlab_projects', 'o/old');
    settings.set('projects', 'o/new');

    expect(readIssueProjects(settings, [])).toEqual(['o/new']);
    expect(settings.get('projects')).toBe('o/new');
  });

  test('옛 키 값을 새 키로 한 번 이어받는다 (T-011)', () => {
    settings.set('gitlab_projects', 'o/a,o/b');

    expect(readIssueProjects(settings, ['env/x'])).toEqual(['o/a', 'o/b']);
    expect(settings.get('projects')).toBe('o/a,o/b');
    expect(settings.get('gitlab_projects')).toBe('o/a,o/b'); // 옛 행은 지우지 않는다

    // 이어받은 뒤에는 새 키가 기준이다
    writeIssueProjects(settings, ['o/a']);
    expect(readIssueProjects(settings, [])).toEqual(['o/a']);
  });
});

describe('대상 프로젝트 — 하나씩 추가·삭제·찾기', () => {
  test('경로 풀기: 대소문자 무시, 마지막 세그먼트만 줘도 된다', () => {
    store('Acme/Shop', 'acme/api');

    expect(projects.resolveProject('acme/shop')).toBe('Acme/Shop');
    expect(projects.resolveProject(' /SHOP/ ')).toBe('Acme/Shop');
    expect(projects.resolveProject('api')).toBe('acme/api');
    expect(projects.resolveProject('hop')).toBeNull(); // 세그먼트 단위로만 맞춘다
    expect(projects.resolveProject('other/repo')).toBeNull();
    expect(projects.resolveProject('')).toBeNull(); // 대상이 둘이면 고르지 않는다
    expect(projects.resolveProject(null)).toBeNull();

    store('acme/api');
    expect(projects.resolveProject('  ')).toBe('acme/api'); // 대상이 하나면 그것
  });

  test('현황: 조회에 성공하면 id·주소·기본 브랜치, 실패하면 error', async () => {
    store('me/ok', 'me/ghost');
    stubProject('me/ok', 7);

    const list = await projects.projectList();

    expect(list).toEqual([
      { path: 'me/ok', id: 7, webUrl: 'https://github.com/me/ok', defaultBranch: 'main' },
      { path: 'me/ghost', error: 'GitHub 404 접근 불가(저장소 없음 또는 토큰 범위 밖): Not Found' },
    ]);
    expect(Object.keys(list[0]!)).toEqual(['path', 'id', 'webUrl', 'defaultBranch']);

    // 성공한 조회는 기억하고 실패한 것만 다시 묻는다
    await projects.projectList();
    expect(server.requests.map((r) => r.pathAndQuery)).toEqual(['/repos/me/ok', '/repos/me/ghost', '/repos/me/ghost']);
  });

  test('같은 저장소를 동시에 물으면 호출 하나를 함께 기다린다', async () => {
    stubProject('me/ok', 7, 'User', 30);

    const [a, b] = await Promise.all([projects.project('me/ok'), projects.project('me/ok')]);

    expect(a).toBe(b);
    expect(server.requests).toHaveLength(1);
  });

  test('추가: 형식·없는 저장소·이미 있음·성공을 구조로 알린다', async () => {
    stubProject('Me/New', 5);
    store('me/old');
    // 가짜 서버는 경로의 대소문자를 가린다 — 실제 GitHub 처럼 정규 경로(full_name)를 돌려주게 한다
    server.on('GET /repos/ME/OLD', json(200, JSON.stringify({ id: 1, full_name: 'me/old', owner: { type: 'User' } })));

    expect(await projects.addProjectChecked(' repo ', true)).toEqual({
      added: false,
      present: false,
      message: '프로젝트 경로는 owner/repo 형식이어야 합니다.',
    });
    expect(await projects.addProjectChecked(null, true)).toEqual({
      added: false,
      present: false,
      message: '프로젝트 경로는 owner/repo 형식이어야 합니다.',
    });
    expect(await projects.addProjectChecked('me/ghost', true)).toEqual({
      added: false,
      present: false,
      message: "GitHub 에서 'me/ghost' 를 찾지 못했습니다: GitHub 404 접근 불가(저장소 없음 또는 토큰 범위 밖): Not Found",
    });
    expect(await projects.addProjectChecked('ME/OLD', true)).toEqual({
      added: false,
      present: true,
      message: 'me/old 는 이미 대상 프로젝트입니다.',
    });
    expect(scans).toBe(0);

    // GitHub 가 알려 준 실제 경로(full_name)로 저장한다
    expect(await projects.addProjectChecked('/Me/New/', true)).toEqual({
      added: true,
      present: true,
      message: "Me/New 를 대상 프로젝트에 추가했습니다. 라벨 'ai-fix' 이슈를 바로 스캔합니다. (현재 2개)",
    });
    expect(stored()).toEqual(['me/old', 'Me/New']);
    expect(scans).toBe(1);
  });

  test('추가: scan=false 면 스캔을 걸지 않는다', async () => {
    stubProject('me/new', 5);

    const res = await projects.addProjectChecked('me/new', false);

    expect(res.added).toBe(true);
    expect(stored()).toEqual(['me/new']);
    expect(scans).toBe(0);
  });

  test('삭제: 대상이 아니면 지금 목록을 알려 준다', async () => {
    store('me/a', 'me/b');

    expect(await projects.removeProject('me/x')).toBe("'me/x' 는 대상 프로젝트가 아닙니다: [me/a, me/b]");
    expect(stored()).toEqual(['me/a', 'me/b']);
  });

  test('삭제: 목록에서 빼고 진행 중인 세션은 끝까지 간다고 알린다', async () => {
    store('me/a', 'me/b');
    const session = (n: number, state: string, projectPath = 'me/a') =>
      sessions.insertIgnore({ projectPath, issueNumber: n, issueTitle: `이슈 ${n}`, issueUrl: null, defaultBranch: 'main', state });
    session(3, FIXING);
    session(4, DONE);
    session(5, REVIEW_WAIT);
    session(6, FIXING, 'me/b');

    expect(await projects.removeProject(' /ME/A/ ')).toBe(
      'me/a 를 대상 프로젝트에서 뺐습니다. (현재 1개) 진행 중인 me/a#3, me/a#5 는 끝까지 진행됩니다(필요하면 중단).',
    );
    expect(stored()).toEqual(['me/b']);

    store('me/b', 'me/c');
    expect(await projects.removeProject('me/c')).toBe('me/c 를 대상 프로젝트에서 뺐습니다. (현재 1개)');
  });

  test('내 저장소 찾기: 정규 경로와 보관 여부, 없으면 사유', async () => {
    server.on(`${PAGE_KEY}1`, json(200, `[${repoJson('Me/Mine', 'User', true, false, false)}]`));

    expect(await projects.findOwnRepo('me/mine')).toEqual({ found: true, path: 'Me/Mine', archived: true, failure: null });
    expect(await projects.findOwnRepo('other/repo')).toEqual({
      found: false,
      path: null,
      archived: false,
      failure: "'other/repo' 는 대상 프로젝트도, 내 GitHub 저장소 목록에도 없습니다.",
    });
    expect(server.requests).toHaveLength(1); // 목록 캐시를 함께 쓴다
  });

  test('내 저장소 찾기: 목록을 못 읽으면 그 사유를 돌려준다', async () => {
    server.on(`${PAGE_KEY}1`, json(401, '{"message":"x"}'));

    expect(await projects.findOwnRepo('me/mine')).toEqual({
      found: false,
      path: null,
      archived: false,
      failure: 'GitHub 토큰이 유효하지 않거나 만료됐습니다.',
    });
  });
});

describe('대상 프로젝트 — 겹친 변경', () => {
  test('일괄 저장이 GitHub 를 기다리는 동안 온 추가·삭제는 그 뒤에 차례로 반영된다', async () => {
    store('me/a', 'me/gone');
    stubProject('me/slow', 1, 'User', 40);
    stubProject('me/c', 2);

    const [set, add, remove] = await Promise.all([
      projects.setProjects(['me/a', 'me/gone', 'me/slow']),
      projects.addProject('me/c'),
      projects.removeProject('me/gone'),
    ]);

    expect(set.added).toEqual(['me/slow']);
    expect(add).toContain('(현재 4개)');
    expect(remove).toContain('(현재 3개)');
    // 줄을 세우지 않으면 일괄 저장이 기다리기 전에 읽은 목록으로 덮어써 me/c 가 사라지고 me/gone 이 되살아난다
    expect(stored()).toEqual(['me/a', 'me/slow', 'me/c']);
  });

  test('앞의 변경이 실패해도 다음 변경은 돈다', async () => {
    stubProject('me/a', 1);
    stubProject('me/b', 2);
    let fail = true;
    projects.setOnAdded(() => {
      if (fail) {
        fail = false;
        throw new Error('스캔 실패');
      }
    });

    const first = projects.addProject('me/a').then(
      () => 'ok',
      (e: unknown) => (e as Error).message,
    );
    const second = projects.addProject('me/b');

    expect(await first).toBe('스캔 실패');
    expect(await second).toContain('me/b 를 대상 프로젝트에 추가했습니다');
    expect(stored()).toEqual(['me/a', 'me/b']);
  });
});

const branchOk = (name: string) => json(200, JSON.stringify({ name }));
const repoWithDefault = (path: string, id: number, defaultBranch: string) =>
  json(
    200,
    JSON.stringify({ id, full_name: path, default_branch: defaultBranch, html_url: `https://github.com/${path}`, owner: { type: 'User' } }),
  );

describe('대상 프로젝트 — 개발·배포 브랜치(설계서 4절)', () => {
  test('추가: develop → dev 순으로 찾아 개발 브랜치로 적어 둔다(스캔을 걸기 전에)', async () => {
    // 기본 브랜치 main
    stubProject('me/new', 5);
    server.on('GET /repos/me/new/branches/develop', branchOk('develop'));
    let seenAtScan: string | undefined = 'not-called';
    projects.setOnAdded(() => {
      seenAtScan = projectSettingsOf(settings, 'me/new').devBranch;
    });

    const res = await projects.addProjectChecked('me/new', true);

    expect(res.message).toBe(
      "me/new 를 대상 프로젝트에 추가했습니다. 개발 브랜치 develop(자동 감지 — 설정에서 바꿀 수 있습니다). 라벨 'ai-fix' 이슈를 바로 스캔합니다. (현재 1개)",
    );
    expect(projectSettingsOf(settings, 'me/new')).toEqual({ devBranch: 'develop' });
    expect(seenAtScan).toBe('develop');
    expect(await projects.devBranch('me/new')).toBe('develop');
  });

  test('일괄 저장: dev 만 있으면 dev, 둘 다 없으면 적지 않는다(기본 브랜치)', async () => {
    stubProject('me/a', 1);
    stubProject('me/b', 2);
    server.on('GET /repos/me/a/branches/dev', branchOk('dev'));

    await projects.setProjects(['me/a', 'me/b']);

    expect(readProjectSettings(settings)).toEqual({ 'me/a': { devBranch: 'dev' } });
    expect(await projects.devBranch('me/b')).toBe('main');
  });

  test('기본 브랜치가 develop 이면 찾지도 적지도 않는다', async () => {
    server.on('GET /repos/me/d', repoWithDefault('me/d', 9, 'develop'));

    await projects.addProjectChecked('me/d', false);

    expect(readProjectSettings(settings)).toEqual({});
    expect(server.requests.some((r) => r.pathAndQuery.includes('/branches/'))).toBe(false);
  });

  test('감지가 실패해도 추가는 되고 기본 브랜치를 쓴다', async () => {
    stubProject('me/new', 5);
    server.on('GET /repos/me/new/branches/develop', json(500, '{"message":"boom"}'));

    const res = await projects.addProjectChecked('me/new', true);

    expect(res.added).toBe(true);
    expect(readProjectSettings(settings)).toEqual({});
    expect(scans).toBe(1);
  });

  test('이미 있던 프로젝트는 그대로 두고 제안만 한다', async () => {
    store('me/old');
    stubProject('me/old', 3);
    server.on('GET /repos/me/old/branches/develop', branchOk('develop'));

    expect(await projects.devBranch('me/old')).toBe('main');
    expect(await projects.suggestDevBranch('me/old')).toBe('develop');
    writeProjectSettings(settings, 'me/old', { devBranch: 'develop' });
    expect(await projects.suggestDevBranch('me/old')).toBeNull();
    expect(await projects.devBranch('me/old')).toBe('develop');
  });

  test('빼도 설정은 남고, 다시 넣으면 감지가 덮지 않는다', async () => {
    writeProjectSettings(settings, 'me/new', { devBranch: 'release' });
    stubProject('me/new', 5);
    server.on('GET /repos/me/new/branches/develop', branchOk('develop'));

    await projects.addProjectChecked('me/new', false);
    expect(projectSettingsOf(settings, 'me/new')).toEqual({ devBranch: 'release' });
    await projects.removeProject('me/new');
    expect(projectSettingsOf(settings, 'me/new')).toEqual({ devBranch: 'release' });
  });

  test('배포 브랜치: 설정 → main → master → 기본, 찾은 값은 기억한다', async () => {
    store('me/app');
    server.on('GET /repos/me/app', repoWithDefault('me/app', 1, 'develop'));
    server.on('GET /repos/me/app/branches/master', branchOk('master'));

    expect(await projects.deployBranch('me/app')).toBe('master');
    const asked = server.requests.length;
    expect(await projects.deployBranch('me/app')).toBe('master');
    // 기억한 값
    expect(server.requests.length).toBe(asked);
    writeProjectSettings(settings, 'me/app', { deployBranch: 'prod' });
    expect(await projects.deployBranch('me/app')).toBe('prod');

    // 기본 브랜치가 main 이면 묻지 않는다
    stubProject('me/m', 2);
    store('me/app', 'me/m');
    expect(await projects.deployBranch('me/m')).toBe('main');
    expect(server.requests.some((r) => r.pathAndQuery.startsWith('/repos/me/m/branches/'))).toBe(false);
  });

  test('배포 브랜치: 기본 브랜치가 master 면 남아 있는 옛 main 이 있어도 master', async () => {
    store('me/legacy');
    server.on('GET /repos/me/legacy', repoWithDefault('me/legacy', 4, 'master'));
    server.on('GET /repos/me/legacy/branches/main', branchOk('main'));

    expect(await projects.deployBranch('me/legacy')).toBe('master');
    expect(server.requests.some((r) => r.pathAndQuery.startsWith('/repos/me/legacy/branches/'))).toBe(false);

    // 기본 브랜치가 둘 다 아니면 main → master 순서
    store('me/legacy', 'me/both');
    server.on('GET /repos/me/both', repoWithDefault('me/both', 5, 'develop'));
    server.on('GET /repos/me/both/branches/main', branchOk('main'));
    server.on('GET /repos/me/both/branches/master', branchOk('master'));
    expect(await projects.deployBranch('me/both')).toBe('main');
  });

  test('저장소 정보는 10분 뒤 다시 읽고, 다시 읽기가 실패하면 지난 값을 쓴다', async () => {
    stubProject('me/ok', 7);
    await projects.project('me/ok');
    now += PROJECT_CACHE_MS - 1;
    await projects.project('me/ok');
    expect(server.requests).toHaveLength(1);

    now += 2;
    server.on('GET /repos/me/ok', repoWithDefault('me/ok', 7, 'trunk'));
    expect((await projects.project('me/ok')).defaultBranch).toBe('trunk');
    expect(server.requests).toHaveLength(2);

    now += PROJECT_CACHE_MS;
    server.on('GET /repos/me/ok', json(500, '{"message":"down"}'));
    expect((await projects.project('me/ok')).defaultBranch).toBe('trunk');
  });

  test('설정 저장: 대상만, 있는 브랜치만, null 은 그대로·빈 글은 지움, 명령은 한 줄', async () => {
    store('me/app');
    stubProject('me/app', 1);
    server.on('GET /repos/me/app/branches/develop', branchOk('develop'));

    expect(await projects.saveSettings('other/x', { devBranch: 'develop' })).toEqual({
      ok: false,
      result: "'other/x' 는 대상 프로젝트가 아닙니다.",
    });
    expect(await projects.saveSettings('me/app', { devBranch: 'nope' })).toEqual({
      ok: false,
      result: "me/app 에 'nope' 브랜치가 없습니다.",
    });
    expect(await projects.saveSettings('me/app', { devBranch: 'a..b' })).toEqual({
      ok: false,
      result: '브랜치 이름이 올바르지 않습니다: a..b',
    });
    expect(await projects.saveSettings('me/app', { verifyCommand: 'a\nb' })).toEqual({
      ok: false,
      result: '검사 명령은 한 줄, 500자까지입니다.',
    });
    expect(await projects.saveSettings('me/app', {})).toEqual({ ok: false, result: '바꿀 값이 없습니다.' });

    const ok = await projects.saveSettings('ME/APP', { devBranch: ' develop ', verifyCommand: './gradlew test' });
    expect(ok.ok).toBe(true);
    expect(readProjectSettings(settings)).toEqual({ 'me/app': { devBranch: 'develop', verifyCommand: './gradlew test' } });
    expect(projects.verifyCommand('Me/App')).toBe('./gradlew test');

    await projects.saveSettings('me/app', { devBranch: null, verifyCommand: '' });
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop' });
    expect(projects.verifyCommand('me/app')).toBeNull();
  });

  test('설정 저장: 저장된 값과 같은 브랜치는 원격에 묻지 않는다(GitHub 가 안 돼도 검사 명령만 바꿀 수 있다)', async () => {
    store('me/app');
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', deployBranch: 'release' });
    server.on('GET /repos/me/app', json(500, '{"message":"down"}'));
    server.on('GET /repos/me/app/branches/develop', json(500, '{"message":"down"}'));
    server.on('GET /repos/me/app/branches/release', json(500, '{"message":"down"}'));
    server.on('GET /repos/me/app/branches/hotfix-base', json(500, '{"message":"down"}'));

    // 화면은 칸 셋을 모두 보낸다 — 브랜치 둘은 그대로, 검사 명령만 바뀜
    const ok = await projects.saveSettings('me/app', { devBranch: ' develop ', deployBranch: 'release', verifyCommand: './gradlew test' });
    expect(ok.ok).toBe(true);
    expect(projectSettingsOf(settings, 'me/app')).toEqual({
      devBranch: 'develop',
      deployBranch: 'release',
      verifyCommand: './gradlew test',
    });
    expect(server.requests.some((r) => r.pathAndQuery.includes('/branches/'))).toBe(false);

    // 바뀐 브랜치는 지금처럼 원격에 묻는다
    const changed = await projects.saveSettings('me/app', { deployBranch: 'hotfix-base' });
    expect(changed.ok).toBe(false);
    expect(changed.result).toStartWith('브랜치를 확인하지 못했습니다');
    expect(projectSettingsOf(settings, 'me/app').deployBranch).toBe('release');
  });

  test('묶음: 개발·배포 브랜치만 내보내고, 들여올 때는 대상·있는 브랜치만 받는다(검사 명령은 무시)', async () => {
    store('me/app');
    stubProject('me/app', 1);
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', verifyCommand: './gradlew test' });
    expect(projects.branchSettings()).toEqual({ 'me/app': { devBranch: 'develop' } });

    server.on('GET /repos/me/app/branches/release', branchOk('release'));
    const note = await projects.mergeBranchSettings({
      'me/app': { deployBranch: 'release', verifyCommand: 'echo 가져온 명령' },
      // 대상이 아니다
      'me/other': { devBranch: 'develop' },
      'me/app2': 'x',
    });

    expect(note).toBe('프로젝트 설정 1 · 거부 2');
    expect(projectSettingsOf(settings, 'me/app')).toEqual({
      devBranch: 'develop',
      deployBranch: 'release',
      verifyCommand: './gradlew test',
    });
    expect(await projects.mergeBranchSettings({})).toBeNull();
    expect(await projects.mergeBranchSettings(['me/app'])).toBeNull();
  });

  test('병합 방식: 저장·auto 로 비우기·틀린 값 거부, 묶음에 싣고 받을 때도 검사한다(§6-4)', async () => {
    store('me/app');
    stubProject('me/app', 1);
    expect(projects.mergeMethod('me/app')).toBeNull();
    expect(await projects.saveSettings('me/app', { mergeMethod: 'ff' })).toEqual({
      ok: false,
      result: '병합 방식은 auto·merge·squash·rebase 중 하나입니다.',
    });
    expect((await projects.saveSettings('me/app', { mergeMethod: ' SQUASH ' })).ok).toBe(true);
    expect(projects.mergeMethod('Me/App')).toBe('squash');
    // 브랜치는 원격에 묻지 않고 병합 방식만 바꿀 수 있다
    expect(server.requests.some((r) => r.pathAndQuery.includes('/branches/'))).toBe(false);
    writeProjectSettings(settings, 'me/app', {
      ...projectSettingsOf(settings, 'me/app'),
      devBranch: 'develop',
      verifyCommand: './gradlew test',
    });
    expect(projects.branchSettings()).toEqual({ 'me/app': { devBranch: 'develop', mergeMethod: 'squash' } });

    const note = await projects.mergeBranchSettings({
      'me/app': { mergeMethod: 'rebase' },
      'ME/APP': { mergeMethod: 'ff' },
    });
    expect(note).toBe('프로젝트 설정 1 · 거부 1');
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', verifyCommand: './gradlew test', mergeMethod: 'rebase' });
    // 틀린 병합 방식이 든 항목은 브랜치까지 통째로 거부한다
    server.on('GET /repos/me/app/branches/release', branchOk('release'));
    expect(await projects.mergeBranchSettings({ 'me/app': { deployBranch: 'release', mergeMethod: 'auto' } })).toBe(
      '프로젝트 설정 0 · 거부 1',
    );
    expect(projectSettingsOf(settings, 'me/app').deployBranch).toBeUndefined();

    expect((await projects.saveSettings('me/app', { mergeMethod: 'auto' })).ok).toBe(true);
    expect(projects.mergeMethod('me/app')).toBeNull();
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', verifyCommand: './gradlew test' });
    expect(projects.branchSettings()).toEqual({ 'me/app': { devBranch: 'develop' } });
  });

  test('개발 = 배포 자동 병합(autoMergeDeploy): 기본 꺼짐, 저장 함수로만 켜고 끄고, 브랜치만 저장해도 남는다', async () => {
    store('me/app');
    stubProject('me/app', 1);
    server.on('GET /repos/me/app/branches/develop', branchOk('develop'));
    expect(projects.autoMergeDeploy('me/app')).toBe(false);
    expect(await projects.saveSettings('other/x', { autoMergeDeploy: true })).toEqual({
      ok: false,
      result: "'other/x' 는 대상 프로젝트가 아닙니다.",
    });
    expect(await projects.saveSettings('me/app', { autoMergeDeploy: null })).toEqual({ ok: false, result: '바꿀 값이 없습니다.' });

    expect((await projects.saveSettings('ME/APP', { autoMergeDeploy: true })).ok).toBe(true);
    expect(projects.autoMergeDeploy('/Me/App/')).toBe(true);
    expect(server.requests.some((r) => r.pathAndQuery.includes('/branches/'))).toBe(false); // 브랜치를 묻지 않는다
    // 브랜치·검사 명령만 저장해도 남는다
    expect((await projects.saveSettings('me/app', { devBranch: 'develop', verifyCommand: 'make test' })).ok).toBe(true);
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', verifyCommand: 'make test', autoMergeDeploy: true });
    expect((await projects.saveSettings('me/app', { autoMergeDeploy: false })).ok).toBe(true);
    expect(projects.autoMergeDeploy('me/app')).toBe(false);
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', verifyCommand: 'make test' });
  });

  test('묶음: autoMergeDeploy 는 내보내지 않고, 가져오기가 지우지도 켜지도 않는다', async () => {
    store('me/app', 'me/lib');
    stubProject('me/app', 1);
    stubProject('me/lib', 2);
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', autoMergeDeploy: true });
    expect(projects.branchSettings()).toEqual({ 'me/app': { devBranch: 'develop' } });

    server.on('GET /repos/me/app/branches/release', branchOk('release'));
    server.on('GET /repos/me/lib/branches/release', branchOk('release'));
    const note = await projects.mergeBranchSettings({
      'me/app': { deployBranch: 'release', autoMergeDeploy: false },
      'me/lib': { deployBranch: 'release', autoMergeDeploy: true },
    });
    expect(note).toBe('프로젝트 설정 2 · 거부 0');
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', deployBranch: 'release', autoMergeDeploy: true });
    expect(projectSettingsOf(settings, 'me/lib')).toEqual({ deployBranch: 'release' });
    expect(projects.autoMergeDeploy('me/lib')).toBe(false);
  });

  test('브랜치 근거(branchBasis): 저장값이면 GitHub 를 부르지 않고, 아니면 devBranch·deployBranch 와 같은 값에 표시를 단다', async () => {
    store('me/app', 'me/d');
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', deployBranch: 'release' });
    expect(await projects.branchBasis('Me/App')).toEqual({ dev: 'develop', devSaved: true, deploy: 'release', deployGuessed: false });
    expect(server.requests).toHaveLength(0);

    // 개발 브랜치를 정하지 않음 → 저장소 기본 브랜치, 배포는 찾아낸 값(기본 브랜치 develop → main 이 있다)
    server.on('GET /repos/me/d', repoWithDefault('me/d', 9, 'develop'));
    server.on('GET /repos/me/d/branches/main', branchOk('main'));
    const basis = await projects.branchBasis('me/d');
    expect(basis).toEqual({ dev: 'develop', devSaved: false, deploy: 'main', deployGuessed: true });
    expect(basis.dev).toBe(await projects.devBranch('me/d'));
    expect(basis.deploy).toBe(await projects.deployBranch('me/d'));

    // 배포만 저장했으면 개발 브랜치를 위해서만 저장소 정보를 읽는다
    writeProjectSettings(settings, 'me/d', { deployBranch: 'main' });
    expect(await projects.branchBasis('me/d')).toEqual({ dev: 'develop', devSaved: false, deploy: 'main', deployGuessed: false });
  });

  test('브랜치 근거: 저장소 정보·배포 브랜치 찾기를 읽지 못하면 던진다(기본 브랜치로 물러서지 않는다)', async () => {
    store('me/down', 'me/half');
    server.on('GET /repos/me/down', json(500, '{"message":"down"}'));
    await expect(projects.branchBasis('me/down')).rejects.toThrow();
    // 개발 브랜치는 저장돼 있어도 배포 브랜치를 찾지 못하면 던진다
    writeProjectSettings(settings, 'me/half', { devBranch: 'develop' });
    server.on('GET /repos/me/half', repoWithDefault('me/half', 3, 'develop'));
    server.on('GET /repos/me/half/branches/main', json(500, '{"message":"down"}'));
    await expect(projects.branchBasis('me/half')).rejects.toThrow();
  });

  test('설정 조회(settingsView): autoMergeDeploy·devBranchSaved·deployGuessed 를 실제 값으로, 읽지 못해도 저장값에서', async () => {
    store('me/app', 'me/down');
    stubProject('me/app', 1);
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', autoMergeDeploy: true });
    const view = await projects.settingsView('me/app', () => null);
    expect({
      a: view.autoMergeDeploy,
      d: view.devBranchSaved,
      g: view.deployGuessed,
      deploy: view.deployBranch,
      error: view.error,
    }).toEqual({
      a: true,
      d: true,
      g: true,
      deploy: 'main',
      error: null,
    });
    writeProjectSettings(settings, 'me/app', { deployBranch: 'main' });
    const saved = await projects.settingsView('me/app', () => null);
    expect({ a: saved.autoMergeDeploy, d: saved.devBranchSaved, g: saved.deployGuessed }).toEqual({ a: false, d: false, g: false });

    server.on('GET /repos/me/down', json(500, '{"message":"down"}'));
    writeProjectSettings(settings, 'me/down', { devBranch: 'develop', autoMergeDeploy: true });
    const down = await projects.settingsView('me/down', () => null);
    expect(down.error).toStartWith('GitHub 에서 저장소 정보를 읽지 못했습니다');
    expect({ a: down.autoMergeDeploy, d: down.devBranchSaved, g: down.deployGuessed }).toEqual({ a: true, d: true, g: true });
  });
});

describe('대상 프로젝트 — 자동 병합 관문에 닿는 설정 변경(3.7.0)', () => {
  type Call = { project: string; changes: readonly string[]; via: string };
  function watch(): Call[] {
    const calls: Call[] = [];
    projects.setOnPolicyChange((changes, via) => {
      for (const c of changes) {
        calls.push({ project: c.project, changes: c.changes, via });
      }
    });
    return calls;
  }

  test('projectPolicyChanges: 바뀐 브랜치·검사 명령·켬만, 명령의 글은 싣지 않는다', () => {
    expect(projectPolicyChanges({}, {})).toEqual([]);
    expect(projectPolicyChanges({ devBranch: 'develop', mergeMethod: 'merge' }, { devBranch: 'develop', mergeMethod: 'squash' })).toEqual(
      [],
    );
    expect(
      projectPolicyChanges({}, { devBranch: 'develop', deployBranch: 'release', verifyCommand: 'echo 비밀', autoMergeDeploy: true }),
    ).toEqual([
      '개발 브랜치 (기본 브랜치) → develop',
      '배포 브랜치 (자동) → release',
      '검사 명령 정함',
      '배포 브랜치로도 자동 병합 꺼짐 → 켬',
    ]);
    expect(projectPolicyChanges({ devBranch: 'develop', deployBranch: 'release', verifyCommand: 'a' }, { verifyCommand: 'b' })).toEqual([
      '개발 브랜치 develop → (기본 브랜치)',
      '배포 브랜치 release → (자동)',
      '검사 명령 바뀜',
    ]);
    expect(projectPolicyChanges({ verifyCommand: 'a', autoMergeDeploy: true }, {})).toEqual(['검사 명령 지움(.env·자동 감지로)']); // 끄는 것은 약하게 하지 않는다
  });

  test('화면 저장: 실제로 바뀐 것만 한 번, 같은 값·병합 방식·끄기는 부르지 않는다', async () => {
    store('me/app');
    stubProject('me/app', 1);
    server.on('GET /repos/me/app/branches/develop', branchOk('develop'));
    const calls = watch();

    await projects.saveSettings('me/app', { devBranch: 'develop', verifyCommand: 'make test' });
    await projects.saveSettings('me/app', { devBranch: 'develop', verifyCommand: 'make test' }); // 같은 값
    await projects.saveSettings('me/app', { mergeMethod: 'squash' });
    await projects.saveSettings('me/app', { autoMergeDeploy: true });
    await projects.saveSettings('me/app', { autoMergeDeploy: false });
    expect(await projects.saveSettings('me/app', { devBranch: 'nope' })).toMatchObject({ ok: false }); // 거부된 저장(없는 브랜치)

    expect(calls).toEqual([
      { project: 'me/app', changes: ['개발 브랜치 (기본 브랜치) → develop', '검사 명령 정함'], via: 'settings' },
      { project: 'me/app', changes: ['배포 브랜치로도 자동 병합 꺼짐 → 켬'], via: 'settings' },
    ]);
  });

  test('부를 때는 이미 저장돼 있다(같은 동기 구간 — 정책 시각보다 쓰기가 먼저)', async () => {
    store('me/app');
    stubProject('me/app', 1);
    server.on('GET /repos/me/app/branches/release', branchOk('release'));
    let seen: string | undefined;
    projects.setOnPolicyChange(() => {
      seen = projectSettingsOf(settings, 'me/app').deployBranch;
    });
    await projects.saveSettings('me/app', { deployBranch: 'release' });
    expect(seen).toBe('release');
  });

  test('구성 묶음: 바뀐 항목마다 via=bundle, 받지 않은 항목·같은 값은 부르지 않는다', async () => {
    store('me/app', 'me/lib');
    stubProject('me/app', 1);
    stubProject('me/lib', 2);
    writeProjectSettings(settings, 'me/lib', { devBranch: 'develop' });
    server.on('GET /repos/me/app/branches/release', branchOk('release'));
    server.on('GET /repos/me/lib/branches/develop', branchOk('develop'));
    const calls = watch();

    const note = await projects.mergeBranchSettings({
      'me/app': { deployBranch: 'release', autoMergeDeploy: true },
      'me/lib': { devBranch: 'develop' },
      'me/other': { devBranch: 'develop' },
    });

    expect(note).toBe('프로젝트 설정 2 · 거부 1');
    expect(calls).toEqual([{ project: 'me/app', changes: ['배포 브랜치 (자동) → release'], via: 'bundle' }]);
  });

  test('개발 브랜치 자동 감지: via=detect 로 부른다, 찾지 못하면 부르지 않는다', async () => {
    stubProject('me/new', 5);
    stubProject('me/plain', 6);
    server.on('GET /repos/me/new/branches/develop', branchOk('develop'));
    const calls = watch();

    await projects.addProjectChecked('me/new', false);
    await projects.addProjectChecked('me/plain', false);

    expect(calls).toEqual([{ project: 'me/new', changes: ['개발 브랜치 (기본 브랜치) → develop'], via: 'detect' }]);
  });
});
