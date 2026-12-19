import { type Dirent, existsSync, readdirSync, readFileSync, rmSync, type Stats, statSync, writeFileSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { realPath } from '@forgestead/agent-core/platform/real-path.ts';

import type {
  BrowseItem,
  BrowseResult,
  Crumb,
  FileDiffResult,
  FileResult,
  GitDiffResult,
  TreeItem as ListItem,
  TreeResult as ListResult,
} from '../api/workspace.ts';
import { DIFF_SAFE, HARDENING } from '../issue/git-runner.ts';

/** 응답 모양은 화면과 함께 쓰는 `api/workspace.ts` 에 있다. */
export type { BrowseItem, BrowseResult, Crumb, FileDiffResult, FileResult, GitDiffResult, ListItem, ListResult };

/**
 * 작업 공간 폴더 보기(읽기 전용): 폴더 한 단계 목록, 파일 내용, git 변경분, 그리고 요청 전후의 파일 스냅샷 비교(이번 차례에 바뀐 파일).
 * 모든 경로는 작업 공간 루트 기준 상대 경로('/' 구분)로 받고, {@link resolveInside} 가 루트 밖으로 나가는 경로
 * (.. · 절대 경로 · 바깥을 가리키는 링크)를 막는다. 화면에 돌려주는 경로도 OS 와 무관하게 '/' 로 잇는다.
 * Java `WorkspaceFiles` 를 옮긴 것이다 — 반환 키·문구·상한은 같다(화면이 그대로 읽는다 — 모양은 `api/workspace.ts`).
 */

/** 스냅샷에서 건너뛰는 폴더: 저장소 내부·의존성·빌드 산출물(파일이 많고 사람이 보는 변경이 아니다). 폴더 목록에서는 .git 만 숨긴다. */
export const SNAPSHOT_SKIP: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
  'target',
  'build',
  'dist',
  '.mypy_cache',
  '.pytest_cache',
  '.ipynb_checkpoints',
]);
export const MAX_SNAPSHOT_FILES = 30_000;
export const MAX_LIST = 1_000;
export const MAX_CHANGED = 200;
export const MAX_NAMES = 20_000;
export const MAX_TEXT_BYTES = 1_500_000;
export const MAX_IMAGE_BYTES = 20_000_000;
const MAX_DIFF_CHARS = 400_000;
const GIT_TIMEOUT_MS = 15_000;
/** 스냅샷에서 한꺼번에 부르는 stat 수. */
const STAT_CONCURRENCY = 16;

/**
 * Windows 에서 숨김 속성이 붙은 폴더(홈·드라이브 루트의 시스템 폴더와 옛 이름의 연결 폴더). Java 는 `Files.isHidden` 으로
 * 속성을 읽었지만 Bun 은 속성을 알려 주지 않아 이름으로 거른다(소문자로 비교).
 */
const WINDOWS_HIDDEN: ReadonlySet<string> = new Set([
  'appdata',
  'application data',
  'cookies',
  'local settings',
  'my documents',
  'my music',
  'my pictures',
  'my videos',
  'nethood',
  'printhood',
  'recent',
  'sendto',
  'start menu',
  'templates',
  'documents and settings',
  'programdata',
  'recovery',
  'system volume information',
  'config.msi',
  'msocache',
]);

// ---------------------------------------------------------------- 경로

/**
 * 루트 안의 경로로 풀어 준다(링크를 풀지 않은 절대 경로). 빈 값은 루트 자신. 루트를 벗어나면 {@link InputError}.
 * 앞의 '/'·'\' 는 떼고 상대 경로로 본다. 안쪽에서 끝나는 `..`(`a/b/..`)는 받는다.
 * 링크 확인은 실제 경로로 한다: 그 경로가 있으면 그것, 없으면 가장 가까운 있는 상위 폴더의 실제 경로가 루트의 실제 경로 안이어야 한다
 * (바깥을 가리키는 폴더 링크 아래의 아직 없는 파일도 막는다 — 되돌리기가 그 자리에 파일을 만들 수 있다).
 */
export function resolveInside(root: string, rel: string | null | undefined): string {
  let r = (rel ?? '').trim().replaceAll('\\', '/');
  while (r.startsWith('/')) {
    r = r.slice(1);
  }
  if (r.includes('\0')) {
    throw new InputError(`경로를 읽을 수 없습니다: ${rel ?? ''}`);
  }
  // ':' 는 Windows 의 드라이브 글자·대체 데이터 스트림(`a.txt:s`)이다. 유닉스에서는 평범한 파일 이름 글자라 막지 않는다
  if (isAbsolute(r) || (process.platform === 'win32' && r.includes(':'))) {
    throw new InputError('작업 공간 안의 상대 경로만 볼 수 있습니다.');
  }
  const base = resolve(root);
  const p = resolve(base, r);
  if (!within(base, p)) {
    throw new InputError('작업 공간 밖의 경로입니다.');
  }
  const existing = nearestExisting(p, base);
  if (existing === null || existing === base) {
    return p; // 루트가 없거나(부르는 쪽이 「없습니다」로 답한다) 루트 자신까지 올라왔다
  }
  let inside: boolean;
  try {
    inside = within(realPath(base), realPath(existing));
  } catch {
    throw new InputError(`경로를 열 수 없습니다: ${rel ?? ''}`);
  }
  if (!inside) {
    throw new InputError('작업 공간 밖을 가리키는 링크입니다.');
  }
  return p;
}

/** 루트 기준 상대 경로('/' 구분). */
export function relPath(root: string, p: string): string {
  return relative(resolve(root), resolve(p)).split(sep).join('/');
}

/** `target` 이 `base` 자신이거나 그 안인가(경로 글자 기준 — 실제 경로로 보려면 둘 다 {@link realPath} 로 바꿔 넘긴다). */
function within(base: string, target: string): boolean {
  const r = relative(base, target);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/** `p` 또는 그 상위 중 실제로 있는 가장 가까운 것(`base` 에서 멈춘다). `base` 도 없으면 null. */
function nearestExisting(p: string, base: string): string | null {
  let cur = p;
  while (!existsSync(cur)) {
    if (cur === base) {
      return null;
    }
    const up = dirname(cur);
    if (up === cur) {
      return null;
    }
    cur = up;
  }
  return cur;
}

// ---------------------------------------------------------------- 폴더 찾아보기(작업 공간을 등록할 때: 이 PC 의 폴더를 고른다)

/**
 * 등록할 폴더를 고르기 위한 한 단계 목록: 하위 폴더 이름만 보여 준다(파일 내용·이름은 싣지 않는다). 숨김 폴더(. 이나 $ 로 시작)는 뺀다.
 * `dir` 이 비었거나 없는 경로면 `start`(기본 위치)에서 시작한다.
 */
export function browse(dir: string | null | undefined, start: string): BrowseResult {
  let d = (dir ?? '').trim();
  if (d.length >= 2 && d.startsWith('"') && d.endsWith('"')) {
    d = d.slice(1, -1).trim();
  }
  let p: string | null = null;
  if (d !== '' && !d.includes('\0') && isAbsolute(d) && isDirectory(d)) {
    try {
      p = realPath(d);
    } catch {
      p = null;
    }
  }
  const missing = d !== '' && p === null;
  if (p === null) {
    try {
      p = realPath(start);
    } catch {
      p = resolve(homedir());
    }
  }
  const here = p;
  const items: BrowseItem[] = [];
  let more = false;
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(here, { withFileTypes: true });
  } catch {
    // 읽을 수 없는 폴더(권한): 빈 목록으로 보여 준다
  }
  for (const e of entries) {
    const name = e.name;
    const c = join(here, name);
    if (!(e.isDirectory() || (e.isSymbolicLink() && isDirectory(c)))) {
      continue;
    }
    if (name.startsWith('.') || name.startsWith('$') || hiddenOnWindows(name)) {
      continue;
    }
    if (items.length >= MAX_LIST) {
      more = true;
      break;
    }
    items.push({ name, path: c, git: existsSync(join(c, '.git')) });
  }
  items.sort((a, b) => compareText(a.name.toLowerCase(), b.name.toLowerCase()));
  const crumbs: Crumb[] = [];
  for (let c = here; ;) {
    crumbs.unshift({ name: basename(c) || c, path: c });
    const up = dirname(c);
    if (up === c) {
      break;
    }
    c = up;
  }
  const parent = dirname(here) === here ? null : dirname(here);
  return {
    dir: here,
    parent,
    crumbs,
    items,
    more,
    roots: driveRoots(),
    git: existsSync(join(here, '.git')),
    claudeMd: isFile(join(here, 'CLAUDE.md')),
    ...(missing ? { missing: d } : {}),
  };
}

function hiddenOnWindows(name: string): boolean {
  return process.platform === 'win32' && WINDOWS_HIDDEN.has(name.toLowerCase());
}

/** 드라이브 루트. Windows 는 있는 드라이브(C: ~ Z:), 그 밖은 '/'. */
function driveRoots(): string[] {
  if (process.platform !== 'win32') {
    return ['/'];
  }
  const out: string[] = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    if (existsSync(root)) {
      out.push(root);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 폴더 목록(한 단계)

/** 폴더 한 단계: 폴더 먼저, 이름순. `.git` 은 숨긴다. 링크는 따라가서 보여 준다(바깥을 가리키면 펼칠 때 {@link resolveInside} 가 막는다). */
export function list(root: string, rel: string | null | undefined): ListResult {
  const dir = resolveInside(root, rel);
  if (!isDirectory(dir)) {
    throw new InputError(`폴더가 없습니다: ${rel ?? ''}`);
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    throw new InputError(`폴더를 읽을 수 없습니다: ${rel ?? ''}`);
  }
  const items: ListItem[] = [];
  let more = false;
  for (const name of names) {
    if (name === '.git') {
      continue;
    }
    if (items.length >= MAX_LIST) {
      more = true;
      break;
    }
    const p = join(dir, name);
    let st: Stats;
    try {
      st = statSync(p);
    } catch {
      continue; // 깨진 링크 등
    }
    const isDir = st.isDirectory();
    items.push({ name, path: relPath(root, p), dir: isDir, size: isDir ? 0 : st.size, mtime: millis(st.mtimeMs) });
  }
  items.sort((a, b) => (a.dir === b.dir ? compareText(a.name.toLowerCase(), b.name.toLowerCase()) : a.dir ? -1 : 1));
  return { dir: relPath(root, dir), items, more };
}

// ---------------------------------------------------------------- 파일 내용

/** 화면에 그림으로 보여 줄 수 있는 형식의 MIME(아니면 null). svg 는 스크립트를 담을 수 있어 그림으로 내보내지 않는다(글로 본다). */
export function imageType(name: string): string | null {
  const n = name.toLowerCase();
  if (n.endsWith('.png')) {
    return 'image/png';
  }
  if (n.endsWith('.jpg') || n.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (n.endsWith('.gif')) {
    return 'image/gif';
  }
  if (n.endsWith('.webp')) {
    return 'image/webp';
  }
  return null;
}

/**
 * 파일 내용. 글이면 `text`, 그림이면 `image`(바이트는 raw 로), 너무 크면 `tooBig`, 글이 아니면 `binary`.
 * `ifMtime` 이 지금 수정 시각과 같으면 내용을 싣지 않고 `unchanged`(화면의 주기 갱신용).
 */
export function read(root: string, rel: string | null | undefined, ifMtime: number): FileResult {
  const p = resolveInside(root, rel);
  const st = statOrNull(p);
  if (st === null || !st.isFile()) {
    throw new InputError(`파일이 없습니다: ${rel ?? ''}`);
  }
  const mtime = millis(st.mtimeMs);
  const out: FileResult = { path: relPath(root, p), name: basename(p), size: st.size, mtime };
  if (ifMtime > 0 && ifMtime === mtime) {
    return { ...out, unchanged: true };
  }
  if (imageType(out.name) !== null) {
    return { ...out, image: true };
  }
  if (st.size > MAX_TEXT_BYTES) {
    return { ...out, tooBig: true };
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(p);
  } catch {
    throw new InputError(`파일을 읽을 수 없습니다: ${rel ?? ''}`);
  }
  if (isBinary(bytes)) {
    return { ...out, binary: true };
  }
  return { ...out, text: bytes.toString('utf8') };
}

/**
 * 그림 파일의 경로(화면의 raw 응답용 — Java `WorkspaceService.image`). 그림 형식(png·jpg·gif·webp)이 아니거나
 * {@link MAX_IMAGE_BYTES} 를 넘으면 {@link InputError}. 응답의 Content-Type 은 {@link imageType}.
 */
export function imageFile(root: string, rel: string | null | undefined): string {
  const p = resolveInside(root, rel);
  const st = statOrNull(p);
  if (st === null || !st.isFile() || imageType(basename(p)) === null || st.size > MAX_IMAGE_BYTES) {
    throw new InputError(`볼 수 있는 그림 파일이 아닙니다: ${rel ?? ''}`);
  }
  return p;
}

/** 앞머리(8,000바이트)에 NUL 바이트가 있으면 글이 아니다. */
export function isBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- 스냅샷(이번 차례에 바뀐 파일)

/** 파일 하나의 수정 시각(ms 정수)·크기. */
export interface FileStamp {
  readonly mtime: number;
  readonly size: number;
}

/** 폴더 전체의 (상대 경로('/' 구분) → 수정 시각·크기). */
export type Snapshot = Map<string, FileStamp>;

/**
 * 수정 시각(ms)을 정수로. 버리지 않고 반올림하는 이유: 되돌리기 사본에 이 값을 수정 시각으로 달았다가 다시 읽으면
 * 소수 변환 오차가 위아래로 조금 붙는데, 반올림이면 같은 정수로 돌아온다(버리면 1ms 아래로 떨어질 수 있다).
 */
function millis(mtimeMs: number): number {
  return Math.round(mtimeMs);
}

/** stat 결과의 수정 시각·크기(스냅샷과 같은 기준). */
export function stampOf(st: Pick<Stats, 'mtimeMs' | 'size'>): FileStamp {
  return { mtime: millis(st.mtimeMs), size: st.size };
}

/**
 * 폴더 전체의 (상대 경로 → 수정 시각·크기). 파일이 {@link MAX_SNAPSHOT_FILES} 를 넘거나 루트를 읽지 못하면 null(변경 표시를 생략한다).
 * 링크는 따라가지 않고 일반 파일만 담는다(Java `walkFileTree` 와 같다).
 *
 * stat 은 일반 파일마다 한 번만 부른다: 폴더·종류 구분은 목록(`readdir` 의 종류)으로 하고, 크기·시각은 stat 으로만 얻을 수 있다.
 * stat 이 느린 호스트가 있어(Java 에서 4,700개에 17초를 잰 적이 있다) 여럿을 함께 부르고, 비동기로 해서 그동안 서버가 멈추지 않게 한다.
 */
export async function snapshot(root: string): Promise<Snapshot | null> {
  const base = resolve(root);
  const walked = await walkFiles(base, MAX_SNAPSHOT_FILES);
  if (walked === null || walked.over) {
    return null;
  }
  const out: Snapshot = new Map();
  await eachLimit(walked.files, STAT_CONCURRENCY, async (rel) => {
    try {
      const st = await lstat(join(base, rel));
      if (st.isFile()) {
        out.set(rel, stampOf(st));
      }
    } catch {
      // 목록을 읽은 뒤에 지워진 파일
    }
  });
  return out;
}

/** 두 스냅샷의 차이: "A 경로"(새 파일) · "M 경로"(수정) · "D 경로"(삭제), 경로순, 최대 `max` 줄(넘으면 끝에 안내 한 줄). 되돌리기 지점은 잘리지 않은 전체가 필요해 `Infinity` 를 준다. */
export function changes(before: Snapshot | null | undefined, after: Snapshot | null | undefined, max: number = MAX_CHANGED): string[] {
  if (before == null || after == null) {
    return [];
  }
  const names = [...new Set([...before.keys(), ...after.keys()])].sort(compareText);
  const out: string[] = [];
  for (const n of names) {
    const b = before.get(n);
    const a = after.get(n);
    const kind = b === undefined ? 'A' : a === undefined ? 'D' : a.mtime !== b.mtime || a.size !== b.size ? 'M' : null;
    if (kind !== null) {
      if (out.length >= max) {
        out.push('… 그 밖에 더 있음');
        break;
      }
      out.push(`${kind} ${n}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 파일 이름 목록(이름으로 찾기)

/**
 * 폴더 전체의 파일 경로(상대 경로, 대소문자 무시 경로순). 화면의 「파일 찾기」가 한 번 받아 두고 이름으로 거른다.
 * 의존성·빌드 폴더는 스냅샷과 같은 기준으로 건너뛰고, {@link MAX_NAMES} 를 넘으면 거기까지만(`more=true`).
 */
export async function names(root: string): Promise<{ files: string[]; more: boolean }> {
  const walked = await walkFiles(resolve(root), MAX_NAMES);
  if (walked === null) {
    throw new InputError('폴더를 읽을 수 없습니다.');
  }
  return { files: walked.files.sort((a, b) => compareText(a.toLowerCase(), b.toLowerCase())), more: walked.over };
}

/**
 * 일반 파일의 상대 경로('/' 구분)를 모은다. {@link SNAPSHOT_SKIP} 폴더는 들어가지 않고 링크는 따라가지 않는다.
 * `max` 를 넘으면 거기서 멈추고 `over`. 루트를 읽지 못하면 null, 읽지 못하는 하위 폴더(권한)는 건너뛴다.
 */
async function walkFiles(base: string, max: number): Promise<{ files: string[]; over: boolean } | null> {
  const files: string[] = [];
  const dirs: string[] = [''];
  while (dirs.length > 0) {
    const rel = dirs.pop() as string;
    let entries: Dirent[];
    try {
      entries = await readdir(rel === '' ? base : join(base, rel), { withFileTypes: true });
    } catch {
      if (rel === '') {
        return null;
      }
      continue;
    }
    for (const e of entries) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!SNAPSHOT_SKIP.has(e.name)) {
          dirs.push(r);
        }
      } else if (e.isFile()) {
        if (files.length >= max) {
          return { files, over: true };
        }
        files.push(r);
      }
    }
  }
  return { files, over: false };
}

// ---------------------------------------------------------------- 차례의 변경분(되돌리기 지점의 요청 전·후 파일 비교)

/**
 * 두 파일의 차이(통합 diff). 저장소가 아니어도 되도록 `git diff --no-index` 를 쓴다(없는 쪽(null)은 빈 파일과 비교).
 * git 이 없으면 `error`.
 */
export async function fileDiff(before: string | null, after: string | null): Promise<FileDiffResult> {
  let empty: string | null = null;
  try {
    if (before === null || after === null) {
      empty = join(tmpdir(), `dev-agent-empty-${crypto.randomUUID()}.txt`);
      writeFileSync(empty, '', { flag: 'wx' });
    }
    const a = before ?? (empty as string);
    const b = after ?? (empty as string);
    if (statSync(a).size > MAX_TEXT_BYTES || statSync(b).size > MAX_TEXT_BYTES) {
      return { error: '파일이 커서 변경분을 비교하지 않습니다.' };
    }
    // diff 가 있으면 종료 코드 1 이다(--no-index 의 정상 결과)
    const d = await git(dirname(a), true, 'diff', '--no-index', '--no-color', ...DIFF_SAFE, '--', a, b);
    if (d === null) {
      return { error: '변경분을 비교하지 못했습니다(git 을 실행할 수 없습니다).' };
    }
    // 파일 머리(diff --git · --- · +++)에는 보관 폴더의 절대 경로가 들어 있다: 내보내지 않고 첫 변경 묶음(@@)부터만 싣는다
    let diff = d.replaceAll('\r\n', '\n');
    const at = diff.startsWith('@@') ? 0 : diff.indexOf('\n@@');
    diff = at < 0 ? '' : diff.slice(at === 0 ? 0 : at + 1);
    if (diff.length > MAX_DIFF_CHARS) {
      return { git: true, diff: diff.slice(0, MAX_DIFF_CHARS), truncated: true };
    }
    return { git: true, diff };
  } catch {
    return { error: '변경분을 비교하지 못했습니다.' };
  } finally {
    if (empty !== null) {
      rmSync(empty, { force: true, maxRetries: 3 });
    }
  }
}

// ---------------------------------------------------------------- git 변경분

/**
 * 마지막 커밋 대비 이 파일의 변경분(작업트리 diff). git 저장소가 아니거나 커밋이 없으면 `git=false`.
 * 커밋된 적 없는 새 파일은 diff 가 비므로 `untracked=true` 로 알린다.
 */
export async function gitDiff(root: string, rel: string | null | undefined): Promise<GitDiffResult> {
  const p = resolveInside(root, rel);
  const r = relPath(root, p);
  // git 을 한 번만 부른다(Windows 에서는 git 실행이 건당 1초를 넘기도 한다): 저장소가 아니거나 커밋이 없으면 이 diff 가 실패한다
  const d = await git(root, false, 'diff', '--no-color', ...DIFF_SAFE, 'HEAD', '--', r);
  if (d === null) {
    return { path: r, git: false };
  }
  let untracked: boolean | undefined;
  if (d.trim() === '') {
    const st = await git(root, false, 'status', '--porcelain', '--', r);
    untracked = st !== null && st.startsWith('??');
  }
  const cut = d.length > MAX_DIFF_CHARS;
  return {
    path: r,
    git: true,
    ...(untracked === undefined ? {} : { untracked }),
    ...(cut ? { truncated: true as const } : {}),
    diff: cut ? d.slice(0, MAX_DIFF_CHARS) : d,
  };
}

/**
 * git 실행(조회 전용). 성공하면 표준 출력, 실패(저장소 아님·git 없음·시간 초과)면 null.
 * `diffExit` 가 true 면 종료 코드 1(차이 있음 — `--no-index` 의 정상 결과)도 성공으로 본다.
 * 작업 공간의 `.git/config` 는 세션이 고칠 수 있으므로 fsmonitor·외부 diff·textconv 같은 명령 실행 설정을 끈다(`HARDENING`·`DIFF_SAFE`).
 */
async function git(cwd: string, diffExit: boolean, ...args: string[]): Promise<string | null> {
  const env = cleanEnv(); // 앱 비밀 변수는 넘기지 않는다
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0'; // 조회가 저장소의 index.lock 을 잡지 않게(세션이 git 을 쓰는 중일 수 있다)
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_EXTERNAL_DIFF']) {
    delete env[key]; // 앱을 띄운 환경의 값이 다른 저장소·명령을 가리키지 않게
  }
  let child: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;
  try {
    child = Bun.spawn(['git', ...HARDENING, '-c', 'core.quotepath=false', ...args], {
      cwd,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  } catch {
    return null; // git 이 없거나 폴더가 없다
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, GIT_TIMEOUT_MS);
  try {
    const [out, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (timedOut) {
      return null;
    }
    return code === 0 || (diffExit && code === 1) ? out : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- 내부

/** Java `String.compareTo` 와 같은 순서(UTF-16 코드 단위). `localeCompare` 는 순서가 달라 쓰지 않는다. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function statOrNull(p: string): Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function isDirectory(p: string): boolean {
  return statOrNull(p)?.isDirectory() ?? false;
}

function isFile(p: string): boolean {
  return statOrNull(p)?.isFile() ?? false;
}

/** 항목마다 `job` 을 부르되 한꺼번에 `limit` 개까지만. */
async function eachLimit<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await job(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
