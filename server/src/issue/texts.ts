import type { CiDetail } from '../api/agent.ts';
import {
  ANALYZING,
  CI_WAIT,
  DESIGN_WAIT,
  FIXING,
  type IssueSession,
  MERGE_WAIT,
  MERGING,
  NEW,
  PR_FIXING,
  PR_REVIEWING,
  PREPARING,
  PUSHING,
  READY,
  REVIEW_WAIT,
  sessionRef,
  VERIFYING,
} from './session.ts';

/**
 * 이슈 에이전트의 순수 함수 모음(상태·의존성 없음): 자기 대화 답변 해석, 작업 유형·커밋 제목 규칙,
 * 보고서 절 추출, 참고 저장소 표기 해석, 글 도우미.
 */

/** 스캔 라벨이 설정돼 있는지. 비면 열린 이슈 전부가 대상이 되므로 스캔하지 않는다. */
export function hasScanLabel(label: string | null | undefined): boolean {
  return label != null && label.trim() !== '';
}

export const APPROVE: ReadonlySet<string> = new Set([
  '진행',
  '진행해',
  '진행해줘',
  '진행해주세요',
  '진행하자',
  '진행할게',
  '승인',
  '승인해',
  '승인해줘',
  '승인합니다',
  'ok',
  'okay',
  '네',
  '예',
  '응',
  '좋아',
  '좋아요',
  '좋습니다',
  'go',
  '확인',
  '그대로',
  '그대로진행',
  '그대로진행해',
  'yes',
  'y',
  'lgtm',
  'ㅇㅋ',
  'ㄱㄱ',
  '고',
  '푸시',
  '푸시해',
  '푸쉬',
  '커밋',
  '커밋해',
  '적용',
  '적용해',
  '반영',
  '반영해',
]);
export const ABORT: ReadonlySet<string> = new Set([
  '중단',
  '중단해',
  '취소',
  '취소해',
  '보류',
  '보류해',
  '스킵',
  'skip',
  'stop',
  '그만',
  '중지',
  '패스',
  'pass',
  '안해',
  '하지마',
  '하지마세요',
  'abort',
  'cancel',
]);
export const STATUS: ReadonlySet<string> = new Set(['상태', 'status', '진행상황', '현황']);
export const DIFF: ReadonlySet<string> = new Set(['diff', '디프', '변경내용', '변경내용보여줘', '코드보여줘', 'diff보여줘']);
/** 병합 대기에서만 먹는 낱말(정한 것 (k)). APPROVE(진행·네·확인)는 병합으로 읽지 않는다(§1-4). */
export const MERGE: ReadonlySet<string> = new Set(['병합', '머지', 'merge']);
/** 자기 대화에서 피드백 문장을 보낼 때 붙이는 접두어(대시보드 입력은 접두어 없이 전부 피드백). */
const FEEDBACK_PREFIX: readonly string[] = ['피드백:', '피드백 :', '피드백：', '피드백 ', 'fb:', 'fb ', 'feedback:', 'feedback '];

/** 리뷰 대기에서 코드 수정 없이 검증(플랫폼 검사 + 독립 리뷰)만 다시 돌리는 명령. 「검증만 한번 더 부탁해」 같은 문장도 받는다. */
const VERIFY_ONLY = /(재검증|검증|verify|recheck|리뷰만)/;
const CHANGE_WORDS = /(수정|고쳐|고치|바꿔|바꾸|변경|추가|삭제|제거|구현|반영|적용|리팩터|리팩토|rename|fix|change|add|remove)/;
/** 잘못된 것을 짚는 말. 「검증 로직이 틀렸어요」「입력값 검증이 빠졌어요」는 검증을 다시 돌려 달라는 말이 아니라 피드백이다. */
const COMPLAINT_WORDS =
  /(틀렸|틀린|틀림|빠졌|빠진|빠져|누락|잘못|오류|에러|버그|문제|이상하|이상해|안\s?돼|안\s?됨|안\s?되|없어|없네|없다|없음|왜|wrong|missing|bug|error|broken)/;

/**
 * 「검증만 한번 더」「재검증」처럼 검증 재실행만 바라는 짧은 문장인지. 수정을 뜻하는 말이나 잘못을 짚는 말이 섞이면 피드백이고,
 * 「피드백:」 을 붙여 쓴 글은 언제나 피드백이다.
 */
export function isVerifyOnly(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (t === '' || t.length > 60 || hasFeedbackPrefix(t)) {
    return false;
  }
  const lower = t.toLowerCase();
  return VERIFY_ONLY.test(lower) && !CHANGE_WORDS.test(lower) && !COMPLAINT_WORDS.test(lower);
}

/** 「진행」·「승인」 또는 「검증만 다시」로 읽히는 글인지 — 병합 대기에서는 어느 쪽도 할 일이 없다(병합은 「병합」, 검증은 GitHub 의 CI). */
export function isApproveOrVerify(text: string | null | undefined): boolean {
  return APPROVE.has(norm(text)) || isVerifyOnly(text);
}

/** 병합 대기의 화면 입력칸에 「진행」·「검증」을 적었을 때의 답 — 「전달했습니다」가 없어 화면이 성공으로 읽지 않는다(화면 계약). */
export const MERGE_WAIT_INPUT_ONLY = '병합 대기에서는 「병합」 버튼 또는 피드백만 받습니다 — 고치게 하려면 내용을 적어 주세요.';

/** 「피드백: …」처럼 피드백이라고 밝혀 쓴 글인지. */
export function hasFeedbackPrefix(text: string | null | undefined): boolean {
  const lower = (text ?? '').trim().toLowerCase();
  return FEEDBACK_PREFIX.some((prefix) => lower.startsWith(prefix));
}

type SessionRefFields = Pick<IssueSession, 'id' | 'projectPath' | 'issueNumber'>;

/**
 * 글 앞의 세션 참조를 떼어 낸다: `#1 진행`, `shop#1 피드백: …`, `acme/shop#1 중단`.
 * 참조가 없거나 대기 세션과 맞지 않으면 null. 같은 번호의 이슈가 두 프로젝트에 대기 중이면 프로젝트까지 써야 한다.
 */
export function splitSessionRef(
  text: string | null | undefined,
  waiting: readonly SessionRefFields[],
): { sessionId: number; rest: string } | null {
  if (text == null) {
    return null;
  }
  const m = /^\s*([A-Za-z0-9_.\-/]*)#(\d+)\s*[:：,]?\s*(.*)$/s.exec(text);
  if (m === null) {
    return null;
  }
  const path = m[1]!.toLowerCase();
  const iid = Number(m[2]);
  const hits = waiting.filter((w) => {
    const project = w.projectPath.toLowerCase();
    return w.issueNumber === iid && (path === '' || project === path || project.endsWith(`/${path}`));
  });
  if (hits.length !== 1) {
    return null;
  }
  return { sessionId: hits[0]!.id, rest: m[3]!.trim() };
}

/** 중단 대상 목록에서 사람이 읽는 상태 말(대기열 NEW·PREPARING·READY 는 따로 구분). */
export function abortStateLabel(state: string | null | undefined): string {
  switch (state ?? '') {
    case NEW:
      return '대기열';
    case PREPARING:
      return '선분석 중';
    case READY:
      return '선분석 완료';
    case ANALYZING:
      return '분석 중';
    case DESIGN_WAIT:
      return '설계 확인 대기';
    case FIXING:
      return '수정 중';
    case VERIFYING:
      return '검증 중';
    case REVIEW_WAIT:
      return '리뷰 확인 대기';
    case PUSHING:
      return '푸시 중';
    case CI_WAIT:
      return 'CI 확인 중';
    case PR_REVIEWING:
      return 'PR 리뷰 중';
    case PR_FIXING:
      return 'PR 수정 중';
    case MERGE_WAIT:
      return '병합 대기';
    case MERGING:
      return '병합 중';
    default:
      return state ?? '';
  }
}

/** 대상 없이 온 중단이 2건 이상에 걸릴 때의 안내: 「중단할 대상을 지정하세요(예: 이슈 중단 shop#1)」 + `ref (상태)` 목록. */
export function abortChooseText(targets: readonly Pick<IssueSession, 'projectPath' | 'issueNumber' | 'state'>[]): string {
  const list = targets.map((t) => `${sessionRef(t)} (${abortStateLabel(t.state)})`).join(', ');
  return `중단할 대상을 지정하세요(예: 이슈 중단 ${sessionRef(targets[0]!)}) — 대상 ${targets.length}건: ${list}`;
}

/**
 * 자기 대화의 글을 답변으로 읽는다. 받는 것: 명령 낱말(진행·승인·중단·diff·상태…), 「이슈 …」 명령, 「피드백: 문장」(접두어 뒤 문장이 피드백).
 * 그 밖(스티커·잡담·접두어 없는 문장)은 null — 부르는 쪽이 무시한다. 명령은 원문 그대로 돌려준다.
 */
export function parseSelfReply(text: string | null | undefined): string | null {
  const t = (text ?? '').trim();
  if (t === '') {
    return null;
  }
  const key = norm(t);
  if (APPROVE.has(key) || ABORT.has(key) || STATUS.has(key) || DIFF.has(key) || MERGE.has(key)) {
    return t;
  }
  if (t === '이슈' || t.startsWith('이슈 ')) {
    return t;
  }
  if (isVerifyOnly(t)) {
    return t; // 「검증」「재검증」「검증만 한번 더」 — 접두어 없이 명령으로 받는다
  }
  const lower = t.toLowerCase();
  for (const prefix of FEEDBACK_PREFIX) {
    if (lower.startsWith(prefix)) {
      const body = t.slice(prefix.length).trim();
      return body === '' ? null : body;
    }
  }
  return null;
}

/** 스티커(`(충격_우람)`)나 짧은 추임새가 아니라 사람이 쓴 문장처럼 보이는지 — 무시했다는 안내를 보낼지 정한다. */
export function looksLikeSentence(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (t.length < 8) {
    return false;
  }
  if (t.startsWith('(') && t.endsWith(')') && !t.includes(' ')) {
    return false; // 메신저 스티커 표기
  }
  return (t.match(/[\p{L}\p{N}]/gu) ?? []).length >= 6;
}

const WORK_TYPE_ALIAS: Readonly<Record<string, string>> = {
  기능: 'feature',
  feat: 'feature',
  버그: 'fix',
  수정: 'fix',
  리팩토링: 'refactor',
  리팩터링: 'refactor',
  문서: 'doc',
  docs: 'doc',
  긴급: 'hotfix',
  핫픽스: 'hotfix',
};

/** `## 작업 유형` 절의 첫 낱말(feature·fix·refactor·doc·hotfix, 한글 표기도 받는다). 없으면 null. */
export function parseWorkType(design: string | null | undefined, allowed: readonly string[]): string | null {
  if (design == null) {
    return null;
  }
  const sec = section(design, '작업 유형');
  if (sec === design.trim()) {
    return null; // 절 없음
  }
  const first = (
    sec
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '') ?? ''
  ).toLowerCase();
  for (const token of first.split(/[^a-z0-9가-힣]+/)) {
    if (token === '') {
      continue;
    }
    const type = Object.hasOwn(WORK_TYPE_ALIAS, token) ? WORK_TYPE_ALIAS[token]! : token;
    if (allowed.includes(type)) {
      return type;
    }
  }
  return null;
}

/**
 * 푸시할 브랜치 이름 정하기: 원격에 같은 이름이 있으면(사람이 쓰는 중이거나 다시 실행) 덮지 않고 `-ai`,
 * 그것도 있으면 `-ai-r<MMddHHmm>`(이 PC 의 시각)으로 구분한다.
 */
export async function uniqueBranch(
  branch: string,
  remoteExists: (branch: string) => boolean | Promise<boolean>,
  now: Date,
): Promise<string> {
  if (!(await remoteExists(branch))) {
    return branch;
  }
  const alt = `${branch}-ai`;
  if (!(await remoteExists(alt))) {
    return alt;
  }
  const two = (n: number) => String(n).padStart(2, '0');
  return `${alt}-r${two(now.getMonth() + 1)}${two(now.getDate())}${two(now.getHours())}${two(now.getMinutes())}`;
}

const COMMIT_TYPES = 'feat|fix|docs|style|refactor|test|chore';
const CONVENTIONAL = new RegExp(`^(${COMMIT_TYPES})(\\([^)]*\\))?!?:\\s.*$`, 'i');
const LOOSE_TYPE = new RegExp(`^(${COMMIT_TYPES})(\\([^)]*\\))?\\s*[:：]\\s*`, 'i');

/** 커밋 첫 줄을 컨벤션(`feat|fix|docs|style|refactor|test|chore: 제목`)으로. 타입이 없으면 작업 유형에서 미루어 붙인다. */
export function conventionalTitle(title: string | null | undefined, workType: string | null | undefined): string {
  const t = (title ?? '').trim();
  if (CONVENTIONAL.test(t)) {
    return t;
  }
  return `${commitTypeFor(workType)}: ${t.replace(LOOSE_TYPE, '')}`;
}

/** 작업 유형 → 커밋 타입(feature→feat, doc→docs, refactor→refactor, 그 밖은 fix). */
export function commitTypeFor(workType: string | null | undefined): string {
  switch (workType ?? '') {
    case 'feature':
      return 'feat';
    case 'refactor':
      return 'refactor';
    case 'doc':
      return 'docs';
    default:
      return 'fix';
  }
}

/**
 * 커밋 메시지에 이 이슈를 닫는 GitHub 낱말(Closes·Fixes·Resolves·Implements #n)이 있는지.
 * 번호만 언급했거나(`Refs #1`) 다른 번호의 앞부분과 겹치면(`#12` 안의 `#1`) 닫는 것으로 치지 않는다.
 */
export function closesIssue(message: string | null | undefined, iid: number): boolean {
  if (message == null || !Number.isSafeInteger(iid)) {
    return false;
  }
  return new RegExp(`\\b(clos(e[sd]?|ing)|fix(e[sd]|ing)?|resolv(e[sd]?|ing)|implement(s|ed|ing)?):?\\s+#${iid}(?!\\d)`, 'i').test(message);
}

/** 피드백 문장에서 `작업 유형: xxx` / `유형: xxx` 부분만 뽑는다(없으면 빈 글). */
export function feedbackTypeLine(feedback: string | null | undefined): string {
  if (feedback == null) {
    return '';
  }
  return /(?:작업\s*)?유형\s*[:：]\s*([A-Za-z가-힣]+)/.exec(feedback)?.[1] ?? '';
}

export function lastLine(s: string | null | undefined): string {
  if (s == null || s.trim() === '') {
    return '(변경 없음)';
  }
  const lines = s.trim().split('\n');
  return lines[lines.length - 1]!.trim();
}

/** 참고 저장소 한 건. `branch` 가 null 이면 그 프로젝트의 기본 브랜치. */
export interface ReferenceRepo {
  readonly path: string;
  readonly branch: string | null;
}

const HEADING = /^\s*#{1,6}\s*(.*)$/;
const REPO_MENTION =
  /`?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)`?(?:\s*(?:@([A-Za-z0-9_./-]+)|\*\*([A-Za-z0-9_./-]+)\*\*|([A-Za-z0-9_./-]+)\s*브랜치))?/g;
const FILE_LIKE = /\.(java|md|xml|yml|yaml|jsp|js|gradle|kt|properties)$/;

/**
 * 이슈 본문의 「참고 저장소」 절에서 `owner/repo`(+ 브랜치)를 뽑는다. 브랜치 표기는 `` `owner/repo` **main** ``,
 * `owner/repo@main`, `owner/repo main 브랜치` 를 받는다.
 * 절 제목은 「참고 저장소」나 `reference repo` 가 든 마크다운 제목이고, 다음 제목 전까지를 본다.
 */
export function parseReferenceRepos(description: string | null | undefined): ReferenceRepo[] {
  const out: ReferenceRepo[] = [];
  if (description == null || description.trim() === '') {
    return out;
  }
  let inSection = false;
  for (const line of description.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const title = heading[1]!.toLowerCase();
      inSection = title.includes('참고 저장소') || title.includes('참고저장소') || title.includes('reference repo');
      continue;
    }
    if (!inSection) {
      continue;
    }
    for (const m of line.matchAll(REPO_MENTION)) {
      const path = m[1]!;
      if (path.includes('..') || path.endsWith('.')) {
        continue; // `resources/.../dsl` 같은 생략 표기
      }
      if (
        FILE_LIKE.test(path) ||
        path.startsWith('src/') ||
        path.startsWith('docs/') ||
        path.startsWith('jobs/') ||
        path.startsWith('http')
      ) {
        continue; // 파일 경로·URL 은 저장소가 아니다
      }
      if (!out.some((r) => r.path === path)) {
        out.push({ path, branch: m[2] ?? m[3] ?? m[4] ?? null });
      }
    }
  }
  return out;
}

export function askDesign(): string {
  return '👉 답변: 「진행」(설계대로 수정) / 「중단」 / 「피드백: …」(설계에 반영) — 그 외 메시지는 무시';
}

export function askReview(): string {
  return '👉 답변: 「진행」(브랜치 생성·커밋·푸시) / 「검증」(수정 없이 검증만 다시) / 「diff」(전체 diff 보기) / 「중단」 / 「피드백: …」(추가 수정) — 그 외 메시지는 무시';
}

/** 에이전트가 쓴 진짜 보고인지(`## 변경 요약` 절이 있고 중단 안내만 있는 것이 아닌지). */
export function hasRealSummary(summary: string | null | undefined): boolean {
  if (summary == null || summary.trim() === '') {
    return false;
  }
  const body = sectionBody(summary, '변경 요약');
  return body !== null && body !== '' && !body.startsWith('⏱');
}

/**
 * 설계안을 사람 확인 없이 넘겨도 되는지(설계 확인 자동): `## 확인 필요` 절이 **있고** 그 본문이 비었거나 「없음」뿐이다
 * (앞뒤 공백·마침표·`-` 허용). 절이 없으면 false — `section()` 은 절이 없으면 글 전체를 돌려주므로 그것으로 판정하지 않는다.
 */
export function designNeedsNoConfirm(design: string | null | undefined): boolean {
  if (design == null) {
    return false;
  }
  const body = sectionBody(design, '확인 필요');
  return body !== null && /^[\s.-]*(?:없음)?[\s.-]*$/.test(body);
}

/** `## 제목` 절의 본문(없으면 글 전체). */
export function section(text: string | null | undefined, title: string): string {
  if (text == null) {
    return '';
  }
  return sectionBody(text, title) ?? text.trim();
}

function sectionBody(text: string, title: string): string | null {
  const m = new RegExp(`^##\\s*${escapeRegExp(title)}\\s*$\\n?(.*?)(?=^##\\s|(?![\\s\\S]))`, 'ms').exec(text);
  return m === null ? null : m[1]!.trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function firstLine(s: string): string {
  const i = s.indexOf('\n');
  return (i < 0 ? s : s.slice(0, i)).trim();
}

/** 뜻을 견줄 때 쓰는 정규화: 소문자, 공백·구두점 제거. */
export function norm(s: string | null | undefined): string {
  return s == null ? '' : s.toLowerCase().replace(/[\s.!~?,。、"'`「」]+/g, '');
}

export function abbreviate(s: string | null | undefined, n: number): string {
  if (s == null) {
    return '';
  }
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// ---------------------------------------------------------------- PR 뒤(3.5.0): 답변 낱말 · 병합 대기 까닭 · 알림 글

/** 화면·알림에 보이는 짧은 SHA(앞 7자). 없으면 빈 글. */
export function shortSha(sha: string | null | undefined): string {
  return (sha ?? '').slice(0, 7);
}

/** `병합 shop#1`(병합 낱말 하나 + 참조 하나)을 `shop#1 병합` 으로 — `splitSessionRef` 는 참조가 앞에 있어야 읽는다. 그 밖은 그대로. */
export function normalizeMergeReply(text: string): string {
  const m = /^\s*(\S+)\s+([A-Za-z0-9_.\-/]*#\d+)\s*$/.exec(text);
  return m !== null && MERGE.has(norm(m[1]!)) ? `${m[2]} ${m[1]}` : text;
}

/** 수정 세션 결과의 `## 반박` 절(고치지 않은 까닭). 제목이 없거나, 비었거나, 「없음」이면 null. */
export function rebuttalOf(text: string | null | undefined): string | null {
  if (text == null) {
    return null;
  }
  const body = sectionBody(text, '반박'); // section() 은 제목이 없으면 글 전체를 돌려준다 — 그것으로 판정하지 않는다
  return body === null || body === '' || /^[-\s.]*없음[.\s]*$/.test(body) ? null : body;
}

// 병합 대기(MERGE_WAIT)의 까닭 — `issue_session.wait_reason` 에 저장하고 알림 첫 줄·화면·재촉이 다시 쓴다(정한 것 (a))
/** CI 는 통과했고 리뷰 수준이 꺼져 있다(설정 → 이슈 자동화). */
export const REASON_REVIEW_OFF = 'CI 통과 — 리뷰 꺼짐, 사람 확인';
export const REASON_NO_CHECKS = '기계로 확인할 수 없음(CI 도 검사 명령도 없음)';
export const REASON_NO_RUN = 'CI 가 돌지 않음(10분 안에 체크가 생기지 않음)';
export const REASON_DIRTY = '충돌 — 기준 브랜치와 겹칩니다. GitHub 에서 풀어 주세요(봇의 충돌 해결은 다음 판)';
export const REASON_AUTOMATION_OFF = 'PR 뒤 자동화 꺼짐';
export const REASON_LOCAL_REVIEW_OFF = '검사 명령 통과(CI 없음) — 리뷰 꺼짐, 사람 확인';
/** CI 와 리뷰가 모두 통과했는데 자동 병합 모드가 꺼져 있다(설정 → 이슈 자동화) — 병합은 사람이 한다. */
export const REASON_REVIEW_PASSED = 'CI·리뷰 통과 — 자동 병합 꺼짐, 사람 확인';
export const REASON_LOCAL_REVIEW_PASSED = '검사 명령·리뷰 통과(CI 없음) — 자동 병합 꺼짐, 사람 확인';

// 자동 병합 관문(3.7.0)의 까닭. 앞머리는 CI(또는 검사 명령)·리뷰 통과와 같다 — 첫 줄에는 걸린 항목 이름만 싣고 detail 은 알림 둘째 줄부터.
const PASSED_HEAD = 'CI·리뷰 통과';
const LOCAL_PASSED_HEAD = '검사 명령·리뷰 통과(CI 없음)';
const OBSERVE_MID = ' — 관찰 모드:';
const HELD_MID = ' — 자동 병합 보류(';
const AUTO_TRIED_MID = ' — 자동 병합을 시도한 커밋';
/** 관찰 모드(observe): 관문을 모두 지났다 — 자동이었다면 병합했을 것, 병합은 사람이 한다. */
export const REASON_OBSERVE_WOULD_MERGE = `${PASSED_HEAD}${OBSERVE_MID} 자동이었다면 병합, 사람 확인`;
export const REASON_LOCAL_OBSERVE_WOULD_MERGE = `${LOCAL_PASSED_HEAD}${OBSERVE_MID} 자동이었다면 병합, 사람 확인`;

/** 관찰 모드(observe): 관문의 항목(`names` — 항목 이름)에 걸렸다 — 자동이었다면 보류했을 것. */
export function reasonObserveHold(names: readonly string[], local = false): string {
  return `${local ? LOCAL_PASSED_HEAD : PASSED_HEAD}${OBSERVE_MID} 자동이었다면 보류(${listUpTo5(names)}), 사람 확인`;
}

/** 자동 병합 모드(on)인데 관문의 항목(`names`)에 걸렸다 — 병합하지 않고 사람에게. 관문 평가 오류·요청 직전 설정 변경도 이 꼴. */
export function reasonGateHeld(names: readonly string[], local = false): string {
  return `${local ? LOCAL_PASSED_HEAD : PASSED_HEAD}${HELD_MID}${listUpTo5(names)}), 사람 확인`;
}

/**
 * 봇이 자동 병합을 시도한 커밋이다(결과를 모른 채 CI 확인으로 돌아왔다 — 시도 기록의 종류가 auto). 다시 자동 병합하지 않는다
 * (`REASON_TRIED_PASSED` 와 같은 까닭 — 시도 기록이 지금 head 인 동안 리뷰·자동 수정·자동 병합을 하지 않는다).
 */
export const REASON_AUTO_TRIED_PASSED = `CI 통과${AUTO_TRIED_MID}이라 다시 하지 않음, 사람 확인`;
export const REASON_LOCAL_AUTO_TRIED_PASSED = `검사 명령 통과(CI 없음)${AUTO_TRIED_MID}이라 다시 하지 않음, 사람 확인`;
/** 자동 병합 요청의 응답을 받지 못했다(5xx·연결 끊김) — 시도 기록을 두고 사람에게, 병합됐는지는 다음 확인이 본다. */
export const REASON_AUTO_MERGE_UNKNOWN = '자동 병합의 결과를 모름 — 사람 확인';
/** 자동 병합 요청을 GitHub 이 409(head 가 바뀜)로 거부했다 — 다른 커밋이 들어왔으니 사람에게. */
export const REASON_AUTO_MERGE_HEAD = '자동 병합 직전에 PR 이 바뀜 — 사람 확인';

/** 자동 병합 요청을 GitHub 이 거부했다(405·422·403 …). 다른 방식으로 다시 시도하지 않는다. */
export function reasonAutoMergeFailed(status: number, message: string): string {
  const detail = message.trim() === '' ? '' : `: ${abbreviate(message, 200)}`;
  return `자동 병합을 GitHub 이 거부함(${status}${detail}) — 사람 확인${status === 405 ? '(병합 방식·브랜치 보호·승인 조건)' : ''}`;
}

/** 자동 병합 처리 중 예상하지 못한 오류 — MERGING 에 갇히지 않게 병합 대기로. 요청이 나갔는지 모르니 다음 확인이 병합 여부를 본다. */
export function reasonAutoMergeError(message: string): string {
  return `자동 병합 처리 중 오류: ${abbreviate(message, 200)} — 사람 확인(병합됐는지는 다음 확인이 봅니다)`;
}

const BOT_HEAD_HEAD = '봇의 커밋(';
/**
 * 병합 대기 중에 PR head 가 봇이 기록만 하고 head 로 옮기지 못한 커밋(푸시 직후 재기동 등 — `pushed_shas` 에서 지금 head 보다 뒤)이다.
 * head 를 옮기고 그 커밋의 CI 를 처음부터 본다(CI 까닭 — 결과가 나오면 고쳐 쓴다).
 */
export function reasonBotHeadMoved(sha: string): string {
  return `${BOT_HEAD_HEAD}${shortSha(sha)})이 올라가 있음 — CI 를 다시 봅니다`;
}
/**
 * 병합 대기 중에 같은 head 의 CI 가 통과로 읽혔다(실패·도는 중·시간 초과·읽지 못함으로 알린 뒤)인데 **이 head 를 리뷰한 적이 없다** —
 * 병합 대기에서는 리뷰를 돌리지 않으니 그 사실을 글에 적는다(평소 흐름이 CI → 리뷰 → 병합 대기라 「CI 통과」만으로는 리뷰도 지난 것으로 읽힌다).
 * 이 head 의 리뷰 기록이 있으면 이 글이 아니라 그 판정의 까닭을 쓴다(`#latePassReason`).
 */
export const REASON_CI_PASSED = 'CI 통과(늦게 끝남) — 리뷰 안 함, 사람 확인';
/**
 * 사람이 「병합」을 시도한 커밋이다(응답을 받지 못해 CI 확인으로 돌아왔다 — 병합 시도 기록 `merge_attempt_sha` 가 지금 head 다).
 * 봇은 그 커밋을 리뷰하지도 고치지도 않는다: 리뷰가 지적하면 사람이 병합하려던 PR 에 봇 커밋이 붙고, GitHub 이 늦게 병합을 끝냈다면
 * 병합된 브랜치에 커밋을 더 올리게 된다. CI 가 통과한 경우의 글(실패는 `reasonTriedFailed`).
 */
export const REASON_TRIED_PASSED = 'CI 통과 — 병합을 시도한 커밋이라 자동 리뷰 안 함, 사람 확인';
export const REASON_LOCAL_TRIED_PASSED = '검사 명령 통과(CI 없음) — 병합을 시도한 커밋이라 자동 리뷰 안 함, 사람 확인';
export const REASON_REVIEW_EMPTY = '리뷰할 변경이 없음';
export const REASON_REVIEW_REPEAT = '같은 리뷰 지적에 앞서 반박함 — 사람 판단';
export const REASON_LIMIT = '사용량 한도로 멈춤';
export const REASON_NOTHING = '고칠 것을 찾지 못함';
export const REASON_CHECKS_FAILED = '봇 검사 실패(한 번 더 고쳐도) — 변경은 작업트리에 남김';
export const REASON_MERGE_UNKNOWN = '재시작으로 병합 결과를 모름 — 다음 확인이 병합 여부를 봅니다';

/** 목록을 다섯 개까지 쉼표로 잇고, 넘으면 「외 N개」. */
function listUpTo5(items: readonly string[]): string {
  return items.length <= 5 ? items.join(', ') : `${items.slice(0, 5).join(', ')} 외 ${items.length - 5}개`;
}

const TIMEOUT_HEAD = 'CI 시간 초과(';
const CANCELLED_HEAD = '체크가 취소되었습니다';
const CI_CHANGED_HEAD = 'CI 결과가 바뀌었습니다';
const READ_FAILED_HEAD = 'GitHub 에서 PR 상태를 읽지 못했습니다';
const CHECKS_UNREADABLE_HEAD = 'CI 결과를 읽지 못했습니다';
const TRIED_FAILED_TAIL = ' — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인';

export function reasonTimeout(min: number): string {
  return `${TIMEOUT_HEAD}${min}분)`;
}

/** 실패한 체크가 모두 취소(CANCELLED)·낡음(STALE)이다 — 고칠 코드가 없으니 수정 회차를 쓰지 않고 사람이 다시 돌리게 한다. */
export function reasonCancelled(names: readonly string[]): string {
  return `${CANCELLED_HEAD} — 다시 돌려 주세요: ${listUpTo5(names)}`;
}

/** 병합 대기 중에 같은 head 의 CI 가 실패로 바뀌었다(늦게 끝난 작업·다시 돌린 작업) — 병합 대기는 스스로 고치지 않는다, 알리기만. */
export function reasonCiChanged(names: readonly string[]): string {
  return `${CI_CHANGED_HEAD} — 실패: ${listUpTo5(names)}`;
}

/**
 * 사람이 「병합」을 시도한 커밋의 CI(`local` 이면 검사 명령)가 실패했다 — 고치지 않고 사람에게(`REASON_TRIED_PASSED` 와 같은 까닭).
 * 실패한 체크 이름을 함께 적는다.
 */
export function reasonTriedFailed(names: readonly string[], local = false): string {
  const what = local ? '검사 명령 실패(CI 없음)' : names.length === 0 ? 'CI 실패' : `CI 실패(${listUpTo5(names)})`;
  return `${what}${TRIED_FAILED_TAIL}`;
}

/** 병합을 시도한 커밋의 CI 실패로 넘긴 까닭인가(`reasonTriedFailed`). */
export function isTriedFailedReason(reason: string | null | undefined): boolean {
  return (reason ?? '').endsWith(TRIED_FAILED_TAIL);
}

/**
 * 병합 대기 중에 같은 head 의 CI 가 실패(`cancelled` 면 취소)로 바뀌었는데 까닭은 CI 에서 나온 것이 아니다(리뷰를 건너뜀·리뷰 지적·반박·다른 커밋 …).
 * 그런 까닭의 글은 지우지 않고(사람이 불려 온 이유가 따로 있다) 알림 둘째 줄에 이 글을 실어 다시 알린다 — 대기 세대가 올라
 * 앞 알림(CI 가 통과였을 때)의 병합 버튼·확인 카드는 더 먹지 않는다.
 */
export function ciTurnedFailedNote(names: readonly string[], cancelled = false): string {
  return `⚠️ 앞 알림 뒤 CI 가 ${cancelled ? '취소' : '실패'}로 바뀌었습니다: ${listUpTo5(names)} — 앞 알림의 병합 버튼은 더 받지 않습니다.`;
}

/** 병합 대기 중에 같은 head 의 CI 가 다시 돌기 시작했다(통과·실패·시간 초과로 알린 뒤) — 끝나면 바뀐 결과를 알린다. */
export const REASON_CI_RUNNING = 'CI 가 도는 중 — 끝나면 결과를 알립니다';

/** 취소·낡음 때문에 넘긴 까닭인가(`reasonCancelled`). */
export function isCancelledReason(reason: string | null | undefined): boolean {
  return (reason ?? '').startsWith(CANCELLED_HEAD);
}

/** 「통과」로 알린 까닭들 — 그 뒤 같은 head 의 CI 가 실패·도는 중으로 뒤집히면 고쳐 쓴다(리뷰 통과로 알린 것도). */
const PASSED_REASONS: readonly string[] = [
  REASON_REVIEW_OFF,
  REASON_LOCAL_REVIEW_OFF,
  REASON_REVIEW_PASSED,
  REASON_LOCAL_REVIEW_PASSED,
  REASON_CI_PASSED,
  REASON_TRIED_PASSED,
  REASON_LOCAL_TRIED_PASSED,
];

/**
 * 「통과」로 알린 까닭의 앞머리(자동 병합 관문, 3.7.0) — 걸린 항목 이름이 글에 들어가 목록으로 견줄 수 없다.
 * 관찰 모드의 두 판정·자동 병합 보류·자동 병합을 시도한 커밋.
 */
const PASSED_PREFIXES: readonly string[] = [
  `${PASSED_HEAD}${OBSERVE_MID}`,
  `${LOCAL_PASSED_HEAD}${OBSERVE_MID}`,
  `${PASSED_HEAD}${HELD_MID}`,
  `${LOCAL_PASSED_HEAD}${HELD_MID}`,
  `CI 통과${AUTO_TRIED_MID}`,
  `검사 명령 통과(CI 없음)${AUTO_TRIED_MID}`,
];

/**
 * 「통과」로 알린 까닭인가(`PASSED_REASONS`·`PASSED_PREFIXES`) — 병합 대기의 CI 재확인이 여전히 통과면 이런 까닭은 그대로 둔다
 * (「관찰 모드: 자동이었다면 병합」이 「CI 통과(늦게 끝남)」으로 덮이지 않게).
 */
export function isPassedReason(reason: string | null | undefined): boolean {
  const r = reason ?? '';
  return PASSED_REASONS.includes(r) || PASSED_PREFIXES.some((head) => r.startsWith(head));
}

/**
 * 병합 대기의 까닭이 CI 결과(또는 그것을 읽지 못함)에서 나온 것인가 — 병합 대기 중에 같은 head 의 CI 결과가 바뀌면 이런 까닭만 고쳐 쓴다.
 * 다른 커밋·반박·병합 실패·자동 수정 상한·리뷰를 건너뜀·리뷰 지적 같은 까닭은 CI 가 바뀌어도 글을 그대로 둔다(사람이 불려 온 이유가 따로 있다)
 * — 다만 CI 가 실패로 바뀌면 그 까닭 그대로 한 번 다시 알린다(`ciTurnedFailedNote`).
 * 통과 계열(`PASSED_REASONS`)은 CI 까닭이다: 통과로 알린 뒤 늦게 끝난 작업이 실패하면 다시 알려야 한다 — 다만 판정이 여전히 통과면
 * 부르는 쪽(`#mergeWaitCi`)이 까닭을 그대로 둔다(「CI·리뷰 통과」가 「CI 통과」로 덮이지 않게 — `isPassedReason`).
 */
export function isCiReason(reason: string | null | undefined): boolean {
  const r = reason ?? '';
  return (
    isPassedReason(r) ||
    r === REASON_NO_RUN ||
    r === REASON_CI_RUNNING ||
    isTriedFailedReason(r) ||
    [TIMEOUT_HEAD, CANCELLED_HEAD, CI_CHANGED_HEAD, READ_FAILED_HEAD, CHECKS_UNREADABLE_HEAD, BOT_HEAD_HEAD].some((head) =>
      r.startsWith(head),
    )
  );
}

/**
 * CI 가 없어 돌리려던 검사 명령이 시작조차 못 했다(셸을 띄우지 못함 — 검사의 「실행 불가 — 건너뜀」). 통과도 실패도 아니니
 * 수정 회차를 쓰지 않고 사람에게(고칠 코드가 아니라 실행 환경의 문제다).
 */
export function reasonLocalNotRun(output: string): string {
  // 검사가 붙인 「— 건너뜀」은 떼어 낸다(세션은 사람을 기다리는데 흐름을 건너뛴 것처럼 읽힌다)
  const why = (output.trim().split('\n')[0] ?? '').replace(/\s*—\s*건너뜀\s*$/, '');
  return `검사 명령을 실행하지 못함${why === '' ? '' : ` — ${why.length > 160 ? `${why.slice(0, 160)}…` : why}`}`;
}

export function reasonFixMax(max: number): string {
  return `CI 실패 — 자동 수정 ${max}회를 다 씀`;
}

export function reasonForeign(sha: string): string {
  return `다른 커밋이 들어옴(${shortSha(sha)}) — 받아들일지 정해 주세요`;
}

export function reasonRebuttal(text: string): string {
  return `수정 세션이 고치지 않음(반박): ${abbreviate(text, 300)}`;
}

/**
 * 반박인데 작업트리에 앞 회차의 안 올린 변경이 남아 있다: 세션이 이번 회차에 아무것도 바꾸지 않고 고치지 않은 까닭을 적었으므로
 * 그 변경을 「반영」으로 올리지 않았다 — 남아 있다는 것을 까닭에 덧붙인다.
 */
export function reasonRebuttalLeft(text: string, local: readonly string[]): string {
  return `${reasonRebuttal(text)} — 앞 회차의 안 올린 변경은 올리지 않고 작업트리에 남김: ${listUpTo5(local)}`;
}

/**
 * PR 수정 프롬프트에 덧붙이는 안내: 작업트리에 앞 회차가 올리지 못한 변경이 남아 있다. 봇은 세션이 이번 회차에 아무것도 바꾸지 않고
 * `## 반박` 을 적었을 때만 그 변경을 올리지 않는다 — 「이어서 진행」·「다시 올려 줘」는 반박 없이 끝내야 올라간다.
 */
export function leftoverNote(local: readonly string[]): string {
  return (
    `\n\n참고: 작업트리에 앞 회차에서 올리지 못한 변경(${listUpTo5(local)})이 남아 있습니다. ` +
    '이번 요청이 그 변경을 이어서 마무리하거나 그대로 올리라는 것이면 `## 반박` 을 「없음」으로 두세요 — 봇이 남은 변경까지 커밋·푸시합니다. ' +
    '질문에 답하기만 하거나 그 변경을 올리면 안 될 때만 `## 반박` 에 답·까닭을 적으세요 — 그러면 봇은 아무것도 올리지 않습니다.'
  );
}

export function reasonRestart(local: readonly string[]): string {
  return local.length === 0 ? '재시작으로 수정이 끊김' : `재시작으로 수정이 끊김 — 안 올린 변경: ${listUpTo5(local)}`;
}

export function reasonFixFailed(message: string): string {
  return `수정 세션 실패: ${abbreviate(message, 200)} — 변경은 작업트리에 남김`;
}

export function reasonPushFailed(message: string): string {
  return `푸시 실패: ${abbreviate(message, 200)} — 커밋을 풀어 변경을 작업트리에 남김`;
}

/** PR 수정의 커밋을 만들지 못함(훅·git 오류) — 푸시는 하지 않았고 변경은 작업트리에 있다(PR #33 리뷰: 푸시 실패로 적지 않는다). */
export function reasonCommitFailed(message: string): string {
  return `커밋 실패: ${abbreviate(message, 200)} — 올리지 않음, 변경은 작업트리에 남김`;
}

export function reasonSyncFailed(local: readonly string[]): string {
  return `원격과 맞추지 못함${local.length === 0 ? '' : `(안 올린 변경: ${listUpTo5(local)})`} — 「피드백」으로 다시 시키거나 중단하세요`;
}

/**
 * GitHub 이 돌려준 PR head 가 봇이 앞에 올린 커밋(또는 빈 값)에 10분 넘게 머묾(I1) — 새 푸시가 반영되지 않았거나 누가 되돌렸다.
 * 그동안은 그 head 의 체크로 판정하지 않는다(앞 커밋의 결과를 새 head 에 붙이지 않게).
 */
export function reasonHeadBehind(sha: string): string {
  return sha === ''
    ? 'PR head 를 읽지 못함 — GitHub 에서 PR 을 확인하세요'
    : `PR head 가 봇의 앞 커밋(${shortSha(sha)})에 머묾 — 새 푸시가 반영되지 않았거나 되돌려졌는지 GitHub 에서 확인하세요`;
}

/** PR 확인(판정·로컬 검사 준비) 중 예외(I4) — CI_WAIT 에 머물지 않고 사람에게. 글은 오류 글 앞부분(토큰은 부르는 쪽이 이미 뺐다). */
export function reasonCheckError(message: string): string {
  return `확인 중 오류: ${abbreviate(message, 200)} — 사람이 확인해 주세요`;
}

/**
 * PR 상태 읽기(GitHub)가 CI 상한 넘게 계속 실패했다 — 토큰 만료·회수, 저장소 이름 바뀜 등. CI_WAIT 에 조용히 남지 않게 사람에게.
 * 글은 오류 글 앞부분(토큰은 GitHub 계층이 이미 뺐다).
 */
export function reasonReadFailed(message: string): string {
  return `${READ_FAILED_HEAD}: ${abbreviate(message, 200)}`;
}

/** PR 은 읽혔는데 체크(CI 결과)만 읽지 못하는 응답이 10분 넘게 이어졌다 — 그 응답으로 통과·실패를 판정하지 않는다. */
export function reasonChecksUnreadable(message: string): string {
  return `${CHECKS_UNREADABLE_HEAD}(토큰 권한을 확인하세요): ${abbreviate(message, 200)}`;
}

export function reasonWorktree(message: string): string {
  return `작업트리를 다시 만들지 못함: ${abbreviate(message, 200)}`;
}

/**
 * 병합 API 가 거부했다(405·422·403 …). GitHub 의 문구(토큰을 가린 것)를 함께 싣는다. 다른 방식으로 저절로 다시 시도하지 않는다(정한 것 (j)).
 * 405 는 병합 방식만이 아니라 브랜치 보호·승인 조건으로도 난다(「Pull Request is not mergeable」) — 셋을 함께 안내한다(N3).
 */
export function reasonMergeFailed(status: number, message: string): string {
  const detail = message.trim() === '' ? '' : `: ${abbreviate(message, 200)}`;
  return `병합 실패(${status})${detail}${status === 405 ? ' — 병합 방식(설정 → 대상 프로젝트)·브랜치 보호·승인 조건을 확인하세요' : ''}`;
}

/** 병합 처리 중 예상하지 못한 오류 — 병합 호출이 나갔는지 모르니 다음 확인에 맡긴다. */
export function reasonMergeError(message: string): string {
  return `병합 처리 중 오류: ${abbreviate(message, 200)} — 병합됐는지 다음 확인이 봅니다`;
}

/** 병합 대기 알림에 싣는 것. */
export interface MergeWaitInfo {
  /** `group/repo#12` */
  readonly ref: string;
  readonly title: string | null;
  /** 까닭(`REASON_*`·`reason*()`) */
  readonly reason: string;
  readonly prUrl: string | null;
  /** 보여 주는 PR head(전체 SHA) */
  readonly headSha: string | null;
  /** PR 의 대상 브랜치 */
  readonly base: string | null;
  /** GitHub `mergeStateStatus`(CLEAN·BLOCKED·DIRTY …) */
  readonly mergeState: string | null;
  /** CI 한 줄(`ciLine`) — 없으면 싣지 않는다 */
  readonly ci?: string | null;
  /** 첫 줄 바로 아래에 싣는 덧붙임(까닭은 그대로인데 다시 알리는 이유 — `ciTurnedFailedNote`). 없으면 싣지 않는다 */
  readonly note?: string | null;
  /**
   * 자동 병합 관문의 줄(`merge-gate.ts` 의 `gateLines` — 이 head 의 평가일 때만). 덧붙임 다음에 싣는다 — 항목 이름·detail 을
   * 첫 줄에 넣지 않는다(첫 줄의 「실패」·「중단」 같은 낱말이 알림 수준을 바꾼다). 없으면 싣지 않는다
   */
  readonly gate?: readonly string[] | null;
  readonly port: number;
  readonly sessionId: number;
}

/**
 * 병합 대기 알림·카드의 CI 한 줄(I2): **보여 주는 head 의 체크만** 센다 — 기록이 다른 head 의 것이면 「아직 없음」이라 적는다
 * (앞 head 의 통과를 새 head 옆에 보이지 않게). 체크가 없으면 로컬 검사 결과, 그것도 없으면 「체크 없음」.
 */
export function ciLine(detail: Pick<CiDetail, 'headSha' | 'checks' | 'local'> | null, headSha: string | null): string {
  if (detail === null || headSha === null || detail.headSha !== headSha) {
    return `CI: 이 커밋(${shortSha(headSha)})의 결과 아직 없음`;
  }
  const count = (outcome: string): number => detail.checks.filter((c) => c.outcome === outcome).length;
  const parts = (
    [
      ['통과', count('pass')],
      ['진행 중', count('pending')],
      ['실패', count('fail')],
    ] as const
  )
    .filter(([, n]) => n > 0)
    .map(([label, n]) => `${label} ${n}`);
  if (parts.length > 0) {
    return `CI: ${parts.join(' · ')}`;
  }
  if (detail.local !== null) {
    return `CI 없음 — 검사 명령 ${detail.local.ok ? '통과' : '실패'}: ${detail.local.command}`;
  }
  return 'CI: 체크 없음';
}

/**
 * 병합 대기 알림. 첫 줄 `병합 대기 <ref>: <까닭>`(알림함 수준 wait — `issueLevel` 이 맨 앞에서 가른다).
 * 보호 규칙이 막으면(BLOCKED) GitHub 에서 직접 병합하라고, 충돌(DIRTY)이면 봇이 기준 브랜치를 합쳐 주지 않는다고 적는다(정한 것 (d)·(bi)).
 */
export function mergeWaitText(i: MergeWaitInfo): string {
  const lines = [`병합 대기 ${i.ref}: ${i.reason}`];
  if (i.note != null && i.note !== '') {
    lines.push(i.note);
  }
  if (i.gate != null) {
    lines.push(...i.gate.filter((line) => line !== ''));
  }
  if (i.title !== null) {
    lines.push(`제목: ${i.title}`);
  }
  if (i.prUrl !== null) {
    lines.push(`PR: ${i.prUrl} (head ${shortSha(i.headSha)} → ${i.base ?? '?'})`);
  }
  if (i.ci != null && i.ci !== '') {
    lines.push(i.ci);
  }
  if (i.mergeState === 'BLOCKED') {
    lines.push('GitHub 규칙이 병합을 막고 있습니다(승인 필요 등) — GitHub 에서 직접 병합하세요. 병합되면 확인이 알아채고 정리합니다.');
  } else if (i.mergeState === 'DIRTY') {
    lines.push('「피드백」으로 수정을 시킬 수는 있지만 봇이 기준 브랜치를 합쳐 주지 않습니다 — 충돌은 GitHub 에서 풀어 주세요.');
  }
  // 세 답 모두 대상을 붙여 안내한다: 다른 대기가 함께 있으면 대상 없는 답은 받지 않는다(엉뚱한 세션이 중단·수정되지 않게)
  lines.push(
    `답변: 「병합 ${i.ref}」 / 「${i.ref} 피드백: …」 / 「${i.ref} 중단」  (화면 http://localhost:${i.port}/agent#s=${i.sessionId})`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------- PR 리뷰(3.6.0): 까닭 · 경로 판정 · PR 코멘트에 싣는 글

/** 이 head 는 이미 리뷰했고 지적이 있었다 — 같은 커밋을 다시 리뷰하지 않는다(사람이 「병합」을 누른 뒤의 재확인 등). */
export function reasonReviewed(count: number): string {
  return `리뷰 지적 ${count}건 — 이미 리뷰한 커밋, 사람 확인`;
}

/** 이 head 의 리뷰는 온전히 돌지 않았다 — 같은 커밋을 다시 리뷰하지 않는다. */
export function reasonReviewedBroken(why: string | null | undefined): string {
  const w = (why ?? '').trim();
  return `리뷰가 온전하지 않았던 커밋 — 다시 리뷰하지 않음, 사람 확인${w === '' ? '' : `: ${abbreviate(w, 200)}`}`;
}

/** 리뷰가 온전히 돌지 않았다(리뷰 세션 오류·시간 초과·결과를 읽지 못함·규칙 검토 실패 …) — 판정 없이 사람에게. */
export function reasonReviewBroken(why: string | null | undefined): string {
  const w = (why ?? '').trim();
  return `리뷰가 온전히 돌지 않음${w === '' ? '' : `: ${abbreviate(w, 200)}`} — 사람 확인`;
}

/** 리뷰할 작업트리가 PR head 가 아니거나(`null`) 안 올린 변경이 남아 있다 — PR 에 없는 코드를 리뷰하지 않는다. */
export function reasonReviewTree(local: readonly string[] | null): string {
  return local === null
    ? '리뷰하지 않음 — 작업트리가 PR head 와 다름(「피드백」으로 다시 맞추거나 GitHub 에서 확인하세요)'
    : `리뷰하지 않음 — 작업트리에 안 올린 변경이 남음: ${listUpTo5(local)}`;
}

/** PR 이 리뷰 세션의 설정·지침 파일을 바꿨다 — 리뷰어를 약하게 만들 수 있으니 리뷰를 돌리지 않고 사람이 본다. */
export function reasonReviewConfig(files: readonly string[]): string {
  return `리뷰 설정 파일이 바뀜(${listUpTo5(files)}) — 자동 리뷰를 건너뜀, 사람 확인`;
}

export function reasonReviewTooBig(lines: number, max: number): string {
  return `변경이 커서 리뷰하지 않음(${lines}줄, 상한 ${max}줄) — 사람 확인`;
}

export function reasonReviewFixMax(max: number): string {
  return `리뷰 지적 — 자동 수정 ${max}회를 다 씀`;
}

export function reasonReviewRebuttal(text: string): string {
  return `리뷰 지적에 반박 — 사람 판단: ${abbreviate(text, 300)}`;
}

/**
 * 시험 폴더 조각. `/code-review` low 가 빼는 목록을 다 알 수 없어 넓게 잡는다(PR #33 리뷰: 넓을수록 관문은 low 가 읽지 않았을 수 있는 파일이
 * 있다고 보고 medium 으로 돌리거나 보류한다 — 좁으면 low 가 읽지 않은 파일을 읽었다고 본다).
 */
const TEST_DIRS: ReadonlySet<string> = new Set([
  'test',
  'tests',
  'spec',
  '__tests__',
  'fixtures',
  '__fixtures__',
  'testdata',
  '__mocks__',
  '__snapshots__',
]);

function pathParts(path: string): string[] {
  return path
    .replaceAll('\\', '/')
    .split('/')
    .filter((p) => p !== '' && p !== '.');
}

/**
 * low 수준의 리뷰가 읽지 않는 경로인가(시험 파일): `test/`·`tests/`·`spec/`·`__tests__/`·`fixtures/`·`testdata/` 아래,
 * 또는 이름이 `*_test.*`·`*.test.*`·`*.spec.*`. 범위 파일이 모두 이런 경로면 low 는 아무것도 보지 않으니 medium 으로 올려 돌린다.
 * 대소문자는 가리지 않는다(넓게 잡는 쪽이 안전하다 — 잘못 잡아도 더 넓게 보는 수준으로 돌 뿐이다).
 */
export function isTestPath(path: string): boolean {
  const parts = pathParts(path).map((p) => p.toLowerCase());
  const name = parts.pop();
  if (name === undefined) {
    return false;
  }
  return parts.some((p) => TEST_DIRS.has(p)) || /(_test|\.test|\.spec)\.[^.]/.test(name) || name.endsWith('.snap');
}

const REVIEW_CONFIG_NAMES: ReadonlySet<string> = new Set(['claude.md', 'claude.local.md', 'agents.md', 'review.md', '.gitattributes']);

/**
 * 리뷰 세션이 읽는 설정·지침 파일인가: `.claude` 조각이 든 경로(폴더·링크 자신 포함), `CLAUDE.md`·`CLAUDE.local.md`·`AGENTS.md`·`REVIEW.md`,
 * `.gitattributes`(diff 를 숨길 수 있다 — `*.ts -diff`). 어느 깊이든, 대소문자를 가리지 않고(macOS·Windows 에서는 `claude.md` 도 같은 파일이다).
 * PR 이 이런 파일을 바꾸면 리뷰어가 그 PR 이 쓴 지침을 따르게 되므로 리뷰를 돌리지 않는다.
 */
export function isReviewConfigPath(path: string): boolean {
  const parts = pathParts(path).map((p) => p.toLowerCase());
  const name = parts.at(-1);
  return name !== undefined && (parts.includes('.claude') || REVIEW_CONFIG_NAMES.has(name));
}

/** PR 코멘트 표의 「지적」 칸에 싣는 요약의 길이 상한(첫 문장을 이 길이에서 자른다). */
export const COMMENT_SUMMARY_MAX = 160;

const HOME_PATHS: readonly RegExp[] = [/\/(?:Users|home)\/[^/\s]+/g, /[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/g];
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`)\]]+/gi;
/** 줄바꿈·탭을 포함한 제어 문자(자리표시로 쓰는 NUL 포함) */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;
const ZWSP = '​';

/** 글에서 이 PC 의 절대 경로(준 뿌리들 + 사용자 홈 꼴)를 `…` 로 바꾼다. 긴 뿌리부터(겹치는 표기 — `/private/var` 와 `/var`). */
function stripRoots(text: string, roots: readonly string[]): string {
  let t = text;
  const all = roots.flatMap((r) => [r, r.replaceAll('\\', '/')]).filter((r) => r.length > 1);
  for (const root of [...new Set(all)].sort((a, b) => b.length - a.length)) {
    t = t.replaceAll(root, '…');
  }
  for (const re of HOME_PATHS) {
    t = t.replace(re, '…');
  }
  return t;
}

/** 비밀 꼴을 가린 자리에 남기는 글. */
const MASKED = '[가림]';

/**
 * 꼴이 정해진 비밀: 개인 키 블록(끝 표시가 없으면 글 끝까지), GitHub 토큰(`ghp_`·`gho_`·`ghu_`·`ghs_`·`ghr_`·`github_pat_`),
 * `sk-ant-…`·`sk-…` 키, Slack 토큰(`xoxb-` …), AWS 접근 키 id(`AKIA…`). 모두 되짚기가 길이에 비례하게 썼다(한 자리에서 한 번 훑는다).
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}(?![0-9A-Z])/g,
];
/** 꼴이 정해지지 않은 비밀의 후보: 영숫자와 base64 글자(`+/_-`)가 32자 넘게 이어진 덩어리(뒤의 `=` 채움까지). */
const LONG_RUN = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

/**
 * 긴 덩어리가 비밀로 보이는가 — 보통 글·파일 경로를 가리지 않으려는 어림이다.
 * - 구분 글자 없이 32자 넘게 이어진 조각에 숫자가 셋 넘게 있다: 16진 덩어리(해시·키 — 40자 git SHA 도 가린다), base32·영숫자 키.
 *   긴 식별자(`handleUserAuthenticationTokenRefresh`)는 숫자가 드물어 걸리지 않는다.
 * - 또는 40자 이상이고 글자 갈래가 자주 바뀐다(`classChangeRatio` 0.45 이상): base64 덩어리(`/`·`+` 로 조각이 끊기는 것까지).
 *   낱말을 이은 경로·식별자(`src/test/java/com/acme/OAuth2LoginControllerTest`)·낙타 표기 식별자는 0.35 아래라 걸리지 않는다.
 */
function looksSecret(run: string): boolean {
  if (run.split(/[+/_=-]+/).some((piece) => piece.length >= 32 && (piece.match(/\d/g)?.length ?? 0) >= 3)) {
    return true;
  }
  return run.length >= 40 && classChangeRatio(run) >= 0.45;
}

/**
 * 이웃한 영숫자 두 글자의 갈래(대문자·소문자·숫자)가 다른 비율(구분 글자를 사이에 둔 짝은 세지 않는다).
 * 무작위 base64 는 0.65 안팎(40자에서 표준편차 0.08)이고, 낱말을 이은 경로·식별자는 낱말마다 한두 번만 바뀐다(0.2~0.35).
 */
function classChangeRatio(run: string): number {
  let pairs = 0;
  let changes = 0;
  let prev = 0;
  for (let i = 0; i < run.length; i++) {
    const c = run.charCodeAt(i);
    const cls = c >= 48 && c <= 57 ? 1 : c >= 65 && c <= 90 ? 2 : c >= 97 && c <= 122 ? 3 : 0;
    if (cls !== 0 && prev !== 0) {
      pairs++;
      if (cls !== prev) {
        changes++;
      }
    }
    prev = cls;
  }
  return pairs === 0 ? 0 : changes / pairs;
}

/**
 * 글 안의 비밀 꼴을 `[가림]` 으로 바꾼다 — PR 코멘트처럼 사람 확인 없이 공개되는 글에 쓴다(`commentSafe`·`commentPath`).
 * 리뷰 세션은 읽기 전용이지만 이 PC 의 파일을 읽을 수 있어, 주입된 지시가 토큰을 지적 요약에 인용하게 만들 수 있다. 꼴로 거르는 것이라
 * 완전하지 않다(짧은 비밀·낱말로 된 비밀번호는 못 가린다) — 사고를 줄이는 막이다. 화면에만 보이는 원문·요약에는 쓰지 않는다.
 */
export function maskSecrets(text: string): string {
  let t = text;
  for (const shape of SECRET_SHAPES) {
    t = t.replace(shape, MASKED);
  }
  return t.replace(LONG_RUN, (run) => (looksSecret(run) ? MASKED : run));
}

/** 첫 문장으로 치는 가장 짧은 길이 — 이보다 앞에서 끊기는 마침 부호(`e.g. `·`1. `)는 넘긴다. */
const SENTENCE_MIN = 8;

/** 첫 문장(마침 부호 뒤에 공백이나 끝이 오는 자리까지). 그런 자리가 없으면 글 전체. */
function firstSentence(text: string): string {
  for (const m of text.matchAll(/[.!?。](?=\s|$)/g)) {
    const end = m.index + 1;
    if (end >= SENTENCE_MIN) {
      return text.slice(0, end);
    }
  }
  return text;
}

/**
 * 모델이 쓴 글(리뷰 지적의 요약)을 PR 코멘트 표의 한 칸에 실을 수 있게 무른다 — 그 글은 사람 확인 없이 공개 PR 에 게시된다.
 * - 첫 문장만, `max` 자까지. 줄바꿈·제어 문자는 공백으로.
 * - 이 PC 의 절대 경로(`roots` — 홈·작업 디렉터리, 그리고 `/Users/<이름>` 꼴)는 `…` 로.
 * - `@이름`(알림이 간다)·`#숫자`·`GH-숫자`(다른 이슈에 역링크)는 폭 없는 공백을 끼워 끊는다.
 * - 그림·링크 문법(`![`·`](`)은 괄호를 무르고, `http(s)://` 주소는 코드 스팬으로(그림은 GitHub 의 프록시가 그 주소를 부른다 — 글이 밖으로 나간다).
 * - `<`·`>`·`&` 는 엔티티로(HTML 을 끼워 넣지 못하게), `|` 는 `\|`(표가 깨지지 않게), 백틱은 `'` 로(코드 스팬을 열어 위의 무름을 비켜 가지 못하게).
 * - 비밀 꼴(토큰·키·긴 16진/base64 덩어리)은 `[가림]` 으로(`maskSecrets`) — 자르기 전에 가린다(잘린 토큰의 앞부분이 남지 않게).
 */
export function commentSafe(text: string | null | undefined, roots: readonly string[] = [], max: number = COMMENT_SUMMARY_MAX): string {
  let t = maskSecrets(
    stripRoots(text ?? '', roots)
      .replace(CONTROL_CHARS, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  t = firstSentence(t);
  if (t.length > max) {
    t = `${t.slice(0, max)}…`;
  }
  const urls: string[] = [];
  t = t.replace(URL_IN_TEXT, (url) => {
    urls.push(url);
    return `\u0000${urls.length - 1}\u0000`;
  });
  t = t
    .replaceAll('`', "'")
    .replaceAll('\\', '\\\\')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '\\|')
    .replaceAll('@', `@${ZWSP}`)
    .replace(/#(?=\d)/g, `#${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, (m) => `${m}${ZWSP}`)
    .replaceAll('![', '!\\[')
    .replaceAll('](', ']\\(');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codeSpan(urls[Number(i)] ?? ''));
}

/**
 * 글을 코드 스팬으로(표 칸 안) — 백틱·제어 문자를 빼고 `|` 를 무른다. 코드 스팬 안에서는 멘션·링크·HTML 이 먹지 않는다.
 * `\` 는 `/` 로 바꾼다: 코드 스팬 안의 `\` 는 무를 수 없고, `…\` 바로 뒤에 무른 `\|` 가 오면 표가 `\\` 를 한 짝으로 읽어 칸이 갈린다.
 */
export function codeSpan(text: string): string {
  const t = text.replace(CONTROL_CHARS, ' ').replaceAll('`', '').replaceAll('\\', '/').replaceAll('|', '\\|').trim();
  return t === '' ? '' : `\`${t}\``;
}

/**
 * PR 코멘트에 싣는 파일 경로: 이 PC 의 절대 경로를 지우고 코드 스팬으로. 줄 번호가 있으면 `경로:줄`.
 * 경로 칸도 모델이 쓴 글이다(범위 밖 지적의 경로는 범위 파일과 맞춰 보지도 않는다) — 비밀 꼴을 가린다.
 */
export function commentPath(file: string, line: number | null, roots: readonly string[] = []): string {
  const path = maskSecrets(stripRoots(file, roots).replaceAll('\\', '/'));
  return codeSpan(line === null ? path : `${path}:${line}`);
}
