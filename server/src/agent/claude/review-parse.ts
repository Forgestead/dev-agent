import type { ReviewEngine, ReviewLevel, ReviewSeverity } from '../../api/agent.ts';
import type { ReviewFinding } from '../coding-agent.ts';

/**
 * 리뷰 원문을 지적 목록으로 푼다(순수 함수). 원문 형식을 아는 곳은 여기뿐이다 — 기능 코드는 푼 결과(`ReviewFinding`)만 본다.
 *
 * 받는 형식(Claude Code 2.1.337 의 `/code-review` 실측 + 내장 리뷰어·규칙 차례의 출력 틀):
 * - low: 줄마다 `path:line — important|pre_existing|nit — 설명`, 지적이 없으면 `(none)`.
 * - medium·내장·규칙: ```json 배열(`file`·`line`·`summary`·`failure_scenario`·`severity`), 없으면 `[]`. 앞뒤에 산문이 붙기도 한다.
 *
 * **읽지 못한 것을 「지적 없음」으로 만들지 않는다**: 형식을 모르는 글, 심각도를 모르는 항목, 파일이 빠진 항목이 하나라도 있으면
 * null(못 읽음)이다 — 항목 하나를 조용히 버리면 그것이 important 였을 때 판정이 「통과」로 뒤집힌다.
 */

/** 그 수준의 출력 상한(`/code-review` 의 프롬프트에 적힌 수 — low 4·medium 10). 내장·규칙 차례는 우리 프롬프트가 10 으로 묶는다. */
const CAPS: Readonly<Record<ReviewLevel, number>> = { low: 4, medium: 10 };
export const BUILTIN_CAP = 10;

/** 지적 수가 출력 상한에 닿았는가(더 있었는데 잘렸을 수 있다). */
export function isCapped(count: number, engine: ReviewEngine, level: ReviewLevel): boolean {
  return count >= (engine === 'code-review' ? CAPS[level] : BUILTIN_CAP);
}

const SEVERITIES: Readonly<Record<string, ReviewSeverity>> = {
  important: 'important',
  pre_existing: 'pre_existing',
  'pre-existing': 'pre_existing',
  preexisting: 'pre_existing',
  nit: 'nit',
};

/** 살펴볼 원문의 상한. 넘으면 못 읽은 것으로 본다(리뷰 원문은 길어야 수만 자다). */
const RAW_MAX = 400_000;
/** 맨 JSON 배열을 찾을 때 시도할 `[` 의 수. */
const BRACKET_TRIES = 200;

/**
 * 원문을 지적 목록으로. 못 읽으면 null, 지적이 없다고 읽히면 빈 목록.
 *
 * @param cwd 작업트리 경로(여러 표기를 줄 수 있다 — macOS 는 `/var/…` 와 링크를 푼 `/private/var/…`). 그 아래의 절대 경로를 상대 경로로 바꾼다.
 */
export function parseFindings(raw: string | null | undefined, cwd: string | readonly string[]): ReviewFinding[] | null {
  if (typeof raw !== 'string' || raw.length > RAW_MAX) {
    return null;
  }
  const text = raw.trim();
  if (text === '') {
    return null;
  }
  const roots = typeof cwd === 'string' ? [cwd] : cwd;
  const array = jsonArray(text);
  return array === null ? fromLines(text, roots) : fromJson(array, roots);
}

// ---------------------------------------------------------------- JSON 배열

/**
 * 원문에서 지적 배열을 찾는다: 첫 ``` 블록 중 배열로 읽히는 것, 없으면 첫 `[` 부터 짝이 맞는 `]` 까지.
 * 배열이 없으면 null(줄 형식을 본다).
 */
function jsonArray(text: string): unknown[] | null {
  for (const body of fencedBlocks(text)) {
    const parsed = tryArray(body.trim());
    if (parsed !== null) {
      return parsed;
    }
  }
  // 블록 밖(또는 블록이 없는 글)의 맨 배열. 산문 안의 `[…]`(링크·목록)는 배열로 읽히지 않으면 건너뛴다
  let from = 0;
  for (let tries = 0; tries < BRACKET_TRIES; tries++) {
    const open = text.indexOf('[', from);
    if (open < 0) {
      break;
    }
    const close = matchingBracket(text, open);
    if (close < 0) {
      break;
    }
    const parsed = tryArray(text.slice(open, close + 1));
    if (parsed !== null && (parsed.length === 0 ? looksEmptyAnswer(text, open, close) : parsed.every(isRecord))) {
      return parsed;
    }
    from = open + 1;
  }
  return null;
}

/** ``` 로 감싼 블록의 내용들(언어 이름 줄은 뺀다). */
function fencedBlocks(text: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const open = text.indexOf('```', at);
    if (open < 0) {
      return out;
    }
    const lineEnd = text.indexOf('\n', open);
    if (lineEnd < 0) {
      return out;
    }
    const close = text.indexOf('```', lineEnd + 1);
    if (close < 0) {
      // 닫히지 않은 블록(잘린 출력)도 읽어 본다
      out.push(text.slice(lineEnd + 1));
      return out;
    }
    out.push(text.slice(lineEnd + 1, close));
    at = close + 3;
  }
}

function tryArray(text: string): unknown[] | null {
  if (!text.startsWith('[')) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** `open` 의 `[` 와 짝이 맞는 `]` 의 자리(문자열 안의 괄호는 세지 않는다). 없으면 -1. */
function matchingBracket(text: string, open: number): number {
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** 산문 속의 `[]`(예: 「`xs = []` 로 두면」)를 「지적 없음」으로 읽지 않는다 — 빈 배열은 한 줄을 통째로 차지할 때만 답이다. */
function looksEmptyAnswer(text: string, open: number, close: number): boolean {
  const lineStart = text.lastIndexOf('\n', open) + 1;
  const next = text.indexOf('\n', close);
  const line = text.slice(lineStart, next < 0 ? text.length : next).trim();
  return line === text.slice(open, close + 1).trim();
}

function fromJson(items: readonly unknown[], roots: readonly string[]): ReviewFinding[] | null {
  const out: ReviewFinding[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      return null;
    }
    const file = typeof item.file === 'string' ? item.file : typeof item.path === 'string' ? item.path : '';
    const severity = severityOf(item.severity);
    const summary = typeof item.summary === 'string' ? item.summary.trim() : '';
    if (file.trim() === '' || severity === null || summary === '') {
      return null;
    }
    // `file` 칸에 줄까지 적은 것(`stats.js:10`·`stats.js:10-14`)은 나눠 담는다 — 그대로 두면 부르는 쪽이 「범위 밖 파일」로 읽어 세지 않는다
    const where = splitLocation(unwrap(file.trim()));
    if (where.file.trim() === '') {
      return null;
    }
    const scenario =
      typeof item.failure_scenario === 'string' ? item.failure_scenario : typeof item.scenario === 'string' ? item.scenario : '';
    out.push({
      file: relativeFile(where.file, roots),
      line: lineOf(item.line) ?? where.line,
      severity,
      summary,
      scenario: scenario.trim() === '' ? null : scenario.trim(),
    });
  }
  return out;
}

// ---------------------------------------------------------------- 줄 형식(low)

/** 구분 기호: 긴 줄표(원문)·짧은 줄표·붙임표. 앞뒤에 공백이 있어야 한다(경로 안의 `-` 와 가른다). */
const SEPARATOR = /\s(?:—|–|--?)\s/g;
/** `path:줄` 로 시작하는 줄(지적으로 보이는 줄). 이런 줄을 풀지 못하면 전체를 못 읽은 것으로 본다. */
const LOOKS_LIKE_FINDING = /^[`*]*[^\s`*:]+:\d+/;

function fromLines(text: string, roots: readonly string[]): ReviewFinding[] | null {
  const out: ReviewFinding[] = [];
  let none = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripBullet(rawLine.trim());
    if (line === '') {
      continue;
    }
    if (/^`?\(none\)`?\.?$/i.test(line)) {
      none = true;
      continue;
    }
    const finding = lineFinding(line, roots);
    if (finding !== null) {
      out.push(finding);
    } else if (LOOKS_LIKE_FINDING.test(line)) {
      return null;
    }
  }
  if (out.length > 0) {
    return out;
  }
  return none ? [] : null;
}

function lineFinding(line: string, roots: readonly string[]): ReviewFinding | null {
  // 구분 기호 둘 사이가 심각도 낱말인 첫 자리를 찾는다(설명 안의 줄표는 그 뒤라 걸리지 않는다)
  const seps: { start: number; end: number }[] = [];
  for (const m of line.matchAll(SEPARATOR)) {
    seps.push({ start: m.index, end: m.index + m[0].length });
    if (seps.length > 40) {
      break;
    }
  }
  for (let i = 0; i + 1 < seps.length; i++) {
    const severity = severityOf(line.slice(seps[i]!.end, seps[i + 1]!.start));
    if (severity === null) {
      continue;
    }
    const head = unwrap(line.slice(0, seps[i]!.start).trim());
    const summary = line.slice(seps[i + 1]!.end).trim();
    if (head === '' || summary === '') {
      return null;
    }
    const where = splitLocation(head);
    if (where.file.trim() === '') {
      return null;
    }
    return { file: relativeFile(where.file, roots), line: where.line, severity, summary, scenario: null };
  }
  return null;
}

function stripBullet(line: string): string {
  const m = /^(?:[-*•]|\d{1,3}[.)])\s+/.exec(line);
  return m === null ? line : line.slice(m[0].length);
}

/** 감싼 백틱·굵게 표시를 뗀다. */
function unwrap(s: string): string {
  let out = s;
  while (out.length >= 2 && (out.startsWith('`') || out.startsWith('*')) && out.endsWith(out[0]!)) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

// ---------------------------------------------------------------- 값

function severityOf(v: unknown): ReviewSeverity | null {
  if (typeof v !== 'string') {
    return null;
  }
  return SEVERITIES[unwrap(v.trim()).toLowerCase()] ?? null;
}

/** `경로:줄`(`경로:줄-줄`·`경로:줄:열`)을 경로와 줄로 나눈다. 줄이 붙지 않았으면 경로 그대로. */
function splitLocation(head: string): { file: string; line: number | null } {
  const at = /^(.*?):(\d+)(?:[-–:]\d+)?$/.exec(head);
  return at === null ? { file: head, line: null } : { file: at[1]!, line: lineOf(Number(at[2])) };
}

function lineOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseInt(v, 10) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 작업트리 아래의 절대 경로는 상대 경로(`/` 구분)로. 상대 경로는 `\` → `/`, 앞의 `./` 를 뗀다. 작업트리 밖의 절대 경로는 받은 그대로.
 * `node:path` 를 쓰지 않는다 — 이 PC 의 OS 와 무관하게 두 표기(`/a/b`·`C:\a\b`)를 모두 읽어야 한다.
 */
export function relativeFile(file: string, roots: readonly string[]): string {
  const given = unwrap(file.trim());
  const path = given.replaceAll('\\', '/');
  if (!isAbsolutePath(path)) {
    return path.replace(/^(?:\.\/)+/, '');
  }
  for (const root of roots) {
    const base = root.replaceAll('\\', '/').replace(/\/+$/, '');
    if (base === '') {
      continue;
    }
    // 드라이브 글자로 시작하는 경로(Windows)는 대소문자를 가리지 않는다
    const same = /^[A-Za-z]:/.test(base) ? path.toLowerCase().startsWith(`${base.toLowerCase()}/`) : path.startsWith(`${base}/`);
    if (same) {
      const rest = path.slice(base.length + 1).replace(/^\/+/, '');
      if (rest !== '' && !rest.split('/').includes('..')) {
        return rest;
      }
    }
  }
  return given;
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:\//.test(path);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
