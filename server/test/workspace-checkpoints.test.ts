import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { KEEP_TURNS, MAX_FILE_BYTES, MAX_FILES, WorkspaceCheckpoints } from '../src/workspace/checkpoints.ts';
import { changes, type Snapshot, snapshot } from '../src/workspace/files.ts';

/** Java `WorkspaceCheckpointsTest` 를 옮긴 것 + 큰 파일·지점 정리·사본 맞춤·대소문자만 바꾼 이름·링크. */
let tmp: string;
let root: string;
let ck: WorkspaceCheckpoints;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dev-agent-ckpt-'));
  root = join(tmp, 'ws');
  mkdirSync(root);
  ck = new WorkspaceCheckpoints(join(tmp, 'ckpt'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 수정 시각을 확실히 다르게(같은 밀리초 안의 수정이 스냅샷에서 빠지지 않게). */
function write(path: string, text: string, at: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, new Date(at), new Date(at));
}

const text = (path: string) => readFileSync(path, 'utf8');

/** 한 차례를 흉내 낸다: 요청 전 스냅샷·사본 맞춤 → 바꾸기 → 변경 목록 → 떼어 두기. */
async function turn(turnId: number, edit: () => void): Promise<string[]> {
  const before = await snapshot(root);
  expect(await ck.sync(1, root, before)).toBe(true);
  edit();
  const ch = changes(before, await snapshot(root), Infinity);
  await ck.capture(1, turnId, root, ch);
  return ch;
}

/** 이 임시 폴더의 파일 시스템이 대소문자를 가리지 않는가(macOS·Windows 기본). */
function caseInsensitive(): boolean {
  const probe = join(tmp, 'CaseProbe');
  writeFileSync(probe, '');
  const out = existsSync(join(tmp, 'caseprobe'));
  unlinkSync(probe);
  return out;
}

describe('되돌리기 지점', () => {
  test('차례가 바꾼 파일을 요청 전 상태로 되돌린다', async () => {
    write(join(root, 'a.md'), '처음', 1_000_000);
    write(join(root, 'sub', 'b.txt'), '지울 것', 1_000_000);
    write(join(root, 'keep.txt'), '그대로', 1_000_000);

    const ch = await turn(7, () => {
      write(join(root, 'a.md'), '고친 내용', 2_000_000);
      unlinkSync(join(root, 'sub', 'b.txt'));
      write(join(root, 'new', 'c.txt'), '새 파일', 2_000_000);
    });
    expect(ch).toEqual(['M a.md', 'A new/c.txt', 'D sub/b.txt']);
    expect(ck.has(1, 7)).toBe(true);
    expect(ck.manifest(1, 7)).toEqual([
      { kind: 'M', path: 'a.md' },
      { kind: 'A', path: 'new/c.txt' },
      { kind: 'D', path: 'sub/b.txt' },
    ]);

    // 그 차례의 요청 전·후 내용
    const a = ck.sides(1, 7, 'a.md');
    expect(text(a?.before as string)).toBe('처음');
    expect(text(a?.after as string)).toBe('고친 내용');
    expect(ck.sides(1, 7, 'new/c.txt')?.before).toBeNull();
    expect(ck.sides(1, 7, 'sub/b.txt')?.after).toBeNull();
    expect(ck.sides(1, 7, 'keep.txt')).toBeNull(); // 바뀌지 않은 파일
    expect(ck.sides(1, 7, '../ckpt/1/t7/manifest')).toBeNull(); // 목록에 없는 경로

    const r = await ck.revert(1, 7, root);
    expect(r.restored).toEqual(['a.md', 'new/c.txt', 'sub/b.txt']); // 목록 순서
    expect(r.skipped).toEqual([]);
    expect(text(join(root, 'a.md'))).toBe('처음');
    expect(text(join(root, 'sub', 'b.txt'))).toBe('지울 것');
    expect(existsSync(join(root, 'new', 'c.txt'))).toBe(false);
    expect(text(join(root, 'keep.txt'))).toBe('그대로');
    // 되돌려 놓은 파일은 지금 시각을 단다(옛 시각이면 make 같은 도구가 다시 빌드하지 않는다)
    expect(Date.now() - statSync(join(root, 'a.md')).mtimeMs).toBeLessThan(60_000);
    expect(Date.now() - statSync(join(root, 'sub', 'b.txt')).mtimeMs).toBeLessThan(60_000);
  });

  // 권한으로 읽기를 막는다(관리자는 막히지 않고, Windows 는 이 방법이 듣지 않는다)
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '읽지 못하는 파일은 사본에서 빼고, 나머지 사본은 버리지 않는다',
    async () => {
      write(join(root, 'a.md'), '처음', 1_000_000);
      write(join(root, 'locked.db'), '잠김', 1_000_000);
      chmodSync(join(root, 'locked.db'), 0o000);
      try {
        const mirror = join(tmp, 'ckpt', '1', 'mirror');
        expect(await ck.sync(1, root, await snapshot(root))).toBe(true);
        expect(text(join(mirror, 'a.md'))).toBe('처음');
        expect(existsSync(join(mirror, 'locked.db'))).toBe(false);
        // 다음 맞춤도 지점을 만들고, 이미 맞춘 파일은 다시 복사하지 않는다(사본을 버리지 않았다)
        const ino = statSync(join(mirror, 'a.md')).ino;
        expect(await ck.sync(1, root, await snapshot(root))).toBe(true);
        expect(statSync(join(mirror, 'a.md')).ino).toBe(ino);
      } finally {
        chmodSync(join(root, 'locked.db'), 0o644);
      }
    },
  );

  test('이후에 다시 바뀐 파일은 덮어쓰지 않고 건너뛴다', async () => {
    write(join(root, 'a.md'), '처음', 1_000_000);
    write(join(root, 'b.md'), '처음 b', 1_000_000);

    await turn(1, () => {
      write(join(root, 'a.md'), '첫 요청', 2_000_000);
      write(join(root, 'b.md'), '첫 요청 b', 2_000_000);
      write(join(root, 'c.md'), '새 파일', 2_000_000);
    });
    // 다음 요청이 a 를 또 고치고, 사용자가 c 를 손으로 고쳤다
    await turn(2, () => write(join(root, 'a.md'), '둘째 요청', 3_000_000));
    write(join(root, 'c.md'), '손으로 고침', 4_000_000);

    const r = await ck.revert(1, 1, root);
    expect(r.restored).toEqual(['b.md']);
    expect(r.skipped).toEqual(['a.md (이후에 다시 바뀜)', 'c.md (이후에 다시 바뀜)']);
    expect(text(join(root, 'a.md'))).toBe('둘째 요청'); // 건드리지 않았다
    expect(text(join(root, 'b.md'))).toBe('처음 b');
    expect(text(join(root, 'c.md'))).toBe('손으로 고침');

    // 둘째 요청은 그대로 되돌릴 수 있다(첫 요청이 남긴 내용으로)
    expect((await ck.revert(1, 2, root)).restored).toEqual(['a.md']);
    expect(text(join(root, 'a.md'))).toBe('첫 요청');
  });

  test('지점이 없으면 되돌리기를 거부하고 등록 해제하면 모두 지운다', async () => {
    write(join(root, 'a.md'), '처음', 1_000_000);
    await expect(ck.revert(1, 99, root)).rejects.toThrow(InputError);
    expect(await ck.sync(1, root, null)).toBe(false); // 스냅샷을 못 뜬 폴더(파일이 너무 많음)

    await turn(3, () => write(join(root, 'a.md'), '고침', 2_000_000));
    expect(ck.has(1, 3)).toBe(true);
    await ck.drop(1);
    expect(ck.has(1, 3)).toBe(false);
    expect(existsSync(join(tmp, 'ckpt', '1'))).toBe(false);
  });

  test('큰 파일은 보관하지 않고 되돌릴 때 건너뛴다', async () => {
    write(join(root, 'small.md'), '작은', 1_000_000);
    await turn(1, () => {
      write(join(root, 'big.bin'), 'x'.repeat(MAX_FILE_BYTES + 1), 2_000_000);
      write(join(root, 'small.md'), '작은 고침', 2_000_000);
    });
    expect(ck.sides(1, 1, 'big.bin')).toEqual({ before: null, after: null });
    const r = await ck.revert(1, 1, root);
    expect(r.restored).toEqual(['small.md']);
    expect(r.skipped).toEqual(['big.bin (큰 파일이라 보관하지 않음)']);
    expect(existsSync(join(root, 'big.bin'))).toBe(true);
  });

  test('요청에서 커진 파일은 「다시 바뀜」이 아니라 큰 파일이라 건너뛴다고 알린다', async () => {
    write(join(root, 'data.csv'), 'a,b\n', 1_000_000);
    await turn(1, () => write(join(root, 'data.csv'), 'x'.repeat(MAX_FILE_BYTES + 1), 2_000_000));
    expect(ck.sides(1, 1, 'data.csv')?.after).toBeNull();
    const r = await ck.revert(1, 1, root);
    expect(r).toEqual({ restored: [], skipped: ['data.csv (큰 파일이라 보관하지 않음)'] });
    expect(statSync(join(root, 'data.csv')).size).toBe(MAX_FILE_BYTES + 1);
  });

  test('폴더가 너무 크면 지점 없이 진행하고 예전 사본을 지운다', async () => {
    write(join(root, 'a.md'), 'a', 1_000_000);
    expect(await ck.sync(1, root, await snapshot(root))).toBe(true);
    expect(existsSync(join(tmp, 'ckpt', '1', 'mirror', 'a.md'))).toBe(true);
    const huge: Snapshot = new Map(Array.from({ length: MAX_FILES + 1 }, (_, i) => [`f${i}`, { mtime: 1, size: 1 }]));
    expect(await ck.sync(1, root, huge)).toBe(false);
    expect(existsSync(join(tmp, 'ckpt', '1', 'mirror'))).toBe(false);
  });

  test('사본은 달라진 파일만 다시 복사하고 원본의 수정 시각을 단다', async () => {
    write(join(root, 'a.md'), 'a', 1_000_000);
    write(join(root, 'b.md'), 'b', 1_000_000);
    write(join(root, 'nested', 'c.md'), 'c', 1_000_000);
    write(join(root, 'e.md'), 'e', 1_000_000);
    expect(await ck.sync(1, root, await snapshot(root))).toBe(true);
    const mirror = join(tmp, 'ckpt', '1', 'mirror');
    expect(statSync(join(mirror, 'a.md')).mtimeMs).toBe(1_000_000);
    // 사본을 손으로 바꿔 둔다: 다시 복사된 파일만 원본 내용으로 돌아온다
    write(join(mirror, 'a.md'), 'MARK', 1_000_000); // 크기가 다르다 → 다시 복사
    writeFileSync(join(mirror, 'b.md'), 'B'); // 크기는 같고 시각이 지금 → 다시 복사
    write(join(mirror, 'nested', 'c.md'), 'X', 1_000_000); // 시각·크기가 원본과 같다 → 그대로
    unlinkSync(join(root, 'e.md'));
    write(join(root, 'd.md'), 'd', 1_000_000);
    expect(await ck.sync(1, root, await snapshot(root))).toBe(true);
    expect(text(join(mirror, 'a.md'))).toBe('a');
    expect(text(join(mirror, 'b.md'))).toBe('b');
    expect(statSync(join(mirror, 'b.md')).mtimeMs).toBe(1_000_000);
    expect(text(join(mirror, 'nested', 'c.md'))).toBe('X');
    expect(existsSync(join(mirror, 'e.md'))).toBe(false); // 원본에서 없어진 파일
    expect(text(join(mirror, 'd.md'))).toBe('d');
  });

  test(`지점은 작업 공간마다 최근 ${KEEP_TURNS}개만 남긴다`, async () => {
    write(join(root, 'a.md'), '0', 1_000_000);
    for (let i = 1; i <= KEEP_TURNS + 2; i++) {
      await turn(i, () => write(join(root, 'a.md'), String(i), 1_000_000 + i * 1000));
    }
    const kept = readdirSync(join(tmp, 'ckpt', '1')).filter((n) => n.startsWith('t'));
    expect(kept.length).toBe(KEEP_TURNS);
    expect(ck.has(1, 1)).toBe(false);
    expect(ck.has(1, 2)).toBe(false);
    expect(ck.has(1, 3)).toBe(true);
    expect(ck.has(1, KEEP_TURNS + 2)).toBe(true);
  });

  test('파일이 폴더로, 폴더가 파일로 바뀐 차례도 떼어 두고 되돌린다', async () => {
    write(join(root, 'foo'), '파일이던 것', 1_000_000);
    write(join(root, 'bar', 'x.md'), '폴더 안', 1_000_000);
    const ch = await turn(1, () => {
      unlinkSync(join(root, 'foo'));
      write(join(root, 'foo', 'y.md'), '폴더가 됨', 2_000_000);
      rmSync(join(root, 'bar'), { recursive: true });
      write(join(root, 'bar'), '파일이 됨', 2_000_000);
    });
    expect(ch).toEqual(['A bar', 'D bar/x.md', 'D foo', 'A foo/y.md']);
    expect(ck.has(1, 1)).toBe(true);
    // 다음 차례의 맞춤도 그대로 된다(사본에서 파일·폴더 자리가 바뀌었다)
    expect(await ck.sync(1, root, await snapshot(root))).toBe(true);

    const r = await ck.revert(1, 1, root);
    expect(text(join(root, 'bar', 'x.md'))).toBe('폴더 안');
    expect(r.restored).toContain('bar');
    expect(r.restored).toContain('bar/x.md');
    expect(r.restored).toContain('foo/y.md');
    // 새 파일을 지운 뒤에도 빈 폴더 foo 가 남아 있어 옛 파일 foo 는 되살리지 않는다(Java 와 같다)
    expect(r.skipped).toEqual(['foo (같은 이름의 파일이 다시 생김)']);
  });

  test('대소문자만 바꾼 이름도 요청 전 내용으로 되돌린다', async () => {
    if (!caseInsensitive()) {
      return; // 대소문자를 가리는 파일 시스템에서는 서로 다른 두 파일이라 이 문제가 없다
    }
    write(join(root, 'readme.md'), '옛 내용', 1_000_000);
    const ch = await turn(1, () => {
      renameSync(join(root, 'readme.md'), join(root, 'README.md'));
      write(join(root, 'README.md'), '새 내용', 2_000_000);
    });
    expect(ch).toEqual(['A README.md', 'D readme.md']);
    expect(text(ck.sides(1, 1, 'readme.md')?.before as string)).toBe('옛 내용');
    expect(text(ck.sides(1, 1, 'README.md')?.after as string)).toBe('새 내용');

    const r = await ck.revert(1, 1, root);
    expect(r.skipped).toEqual([]);
    expect(readdirSync(root)).toEqual(['readme.md']);
    expect(text(join(root, 'readme.md'))).toBe('옛 내용');
  });

  test('바깥을 가리키는 링크를 따라 작업 공간 밖에 쓰지 않는다', async () => {
    write(join(root, 'sub', 'a.md'), '처음', 1_000_000);
    await turn(1, () => unlinkSync(join(root, 'sub', 'a.md')));
    // 그 뒤에 세션이 sub 를 바깥 폴더를 가리키는 링크로 바꿨다
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    rmSync(join(root, 'sub'), { recursive: true });
    symlinkSync(outside, join(root, 'sub'), 'junction');

    const r = await ck.revert(1, 1, root);
    expect(r.restored).toEqual([]);
    expect(r.skipped).toEqual(['sub/a.md (경로를 열 수 없음)']);
    expect(readdirSync(outside)).toEqual([]);
  });

  test('되돌릴 자리의 깨진 링크는 따라가지 않고 일반 파일로 되살린다', async () => {
    write(join(root, 'a.md'), '처음', 1_000_000);
    await turn(1, () => unlinkSync(join(root, 'a.md')));
    const target = join(tmp, 'outside-target.md');
    try {
      symlinkSync(target, join(root, 'a.md'));
    } catch {
      return; // 파일 링크를 만들 권한이 없는 환경(Windows 기본 설정)
    }
    const r = await ck.revert(1, 1, root);
    expect(r.restored).toEqual(['a.md']);
    expect(existsSync(target)).toBe(false);
    expect(text(join(root, 'a.md'))).toBe('처음');
  });

  test('같은 작업 공간의 일은 차례로 돈다', async () => {
    write(join(root, 'a.md'), '처음', 1_000_000);
    const before = await snapshot(root);
    expect(await ck.sync(1, root, before)).toBe(true);
    write(join(root, 'a.md'), '고침', 2_000_000);
    const ch = changes(before, await snapshot(root), Infinity);
    // 떼어 두기를 기다리지 않고 되돌리기를 걸어도, 되돌리기는 떼어 두기가 끝난 뒤에 돈다
    const captured = ck.capture(1, 5, root, ch);
    const reverted = ck.revert(1, 5, root);
    await captured;
    expect((await reverted).restored).toEqual(['a.md']);
    expect(text(join(root, 'a.md'))).toBe('처음');
  });
});
