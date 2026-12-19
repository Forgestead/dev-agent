import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';

import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { realPath } from '@forgestead/agent-core/platform/real-path.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  browse,
  changes,
  fileDiff,
  gitDiff,
  imageFile,
  imageType,
  isBinary,
  list,
  MAX_TEXT_BYTES,
  names,
  read,
  relPath,
  resolveInside,
  snapshot,
} from '../src/workspace/files.ts';

/** Java `WorkspaceFilesTest` 와 `WorkspaceCheckpointsTest` 의 이름 목록·두 파일 차이를 옮긴 것 + 링크·git 저장소·상한. */
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dev-agent-wsfiles-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(path: string, text: string | Uint8Array, mtimeMs?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mtimeMs !== undefined) {
    utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  }
}

/** 폴더 링크. Windows 에서는 권한 없이 만들 수 있는 junction 으로 만든다. */
function linkDir(target: string, link: string): void {
  symlinkSync(target, link, 'junction');
}

/** 파일 링크. 만들 권한이 없는 환경(Windows 기본 설정)이면 false. */
function linkFile(target: string, link: string): boolean {
  try {
    symlinkSync(target, link);
    return true;
  } catch {
    return false;
  }
}

function sh(cwd: string, ...cmd: string[]): void {
  const p = Bun.spawnSync(cmd, { cwd, env: cleanEnv(), stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) {
    throw new Error(`${cmd.join(' ')} 실패: ${p.stderr.toString()}`);
  }
}

const hasGit = Bun.which('git') !== null;

describe('경로', () => {
  test('루트 안으로 풀고 밖으로 나가는 경로는 거부한다', () => {
    const root = join(tmp, 'ws');
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    write(join(tmp, 'outside.txt'), 'x');
    expect(resolveInside(root, '')).toBe(resolve(root));
    expect(resolveInside(root, null)).toBe(resolve(root));
    expect(resolveInside(root, 'a/b')).toBe(resolve(root, 'a', 'b'));
    expect(resolveInside(root, '/a\\b')).toBe(resolve(root, 'a', 'b'));
    expect(resolveInside(root, 'a/b/..')).toBe(resolve(root, 'a'));
    expect(() => resolveInside(root, '../outside.txt')).toThrow(InputError);
    expect(() => resolveInside(root, 'a/../../outside.txt')).toThrow('작업 공간 밖의 경로입니다.');
    expect(() => resolveInside(root, 'a\0b')).toThrow(InputError);
    // 바깥 파일의 절대 경로: Windows 는 드라이브 문자(:)로 거부하고, 유닉스는 앞의 / 를 떼어 작업 공간 기준 상대 경로로 본다 —
    // 어느 쪽이든 바깥 파일에는 닿지 않는다
    const outside = join(tmp, 'outside.txt');
    if (process.platform === 'win32') {
      expect(() => resolveInside(root, outside)).toThrow(InputError);
      expect(() => resolveInside(root, 'C:/Windows/win.ini')).toThrow('작업 공간 안의 상대 경로만 볼 수 있습니다.');
      expect(() => resolveInside(root, 'a.txt:stream')).toThrow(InputError);
    } else {
      expect(resolveInside(root, outside).startsWith(resolve(root) + sep)).toBe(true);
      // ':' 는 유닉스에서 평범한 파일 이름 글자다(회의록 「10:30.md」 같은 이름을 열 수 있어야 한다)
      expect(resolveInside(root, 'notes 10:30.md')).toBe(resolve(root, 'notes 10:30.md'));
    }
  });

  test('바깥을 가리키는 링크는 거부한다 — 그 아래의 아직 없는 파일까지', () => {
    const root = join(tmp, 'ws');
    const outside = join(tmp, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    write(join(outside, 'secret.txt'), 's');
    mkdirSync(join(root, 'real'));
    linkDir(outside, join(root, 'out'));
    linkDir(join(root, 'real'), join(root, 'in'));
    expect(() => resolveInside(root, 'out')).toThrow('작업 공간 밖을 가리키는 링크입니다.');
    expect(() => resolveInside(root, 'out/secret.txt')).toThrow('작업 공간 밖을 가리키는 링크입니다.');
    expect(() => resolveInside(root, 'out/none/new.txt')).toThrow('작업 공간 밖을 가리키는 링크입니다.');
    expect(resolveInside(root, 'in')).toBe(resolve(root, 'in')); // 안을 가리키는 링크는 그대로(링크를 풀지 않은 경로)
    if (linkFile(join(outside, 'secret.txt'), join(root, 'file-link.txt'))) {
      expect(() => read(root, 'file-link.txt', 0)).toThrow('작업 공간 밖을 가리키는 링크입니다.');
    }
  });

  test('루트 자신이 링크여도(macOS 의 /var → /private/var 같은) 안의 경로를 받는다', () => {
    const real = join(tmp, 'real-ws');
    write(join(real, 'a.md'), 'a');
    linkDir(real, join(tmp, 'ws'));
    expect(read(join(tmp, 'ws'), 'a.md', 0).text).toBe('a');
    expect(relPath(join(tmp, 'ws'), join(tmp, 'ws', 'sub', 'b.md'))).toBe('sub/b.md');
  });
});

describe('폴더 목록', () => {
  test('폴더 먼저, 이름순, .git 은 숨긴다', () => {
    mkdirSync(join(tmp, '.git'));
    mkdirSync(join(tmp, 'src'));
    write(join(tmp, 'b.md'), 'b');
    write(join(tmp, 'A.md'), 'a');
    write(join(tmp, 'src', 'x.ts'), 'x');
    const out = list(tmp, '');
    expect(out.items.map((m) => m.name)).toEqual(['src', 'A.md', 'b.md']);
    expect(out.items[0]?.dir).toBe(true);
    expect(out.items[0]?.size).toBe(0);
    expect(out.items[1]?.path).toBe('A.md');
    expect(out.more).toBe(false);
    expect(list(tmp, 'src').items[0]?.path).toBe('src/x.ts'); // OS 와 무관하게 '/'
    expect(list(tmp, 'src').dir).toBe('src');
    expect(() => list(tmp, 'nope')).toThrow('폴더가 없습니다: nope');
    expect(() => list(tmp, 'b.md')).toThrow(InputError);
  });

  test('등록할 폴더 고르기: 하위 폴더만, 숨김 폴더는 빼고, 없는 경로면 기본 위치', () => {
    mkdirSync(join(tmp, 'proj', '.git'), { recursive: true });
    mkdirSync(join(tmp, 'Docs'));
    mkdirSync(join(tmp, '.hidden'));
    mkdirSync(join(tmp, '$Recycle'));
    write(join(tmp, 'file.txt'), 'f');
    write(join(tmp, 'CLAUDE.md'), '# 지침');
    const real = realPath(tmp);
    const out = browse(`"${tmp}"`, join(tmp, 'proj'));
    expect(out.dir).toBe(real);
    expect(out.items.map((x) => x.name)).toEqual(['Docs', 'proj']);
    expect(out.items[1]).toEqual({ name: 'proj', path: join(real, 'proj'), git: true });
    expect(out.claudeMd).toBe(true);
    expect(out.git).toBe(false);
    expect(out.parent).toBe(dirname(real));
    expect(out.crumbs.at(-1)).toEqual({ name: basename(real), path: real });
    expect(out.crumbs[0]).toEqual({ name: parse(real).root, path: parse(real).root });
    expect(out.roots).toContain(parse(real).root);
    expect(out.missing).toBeUndefined();

    const fallback = browse(join(tmp, 'none'), join(tmp, 'proj'));
    expect(fallback.missing).toBe(join(tmp, 'none'));
    expect(fallback.dir).toBe(join(real, 'proj'));
    expect(fallback.git).toBe(true);
    expect(browse('relative/path', tmp).missing).toBe('relative/path'); // 절대 경로만 받는다
    expect(browse('', join(tmp, 'none')).dir.length).toBeGreaterThan(0); // 기본 위치도 없으면 홈
  });
});

describe('파일 내용', () => {
  test('글을 읽고 바이너리·그림·바뀌지 않음을 알린다', () => {
    write(join(tmp, 'notes.md'), '# 제목\n본문');
    write(join(tmp, 'data.bin'), new Uint8Array([1, 2, 0, 3]));
    write(join(tmp, 'fig.PNG'), new Uint8Array([1, 2, 3]));
    const t = read(tmp, 'notes.md', 0);
    expect(t.text).toBe('# 제목\n본문');
    expect(t.name).toBe('notes.md');
    expect(Number.isInteger(t.mtime)).toBe(true);
    expect(read(tmp, 'notes.md', t.mtime).unchanged).toBe(true);
    expect(read(tmp, 'notes.md', t.mtime).text).toBeUndefined();
    expect(read(tmp, 'data.bin', 0).binary).toBe(true);
    expect(read(tmp, 'fig.PNG', 0).image).toBe(true);
    expect(() => read(tmp, 'none.txt', 0)).toThrow('파일이 없습니다: none.txt');
    expect(imageType('a.JPEG')).toBe('image/jpeg');
    expect(imageType('a.svg')).toBeNull(); // 스크립트를 담을 수 있어 그림으로 내보내지 않는다
    expect(isBinary(new Uint8Array([65, 66]))).toBe(false);
  });

  test('큰 파일은 내용을 싣지 않는다', () => {
    write(join(tmp, 'big.log'), 'x'.repeat(MAX_TEXT_BYTES + 1));
    const out = read(tmp, 'big.log', 0);
    expect(out.tooBig).toBe(true);
    expect(out.text).toBeUndefined();
  });

  test('그림 응답은 png·jpg·gif·webp 만', () => {
    write(join(tmp, 'img', 'a.png'), new Uint8Array([1]));
    write(join(tmp, 'img', 'a.svg'), '<svg onload="alert(1)"/>');
    expect(imageFile(tmp, 'img/a.png')).toBe(resolve(tmp, 'img', 'a.png'));
    expect(() => imageFile(tmp, 'img/a.svg')).toThrow('볼 수 있는 그림 파일이 아닙니다: img/a.svg');
    expect(() => imageFile(tmp, 'img/none.png')).toThrow(InputError);
    expect(() => imageFile(tmp, 'img')).toThrow(InputError);
  });
});

describe('스냅샷', () => {
  test('새 파일·수정·삭제를 알려 주고 의존성 폴더는 보지 않는다', async () => {
    write(join(tmp, 'keep.md'), 'same');
    write(join(tmp, 'edit.md'), 'old', 1_000_000);
    write(join(tmp, 'gone.md'), 'bye');
    write(join(tmp, 'node_modules', 'x', 'i.js'), '1');
    write(join(tmp, 'deep', 'build', 'out.o'), '1');
    const before = await snapshot(tmp);
    expect(before).not.toBeNull();
    expect(before?.has('node_modules/x/i.js')).toBe(false); // 의존성 폴더는 보지 않는다
    expect(before?.has('deep/build/out.o')).toBe(false); // 어느 깊이에서든
    write(join(tmp, 'edit.md'), 'new content', 2_000_000);
    unlinkSync(join(tmp, 'gone.md'));
    write(join(tmp, 'sub', 'new.md'), 'hi');
    write(join(tmp, 'node_modules', 'x', 'j.js'), '2');
    const ch = changes(before, await snapshot(tmp));
    expect(ch).toEqual(['M edit.md', 'D gone.md', 'A sub/new.md']);
    expect(changes(before, before)).toEqual([]);
    expect(changes(null, before)).toEqual([]); // 스냅샷을 못 뜬 경우(파일이 너무 많음)
  });

  test('줄 수 상한을 넘으면 안내 한 줄로 끝낸다', () => {
    const before = new Map([['a', { mtime: 1, size: 1 }]]);
    const after = new Map([
      ['a', { mtime: 2, size: 1 }],
      ['b', { mtime: 1, size: 1 }],
      ['c', { mtime: 1, size: 1 }],
    ]);
    expect(changes(before, after, 2)).toEqual(['M a', 'A b', '… 그 밖에 더 있음']);
    expect(changes(before, after, Infinity)).toEqual(['M a', 'A b', 'A c']);
  });

  test('링크는 따라가지 않고, 루트가 없으면 null', async () => {
    write(join(tmp, 'ws', 'a.md'), 'a');
    mkdirSync(join(tmp, 'elsewhere'));
    write(join(tmp, 'elsewhere', 'x.md'), 'x');
    linkDir(join(tmp, 'elsewhere'), join(tmp, 'ws', 'link'));
    expect([...((await snapshot(join(tmp, 'ws'))) ?? new Map()).keys()]).toEqual(['a.md']);
    expect(await snapshot(join(tmp, 'none'))).toBeNull();
  });
});

describe('파일 이름 목록과 두 파일의 차이', () => {
  test('이름 목록은 대소문자를 가리지 않는 경로순, 의존성 폴더는 뺀다', async () => {
    write(join(tmp, 'paper', '3_method.md'), 'a\nb\n');
    write(join(tmp, 'node_modules', 'x', 'index.js'), 'x');
    write(join(tmp, 'README.md'), 'r');
    expect(await names(tmp)).toEqual({ files: ['paper/3_method.md', 'README.md'], more: false });
    await expect(names(join(tmp, 'none'))).rejects.toThrow(InputError);
  });

  test.skipIf(!hasGit)('두 파일의 차이는 첫 @@ 부터만(보관 폴더의 절대 경로를 내보내지 않는다)', async () => {
    const before = join(tmp, 'b.txt');
    const after = join(tmp, 'a.txt');
    write(before, '하나\n둘\n');
    write(after, '하나\n셋\n');
    const d = await fileDiff(before, after);
    expect(d.error).toBeUndefined();
    expect(d.git).toBe(true);
    expect(d.diff?.startsWith('@@')).toBe(true);
    expect(d.diff).toContain('-둘');
    expect(d.diff).toContain('+셋');
    expect(d.diff).not.toContain(tmp);
    expect((await fileDiff(null, after)).diff).toContain('+셋'); // 새 파일: 빈 파일과 비교
    expect((await fileDiff(before, null)).diff).toContain('-둘'); // 지운 파일
    expect((await fileDiff(before, before)).diff).toBe('');
    expect((await fileDiff(join(tmp, 'none.txt'), after)).error).toBe('변경분을 비교하지 못했습니다.');
  });

  test('큰 파일은 비교하지 않는다', async () => {
    write(join(tmp, 'big.txt'), 'x'.repeat(MAX_TEXT_BYTES + 1));
    write(join(tmp, 'small.txt'), 'x');
    expect((await fileDiff(join(tmp, 'big.txt'), join(tmp, 'small.txt'))).error).toBe('파일이 커서 변경분을 비교하지 않습니다.');
  });
});

describe('git 변경분', () => {
  test('저장소 밖이어도 예외 없이 답한다', async () => {
    write(join(tmp, 'a.md'), 'x');
    const d = await gitDiff(tmp, 'a.md');
    // 임시 폴더가 어떤 git 저장소 안에 있지 않다면 git=false. (안에 있더라도 예외 없이 답해야 한다)
    expect(typeof d.git).toBe('boolean');
    expect(d.path).toBe('a.md');
  });

  test.skipIf(!hasGit)('마지막 커밋 대비 변경분과 커밋된 적 없는 새 파일', async () => {
    const repo = join(tmp, 'repo');
    write(join(repo, 'docs', 'a.md'), '하나\n둘\n');
    sh(repo, 'git', 'init', '-q');
    sh(repo, 'git', 'add', '-A');
    sh(repo, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
    write(join(repo, 'docs', 'a.md'), '하나\n셋\n');
    write(join(repo, '새 파일.md'), 'new');

    const d = await gitDiff(repo, 'docs/a.md');
    expect(d.git).toBe(true);
    expect(d.diff).toContain('-둘');
    expect(d.diff).toContain('+셋');
    expect(d.untracked).toBeUndefined();

    const n = await gitDiff(repo, '새 파일.md');
    expect(n).toEqual({ path: '새 파일.md', git: true, untracked: true, diff: '' });
    expect((await gitDiff(repo, '/docs\\a.md')).path).toBe('docs/a.md');
    await expect(gitDiff(repo, '../x')).rejects.toThrow(InputError);
  });

  test.skipIf(!hasGit)('작업 공간의 git 설정에 든 명령(fsmonitor)을 실행하지 않는다', async () => {
    const repo = join(tmp, 'repo');
    write(join(repo, 'a.md'), 'a\n');
    sh(repo, 'git', 'init', '-q');
    sh(repo, 'git', 'add', '-A');
    sh(repo, 'git', '-c', 'user.name=t', '-c', 'user.email=t@x', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
    const marker = join(tmp, 'ran');
    const hook = join(tmp, 'hook.sh');
    write(hook, `#!/bin/sh\necho ran > "${marker.replaceAll('\\', '/')}"\n`);
    sh(repo, 'git', 'config', 'core.fsmonitor', process.platform === 'win32' ? `sh "${hook.replaceAll('\\', '/')}"` : `sh '${hook}'`);
    write(join(repo, 'a.md'), 'b\n');
    expect((await gitDiff(repo, 'a.md')).diff).toContain('+b');
    expect(await Bun.file(marker).exists()).toBe(false);
  });
});
