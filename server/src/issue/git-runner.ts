import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { realPath, sameFile } from '@forgestead/agent-core/platform/real-path.ts';

import { apiUrlPolicy, type GitHubConfig, webBase } from '../config/github.ts';
import type { IssueConfig } from '../config/issue.ts';
import { parseRangeShape, RANGE_BYTES_MAX, type RangeShape } from './merge-gate.ts';

/**
 * 저장소 git 조작. 인증 토큰은 `.git/config` 에 남기지 않도록 명령별 환경변수(`GIT_CONFIG_*`)로
 * `http.<GitHub 주소>/.extraheader=Authorization: Basic base64(x-access-token:TOKEN)` 를 넣는다.
 * 키를 GitHub 호스트로 한정하므로 참고 저장소·서브모듈 등 다른 호스트로는 토큰이 나가지 않는다.
 * 인증 환경변수는 원격 명령(clone·fetch·push·ls-remote)에만 붙이고, 로컬 명령(status·add·commit 등)에는 붙이지 않는다.
 * 에이전트가 쓴 worktree 의 설정·훅이 토큰이 든 환경에서 실행되지 않도록 모든 호출에 훅·fsmonitor 를 끄고(`HARDENING`),
 * 세션 worktree 를 건드리는 호출 전에 `.git` 파일이 플랫폼이 만든 값인지 확인한다(`verifyWorktree`).
 *
 * 디렉터리 구조: 프로젝트당 기준 clone 하나(`repoDir`) + 이슈 세션당 `git worktree` 하나(`sessionDir`).
 * 세션마다 독립 작업트리를 쓰므로 앞 건이 수정 중이어도 다음 건을 같은 프로젝트에서 미리 분석할 수 있고,
 * Claude 세션(작업 디렉터리 기준으로 저장된다)도 세션 디렉터리에 고정된다.
 *
 * 푸시는 컨벤션 접두어(`{유형}/…`)로 시작하는 브랜치에만 한다 — 기본 브랜치 직접 푸시 차단.
 *
 * 기준 clone 을 건드리는 작업(clone·fetch·worktree 추가/제거, 참고 worktree 맞추기·되돌리기, 커밋·푸시)은 저장소마다 차례로 돈다
 * (`#serial`). 이슈 세션 여럿과 질의가 같은 저장소를 함께 쓰므로, 겹치면 clone 이 같은 폴더에 두 번 돌고 fetch·worktree 가
 * 서로의 잠금 파일(`*.lock`)에 걸린다. 차례는 이 프로세스 안에서만 지킨다(같은 작업 디렉터리를 다른 인스턴스와 나눠 쓰지 않는다).
 */

const TIMEOUT_MS = 10 * 60 * 1000;

/** Basic 인증의 사용자 이름 자리(PAT 에서는 값이 쓰이지 않는다 — 비어 있지만 않으면 된다). */
const BASIC_USER = 'x-access-token';

/**
 * 모든 git 호출에 붙이는 실행 차단 설정(`-c` 는 저장소 설정보다 우선한다): 훅 경로를 비우고 fsmonitor·ssh 명령·credential helper 를 끈다.
 * `core.longpaths` 는 Windows 260자 제한 대응(깊은 경로 저장소).
 */
export const HARDENING: readonly string[] = [
  '-c',
  'core.longpaths=true',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.sshCommand=false',
  '-c',
  'credential.helper=',
];

/** diff·show 에 붙이는 외부 프로그램 차단(`diff.external`·textconv 설정이 실행되지 않게). */
export const DIFF_SAFE: readonly string[] = ['--no-ext-diff', '--no-textconv'];

const PROTECTED_BRANCHES = ['main', 'master', 'develop'];

/**
 * git 명령에 넣을 인증 환경변수. 토큰이 없거나 주소가 https 가 아니면 빈 객체. 키는 GitHub 호스트로 한정한다.
 * URL·설정 파일에는 토큰을 쓰지 않는다.
 */
export function authEnv(github: GitHubConfig | null | undefined): Record<string, string> {
  if (github == null || github.token === null || apiUrlPolicy(github) === 'INSECURE') {
    return {};
  }
  const basic = Buffer.from(`${BASIC_USER}:${github.token}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${webBase(github)}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

export interface GitCommand {
  readonly cmd: string[];
  readonly env: Record<string, string>;
}

/**
 * 원격 PR 브랜치와 맞춘 결과(§1-3 의 2). `local` 은 안 올린 변경(작업트리의 파일, 안 올린 커밋이 있으면 `(올리지 않은 커밋)`).
 * `foreign`: 받은 원격 머리(`remote`)가 아는 SHA 가 아니라 작업트리를 건드리지 않았다(N8).
 */
export type SyncResult =
  | { readonly result: 'ff' | 'reset' | 'failed'; readonly local: readonly string[] }
  | { readonly result: 'foreign'; readonly local: readonly string[]; readonly remote: string };

/** 로컬 검사용 임시 작업트리(§2-3): PR head 에 기준 브랜치를 커밋 없이 합쳐 둔 곳. `dispose` 가 지운다. */
export interface CheckTree {
  readonly dir: string;
  /** 기준 브랜치를 합치다 충돌했다(충돌 표시가 든 채 남는다). 충돌이 아닌 실패는 `checkTree` 가 던진다 */
  readonly conflicted: boolean;
  dispose(): Promise<void>;
}

/** `filesAt` 이 읽는 파일 수·크기 상한(워크플로 YAML). 파일 수가 넘으면 일부만 읽지 않고 실패한다. */
export const MAX_REF_FILES = 100;
const MAX_REF_FILE_BYTES = 200 * 1024;

export interface GitRunnerOptions {
  /** 저장소 clone 루트(절대 경로). */
  readonly workDir: string;
  readonly issue: Pick<IssueConfig, 'gitUserName' | 'gitUserEmail' | 'prefixes'>;
  readonly github: GitHubConfig;
  readonly timeoutMs?: number;
}

export class GitRunner {
  readonly #workDir: string;
  readonly #issue: GitRunnerOptions['issue'];
  readonly #github: GitHubConfig;
  readonly #timeoutMs: number;
  /** 저장소(기준 clone 경로)마다 마지막으로 걸린 작업. 끝나면(실패해도) 다음 작업이 시작한다. */
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: GitRunnerOptions) {
    this.#workDir = resolve(options.workDir);
    this.#issue = options.issue;
    this.#github = options.github;
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  /** 프로젝트 경로(`group/repo`) → 기준 clone 디렉터리. */
  repoDir(projectPath: string): string {
    requireNoDotSegments(projectPath, '프로젝트 경로');
    return join(this.#workDir, projectPath.replace(/[^A-Za-z0-9._-]/g, '__'));
  }

  /** 이슈 세션 전용 작업트리 디렉터리: `<작업 디렉터리>/<project>__wt/issue-<번호>`. */
  sessionDir(projectPath: string, iid: number): string {
    return join(`${this.repoDir(projectPath)}__wt`, `issue-${iid}`);
  }

  /** 참고 저장소(읽기 전용) worktree 위치: `<작업 디렉터리>/<project>__ref/<branch>`. 세션과 무관하게 함께 쓰고 지우지 않는다. */
  referenceDir(projectPath: string, branch: string): string {
    requireNoDotSegments(branch, '브랜치 이름');
    return join(`${this.repoDir(projectPath)}__ref`, branch.replaceAll('/', '_'));
  }

  /**
   * 세션 작업트리 준비: 기준 clone(처음 한 번) → fetch → 기존 worktree 제거 → `origin/<기본 브랜치>` 에서 새 worktree.
   * 돌려주는 값: 세션 디렉터리.
   */
  prepare(projectPath: string, httpUrl: string, defaultBranch: string, iid: number): Promise<string> {
    return this.#serial(this.repoDir(projectPath), async () => {
      const base = await this.#ensureClone(projectPath, httpUrl, 'git clone');
      const dir = this.sessionDir(projectPath, iid);
      await this.#cleanup(projectPath, iid);
      mkdirs(dirname(dir), 'worktree 디렉터리 생성 실패');
      await this.#run(base, 'worktree', 'add', '--force', '--detach', '--quiet', dir, `origin/${defaultBranch}`);
      return dir;
    });
  }

  /**
   * 참고 저장소 준비: 기준 clone(처음 한 번) → fetch → `origin/<branch>` 를 가리키는 detached worktree 를 만들거나 그 커밋으로 맞춘다.
   * 이슈 본문의 「참고 저장소」로 적힌 다른 프로젝트를 에이전트가 읽게 하는 용도. 돌려주는 값: worktree 디렉터리.
   */
  prepareReference(projectPath: string, httpUrl: string, branch: string): Promise<string> {
    const dir = this.referenceDir(projectPath, branch);
    return this.#serial(this.repoDir(projectPath), async () => {
      const base = await this.#ensureClone(projectPath, httpUrl, 'git clone(참고)');
      if (existsSync(join(dir, '.git'))) {
        this.verifyWorktree(dir);
        await this.#run(dir, 'checkout', '--quiet', '--force', '--detach', `origin/${branch}`);
        await this.#run(dir, 'clean', '-fdq');
        return dir;
      }
      mkdirs(dirname(dir), '참고 worktree 디렉터리 생성 실패');
      await this.#run(base, 'worktree', 'prune');
      await this.#run(base, 'worktree', 'add', '--force', '--detach', '--quiet', dir, `origin/${branch}`);
      return dir;
    });
  }

  async #ensureClone(projectPath: string, httpUrl: string, what: string): Promise<string> {
    const base = this.repoDir(projectPath);
    if (!isDirectory(join(base, '.git'))) {
      mkdirs(dirname(base), '작업 디렉터리 생성 실패');
      log.info(`${what} ${redact([httpUrl])[0]} -> ${base}`);
      await this.#runRemote(dirname(base), 'clone', '--quiet', httpUrl, basename(base));
    }
    await this.#runRemote(base, 'fetch', '--prune', '--quiet', 'origin');
    return base;
  }

  /** 참고 worktree 의 변경(수정·추가 파일). 에이전트가 읽기 전용 약속을 어겼는지 실행 뒤에 본다. */
  referenceChanges(dir: string): Promise<string> {
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      return (await this.#run(dir, 'status', '--porcelain')).trim();
    });
  }

  /** 참고 worktree 를 원래 커밋으로 되돌린다(변경 버림 + 추가 파일 삭제). */
  resetReference(dir: string): Promise<void> {
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      await this.#run(dir, 'checkout', '--quiet', '--force', '--', '.');
      await this.#run(dir, 'clean', '-fdq');
    });
  }

  /** 세션 작업트리 제거(종료·다시 시작할 때). 실패해도 예외 없이 로그만 남긴다. */
  cleanup(projectPath: string, iid: number): Promise<void> {
    return this.#serial(this.repoDir(projectPath), () => this.#cleanup(projectPath, iid));
  }

  async #cleanup(projectPath: string, iid: number): Promise<void> {
    const base = this.repoDir(projectPath);
    const dir = this.sessionDir(projectPath, iid);
    const hasBase = isDirectory(join(base, '.git'));
    // 로컬 검사의 임시 작업트리(`checkTree`) — 검사가 실패·재시작으로 끊겨 남은 것도 여기서 지운다(정한 것 (s))
    const check = checkDir(dir);
    if (existsSync(check)) {
      if (hasBase) {
        await this.#run(base, 'worktree', 'remove', '--force', check).catch(() => undefined);
      }
      try {
        rmSync(check, { recursive: true, force: true });
      } catch (e) {
        log.warn(`임시 검사 작업트리 정리 실패 ${check}: ${(e as Error).message}`);
      }
    }
    if (hasBase) {
      try {
        await this.#run(base, 'worktree', 'prune');
        if (existsSync(dir)) {
          await this.#run(base, 'worktree', 'remove', '--force', dir);
        }
      } catch (e) {
        log.info(`worktree remove 실패(디렉터리 직접 삭제 시도): ${(e as Error).message}`);
      }
    }
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 잠긴 파일이 있다 — 아래에서 비켜 둔다
      }
    }
    if (existsSync(dir)) {
      // Windows: gradle 데몬 등이 파일을 잠그고 있으면 지워지지 않는다 → 비켜 두어 다음 worktree add 가 막히지 않게 한다
      const stale = `${dir}.stale-${Date.now()}`;
      try {
        renameSync(dir, stale);
        log.warn(`세션 작업트리 삭제 불가(잠김) → ${basename(stale)} 로 이동. 나중에 직접 지우세요.`);
      } catch (e) {
        log.warn(`세션 작업트리 정리 실패 ${dir}: ${(e as Error).message}`);
      }
    }
    if (hasBase) {
      await this.#run(base, 'worktree', 'prune').catch(() => undefined); // 다음 prepare 에서 다시 시도
    }
  }

  /**
   * 원격에 그 브랜치가 이미 있는지(같은 이슈를 다시 돌릴 때 기존 PR 브랜치를 덮지 않으려고).
   * `ls-remote` 의 패턴은 ref 의 뒤쪽과 맞춘다(`fix/1` 이 `wip/fix/1` 에도 맞는다) — 전체 ref 로 묻고, 받은 줄의 ref 가 같은지도 본다.
   */
  async remoteBranchExists(dir: string, branch: string): Promise<boolean> {
    this.verifyWorktree(dir);
    const ref = `refs/heads/${branch}`;
    const lines = (await this.#runRemote(dir, 'ls-remote', '--heads', 'origin', ref)).split('\n');
    return lines.some((l) => l.slice(l.indexOf('\t') + 1).trim() === ref);
  }

  /**
   * 새로 만든(untracked) 파일도 diff 에 보이게 intent-to-add 로 올린다(내용은 스테이징하지 않는다).
   * 없으면 `git diff --stat` 가 수정 파일만 세어 「4 files changed」처럼 적게 센다(실측: 실제 157개).
   */
  async #intentToAdd(dir: string): Promise<void> {
    this.verifyWorktree(dir);
    await this.#run(dir, 'add', '-A', '-N').catch(() => undefined);
  }

  async diffStat(dir: string): Promise<string> {
    await this.#intentToAdd(dir);
    return this.#run(dir, 'diff', ...DIFF_SAFE, '--stat');
  }

  async diff(dir: string, maxChars: number): Promise<string> {
    await this.#intentToAdd(dir);
    return truncate(await this.#run(dir, 'diff', ...DIFF_SAFE), maxChars);
  }

  /** 커밋 하나의 diff(통계 포함). 푸시 뒤에 세션의 변경 내용을 다시 볼 때 쓴다. */
  async show(dir: string, sha: string, maxChars: number): Promise<string> {
    return truncate(await this.#run(dir, 'show', ...DIFF_SAFE, '--stat', '-p', '--format=commit %h %s%n', sha), maxChars);
  }

  async hasChanges(dir: string): Promise<boolean> {
    this.verifyWorktree(dir);
    return (await this.#run(dir, 'status', '--porcelain')).trim() !== '';
  }

  /** 작업트리에서 바뀐 파일(수정·추가·삭제, 저장소 기준 상대 경로 `/` 구분). 이름이 바뀐 것은 새 이름. */
  async changedFiles(dir: string): Promise<string[]> {
    this.verifyWorktree(dir);
    return this.#changed(dir);
  }

  /** `changedFiles` 의 본문(확인 없음) — 차례(`#serial`) 안에서 부른다. */
  async #changed(dir: string): Promise<string[]> {
    const out: string[] = [];
    // `-z`: 항목을 NUL 로 나누고 이름을 그대로 준다. 줄 단위 출력은 한글 같은 이름을 `"\355\231\224…"` 로 바꿔 적어
    // (core.quotepath) 그 글자로는 파일을 찾을 수 없다 — 검사 대상에서 빠진다.
    const entries = (await this.#run(dir, 'status', '--porcelain', '-z', '--untracked-files=all')).split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.length < 4) {
        continue;
      }
      out.push(entry.slice(3).replaceAll('\\', '/'));
      if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
        i++; // 이름이 바뀐 항목은 새 이름 다음 조각이 옛 이름이다
      }
    }
    return out;
  }

  async discard(dir: string): Promise<void> {
    this.verifyWorktree(dir);
    await this.#run(dir, 'reset', '--hard', '--quiet');
    await this.#run(dir, 'clean', '-fdq');
  }

  /** 지금 작업트리의 변경을 새 브랜치로 커밋·푸시한다. 돌려주는 값: 커밋 SHA(전체 40자 — 병합 API 의 sha 로 보낸다). */
  async commitAndPush(dir: string, branch: string, message: string): Promise<string> {
    if (!this.isPushable(branch)) {
      throw new Error(`허용되지 않은 브랜치 이름(컨벤션 접두어 [${this.#issue.prefixes.join(', ')}]/… 만, 기준 브랜치 금지): ${branch}`);
    }
    // 브랜치 만들기·푸시가 기준 clone 의 refs 를 고친다(같은 저장소의 fetch 와 겹치면 ref 잠금에 걸린다)
    return this.#serial(queueKey(dir), () => this.#commitAndPush(dir, branch, message));
  }

  async #commitAndPush(dir: string, branch: string, message: string): Promise<string> {
    this.verifyWorktree(dir);
    await this.#run(dir, 'checkout', '--quiet', '-B', branch);
    await this.#run(dir, 'add', '-A');
    await this.#run(
      dir,
      '-c',
      `user.name=${orDefault(this.#issue.gitUserName, 'dev-agent')}`,
      '-c',
      `user.email=${orDefault(this.#issue.gitUserEmail, 'dev-agent@localhost')}`,
      'commit',
      '--quiet',
      '-m',
      message,
    );
    try {
      // 강제 푸시 없음: 다시 돌릴 때는 부르는 쪽이 새 브랜치 이름을 쓴다
      await this.#runRemote(dir, 'push', '--quiet', '-u', 'origin', branch);
    } catch (e) {
      // 푸시가 실패하면 방금 만든 커밋을 풀어 변경을 작업트리에 돌려놓는다. 그대로 두면 작업트리가 깨끗해 보여
      // (`hasChanges` 가 false) 다시 시도할 수 없고, 화면의 변경 내용도 비어 보인다.
      await this.#run(dir, 'reset', '--quiet', '--mixed', 'HEAD~1').catch((undo: unknown) => {
        log.warn(`푸시 실패 뒤 커밋 되돌리기 실패 ${dir}: ${(undo as Error).message}`);
      });
      throw e;
    }
    return (await this.#run(dir, 'rev-parse', 'HEAD')).trim();
  }

  /**
   * PR 브랜치에 커밋을 더해 푸시한다(커밋 → 푸시를 한 번에 — 시험·도구용). 강제 푸시 없음. 실패하면 커밋을 풀어 변경을 작업트리에 돌려놓는다.
   * 돌려주는 값: 전체 SHA. 서비스는 둘 사이에 봇이 올린 SHA 를 기록해야 하므로 `commitFollowUp` → `pushFollowUp` 을 따로 부른다(C7).
   */
  async commitAndPushFollowUp(dir: string, branch: string, message: string): Promise<string> {
    this.#requirePushable(branch); // 커밋하기 전에(올릴 수 없는 브랜치면 커밋도 만들지 않는다)
    const sha = await this.commitFollowUp(dir, message);
    await this.pushFollowUp(dir, branch);
    return sha;
  }

  #requirePushable(branch: string): void {
    if (!this.isPushable(branch)) {
      throw new Error(`허용되지 않은 브랜치 이름(컨벤션 접두어 [${this.#issue.prefixes.join(', ')}]/… 만, 기준 브랜치 금지): ${branch}`);
    }
  }

  /**
   * PR 브랜치에 더할 커밋을 만든다(푸시하지 않는다 — C7: 서비스가 이 SHA 를 `pushed_shas` 에 적은 뒤 `pushFollowUp` 을 부른다.
   * 푸시와 기록 사이에 플랫폼이 죽어도 다음 확인이 봇의 커밋을 남의 커밋으로 읽지 않게). 돌려주는 값: 전체 SHA.
   */
  async commitFollowUp(dir: string, message: string): Promise<string> {
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      await this.#run(dir, 'add', '-A');
      await this.#run(
        dir,
        '-c',
        `user.name=${orDefault(this.#issue.gitUserName, 'dev-agent')}`,
        '-c',
        `user.email=${orDefault(this.#issue.gitUserEmail, 'dev-agent@localhost')}`,
        'commit',
        '--quiet',
        '-m',
        message,
      );
      const sha = (await this.#run(dir, 'rev-parse', 'HEAD')).trim();
      requireSha(sha);
      return sha;
    });
  }

  /**
   * `commitFollowUp` 이 만든 커밋(작업트리 HEAD)을 PR 브랜치로 푸시한다. 강제 푸시 없음. 실패하면 그 커밋을 풀어 변경을 작업트리에
   * 돌려놓고 던진다(`#commitAndPush` 와 같은 까닭: 커밋이 남으면 작업트리가 깨끗해 보여 다시 시도할 수 없다).
   */
  async pushFollowUp(dir: string, branch: string): Promise<void> {
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      try {
        this.#requirePushable(branch); // 올릴 수 없는 브랜치도 푸시 실패와 같게 커밋을 푼다
        await this.#runRemote(dir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
      } catch (e) {
        await this.#run(dir, 'reset', '--quiet', '--mixed', 'HEAD~1').catch((undo: unknown) => {
          log.warn(`푸시 실패 뒤 커밋 되돌리기 실패 ${dir}: ${(undo as Error).message}`);
        });
        throw e;
      }
    });
  }

  /**
   * 원격 PR 브랜치와 맞춘다(§1-3 의 2): fetch → 안 올린 변경이 없으면 `merge --ff-only`.
   * 안 올린 변경(작업트리 변경·안 올린 커밋)이 있거나 갈라졌으면(누가 강제 푸시) `hard` 일 때만 `reset --hard` + `clean`, 아니면 failed.
   * `local` 은 버린(또는 버려야 할) 것의 목록이다.
   * `known`(사람이 본 head·봇이 올린 SHA)을 주면 받은 원격 머리가 그 안에 있을 때만 맞춘다 — 아니면 아무것도 건드리지 않고
   * `foreign`(N8: 사람의 피드백을 받은 뒤 들어온 낯선 커밋 위에 고치지 않는다). 받기와 확인이 같은 차례 안이라 그 사이에 머리가 바뀌지 않는다.
   */
  syncToRemote(dir: string, branch: string, hard: boolean, known: readonly string[] | null = null): Promise<SyncResult> {
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      await this.#runRemote(dir, 'fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
      const dirty = await this.#changed(dir);
      const ahead = (await this.#run(dir, 'rev-list', '--count', `origin/${branch}..HEAD`)).trim() !== '0';
      const local = ahead ? [...dirty, '(올리지 않은 커밋)'] : dirty;
      if (known !== null) {
        const remote = (await this.#run(dir, 'rev-parse', `refs/remotes/origin/${branch}`)).trim();
        if (!known.includes(remote)) {
          return { result: 'foreign', local, remote };
        }
      }
      if (local.length === 0) {
        try {
          await this.#run(dir, 'merge', '--ff-only', '--quiet', `origin/${branch}`);
          return { result: 'ff', local: [] };
        } catch {
          // 갈라졌다(누가 강제 푸시) — 아래로
        }
      }
      if (!hard) {
        return { result: 'failed', local };
      }
      await this.#run(dir, 'reset', '--hard', '--quiet', `origin/${branch}`);
      await this.#run(dir, 'clean', '-fdq');
      return { result: 'reset', local };
    });
  }

  /** PR 브랜치에서 세션 작업트리를 다시 만든다(작업트리가 지워진 PR 단계 세션). 로컬 브랜치를 원격에 맞춘다. 돌려주는 값: 세션 디렉터리. */
  prepareFromBranch(projectPath: string, httpUrl: string, branch: string, iid: number): Promise<string> {
    requireNoDotSegments(branch, '브랜치 이름');
    return this.#serial(this.repoDir(projectPath), async () => {
      const base = await this.#ensureClone(projectPath, httpUrl, 'git clone');
      const dir = this.sessionDir(projectPath, iid);
      await this.#cleanup(projectPath, iid);
      mkdirs(dirname(dir), 'worktree 디렉터리 생성 실패');
      await this.#run(base, 'worktree', 'add', '--force', '--quiet', '-B', branch, dir, `origin/${branch}`);
      return dir;
    });
  }

  /**
   * 원격의 기준 브랜치를 받아 `origin/<base>` 를 옮긴다(N6). CI 유무 판정(base 의 워크플로)·충돌 확인·로컬 검사의 합치기가
   * 이 ref 를 읽으므로, 그 앞에 부른다 — 받지 않으면 PR 을 올린 뒤 앞서간 base 를 놓친다. 실패하면 예외.
   */
  async fetchBase(dir: string, base: string): Promise<void> {
    requireNoDotSegments(base, '브랜치 이름');
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      await this.#runRemote(dir, 'fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`);
    });
  }

  /** 작업트리 HEAD 의 전체 SHA. */
  async headSha(dir: string): Promise<string> {
    this.verifyWorktree(dir);
    return (await this.#run(dir, 'rev-parse', 'HEAD')).trim();
  }

  /** PR 이 바꾼 파일(`origin/<base>...HEAD`, 저장소 기준 상대 경로) — 워크플로 paths 거르기용. */
  async changedSince(dir: string, base: string): Promise<string[]> {
    this.verifyWorktree(dir);
    return (await this.#run(dir, 'diff', ...DIFF_SAFE, '--name-only', '-z', `origin/${base}...HEAD`, '--'))
      .split('\0')
      .filter((f) => f !== '');
  }

  // ---- PR 리뷰의 범위(3.6.0): 기준은 merge-base 의 SHA 로 고정한다 — 리뷰 세션에 넘기는 `<base>...HEAD` 와 같은 범위를 본다.
  // 넷 다 저장소 차례 안에서 돈다(같은 저장소의 fetch 가 ref 를 옮기는 중에 읽지 않게). 서로 부르지 않는다.

  /** 작업트리 HEAD 와 `ref`(보통 `origin/<기준 브랜치>`)의 merge-base 전체 SHA. 공통 조상이 없으면 예외. */
  async mergeBase(dir: string, ref: string): Promise<string> {
    requireNoDotSegments(ref, '브랜치 이름');
    if (ref.startsWith('-')) {
      throw new Error(`ref 가 아닙니다: ${ref}`);
    }
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      const sha = (await this.#run(dir, 'merge-base', 'HEAD', ref)).trim();
      requireSha(sha);
      return sha;
    });
  }

  /**
   * `<base>...HEAD` 에서 바뀐 파일(저장소 기준 상대 경로) — 이름 바꾸기를 찾지 않는다(`--no-renames`): 옮긴 파일은 옛 이름(지움)과
   * 새 이름(더함)이 함께 나온다. 리뷰 설정 파일 가드가 쓴다 — `CLAUDE.md` 를 다른 이름으로 옮긴 PR 이 새 이름만 보여 가드를 지나지 않게.
   */
  async changedSinceNoRenames(dir: string, baseSha: string): Promise<string[]> {
    requireSha(baseSha);
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      const out = await this.#run(dir, 'diff', ...DIFF_SAFE, '--no-renames', '--name-only', '-z', `${baseSha}...HEAD`, '--');
      return out
        .split('\0')
        .filter((f) => f !== '')
        .map((f) => f.replaceAll('\\', '/'));
    });
  }

  /** `<base>...HEAD` 의 크기: 더한 줄 + 지운 줄(`--shortstat`). 이진 파일은 0 으로 센다. 변경이 없으면 0. */
  async rangeStat(dir: string, baseSha: string): Promise<number> {
    requireSha(baseSha);
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      const out = await this.#run(dir, 'diff', ...DIFF_SAFE, '--shortstat', `${baseSha}...HEAD`, '--');
      const count = (what: string): number => Number(new RegExp(`(\\d+) ${what}`).exec(out)?.[1] ?? 0);
      return count('insertion') + count('deletion');
    });
  }

  /**
   * `<base>...HEAD` diff 의 patch-id(`git patch-id --stable` — 줄 번호·공백 위치와 무관한 변경 내용의 지문). 변경이 없으면 null.
   * 지금은 기록만 한다(같은 변경의 리뷰를 다시 쓰는 것은 다음 판).
   */
  async patchId(dir: string, baseSha: string): Promise<string | null> {
    requireSha(baseSha);
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      const diff = await this.#run(dir, 'diff', ...DIFF_SAFE, `${baseSha}...HEAD`, '--');
      if (diff.trim() === '') {
        return null;
      }
      const { code, out, err } = await this.#spawn(dir, false, ['patch-id', '--stable'], diff);
      if (code !== 0) {
        throw new Error(`git patch-id 실패(exit=${code}): ${err.trim()}`);
      }
      const id = out.trim().split(/\s+/)[0] ?? '';
      return /^[0-9a-f]{40,64}$/.test(id) ? id : null;
    });
  }

  /**
   * `<base>...HEAD` 의 모양(자동 병합 관문의 위험 규칙, 3.7.0): 파일마다 모드(`--raw` — 링크·서브모듈·모드 변경)와 줄 수(`--numstat` —
   * 이진은 `-`), 그리고 범위 diff(`--no-color`)의 바이트 수. 바이트는 `RANGE_BYTES_MAX` 에서 세기를 그치고 null(넘침)로 준다 —
   * 큰 diff 를 메모리에 다 올리지 않는다. 이름 바꾸기는 찾지 않는다(옮긴 파일은 지움 + 더함 — 리뷰 설정 파일 가드와 같은 목록).
   */
  async rangeShape(dir: string, baseSha: string): Promise<RangeShape> {
    requireSha(baseSha);
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      const range = `${baseSha}...HEAD`;
      const raw = await this.#run(dir, 'diff', ...DIFF_SAFE, '--no-renames', '--raw', '-z', range, '--');
      const numstat = await this.#run(dir, 'diff', ...DIFF_SAFE, '--no-renames', '--numstat', '-z', range, '--');
      const bytes = await this.#countBytes(dir, ['diff', ...DIFF_SAFE, '--no-color', '--no-renames', range, '--'], RANGE_BYTES_MAX);
      return parseRangeShape(raw, numstat, bytes);
    });
  }

  /** 범위 diff(화면 Diff 탭·병합 대기의 diff, `origin/<base>...<head>`, 통계 포함). 기준 clone 에서 부른다. `head` 는 SHA 만 받는다(옵션으로 읽히지 않게). */
  async rangeDiff(dir: string, base: string, head: string, maxChars: number): Promise<string> {
    if (!/^[0-9a-f]{7,40}$/.test(head)) {
      throw new Error(`SHA 가 아닙니다: ${head}`);
    }
    return truncate(await this.#run(dir, 'diff', ...DIFF_SAFE, '--stat', '-p', `origin/${base}...${head}`, '--'), maxChars);
  }

  /**
   * ref 의 폴더에 든 YAML(`.yml`·`.yaml`, 바로 아래만) — 워크플로 판정용. 200KB 넘는 파일은 건너뛴다.
   * ref 나 폴더가 없으면 빈 목록. YAML 이 100개(`MAX_REF_FILES`)를 넘거나 그 밖의 실패는 예외(「CI 가 있는지」 판정이 「있음」으로
   * 본다 — 정한 것 (al)): 일부만 돌려주면 읽지 않은 워크플로가 판정에서 빠져 CI 가 있는 PR 을 「CI 없음」으로 읽을 수 있다.
   */
  async filesAt(dir: string, ref: string, folder: string): Promise<{ path: string; text: string }[]> {
    this.verifyWorktree(dir);
    if ((await this.#execCode(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`])).code !== 0) {
      return []; // ref 가 없다(기준 브랜치를 아직 받지 않았다 등)
    }
    const found: { path: string; oid: string; size: number }[] = [];
    // `-l`: 크기를 함께 받아 큰 파일은 읽기 전에 거른다. 항목 = `<mode> <type> <oid> <size>\t<path>`
    for (const entry of (await this.#run(dir, 'ls-tree', '-z', '-l', ref, '--', `${folder.replace(/\/+$/, '')}/`)).split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) {
        continue;
      }
      const [, type, oid, size] = entry.slice(0, tab).split(/\s+/);
      const path = entry.slice(tab + 1);
      if (type === 'blob' && oid !== undefined && /\.ya?ml$/i.test(path)) {
        found.push({ path, oid, size: Number(size) });
      }
    }
    if (found.length > MAX_REF_FILES) {
      // 앞의 것만 읽고 「전부」인 것처럼 돌려주지 않는다 — 읽지 않은 워크플로가 이 PR 에서 도는 것일 수 있다
      throw new Error(`${folder} 의 YAML 이 ${found.length}개라 다 읽지 않습니다(상한 ${MAX_REF_FILES}개)`);
    }
    const out: { path: string; text: string }[] = [];
    for (const f of found) {
      if (f.size > MAX_REF_FILE_BYTES) {
        continue;
      }
      // cat-file 은 textconv·필터를 돌리지 않는다(저장소 설정이 정한 외부 프로그램이 실행되지 않게)
      out.push({ path: f.path, text: await this.#run(dir, 'cat-file', 'blob', f.oid) });
    }
    return out;
  }

  /** `paths` 중 ref 에 있는 것(파일·폴더, `paths` 순서). 실패하면 예외. */
  async pathsAt(dir: string, ref: string, paths: readonly string[]): Promise<string[]> {
    this.verifyWorktree(dir);
    if (paths.length === 0) {
      return []; // 경로 없이 부르면 ls-tree 가 맨 위 전체를 보여 준다
    }
    if ((await this.#execCode(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`])).code !== 0) {
      return [];
    }
    const found = new Set((await this.#run(dir, 'ls-tree', '-z', '--name-only', ref, '--', ...paths)).split('\0'));
    return paths.filter((p) => found.has(p));
  }

  /**
   * PR head 와 `origin/<base>` 를 합치면 충돌하는지(작업트리를 건드리지 않는다). null = 이 git 이 `merge-tree --write-tree`(2.38+)를 모르거나
   * 다른 까닭으로 판정하지 못함 — 부르는 쪽이 임시 작업트리(`checkTree`)로 본다.
   */
  async mergeTreeConflicts(dir: string, base: string): Promise<boolean | null> {
    this.verifyWorktree(dir);
    const r = await this.#execCode(dir, ['merge-tree', '--write-tree', '--name-only', 'HEAD', `origin/${base}`]);
    return r.code === 0 ? false : r.code === 1 ? true : null;
  }

  /**
   * 로컬 검사용 임시 작업트리(§2-3): PR head 에서 detached 로 만들고 `origin/<base>` 를 커밋 없이 합친다. PR 작업트리는 건드리지 않는다.
   * 자리는 `<세션 작업트리>__check`(같은 `__wt` 폴더 — 정한 것 (s)). `dispose` 가 지운다(실패·재시작으로 남은 것은 `cleanup` 이 함께 지운다).
   * `conflicted` 는 진짜 충돌(합치지 못한 경로가 남음)일 때만 참이다. 합치기가 다른 까닭(없는 `origin/<base>` 등)으로 실패하면
   * 임시 작업트리를 지우고 예외 — 충돌이 아닌 것을 「충돌」로 사람에게 넘기지 않는다.
   */
  checkTree(dir: string, base: string): Promise<CheckTree> {
    return this.#serial(queueKey(dir), async () => {
      this.verifyWorktree(dir);
      const root = queueKey(dir);
      const path = checkDir(dir);
      const remove = async (): Promise<void> => {
        await this.#run(root, 'worktree', 'remove', '--force', path).catch(() => undefined);
        rmSync(path, { recursive: true, force: true });
        await this.#run(root, 'worktree', 'prune').catch(() => undefined);
      };
      await remove();
      const head = (await this.#run(dir, 'rev-parse', 'HEAD')).trim();
      await this.#run(root, 'worktree', 'add', '--force', '--detach', '--quiet', path, head);
      let conflicted = false;
      try {
        const args = [
          '-c',
          'user.name=dev-agent',
          '-c',
          'user.email=dev-agent@localhost',
          'merge',
          '--no-commit',
          '--no-ff',
          '--quiet',
          `origin/${base}`,
        ];
        const merged = await this.#spawn(path, false, args);
        if (merged.code !== 0) {
          // 충돌은 종료 코드 1 + 합치지 못한 경로가 남는 것뿐이다. 없는 ref·잠금·디스크 같은 다른 실패도 1 로 끝나므로 경로를 함께 본다
          const unmerged = merged.code === 1 ? (await this.#run(path, 'diff', ...DIFF_SAFE, '--name-only', '--diff-filter=U')).trim() : '';
          if (unmerged === '') {
            throw new Error(`git ${redact(args).join(' ')} 실패(exit=${merged.code}): ${merged.err.trim()}`);
          }
          conflicted = true;
        }
      } catch (e) {
        await remove().catch(() => undefined); // 이미 차례 안이다 — `dispose` 를 부르면 스스로를 기다린다
        throw e;
      }
      return { dir: path, conflicted, dispose: () => this.#serial(queueKey(dir), remove) };
    });
  }

  /**
   * 컨벤션 브랜치 이름 `{유형}/{이슈 번호}`. 유형은 허용 접두어 중 하나여야 하고, 아니면 fix.
   * 보통 작업은 프로젝트의 개발 브랜치, hotfix 는 배포 브랜치에서 갈라진다(기준은 `IssueAgentService` 가 정한다). 예: `fix/12`, `hotfix/12`.
   */
  branchName(workType: string | null | undefined, issueNumber: number): string {
    const allowed = this.#issue.prefixes;
    let type = (workType ?? '').trim().toLowerCase();
    if (!allowed.includes(type)) {
      type = allowed.includes('fix') ? 'fix' : (allowed[0] ?? 'fix');
    }
    return `${type}/${issueNumber}`;
  }

  /** 푸시해도 되는 브랜치인지: 허용 접두어로 시작하고 main·master·develop 같은 기준 브랜치가 아니어야 한다. */
  isPushable(branch: string | null | undefined): boolean {
    if (branch == null || branch.trim() === '') {
      return false;
    }
    if (PROTECTED_BRANCHES.includes(branch.toLowerCase())) {
      return false;
    }
    return this.#issue.prefixes.some((p) => branch.startsWith(`${p}/`) && branch.length > p.length + 1);
  }

  // ---- 보안 확인 ----

  /**
   * 플랫폼이 만든 세션·참고 worktree 의 `.git` 파일이 기준 clone 의 `worktrees/<이름>` 을 가리키는지 확인한다.
   * 에이전트가 `.git` 을 디렉터리로 바꾸거나 다른 gitdir 로 돌리면(설정·훅·필터를 심으려는 시도) 예외로 막는다.
   * 기준 clone 처럼 worktree 디렉터리가 아닌 곳은 확인하지 않는다(에이전트가 편집하는 곳이 아니다).
   */
  verifyWorktree(dir: string): void {
    const base = baseOf(dir);
    if (base === null) {
      return;
    }
    const gitFile = join(dir, '.git');
    let isFile = false;
    try {
      isFile = lstatSync(gitFile).isFile(); // 링크를 따라가지 않는다
    } catch {
      isFile = false;
    }
    if (!isFile) {
      throw tampered(dir, '.git 이 파일이 아님');
    }
    let content: string;
    let adminDir: string;
    let insideBase: boolean;
    let pointsBack: boolean;
    try {
      content = readFileSync(gitFile, 'utf8').trim();
    } catch {
      throw tampered(dir, '확인 실패');
    }
    if (!content.startsWith('gitdir:') || content.includes('\n')) {
      throw tampered(dir, '.git 파일 형식');
    }
    // 경로를 글자로 비교하지 않는다: git 이 적은 경로와 플랫폼이 아는 경로는 같은 폴더여도 글자가 다를 수 있다
    // (Windows 의 짧은 이름·대소문자). `sameFile` 이 실제 경로와 파일 번호로 본다.
    try {
      const target = content.slice('gitdir:'.length).trim();
      adminDir = realPath(isAbsolute(target) ? target : resolve(dir, target));
      insideBase = sameFile(dirname(adminDir), join(base, '.git', 'worktrees'));
    } catch {
      throw tampered(dir, '확인 실패');
    }
    if (!insideBase) {
      throw tampered(dir, 'gitdir 이 기준 clone 의 worktrees 밖');
    }
    try {
      pointsBack = sameFile(dirname(readFileSync(join(adminDir, 'gitdir'), 'utf8').trim()), dir);
    } catch {
      throw tampered(dir, '확인 실패');
    }
    if (!pointsBack) {
      throw tampered(dir, 'gitdir 이 다른 worktree 의 것');
    }
  }

  // ---- 실행 ----

  /** 실행할 명령과 환경. `remote` 일 때만 인증 환경변수가 든다. */
  command(remote: boolean, args: readonly string[]): GitCommand {
    const env = cleanEnv();
    env.GIT_TERMINAL_PROMPT = '0';
    env.LC_ALL = 'C.UTF-8';
    delete env.GIT_EXTERNAL_DIFF;
    if (remote) {
      Object.assign(env, authEnv(this.#github));
    }
    return { cmd: ['git', ...HARDENING, ...args], env };
  }

  /** 로컬 명령(인증 없음). */
  /** 같은 열쇠(기준 clone 경로)의 작업을 걸린 순서대로 하나씩 돌린다. 앞 작업의 실패는 다음 작업에 번지지 않는다. */
  #serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.#queues.get(key) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(key, tail);
    void tail.then(() => {
      if (this.#queues.get(key) === tail) {
        this.#queues.delete(key); // 기다리는 작업이 없으면 비운다(저장소마다 쌓이지 않게)
      }
    });
    return result;
  }

  #run(cwd: string, ...args: string[]): Promise<string> {
    return this.#exec(cwd, false, args);
  }

  /** 원격 명령(clone·fetch·push·ls-remote): 인증 환경변수를 붙인다. */
  #runRemote(cwd: string, ...args: string[]): Promise<string> {
    return this.#exec(cwd, true, args);
  }

  async #exec(cwd: string, remote: boolean, args: readonly string[]): Promise<string> {
    const { code, out, err } = await this.#spawn(cwd, remote, args);
    if (code !== 0) {
      throw new Error(`git ${redact(args).join(' ')} 실패(exit=${code}): ${err.trim()}`);
    }
    return out;
  }

  /** 로컬 명령을 돌려 종료 코드와 출력을 돌려준다(0 이 아니어도 던지지 않는다 — 종료 코드가 답인 명령용). 실행 실패·상한은 예외. */
  #execCode(cwd: string, args: readonly string[]): Promise<{ code: number; out: string }> {
    return this.#spawn(cwd, false, args);
  }

  /**
   * 로컬 명령의 표준 출력 바이트 수만 센다(내용은 버린다). `max` 를 넘으면 그 자리에서 명령을 죽이고 null.
   * 실패(0 이 아닌 종료)·상한은 예외.
   */
  async #countBytes(cwd: string, args: readonly string[], max: number): Promise<number | null> {
    const { cmd, env } = this.command(false, args);
    let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
    try {
      child = Bun.spawn(cmd, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    } catch (e) {
      throw new Error(`git 실행 실패: ${(e as Error).message}`);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, this.#timeoutMs);
    try {
      const err = new Response(child.stderr).text();
      let bytes = 0;
      let over = false;
      for await (const chunk of child.stdout) {
        bytes += chunk.byteLength;
        if (bytes > max) {
          over = true;
          child.kill('SIGKILL');
          break;
        }
      }
      const code = await child.exited;
      const errText = await err;
      if (timedOut) {
        throw new Error(`git 타임아웃: ${redact(args).join(' ')}`);
      }
      if (over) {
        return null;
      }
      if (code !== 0) {
        throw new Error(`git ${redact(args).join(' ')} 실패(exit=${code}): ${errText.trim()}`);
      }
      return bytes;
    } finally {
      clearTimeout(timer);
    }
  }

  /** `input` 을 주면 표준 입력으로 넣는다(`patch-id` 처럼 입력을 읽는 명령). */
  async #spawn(
    cwd: string,
    remote: boolean,
    args: readonly string[],
    input: string | null = null,
  ): Promise<{ code: number; out: string; err: string }> {
    const { cmd, env } = this.command(remote, args);
    let child: Bun.Subprocess<'ignore' | Uint8Array, 'pipe', 'pipe'>;
    try {
      child = Bun.spawn(cmd, {
        cwd,
        env,
        stdin: input === null ? 'ignore' : new TextEncoder().encode(input),
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (e) {
      throw new Error(`git 실행 실패: ${(e as Error).message}`);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, this.#timeoutMs);
    try {
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (timedOut) {
        throw new Error(`git 타임아웃: ${redact(args).join(' ')}`);
      }
      return { code, out, err };
    } finally {
      clearTimeout(timer);
    }
  }
}

function requireNoDotSegments(value: string | null | undefined, what: string): void {
  if (value == null) {
    return;
  }
  for (const part of value.split(/[/\\]/)) {
    if (part === '.' || part === '..') {
      throw new Error(`${what}에 '.'·'..' 세그먼트는 쓸 수 없습니다: ${value}`);
    }
  }
}

/** 전체 SHA(40자, sha256 저장소면 64자)만 받는다 — 옵션·범위 표기로 읽히지 않게. */
function requireSha(value: string): void {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) {
    throw new Error(`전체 SHA 가 아닙니다: ${value.slice(0, 80)}`);
  }
}

function tampered(dir: string, why: string): Error {
  return new Error(`worktree 무결성 확인 실패(${why}): ${basename(dir)}`);
}

/** 세션(`<base>__wt/issue-N`)·참고(`<base>__ref/<branch>`) worktree 의 기준 clone. 그 밖은 null. */
function baseOf(dir: string): string | null {
  const parent = dirname(resolve(dir));
  const name = basename(parent);
  for (const suffix of ['__wt', '__ref']) {
    if (name.endsWith(suffix) && name.length > suffix.length) {
      return join(dirname(parent), name.slice(0, -suffix.length));
    }
  }
  return null;
}

/** 인증 정보가 든 주소(`https://user:pass@…`)는 오류 글·로그에 싣지 않는다. */
function redact(args: readonly string[]): string[] {
  return args.map((a) => (a.includes('@') && a.startsWith('http') ? '<url>' : a));
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... (생략)` : text;
}

/** 세션 작업트리의 로컬 검사용 임시 작업트리 자리(`<세션 작업트리>__check` — 같은 `__wt` 폴더라 기준 clone 이 같다). */
export function checkDir(sessionDir: string): string {
  return `${sessionDir}__check`;
}

/** worktree 작업의 `#serial` 열쇠: 그 기준 clone 경로(`repoDir` 과 같은 글자). worktree 가 아니면 그 경로 자체. */
function queueKey(dir: string): string {
  return baseOf(dir) ?? resolve(dir);
}

function orDefault(s: string | null | undefined, fallback: string): string {
  return s == null || s.trim() === '' ? fallback : s;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function mkdirs(dir: string, what: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    throw new Error(`${what}: ${dir}`);
  }
}
