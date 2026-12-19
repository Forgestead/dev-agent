import { readFileSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import { resolveInside, type Snapshot, snapshot, stampOf } from './files.ts';

/**
 * 차례별 되돌리기 지점: 요청 한 건이 바꾼 파일의 "요청 전 내용"과 "요청 후 내용"을 플랫폼 작업 디렉터리에 따로 보관한다.
 * git 저장소가 아닌 폴더(논문·문서·실험)에서도 그 차례의 변경분을 보고, 그 차례만 되돌릴 수 있게 하려는 것이다.
 * ```
 *   <base>/<작업 공간 id>/mirror/…          폴더의 사본(마지막으로 맞춘 상태). 요청 직전에 지금 폴더와 맞춘다(달라진 파일만 복사)
 *   <base>/<작업 공간 id>/t<차례 id>/before/…  그 차례가 고치거나 지운 파일의 요청 전 내용
 *   <base>/<작업 공간 id>/t<차례 id>/after/…   그 차례가 만들거나 고친 파일의 요청 후 내용(이후에 또 바뀌었는지 확인·변경분 비교용)
 *   <base>/<작업 공간 id>/t<차례 id>/manifest   줄마다 "A|M|D 경로"(잘리지 않은 전체 목록)
 * ```
 * 사본을 통째로 다시 뜨지 않는 이유: 요청마다 수천 개 파일을 복사하면 시작이 늦어진다. 사본은 한 번 만들고 달라진 것만 따라간다.
 * 사본의 파일에는 원본의 수정 시각(스냅샷과 같은 ms 정수)을 달아 두고, 다음 맞춤 때 스냅샷과 비교한다.
 * 큰 폴더는 다루지 않는다({@link MAX_FILES}·{@link MAX_TOTAL_BYTES} 초과면 되돌리기 지점 없이 진행) — 큰 파일({@link MAX_FILE_BYTES} 초과)은
 * 보관하지 않고 되돌릴 때 건너뛴다. 의존성·빌드 폴더는 스냅샷과 같은 기준으로 보지 않는다.
 *
 * 같은 작업 공간의 맞춤·떼어 두기·되돌리기·지우기는 이 객체 안에서 차례로 돈다(사본이 섞이지 않게). 되돌리는 동안 그 작업 공간의
 * 새 요청을 시작하지 않는 것은 부르는 쪽(서비스)이 지킨다. Java `WorkspaceCheckpoints` 를 옮긴 것이다.
 */
export const MAX_FILE_BYTES = 2_000_000;
export const MAX_FILES = 8_000;
export const MAX_TOTAL_BYTES = 300_000_000;
/** 작업 공간마다 남겨 두는 되돌리기 지점 수(오래된 것부터 지운다). */
export const KEEP_TURNS = 30;

export type ChangeKind = 'A' | 'M' | 'D';

/** 되돌리기 지점의 변경 한 줄. */
export interface ChangeItem {
  readonly kind: ChangeKind;
  /** 작업 공간 기준 상대 경로('/' 구분). */
  readonly path: string;
}

/** 되돌린 결과: 되돌린 파일과 건너뛴 파일(사유 포함). 둘 다 지점의 목록 순서다. */
export interface Reverted {
  readonly restored: string[];
  readonly skipped: string[];
}

/** 그 차례에서 한 파일의 요청 전·후 보관본(없는 쪽은 null — 새 파일은 전이 없고 지운 파일은 후가 없다). */
export interface TurnSides {
  readonly before: string | null;
  readonly after: string | null;
}

export class WorkspaceCheckpoints {
  readonly #base: string;
  /** 지점이 있는지의 기억(대화 조회가 2초마다 묻는다 — 파일을 매번 확인하지 않게). 지점이 생기거나 지워지면 비운다. 키는 차례 id. */
  readonly #known = new Map<number, boolean>();
  /** 작업 공간마다 마지막으로 걸어 둔 일(다음 일은 이것이 끝난 뒤에 돈다). */
  readonly #queues = new Map<number, Promise<void>>();

  /** @param base 보관 폴더(`<작업 디렉터리>/workspace-ckpt`) */
  constructor(base: string) {
    this.#base = resolve(base);
  }

  #wsDir(workspaceId: number): string {
    return join(this.#base, String(workspaceId));
  }

  #mirror(workspaceId: number): string {
    return join(this.#wsDir(workspaceId), 'mirror');
  }

  #turnDir(workspaceId: number, turnId: number): string {
    return join(this.#wsDir(workspaceId), `t${turnId}`);
  }

  has(workspaceId: number, turnId: number): boolean {
    let v = this.#known.get(turnId);
    if (v === undefined) {
      v = isFileSync(join(this.#turnDir(workspaceId, turnId), 'manifest'));
      this.#known.set(turnId, v);
    }
    return v;
  }

  // ---------------------------------------------------------------- 요청 직전: 사본을 지금 폴더와 맞춘다

  /**
   * 사본을 지금 폴더(`snap` = 경로 → 수정 시각·크기)와 맞춘다. 달라진 파일만 복사하고 없어진 파일은 사본에서도 지운다.
   * 맞췄으면 true. 스냅샷이 없거나(파일이 너무 많음) 폴더가 너무 크거나 복사에 실패하면 false(이 차례는 되돌리기 지점 없이 진행한다).
   */
  sync(workspaceId: number, root: string, snap: Snapshot | null | undefined): Promise<boolean> {
    return this.#serial(workspaceId, () => this.#sync(workspaceId, root, snap));
  }

  async #sync(workspaceId: number, root: string, snap: Snapshot | null | undefined): Promise<boolean> {
    if (snap == null) {
      return false;
    }
    let total = 0;
    let count = 0;
    for (const v of snap.values()) {
      if (v.size <= MAX_FILE_BYTES) {
        count++;
        total += v.size;
      }
    }
    const mir = this.#mirror(workspaceId);
    if (count > MAX_FILES || total > MAX_TOTAL_BYTES) {
      await removeTree(mir); // 예전에 뜬 사본이 남아 있으면 어긋난 채로 쓰이지 않게 지운다
      return false;
    }
    try {
      await mkdir(mir, { recursive: true });
      const have = (await snapshot(mir)) ?? new Map();
      const src = resolve(root);
      const copies: string[] = [];
      const removals: string[] = [];
      for (const [rel, v] of snap) {
        const h = have.get(rel);
        have.delete(rel);
        if (v.size > MAX_FILE_BYTES) {
          if (h !== undefined) {
            removals.push(rel);
          }
        } else if (h === undefined || h.mtime !== v.mtime || h.size !== v.size) {
          copies.push(rel);
        }
      }
      removals.push(...have.keys());
      // 지울 것부터: 파일이 폴더로(또는 반대로) 바뀐 자리에 복사가 막히지 않게
      for (const rel of removals) {
        await rm(join(mir, rel), { force: true });
      }
      let unreadable = 0;
      for (const rel of copies) {
        try {
          await copyKeepingTime(join(src, rel), join(mir, rel));
        } catch {
          // 읽지 못하는 파일(다른 프로그램이 잠근 문서·쓰는 중인 DB 등)은 사본에서 빼고 넘어간다 — 큰 파일처럼 그 파일만
          // 되돌리기 대상에서 빠진다. 사본 전체를 버리면 다음 요청마다 폴더 전체를 다시 복사하고 지점은 끝내 생기지 않는다
          await rm(join(mir, rel), { recursive: true, force: true, maxRetries: 3 });
          unreadable++;
        }
      }
      if (unreadable > 0) {
        log.warn(`작업 공간 #${workspaceId} 되돌리기 사본에 넣지 못한 파일 ${unreadable}개(읽을 수 없음) — 그 파일은 되돌리지 않는다`);
      }
      return true;
    } catch (e) {
      log.warn(`작업 공간 #${workspaceId} 되돌리기 사본 맞춤 실패: ${String(e)}`);
      await removeTree(mir);
      return false;
    }
  }

  // ---------------------------------------------------------------- 요청 직후: 바뀐 파일의 전·후 내용을 떼어 둔다

  /**
   * 이번 차례에 바뀐 파일(`changes`: "A|M|D 경로" — 잘리지 않은 전체)의 요청 전 내용(사본에서 옮김)과 요청 후 내용을 보관하고,
   * 사본을 지금 상태로 맞춘다. {@link sync} 가 true 를 돌려준 차례에만 부른다. 실패하면 그 지점과 사본을 지운다(다음 요청 때 다시 뜬다).
   */
  capture(workspaceId: number, turnId: number, root: string, changes: readonly string[]): Promise<void> {
    this.#known.clear();
    return this.#serial(workspaceId, () => this.#capture(workspaceId, turnId, root, changes));
  }

  async #capture(workspaceId: number, turnId: number, root: string, changes: readonly string[]): Promise<void> {
    const items = parse(changes);
    if (items.length === 0) {
      return;
    }
    const mir = this.#mirror(workspaceId);
    const dir = this.#turnDir(workspaceId, turnId);
    const src = resolve(root);
    try {
      await removeTree(dir);
      await mkdir(dir, { recursive: true });
      const kept = new Set<string>();
      for (const it of inOrder(items, CAPTURE_ORDER)) {
        const m = under(mir, it.path);
        const cur = userPath(src, it.path);
        if (m === null || cur === null) {
          continue;
        }
        if (it.kind !== 'A' && (await isFile(m))) {
          const b = join(dir, 'before', it.path);
          await mkdir(dirname(b), { recursive: true });
          await rename(m, b);
        }
        const st = it.kind === 'D' ? null : await stat(cur).catch(() => null);
        if (st?.isFile() && st.size <= MAX_FILE_BYTES) {
          const a = join(dir, 'after', it.path);
          await copyKeepingTime(cur, a);
          await copyKeepingTime(a, m);
        } else {
          await rm(m, { force: true });
        }
        kept.add(it.path);
      }
      const manifest = items
        .filter((it) => kept.has(it.path))
        .map((it) => `${it.kind} ${it.path}\n`)
        .join('');
      await writeFile(join(dir, 'manifest'), manifest, 'utf8');
      await this.#prune(workspaceId);
    } catch (e) {
      log.warn(`작업 공간 요청 #${turnId} 되돌리기 지점 저장 실패: ${String(e)}`);
      await removeTree(dir); // 반쯤 뜬 지점으로 되돌리게 두지 않는다
      await removeTree(mir); // 사본이 어긋났을 수 있다 — 다음 요청 때 다시 뜬다
    } finally {
      this.#known.clear();
    }
  }

  // ---------------------------------------------------------------- 되돌리기

  /**
   * 그 차례가 바꾼 파일을 요청 전 상태로 되돌린다. 안전을 위해 **그 차례가 남긴 상태 그대로인 파일만** 되돌린다 —
   * 이후에 또 바뀐 파일(다른 요청·사용자의 손 편집)은 덮어쓰지 않고 건너뛴다. 되돌려 놓은 파일에는 지금 시각을 단다.
   * 지점이 없으면 {@link InputError}.
   */
  revert(workspaceId: number, turnId: number, root: string): Promise<Reverted> {
    return this.#serial(workspaceId, () => this.#revert(workspaceId, turnId, root));
  }

  async #revert(workspaceId: number, turnId: number, root: string): Promise<Reverted> {
    const items = this.manifest(workspaceId, turnId);
    if (items.length === 0) {
      throw new InputError('이 요청의 되돌리기 지점이 없습니다(오래되어 지워졌거나 폴더가 커서 만들지 않았습니다).');
    }
    const dir = this.#turnDir(workspaceId, turnId);
    const src = resolve(root);
    const results = new Map<string, { ok: boolean; text: string }>();
    const done = (rel: string) => results.set(rel, { ok: true, text: rel });
    const skip = (rel: string, why: string) => results.set(rel, { ok: false, text: `${rel} (${why})` });
    for (const it of inOrder(items, REVERT_ORDER)) {
      const rel = it.path;
      const cur = userPath(src, rel);
      const before = under(join(dir, 'before'), rel);
      const after = under(join(dir, 'after'), rel);
      try {
        if (cur === null || before === null || after === null) {
          skip(rel, '경로를 열 수 없음');
        } else if (it.kind === 'A') {
          if (!(await exists(cur))) {
            done(rel); // 이미 없다
          } else if (!(await isFile(after))) {
            skip(rel, '큰 파일이라 보관하지 않음');
          } else if (await same(cur, after)) {
            await unlink(cur);
            done(rel);
          } else {
            skip(rel, '이후에 다시 바뀜');
          }
        } else if (!(await isFile(before))) {
          skip(rel, '큰 파일이라 보관하지 않음');
        } else if (it.kind === 'D') {
          if (await exists(cur)) {
            skip(rel, '같은 이름의 파일이 다시 생김');
          } else {
            await restore(before, cur);
            done(rel);
          }
        } else if ((await isFile(cur)) && (await isFile(after)) && (await same(cur, after))) {
          await restore(before, cur);
          done(rel);
        } else if ((await isFile(cur)) && (await same(cur, before))) {
          done(rel); // 이미 요청 전 내용이다
        } else if (!(await isFile(after))) {
          // 요청 뒤에 커진 파일: 요청 후 내용을 보관하지 않아 「그 요청이 남긴 그대로인지」 알 수 없으니 건드리지 않는다
          skip(rel, '큰 파일이라 보관하지 않음');
        } else {
          skip(rel, (await exists(cur)) ? '이후에 다시 바뀜' : '이후에 지워짐');
        }
      } catch (e) {
        skip(rel, `오류: ${(e as Error).message}`);
      }
    }
    const restored: string[] = [];
    const skipped: string[] = [];
    for (const it of items) {
      const r = results.get(it.path);
      if (r !== undefined) {
        (r.ok ? restored : skipped).push(r.text);
      }
    }
    return { restored, skipped };
  }

  // ---------------------------------------------------------------- 조회

  /** 그 차례의 변경 목록(전체). 지점이 없으면 빈 목록. */
  manifest(workspaceId: number, turnId: number): ChangeItem[] {
    try {
      return parse(readFileSync(join(this.#turnDir(workspaceId, turnId), 'manifest'), 'utf8').split(/\r?\n/));
    } catch {
      return [];
    }
  }

  /**
   * 그 차례에서 이 파일의 요청 전·후 보관본. 목록에 없는 경로면 null — 경로를 그대로 믿지 않고 목록과 맞춰 본다.
   * `rel` 은 '/' 구분 상대 경로(화면이 보낸 그대로 — 앞뒤 공백·'\' 정리는 부르는 쪽이 한다).
   */
  sides(workspaceId: number, turnId: number, rel: string): TurnSides | null {
    for (const it of this.manifest(workspaceId, turnId)) {
      if (it.path === rel) {
        const dir = this.#turnDir(workspaceId, turnId);
        const b = join(dir, 'before', rel);
        const a = join(dir, 'after', rel);
        return { before: isFileSync(b) ? b : null, after: isFileSync(a) ? a : null };
      }
    }
    return null;
  }

  /** 작업 공간 등록 해제·폴더 변경: 사본과 지점을 모두 지운다. */
  drop(workspaceId: number): Promise<void> {
    this.#known.clear();
    return this.#serial(workspaceId, async () => {
      await removeTree(this.#wsDir(workspaceId));
      this.#known.clear();
    });
  }

  // ---------------------------------------------------------------- 내부

  /** 오래된 지점을 지운다(차례 id 가 큰 것부터 {@link KEEP_TURNS} 개만 남긴다). */
  async #prune(workspaceId: number): Promise<void> {
    const turns = (await readdir(this.#wsDir(workspaceId)))
      .filter((n) => /^t\d+$/.test(n))
      .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
    for (const name of turns.slice(KEEP_TURNS)) {
      await removeTree(join(this.#wsDir(workspaceId), name));
    }
  }

  /** 같은 작업 공간의 일은 앞의 일이 끝난 뒤에 돈다(앞의 일이 실패해도). */
  #serial<T>(workspaceId: number, job: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(workspaceId) ?? Promise.resolve();
    const result = prev.then(job);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(workspaceId, tail);
    void tail.then(() => {
      if (this.#queues.get(workspaceId) === tail) {
        this.#queues.delete(workspaceId);
      }
    });
    return result;
  }
}

// ---------------------------------------------------------------- 처리 순서

/**
 * 떼어 두기는 지운 것·고친 것을 새 파일보다 먼저: 대소문자만 바꾼 이름(`a.md` → `A.md`, "A A.md" 가 "D a.md" 보다 앞에 온다)을
 * 대소문자를 가리지 않는 파일 시스템(macOS·Windows)에서 새 파일부터 처리하면, 사본의 옛 내용을 새 내용으로 덮은 뒤 그것을 「요청 전」으로 옮긴다.
 */
const CAPTURE_ORDER: Record<ChangeKind, number> = { D: 0, M: 1, A: 2 };
/** 되돌리기는 반대로 새 파일을 먼저 지운다: 같은 경우에 옛 이름을 먼저 되살리면 그것을 「다시 생긴 새 파일」로 보고 지운다. */
const REVERT_ORDER: Record<ChangeKind, number> = { A: 0, M: 1, D: 2 };

function inOrder(items: readonly ChangeItem[], order: Record<ChangeKind, number>): ChangeItem[] {
  return [...items].sort((a, b) => order[a.kind] - order[b.kind]); // 같은 종류 안에서는 목록 순서(안정 정렬)
}

/** "A|M|D 경로" 줄들 → 변경 목록. 형식이 맞지 않는 줄(「… 그 밖에 더 있음」 등)은 버리고, 같은 경로는 처음 것만. */
function parse(lines: readonly string[]): ChangeItem[] {
  const out: ChangeItem[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const kind = l[0];
    if (l.length > 2 && l[1] === ' ' && (kind === 'A' || kind === 'M' || kind === 'D')) {
      const path = l.slice(2);
      if (!seen.has(path)) {
        seen.add(path);
        out.push({ kind, path });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- 경로

/**
 * 보관 폴더(플랫폼 것) 안의 경로. 벗어나거나 그 폴더 자신이면 null. 목록의 경로는 플랫폼의 스냅샷에서 나온 것이고
 * 보관 폴더에는 플랫폼만 쓰므로 글자로만 본다(링크는 없다).
 */
function under(base: string, rel: string): string | null {
  const p = resolve(base, rel);
  const r = relative(base, p);
  return r !== '' && r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r) ? p : null;
}

/**
 * 작업 공간 폴더(세션이 쓰는 곳) 안의 경로. 실제 경로로 확인한다 — 세션이 폴더 자리에 바깥을 가리키는 링크를 두었으면,
 * 되돌리기가 그 링크를 따라 작업 공간 밖에 파일을 쓰거나 지울 수 있다. 벗어나거나 루트 자신이면 null.
 */
function userPath(root: string, rel: string): string | null {
  try {
    const p = resolveInside(root, rel);
    return p === root ? null : p;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 파일

/**
 * 보관 폴더 안으로 복사하고 원본의 수정 시각(스냅샷과 같은 ms 정수)을 단다 — 다음 맞춤 때 바뀌지 않은 파일을 다시 복사하지 않게.
 * Bun 의 copyFile 은 시각을 옮기지 않는다(실측). 시각은 복사 전에 읽는다: 복사 중에 원본이 바뀌면 사본이 옛 시각을 달아 다음 맞춤 때 다시 복사된다.
 * 대상 자리에 있던 것(옛 사본·파일이 폴더로 바뀐 자리의 빈 폴더)은 먼저 지운다 — 보관 폴더 안이라 안전하고, 읽기 전용 사본도 덮을 수 있다.
 */
async function copyKeepingTime(from: string, to: string): Promise<void> {
  const st = await stat(from);
  await mkdir(dirname(to), { recursive: true });
  await rm(to, { recursive: true, force: true, maxRetries: 3 });
  await copyFile(from, to);
  const mtime = new Date(stampOf(st).mtime);
  await utimes(to, mtime, mtime);
}

/**
 * 사용자 폴더로 되돌려 놓는다. 수정 시각은 옮기지 않고 지금 시각을 단다 — 옛 시각이 붙으면 그 사이에 만든 빌드 산출물보다 오래돼
 * make 같은 도구가 다시 빌드하지 않는다(Windows 의 복사는 시각까지 옮기므로 직접 단다).
 * 그 자리가 링크면(깨진 링크 포함) 링크를 지우고 일반 파일로 쓴다 — 링크를 따라 다른 곳에 쓰지 않게(Java 의 REPLACE_EXISTING 과 같다).
 */
async function restore(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  const l = await lstat(to).catch(() => null);
  if (l?.isSymbolicLink()) {
    await unlink(to);
  }
  await copyFile(from, to);
  const now = new Date();
  await utimes(to, now, now);
}

/** 내용이 같은가(크기를 먼저 본다 — 보관본은 {@link MAX_FILE_BYTES} 이하라 다 읽어도 된다). */
async function same(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([stat(a), stat(b)]);
  if (sa.size !== sb.size) {
    return false;
  }
  const [da, db] = await Promise.all([readFile(a), readFile(b)]);
  return da.equals(db);
}

/** 링크를 따라가서 있는가(Java `Files.exists`). */
async function exists(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null)) !== null;
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null))?.isFile() ?? false;
}

function isFileSync(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 폴더째 지운다. 실패하면 그대로 둔다(남은 것은 다음 정리 때 지운다). */
async function removeTree(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}
