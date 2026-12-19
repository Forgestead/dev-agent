import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { apiUrlPolicy, cloneUrl, githubConfig, repoUrl, webBase } from '../src/config/github.ts';
import { parseBool } from '../src/config/issue.ts';

const TOKEN = 'test-token-value-123'; // 시험용 가짜 값
const load = (env: Record<string, string> = {}, file: Record<string, string> = {}) =>
  loadConfig(env, new Map(Object.entries(file)), tmpdir());

describe('GitHub 설정', () => {
  test('기본값: 공개 API, 토큰 없음, 신뢰 작성자 확인 켜짐', () => {
    expect(load().github).toEqual({ token: null, apiUrl: 'https://api.github.com', trustedAuthorsOnly: true });
  });

  test('토큰·주소는 앞뒤 공백과 끝 / 를 뗀다', () => {
    const c = load({
      GITHUB_TOKEN: ` ${TOKEN} `,
      GITHUB_API_URL: ' https://git.example.com/api/v3// ',
      GITHUB_TRUSTED_AUTHORS_ONLY: 'false',
    }).github;
    expect(c).toEqual({ token: TOKEN, apiUrl: 'https://git.example.com/api/v3', trustedAuthorsOnly: false });
  });

  test('api-url 정책: https 만, 시험용 로컬 http 는 따로', () => {
    const policy = (url: string | undefined) => apiUrlPolicy(githubConfig(TOKEN, url));
    expect(policy(undefined)).toBe('OK');
    expect(policy('https://git.example.com/api/v3')).toBe('OK');
    expect(policy('http://127.0.0.1:1234')).toBe('LOCAL_HTTP');
    expect(policy('http://localhost:1234')).toBe('LOCAL_HTTP');
    expect(policy('http://git.example.com')).toBe('INSECURE');
    expect(policy('ftp://git.example.com')).toBe('INSECURE');
    expect(policy('주소 아님')).toBe('INSECURE');
  });

  test('웹·git 주소: 공개 API → github.com, Enterprise → /api/v3·api. 를 뗀다', () => {
    expect(webBase(githubConfig(undefined, undefined))).toBe('https://github.com');
    expect(webBase(githubConfig(undefined, 'https://git.example.com/api/v3'))).toBe('https://git.example.com');
    expect(webBase(githubConfig(undefined, 'https://api.git.example.com:8443'))).toBe('https://git.example.com:8443');
    expect(webBase(githubConfig(undefined, 'http://127.0.0.1:4010'))).toBe('http://127.0.0.1:4010');
    expect(cloneUrl(githubConfig(undefined, undefined), 'own/repo')).toBe('https://github.com/own/repo.git');
    expect(repoUrl(githubConfig(undefined, undefined), 'own/repo')).toBe('https://github.com/own/repo');
  });
});

describe('이슈 에이전트 설정', () => {
  test('기본값', () => {
    const c = load().issue;
    expect(c).toMatchObject({
      enabled: false,
      projects: [],
      label: 'ai-fix',
      scanIntervalMs: 120_000,
      replyPollIntervalMs: 5_000,
      workDir: 'work',
      gitUserName: 'dev-agent',
      gitUserEmail: 'dev-agent@example.com',
      commentOnIssue: true,
      createPr: true,
      prefetch: true,
      waitRemindMs: 14_400_000,
      concurrency: 2,
      prefixes: ['feature', 'fix', 'refactor', 'doc', 'hotfix'],
      maxMessageChars: 3_000,
    });
    expect(c.analyzeTools).toEqual(['Read', 'Grep', 'Glob', 'LS', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git blame:*)']);
    expect(c.fixTools).toContain('Bash(node --check:*)');
    expect(c.fixTools).toHaveLength(20);
    expect(c.testHint).toContain('gradlew test');
    expect(c.verify).toEqual({
      enabled: true,
      maxRetries: 2,
      reviewer: true,
      commandTimeoutMs: 900_000,
      commands: '',
      tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git log:*)'],
    });
  });

  test('.env 로 바꾼 값', () => {
    const c = load(
      { ISSUE_ENABLED: 'TRUE', ISSUE_CONCURRENCY: '20' },
      {
        ISSUE_PROJECTS: 'own/repo, own/other ,',
        ISSUE_BRANCH_PREFIXES: 'fix,chore',
        ISSUE_VERIFY_ENABLED: 'off',
        ISSUE_VERIFY_COMMANDS: 'own/repo=npm run lint',
        ISSUE_AGENT_FIX_TOOLS: 'Read, Edit',
        ISSUE_WAIT_REMIND_MS: '0',
      },
    ).issue;
    expect(c.enabled).toBe(true);
    expect(c.concurrency).toBe(8);
    expect(c.projects).toEqual(['own/repo', 'own/other']);
    expect(c.prefixes).toEqual(['fix', 'chore']);
    expect(c.verify.enabled).toBe(false);
    expect(c.verify.commands).toBe('own/repo=npm run lint');
    expect(c.fixTools).toEqual(['Read', 'Edit']);
    expect(c.waitRemindMs).toBe(0);
  });

  test('동시 처리 수 0 은 1 로 본다', () => {
    expect(load({ ISSUE_CONCURRENCY: '0' }).issue.concurrency).toBe(1);
  });

  test('라벨: 키가 없으면 기본 라벨, 값을 비우면 빈 라벨(자동 처리 끔)', () => {
    expect(load().issue.label).toBe('ai-fix');
    expect(load({}, { ISSUE_LABEL: '' }).issue.label).toBe('');
    expect(load({}, { ISSUE_LABEL: ' bot ' }).issue.label).toBe('bot');
  });

  test('참·거짓 값을 읽을 수 없으면 기본값', () => {
    expect(parseBool('K', 'yes', false)).toBe(true);
    expect(parseBool('K', '0', true)).toBe(false);
    expect(parseBool('K', '예', true)).toBe(true);
    expect(parseBool('K', '예', false)).toBe(false);
    expect(parseBool('K', ' ', true)).toBe(true);
  });
});
