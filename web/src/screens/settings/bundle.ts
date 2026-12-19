/**
 * 구성 묶음 가져오기 확인 창의 판별 — 서버에 보내기 전에 파일 내용(특히 stdio MCP 의 실행 명령)을 보여 준다(옛 `admin.js` 와 같은 규칙).
 * 판별·값 읽기는 서버(`bundle/bundle.ts`·MCP 저장 검증)와 같은 기준이라(type 을 앞뒤 공백을 떼고 소문자로 비교, 글이 아닌 command/args 는
 * 빈 글) 화면에 보인 목록과 저장되는 목록이 같다.
 */
export const BUNDLE_FORMAT = 'dev-agent-bundle';
/** 이보다 큰 파일은 읽지 않고 거부 */
export const BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
/** 확인 창에 그리는 stdio 항목 상한(경고·확인은 전체 기준) */
export const BUNDLE_MAX_SHOWN = 50;

type Json = Record<string, unknown>;

/** 배열이면 그대로, 객체면 값들, 그 밖은 빈 목록. */
export function items(v: unknown): unknown[] {
  if (Array.isArray(v)) {
    return v;
  }
  return v !== null && typeof v === 'object' ? Object.values(v) : [];
}

/** 글·숫자·참거짓은 글로, 객체·없음은 빈 글. */
export function text(v: unknown): string {
  return v === null || v === undefined || typeof v === 'object' ? '' : String(v);
}

// Java String.strip() 이 지우는 공백(Character.isWhitespace: U+001C~U+001F 포함, NBSP·U+2007·U+202F 제외)과 같은 집합
const WS: readonly (readonly [number, number])[] = [
  [9, 13],
  [32, 32],
  [0x1c, 0x1f],
  [0x1680, 0x1680],
  [0x2000, 0x2006],
  [0x2008, 0x200a],
  [0x2028, 0x2029],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
];
const isWs = (ch: string) => {
  const c = ch.charCodeAt(0);
  return WS.some(([a, b]) => c >= a && c <= b);
};

export function strip(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isWs(s[a] ?? '')) {
    a++;
  }
  while (b > a && isWs(s[b - 1] ?? '')) {
    b--;
  }
  return s.slice(a, b);
}

/** 정규화한 type 이 정확히 http·sse 일 때만 원격. 나머지(stdio·누락·배열·이상한 값)는 전부 실행 명령 경고 대상. */
export function isRemote(t: unknown): boolean {
  const k = strip(text(t)).toLowerCase();
  return k === 'http' || k === 'sse';
}

/** 인자: 줄 분리 · 줄마다 앞뒤 공백 떼기 · 빈 줄 빼기. */
export function argLines(s: string): string[] {
  return s
    .split(/\r?\n/)
    .map(strip)
    .filter((a) => a !== '');
}

/** 제어·서식 문자(개행 제외)는 \uXXXX 로 바꿔 눈에 보이게 한다. */
export function visible(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}]/gu, (c) =>
    c === '\n' ? c : `\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
}

export interface StdioEntry {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

/** 묶음의 실행 명령(stdio MCP) 목록. */
export function stdioOf(json: Json): StdioEntry[] {
  return items(json.mcpServers)
    .filter((m): m is Json => m !== null && typeof m === 'object' && !isRemote((m as Json).type))
    .map((m) => ({ name: text(m.name), command: strip(text(m.command)), args: argLines(text(m.args)) }));
}

/** 확인 창 머리의 개수 요약: 「스킬 1 · MCP 서버 0 · 루틴 0 · 에이전트 설정」. */
export function countsOf(json: Json): string {
  const n = (k: string) => items(json[k]).length;
  const parts = [`스킬 ${n('skills')}`, `MCP 서버 ${n('mcpServers')}`, `루틴 ${n('routines')}`];
  const st = json.settings;
  if (st !== null && typeof st === 'object' && !Array.isArray(st)) {
    parts.push('에이전트 설정');
  }
  return parts.join(' · ');
}

/** 고른 파일의 글을 묶음으로 읽는다. 묶음이 아니면 사람이 읽을 이유. */
export function parseBundle(raw: string): { readonly ok: true; readonly json: Json } | { readonly ok: false; readonly reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'JSON 파일을 읽지 못했습니다' };
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { ok: false, reason: '구성 묶음 파일이 아닙니다' };
  }
  if ((json as Json).format !== BUNDLE_FORMAT) {
    return { ok: false, reason: `구성 묶음 파일이 아닙니다 (format 이 ${BUNDLE_FORMAT} 여야 합니다)` };
  }
  return { ok: true, json: json as Json };
}
