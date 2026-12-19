import { esc } from '../../lib/md-lite.ts';

/**
 * Diff 탭의 계산(순수 함수 — 시험한다). 옛 `agent.html` 의 `parseDiff`·`dfTree`·`hl*`·`dfFill` 과 같은 규칙.
 *
 * - 서버가 주는 git diff/show 출력을 파일 단위로 나눈다. 줄은 펼칠 때 그린다(`fileBodyHtml`) — 큰 diff 도 처음엔 파일 목록만 DOM 에 있다.
 * - 문법 강조(highlight.js — 공식 배포본을 `/vendor/highlight/` 에 고정, `highlight.ts` 가 처음 쓸 때 읽는다): 확장자로 언어를 정하고
 *   hunk 마다 수정 전 쪽(공통+삭제)과 수정 후 쪽(공통+추가)을 이어서 한 번에 칠한 뒤 줄로 나눈다(여러 줄 주석이 줄마다 이어진다).
 *   결과에 `hljs-`·`language-` span 밖의 태그나 짝이 맞지 않는 span 이 보이면 그 파일은 평문, 2,000줄·200,000자를 넘어도 평문.
 *   색은 CSS 변수 `--hl-*` 라 테마를 바꿔도 다시 그리지 않는다.
 */

export type FileTag = '' | '신규' | '삭제' | '이름 변경' | '바이너리';

export interface DiffFile {
  readonly path: string;
  /** hunk 머리(`@@`)부터의 줄(파일 머리 — index·---·+++ — 는 뺐다) */
  readonly lines: readonly string[];
  readonly add: number;
  readonly del: number;
  readonly tag: FileTag;
}

export interface ParsedDiff {
  /** 첫 파일 앞의 줄(git show 의 commit·Author·메시지) */
  readonly head: readonly string[];
  readonly files: readonly DiffFile[];
}

/** git diff/show 출력을 파일 단위로 나눈다. 파일 머리(index·---·+++)는 버리고 추가/삭제 줄 수를 센다. */
export function parseDiff(text: string): ParsedDiff {
  const head: string[] = [];
  const files: { path: string; lines: string[]; add: number; del: number; tag: FileTag }[] = [];
  let f: (typeof files)[number] | null = null;
  let hunk = false;
  for (const l of text.replace(/\r/g, '').replace(/\n+$/, '').split('\n')) {
    if (l.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(l);
      f = { path: m !== null ? (m[2] ?? '') : l.slice(11), lines: [], add: 0, del: 0, tag: '' };
      files.push(f);
      hunk = false;
      continue;
    }
    if (f === null) {
      head.push(l);
      continue;
    }
    if (l.startsWith('@@')) {
      hunk = true;
      f.lines.push(l);
      continue;
    }
    if (!hunk) {
      if (l.startsWith('new file')) {
        f.tag = '신규';
      } else if (l.startsWith('deleted file')) {
        f.tag = '삭제';
      } else if (l.startsWith('rename from')) {
        f.tag = '이름 변경';
      } else if (l.startsWith('Binary files')) {
        f.tag = '바이너리';
      }
      continue;
    }
    if (l[0] === '+') {
      f.add++;
    } else if (l[0] === '-') {
      f.del++;
    }
    f.lines.push(l);
  }
  return { head, files };
}

/** 전체 줄 수가 이 이하면 처음부터 모두 펼친다 */
export const AUTO_OPEN_MAX_LINES = 400;
/** 파일이 이보다 많으면 파일 이름 거르기 칸 */
export const FILTER_MIN_FILES = 9;
/** 파일이 이 이상이면 왼쪽에 변경 파일 트리 */
export const TREE_MIN_FILES = 4;

export function diffTotals(files: readonly DiffFile[]): { readonly add: number; readonly del: number; readonly lines: number } {
  return files.reduce((a, f) => ({ add: a.add + f.add, del: a.del + f.del, lines: a.lines + f.lines.length }), {
    add: 0,
    del: 0,
    lines: 0,
  });
}

// ---------------------------------------------------------------- 변경 파일 트리

export interface TreeFile {
  /** 파일 순번(`files` 의 자리) */
  readonly i: number;
  readonly name: string;
  readonly f: DiffFile;
}

export interface TreeDir {
  /** 폴더 이름(파일 없이 하위 폴더 하나만 가진 폴더는 `a/b/c` 로 합친다) */
  readonly name: string;
  readonly dirs: readonly TreeDir[];
  readonly files: readonly TreeFile[];
}

/** 변경 파일을 폴더 트리로. 폴더는 이름순, 파일은 diff 순서. */
export function diffTree(files: readonly DiffFile[]): TreeDir {
  interface Node {
    d: Map<string, Node>;
    f: TreeFile[];
  }
  const root: Node = { d: new Map(), f: [] };
  files.forEach((f, i) => {
    const ps = f.path.split('/');
    let n = root;
    for (const p of ps.slice(0, -1)) {
      let c = n.d.get(p);
      if (c === undefined) {
        c = { d: new Map(), f: [] };
        n.d.set(p, c);
      }
      n = c;
    }
    n.f.push({ i, f, name: ps[ps.length - 1] ?? f.path });
  });
  const walk = (name: string, n: Node): TreeDir => ({
    name,
    dirs: [...n.d.keys()].sort().map((k) => {
      let label = k;
      let c = n.d.get(k) as Node;
      while (c.f.length === 0 && c.d.size === 1) {
        const [only, next] = [...c.d.entries()][0] as [string, Node];
        label += `/${only}`;
        c = next;
      }
      return walk(label, c);
    }),
    files: n.f,
  });
  return walk('', root);
}

/** 트리 폴더에 보이는 파일이 하나라도 있는가(거르기) */
export function dirHasVisible(d: TreeDir, visible: (i: number) => boolean): boolean {
  return d.files.some((x) => visible(x.i)) || d.dirs.some((c) => dirHasVisible(c, visible));
}

/** 파일 이름 거르기(경로에 포함, 대소문자 무시). 빈 글이면 전부. */
export function fileMatches(f: Pick<DiffFile, 'path'>, q: string): boolean {
  const k = q.trim().toLowerCase();
  return k === '' || f.path.toLowerCase().includes(k);
}

// ---------------------------------------------------------------- 문법 강조

/** highlight.js 에서 쓰는 것만 */
export interface Highlighter {
  getLanguage(name: string): unknown;
  highlight(code: string, opts: { readonly language: string; readonly ignoreIllegals: boolean }): { readonly value: string };
}

export const HL_MAX_LINES = 2000;
export const HL_MAX_CHARS = 200_000;

const HL_LANG: ReadonlyMap<string, string> = new Map(
  Object.entries({
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascript',
    py: 'python',
    sql: 'sql',
    yml: 'yaml',
    yaml: 'yaml',
    xml: 'xml',
    html: 'xml',
    htm: 'xml',
    css: 'css',
    md: 'markdown',
    gradle: 'groovy',
    sh: 'bash',
    bash: 'bash',
    json: 'json',
    properties: 'properties',
  }),
);

/** 파일 경로의 확장자(마지막 조각, 대소문자 무시)로 언어를 고른다. 모르거나 라이브러리에 없으면 null(평문). 자동 감지는 쓰지 않는다. */
export function hlLang(path: string, hl: Highlighter | null): string | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0 || hl === null) {
    return null;
  }
  const lang = HL_LANG.get(base.slice(dot + 1).toLowerCase());
  return lang !== undefined && hl.getLanguage(lang) ? lang : null;
}

/** 강조를 포기하는 이유(경고 한 줄에 쓴다) */
class HlFail extends Error {}

/**
 * 강조 결과에서 태그로 인정하는 것: class 가 `hljs-[a-z0-9_. -]*` 또는 `language-[a-z0-9-]+`(JSX·html 속 script/style 의 하위 언어)인
 * span 열기와 `</span>`. 그 밖의 `<` 는 전부 거부 대상이다.
 */
const HL_TOKEN = /<span class="(hljs-[a-z0-9_. -]*|language-[a-z0-9-]+)">|<\/span>|\n|[^<\n]+|</g;

/** 강조 HTML 을 줄 단위로 나눈다. 줄 끝에서 열린 span 을 닫고 다음 줄 앞에서 같은 class 로 다시 연다. 허용 밖 태그·짝 불일치면 HlFail. */
export function hlSplit(html: string): string[] {
  const lines: string[] = [];
  const open: string[] = [];
  let cur = '';
  for (const m of html.matchAll(HL_TOKEN)) {
    const t = m[0];
    if (t === '<') {
      throw new HlFail('unexpected markup');
    }
    if (t === '\n') {
      lines.push(cur + '</span>'.repeat(open.length));
      cur = open.map((c) => `<span class="${c}">`).join('');
    } else if (t === '</span>') {
      if (open.length === 0) {
        throw new HlFail('unbalanced span');
      }
      open.pop();
      cur += t;
    } else {
      if (m[1] !== undefined) {
        open.push(m[1]);
      }
      cur += t;
    }
  }
  if (open.length > 0) {
    throw new HlFail('unbalanced span');
  }
  lines.push(cur);
  return lines;
}

/** 줄 배열(접두 문자 뗀 원문)을 이어서 한 번 칠하고 줄로 나눈다. 줄 수가 달라지면 HlFail. */
function hlRun(texts: readonly string[], lang: string, hl: Highlighter): string[] {
  if (texts.length === 0) {
    return [];
  }
  const rows = hlSplit(hl.highlight(texts.join('\n'), { language: lang, ignoreIllegals: true }).value);
  if (rows.length !== texts.length) {
    throw new HlFail('line count mismatch');
  }
  return rows;
}

/** hunk 하나: 수정 전 쪽(공통+삭제)·수정 후 쪽(공통+추가)을 따로 칠해 줄별 결과를 `res` 에 넣는다. */
function hlHunk(L: readonly string[], from: number, to: number, lang: string, hl: Highlighter, res: (string | null)[]): void {
  const oldT: string[] = [];
  const oldI: number[] = [];
  const newT: string[] = [];
  const newI: number[] = [];
  for (let i = from; i < to; i++) {
    const line = L[i] ?? '';
    const c = line[0];
    if (c === '\\') {
      continue;
    }
    if (c !== '+') {
      oldT.push(line.slice(1));
      oldI.push(i);
    }
    if (c !== '-') {
      newT.push(line.slice(1));
      newI.push(i);
    }
  }
  const o = hlRun(oldT, lang, hl);
  const n = hlRun(newT, lang, hl);
  oldI.forEach((i, k) => {
    if ((L[i] ?? '')[0] === '-') {
      res[i] = o[k] ?? null;
    }
  });
  newI.forEach((i, k) => {
    res[i] = n[k] ?? null;
  });
}

/** 파일 전체: `f.lines` 와 같은 길이의 배열(줄별 강조 HTML, 칠하지 않는 줄은 null). 실패하면 HlFail. */
export function hlFile(f: Pick<DiffFile, 'lines'>, lang: string, hl: Highlighter): (string | null)[] {
  const L = f.lines;
  const res: (string | null)[] = new Array<string | null>(L.length).fill(null);
  let from = -1;
  for (let i = 0; i <= L.length; i++) {
    if (i < L.length && (L[i] ?? '')[0] !== '@') {
      continue;
    }
    if (from >= 0) {
      hlHunk(L, from, i, lang, hl, res);
    }
    from = i + 1;
  }
  return res;
}

export interface HlResult {
  /** 줄별 강조 HTML(이스케이프된 것) 또는 null(평문) */
  readonly rows: readonly (string | null)[] | null;
  /** 크기 때문에 강조를 생략했다(「큰 파일 — 문법 강조 생략」) */
  readonly big: boolean;
  /** 강조하려다 포기한 이유(경고 한 줄) */
  readonly fail: string | null;
}

/** 파일을 칠할지 정한다. 예외·검사 실패는 평문(이유를 돌려준다). */
export function hlPrepare(f: DiffFile, hl: Highlighter | null): HlResult {
  const lang = hlLang(f.path, hl);
  if (lang === null || hl === null) {
    return { rows: null, big: false, fail: null };
  }
  if (f.lines.length > HL_MAX_LINES || f.lines.reduce((a, l) => a + l.length, 0) > HL_MAX_CHARS) {
    return { rows: null, big: true, fail: null };
  }
  try {
    return { rows: hlFile(f, lang, hl), big: false, fail: null };
  } catch (e) {
    return { rows: null, big: false, fail: e instanceof HlFail ? e.message : 'exception' };
  }
}

/**
 * 파일 묶음을 펼칠 때 그리는 줄(왼쪽 두 칸 = 수정 전/후 줄 번호). 코드 글자는 강조 결과(이스케이프된 HTML)이거나 이스케이프한 평문.
 */
export function fileBodyHtml(f: Pick<DiffFile, 'lines'>, rows: readonly (string | null)[] | null, big: boolean): string {
  const code = (l: string, k: number) => {
    const r = rows?.[k];
    return r !== null && r !== undefined ? esc(l[0] || ' ') + r : esc(l) || ' ';
  };
  let o = 0;
  let n = 0;
  let h = big ? '<div class="l meta">큰 파일 — 문법 강조 생략</div>' : '';
  f.lines.forEach((l, k) => {
    const c = l[0];
    if (c === '@') {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
      if (m !== null) {
        o = Number(m[1]);
        n = Number(m[2]);
      }
      h += `<div class="l hunk">${esc(l)}</div>`;
    } else if (c === '+') {
      h += `<div class="l add"><i></i><i>${n++}</i>${code(l, k)}</div>`;
    } else if (c === '-') {
      h += `<div class="l del"><i>${o++}</i><i></i>${code(l, k)}</div>`;
    } else if (c === '\\') {
      h += `<div class="l meta">${esc(l)}</div>`;
    } else {
      h += `<div class="l"><i>${o++}</i><i>${n++}</i>${code(l, k)}</div>`;
    }
  });
  return `<div class="w">${h || '<div class="l meta">표시할 줄이 없습니다(바이너리이거나 내용 변경 없음)</div>'}</div>`;
}
