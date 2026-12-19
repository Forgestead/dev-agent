import { log } from '@forgestead/agent-core/log.ts';
import { deadline } from '@forgestead/agent-core/platform/deadline.ts';

import { apiUrlPolicy, cloneUrl, type GitHubConfig, repoUrl } from '../config/github.ts';
import { graphqlUrl, MAX_CONTEXT_PAGES, mergePages, parsePullStatusPage, PULL_STATUS_QUERY, type PullStatus, tailLines } from './ci.ts';
import type { MergeMethod } from './project-settings.ts';

/**
 * GitHub REST API 최소 클라이언트(fine-grained PAT, Bearer 인증).
 * 저장소 조회 / 라벨 이슈 목록(PR 제외) / 이슈 단건 / 이슈 등록 / 이슈 코멘트 / PR 생성,
 * PR 뒤 자동화(3.5.0): PR 상태·체크(GraphQL) / 필수 체크 / 켜진 워크플로 / 작업 로그 끝 / 병합 / 이슈 닫기 / 브랜치 지우기 / 저장소 병합 옵션.
 * 저장소는 `owner/repo` 로 식별한다. 모든 호출에 제한 시간이 있다. **토큰은 로그·오류 글에 싣지 않는다.**
 */

/** 실패 종류. */
export type GitHubErrorKind =
  /** 401: 토큰 무효·만료. */
  | 'UNAUTHORIZED'
  /** 403/404: 저장소가 토큰의 선택 범위 밖이거나 없음(조직 저장소 포함). */
  | 'NOT_ACCESSIBLE'
  /** 응답 한도(rate limit). */
  | 'RATE_LIMITED'
  /** 422 등 요청 자체가 거부됨(이미 있는 PR 등). */
  | 'REJECTED'
  /** 연결 실패·시간 초과. */
  | 'NETWORK'
  | 'OTHER';

/** GitHub REST 호출 실패. 글에는 상태 코드와 GitHub 오류 문구만 싣는다(토큰·헤더 없음). `status` 는 응답이 없으면 -1. */
export class GitHubError extends Error {
  constructor(
    readonly kind: GitHubErrorKind,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

/**
 * 성공한 응답인가(2xx). 넘겨주는 응답(3xx)은 따라가지 않으므로 성공이 아니다 — 이름이 바뀐 저장소는 301 과 안내 본문을 주는데,
 * 그것을 결과로 읽으면 이슈 목록이 조용히 비고 코멘트·PR 이 만들어지지 않은 채 성공으로 남는다.
 */
export function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** 상태 코드와 한도 헤더로 실패 종류를 가른다. 403 은 한도 소진(remaining=0, retry-after, 문구)이면 RATE_LIMITED. */
export function classify(status: number, remainingZero: boolean, retryAfter: boolean, message: string | null): GitHubErrorKind {
  const m = (message ?? '').toLowerCase();
  const limitText = m.includes('rate limit') || m.includes('abuse detection') || m.includes('secondary rate');
  if (status === 429 || (status === 403 && (remainingZero || retryAfter || limitText))) {
    return 'RATE_LIMITED';
  }
  switch (status) {
    case 401:
      return 'UNAUTHORIZED';
    case 403:
    case 404:
      return 'NOT_ACCESSIBLE';
    case 400:
    case 409:
    case 410:
    case 422:
      return 'REJECTED';
    default:
      return 'OTHER';
  }
}

/** 저장소 정보. `id` 는 표시용(호출에는 쓰지 않는다), `path` 는 `owner/repo`. */
export interface Project {
  readonly id: number;
  readonly path: string;
  readonly defaultBranch: string;
  readonly httpUrl: string;
  readonly webUrl: string;
  /** 소유자 종류(`User`·`Organization`). 새 대상 프로젝트는 개인(User) 저장소만 받는다. */
  readonly ownerType: string;
}

export interface Issue {
  readonly iid: number;
  readonly title: string;
  readonly description: string;
  readonly webUrl: string;
  readonly labels: readonly string[];
  readonly author: string;
  readonly authorAssociation: string;
  readonly createdAt: string;
  /** `open`·`closed`. 목록 API 는 열린 것만 주므로 단건 조회에서만 뜻이 있다. */
  readonly state: string;
}

/** 내 저장소 한 건(목록용). `updatedAt` 은 GitHub 의 ISO 문자열 그대로. */
export interface Repo {
  readonly path: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly archived: boolean;
  readonly fork: boolean;
  readonly updatedAt: string;
  readonly webUrl: string;
}

/** 내 저장소 목록. `truncated` 는 상한에서 잘렸음. */
export interface RepoList {
  readonly repos: readonly Repo[];
  readonly truncated: boolean;
}

/**
 * 설치 점검용 결과(예외 없음). `kind` 가 null 이면 성공. `tokenExpiration` 은 응답 헤더 원문(없으면 null).
 * `acceptedPermissions` 는 `X-Accepted-GitHub-Permissions` 머리글 원문(예: `actions=read` — 거부됐을 때 빠진 권한 이름), 없으면 null.
 */
export interface Probe {
  readonly ok: boolean;
  readonly status: number;
  readonly kind: GitHubErrorKind | null;
  readonly message: string;
  readonly tokenExpiration: string | null;
  readonly acceptedPermissions: string | null;
}

/** 만든 PR: 웹 주소와 번호. */
export interface PullRequestRef {
  readonly url: string;
  readonly number: number;
}

/** 병합 방식(GitHub `merge_method`). 정의는 프로젝트 설정 쪽 한 곳(`project-settings.ts`)이다. */
export type { MergeMethod };

/** 저장소가 허용하는 병합 방식·병합 뒤 브랜치 자동 삭제. 쓰기 권한이 없는 토큰이면 값이 빠져 null. */
export interface MergeOptions {
  readonly merge: boolean | null;
  readonly squash: boolean | null;
  readonly rebase: boolean | null;
  readonly deleteBranchOnMerge: boolean | null;
}

/**
 * 병합 결과(예외 없음). 실패 종류: 409 head 바뀜 · 405 병합할 수 없음(방식·보호 규칙) · 403 권한 · 그 밖의 4xx 거부 ·
 * 5xx·연결 실패는 모름(`status` -1 = 응답 없음 — 병합됐는지 PR 을 다시 읽어 봐야 한다).
 */
export type MergeOutcome =
  | { readonly merged: true; readonly sha: string }
  | {
      readonly merged: false;
      readonly status: number;
      readonly kind: 'HEAD_CHANGED' | 'NOT_MERGEABLE' | 'REJECTED' | 'FORBIDDEN' | 'UNKNOWN';
      readonly message: string;
    };

export const TIMEOUT_MS = 20_000;
/** 작업 로그에서 읽는 상한(끝부분만 남긴다). */
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
/** 작업 로그를 받으며 버리는 것까지 합친 상한 — 넘으면 로그 없음으로 본다(거기까지의 끝은 로그의 끝이 아니다). */
const MAX_LOG_STREAM_BYTES = 64 * 1024 * 1024;
/** GraphQL `mergeStateStatus` 가 미리보기 머리글을 요구하는 GHES 를 위해 붙인다(§14 Q5 실측 전의 안전한 쪽). */
const GRAPHQL_ACCEPT = 'application/vnd.github.merge-info-preview+json, application/vnd.github+json';
const MAX_PER_PAGE = 100;
const MAX_MESSAGE_CHARS = 200;
/** 내 저장소 목록 쪽 수 상한(쪽당 100개 → 1,000개). */
export const MAX_REPO_PAGES = 10;
/** 브랜치 규칙·워크플로 목록의 쪽 수 상한(쪽당 100개). */
const MAX_LIST_PAGES = 10;
const API_VERSION = '2022-11-28';
/** 응답 본문 상한(바이트). 이보다 크면 연결 실패로 본다(메모리 보호). */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** 토큰 만료일 응답 헤더(fine-grained PAT 일 때만 온다). */
export const EXPIRATION_HEADER = 'github-authentication-token-expiration';
/** 요청에 필요한 권한(거부된 응답에 온다 — 설치 점검이 빠진 권한 이름으로 쓴다). */
export const ACCEPTED_PERMISSIONS_HEADER = 'x-accepted-github-permissions';
/** 이슈·코멘트 작성자로서 신뢰하는 author_association(저장소에 쓰기 관계가 있는 쪽). */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** author_association 이 저장소 쓰기 관계(OWNER/MEMBER/COLLABORATOR)인지. */
export function isTrustedAssociation(association: string | null | undefined): boolean {
  return association != null && TRUSTED_ASSOCIATIONS.has(association.trim().toUpperCase());
}

export function isClosed(issue: Issue): boolean {
  return issue.state.toLowerCase() === 'closed';
}

/** 병합 방식: 프로젝트 설정 → 저장소가 허용하는 것 merge → squash → rebase → 모르면 merge(정한 것 (j)). */
export function pickMethod(saved: MergeMethod | null, opts: MergeOptions | null): MergeMethod {
  if (saved !== null) {
    return saved;
  }
  for (const m of ['merge', 'squash', 'rebase'] as const) {
    if (opts?.[m] === true) {
      return m;
    }
  }
  return 'merge';
}

/** `owner/repo#12` 표기. */
export function issueRef(projectPath: string, issue: Issue): string {
  return `${projectPath}#${issue.iid}`;
}

/** `owner/repo` 형식만 받는다(경로 조작 방지). */
export function ownerRepo(repo: string | null | undefined): [string, string] {
  const text = (repo ?? '').trim();
  if (!REPO.test(text)) {
    throw new Error(`저장소는 owner/repo 형식이어야 합니다: ${repo}`);
  }
  const [owner, name] = text.split('/') as [string, string];
  for (const part of [owner, name]) {
    if (part === '.' || part === '..') {
      throw new Error(`저장소 이름에 '.'·'..' 은 쓸 수 없습니다: ${repo}`);
    }
  }
  return [owner, name];
}

type Json = Record<string, unknown>;

interface Raw {
  readonly status: number;
  readonly headers: Headers;
  /** JSON 이 아닌 본문(프록시 오류 페이지 등)이면 null — 문구 없이 상태 코드만 쓴다. */
  readonly body: unknown;
}

export interface GitHubClientOptions {
  /** 호출 하나의 제한 시간(연결부터 본문까지). */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export class GitHubClient {
  readonly #config: GitHubConfig;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(config: GitHubConfig, options: GitHubClientOptions = {}) {
    this.#config = config;
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#fetch = options.fetch ?? fetch;
  }

  /** 신뢰 작성자 확인이 켜져 있는지(`GITHUB_TRUSTED_AUTHORS_ONLY`, 기본 켜짐). */
  requiresTrustedAuthor(): boolean {
    return this.#config.trustedAuthorsOnly;
  }

  /** 토큰이 설정돼 있는지(값은 내보내지 않는다). */
  hasToken(): boolean {
    return this.#config.token !== null;
  }

  // ---------------------------------------------------------------- 저장소

  async project(repo: string): Promise<Project> {
    const [o, r] = ownerRepo(repo);
    const p = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}`)).body;
    if (!isRecord(p) || p.id == null) {
      throw new Error(`GitHub 저장소 조회 실패: ${repo}`);
    }
    const path = text(p, 'full_name', repo);
    return {
      id: Number(p.id),
      path,
      defaultBranch: text(p, 'default_branch', 'main'),
      httpUrl: text(p, 'clone_url', cloneUrl(this.#config, path)),
      webUrl: text(p, 'html_url', repoUrl(this.#config, path)),
      ownerType: text(p.owner, 'type', ''),
    };
  }

  /** 원격에 브랜치가 있는지. 404 → false(그 밖의 실패는 예외). */
  async branchExists(repo: string, branch: string | null | undefined): Promise<boolean> {
    if (branch == null || branch.trim() === '') {
      return false;
    }
    const [o, r] = ownerRepo(repo);
    try {
      const b = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/branches/${branchPath(branch)}`)).body;
      return isRecord(b) && b.name != null;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) {
        return false;
      }
      throw e;
    }
  }

  /**
   * 브랜치 이름 목록(최대 100개, GitHub 가 주는 순서). `search` 가 있으면 이름에 포함된 것만. 질의 탭의 브랜치 선택용.
   * GitHub 는 브랜치 목록의 정렬·검색을 지원하지 않아 첫 쪽을 받아 거른다.
   */
  async branches(repo: string, search: string | null | undefined): Promise<string[]> {
    const [o, r] = ownerRepo(repo);
    const arr = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/branches?per_page=${MAX_PER_PAGE}`)).body;
    const needle = (search ?? '').trim().toLowerCase();
    const out: string[] = [];
    for (const n of records(arr)) {
      const name = text(n, 'name', '');
      if (name !== '' && (needle === '' || name.toLowerCase().includes(needle))) {
        out.push(name);
      }
    }
    return out;
  }

  /**
   * 토큰의 내 소유 저장소(최근 갱신 순). 쪽당 100개, 최대 `MAX_REPO_PAGES` 쪽. 다음 쪽이 없으면(100개 미만이거나 Link 에 next 없음) 멈춘다.
   * 소유자가 개인 계정(User)이 아닌 항목(조직)은 버린다. 화면이 창을 열 때만 부른다.
   */
  async ownRepos(): Promise<RepoList> {
    if (!this.hasToken()) {
      throw new GitHubError('UNAUTHORIZED', -1, 'GitHub 토큰이 설정되지 않았습니다');
    }
    const repos: Repo[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const raw = await this.#send('GET', `/user/repos?affiliation=owner&sort=updated&per_page=${MAX_PER_PAGE}&page=${page}`);
      const received = Array.isArray(raw.body) ? raw.body.length : 0;
      for (const n of records(raw.body)) {
        const repo = toRepo(n);
        if (repo !== null) {
          repos.push(repo);
        }
      }
      if (received < MAX_PER_PAGE || !(raw.headers.get('link') ?? '').includes('rel="next"')) {
        break;
      }
      truncated = page === MAX_REPO_PAGES;
    }
    return { repos, truncated };
  }

  // ---------------------------------------------------------------- 이슈

  /** 라벨이 붙은 열린 이슈(오래된 순, PR 제외, 최대 50건). `label` 이 비면 열린 이슈 전부. */
  async openIssues(repo: string, label: string | null | undefined): Promise<Issue[]> {
    const [o, r] = ownerRepo(repo);
    const lbl = (label ?? '').trim();
    const query = `state=open&sort=created&direction=asc&per_page=${MAX_PER_PAGE}${lbl === '' ? '' : `&labels=${seg(lbl)}`}`;
    return issuesOnly((await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/issues?${query}`)).body, 50);
  }

  /** 열린 이슈 최근 갱신 순(라벨 무관, PR 제외, 최대 `limit`≤100건) — 에이전트 화면 「이슈 목록」용. */
  async recentOpenIssues(repo: string, limit: number): Promise<Issue[]> {
    const [o, r] = ownerRepo(repo);
    const arr = (
      await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/issues?state=open&sort=updated&direction=desc&per_page=${MAX_PER_PAGE}`)
    ).body;
    return issuesOnly(arr, Math.max(1, Math.min(limit, MAX_PER_PAGE)));
  }

  async issue(repo: string, number: number): Promise<Issue> {
    const [o, r] = ownerRepo(repo);
    const n = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/issues/${issueNumber(number)}`)).body;
    if (!isRecord(n) || n.number == null) {
      throw new Error(`GitHub 이슈 조회 실패: ${repo}#${number}`);
    }
    if ('pull_request' in n) {
      throw new Error(`${repo}#${number} 는 이슈가 아니라 풀 리퀘스트입니다.`);
    }
    return toIssue(n);
  }

  /** 이슈 등록(화면의 「새 이슈」). `labels` 는 쉼표 구분, 비면 라벨 없이. */
  async createIssue(
    repo: string,
    title: string,
    description: string | null | undefined,
    labels: string | null | undefined,
  ): Promise<Issue> {
    const [o, r] = ownerRepo(repo);
    const body: Json = { title, body: description ?? '' };
    if (labels != null && labels.trim() !== '') {
      body.labels = labels
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    }
    const n = (await this.#send('POST', `/repos/${seg(o)}/${seg(r)}/issues`, body)).body;
    if (!isRecord(n) || n.number == null) {
      throw new Error(`GitHub 이슈 등록 실패: ${repo}`);
    }
    log.info(`GitHub 이슈 등록 repo=${repo} number=${Number(n.number)}`);
    return toIssue(n);
  }

  /** 이슈 코멘트 글 목록(`작성자: 본문`) — 분석 맥락으로 쓴다. 신뢰 작성자 확인이 켜져 있으면 OWNER/MEMBER/COLLABORATOR 의 것만. */
  async issueNotes(repo: string, number: number, limit: number): Promise<string[]> {
    const [o, r] = ownerRepo(repo);
    const perPage = Math.max(1, Math.min(limit, MAX_PER_PAGE));
    const arr = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/issues/${issueNumber(number)}/comments?per_page=${perPage}`)).body;
    const out: string[] = [];
    for (const c of records(arr)) {
      if (this.#config.trustedAuthorsOnly && !isTrustedAssociation(text(c, 'author_association', ''))) {
        continue;
      }
      out.push(`${text(c.user, 'login', '?')}: ${text(c, 'body', '')}`);
    }
    return out;
  }

  async comment(repo: string, number: number, body: string): Promise<void> {
    const [o, r] = ownerRepo(repo);
    await this.#send('POST', `/repos/${seg(o)}/${seg(r)}/issues/${issueNumber(number)}/comments`, { body });
    log.info(`GitHub 이슈 코멘트 작성 repo=${repo} number=${number}`);
  }

  // ---------------------------------------------------------------- PR

  /**
   * PR 만들기(`head` = 작업 브랜치, `base` = 대상 브랜치). `draft`: PR 뒤 자동화를 켠 세션은 일반 PR(§1-2).
   * 돌려주는 값: 웹 주소와 번호.
   */
  async openPullRequest(
    repo: string,
    head: string,
    base: string,
    title: string,
    description: string,
    draft: boolean,
  ): Promise<PullRequestRef> {
    const [o, r] = ownerRepo(repo);
    const pr = (await this.#send('POST', `/repos/${seg(o)}/${seg(r)}/pulls`, { title, head, base, body: description, draft })).body;
    const url = text(pr, 'html_url', '');
    const number = isRecord(pr) && typeof pr.number === 'number' ? pr.number : 0;
    log.info(`GitHub PR 생성 repo=${repo} ${head} -> ${base} #${number}${draft ? ' (draft)' : ''}`);
    return { url, number };
  }

  /**
   * PR 상태·마지막 커밋의 체크(GraphQL — §2-2). contexts 는 100개씩 `MAX_CONTEXT_PAGES` 쪽까지(넘으면 `truncated`).
   * 뒤 쪽의 head 가 첫 쪽과 다르면(읽는 사이 푸시) 예외. PR 은 읽혔는데 응답에 오류가 섞였으면 예외 없이 `checksError` 에 싣는다.
   */
  async pullStatus(repo: string, number: number): Promise<PullStatus> {
    const [owner, name] = ownerRepo(repo);
    issueNumber(number);
    let cursor: string | null = null;
    let first: PullStatus | null = null;
    const more: PullStatus[] = [];
    for (let i = 0; i < MAX_CONTEXT_PAGES; i++) {
      const page = this.#readStatusPage(await this.#graphql(PULL_STATUS_QUERY, { owner, name, number, cursor }));
      if (first === null) {
        first = page.status;
      } else if (page.status.headRefOid !== first.headRefOid) {
        // 쪽을 넘기는 사이 푸시가 왔다 — 두 커밋의 체크를 섞어 판정하지 않는다(부르는 쪽이 다음 주기에 다시 읽는다)
        throw new GitHubError('OTHER', 200, 'PR 상태를 읽는 사이 PR head 가 바뀌었습니다');
      } else {
        more.push(page.status);
      }
      cursor = page.next;
      if (cursor === null) {
        return mergePages(first, more, false);
      }
    }
    return mergePages(first!, more, true);
  }

  /**
   * 필수 체크 이름: rulesets + 고전 보호(§2-1 의 1). **읽지 못하면 예외** — 부르는 쪽이 「모름」, 곧 CI 가 있다고 본다(N10:
   * 실패를 「필수 체크 없음」으로 삼키면 CI 가 있는 저장소를 「CI 없음」으로 읽을 수 있다). 「규칙 없음」으로 읽는 것은 둘뿐이다:
   * 규칙 API 가 없는 GHES(404), 규칙을 둘 수 없는 요금제의 403(`planLacksRules` — 무료 요금제의 비공개 저장소).
   * 규칙은 쪽을 넘겨 읽는다(쪽마다 100개).
   */
  async requiredChecks(repo: string, branch: string): Promise<string[]> {
    const [o, r] = ownerRepo(repo);
    const path = branchPath(branch);
    const names = new Set<string>();
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const raw = await this.#exchange('GET', `/repos/${seg(o)}/${seg(r)}/rules/branches/${path}?per_page=${MAX_PER_PAGE}&page=${page}`);
      if (raw.status === 404 || planLacksRules(raw)) {
        break; // 규칙 집합을 모르는 GHES · 규칙을 둘 수 없는 요금제 — 고전 보호만 본다
      }
      if (!isSuccess(raw.status)) {
        throw this.#failure(raw);
      }
      const rules = records(raw.body);
      for (const rule of rules) {
        if (rule.type === 'required_status_checks' && isRecord(rule.parameters)) {
          for (const c of records(rule.parameters.required_status_checks)) {
            if (typeof c.context === 'string') {
              names.add(c.context);
            }
          }
        }
      }
      if (rules.length < MAX_PER_PAGE) {
        break;
      }
    }
    const b = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/branches/${path}`)).body;
    const rsc = isRecord(b) && isRecord(b.protection) ? b.protection.required_status_checks : null;
    if (isRecord(rsc)) {
      for (const c of Array.isArray(rsc.contexts) ? rsc.contexts : []) {
        if (typeof c === 'string') {
          names.add(c);
        }
      }
      for (const c of records(rsc.checks)) {
        if (typeof c.context === 'string') {
          names.add(c.context);
        }
      }
    }
    return [...names];
  }

  /**
   * 꺼진(`disabled_*`) 워크플로 파일 경로 — CI 유무 판정에서 이것만 뺀다(N10). 목록에 없는 경로(이 PR 이 처음 더해 아직 등록되지 않은
   * 워크플로)는 남는다 — Actions 는 PR head 의 워크플로를 돌린다. 쪽을 넘겨 끝까지 읽는다. 읽지 못하면 null(아무것도 빼지 않는다).
   */
  async disabledWorkflows(repo: string): Promise<ReadonlySet<string> | null> {
    const [o, r] = ownerRepo(repo);
    try {
      const paths = new Set<string>();
      for (let page = 1; page <= MAX_LIST_PAGES; page++) {
        const body = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}/actions/workflows?per_page=${MAX_PER_PAGE}&page=${page}`)).body;
        const list = isRecord(body) ? records(body.workflows) : [];
        for (const w of list) {
          if (typeof w.state === 'string' && w.state.startsWith('disabled') && typeof w.path === 'string') {
            paths.add(w.path);
          }
        }
        const total = isRecord(body) && typeof body.total_count === 'number' ? body.total_count : 0;
        if (list.length < MAX_PER_PAGE || page * MAX_PER_PAGE >= total) {
          break;
        }
      }
      return paths;
    } catch {
      return null;
    }
  }

  /**
   * Actions 작업 로그의 끝 `lines` 줄(정한 것 (p)). GitHub 가 넘겨주는 주소(서명된 임시 주소)를 **토큰 없이** 받는다 —
   * https 일 때만(시험의 로컬 http 주소는 예외). 끝 `MAX_LOG_BYTES` 만 남긴다. 어떤 실패든, 로그가 받는 상한(64MB)을 넘어 끝까지
   * 읽지 못해도 null(로그 없이도 체크 이름으로 고친다).
   */
  async jobLogTail(repo: string, jobId: number, lines: number): Promise<string | null> {
    try {
      const [o, r] = ownerRepo(repo);
      const raw = await this.#exchange('GET', `/repos/${seg(o)}/${seg(r)}/actions/jobs/${issueNumber(jobId)}/logs`);
      const location = raw.headers.get('location');
      if (raw.status !== 302 || location === null) {
        return null;
      }
      const url = new URL(location);
      const local =
        apiUrlPolicy(this.#config) === 'LOCAL_HTTP' &&
        url.protocol === 'http:' &&
        (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
      if (url.protocol !== 'https:' && !local) {
        return null;
      }
      const limit = deadline(this.#timeoutMs);
      try {
        // Authorization 을 넣지 않는다 — 넘겨받은 주소는 그 자체로 서명돼 있고, 토큰을 다른 호스트로 보내지 않는다
        const response = await this.#fetch(url.href, {
          method: 'GET',
          headers: { 'User-Agent': 'dev-agent' },
          redirect: 'manual',
          signal: limit.signal,
        });
        if (!isSuccess(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        const bytes = await readTail(response, MAX_LOG_BYTES, MAX_LOG_STREAM_BYTES);
        return bytes === null ? null : tailLines(new TextDecoder().decode(bytes), lines);
      } finally {
        limit.clear();
      }
    } catch {
      return null;
    }
  }

  /** 병합(PUT …/merge, `sha` = 보여 준 head). 예외를 던지지 않는다 — 응답 코드로 나눈다(§5 의 표). */
  async mergePullRequest(repo: string, number: number, sha: string, method: MergeMethod): Promise<MergeOutcome> {
    const [o, r] = ownerRepo(repo);
    let raw: Raw;
    try {
      raw = await this.#exchange('PUT', `/repos/${seg(o)}/${seg(r)}/pulls/${issueNumber(number)}/merge`, { sha, merge_method: method });
    } catch (e) {
      return { merged: false, status: -1, kind: 'UNKNOWN', message: e instanceof GitHubError ? e.message : 'GitHub 연결 실패' };
    }
    if (isSuccess(raw.status) && isRecord(raw.body) && raw.body.merged === true) {
      log.info(`GitHub PR 병합 repo=${repo} #${number} ${method}`);
      return { merged: true, sha: text(raw.body, 'sha', sha) };
    }
    const message = this.#failure(raw).message;
    const kind =
      raw.status === 409
        ? 'HEAD_CHANGED'
        : raw.status === 405
          ? 'NOT_MERGEABLE'
          : raw.status === 403
            ? 'FORBIDDEN'
            : raw.status >= 400 && raw.status < 500
              ? 'REJECTED'
              : 'UNKNOWN';
    return { merged: false, status: raw.status, kind, message };
  }

  /** 이슈 닫기(완료로). */
  async closeIssue(repo: string, number: number): Promise<void> {
    const [o, r] = ownerRepo(repo);
    await this.#send('PATCH', `/repos/${seg(o)}/${seg(r)}/issues/${issueNumber(number)}`, { state: 'closed', state_reason: 'completed' });
    log.info(`GitHub 이슈 닫음 repo=${repo} number=${number}`);
  }

  /** 브랜치 지우기. 이미 없으면(404·422) false. 그 밖의 실패는 예외. */
  async deleteBranch(repo: string, branch: string): Promise<boolean> {
    const [o, r] = ownerRepo(repo);
    const raw = await this.#exchange('DELETE', `/repos/${seg(o)}/${seg(r)}/git/refs/heads/${branchPath(branch)}`);
    if (isSuccess(raw.status)) {
      log.info(`GitHub 브랜치 지움 repo=${repo} branch=${branch}`);
      return true;
    }
    if (raw.status === 404 || raw.status === 422) {
      return false;
    }
    throw this.#failure(raw);
  }

  /** 저장소가 허용하는 병합 방식·병합 뒤 브랜치 자동 삭제. 쓰기 권한이 없는 토큰이면 값이 빠져 null. */
  async mergeOptions(repo: string): Promise<MergeOptions> {
    const [o, r] = ownerRepo(repo);
    const p = (await this.#send('GET', `/repos/${seg(o)}/${seg(r)}`)).body;
    const flag = (k: string): boolean | null => {
      const v = isRecord(p) ? p[k] : undefined;
      return typeof v === 'boolean' ? v : null;
    };
    return {
      merge: flag('allow_merge_commit'),
      squash: flag('allow_squash_merge'),
      rebase: flag('allow_rebase_merge'),
      deleteBranchOnMerge: flag('delete_branch_on_merge'),
    };
  }

  // ---------------------------------------------------------------- 설치 점검용

  /** 저장소 접근 점검. 형식이 틀리면 호출 없이 실패 결과. */
  async probeRepo(repo: string): Promise<Probe> {
    let parts: [string, string];
    try {
      parts = ownerRepo(repo);
    } catch {
      return {
        ok: false,
        status: -1,
        kind: 'REJECTED',
        message: '저장소 형식 오류(owner/repo)',
        tokenExpiration: null,
        acceptedPermissions: null,
      };
    }
    return this.probe(`/repos/${seg(parts[0])}/${seg(parts[1])}`);
  }

  /** `apiPath`(예: `/user`)를 GET 해 상태·만료 헤더·받아들이는 권한 머리글을 돌려준다. 예외를 던지지 않는다. 경로는 부르는 쪽이 만든 고정 글이어야 한다. */
  async probe(apiPath: string): Promise<Probe> {
    try {
      const raw = await this.#exchange('GET', apiPath);
      const tokenExpiration = raw.headers.get(EXPIRATION_HEADER);
      const acceptedPermissions = raw.headers.get(ACCEPTED_PERMISSIONS_HEADER);
      if (isSuccess(raw.status)) {
        return { ok: true, status: raw.status, kind: null, message: '', tokenExpiration, acceptedPermissions };
      }
      const e = this.#failure(raw);
      return { ok: false, status: raw.status, kind: e.kind, message: e.message, tokenExpiration, acceptedPermissions };
    } catch (e) {
      if (e instanceof GitHubError) {
        return { ok: false, status: e.status, kind: e.kind, message: e.message, tokenExpiration: null, acceptedPermissions: null };
      }
      return { ok: false, status: -1, kind: 'OTHER', message: 'GitHub 호출 실패', tokenExpiration: null, acceptedPermissions: null };
    }
  }

  // ---------------------------------------------------------------- 내부

  async #send(method: string, path: string, body?: Json): Promise<Raw> {
    const raw = await this.#exchange(method, path, body);
    if (!isSuccess(raw.status)) {
      throw this.#failure(raw);
    }
    return raw;
  }

  /** GraphQL 호출. 2xx 가 아니면 `GitHubError`, 2xx 면 본문(JSON). 본문의 `errors` 는 부르는 쪽이 읽는다. */
  async #graphql(query: string, variables: Json): Promise<unknown> {
    const raw = await this.#exchangeAt('POST', graphqlUrl(this.#config.apiUrl), { query, variables }, GRAPHQL_ACCEPT);
    if (!isSuccess(raw.status)) {
      throw this.#failure(raw);
    }
    return raw.body;
  }

  /**
   * GraphQL 상태 한 쪽을 읽는다. 읽기 실패(PR 을 못 읽은 `errors`·모양 틀림)는 `GitHubError`(OTHER, 200)로 — 글에 토큰이 섞이지 않게.
   * PR 은 읽힌 부분 오류의 글(`checksError`)도 같은 가리기를 거친다.
   */
  #readStatusPage(body: unknown): ReturnType<typeof parsePullStatusPage> {
    try {
      const page = parsePullStatusPage(body);
      const error = page.status.checksError ?? null;
      return error === null ? page : { ...page, status: { ...page.status, checksError: this.#sanitize(error) } };
    } catch (e) {
      throw new GitHubError('OTHER', 200, this.#sanitize(e instanceof Error ? e.message : 'GraphQL 응답을 읽지 못했습니다'));
    }
  }

  async #exchange(method: string, path: string, body?: Json): Promise<Raw> {
    return this.#exchangeAt(method, this.#config.apiUrl + path, body, null);
  }

  /** `url` 로 보낸다(REST 는 `#exchange` 가 API 주소를 붙인다). `accept` 가 있으면 Accept 머리글을 그것으로 바꾼다. */
  async #exchangeAt(method: string, url: string, body: Json | undefined, accept: string | null): Promise<Raw> {
    const policy = apiUrlPolicy(this.#config);
    if (policy === 'INSECURE') {
      // 평문 http 로는 토큰도 요청도 보내지 않는다
      throw new GitHubError('NETWORK', -1, 'GitHub API 주소는 https 여야 합니다(GITHUB_API_URL)');
    }
    const headers: Record<string, string> = {
      Accept: accept ?? 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'dev-agent',
    };
    if (this.#config.token !== null) {
      headers.Authorization = `Bearer ${this.#config.token}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    let bytes: Uint8Array;
    // AbortSignal.timeout 을 쓰지 않는다 — Windows 의 Bun 이 그 타이머만 남은 기다림을 풀지 않았다(platform/deadline.ts)
    const limit = deadline(this.#timeoutMs);
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // 다른 곳으로 넘기는 응답을 따라가지 않는다(토큰이 든 요청이 다른 호스트로 가지 않게)
        redirect: 'manual',
        signal: limit.signal,
      });
      bytes = await readCapped(response, MAX_RESPONSE_BYTES);
    } catch (e) {
      if (e instanceof GitHubError) {
        throw e;
      }
      // 오류 글에는 종류만 싣는다(주소·헤더가 섞여 나오지 않게)
      throw new GitHubError('NETWORK', -1, `GitHub 연결 실패(${e instanceof Error ? e.name : 'Error'})`);
    } finally {
      limit.clear();
    }
    let json: unknown = null;
    if (bytes.length > 0) {
      try {
        json = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        json = null;
      }
    }
    return { status: response.status, headers: response.headers, body: json };
  }

  #failure(raw: Raw): GitHubError {
    const message = text(raw.body, 'message', '');
    const remainingZero = (raw.headers.get('x-ratelimit-remaining') ?? '').trim() === '0';
    const retryAfter = raw.headers.get('retry-after') !== null;
    const kind = classify(raw.status, remainingZero, retryAfter, message);
    const label =
      kind === 'UNAUTHORIZED'
        ? '토큰 무효·만료'
        : kind === 'NOT_ACCESSIBLE'
          ? '접근 불가(저장소 없음 또는 토큰 범위 밖)'
          : kind === 'RATE_LIMITED'
            ? '응답 한도 초과'
            : kind === 'REJECTED'
              ? '요청 거부'
              : raw.status >= 300 && raw.status < 400
                ? '저장소가 옮겨졌거나 이름이 바뀜(새 이름으로 다시 등록하세요)'
                : '오류';
    const detail = this.#sanitize(message);
    return new GitHubError(kind, raw.status, `GitHub ${raw.status} ${label}${detail === '' ? '' : `: ${detail}`}`);
  }

  /** GitHub 오류 문구에서 토큰 값을 가리고 길이를 줄인다. */
  #sanitize(s: string): string {
    let t = s.trim().replace(/\s+/g, ' ');
    if (this.#config.token !== null) {
      t = t.replaceAll(this.#config.token, '***');
    }
    return t.length > MAX_MESSAGE_CHARS ? `${t.slice(0, MAX_MESSAGE_CHARS)}…` : t;
  }
}

/** 본문을 상한까지만 읽는다. 넘으면 연결 실패로 본다. */
async function readCapped(response: Response, max: number): Promise<Uint8Array> {
  if (response.body === null) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new GitHubError('NETWORK', -1, 'GitHub 응답이 너무 큽니다');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * 본문의 끝부분만 읽는다: 조각을 이어 붙이다 `keep` 바이트를 넘으면 앞을 버린다. 받은 합계가 `maxStream` 을 넘으면
 * 읽기를 멈추고 null 을 돌려준다(큰 로그로 메모리·시간을 쓰지 않게) — 거기까지의 끝은 로그의 끝이 아니라 가운데라,
 * 실패 원인이 든 끝인 것처럼 내주지 않는다.
 */
export async function readTail(response: Response, keep: number, maxStream: number): Promise<Uint8Array | null> {
  if (response.body === null) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let held = 0;
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
    held += value.length;
    total += value.length;
    // 앞 조각을 버려도 `keep` 이상 남으면 버린다
    while (chunks.length > 1 && held - chunks[0]!.length >= keep) {
      held -= chunks.shift()!.length;
    }
    if (total > maxStream) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
  }
  const out = new Uint8Array(held);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return held > keep ? out.subarray(held - keep) : out;
}

/** 경로·질의에 넣을 값 하나. */
function seg(value: string): string {
  return encodeURIComponent(value);
}

/**
 * 브랜치 이름을 REST 경로에 넣는다: `/` 는 그대로 두고 조각마다 인코딩한다(`release/1.0` → `release/1.0`).
 * GitHub 문서는 ref 를 `heads/<branch name>` 꼴로 경로에 그대로 쓰고(Git refs), 인코딩은 `#`·`&` 같은 특수 문자에만 말한다 —
 * `/` 를 `%2F` 로 바꾸라는 곳은 없다. 빈 조각·`.`·`..` 은 경로를 바꾸므로 받지 않는다(git 도 그런 브랜치 이름을 만들지 않는다).
 */
function branchPath(branch: string): string {
  const parts = branch.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new GitHubError('OTHER', 0, `브랜치 이름이 올바르지 않습니다: ${branch}`);
  }
  return parts.map(seg).join('/');
}

function issueNumber(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`이슈 번호가 올바르지 않습니다: ${n}`);
  }
  return String(n);
}

function toRepo(n: Json): Repo | null {
  const path = text(n, 'full_name', '');
  if (path === '' || text(n.owner, 'type', '') !== 'User') {
    return null; // 조직 소유 등은 제외
  }
  return {
    path,
    defaultBranch: text(n, 'default_branch', 'main'),
    isPrivate: n.private === true,
    archived: n.archived === true,
    fork: n.fork === true,
    updatedAt: text(n, 'updated_at', ''),
    webUrl: text(n, 'html_url', ''),
  };
}

function issuesOnly(arr: unknown, limit: number): Issue[] {
  const out: Issue[] = [];
  for (const n of records(arr)) {
    if ('pull_request' in n) {
      continue; // 이슈 목록 API 는 PR 도 섞어 준다
    }
    out.push(toIssue(n));
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

function toIssue(n: Json): Issue {
  const labels: string[] = [];
  if (Array.isArray(n.labels)) {
    for (const l of n.labels) {
      labels.push(typeof l === 'string' ? l : text(l, 'name', ''));
    }
  }
  return {
    iid: Number(n.number ?? 0),
    title: text(n, 'title', ''),
    description: text(n, 'body', ''),
    webUrl: text(n, 'html_url', ''),
    labels,
    author: text(n.user, 'login', '?'),
    authorAssociation: text(n, 'author_association', ''),
    createdAt: text(n, 'created_at', ''),
    state: text(n, 'state', 'open'),
  };
}

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function records(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isRecord) : [];
}

/**
 * 규칙 API 의 403 이 「이 요금제에서는 브랜치 규칙을 쓸 수 없다」는 답인가 — 무료 요금제의 비공개 저장소가 낸다(실측 2026-12:
 * `Upgrade to GitHub Pro or make this repository public to enable this feature.`). 규칙을 둘 수 없으니 필수 체크도 없다.
 * 토큰 권한이 모자란 403(`Resource not accessible …`)은 여기에 들지 않는다 — 그것은 읽지 못한 것이다.
 */
function planLacksRules(raw: Raw): boolean {
  return raw.status === 403 && /upgrade to github\b.*\bto enable this feature/i.test(text(raw.body, 'message', ''));
}

/** 필드 값을 글로. 없거나 null 이면 기본값(숫자·참거짓은 글로 바꾼다). */
function text(n: unknown, field: string, fallback: string): string {
  if (!isRecord(n)) {
    return fallback;
  }
  const v = n[field];
  if (typeof v === 'string') {
    return v;
  }
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : fallback;
}
