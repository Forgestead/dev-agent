import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CodingAgent, ReviewRequest, ReviewRun, RunInfo, RunRequest, RunResult } from '../../src/agent/coding-agent.ts';
import type { AutoMergeMode } from '../../src/api/agent.ts';
import { type IssueConfig, issueConfig } from '../../src/config/issue.ts';
import { type AppDatabase, openMemoryDatabase } from '../../src/db/open.ts';
import { IssueAgentService } from '../../src/issue/agent-service.ts';
import { type IssueAutomation, issueAutomation, KEY_AUTO_MERGE } from '../../src/issue/automation.ts';
import type { PullStatus, RollupCheck } from '../../src/issue/ci.ts';
import { IssueEventBus, type IssueEventView } from '../../src/issue/event-bus.ts';
import type { CheckTree, SyncResult } from '../../src/issue/git-runner.ts';
import {
  GitHubError,
  type Issue,
  type MergeOptions,
  type MergeOutcome,
  type Project,
  type PullRequestRef,
  type RepoList,
} from '../../src/issue/github-client.ts';
import type { RangeShape } from '../../src/issue/merge-gate.ts';
import { IssueNotifier, type WaitTarget } from '../../src/issue/notifier.ts';
import { IssueProjects } from '../../src/issue/projects.ts';
import { IssuePrompts } from '../../src/issue/prompts.ts';
import { IssueReferences } from '../../src/issue/references.ts';
import { PrReviewStore } from '../../src/issue/review-store.ts';
import type { IssueSession } from '../../src/issue/session.ts';
import { IssueSessionStore } from '../../src/issue/session-store.ts';
import type { Check } from '../../src/issue/verify.ts';
import { Notifications } from '../../src/notify/notifications.ts';
import { Settings } from '../../src/setting/settings.ts';

/**
 * 이슈 에이전트 상태 기계를 가짜 GitHub·git·에이전트 위에서 돌리는 시험 틀.
 * 세션 저장소·이벤트 버스·알림함·대상 프로젝트·참고 저장소·프롬프트는 진짜(메모리 DB)다.
 */

export const DESIGN =
  '## 작업 유형\nfix 로그인 오류 수정\n## 원인\nA.java:10\n## 수정 설계\n1. 고친다\n## 영향/위험\n없음\n## 검증 방법\n테스트\n## 확인 필요\n없음';
export const SUMMARY =
  '## 변경 요약\n- A.java: 널 확인 추가\n## 검증 결과\n- gradlew test 통과\n## 커밋 메시지\nfix: 로그인 오류 수정\n\n널 확인을 추가했다.\n\nResolves #1';

export function result(text: string, overrides: Partial<RunResult> = {}): RunResult {
  return {
    text,
    sessionId: 'sess',
    error: false,
    costUsd: 0,
    turns: 3,
    toolCalls: 5,
    elapsedMs: 12_345,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    ...overrides,
  };
}

/** 가짜 git 의 n 번째 푸시 SHA(40자). 첫 것은 짧게 'abc1234' 로 보인다 — 옛 시험의 기대 글이 그대로 맞는다. */
export function fakeSha(n: number): string {
  return (0xabc1233 + n).toString(16).padEnd(40, '0');
}

/** 첫 푸시의 SHA. */
export const SHA1 = fakeSha(1);

/** 체크 하나(CheckRun). `conclusion` 이 null 이면 진행 중. */
export function ciRun(name: string, conclusion: string | null, extra: Partial<RollupCheck> = {}): RollupCheck {
  return {
    kind: 'run',
    name,
    status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
    conclusion,
    required: false,
    url: `https://github.com/acme/shop/actions/runs/1/job/${name.length}`,
    runId: name.length,
    ...extra,
  };
}

export function project(path: string, overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    path,
    defaultBranch: 'develop',
    httpUrl: `https://github.com/${path}.git`,
    webUrl: `https://github.com/${path}`,
    ownerType: 'User',
    ...overrides,
  };
}

export function issue(iid: number, overrides: Partial<Issue> = {}): Issue {
  return {
    iid,
    title: `이슈 ${iid}`,
    description: '본문',
    webUrl: `https://github.com/acme/shop/issues/${iid}`,
    labels: ['ai-fix'],
    author: 'me',
    authorAssociation: 'OWNER',
    createdAt: '2026-11-16T00:00:00Z',
    state: 'open',
    ...overrides,
  };
}

/** 가짜 GitHub. 저장소·이슈를 넣어 두고, 부른 것을 `calls` 에 남긴다. */
export class FakeGitHub {
  readonly projects = new Map<string, Project>();
  /** `owner/repo` → 이슈들 */
  readonly issues = new Map<string, Issue[]>();
  readonly calls: string[] = [];
  readonly comments: { repo: string; number: number; body: string }[] = [];
  readonly pulls: { repo: string; head: string; base: string; title: string; description: string; draft: boolean }[] = [];
  readonly created: { repo: string; title: string; description: string | null | undefined; labels: string | null | undefined }[] = [];
  ownRepoList: RepoList = { repos: [], truncated: false };
  trustedOnly = true;
  /** 이름이 든 호출을 실패시킨다(예: `openPullRequest`). */
  readonly failing = new Map<string, Error>();
  notes: string[] = [];

  add(path: string, issues: Issue[] = [], overrides: Partial<Project> = {}): Project {
    const p = project(path, overrides);
    this.projects.set(path.toLowerCase(), p);
    this.issues.set(p.path, issues);
    return p;
  }

  #enter(name: string, detail: string): void {
    this.calls.push(`${name} ${detail}`);
    const error = this.failing.get(name);
    if (error !== undefined) {
      throw error;
    }
  }

  requiresTrustedAuthor(): boolean {
    return this.trustedOnly;
  }

  hasToken(): boolean {
    return true;
  }

  async project(repo: string): Promise<Project> {
    this.#enter('project', repo);
    const p = this.projects.get(repo.toLowerCase());
    if (p === undefined) {
      throw new GitHubError('NOT_ACCESSIBLE', 404, `GitHub API 404: ${repo}`);
    }
    return p;
  }

  async ownRepos(): Promise<RepoList> {
    this.#enter('ownRepos', '');
    return this.ownRepoList;
  }

  async openIssues(repo: string, label: string | null | undefined): Promise<Issue[]> {
    this.#enter('openIssues', `${repo} ${label}`);
    return (this.issues.get(repo) ?? []).filter((i) => i.state === 'open' && (label == null || i.labels.includes(label)));
  }

  async recentOpenIssues(repo: string, limit: number): Promise<Issue[]> {
    this.#enter('recentOpenIssues', `${repo} ${limit}`);
    return (this.issues.get(repo) ?? []).filter((i) => i.state === 'open').slice(0, limit);
  }

  async issue(repo: string, number: number): Promise<Issue> {
    this.#enter('issue', `${repo}#${number}`);
    const found = (this.issues.get(repo) ?? []).find((i) => i.iid === number);
    if (found === undefined) {
      throw new GitHubError('NOT_ACCESSIBLE', 404, `GitHub API 404: ${repo}#${number}`);
    }
    return found;
  }

  async createIssue(
    repo: string,
    title: string,
    description: string | null | undefined,
    labels: string | null | undefined,
  ): Promise<Issue> {
    this.#enter('createIssue', `${repo} ${title}`);
    this.created.push({ repo, title, description, labels });
    const list = this.issues.get(repo) ?? [];
    const made = issue(100 + list.length, {
      title,
      description: description ?? '',
      labels: labels == null ? [] : [labels],
      webUrl: `https://github.com/${repo}/issues/${100 + list.length}`,
    });
    list.push(made);
    this.issues.set(repo, list);
    return made;
  }

  async issueNotes(repo: string, number: number, _limit: number): Promise<string[]> {
    this.#enter('issueNotes', `${repo}#${number}`);
    return this.notes;
  }

  async comment(repo: string, number: number, body: string): Promise<void> {
    this.#enter('comment', `${repo}#${number}`);
    this.comments.push({ repo, number, body });
  }

  /** `owner/repo` → 브랜치 이름들(최근 갱신 순). 넣지 않은 저장소는 기본 브랜치 하나. */
  readonly branchNames = new Map<string, string[]>();

  async branches(repo: string, search: string | null | undefined): Promise<string[]> {
    this.#enter('branches', `${repo} ${search ?? ''}`.trim());
    const p = await this.project(repo);
    const names = this.branchNames.get(p.path) ?? [p.defaultBranch];
    const q = (search ?? '').trim().toLowerCase();
    return q === '' ? [...names] : names.filter((n) => n.toLowerCase().includes(q));
  }

  async branchExists(repo: string, branch: string | null | undefined): Promise<boolean> {
    this.#enter('branchExists', `${repo}@${branch}`);
    const p = await this.project(repo);
    return (this.branchNames.get(p.path) ?? [p.defaultBranch]).includes(branch ?? '');
  }

  /** PR 번호 → 상태. `openPullRequest` 가 OPEN 으로 만들고, 가짜 git 의 푸시가 head 를 옮긴다. 시험은 `setPr` 로 바꾼다. */
  readonly prs = new Map<number, PullStatus>();
  /** 브랜치 → 마지막으로 푸시된 SHA(가짜 git 이 알린다). */
  readonly heads = new Map<string, string>();
  required: string[] = [];
  /** 꺼진 워크플로 경로(null = 목록을 읽지 못함). */
  workflowsOff: ReadonlySet<string> | null = new Set();
  /** 작업 id → 로그 끝 */
  readonly logs = new Map<number, string>();
  /** 병합 응답을 차례로(비면 성공). */
  readonly mergeResults: MergeOutcome[] = [];
  readonly merges: { repo: string; number: number; sha: string; method: string }[] = [];
  readonly closed: { repo: string; number: number }[] = [];
  readonly deletedBranches: string[] = [];
  mergeOpts: MergeOptions = { merge: true, squash: true, rebase: true, deleteBranchOnMerge: false };
  /** pullStatus 직전에 끼워 넣을 일(겹침 시험). */
  beforeStatus: (() => void | Promise<void>) | null = null;
  /** mergeOptions 직전에 끼워 넣을 일(사람 병합 ↔ 중단 겹침 시험 — I3). */
  beforeMergeOptions: (() => void | Promise<void>) | null = null;
  /** mergePullRequest 안에서(결과를 정하기 전에) 끼워 넣을 일 — 병합 호출 중의 중단·GitHub 쪽 병합을 흉내 낸다. */
  beforeMerge: (() => void | Promise<void>) | null = null;

  async openPullRequest(
    repo: string,
    head: string,
    base: string,
    title: string,
    description: string,
    draft: boolean,
  ): Promise<PullRequestRef> {
    this.#enter('openPullRequest', `${repo} ${head}→${base}${draft ? ' draft' : ''}`);
    this.pulls.push({ repo, head, base, title, description, draft });
    const number = this.pulls.length;
    this.prs.set(number, {
      state: 'OPEN',
      merged: false,
      headRefOid: this.heads.get(head) ?? '',
      baseRef: base,
      mergeStateStatus: 'CLEAN',
      mergeCommitSha: null,
      checks: [],
      truncated: false,
    });
    return { url: `https://github.com/${repo}/pull/${number}`, number };
  }

  /** 가짜 git 이 푸시하면 부른다: 그 브랜치의 열린 PR head 를 옮기고 체크를 비운다(새 커밋엔 아직 체크가 없다). */
  pushedTo(branch: string, sha: string): void {
    this.heads.set(branch, sha);
    this.pulls.forEach((p, i) => {
      const st = this.prs.get(i + 1);
      if (p.head === branch && st !== undefined && st.state === 'OPEN') {
        this.prs.set(i + 1, { ...st, headRefOid: sha, checks: [] });
      }
    });
  }

  /** PR 상태를 고친다. 주지 않은 칸은 그대로 — `baseRef` 를 주지 않으면 PR 을 올릴 때의 기준 브랜치다. */
  setPr(number: number, patch: Partial<PullStatus>): void {
    const st = this.prs.get(number);
    if (st === undefined) {
      throw new Error(`PR ${number} 없음`);
    }
    this.prs.set(number, { ...st, ...patch });
  }

  async pullStatus(repo: string, number: number): Promise<PullStatus> {
    this.#enter('pullStatus', `${repo}#${number}`);
    await this.beforeStatus?.();
    const st = this.prs.get(number);
    if (st === undefined) {
      throw new GitHubError('NOT_ACCESSIBLE', 404, `GitHub API 404: pull ${number}`);
    }
    return st;
  }

  async requiredChecks(repo: string, branch: string): Promise<string[]> {
    this.#enter('requiredChecks', `${repo}@${branch}`);
    return [...this.required];
  }

  async disabledWorkflows(repo: string): Promise<ReadonlySet<string> | null> {
    this.#enter('disabledWorkflows', repo);
    return this.workflowsOff;
  }

  async jobLogTail(repo: string, jobId: number, _lines: number): Promise<string | null> {
    this.#enter('jobLogTail', `${repo} ${jobId}`);
    return this.logs.get(jobId) ?? null;
  }

  async mergePullRequest(repo: string, number: number, sha: string, method: string): Promise<MergeOutcome> {
    this.#enter('mergePullRequest', `${repo}#${number} ${sha.slice(0, 7)} ${method}`);
    this.merges.push({ repo, number, sha, method });
    await this.beforeMerge?.();
    const r = this.mergeResults.shift() ?? { merged: true as const, sha: 'f'.repeat(40) };
    if (r.merged) {
      this.setPr(number, { state: 'MERGED', merged: true, mergeCommitSha: r.sha });
    }
    return r;
  }

  async closeIssue(repo: string, number: number): Promise<void> {
    this.#enter('closeIssue', `${repo}#${number}`);
    this.closed.push({ repo, number });
  }

  async deleteBranch(repo: string, branch: string): Promise<boolean> {
    this.#enter('deleteBranch', `${repo} ${branch}`);
    this.deletedBranches.push(branch);
    return true;
  }

  async mergeOptions(repo: string): Promise<MergeOptions> {
    this.#enter('mergeOptions', repo);
    await this.beforeMergeOptions?.();
    return this.mergeOpts;
  }
}

/** 가짜 git. 작업트리는 임시 폴더에 `.git` 폴더만 만든다. */
export class FakeGit {
  readonly root: string;
  readonly calls: string[] = [];
  stat = ' A.java | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)';
  diffText = 'diff --git a/A.java b/A.java\n@@ -1 +1 @@\n-a\n+b';
  changed = ['A.java'];
  remoteBranches = new Set<string>();
  readonly failing = new Map<string, Error>();
  /** 어떤 호출 직전에 끼워 넣을 일(겹침 시험용). */
  readonly before = new Map<string, () => void | Promise<void>>();

  constructor(root: string) {
    this.root = root;
  }

  async #enter(name: string, detail: string): Promise<void> {
    this.calls.push(`${name} ${detail}`.trim());
    await this.before.get(name)?.();
    const error = this.failing.get(name);
    if (error !== undefined) {
      throw error;
    }
  }

  repoDir(projectPath: string): string {
    return join(this.root, projectPath.replaceAll('/', '__'));
  }

  sessionDir(projectPath: string, iid: number): string {
    return join(this.root, `${projectPath.replaceAll('/', '__')}__wt`, `issue-${iid}`);
  }

  async prepare(projectPath: string, _httpUrl: string, defaultBranch: string, iid: number): Promise<string> {
    await this.#enter('prepare', `${projectPath}#${iid} ${defaultBranch}`);
    const dir = this.sessionDir(projectPath, iid);
    mkdirSync(join(dir, '.git'), { recursive: true });
    mkdirSync(join(this.repoDir(projectPath), '.git'), { recursive: true });
    return dir;
  }

  async prepareReference(projectPath: string, _httpUrl: string, branch: string): Promise<string> {
    await this.#enter('prepareReference', `${projectPath}@${branch}`);
    return join(this.root, `${projectPath.replaceAll('/', '__')}__ref`, branch);
  }

  /** 참고 작업트리 → 그 안에 생긴 변경(`git status` 글). 되돌리면 지워진다. */
  readonly refChanges = new Map<string, string>();
  readonly refResets: string[] = [];

  async referenceChanges(dir: string): Promise<string> {
    return this.refChanges.get(dir) ?? '';
  }

  async resetReference(dir: string): Promise<void> {
    this.refResets.push(dir);
    this.refChanges.delete(dir);
  }

  async cleanup(projectPath: string, iid: number): Promise<void> {
    await this.#enter('cleanup', `${projectPath}#${iid}`);
    rmSync(this.sessionDir(projectPath, iid), { recursive: true, force: true });
  }

  async remoteBranchExists(_dir: string, branch: string): Promise<boolean> {
    await this.#enter('remoteBranchExists', branch);
    return this.remoteBranches.has(branch);
  }

  async diffStat(_dir: string): Promise<string> {
    await this.#enter('diffStat', '');
    return this.stat;
  }

  async diff(_dir: string, maxChars: number): Promise<string> {
    await this.#enter('diff', String(maxChars));
    return this.work ?? this.diffText;
  }

  /**
   * 작업트리의 안 올린 변경(`diff` 가 돌려줄 글). null 이면 옛 고정값(`diffText`) — 작업트리를 흉내 내지 않는 시험.
   * `setWork` 가 채운다.
   */
  work: string | null = null;
  #edits = 0;

  /**
   * 작업트리의 안 올린 변경을 정한다: 바뀐 파일 목록·통계·diff 를 한꺼번에. 빈 목록이면 깨끗한 작업트리(푸시 직후).
   * 부를 때마다 diff 글이 달라진다 — 「세션이 이번 회차에 무엇인가 바꿨다」를 가릴 수 있다(PR 수정 시험, `editing`).
   */
  setWork(files: readonly string[]): void {
    this.changed = [...files];
    this.stat = files.map((f) => ` ${f} | 1 +`).join('\n');
    this.work = files.length === 0 ? '' : `edit ${++this.#edits}\n${files.map((f) => `diff --git a/${f} b/${f}`).join('\n')}`;
  }

  async show(_dir: string, sha: string, _maxChars: number): Promise<string> {
    await this.#enter('show', sha);
    return `commit ${sha}\n${this.diffText}`;
  }

  async hasChanges(_dir: string): Promise<boolean> {
    await this.#enter('hasChanges', '');
    return this.stat.trim() !== '';
  }

  async changedFiles(_dir: string): Promise<string[]> {
    await this.#enter('changedFiles', '');
    return this.changed;
  }

  async commitAndPush(_dir: string, branch: string, message: string): Promise<string> {
    await this.#enter('commitAndPush', branch);
    return this.#push(branch, message);
  }

  readonly pushed: { branch: string; message: string }[] = [];
  #pushes = 0;
  /** 푸시를 가짜 GitHub 에 알린다(harness 가 잇는다). */
  onPush: ((branch: string, sha: string) => void) | null = null;
  lastSha: string | null = null;
  syncResult: SyncResult = { result: 'ff', local: [] };
  /** 원격 PR 브랜치의 지금 SHA — 맞추기 전의 낯선 커밋 확인(N8)을 흉내 낸다. null 이면 흉내 내지 않는다(아는 것으로 본다). */
  remoteHead: string | null = null;
  /** HEAD·base 의 .github/workflows 파일 */
  workflowFiles: { path: string; text: string }[] = [];
  baseWorkflowFiles: { path: string; text: string }[] = [];
  /** HEAD 에 있는 다른 CI 파일 */
  otherCi: string[] = [];
  conflicts: boolean | null = false;
  checkConflicted = false;

  /**
   * 켜면 푸시가 작업트리를 깨끗하게 만든다(진짜 git 처럼 — 커밋하면 안 올린 변경이 없다). 리뷰는 깨끗한 작업트리만 리뷰하므로
   * 리뷰 시험이 켠다. 꺼 두면(기본) 옛 시험처럼 바뀐 파일 목록이 그대로 남는다.
   */
  pushCleans = false;

  #push(branch: string, message: string): string {
    this.pushed.push({ branch, message });
    const sha = fakeSha(++this.#pushes);
    this.lastSha = sha;
    if (this.pushCleans) {
      this.setWork([]);
    }
    this.onPush?.(branch, sha);
    return sha;
  }

  /** 커밋만 하고 아직 올리지 않은 뒤따르는 커밋(C7) — 푸시가 실패하면 커밋 전 모습으로 되돌린다(진짜 git 의 `reset --mixed HEAD~1`). */
  #unpushed: { sha: string; message: string; lastSha: string | null; work: string | null; changed: string[]; stat: string } | null = null;

  /** 뒤따르는 커밋(C7): SHA 를 정하고 작업트리 HEAD 를 옮긴다 — 가짜 GitHub 에는 푸시할 때 알린다. */
  async commitFollowUp(_dir: string, message: string): Promise<string> {
    await this.#enter('commitFollowUp', '');
    const sha = fakeSha(++this.#pushes);
    this.#unpushed = { sha, message, lastSha: this.lastSha, work: this.work, changed: [...this.changed], stat: this.stat };
    this.lastSha = sha;
    if (this.pushCleans) {
      this.setWork([]);
    }
    return sha;
  }

  async pushFollowUp(_dir: string, branch: string): Promise<void> {
    const unpushed = this.#unpushed;
    this.#unpushed = null;
    try {
      await this.#enter('pushFollowUp', branch);
    } catch (e) {
      if (unpushed !== null) {
        // 커밋을 푼다 — 변경은 작업트리로. 번호는 되돌린다(다음 커밋이 같은 번호를 쓴다 — 옛 시험의 SHA 순서를 지킨다)
        this.lastSha = unpushed.lastSha;
        this.work = unpushed.work;
        this.changed = unpushed.changed;
        this.stat = unpushed.stat;
        this.#pushes -= 1;
      }
      throw e;
    }
    if (unpushed !== null) {
      this.pushed.push({ branch, message: unpushed.message });
      this.onPush?.(branch, unpushed.sha);
    }
  }

  async syncToRemote(_dir: string, branch: string, hard: boolean, known: readonly string[] | null = null): Promise<SyncResult> {
    await this.#enter('syncToRemote', `${branch}${hard ? ' hard' : ''}`);
    if (known !== null && this.remoteHead !== null && !known.includes(this.remoteHead)) {
      return { result: 'foreign', local: this.syncResult.local, remote: this.remoteHead };
    }
    return this.syncResult;
  }

  async prepareFromBranch(projectPath: string, _httpUrl: string, branch: string, iid: number): Promise<string> {
    await this.#enter('prepareFromBranch', `${projectPath}#${iid} ${branch}`);
    const dir = this.sessionDir(projectPath, iid);
    mkdirSync(join(dir, '.git'), { recursive: true });
    return dir;
  }

  async fetchBase(_dir: string, base: string): Promise<void> {
    await this.#enter('fetchBase', base);
  }

  /** 작업트리 HEAD 를 따로 정한다(리뷰의 「작업트리가 PR head 인가」 시험). null 이면 마지막 푸시의 SHA. */
  treeHead: string | null = null;

  async headSha(_dir: string): Promise<string> {
    return this.treeHead ?? this.lastSha ?? '';
  }

  // ---- PR 리뷰의 범위(3.6.0)
  /** merge-base 가 돌려줄 SHA. */
  mergeBaseSha = 'ba5e'.padEnd(40, '0');
  /** PR 이 바꾼 파일(이름 바꾸기를 찾지 않은 목록). */
  rangeFiles: string[] = ['A.java'];
  /** 범위 diff 의 크기(더한 줄 + 지운 줄). */
  rangeLines = 12;
  patch: string | null = 'f00d'.padEnd(40, '0');

  async mergeBase(_dir: string, ref: string): Promise<string> {
    await this.#enter('mergeBase', ref);
    return this.mergeBaseSha;
  }

  async changedSinceNoRenames(_dir: string, base: string): Promise<string[]> {
    await this.#enter('changedSinceNoRenames', base.slice(0, 7));
    return this.rangeFiles;
  }

  async rangeStat(_dir: string, base: string): Promise<number> {
    await this.#enter('rangeStat', base.slice(0, 7));
    return this.rangeLines;
  }

  /** 범위 모양(3.7.0 관문). null 이면 `rangeFiles`·`rangeLines` 로 만든다(보통 파일, 줄은 첫 파일에 몰아 둔다, 줄마다 40바이트). */
  shapeValue: RangeShape | null = null;

  async rangeShape(_dir: string, base: string): Promise<RangeShape> {
    await this.#enter('rangeShape', base.slice(0, 7));
    if (this.shapeValue !== null) {
      return this.shapeValue;
    }
    const files = this.rangeFiles.map((path, i) => ({
      path,
      added: i === 0 ? this.rangeLines : 0,
      deleted: 0,
      binary: false,
      kind: 'file' as const,
      modeChanged: false,
    }));
    return { files, bytes: this.rangeLines * 40 };
  }

  async patchId(_dir: string, base: string): Promise<string | null> {
    await this.#enter('patchId', base.slice(0, 7));
    return this.patch;
  }

  async changedSince(_dir: string, base: string): Promise<string[]> {
    await this.#enter('changedSince', base);
    return this.changed;
  }

  async rangeDiff(_dir: string, base: string, head: string, _maxChars: number): Promise<string> {
    await this.#enter('rangeDiff', `${base}...${head.slice(0, 7)}`);
    return `range ${base}...${head.slice(0, 7)}\n${this.diffText}`;
  }

  async filesAt(_dir: string, ref: string, _folder: string): Promise<{ path: string; text: string }[]> {
    await this.#enter('filesAt', ref);
    return ref === 'HEAD' ? this.workflowFiles : this.baseWorkflowFiles;
  }

  async pathsAt(_dir: string, _ref: string, paths: readonly string[]): Promise<string[]> {
    return paths.filter((p) => this.otherCi.includes(p));
  }

  async mergeTreeConflicts(_dir: string, base: string): Promise<boolean | null> {
    await this.#enter('mergeTreeConflicts', base);
    return this.conflicts;
  }

  async checkTree(dir: string, base: string): Promise<CheckTree> {
    await this.#enter('checkTree', base);
    const path = `${dir}__check`;
    mkdirSync(path, { recursive: true });
    return {
      dir: path,
      conflicted: this.checkConflicted,
      dispose: async () => {
        this.calls.push('disposeCheck');
        rmSync(path, { recursive: true, force: true });
      },
    };
  }

  branchName(workType: string | null | undefined, issueNumber: number): string {
    return `${workType ?? 'fix'}/${issueNumber}`;
  }
}

export type AgentStep = RunResult | Error | ((request: RunRequest) => RunResult | Promise<RunResult>);

/**
 * 에이전트 단계: 작업트리의 파일을 고친 뒤 답한다 — 가짜 git 이 「이번 회차에 세션이 바꿨다」를 보게 한다(PR 수정 시험).
 * 그냥 답(`result(…)`)만 넣은 단계는 작업트리를 건드리지 않는다.
 */
export function editing(git: FakeGit, files: readonly string[], r: RunResult): AgentStep {
  return () => {
    git.setWork(files);
    return r;
  };
}

/** 가짜 코딩 에이전트. `script` 에 넣은 순서대로 답한다(함수면 불러서, Error 면 던진다). */
export class FakeAgent implements CodingAgent {
  readonly provider = 'fake';
  readonly requests: RunRequest[] = [];
  readonly script: AgentStep[] = [];
  readonly killed: string[] = [];
  /** 지금 「실행 중」으로 보일 세션 id → 정보. */
  readonly running = new Map<string, RunInfo>();
  /** kill 이 true 를 돌려줄 세션 id. */
  readonly killable = new Set<string>();

  health() {
    return { provider: 'fake', status: 'ok' as const, summary: '', details: {} };
  }

  async selfTest() {
    return { ok: true, message: '', elapsedMs: 0 };
  }

  async run(request: RunRequest): Promise<RunResult> {
    this.requests.push(request);
    const step = this.script.shift();
    if (step === undefined) {
      throw new Error(`가짜 에이전트: 준비된 답이 없다 (${request.stage} ${request.prompt.slice(0, 40)})`);
    }
    if (step instanceof Error) {
      throw step;
    }
    return typeof step === 'function' ? step(request) : step;
  }

  kill(sessionId: string): boolean {
    this.killed.push(sessionId);
    return this.killable.has(sessionId);
  }

  runInfo(sessionId: string | null): RunInfo | null {
    return sessionId === null ? null : (this.running.get(sessionId) ?? null);
  }

  /** 리뷰(`review`)의 준비된 답 — 차례대로 하나씩 쓴다. 함수면 요청을 받아 답을 만든다(Promise 를 돌려주면 겹침을 만들 수 있다). */
  readonly reviewScript: ReviewStep[] = [];
  readonly reviewRequests: ReviewRequest[] = [];
  /** `reviewSupport()` 가 돌려줄 값. */
  support: boolean | null = true;

  async review(request: ReviewRequest): Promise<ReviewRun> {
    this.reviewRequests.push(request);
    const step = this.reviewScript.shift();
    if (step === undefined) {
      throw new Error(`가짜 에이전트: 준비된 리뷰 답이 없다 (${request.level} ${request.base.slice(0, 7)})`);
    }
    if (step instanceof Error) {
      throw step;
    }
    return typeof step === 'function' ? step(request) : step;
  }

  async reviewSupport(): Promise<boolean | null> {
    return this.support;
  }
}

export type ReviewStep = ReviewRun | Error | ((request: ReviewRequest) => ReviewRun | Promise<ReviewRun>);

/** 가짜 검증. `checks` 를 그대로 돌려준다. */
export class FakeVerifier {
  on = true;
  checks: Check[] = [{ name: 'JS 문법', ok: true, skipped: false, output: '', elapsedMs: 1200 }];
  readonly runs: { worktree: string; projectPath: string | null | undefined; changed: readonly string[] }[] = [];
  /** runChecks 안에서 끼워 넣을 일. */
  during: (() => void | Promise<void>) | null = null;

  enabled(): boolean {
    return this.on;
  }

  async runChecks(
    worktree: string,
    projectPath: string | null | undefined,
    changedFiles: readonly string[],
    _aborted: () => boolean,
  ): Promise<Check[]> {
    this.runs.push({ worktree, projectPath, changed: changedFiles });
    await this.during?.();
    return this.checks;
  }

  reviewerPrompt(
    s: { issueNumber: number },
    _desc: string | null | undefined,
    _diff: string | null | undefined,
    _checks: readonly Check[],
    round: number,
  ): string {
    return `리뷰 요청 #${s.issueNumber} ${round}회차`;
  }

  /** 명시한 검사 명령(없으면 null — 로컬 검사를 하지 않는다). */
  command: string | null = null;
  local: Check = { name: '검사 명령: npm test', ok: true, skipped: false, output: 'ok', elapsedMs: 900 };
  readonly commandRuns: { worktree: string; aborted: () => boolean }[] = [];

  configuredCommand(_projectPath: string | null | undefined): string | null {
    return this.command;
  }

  async runCommand(worktree: string, _projectPath: string | null | undefined, aborted: () => boolean): Promise<Check | null> {
    this.commandRuns.push({ worktree, aborted });
    await this.during?.();
    return this.command === null ? null : this.local;
  }
}

export interface Sent {
  text: string;
  wait: WaitTarget | null;
}

export interface HarnessOptions {
  /** `ISSUE_*` 환경 값을 덮어쓴다. */
  env?: Record<string, string>;
  /** 처음 대상 프로젝트(기본 `acme/shop`). */
  projects?: string[];
  limited?: () => boolean;
  /**
   * 자동 병합 모드(3.7.0). 기본 `off` — 옛 시험이 지금 동작(병합 대기)을 그대로 본다. `null` 이면 적지 않는다(실제 기본값 observe).
   */
  autoMerge?: AutoMergeMode | null;
}

export interface Harness {
  service: IssueAgentService;
  config: IssueConfig;
  github: FakeGitHub;
  git: FakeGit;
  agent: FakeAgent;
  verifier: FakeVerifier;
  sessions: IssueSessionStore;
  events: IssueEventBus;
  notifications: Notifications;
  projects: IssueProjects;
  settings: Settings;
  /** 설정 → 이슈 자동화(진짜 — bot_setting). */
  automation: IssueAutomation;
  /** PR 리뷰 기록(진짜 — pr_review). */
  reviews: PrReviewStore;
  /** PR 리뷰의 맞춤 규칙(서비스가 리뷰마다 읽는다). null 이면 규칙 없음. */
  rules: { text: string | null };
  /** 메신저로 나간 글. */
  sent: Sent[];
  alerts: string[];
  usage: { limited: boolean; untilText: string | null };
  clock: { now: number };
  /** 관문의 UNKNOWN 재시도 기다림(가짜 — 기다리지 않는다). `calls` 에 기다린 밀리초, `hook` 이 있으면 그것을 기다린다. */
  sleeps: { calls: number[]; hook: ((ms: number, signal?: AbortSignal) => void | Promise<void>) | null };
  /** 세션의 이벤트 글(`종류 글`). */
  log(sessionId: number): string[];
  eventsOf(sessionId: number): IssueEventView[];
  session(id: number): IssueSession;
  /** 넣어 둔 작업이 다 끝나기를 기다린다. */
  settle(): Promise<void>;
  close(): void;
}

export function harness(options: HarnessOptions = {}): Harness {
  const env: Record<string, string> = {
    ISSUE_ENABLED: 'true',
    ISSUE_PROJECTS: (options.projects ?? ['acme/shop']).join(','),
    ISSUE_PREFETCH: 'false',
    ISSUE_CONCURRENCY: '1',
    ...options.env,
  };
  const config = issueConfig((key) => env[key]);
  const database: AppDatabase = openMemoryDatabase();
  const root = mkdtempSync(join(tmpdir(), 'issue-harness-'));
  const clock = { now: Date.UTC(2026, 10, 16, 0, 0, 0) };
  const now = () => (clock.now += 1000);

  const github = new FakeGitHub();
  const git = new FakeGit(root);
  const agent = new FakeAgent();
  const verifier = new FakeVerifier();
  git.onPush = (branch, sha) => github.pushedTo(branch, sha);
  const settings = new Settings(database.db);
  const sessions = new IssueSessionStore(database.db, now);
  const reviews = new PrReviewStore(database.db, now);
  const rules = { text: null as string | null };
  const events = new IssueEventBus(database.db, now);
  const notifications = new Notifications(database.db, now);
  const projects = new IssueProjects(config, github, settings, sessions, now);
  const automation = issueAutomation(settings);
  const autoMerge = options.autoMerge === undefined ? 'off' : options.autoMerge;
  if (autoMerge !== null) {
    settings.set(KEY_AUTO_MERGE, autoMerge);
  }
  const sleeps: Harness['sleeps'] = { calls: [], hook: null };
  const refs = new IssueReferences({ github, git, events, projects });
  const prompts = new IssuePrompts(config, (id) => refs.referenceNote(id));
  const sent: Sent[] = [];
  const alerts: string[] = [];
  const usage = { limited: false, untilText: null as string | null };
  const usagePort = { isLimited: () => options.limited?.() ?? usage.limited, limitUntilText: () => usage.untilText };
  const alertPort = { alert: (context: string) => void alerts.push(context) };
  const notifier = new IssueNotifier({
    issue: config,
    notifications,
    alerts: alertPort,
    usage: usagePort,
    channel: { enabled: () => true, send: (text, wait) => void sent.push({ text, wait }) },
  });
  let ids = 0;
  const service = new IssueAgentService({
    config,
    port: 8777,
    github,
    git,
    agent,
    sessions,
    reviews,
    events,
    verifier,
    refs,
    projects,
    notifier,
    prompts,
    reviewRules: () => rules.text,
    usage: usagePort,
    models: () => ({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'haiku',
      reviewEffort: 'low',
    }),
    alerts: alertPort,
    automation,
    now,
    newId: () => `agent-session-${++ids}`,
    sleep: async (ms, signal) => {
      sleeps.calls.push(ms);
      await sleeps.hook?.(ms, signal);
    },
  });

  return {
    service,
    config,
    github,
    git,
    agent,
    verifier,
    sessions,
    events,
    notifications,
    projects,
    settings,
    automation,
    reviews,
    rules,
    sent,
    alerts,
    usage,
    clock,
    sleeps,
    log: (sessionId) => events.events(sessionId, 0, 2000).map((e) => `${e.kind} ${e.message}`),
    eventsOf: (sessionId) => events.events(sessionId, 0, 2000),
    session: (id) => {
      const s = sessions.find(id);
      if (s === null) {
        throw new Error(`세션 ${id} 없음`);
      }
      return s;
    },
    settle: () => service.idle(),
    close: () => {
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
