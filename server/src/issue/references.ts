import { resolve } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';

import { ERROR, GIT, INFO, type IssueEventBus } from './event-bus.ts';
import type { GitRunner } from './git-runner.ts';
import type { GitHubClient, Project } from './github-client.ts';
import type { IssueSession } from './session.ts';
import { abbreviate, parseReferenceRepos } from './texts.ts';

/**
 * 이슈 본문의 「참고 저장소」 절이 가리키는 다른 프로젝트를 읽기 전용 worktree 로 준비하고(세션별),
 * 프롬프트 안내문을 만들고, 실행 뒤 변경이 생겼으면 되돌린다.
 *
 * 이슈 본문은 믿을 수 없는 입력이다 — 대상 프로젝트 목록에 없는 저장소는 받아 오지 않는다.
 */

/** 준비된 참고 저장소: GitHub 경로 + 브랜치 + 로컬 worktree. */
export interface PreparedReference {
  readonly path: string;
  readonly branch: string;
  readonly dir: string;
}

/** 대상 프로젝트 목록과 저장소 정보(캐시). `IssueProjects` 가 구현한다. */
export interface ProjectLookup {
  projects(): readonly string[];
  project(path: string): Promise<Project>;
}

export interface IssueReferencesDeps {
  readonly github: Pick<GitHubClient, 'issue'>;
  readonly git: Pick<GitRunner, 'prepareReference' | 'referenceChanges' | 'resetReference'>;
  readonly events: Pick<IssueEventBus, 'emit'>;
  readonly projects: ProjectLookup;
}

type SessionKey = Pick<IssueSession, 'id' | 'projectPath' | 'issueNumber'>;

export class IssueReferences {
  readonly #deps: IssueReferencesDeps;
  readonly #references = new Map<number, PreparedReference[]>();

  constructor(deps: IssueReferencesDeps) {
    this.#deps = deps;
  }

  /**
   * 이슈 본문의 참고 저장소를 읽기 전용 worktree 로 준비하고 세션에 기억한다.
   * `description` 이 null 이면 이슈를 다시 조회한다. 실패는 이벤트로만 남기고 진행한다(참고일 뿐 필수가 아니다).
   */
  async ensureReferences(s: SessionKey, description: string | null): Promise<void> {
    const { github, git, events, projects } = this.#deps;
    let body = description;
    if (body === null) {
      try {
        body = (await github.issue(s.projectPath, s.issueNumber)).description;
      } catch {
        return; // 참고 저장소 확인용 조회 실패는 무시한다
      }
    }
    const refs: PreparedReference[] = [];
    const targets = projects.projects();
    const ignored: string[] = [];
    for (const wanted of parseReferenceRepos(body)) {
      if (wanted.path.toLowerCase() === s.projectPath.toLowerCase()) {
        continue;
      }
      if (!isTarget(targets, wanted.path)) {
        ignored.push(wanted.path);
        continue;
      }
      let project: Project;
      try {
        // 본문의 `config/job/` 같은 디렉터리 표기도 걸리므로 GitHub 에 없으면 조용히 건너뛴다
        project = await projects.project(wanted.path);
      } catch {
        continue;
      }
      try {
        const branch = wanted.branch ?? project.defaultBranch;
        const dir = await git.prepareReference(project.path, project.httpUrl, branch);
        refs.push({ path: project.path, branch, dir });
        events.emit(s.id, GIT, `참고 저장소 준비(읽기 전용): ${project.path} @${branch} → ${dir}`);
      } catch (e) {
        events.emit(s.id, ERROR, `참고 저장소 준비 실패(무시하고 진행): ${wanted.path} — ${abbreviate((e as Error).message, 200)}`);
      }
    }
    if (ignored.length > 0) {
      events.emit(s.id, INFO, `참고 저장소 후보가 대상 프로젝트가 아니라 무시했습니다: ${abbreviate(ignored.join(', '), 200)}`);
    }
    if (refs.length === 0) {
      this.#references.delete(s.id);
    } else {
      this.#references.set(s.id, refs);
    }
  }

  /** 시스템 프롬프트에 붙일 참고 저장소 안내(없으면 빈 문자열). */
  referenceNote(sessionId: number): string {
    const refs = this.#references.get(sessionId);
    if (refs === undefined || refs.length === 0) {
      return '';
    }
    let note =
      '\n\n참고 저장소(읽기 전용) — 이슈가 지정한 다른 프로젝트의 소스가 아래 경로에 있습니다. ' +
      'Read/Grep/Glob 으로 읽어 참고하되 그 안의 파일은 절대 수정·생성하지 마세요(수정 대상은 현재 작업 디렉터리뿐). ' +
      '그 저장소로 cd 하거나 빌드를 돌리지 마세요.';
    for (const r of refs) {
      note += `\n- ${r.path} (${r.branch} 브랜치): ${resolve(r.dir).replaceAll('\\', '/')}`;
    }
    return note;
  }

  /**
   * 세션이 작업 디렉터리 밖에서 읽을 참고 저장소 worktree(절대 경로). 엔진이 이 폴더들만 읽기 도구로 열어 준다(3.8.2 — 그 밖의
   * 작업 디렉터리 밖은 읽지 못한다). 쓰기는 열지 않는다.
   */
  referenceDirs(sessionId: number): string[] {
    return (this.#references.get(sessionId) ?? []).map((r) => resolve(r.dir));
  }

  /** 실행 뒤 참고 worktree 에 변경이 생겼으면 되돌리고 알린다(에이전트가 읽기 전용 약속을 어긴 경우). */
  async guardReferences(sessionId: number): Promise<void> {
    const refs = this.#references.get(sessionId);
    if (refs === undefined) {
      return;
    }
    for (const r of refs) {
      try {
        const changes = await this.#deps.git.referenceChanges(r.dir);
        if (changes.trim() !== '') {
          await this.#deps.git.resetReference(r.dir);
          this.#deps.events.emit(sessionId, ERROR, `⚠ 참고 저장소 ${r.path} 에 변경이 생겨 되돌렸습니다(읽기 전용)`, changes);
        }
      } catch (e) {
        log.warn(`참고 저장소 ${r.path} 검사 실패: ${(e as Error).message}`);
      }
    }
  }
}

/** 참고 저장소가 대상 프로젝트 목록에 있는지(대소문자 무시). 목록 밖 저장소는 clone 하지 않는다. */
export function isTarget(targets: readonly (string | null)[] | null | undefined, path: string | null | undefined): boolean {
  if (targets == null || path == null) {
    return false;
  }
  const wanted = path.trim().toLowerCase();
  return targets.some((t) => t !== null && t.trim().toLowerCase() === wanted);
}
