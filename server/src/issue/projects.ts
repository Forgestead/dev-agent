import { log } from '@forgestead/agent-core/log.ts';

import type { ActionResult } from '../api/common.ts';
import type {
  ProjectBranchSettings,
  ProjectListItem,
  ProjectSettingsValues,
  ProjectSettingsView,
  RejectedPath,
  RepoListItem,
  RepoListResult,
  SetProjectsResult,
} from '../api/settings.ts';
import type { IssueConfig } from '../config/issue.ts';
import type { Settings } from '../setting/settings.ts';
import { type GitHubClient, GitHubError, ownerRepo, type Project, type RepoList } from './github-client.ts';
import {
  type MergeMethod,
  projectSettingsOf,
  readProjectSettings,
  sameProject as same,
  trimProjectPath as trimSlashes,
  validBranchName,
  validMergeMethod,
  validVerifyCommand,
  writeProjectSettings,
} from './project-settings.ts';
import { sessionRef } from './session.ts';
import type { IssueSessionStore } from './session-store.ts';

/**
 * 이슈 에이전트 대상 프로젝트: 목록(`bot_setting.projects`)·추가·삭제, 경로 해석(마지막 세그먼트 허용),
 * GitHub 저장소 조회 캐시(10분), 화면 「GitHub에서 고르기」의 내 저장소 목록·일괄 저장. Java `IssueProjects` 와 같은 뜻이다.
 * 프로젝트 설정(`issue/project-settings.ts`)의 개발·배포 브랜치 해석·새 프로젝트의 개발 브랜치 감지·저장도 여기서 한다.
 *
 * 목록을 고치는 메서드(`addProjectChecked`·`removeProject`·`setProjects`·`mergeProjects`)와 프로젝트 설정을 고치는 메서드
 * (`saveSettings`·`mergeBranchSettings`)는 GitHub 확인(`await`)을 사이에 둔 읽기-고치기-쓰기라 한 줄로 세워 차례로 돌린다
 * (Java 의 `synchronized` 자리). 그래서 모두 Promise 를 돌려준다.
 */

/** 대상 프로젝트 상한. */
export const MAX_PROJECTS = 50;
/** 내 저장소 목록 캐시 유지 시간(밀리초). */
export const REPO_CACHE_MS = 60_000;
/** 일괄 저장 요청의 path 원소 수 상한(대상 상한의 두 배). 넘으면 표기 검사 전에 거부한다. */
export const MAX_REQUEST_PATHS = MAX_PROJECTS * 2;
/** 목록 조회 시도 사이 최소 간격(밀리초) — `refresh=true` 로 GitHub 호출 한도를 소진하지 못하게. */
export const REPO_REFRESH_MIN_MS = 10_000;
/** 목록 조회 실패 결과 유지 시간(밀리초). */
export const REPO_FAILURE_CACHE_MS = 30_000;
export const ORG_REJECTED = '조직 저장소는 대상으로 할 수 없습니다.';
/** 저장소 정보(기본 브랜치 등) 기억 시간. 지나면 다시 읽는다 — 다시 읽기가 실패하면 지난 값을 쓴다. */
export const PROJECT_CACHE_MS = 600_000;
/** 새로 추가한 프로젝트에서 개발 브랜치로 찾아볼 이름(차례대로). 기본 브랜치에 닿으면 멈춘다. */
export const DEV_BRANCH_CANDIDATES: readonly string[] = ['develop', 'dev'];
/** 배포 브랜치를 정하지 않았을 때 찾아볼 이름(차례대로, 없으면 기본 브랜치). 기본 브랜치가 이 중 하나면 찾지 않고 그것을 쓴다. */
export const DEPLOY_BRANCH_CANDIDATES: readonly string[] = ['main', 'master'];

// ---------------------------------------------------------------- 설정 저장소(bot_setting)

/** `bot_setting` 키. 이름과 저장 형식(쉼표로 이은 `owner/repo`)은 Java `SettingService` 와 같다. */
const KEY_PROJECTS = 'projects';
/** 옛 이름 — 기존 DB 에 남은 값을 새 키로 이어받는 데만 쓴다. */
const LEGACY_KEY_PROJECTS = 'gitlab_projects';

/**
 * 대상 프로젝트(`owner/repo`) 목록. 저장된 값이 있으면 그것을(빈 글이면 빈 목록), 없으면 `ISSUE_PROJECTS` 를 쓴다.
 * 새 키가 없고 옛 키(`gitlab_projects`) 값이 있으면 새 키로 옮겨 저장한다(한 번뿐, 옛 행은 지우지 않는다).
 * 돌려주는 배열은 부른 쪽이 고쳐도 된다(매번 새로 만든다).
 */
export function readIssueProjects(settings: Pick<Settings, 'get' | 'set'>, fallback: readonly string[]): string[] {
  let value = settings.get(KEY_PROJECTS);
  if (value === null) {
    const legacy = settings.get(LEGACY_KEY_PROJECTS);
    if (legacy !== null) {
      settings.set(KEY_PROJECTS, legacy);
      value = legacy;
    }
  }
  return distinctTrimmed(value === null ? fallback : value.split(','));
}

/** 대상 프로젝트 목록 저장(앞뒤 공백·빈 항목·중복을 빼고 쉼표로 잇는다). 빈 목록은 빈 글로 남아 `ISSUE_PROJECTS` 로 돌아가지 않는다. */
export function writeIssueProjects(settings: Pick<Settings, 'set'>, paths: readonly string[]): void {
  settings.set(KEY_PROJECTS, distinctTrimmed(paths).join(','));
}

function distinctTrimmed(items: readonly string[]): string[] {
  const out = new Set<string>();
  for (const item of items) {
    const t = item.trim();
    if (t !== '') {
      out.add(t);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------- 결과 모양

/** `IssueProjects` 가 쓰는 GitHub 호출. */
export type ProjectsGitHub = Pick<GitHubClient, 'hasToken' | 'project' | 'ownRepos' | 'branchExists'>;

/** 프로젝트 설정 저장 요청. null·없음 = 그대로, 빈 글 = 지움(개발 = 기본 브랜치, 배포 = 자동, 검사 = .env·자동 감지, 병합 방식 = auto). */
export interface ProjectSettingsInput {
  readonly devBranch?: string | null;
  readonly deployBranch?: string | null;
  readonly verifyCommand?: string | null;
  /** merge·squash·rebase, 또는 auto(빈 글과 같다 — 지움) */
  readonly mergeMethod?: string | null;
  /** 개발 = 배포인 저장소에서도 자동 병합(3.7.0). null·없음 = 그대로. 화면에서만 바꾼다(라우트가 `fromPage` 를 본다) */
  readonly autoMergeDeploy?: boolean | null;
}

/** 관문이 읽는 개발·배포 브랜치(`IssueProjects.branchBasis`): 값과 함께 「프로젝트 설정에 저장된 값인가 / 찾아낸 값인가」. */
export interface BranchBasis {
  /** 개발 브랜치(저장값, 없으면 저장소 기본 브랜치) */
  readonly dev: string;
  /** 개발 브랜치가 프로젝트 설정에 저장돼 있다(사람이 저장했거나 프로젝트를 더할 때 develop·dev 를 찾아 적었다) */
  readonly devSaved: boolean;
  /** 배포 브랜치(저장값, 없으면 `deployBranch` 가 찾은 값) */
  readonly deploy: string;
  /** 배포 브랜치가 저장값이 아니라 찾아낸 값이다 */
  readonly deployGuessed: boolean;
}

export type { ProjectListItem } from '../api/settings.ts';

/** 프로젝트 설정이 어디서 바뀌었나: 화면 저장(`saveSettings`) · 구성 묶음 가져오기(`mergeBranchSettings`) · 개발 브랜치 자동 감지(프로젝트를 더할 때). */
export type PolicyChangeVia = 'settings' | 'bundle' | 'detect';

/**
 * 자동 병합 관문을 약하게 만들 수 있는 프로젝트 설정 변경 — 값이 실제로 바뀐 것만(`setOnPolicyChange`). 개발·배포 브랜치(관문 1 이 견준다),
 * 검사 명령(CI 없는 PR 의 「검사 명령 통과」를 만든다), 「배포 브랜치로도 자동 병합」을 켬. `changes` 는 사람이 읽는 「무엇 → 무엇」 조각
 * (브랜치 이름만 — 검사 명령의 글은 싣지 않는다).
 */
export interface ProjectPolicyChange {
  readonly project: string;
  readonly changes: readonly string[];
}

/** 앞뒤 프로젝트 설정에서 관문에 닿는 변경을 「무엇 → 무엇」 조각으로(순수 함수). 바뀐 것이 없으면 빈 목록. */
export function projectPolicyChanges(before: ProjectSettingsValues, after: ProjectSettingsValues): string[] {
  const out: string[] = [];
  if (before.devBranch !== after.devBranch) {
    out.push(`개발 브랜치 ${before.devBranch ?? '(기본 브랜치)'} → ${after.devBranch ?? '(기본 브랜치)'}`);
  }
  if (before.deployBranch !== after.deployBranch) {
    out.push(`배포 브랜치 ${before.deployBranch ?? '(자동)'} → ${after.deployBranch ?? '(자동)'}`);
  }
  if (before.verifyCommand !== after.verifyCommand) {
    out.push(
      before.verifyCommand === undefined
        ? '검사 명령 정함'
        : after.verifyCommand === undefined
          ? '검사 명령 지움(.env·자동 감지로)'
          : '검사 명령 바뀜',
    );
  }
  if (before.autoMergeDeploy !== true && after.autoMergeDeploy === true) {
    out.push('배포 브랜치로도 자동 병합 꺼짐 → 켬');
  }
  return out;
}

/**
 * `addProjectChecked` 의 결과. `added` = 이번 호출로 목록에 넣었음, `present` = 호출 뒤 목록에 있음(이미 있었던 경우 포함).
 * 부르는 쪽이 문구를 뜯어 보지 않고 성공을 구조로 판정하게 한다.
 */
export interface AddResult {
  readonly added: boolean;
  readonly present: boolean;
  readonly message: string;
}

/**
 * 내 저장소 목록 조회 결과: 찾았으면 `path`(정규 경로)·`archived`, 못 찾았거나 목록을 못 읽었으면 `failure`(사람이 읽는 문구).
 * Java 의 `found()` 메서드는 `found` 필드로 뒀다(필드를 보고 형식이 좁혀진다).
 */
export type OwnRepo =
  | { readonly found: true; readonly path: string; readonly archived: boolean; readonly failure: null }
  | { readonly found: false; readonly path: null; readonly archived: false; readonly failure: string };

export type { RejectedPath, RepoListItem, RepoListResult, SetProjectsResult } from '../api/settings.ts';

/** 새로고침 간격 제한에 걸렸고 돌려줄 캐시도 없을 때. */
class RefreshTooSoon extends Error {
  constructor() {
    super('too soon');
    this.name = 'RefreshTooSoon';
  }
}

// ---------------------------------------------------------------- 본체

export class IssueProjects {
  readonly #config: Pick<IssueConfig, 'projects' | 'label'>;
  readonly #github: ProjectsGitHub;
  readonly #settings: Pick<Settings, 'get' | 'set'>;
  readonly #sessions: Pick<IssueSessionStore, 'findActiveAll'>;
  readonly #now: () => number;

  /** 프로젝트가 추가됐을 때 부를 동작(이슈 에이전트가 즉시 스캔을 건다). */
  #onAdded: () => void = () => {};
  /** 관문에 닿는 프로젝트 설정이 바뀌었을 때(조립이 `mergePolicyLog` 를 건다 — 정책 시각·알림). 쓰기 뒤 같은 동기 구간에서 부른다 */
  #onPolicyChange: (changes: readonly ProjectPolicyChange[], via: PolicyChangeVia) => void = () => {};
  /** 저장소 정보와 읽은 시각(`PROJECT_CACHE_MS` 뒤 다시 읽는다). */
  readonly #projectCache = new Map<string, { readonly at: number; readonly project: Project }>();
  /** 자동으로 찾은 배포 브랜치(경로 소문자 → 이름·찾은 시각). 설정을 저장하면 지운다. */
  readonly #deployCache = new Map<string, { readonly at: number; readonly branch: string }>();
  /** 진행 중인 저장소 조회. 같은 경로를 동시에 물으면 호출 하나를 함께 기다린다. */
  readonly #projectLookups = new Map<string, Promise<Project>>();

  #repoCache: { readonly at: number; readonly list: RepoList } | null = null;
  #repoFailure: { readonly at: number; readonly error: unknown } | null = null;
  #lastAttemptAt = 0;

  /** 목록을 고치는 호출의 줄. */
  readonly #changes = serializer();
  /**
   * 내 저장소 목록 조회의 줄. 동시에 온 조회가 GitHub 를 한 번만 부르고 뒤의 것은 그 캐시를 쓴다.
   * Java 는 목록 고치기와 같은 잠금이지만 둘이 함께 보는 상태가 없어 줄을 따로 뒀다(일괄 저장 중에도 목록 창이 뜬다).
   */
  readonly #repoFetches = serializer();

  constructor(
    config: Pick<IssueConfig, 'projects' | 'label'>,
    github: ProjectsGitHub,
    settings: Pick<Settings, 'get' | 'set'>,
    sessions: Pick<IssueSessionStore, 'findActiveAll'>,
    now: () => number = Date.now,
  ) {
    this.#config = config;
    this.#github = github;
    this.#settings = settings;
    this.#sessions = sessions;
    this.#now = now;
  }

  setOnAdded(onAdded: () => void): void {
    this.#onAdded = onAdded;
  }

  /**
   * 관문에 닿는 프로젝트 설정(개발·배포 브랜치·검사 명령·「배포 브랜치로도 자동 병합」 켬)이 실제로 바뀌면 부른다 — 화면 저장·구성 묶음·
   * 개발 브랜치 자동 감지 어디서든. 쓰기 뒤 같은 동기 구간에서 부르고, 던지면 그대로 올린다(정책 시각을 올리지 못한 채 넘어가지 않게).
   */
  setOnPolicyChange(fn: (changes: readonly ProjectPolicyChange[], via: PolicyChangeVia) => void): void {
    this.#onPolicyChange = fn;
  }

  /**
   * 입력 경로를 대상 프로젝트의 정규 경로로 푼다(대소문자 무시, `repo` 처럼 마지막 세그먼트만 줘도 된다).
   * 비어 있으면 대상이 하나일 때 그것. 못 찾으면 null.
   */
  resolveProject(path: string | null | undefined): string | null {
    const targets = this.projects();
    if (path == null || path.trim() === '') {
      return targets.length === 1 ? targets[0]!.trim() : null;
    }
    const p = trimSlashes(path).toLowerCase();
    for (const target of targets) {
      const c = target.trim();
      if (c.toLowerCase() === p || c.toLowerCase().endsWith(`/${p}`)) {
        return c;
      }
    }
    return null;
  }

  /**
   * 저장소 정보. 성공한 조회를 10분 기억하고, 지난 뒤 다시 읽기가 실패하면 지난 값을 쓴다
   * (GitHub 가 잠깐 안 될 때 진행 중 세션이 멈추지 않게).
   */
  project(path: string): Promise<Project> {
    const cached = this.#projectCache.get(path);
    if (cached !== undefined && this.#now() - cached.at < PROJECT_CACHE_MS) {
      return Promise.resolve(cached.project);
    }
    let lookup = this.#projectLookups.get(path);
    if (lookup === undefined) {
      lookup = this.#github
        .project(path)
        .then(
          (p) => {
            this.#remember(path, p);
            return p;
          },
          (e: unknown) => {
            if (cached !== undefined) {
              return cached.project;
            }
            throw e;
          },
        )
        .finally(() => this.#projectLookups.delete(path));
      this.#projectLookups.set(path, lookup);
    }
    return lookup;
  }

  #remember(path: string, p: Project): void {
    this.#projectCache.set(path, { at: this.#now(), project: p });
  }

  /** 대상 프로젝트 목록(저장된 값 우선, 없으면 `ISSUE_PROJECTS`). 화면·메신저 명령으로 추가·삭제되며 다음 스캔부터 반영된다. */
  projects(): string[] {
    return readIssueProjects(this.#settings, this.#config.projects);
  }

  /** 대상 프로젝트 현황(관리 화면). 항목: path, id·webUrl·defaultBranch(조회 성공 시) 또는 error. */
  async projectList(): Promise<ProjectListItem[]> {
    const out: ProjectListItem[] = [];
    // 차례로 묻는다(Java 와 같다) — 캐시가 빈 첫 조회에서 대상 수만큼의 호출이 한꺼번에 나가지 않게
    for (const path of this.projects()) {
      try {
        const p = await this.project(path);
        out.push({ path, id: p.id, webUrl: p.webUrl, defaultBranch: p.defaultBranch });
      } catch (e) {
        out.push({ path, error: messageOf(e) });
      }
    }
    return out;
  }

  /** 대상 프로젝트 추가: GitHub 에서 조회해 실제 경로(full_name)로 맞춰 저장한다. 돌려주는 값: 결과 문구. */
  async addProject(path: string | null | undefined): Promise<string> {
    return (await this.addProjectChecked(path, true)).message;
  }

  /**
   * 대상 프로젝트 추가(존재·개인 소유·상한 검사 한 곳). `scan=false` 면 추가 뒤 스캔을 걸지 않는다 —
   * 부르는 쪽이 직접 시작한 뒤 스캔을 걸어 두 경로가 같은 이슈를 두고 겹치지 않게 할 때 쓴다.
   */
  addProjectChecked(path: string | null | undefined, scan: boolean): Promise<AddResult> {
    return this.#changes(async () => {
      const p = trimSlashes(path);
      if (p === '' || !p.includes('/')) {
        return { added: false, present: false, message: '프로젝트 경로는 owner/repo 형식이어야 합니다.' };
      }
      let gp: Project;
      try {
        gp = await this.#github.project(p);
      } catch (e) {
        return { added: false, present: false, message: `GitHub 에서 '${p}' 를 찾지 못했습니다: ${messageOf(e)}` };
      }
      const cur = this.projects();
      if (cur.some((c) => same(c, gp.path))) {
        return { added: false, present: true, message: `${gp.path} 는 이미 대상 프로젝트입니다.` };
      }
      if (!isUserOwned(gp)) {
        return { added: false, present: false, message: `${gp.path}: ${ORG_REJECTED}` };
      }
      if (cur.length >= MAX_PROJECTS) {
        return { added: false, present: false, message: `대상 프로젝트는 최대 ${MAX_PROJECTS}개입니다. 먼저 일부를 빼세요.` };
      }
      cur.push(gp.path);
      writeIssueProjects(this.#settings, cur);
      this.#remember(gp.path, gp);
      log.info(`이슈 에이전트 대상 프로젝트 추가: ${gp.path} (id=${gp.id})`);
      // 스캔보다 먼저 — 첫 세션이 감지한 개발 브랜치에서 갈라지게
      const dev = await this.#detectDevBranch(gp.path);
      if (scan) {
        this.#onAdded();
      }
      const devNote = dev === null ? '' : ` 개발 브랜치 ${dev}(자동 감지 — 설정에서 바꿀 수 있습니다).`;
      return {
        added: true,
        present: true,
        message: `${gp.path} 를 대상 프로젝트에 추가했습니다.${devNote} 라벨 '${this.#config.label}' 이슈를 바로 스캔합니다. (현재 ${cur.length}개)`,
      };
    });
  }

  /**
   * 내 저장소 목록(`repoList(false)` — 60초 캐시를 함께 쓴다, 새 GitHub 호출 경로 없음)에서 `path` 를 대소문자 무시로 찾는다.
   * 목록에 없으면 다른 사람·조직 저장소로 보고, GitHub 이슈 조회까지 가지 않게 `failure` 를 돌려준다.
   */
  async findOwnRepo(path: string): Promise<OwnRepo> {
    const list = await this.repoList(false);
    if (!list.ok) {
      return { found: false, path: null, archived: false, failure: list.reason };
    }
    const hit = list.repos.find((r) => same(path, r.path));
    if (hit !== undefined) {
      return { found: true, path: hit.path, archived: hit.archived, failure: null };
    }
    return { found: false, path: null, archived: false, failure: `'${path}' 는 대상 프로젝트도, 내 GitHub 저장소 목록에도 없습니다.` };
  }

  /**
   * 대상 프로젝트 삭제. 진행 중·대기 중 세션은 건드리지 않는다(끝까지 진행). 새 이슈 스캔·수동 시작만 막힌다.
   * 안에서 기다리는 것은 없지만, 진행 중인 추가·일괄 저장 뒤에 차례를 지키려고 같은 줄에 선다(그래서 Promise).
   */
  removeProject(path: string | null | undefined): Promise<string> {
    return this.#changes(async () => {
      const p = trimSlashes(path);
      const cur = this.projects();
      const hit = cur.find((c) => same(c, p));
      if (hit === undefined) {
        return `'${p}' 는 대상 프로젝트가 아닙니다: [${cur.join(', ')}]`;
      }
      const rest = cur.filter((c) => c !== hit);
      writeIssueProjects(this.#settings, rest);
      this.#projectCache.delete(hit);
      log.info(`이슈 에이전트 대상 프로젝트 삭제: ${hit}`);
      const refs = this.#sessions
        .findActiveAll()
        .filter((a) => same(hit, a.projectPath))
        .map(sessionRef);
      const note = refs.length === 0 ? '' : ` 진행 중인 ${refs.join(', ')} 는 끝까지 진행됩니다(필요하면 중단).`;
      return `${hit} 를 대상 프로젝트에서 뺐습니다. (현재 ${rest.length}개)${note}`;
    });
  }

  // ---------------------------------------------------------------- 내 저장소 고르기

  /**
   * 내 GitHub 저장소 목록(화면 「GitHub에서 고르기」). 성공: `ok=true`, `repos`(`selected` 는 지금 대상인지), `truncated`, `max`.
   * 실패: `ok=false` + 사람이 읽는 `reason`(토큰·헤더 값 없음). 성공 결과는 60초 캐시(`refresh=true` 면 무시), `selected` 는 매번 계산한다.
   */
  async repoList(refresh: boolean): Promise<RepoListResult> {
    if (!this.#github.hasToken()) {
      return repoFailure('GitHub 토큰이 설정되지 않았습니다. 서버 .env 의 GITHUB_TOKEN 을 확인하세요.');
    }
    let list: RepoList;
    try {
      list = await this.#repoFetches(() => this.#cachedRepos(refresh));
    } catch (e) {
      if (e instanceof RefreshTooSoon) {
        return repoFailure('잠시 뒤 다시 시도하세요.');
      }
      if (e instanceof GitHubError) {
        log.warn(`GitHub 저장소 목록 조회 실패: kind=${e.kind} status=${e.status}`);
        return repoFailure(repoReason(e));
      }
      // 종류만 남긴다(오류 글에 주소·헤더가 섞여 있을 수 있다)
      log.warn(`GitHub 저장소 목록 조회 실패: ${e instanceof Error ? e.name : typeof e}`);
      return repoFailure('GitHub 저장소 목록을 가져오지 못했습니다.');
    }
    // 기다린 뒤에 읽는다 — 캐시에서 온 목록이어도 selected 는 지금의 대상 기준
    const selected = this.projects();
    const repos: RepoListItem[] = list.repos.map((r) => ({
      path: r.path,
      defaultBranch: r.defaultBranch,
      private: r.isPrivate,
      archived: r.archived,
      fork: r.fork,
      updatedAt: r.updatedAt,
      webUrl: r.webUrl,
      selected: selected.some((c) => same(c, r.path)),
    }));
    return { max: MAX_PROJECTS, ok: true, repos, truncated: list.truncated };
  }

  /** `#repoFetches` 줄 안에서만 부른다. */
  async #cachedRepos(refresh: boolean): Promise<RepoList> {
    const cache = this.#repoCache;
    const now = this.#now();
    if (!refresh && cache !== null && now - cache.at < REPO_CACHE_MS) {
      return cache.list;
    }
    if (refresh && this.#lastAttemptAt !== 0 && now - this.#lastAttemptAt < REPO_REFRESH_MIN_MS) {
      if (cache !== null) {
        return cache.list;
      }
      throw new RefreshTooSoon();
    }
    const failure = this.#repoFailure;
    if (!refresh && failure !== null && now - failure.at < REPO_FAILURE_CACHE_MS) {
      throw failure.error; // 실패도 잠시 기억한다 — 화면의 목록 조회가 GitHub 호출 한도를 두드리지 않게
    }
    this.#lastAttemptAt = now;
    try {
      const fresh = await this.#github.ownRepos();
      this.#repoCache = { at: now, list: fresh };
      this.#repoFailure = null;
      return fresh;
    } catch (e) {
      this.#repoFailure = { at: now, error: e };
      throw e;
    }
  }

  /**
   * 대상 프로젝트를 보낸 묶음으로 한 번에 바꾼다. 새로 들어오는 저장소만 GitHub 에서 확인해 정규 경로로 맞추고, 실패한 것은 `rejected` 로
   * 돌려주며 나머지는 저장한다. 빠진 기존 대상은 `removed`(진행 중 세션은 `removeProject` 처럼 끝까지 진행). 상한 초과면 아무것도 저장하지 않는다.
   * 추가가 있으면 스캔은 한 번만 건다.
   */
  setProjects(wanted: readonly (string | null | undefined)[] | null | undefined): Promise<SetProjectsResult> {
    return this.#changes(async () => {
      if (wanted != null && wanted.length > MAX_REQUEST_PATHS) {
        return setResult(
          false,
          `한 번에 보낼 수 있는 저장소는 최대 ${MAX_REQUEST_PATHS}개입니다(${wanted.length}개 받음). 저장하지 않았습니다.`,
          [],
          [],
          [],
        );
      }
      const rejected: RejectedPath[] = [];
      const valid: string[] = [];
      for (const p of distinctRequested(wanted)) {
        if (validPath(p)) {
          valid.push(p);
        } else {
          rejected.push({ path: p, reason: 'owner/repo 형식이 아닙니다.' });
        }
      }
      if (valid.length > MAX_PROJECTS) {
        return setResult(
          false,
          `대상 프로젝트는 최대 ${MAX_PROJECTS}개입니다(${valid.length}개 선택). 저장하지 않았습니다.`,
          [],
          [],
          rejected,
        );
      }
      const before = this.projects();
      const after: string[] = [];
      const added: string[] = [];
      for (const p of valid) {
        const known = before.find((c) => same(c, p));
        if (known !== undefined) {
          addIfAbsent(after, known);
        } else {
          await this.#resolveNew(p, after, added, rejected);
        }
      }
      const removed = before.filter((c) => !after.some((a) => same(a, c)));
      if (added.length > 0 || removed.length > 0) {
        writeIssueProjects(this.#settings, after);
        for (const r of removed) {
          this.#projectCache.delete(r);
        }
        log.info(
          `이슈 에이전트 대상 프로젝트 일괄 저장: 추가 ${added.length}개, 삭제 ${removed.length}개, 거부 ${rejected.length}개 (현재 ${after.length}개)`,
        );
      }
      if (added.length > 0) {
        for (const a of added) {
          await this.#detectDevBranch(a);
        }
        this.#onAdded();
      }
      const result =
        `대상 프로젝트 ${after.length}개: 추가 ${added.length} · 삭제 ${removed.length} · 거부 ${rejected.length}` +
        (removed.length === 0 ? '' : ' (진행 중인 세션은 끝까지 진행됩니다)');
      return setResult(true, result, added, removed, rejected);
    });
  }

  /**
   * 구성 묶음 가져오기용: 기존 대상 ∪ 들어온 대상. 기존 대상은 지우지 않고, 새로 들어오는 것만 `setProjects` 와 같은 규칙으로
   * 확인한다(표기·GitHub 확인·개인 저장소). 합계가 상한을 넘으면 목록을 바꾸지 않는다. 추가가 있으면 스캔은 한 번.
   * 돌려주는 값: 가져오기 응답에 실을 한 줄(추가·거부 수, 상한 초과 사실).
   */
  mergeProjects(incoming: readonly (string | null | undefined)[] | null | undefined): Promise<string> {
    return this.#changes(async () => {
      if (incoming != null && incoming.length > MAX_REQUEST_PATHS) {
        return `대상 프로젝트 ${incoming.length}개가 한 번에 받을 수 있는 ${MAX_REQUEST_PATHS}개를 넘어 합치지 않았습니다`;
      }
      const rejected: RejectedPath[] = [];
      const before = this.projects();
      const after = [...before];
      const added: string[] = [];
      for (const p of distinctRequested(incoming)) {
        if (before.some((c) => same(c, p))) {
          continue;
        }
        if (validPath(p)) {
          await this.#resolveNew(p, after, added, rejected);
        } else {
          rejected.push({ path: p, reason: 'owner/repo 형식이 아닙니다.' });
        }
      }
      if (after.length > MAX_PROJECTS) {
        return `대상 프로젝트가 합쳐 ${after.length}개가 되어 최대 ${MAX_PROJECTS}개를 넘으므로 합치지 않았습니다(거부 ${rejected.length})`;
      }
      if (added.length > 0) {
        writeIssueProjects(this.#settings, after);
        log.info(`구성 묶음 가져오기: 대상 프로젝트 추가 ${added.length}개, 거부 ${rejected.length}개 (현재 ${after.length}개)`);
        for (const a of added) {
          await this.#detectDevBranch(a);
        }
        this.#onAdded();
      }
      const why = rejected.length === 0 ? '' : ` — ${rejected[0]!.reason}`;
      return `대상 프로젝트 추가 ${added.length} · 거부 ${rejected.length}${why}`;
    });
  }

  // ---------------------------------------------------------------- 프로젝트 설정(개발·배포 브랜치·검사 명령·병합 방식)

  /** 저장된 프로젝트 설정(대소문자 무시). */
  settingsOf(path: string): ProjectSettingsValues {
    return projectSettingsOf(this.#settings, path);
  }

  /** 프로젝트 설정의 검사 명령(없으면 null — 검증은 `.env` 의 `ISSUE_VERIFY_COMMANDS`·자동 감지로). */
  verifyCommand(path: string): string | null {
    return this.settingsOf(path).verifyCommand ?? null;
  }

  /** 프로젝트 설정의 병합 방식(없으면 null = auto — 저장소가 허용하는 것 중 merge → squash → rebase, `pickMethod`). */
  mergeMethod(path: string): MergeMethod | null {
    return this.settingsOf(path).mergeMethod ?? null;
  }

  /** 개발 = 배포(또는 개발 브랜치를 정하지 않은) 저장소에서도 자동 병합하는가(프로젝트 설정, 기본 꺼짐 — 3.7.0). */
  autoMergeDeploy(path: string): boolean {
    return this.settingsOf(path).autoMergeDeploy === true;
  }

  /**
   * 자동 병합 관문이 읽는 개발·배포 브랜치: `devBranch`·`deployBranch` 와 같은 값에 「저장된 값인가 / 찾아낸 값인가」를 붙인다.
   * 저장소 정보·배포 브랜치 찾기를 읽지 못하면 던진다(`deployBranch` 와 같다 — 지난 값이 있으면 그것) — 관문은 그것을 걸림으로 읽는다.
   * 기본 브랜치로 조용히 물러서지 않는다. 둘 다 저장돼 있으면 GitHub 를 부르지 않는다.
   */
  async branchBasis(path: string): Promise<BranchBasis> {
    const saved = this.settingsOf(path);
    const dev = saved.devBranch ?? (await this.project(path)).defaultBranch;
    const deploy = saved.deployBranch ?? (await this.deployBranch(path));
    return { dev, devSaved: saved.devBranch !== undefined, deploy, deployGuessed: saved.deployBranch === undefined };
  }

  /** 개발 브랜치: 설정, 없으면 저장소 기본 브랜치. 보통 작업이 갈라지고 PR 을 올리는 곳. */
  async devBranch(path: string): Promise<string> {
    return this.settingsOf(path).devBranch ?? (await this.project(path)).defaultBranch;
  }

  /**
   * 배포 브랜치: 설정, 없으면 기본 브랜치가 main·master 면 그것, 아니면 main → master → 기본 브랜치
   * (찾은 값은 10분 기억, 다시 찾기가 실패하면 지난 값). hotfix 가 쓴다.
   * 기본 브랜치가 master 인 저장소에 옛 main 이 남아 있어도 main 으로 가지 않게 기본 브랜치를 먼저 본다.
   */
  async deployBranch(path: string): Promise<string> {
    const saved = this.settingsOf(path).deployBranch;
    if (saved !== undefined) {
      return saved;
    }
    const p = await this.project(path);
    const key = p.path.toLowerCase();
    const hit = this.#deployCache.get(key);
    if (hit !== undefined && this.#now() - hit.at < PROJECT_CACHE_MS) {
      return hit.branch;
    }
    try {
      let branch = p.defaultBranch;
      if (!DEPLOY_BRANCH_CANDIDATES.includes(p.defaultBranch)) {
        for (const name of DEPLOY_BRANCH_CANDIDATES) {
          if (await this.#github.branchExists(p.path, name)) {
            branch = name;
            break;
          }
        }
      }
      this.#deployCache.set(key, { at: this.#now(), branch });
      return branch;
    } catch (e) {
      if (hit !== undefined) {
        return hit.branch;
      }
      throw e;
    }
  }

  /** 개발 브랜치를 정하지 않은 프로젝트에 develop·dev 가 있으면 그 이름(화면의 「개발 브랜치로 쓰기」 제안). 기본 브랜치에 닿으면 null. */
  async suggestDevBranch(path: string): Promise<string | null> {
    if (this.settingsOf(path).devBranch !== undefined) {
      return null;
    }
    const p = await this.project(path);
    for (const name of DEV_BRANCH_CANDIDATES) {
      if (name === p.defaultBranch) {
        return null;
      }
      if (await this.#github.branchExists(p.path, name)) {
        return name;
      }
    }
    return null;
  }

  /** 화면의 프로젝트 설정 칸(대상 프로젝트만). GitHub 조회가 실패하면 저장값과 `error` 만. */
  async settingsView(path: string, envCommand: (path: string) => string | null): Promise<ProjectSettingsView> {
    const wanted = trimSlashes(path);
    const target = this.projects().find((c) => same(c, wanted));
    if (target === undefined) {
      return {
        path: wanted,
        saved: {},
        defaultBranch: null,
        devBranch: null,
        deployBranch: null,
        suggestDev: null,
        envVerifyCommand: null,
        error: '대상 프로젝트가 아닙니다.',
        mergeMethod: null,
        autoMergeDeploy: false,
        devBranchSaved: false,
        deployGuessed: false,
      };
    }
    const saved = this.settingsOf(target);
    const env = envCommand(target);
    try {
      const p = await this.project(target);
      return {
        path: target,
        saved,
        defaultBranch: p.defaultBranch,
        devBranch: saved.devBranch ?? p.defaultBranch,
        deployBranch: await this.deployBranch(target),
        suggestDev: await this.suggestDevBranch(target),
        envVerifyCommand: env,
        error: null,
        mergeMethod: saved.mergeMethod ?? null,
        autoMergeDeploy: saved.autoMergeDeploy === true,
        devBranchSaved: saved.devBranch !== undefined,
        deployGuessed: saved.deployBranch === undefined,
      };
    } catch (e) {
      return {
        path: target,
        saved,
        defaultBranch: null,
        devBranch: saved.devBranch ?? null,
        deployBranch: saved.deployBranch ?? null,
        suggestDev: null,
        envVerifyCommand: env,
        error: `GitHub 에서 저장소 정보를 읽지 못했습니다: ${e instanceof GitHubError ? e.message : '알 수 없는 오류'}`,
        mergeMethod: saved.mergeMethod ?? null,
        autoMergeDeploy: saved.autoMergeDeploy === true,
        devBranchSaved: saved.devBranch !== undefined,
        deployGuessed: saved.deployBranch === undefined, // 찾지 못했어도 저장값이 없으면 참
      };
    }
  }

  /**
   * 프로젝트 설정 저장(대상 프로젝트만). 브랜치는 저장된 값과 다를 때만 이름 검사 + 원격에 있는지 확인, 검사 명령은 한 줄,
   * 병합 방식은 auto·merge·squash·rebase(auto = 지움).
   * 진행 중인 세션은 시작할 때 정한 기준 브랜치를 그대로 쓴다. 목록 고치기와 같은 줄에 선다(감지·묶음 합치기와 겹치지 않게).
   */
  saveSettings(path: string | null | undefined, input: ProjectSettingsInput): Promise<ActionResult> {
    return this.#changes(async () => {
      const wanted = trimSlashes(path);
      const target = this.projects().find((c) => same(c, wanted));
      if (target === undefined) {
        return { ok: false, result: `'${wanted}' 는 대상 프로젝트가 아닙니다.` };
      }
      const changes: Partial<Record<'devBranch' | 'deployBranch' | 'verifyCommand' | 'mergeMethod', string | null>> = {};
      const saved = this.settingsOf(target);
      for (const key of ['devBranch', 'deployBranch'] as const) {
        const raw = input[key];
        if (raw == null) {
          continue;
        }
        const name = raw.trim();
        if (name === '') {
          changes[key] = null;
          continue;
        }
        if (name === saved[key]) {
          // 저장된 값 그대로(화면은 칸을 모두 보낸다): 원격에 다시 묻지 않는다 — GitHub 가 안 될 때도 검사 명령만 바꿀 수 있게
          changes[key] = name;
          continue;
        }
        const problem = await this.#branchProblem(target, name);
        if (problem !== null) {
          return { ok: false, result: problem };
        }
        changes[key] = name;
      }
      if (input.verifyCommand != null) {
        const cmd = input.verifyCommand.trim();
        if (cmd !== '' && !validVerifyCommand(cmd)) {
          return { ok: false, result: '검사 명령은 한 줄, 500자까지입니다.' };
        }
        changes.verifyCommand = cmd === '' ? null : cmd;
      }
      if (input.mergeMethod != null) {
        const m = input.mergeMethod.trim().toLowerCase();
        if (m !== '' && m !== 'auto' && !validMergeMethod(m)) {
          return { ok: false, result: '병합 방식은 auto·merge·squash·rebase 중 하나입니다.' };
        }
        changes.mergeMethod = m === '' || m === 'auto' ? null : m;
      }
      const deployChange = input.autoMergeDeploy ?? undefined;
      const changed = [...Object.keys(changes), ...(deployChange === undefined ? [] : ['autoMergeDeploy'])];
      if (changed.length === 0) {
        return { ok: false, result: '바꿀 값이 없습니다.' };
      }
      // 브랜치 확인(await) 뒤에 다시 읽는다
      const cur = this.settingsOf(target);
      const pick = (key: keyof typeof changes): string | undefined => (key in changes ? (changes[key] ?? undefined) : cur[key]);
      writeProjectSettings(this.#settings, target, {
        devBranch: pick('devBranch'),
        deployBranch: pick('deployBranch'),
        verifyCommand: pick('verifyCommand'),
        mergeMethod: pick('mergeMethod'), // 검사는 writeProjectSettings 가 한 번 더 한다
        autoMergeDeploy: deployChange ?? cur.autoMergeDeploy,
      });
      this.#deployCache.delete(target.toLowerCase());
      log.info(`프로젝트 설정 저장: ${target} (${changed.join(', ')})`);
      // 쓴 값(검사를 지난 것)으로 견준다 — 같은 값을 다시 보낸 저장은 알리지 않는다
      const policy = projectPolicyChanges(cur, this.settingsOf(target));
      if (policy.length > 0) {
        this.#onPolicyChange([{ project: target, changes: policy }], 'settings');
      }
      return {
        ok: true,
        result: `${target} 설정을 저장했습니다. 다음에 시작하는 세션부터 적용됩니다(진행 중인 세션은 시작할 때의 기준 브랜치를 씁니다).`,
      };
    });
  }

  /** 구성 묶음 내보내기: 프로젝트마다 개발·배포 브랜치와 병합 방식(§6-4). 검사 명령은 싣지 않는다 — 가져오기가 곧 셸 명령 실행이 된다. */
  branchSettings(): Record<string, ProjectBranchSettings> {
    const out: Record<string, ProjectBranchSettings> = {};
    for (const [path, v] of Object.entries(readProjectSettings(this.#settings))) {
      const b: { devBranch?: string; deployBranch?: string; mergeMethod?: MergeMethod } = {};
      if (v.devBranch !== undefined) {
        b.devBranch = v.devBranch;
      }
      if (v.deployBranch !== undefined) {
        b.deployBranch = v.deployBranch;
      }
      if (v.mergeMethod !== undefined) {
        b.mergeMethod = v.mergeMethod;
      }
      if (Object.keys(b).length > 0) {
        out[path] = b;
      }
    }
    return out;
  }

  /**
   * 구성 묶음 가져오기: 대상 프로젝트 항목의 개발·배포 브랜치와 병합 방식만 합친다(브랜치는 이름 검사 + 원격에 있는지 확인,
   * 병합 방식은 merge·squash·rebase 만, 검사 명령은 무시). 틀린 값이 하나라도 있으면 그 항목을 통째로 거부한다.
   * 받을 것이 없으면(빈 객체·모양이 다름) null, 아니면 「프로젝트 설정 N · 거부 M」.
   */
  mergeBranchSettings(incoming: unknown): Promise<string | null> {
    return this.#changes(async () => {
      if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
        return null;
      }
      const entries = Object.entries(incoming as Record<string, unknown>);
      if (entries.length === 0) {
        return null;
      }
      const targets = this.projects();
      let applied = 0;
      let rejected = Math.max(0, entries.length - MAX_REQUEST_PATHS);
      for (const [raw, value] of entries.slice(0, MAX_REQUEST_PATHS)) {
        const target = targets.find((c) => same(c, trimSlashes(raw)));
        const wanted = target === undefined ? null : await this.#checkedBundleEntry(target, value);
        if (target === undefined || wanted === null) {
          rejected++;
          continue;
        }
        // 브랜치 확인(await) 뒤에 지금 값을 다시 읽어 합친다
        const before = this.settingsOf(target);
        writeProjectSettings(this.#settings, target, { ...before, ...wanted });
        this.#deployCache.delete(target.toLowerCase());
        applied++;
        const changes = projectPolicyChanges(before, this.settingsOf(target));
        if (changes.length > 0) {
          // 항목마다 바로(다음 항목의 브랜치 확인 await 앞에서) — 쓴 값과 정책 시각 사이에 관문의 동기 구간이 끼지 않게
          this.#onPolicyChange([{ project: target, changes }], 'bundle');
        }
      }
      if (applied > 0) {
        log.info(`구성 묶음 가져오기: 프로젝트 설정 ${applied}개, 거부 ${rejected}개`);
      }
      return `프로젝트 설정 ${applied} · 거부 ${rejected}`;
    });
  }

  /** 새로 들어오는 저장소 하나를 GitHub 에서 확인해 `after`·`added` 에 넣거나 `rejected` 에 사유를 남긴다. */
  async #resolveNew(p: string, after: string[], added: string[], rejected: RejectedPath[]): Promise<void> {
    try {
      const gp = await this.#github.project(p);
      if (!isUserOwned(gp)) {
        rejected.push({ path: p, reason: ORG_REJECTED });
        return;
      }
      if (addIfAbsent(after, gp.path)) {
        this.#remember(gp.path, gp);
        added.push(gp.path);
      }
    } catch (e) {
      // GitHub 가 준 실패만 문구를 싣는다(그 글에는 토큰이 없다). 그 밖의 오류는 종류를 알 수 없어 고정 문구
      rejected.push({ path: p, reason: e instanceof GitHubError ? e.message : 'GitHub 에서 찾지 못했습니다.' });
    }
  }

  /**
   * 새로 추가한 프로젝트의 개발 브랜치 감지: develop → dev 순으로 원격에 있는지 보고, 있으면 설정에 적는다.
   * 기본 브랜치에 닿거나 못 찾으면 적지 않는다(없을 때의 값이 기본 브랜치라 같다). 이미 적힌 값(빼 둔 뒤 다시 넣은 프로젝트)은 덮지 않는다.
   * GitHub 가 실패해도 추가는 그대로 둔다(경고만). 돌려주는 값: 적은 이름 또는 null. `#changes` 줄 안에서만 부른다.
   */
  async #detectDevBranch(path: string): Promise<string | null> {
    if (this.settingsOf(path).devBranch !== undefined) {
      return null;
    }
    let found: string | null = null;
    try {
      const p = await this.project(path);
      for (const name of DEV_BRANCH_CANDIDATES) {
        if (name === p.defaultBranch) {
          break;
        }
        if (await this.#github.branchExists(p.path, name)) {
          found = name;
          break;
        }
      }
    } catch (e) {
      // GitHub 가 준 실패만 문구를 싣는다(그 밖의 오류 글에는 무엇이 섞였는지 알 수 없다)
      log.warn(`개발 브랜치 감지 실패 ${path} — 기본 브랜치를 씁니다: ${e instanceof GitHubError ? e.message : '알 수 없는 오류'}`);
      return null;
    }
    // 확인(await) 뒤에 다시 본다
    if (found === null || this.settingsOf(path).devBranch !== undefined) {
      return null;
    }
    writeProjectSettings(this.#settings, path, { ...this.settingsOf(path), devBranch: found });
    log.info(`개발 브랜치 자동 감지: ${path} → ${found}`);
    // 개발 브랜치가 바뀌었다(기본 브랜치 → 찾은 것) — 정책 시각만 올린다(빼 둔 뒤 다시 넣은 저장소에 남은 세션이 있을 수 있다)
    this.#onPolicyChange([{ project: path, changes: [`개발 브랜치 (기본 브랜치) → ${found}`] }], 'detect');
    return found;
  }

  /** 브랜치 이름을 검사하고 원격에 있는지 본다. 받을 수 있으면 null, 아니면 사람이 읽는 까닭. */
  async #branchProblem(path: string, name: string): Promise<string | null> {
    if (!validBranchName(name)) {
      return `브랜치 이름이 올바르지 않습니다: ${name}`;
    }
    try {
      return (await this.#github.branchExists(path, name)) ? null : `${path} 에 '${name}' 브랜치가 없습니다.`;
    } catch (e) {
      return `브랜치를 확인하지 못했습니다: ${e instanceof GitHubError ? e.message : '알 수 없는 오류'}`;
    }
  }

  /** 묶음의 한 항목에서 개발·배포 브랜치와 병합 방식만 꺼내 검사한다. 하나라도 틀리거나 원격에 없으면(받을 것이 없어도) null. */
  async #checkedBundleEntry(path: string, value: unknown): Promise<ProjectBranchSettings | null> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const v = value as Record<string, unknown>;
    const out: { devBranch?: string; deployBranch?: string; mergeMethod?: MergeMethod } = {};
    if (v.mergeMethod !== undefined && v.mergeMethod !== null) {
      if (!validMergeMethod(v.mergeMethod)) {
        return null; // 원격에 묻기 전에 거른다
      }
      out.mergeMethod = v.mergeMethod;
    }
    for (const key of ['devBranch', 'deployBranch'] as const) {
      const b = v[key];
      if (b === undefined || b === null) {
        continue;
      }
      if (typeof b !== 'string' || (await this.#branchProblem(path, b.trim())) !== null) {
        return null;
      }
      out[key] = b.trim();
    }
    return Object.keys(out).length === 0 ? null : out;
  }
}

// ---------------------------------------------------------------- 내부

/**
 * 비동기 작업을 한 줄로 세운다: 앞의 것이 끝난(성공이든 실패든) 뒤에 다음 것을 시작한다.
 * 줄 안의 작업이 같은 줄에 다시 서면 끝나지 않으니(다시 들어갈 수 없다) 줄 안에서는 줄에 서는 메서드를 부르지 않는다.
 */
function serializer(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** 새 대상 프로젝트는 개인(User) 소유 저장소만 받는다. */
function isUserOwned(project: Project): boolean {
  return project.ownerType === 'User';
}

function repoFailure(reason: string): RepoListResult {
  return { max: MAX_PROJECTS, ok: false, reason, repos: [], truncated: false };
}

function repoReason(e: GitHubError): string {
  switch (e.kind) {
    case 'UNAUTHORIZED':
      return 'GitHub 토큰이 유효하지 않거나 만료됐습니다.';
    case 'NOT_ACCESSIBLE':
    case 'RATE_LIMITED':
      return `권한이 부족하거나 호출 한도를 넘었습니다: ${e.message}`;
    default:
      return `GitHub 저장소 목록을 가져오지 못했습니다: ${e.message}`;
  }
}

function setResult(ok: boolean, result: string, added: string[], removed: string[], rejected: RejectedPath[]): SetProjectsResult {
  return { ok, result, added, removed, rejected };
}

/** 대소문자를 무시하고 없을 때만 넣는다. 넣었으면 true. */
function addIfAbsent(list: string[], path: string): boolean {
  if (list.some((c) => same(c, path))) {
    return false;
  }
  list.push(path);
  return true;
}

/** 요청으로 들어온 경로를 다듬어(공백·앞뒤 `/`) 빈 것과 중복(대소문자 무시)을 뺀다. 순서는 들어온 대로. */
function distinctRequested(wanted: readonly (string | null | undefined)[] | null | undefined): string[] {
  const out: string[] = [];
  for (const w of wanted ?? []) {
    const p = trimSlashes(w);
    if (p !== '') {
      addIfAbsent(out, p);
    }
  }
  return out;
}

function validPath(p: string): boolean {
  try {
    ownerRepo(p);
    return true;
  } catch {
    return false;
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
