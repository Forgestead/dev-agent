import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { githubConfig } from '../src/config/github.ts';
import { authEnv, DIFF_SAFE, GitRunner, MAX_REF_FILES } from '../src/issue/git-runner.ts';

/**
 * 인증 환경변수는 원격 명령에만, 모든 git 호출에 훅·fsmonitor 무력화, 커밋·푸시 전에 worktree 의 `.git` 파일 확인.
 * 실제 git 과 로컬 bare 저장소를 쓴다(네트워크 없음).
 */
const TOKEN = 'test-token-value-123'; // 시험용 가짜 값
const PREFIXES = ['feature', 'fix', 'refactor', 'doc', 'hotfix'];

let tmp: string;
let git: GitRunner;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dev-agent-git-')));
  git = runner();
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runner(prefixes: readonly string[] = PREFIXES): GitRunner {
  return new GitRunner({
    workDir: join(tmp, 'work'),
    issue: { gitUserName: 'bot', gitUserEmail: 'bot@x', prefixes },
    github: githubConfig(TOKEN, undefined),
  });
}

function sh(cwd: string, ...cmd: string[]): string {
  const p = Bun.spawnSync(cmd, { cwd, env: cleanEnv(), stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) {
    throw new Error(`${cmd.join(' ')} 실패: ${p.stderr.toString()}`);
  }
  return p.stdout.toString();
}

/** 커밋 하나가 든 bare 저장소(기본 브랜치 main)와 `release/1.0` 브랜치. */
function origin(): string {
  const bare = join(tmp, 'origin.git');
  sh(tmp, 'git', 'init', '-q', '--bare', '-b', 'main', bare);
  const seed = join(tmp, 'seed');
  sh(tmp, 'git', 'clone', '-q', bare, seed);
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  sh(seed, 'git', 'add', '-A');
  sh(seed, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'init');
  sh(seed, 'git', 'push', '-q', 'origin', 'HEAD:main', 'HEAD:release/1.0');
  return bare;
}

describe('git 인증 환경변수', () => {
  test('헤더를 GitHub 호스트로 한정한다(전역 http.extraheader 가 아니다)', () => {
    const env = authEnv(githubConfig(TOKEN, undefined));
    expect(Object.keys(env).sort()).toEqual(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']);
    expect(env.GIT_CONFIG_COUNT).toBe('1');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    const value = env.GIT_CONFIG_VALUE_0!;
    expect(value.startsWith('Authorization: Basic ')).toBe(true);
    expect(Buffer.from(value.slice('Authorization: Basic '.length), 'base64').toString('utf8')).toBe(`x-access-token:${TOKEN}`);
  });

  test('Enterprise 호스트를 따르고, 토큰이 없거나 https 가 아니면 비어 있다', () => {
    expect(authEnv(githubConfig(TOKEN, 'https://git.example.com/api/v3')).GIT_CONFIG_KEY_0).toBe(
      'http.https://git.example.com/.extraheader',
    );
    expect(authEnv(githubConfig('', undefined))).toEqual({});
    expect(authEnv(githubConfig('  ', undefined))).toEqual({});
    expect(authEnv(null)).toEqual({});
    expect(authEnv(githubConfig(TOKEN, 'http://git.example.invalid'))).toEqual({});
  });

  test('로컬 명령에는 인증 환경변수가 없고 원격 명령에만 있다', () => {
    const local = git.command(false, ['status', '--porcelain']);
    expect(local.env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(local.env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(local.env.GIT_CONFIG_VALUE_0).toBeUndefined();
    const remote = git.command(true, ['fetch', 'origin']);
    expect(remote.env.GIT_CONFIG_COUNT).toBe('1');
    expect(remote.env.GIT_CONFIG_KEY_0!.startsWith('http.')).toBe(true);
    expect(remote.env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  test('모든 호출에 훅·fsmonitor 를 끈다', () => {
    for (const remote of [false, true]) {
      const { cmd } = git.command(remote, ['add', '-A']);
      expect(cmd).toContain('core.hooksPath=/dev/null');
      expect(cmd).toContain('core.fsmonitor=false');
      expect(cmd).toContain('credential.helper=');
    }
    expect(DIFF_SAFE).toEqual(['--no-ext-diff', '--no-textconv']);
  });
});

describe('브랜치 규칙', () => {
  test('브랜치 이름은 {유형}/{이슈 번호}, 허용되지 않은 유형은 fix', () => {
    expect(git.branchName('fix', 12)).toBe('fix/12');
    expect(git.branchName('feature', 7)).toBe('feature/7');
    expect(git.branchName('hotfix', 12)).toBe('hotfix/12');
    expect(git.branchName(' Fix ', 12)).toBe('fix/12');
    expect(git.branchName('bogus', 12)).toBe('fix/12');
    expect(git.branchName(null, 12)).toBe('fix/12');
    expect(runner(['chore', 'doc']).branchName('bogus', 3)).toBe('chore/3');
  });

  test('푸시는 컨벤션 접두어 브랜치만, 기준 브랜치는 안 된다', () => {
    expect(git.isPushable('fix/12')).toBe(true);
    expect(git.isPushable('hotfix/12-ai')).toBe(true);
    for (const branch of ['main', 'Master', 'develop', 'fix/', 'fix', 'feature12', 'chore/1', '', ' ', null]) {
      expect(git.isPushable(branch)).toBe(false);
    }
  });

  test('허용되지 않은 브랜치로는 커밋·푸시하지 않는다', async () => {
    await expect(git.commitAndPush(tmp, 'main', 'fix: x')).rejects.toThrow('허용되지 않은 브랜치 이름');
  });
});

describe('경로', () => {
  test('세션·참고 worktree 의 위치', () => {
    const base = join(tmp, 'work', 'own__repo');
    expect(git.repoDir('own/repo')).toBe(base);
    expect(git.sessionDir('own/repo', 12)).toBe(join(`${base}__wt`, 'issue-12'));
    expect(git.referenceDir('own/repo', 'release/1.0')).toBe(join(`${base}__ref`, 'release_1.0'));
  });

  test('경로의 . 과 .. 조각을 거부한다', () => {
    expect(() => git.repoDir('../escape')).toThrow();
    expect(() => git.repoDir('own/..')).toThrow();
    expect(() => git.referenceDir('own/repo', '..')).toThrow();
    expect(() => git.referenceDir('own/repo', 'a/../b')).toThrow();
    expect(() => git.referenceDir('own/repo', '.')).toThrow();
    expect(() => git.referenceDir('own/repo', 'a\\..\\b')).toThrow();
  });
});

/** 실제 git 을 여러 번 부르는 시험의 상한 — Windows 실행기에서는 git 호출마다 1초 안팎이라 기본 상한(5초)을 넘긴다(CI 실측). */
const REAL_GIT_MS = 60_000;

describe('실제 git 으로', () => {
  test(
    '준비 → 변경 확인 → 커밋·푸시 → 정리',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      expect(dir).toBe(git.sessionDir('own/repo', 12));
      expect(await git.hasChanges(dir)).toBe(false);

      writeFileSync(join(dir, 'a.txt'), 'changed\n');
      writeFileSync(join(dir, '새 파일.txt'), 'new\n');
      expect(await git.hasChanges(dir)).toBe(true);
      // 한글·공백이 든 이름도 실제 이름 그대로 나온다(바꿔 적은 글자가 아니다)
      expect((await git.changedFiles(dir)).sort()).toEqual(['a.txt', '새 파일.txt']);
      // 새 파일도 통계·diff 에 보인다
      expect(await git.diffStat(dir)).toContain('2 files changed');
      expect(await git.diff(dir, 100_000)).toContain('+changed');
      expect(await git.diff(dir, 10)).toEndWith('\n... (생략)');

      expect(await git.remoteBranchExists(dir, 'fix/12')).toBe(false);
      const sha = await git.commitAndPush(dir, 'fix/12', 'fix: 제목');
      expect(sha).toMatch(/^[0-9a-f]{40}$/); // 병합 API 의 sha 로 보낸다
      expect(await git.remoteBranchExists(dir, 'fix/12')).toBe(true);
      expect(sh(tmp, 'git', '--git-dir', bare, 'log', '-1', '--format=%an <%ae> %s', 'fix/12').trim()).toBe('bot <bot@x> fix: 제목');
      expect(await git.show(dir, sha, 100_000)).toContain(`commit ${sha.slice(0, 7)} fix: 제목`);

      await git.cleanup('own/repo', 12);
      expect(existsSync(dir)).toBe(false);
      // 다시 준비하면 기본 브랜치의 깨끗한 작업트리다
      const again = await git.prepare('own/repo', bare, 'main', 12);
      expect(await git.hasChanges(again)).toBe(false);
    },
    REAL_GIT_MS,
  );

  test(
    '원격 브랜치 확인은 이름 전체로 본다 — 뒤쪽만 같은 브랜치(wip/fix/12)를 fix/12 로 읽지 않는다',
    async () => {
      const bare = origin();
      const seed = join(tmp, 'seed');
      sh(seed, 'git', 'push', '-q', 'origin', 'HEAD:refs/heads/wip/fix/12', 'HEAD:refs/heads/refs/heads/fix/12');
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      expect(await git.remoteBranchExists(dir, 'fix/12')).toBe(false);
      expect(await git.remoteBranchExists(dir, 'wip/fix/12')).toBe(true);
      expect(await git.remoteBranchExists(dir, 'release/1.0')).toBe(true);
      expect(await git.remoteBranchExists(dir, '1.0')).toBe(false);
      // 원격에 직접 만든다 — 여기서 `push HEAD:refs/heads/fix/12` 는 git 이 위의 `refs/heads/refs/heads/fix/12` 로 풀어 버린다
      sh(bare, 'git', 'update-ref', 'refs/heads/fix/12', sh(bare, 'git', 'rev-parse', 'refs/heads/main').trim());
      expect(await git.remoteBranchExists(dir, 'fix/12')).toBe(true);
    },
    REAL_GIT_MS,
  );

  test(
    '푸시가 실패하면 커밋을 풀어 변경을 작업트리에 돌려놓는다 — 다시 시도할 수 있다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      const base = sh(dir, 'git', 'rev-parse', 'HEAD').trim();
      writeFileSync(join(dir, 'a.txt'), 'changed\n');
      writeFileSync(join(dir, 'new.txt'), 'new\n');

      // 원격 주소를 없는 곳으로 돌려 푸시만 실패하게 한다(커밋까지는 된다)
      sh(dir, 'git', 'remote', 'set-url', 'origin', join(tmp, 'gone.git'));
      await expect(git.commitAndPush(dir, 'fix/12', 'fix: 제목')).rejects.toThrow();
      expect(sh(dir, 'git', 'rev-parse', 'HEAD').trim()).toBe(base); // 커밋이 남지 않았다
      expect(await git.hasChanges(dir)).toBe(true);
      expect((await git.changedFiles(dir)).sort()).toEqual(['a.txt', 'new.txt']);
      expect(await git.diff(dir, 100_000)).toContain('+changed');

      sh(dir, 'git', 'remote', 'set-url', 'origin', bare);
      const sha = await git.commitAndPush(dir, 'fix/12', 'fix: 제목');
      expect(sh(tmp, 'git', '--git-dir', bare, 'log', '-1', '--format=%H %s', 'fix/12').trim()).toBe(`${sha} fix: 제목`);
      expect(sh(tmp, 'git', '--git-dir', bare, 'show', '--stat', '--format=', 'fix/12')).toContain('new.txt');
    },
    REAL_GIT_MS,
  );

  test(
    '바뀐 파일: 이름을 바꾼 것은 새 이름만',
    async () => {
      const dir = await git.prepare('own/repo', origin(), 'main', 12);
      sh(dir, 'git', 'mv', 'a.txt', '옮긴 것.txt');
      writeFileSync(join(dir, 'b.txt'), 'b\n');
      expect((await git.changedFiles(dir)).sort()).toEqual(['b.txt', '옮긴 것.txt']);
    },
    REAL_GIT_MS,
  );

  test(
    '변경 버리기',
    async () => {
      const dir = await git.prepare('own/repo', origin(), 'main', 3);
      writeFileSync(join(dir, 'a.txt'), 'changed\n');
      writeFileSync(join(dir, 'b.txt'), 'new\n');
      await git.discard(dir);
      expect(await git.hasChanges(dir)).toBe(false);
      expect(existsSync(join(dir, 'b.txt'))).toBe(false);
    },
    REAL_GIT_MS,
  );

  test(
    '참고 저장소: 브랜치의 worktree 를 만들고, 변경을 찾아 되돌린다',
    async () => {
      const bare = origin();
      const dir = await git.prepareReference('own/ref', bare, 'release/1.0');
      expect(dir).toBe(git.referenceDir('own/ref', 'release/1.0'));
      expect(await git.referenceChanges(dir)).toBe('');
      writeFileSync(join(dir, 'a.txt'), 'tampered\n');
      writeFileSync(join(dir, 'extra.txt'), 'x\n');
      expect(await git.referenceChanges(dir)).toContain('a.txt');
      await git.resetReference(dir);
      expect(await git.referenceChanges(dir)).toBe('');
      // 다시 준비해도 같은 자리를 쓴다
      writeFileSync(join(dir, 'extra.txt'), 'x\n');
      expect(await git.prepareReference('own/ref', bare, 'release/1.0')).toBe(dir);
      expect(existsSync(join(dir, 'extra.txt'))).toBe(false);
    },
    REAL_GIT_MS,
  );

  test(
    '같은 저장소를 함께 준비해도 겹치지 않는다(이슈 세션 여럿·질의가 기준 clone 을 함께 쓴다)',
    async () => {
      const bare = origin();
      // 처음 준비: 겹치면 clone 이 같은 폴더에 두 번 돌아 뒤의 것이 실패한다
      const dirs = await Promise.all([
        git.prepare('own/repo', bare, 'main', 1),
        git.prepare('own/repo', bare, 'main', 2),
        git.prepareReference('own/repo', bare, 'main'),
        git.prepareReference('own/repo', bare, 'release/1.0'),
      ]);
      expect(dirs).toEqual([
        git.sessionDir('own/repo', 1),
        git.sessionDir('own/repo', 2),
        git.referenceDir('own/repo', 'main'),
        git.referenceDir('own/repo', 'release/1.0'),
      ]);
      for (const d of dirs) {
        expect(existsSync(join(d, 'a.txt'))).toBe(true);
      }
      // 다시 준비·정리·참고 확인이 섞여도 worktree 목록과 작업트리가 깨지지 않는다
      await Promise.all([
        git.prepare('own/repo', bare, 'main', 1),
        git.cleanup('own/repo', 2),
        git.prepareReference('own/repo', bare, 'main'),
        git.referenceChanges(dirs[2]!),
        git.resetReference(dirs[3]!),
        git.prepareReference('own/repo', bare, 'release/1.0'),
      ]);
      expect(existsSync(dirs[1]!)).toBe(false);
      expect(await git.hasChanges(dirs[0]!)).toBe(false);
      expect(await git.referenceChanges(dirs[2]!)).toBe('');
      // git 을 열 번 남짓 차례로 돌려 기본 상한(5초)에 닿는다(macOS 실측 5.06초)
    },
    REAL_GIT_MS,
  );

  test(
    '저장소의 훅이 커밋·푸시에서 실행되지 않는다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      const marker = join(tmp, 'hook-ran');
      const script = `#!/bin/sh\ntouch "${marker.replaceAll('\\', '/')}"\n`;
      const hooks = join(git.repoDir('own/repo'), '.git', 'hooks');
      mkdirSync(hooks, { recursive: true });
      for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
        writeFileSync(join(hooks, hook), script);
        chmodSync(join(hooks, hook), 0o755);
      }
      writeFileSync(join(dir, 'a.txt'), 'changed\n');
      await git.commitAndPush(dir, 'fix/12', 'fix: x');
      expect(existsSync(marker)).toBe(false);
      expect(sh(tmp, 'git', '--git-dir', bare, 'branch', '--list', 'fix/12').trim()).not.toBe('');
    },
    REAL_GIT_MS,
  );

  test(
    '손대지 않은 worktree 는 확인을 통과한다',
    async () => {
      const dir = await git.prepare('own/repo', origin(), 'main', 12);
      expect(() => git.verifyWorktree(dir)).not.toThrow();
      // worktree 가 아닌 곳(기준 clone)은 확인하지 않는다
      expect(() => git.verifyWorktree(git.repoDir('own/repo'))).not.toThrow();
    },
    REAL_GIT_MS,
  );

  test(
    '.git 파일이 다른 곳을 가리키면 커밋·조회를 거부한다',
    async () => {
      const dir = await git.prepare('own/repo', origin(), 'main', 12);
      const evil = join(tmp, 'evil-gitdir');
      mkdirSync(evil);
      writeFileSync(join(dir, '.git'), `gitdir: ${evil.replaceAll('\\', '/')}\n`);
      await expect(git.commitAndPush(dir, 'fix/12', 'fix: x')).rejects.toThrow('worktree');
      await expect(git.hasChanges(dir)).rejects.toThrow('worktree');
      await expect(git.diff(dir, 1000)).rejects.toThrow('worktree');
    },
    REAL_GIT_MS,
  );

  test(
    '.git 파일이 다른 worktree 의 것을 가리키면 거부한다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      await git.prepare('own/repo', bare, 'main', 13);
      const other = join(git.repoDir('own/repo'), '.git', 'worktrees', 'issue-13');
      writeFileSync(join(dir, '.git'), `gitdir: ${other.replaceAll('\\', '/')}\n`);
      expect(() => git.verifyWorktree(dir)).toThrow('다른 worktree');
    },
    REAL_GIT_MS,
  );

  test(
    '.git 이 디렉터리로 바뀌면 거부한다',
    async () => {
      const dir = await git.prepare('own/repo', origin(), 'main', 12);
      rmSync(join(dir, '.git'));
      mkdirSync(join(dir, '.git'));
      expect(() => git.verifyWorktree(dir)).toThrow('.git 이 파일이 아님');
    },
    REAL_GIT_MS,
  );

  test(
    '실패한 명령의 오류 글에 인증 정보가 든 주소를 싣지 않는다',
    async () => {
      const error = await git.prepare('own/none', 'https://user:secret@127.0.0.1:1/none.git', 'main', 1).then(
        () => null,
        (e: Error) => e,
      );
      expect(error).not.toBeNull();
      expect(error!.message).toContain('<url>');
      expect(error!.message).not.toContain('secret');
    },
    REAL_GIT_MS,
  );

  test(
    '뒤따르는 커밋: 같은 브랜치에 더해 푸시하고 전체 SHA, 실패하면 커밋을 푼다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'a.txt'), 'v1\n');
      const first = await git.commitAndPush(dir, 'fix/12', 'fix: 처음');
      writeFileSync(join(dir, 'a.txt'), 'v2\n');
      const second = await git.commitAndPushFollowUp(dir, 'fix/12', 'fix: CI 실패 수정 (#12, 1회차)');
      expect(second).toMatch(/^[0-9a-f]{40}$/);
      expect(sh(tmp, 'git', '--git-dir', bare, 'rev-parse', 'fix/12').trim()).toBe(second);
      expect(sh(tmp, 'git', '--git-dir', bare, 'rev-parse', 'fix/12~1').trim()).toBe(first);
      expect(await git.headSha(dir)).toBe(second);

      sh(dir, 'git', 'remote', 'set-url', 'origin', join(tmp, 'gone.git'));
      writeFileSync(join(dir, 'a.txt'), 'v3\n');
      await expect(git.commitAndPushFollowUp(dir, 'fix/12', 'fix: 또')).rejects.toThrow();
      expect(await git.headSha(dir)).toBe(second); // 커밋이 남지 않았다
      expect(await git.hasChanges(dir)).toBe(true);
      await expect(git.commitAndPushFollowUp(dir, 'main', 'x')).rejects.toThrow('허용되지 않은 브랜치');
    },
    REAL_GIT_MS,
  );

  test(
    '원격과 맞추기: 앞서간 원격은 ff, 안 올린 변경이 있으면 실패, hard 면 버리고 맞춘다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'a.txt'), 'v1\n');
      await git.commitAndPush(dir, 'fix/12', 'fix: 처음');
      // 다른 사람이 같은 브랜치에 커밋을 올렸다
      const other = join(tmp, 'other');
      sh(tmp, 'git', 'clone', '-q', '-b', 'fix/12', bare, other);
      writeFileSync(join(other, 'b.txt'), 'b\n');
      sh(other, 'git', 'add', '-A');
      sh(other, 'git', '-c', 'user.name=o', '-c', 'user.email=o@x', 'commit', '-q', '-m', 'other');
      sh(other, 'git', 'push', '-q', 'origin', 'fix/12');
      const remoteHead = sh(other, 'git', 'rev-parse', 'HEAD').trim();

      expect(await git.syncToRemote(dir, 'fix/12', false)).toEqual({ result: 'ff', local: [] });
      expect(await git.headSha(dir)).toBe(remoteHead);

      writeFileSync(join(dir, 'a.txt'), 'local only\n');
      expect(await git.syncToRemote(dir, 'fix/12', false)).toEqual({ result: 'failed', local: ['a.txt'] });
      expect(await git.headSha(dir)).toBe(remoteHead);
      expect(await git.syncToRemote(dir, 'fix/12', true)).toEqual({ result: 'reset', local: ['a.txt'] });
      expect(await git.hasChanges(dir)).toBe(false);
      expect(await git.headSha(dir)).toBe(remoteHead);

      // 올리지 않은 커밋도 「안 올린 변경」이다
      writeFileSync(join(dir, 'c.txt'), 'c\n');
      sh(dir, 'git', 'add', '-A');
      sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'local');
      expect(await git.syncToRemote(dir, 'fix/12', false)).toEqual({ result: 'failed', local: ['(올리지 않은 커밋)'] });
      expect(await git.syncToRemote(dir, 'fix/12', true)).toEqual({ result: 'reset', local: ['(올리지 않은 커밋)'] });
      expect(await git.headSha(dir)).toBe(remoteHead);
      expect(existsSync(join(dir, 'c.txt'))).toBe(false);
    },
    REAL_GIT_MS,
  );

  test(
    '원격과 맞추기 전 낯선 커밋 확인: 원격 머리가 아는 SHA 가 아니면 작업트리를 건드리지 않는다(N8)',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'a.txt'), 'v1\n');
      const mine = await git.commitAndPush(dir, 'fix/12', 'fix: 처음');
      const other = join(tmp, 'other');
      sh(tmp, 'git', 'clone', '-q', '-b', 'fix/12', bare, other);
      writeFileSync(join(other, 'b.txt'), 'b\n');
      sh(other, 'git', 'add', '-A');
      sh(other, 'git', '-c', 'user.name=o', '-c', 'user.email=o@x', 'commit', '-q', '-m', 'other');
      sh(other, 'git', 'push', '-q', 'origin', 'fix/12');
      const remoteHead = sh(other, 'git', 'rev-parse', 'HEAD').trim();

      writeFileSync(join(dir, 'a.txt'), 'local only\n');
      expect(await git.syncToRemote(dir, 'fix/12', true, [mine])).toEqual({ result: 'foreign', local: ['a.txt'], remote: remoteHead });
      expect(await git.headSha(dir)).toBe(mine);
      expect(await git.hasChanges(dir)).toBe(true); // 안 올린 변경을 버리지 않았다
      // 아는 SHA 면 평소대로 맞춘다
      expect(await git.syncToRemote(dir, 'fix/12', true, [mine, remoteHead])).toEqual({ result: 'reset', local: ['a.txt'] });
      expect(await git.headSha(dir)).toBe(remoteHead);
    },
    REAL_GIT_MS,
  );

  test(
    'PR 브랜치에서 작업트리 다시 만들기 · 범위 diff · 바뀐 파일',
    async () => {
      const bare = origin();
      let dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'c.txt'), 'c\n');
      const sha = await git.commitAndPush(dir, 'fix/12', 'fix: c 더하기');
      await git.cleanup('own/repo', 12);

      dir = await git.prepareFromBranch('own/repo', bare, 'fix/12', 12);
      expect(dir).toBe(git.sessionDir('own/repo', 12));
      expect(await git.headSha(dir)).toBe(sha);
      expect(sh(dir, 'git', 'branch', '--show-current').trim()).toBe('fix/12');
      expect(await git.changedSince(dir, 'main')).toEqual(['c.txt']);
      const range = await git.rangeDiff(git.repoDir('own/repo'), 'main', sha, 100_000);
      expect(range).toContain('c.txt');
      expect(range).toContain('+c');
      expect(await git.rangeDiff(git.repoDir('own/repo'), 'main', sha, 10)).toEndWith('\n... (생략)');
      await expect(git.rangeDiff(git.repoDir('own/repo'), 'main', 'not-a-sha', 100)).rejects.toThrow('SHA 가 아닙니다');
      await expect(git.rangeDiff(git.repoDir('own/repo'), 'main', '--output=x', 100)).rejects.toThrow('SHA 가 아닙니다');
      // 작업트리가 남아 있어도 다시 만든다(뒤따르는 커밋을 이어 갈 수 있다)
      writeFileSync(join(dir, 'd.txt'), 'd\n');
      dir = await git.prepareFromBranch('own/repo', bare, 'fix/12', 12);
      expect(await git.hasChanges(dir)).toBe(false);
      writeFileSync(join(dir, 'd.txt'), 'd\n');
      const next = await git.commitAndPushFollowUp(dir, 'fix/12', 'fix: d 더하기');
      expect(sh(tmp, 'git', '--git-dir', bare, 'rev-parse', 'fix/12~1').trim()).toBe(sha);
      expect(sh(tmp, 'git', '--git-dir', bare, 'rev-parse', 'fix/12').trim()).toBe(next);
    },
    REAL_GIT_MS,
  );

  test(
    '파일 읽기: 폴더의 YAML 과 있는 경로만',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
      writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: pull_request\n');
      writeFileSync(join(dir, '.github', 'workflows', 'release.yaml'), 'on: push\n');
      writeFileSync(join(dir, '.github', 'workflows', 'notes.txt'), 'x\n');
      writeFileSync(join(dir, '.github', 'workflows', 'big.yml'), `# ${'x'.repeat(210 * 1024)}\n`);
      writeFileSync(join(dir, 'Jenkinsfile'), 'pipeline {}\n');
      await git.commitAndPush(dir, 'fix/12', 'ci: 워크플로');
      expect(await git.filesAt(dir, 'HEAD', '.github/workflows')).toEqual([
        { path: '.github/workflows/ci.yml', text: 'on: pull_request\n' },
        { path: '.github/workflows/release.yaml', text: 'on: push\n' },
      ]); // 200KB 를 넘는 것(big.yml)·YAML 이 아닌 것은 건너뛴다
      expect(await git.filesAt(dir, 'origin/main', '.github/workflows')).toEqual([]); // 폴더가 없다
      expect(await git.filesAt(dir, 'origin/none', '.github/workflows')).toEqual([]); // ref 가 없다
      expect(await git.pathsAt(dir, 'HEAD', ['Jenkinsfile', '.travis.yml', '.github'])).toEqual(['Jenkinsfile', '.github']);
      expect(await git.pathsAt(dir, 'origin/main', ['Jenkinsfile'])).toEqual([]);
      expect(await git.pathsAt(dir, 'HEAD', [])).toEqual([]);
    },
    REAL_GIT_MS,
  );

  test(
    '파일 읽기: YAML 이 많아도 상한까지는 전부 읽고, 넘으면 앞의 것만 주지 않고 실패한다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      const folder = join(dir, '.github', 'workflows');
      mkdirSync(folder, { recursive: true });
      const name = (i: number) => `w${String(i).padStart(3, '0')}.yml`;
      // 이름순 맨 뒤의 것만 PR 에서 돈다 — 앞 20개만 읽던 때에는 빠졌다
      for (let i = 0; i < 25; i++) {
        writeFileSync(join(folder, name(i)), i === 24 ? 'on: pull_request\n' : 'on: workflow_dispatch\n');
      }
      await git.commitAndPush(dir, 'fix/12', 'ci: 워크플로 25개');
      const files = await git.filesAt(dir, 'HEAD', '.github/workflows');
      expect(files).toHaveLength(25);
      expect(files[24]).toEqual({ path: `.github/workflows/${name(24)}`, text: 'on: pull_request\n' });

      // 상한을 넘으면 읽지 않고 실패한다(부르는 쪽이 「CI 있음」으로 본다). YAML 이 아닌 것은 세지 않는다
      for (let i = 25; i <= MAX_REF_FILES; i++) {
        writeFileSync(join(folder, name(i)), 'on: workflow_dispatch\n');
      }
      writeFileSync(join(folder, 'README.md'), 'x\n');
      await git.commitAndPushFollowUp(dir, 'fix/12', 'ci: 더 많이');
      await expect(git.filesAt(dir, 'HEAD', '.github/workflows')).rejects.toThrow(`YAML 이 ${MAX_REF_FILES + 1}개라 다 읽지 않습니다`);
    },
    REAL_GIT_MS,
  );

  test(
    '임시 검사 작업트리: PR head 에 기준 브랜치를 합쳐 두고, 충돌을 알리고, 지운다',
    async () => {
      const bare = origin();
      const seed = join(tmp, 'seed');
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'a.txt'), 'pr\n');
      await git.commitAndPush(dir, 'fix/12', 'fix: a');

      // 아직 main 이 그대로면 충돌이 없다
      const [major, minor] = (/(\d+)\.(\d+)/.exec(sh(tmp, 'git', '--version')) ?? ['', '0', '0']).slice(1).map(Number);
      const mergeTree = major! > 2 || (major === 2 && minor! >= 38); // merge-tree --write-tree 는 git 2.38 부터
      expect(await git.mergeTreeConflicts(dir, 'main')).toBe(mergeTree ? false : null);
      const clean = await git.checkTree(dir, 'main');
      expect(clean.conflicted).toBe(false);
      await clean.dispose();

      // main 이 앞서 나간다(a.txt 를 바꿈)
      writeFileSync(join(seed, 'a.txt'), 'main\n');
      writeFileSync(join(seed, 'm.txt'), 'm\n');
      sh(seed, 'git', 'add', '-A');
      sh(seed, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'main 앞서감');
      sh(seed, 'git', 'push', '-q', 'origin', 'HEAD:main');
      sh(dir, 'git', 'fetch', '-q', 'origin');

      expect(await git.mergeTreeConflicts(dir, 'main')).toBe(mergeTree ? true : null);
      const t = await git.checkTree(dir, 'main');
      expect(t.dir).toBe(`${dir}__check`);
      expect(t.conflicted).toBe(true);
      expect(existsSync(join(t.dir, 'm.txt'))).toBe(true); // 기준 브랜치를 합쳐 둔 상태
      expect(await git.hasChanges(dir)).toBe(false); // PR 작업트리는 건드리지 않는다
      expect(existsSync(join(dir, 'm.txt'))).toBe(false);
      await t.dispose();
      expect(existsSync(t.dir)).toBe(false);

      // 충돌이 아닌 실패(받지 않은 기준 브랜치)는 충돌로 읽지 않고 던진다 — 임시 작업트리는 남기지 않는다
      await expect(git.checkTree(dir, 'no-such-base')).rejects.toThrow(/git .*merge .*origin\/no-such-base 실패\(exit=1\)/);
      expect(existsSync(t.dir)).toBe(false);
      expect(sh(git.repoDir('own/repo'), 'git', 'worktree', 'list')).not.toContain('__check');
      expect(await git.hasChanges(dir)).toBe(false);

      // 남은 임시 작업트리는 정리가 함께 지운다
      const again = await git.checkTree(dir, 'main');
      expect(existsSync(again.dir)).toBe(true);
      await git.cleanup('own/repo', 12);
      expect(existsSync(again.dir)).toBe(false);
      expect(existsSync(dir)).toBe(false);
    },
    REAL_GIT_MS,
  );

  test(
    '기준 브랜치 받기: 원격에서 앞서간 base 를 받아야 검사 작업트리·파일 읽기가 새 base 를 본다(N6)',
    async () => {
      const bare = origin();
      const seed = join(tmp, 'seed');
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'c.txt'), 'c\n');
      await git.commitAndPush(dir, 'fix/12', 'fix: c');

      // 원격 main 이 앞서 나간다 — 아직 받지 않았다
      mkdirSync(join(seed, '.github', 'workflows'), { recursive: true });
      writeFileSync(join(seed, '.github', 'workflows', 'label.yml'), 'on: pull_request_target\n');
      sh(seed, 'git', 'add', '-A');
      sh(seed, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'main 앞서감');
      sh(seed, 'git', 'push', '-q', 'origin', 'HEAD:main');
      const stale = await git.checkTree(dir, 'main');
      expect(existsSync(join(stale.dir, '.github', 'workflows', 'label.yml'))).toBe(false);
      await stale.dispose();
      expect(await git.filesAt(dir, 'origin/main', '.github/workflows')).toEqual([]);

      await git.fetchBase(dir, 'main');
      expect(await git.filesAt(dir, 'origin/main', '.github/workflows')).toEqual([
        { path: '.github/workflows/label.yml', text: 'on: pull_request_target\n' },
      ]);
      const fresh = await git.checkTree(dir, 'main');
      expect(existsSync(join(fresh.dir, '.github', 'workflows', 'label.yml'))).toBe(true);
      await fresh.dispose();
      // 경로를 바꾸는 조각·없는 브랜치는 실패
      await expect(git.fetchBase(dir, 'a/../b')).rejects.toThrow();
      await expect(git.fetchBase(dir, 'nope')).rejects.toThrow();
    },
    REAL_GIT_MS,
  );

  test(
    'PR 리뷰의 범위: merge-base · 이름 바꾸기를 찾지 않는 파일 목록 · 크기 · patch-id',
    async () => {
      const bare = origin();
      const seed = join(tmp, 'seed');
      // 기준에 CLAUDE.md 와 코드 파일을 둔다
      writeFileSync(join(seed, 'CLAUDE.md'), '# 규칙\n- 로그에 토큰을 쓰지 않는다\n');
      writeFileSync(join(seed, 'stats.js'), 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n');
      sh(seed, 'git', 'add', '-A');
      sh(seed, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', '기준');
      sh(seed, 'git', 'push', '-q', 'origin', 'HEAD:main');
      const base = sh(seed, 'git', 'rev-parse', 'HEAD').trim();

      const dir = await git.prepare('own/repo', bare, 'main', 12);
      // 변경이 없으면 빈 범위
      expect(await git.mergeBase(dir, 'origin/main')).toBe(base);
      expect(await git.changedSinceNoRenames(dir, base)).toEqual([]);
      expect(await git.rangeStat(dir, base)).toBe(0);
      expect(await git.patchId(dir, base)).toBeNull();

      // PR: CLAUDE.md 를 다른 이름으로 옮기고, 코드 두 줄을 더하고, 한글 이름 파일을 더한다
      sh(dir, 'git', 'mv', 'CLAUDE.md', 'docs-old.md');
      writeFileSync(
        join(dir, 'stats.js'),
        'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\nexport const mean = (xs) => sum(xs) / xs.length;\n// 평균\n',
      );
      writeFileSync(join(dir, '설명.md'), '한 줄\n');
      const head = await git.commitAndPush(dir, 'fix/12', 'fix: 평균 더하기');

      // 원격 main 이 앞서 나가도 merge-base 는 갈라진 자리 그대로다
      writeFileSync(join(seed, 'later.txt'), 'later\n');
      sh(seed, 'git', 'add', '-A');
      sh(seed, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'main 앞서감');
      sh(seed, 'git', 'push', '-q', 'origin', 'HEAD:main');
      await git.fetchBase(dir, 'main');
      expect(sh(dir, 'git', 'rev-parse', 'origin/main').trim()).not.toBe(base);
      expect(await git.mergeBase(dir, 'origin/main')).toBe(base);

      // 이름 바꾸기를 찾지 않는다: 옛 이름(CLAUDE.md)이 목록에 남는다. 보통 목록(changedSince)은 새 이름만 준다
      expect((await git.changedSinceNoRenames(dir, base)).sort()).toEqual(['CLAUDE.md', 'docs-old.md', 'stats.js', '설명.md'].sort());
      expect((await git.changedSince(dir, 'main')).sort()).toEqual(['docs-old.md', 'stats.js', '설명.md'].sort());
      // 크기: 더한 줄 + 지운 줄(이름만 바뀐 파일은 0) — stats.js +2, 설명.md +1
      expect(await git.rangeStat(dir, base)).toBe(3);
      const id = await git.patchId(dir, base);
      expect(id).toMatch(/^[0-9a-f]{40}$/);
      expect(await git.patchId(dir, base)).toBe(id);
      expect(id).not.toBe(head);

      // SHA 가 아닌 기준·옵션으로 읽힐 ref 는 받지 않는다
      await expect(git.changedSinceNoRenames(dir, 'main')).rejects.toThrow('전체 SHA 가 아닙니다');
      await expect(git.rangeStat(dir, '--output=x')).rejects.toThrow('전체 SHA 가 아닙니다');
      await expect(git.patchId(dir, base.slice(0, 12))).rejects.toThrow('전체 SHA 가 아닙니다');
      await expect(git.mergeBase(dir, '--all')).rejects.toThrow('ref 가 아닙니다');
      await expect(git.mergeBase(dir, 'origin/nope')).rejects.toThrow();
    },
    REAL_GIT_MS,
  );

  test(
    '뒤따르는 커밋을 나눠서(C7): 커밋만 → 푸시. 푸시가 실패하면(올릴 수 없는 브랜치 포함) 커밋을 푼다',
    async () => {
      const bare = origin();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      writeFileSync(join(dir, 'a.txt'), 'v1\n');
      const first = await git.commitAndPush(dir, 'fix/12', 'fix: 처음');
      writeFileSync(join(dir, 'a.txt'), 'v2\n');
      const sha = await git.commitFollowUp(dir, 'fix: CI 실패 수정 (#12, 1회차)');
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      expect(await git.headSha(dir)).toBe(sha);
      expect(sh(tmp, 'git', '--git-dir', bare, 'rev-parse', 'fix/12').trim()).toBe(first); // 아직 올리지 않았다
      await git.pushFollowUp(dir, 'fix/12');
      expect(sh(tmp, 'git', '--git-dir', bare, 'rev-parse', 'fix/12').trim()).toBe(sha);

      writeFileSync(join(dir, 'a.txt'), 'v3\n');
      await git.commitFollowUp(dir, 'fix: 또');
      await expect(git.pushFollowUp(dir, 'main')).rejects.toThrow('허용되지 않은 브랜치');
      expect(await git.headSha(dir)).toBe(sha);
      expect(await git.hasChanges(dir)).toBe(true);
      // 올릴 수 없는 브랜치면 한 번에 하는 쪽은 커밋도 만들지 않는다
      await expect(git.commitAndPushFollowUp(dir, 'main', 'x')).rejects.toThrow('허용되지 않은 브랜치');
      expect(await git.headSha(dir)).toBe(sha);
    },
    REAL_GIT_MS,
  );

  test(
    '범위 모양: 모드 변경·링크·서브모듈·이진·줄 수와 diff 바이트(2MB 를 넘으면 null)',
    async () => {
      const bare = origin();
      const base = sh(join(tmp, 'seed'), 'git', 'rev-parse', 'HEAD').trim();
      const dir = await git.prepare('own/repo', bare, 'main', 12);
      expect(await git.rangeShape(dir, base)).toEqual({ files: [], bytes: 0 });

      writeFileSync(join(dir, 'run.sh'), 'echo hi\n');
      writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 1, 2, 0, 255, 0]));
      writeFileSync(join(dir, 'one line.txt'), 'x'.repeat(1000));
      writeFileSync(join(dir, 'a.txt'), 'a\nb\n');
      sh(dir, 'git', 'add', '-A');
      sh(dir, 'git', 'update-index', '--chmod=+x', 'run.sh');
      writeFileSync(join(tmp, 'target.txt'), 'run.sh');
      const blob = sh(dir, 'git', 'hash-object', '-w', join(tmp, 'target.txt')).trim();
      sh(dir, 'git', 'update-index', '--add', '--cacheinfo', `120000,${blob},link`);
      sh(dir, 'git', 'update-index', '--add', '--cacheinfo', `160000,${base},sub`);
      sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', '모양');
      const shape = await git.rangeShape(dir, base);
      const byPath = Object.fromEntries(shape.files.map((f) => [f.path, f]));
      expect(Object.keys(byPath).sort()).toEqual(['a.txt', 'img.bin', 'link', 'one line.txt', 'run.sh', 'sub']);
      expect(byPath['a.txt']).toEqual({ path: 'a.txt', added: 1, deleted: 0, binary: false, kind: 'file', modeChanged: false });
      expect(byPath['img.bin']).toMatchObject({ binary: true, added: 0, kind: 'file' });
      expect(byPath['link']).toMatchObject({ kind: 'symlink' });
      expect(byPath['sub']).toMatchObject({ kind: 'gitlink' });
      expect(byPath['run.sh']).toMatchObject({ kind: 'file', modeChanged: true, added: 1 }); // 새로 더한 실행 파일
      expect(byPath['one line.txt']).toMatchObject({ added: 1, binary: false });
      expect(shape.bytes).toBeGreaterThan(1000);

      // 2MB 를 넘는 diff 는 세기를 그치고 null
      writeFileSync(join(dir, 'big.txt'), `${'y'.repeat(2 * 1024 * 1024 + 10)}\n`);
      sh(dir, 'git', 'add', 'big.txt');
      sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', '큰 파일');
      expect((await git.rangeShape(dir, base)).bytes).toBeNull();
      await expect(git.rangeShape(dir, 'main')).rejects.toThrow('전체 SHA 가 아닙니다');
    },
    REAL_GIT_MS,
  );

  test(
    'patch-id 는 같은 변경이면 커밋이 달라도 같다',
    async () => {
      const bare = origin();
      const base = sh(join(tmp, 'seed'), 'git', 'rev-parse', 'HEAD').trim();
      const one = await git.prepare('own/repo', bare, 'main', 1);
      writeFileSync(join(one, 'c.txt'), 'c\n');
      const first = await git.commitAndPush(one, 'fix/1', 'fix: c');
      const two = await git.prepare('own/repo', bare, 'main', 2);
      writeFileSync(join(two, 'c.txt'), 'c\n');
      const second = await git.commitAndPush(two, 'fix/2', 'fix: 같은 변경, 다른 커밋');
      expect(first).not.toBe(second);
      expect(await git.patchId(one, base)).toBe(await git.patchId(two, base));
      const three = await git.prepare('own/repo', bare, 'main', 3);
      writeFileSync(join(three, 'c.txt'), 'different\n');
      await git.commitAndPush(three, 'fix/3', 'fix: 다른 변경');
      expect(await git.patchId(three, base)).not.toBe(await git.patchId(one, base));
    },
    REAL_GIT_MS,
  );
});
