/** 질의 워크플로우의 순수 함수: 프로젝트 항목 나누기, 메신저 명령 읽기, 결과 문서의 절 뽑기, 평문 바꾸기. */

/** `group/repo@branch` 항목을 경로와 브랜치(없으면 null)로. 브랜치 이름에 `/` 가 있어도 된다(첫 `@` 기준). */
export function splitEntry(entry: string | null | undefined): { path: string; branch: string | null } {
  const e = (entry ?? '').trim();
  const at = e.indexOf('@');
  if (at < 0) {
    return { path: e, branch: null };
  }
  const branch = e.slice(at + 1).trim();
  return { path: e.slice(0, at).trim(), branch: branch === '' ? null : branch };
}

export interface ParsedCommand {
  readonly projects: string[];
  readonly question: string;
}

/**
 * 메신저의 `질문 …` 명령 본문을 읽는다: `batch: 질문` / `batch,scheduler: 질문` / (대상 프로젝트가 하나면) `질문`.
 * 프로젝트는 경로 전체나 마지막 마디, 뒤에 `@브랜치` 를 붙일 수 있다. 콜론 앞이 프로젝트처럼 생기지 않았으면(공백 등)
 * 프로젝트 지정이 없는 것으로 본다. 읽지 못하면 null(사용법 안내).
 */
export function parseMessengerCommand(
  text: string | null | undefined,
  allowed: readonly string[] | null | undefined,
): ParsedCommand | null {
  const t = (text ?? '').trim();
  if (t === '') {
    return null;
  }
  const m = /^([A-Za-z0-9_./@-]+(?:\s*,\s*[A-Za-z0-9_./@-]+)*)\s*[:：]\s*(.+)$/s.exec(t);
  if (m !== null) {
    const question = m[2]!.trim();
    return question === '' ? null : { projects: m[1]!.split(',').map((s) => s.trim()), question };
  }
  if (allowed != null && allowed.length === 1) {
    return { projects: [allowed[0]!], question: t };
  }
  return null;
}

/** `## 제목` 절의 본문. 없으면 빈 글(이슈 쪽의 `section` 은 없으면 글 전체를 돌려준다 — 뜻이 다르다). */
export function section(md: string | null | undefined, heading: string): string {
  if (md == null) {
    return '';
  }
  const m = new RegExp(`^##\\s*${escapeRegExp(heading)}\\s*$\\n?(.*?)(?=^#{1,2}\\s|(?![\\s\\S]))`, 'ms').exec(md);
  return m === null ? '' : m[1]!.trim();
}

/** 메신저용: 마크다운 장식을 벗겨 평문으로. */
export function plain(md: string): string {
  return md
    .replace(/^#{1,6}\s*/gm, '')
    .replaceAll('**', '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\|?\s*:?-{2,}.*$\n?/gm, '')
    .trim();
}

/** 앞뒤 공백을 떼고 `max` 자에서 자른다. */
export function abbreviate(s: string | null | undefined, max: number): string {
  if (s == null) {
    return '';
  }
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
