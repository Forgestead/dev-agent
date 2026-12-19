import type { ReviewPass } from '../agent/coding-agent.ts';
import type { PrReviewFindingView, ReviewEngine } from '../api/agent.ts';
import { abbreviate, commentPath, commentSafe, shortSha } from './texts.ts';

/**
 * PR 리뷰의 순수 함수: 리뷰 결과(포트의 `ReviewPass` 들)를 판정하고, 앞 회차의 반박과 견주고, PR 코멘트 글을 만든다.
 * 리뷰 원문의 형식(`/code-review` 의 줄·JSON)은 여기서 모른다 — 어댑터가 푼 지적(`findings`)만 본다.
 */

/** 리뷰하는 변경의 크기 상한(범위 diff 의 추가+삭제 줄). 넘으면 리뷰하지 않고 사람에게(큰 diff 는 리뷰가 일부만 읽는다 — 실측 13,141줄에 337초). */
export const REVIEW_MAX_LINES = 8000;
/** PR 코멘트 길이 상한(GitHub 은 65,536자). */
export const COMMENT_MAX = 60_000;
/** 같은 지적으로 보는 줄 차이·요약 낱말의 겹침(Jaccard) 문턱 — 실측: 같은 버그의 요약끼리 low↔low 0.65, low↔medium 0.33~0.36. */
/** 한 차례에서 받는 지적 수·글 길이·원문 길이의 상한 — 리뷰 세션이 터무니없이 많이·길게 내도 기록(`pr_review`)과 세션 상세 응답이 커지지 않게. */
const PASS_FINDINGS_MAX = 50;
const FINDING_TEXT_MAX = 4000;
const RAW_MAX = 200_000;
const SAME_LINE_GAP = 5;
const SAME_SUMMARY_JACCARD = 0.4;

export interface ReviewJudgement {
  /** pass = 범위 안 important 없음 · fail = 있음 · none = 판정 없음(온전하지 않음) */
  readonly verdict: 'pass' | 'fail' | 'none';
  /** 주 차례의 엔진 */
  readonly engine: ReviewEngine;
  /** 모든 차례가 온전히 돌았다 */
  readonly ranOk: boolean;
  /** 온전하지 않은 까닭 또는 덧붙임(범위 밖 n건 …). 없으면 null */
  readonly why: string | null;
  readonly findings: readonly PrReviewFindingView[];
  /** 원문: 주 차례 + (규칙 차례가 있으면) `--- rules ---` 뒤에 그 원문 */
  readonly raw: string | null;
  /** 범위 안 important 수 */
  readonly important: number;
}

/** 경로를 견줄 모양으로: `\` → `/`, 앞의 `./` 를 뗀다. */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
}

/**
 * 지적의 경로를 범위 파일과 맞춘다. 그대로 맞지 않으면 모델이 흔히 내는 꼴 — 저장소 기준인데 `/` 로 시작한 `/stats.js`, diff 머리의
 * `a/stats.js`·`b/stats.js` — 을 벗겨 다시 맞춰 본다. 맞으면 그 범위 파일의 경로, 아니면 null(범위 밖).
 * 그대로 맞는 것이 먼저다(`b/` 폴더의 파일이 범위에 있으면 그것). 벗겨서 맞춘 것이 실은 다른 파일이었어도 범위 안으로 더 셀 뿐이다 —
 * 읽지 못한 경로의 important 를 「범위 밖」으로 빼 통과로 만드는 것보다 안전하다.
 */
function rangePathOf(file: string, range: ReadonlySet<string>): string | null {
  const rooted = file.replace(/^\/+/, '');
  const candidates = [file, rooted, file.replace(/^[ab]\//, ''), rooted.replace(/^[ab]\//, '')];
  return candidates.find((c) => c !== '' && range.has(c)) ?? null;
}

/**
 * 리뷰 결과를 판정한다. `rangeFiles` 는 이 PR 이 바꾼 파일(작업트리 기준 상대 경로) — 그 밖의 파일을 가리킨 지적은 세지 않는다
 * (medium 은 기본 브랜치와의 차이도 읽어 범위 밖 지적이 섞인다 — 실측). 경로는 `rangePathOf` 로 맞춘다(기록의 `file` 도 맞은 범위 파일의 경로).
 * - 주 차례가 온전하지 않으면(`ran=false`·지적을 읽지 못함) `none`.
 * - 규칙을 줬는데(`rulesExpected`) 규칙 차례가 없거나 온전하지 않으면 `none`.
 * - 어느 차례든 범위 밖 지적이 있고 출력 상한에 닿았으면(`capped`) `none` — 범위 안 지적이 상한에 밀려났을 수 있다.
 * - 그 밖: 범위 안 important 가 있으면 `fail`, 없으면 `pass`.
 */
export function judgeReview(
  passes: readonly ReviewPass[],
  rangeFiles: readonly string[],
  options: { readonly rulesExpected?: boolean } = {},
): ReviewJudgement {
  const range = new Set(rangeFiles.map(normalizePath));
  const main = passes.find((p) => p.engine !== 'rules') ?? null;
  const rules = passes.find((p) => p.engine === 'rules') ?? null;
  const findings: PrReviewFindingView[] = [];
  for (const pass of [main, rules]) {
    for (const f of (pass?.findings ?? []).slice(0, PASS_FINDINGS_MAX)) {
      const given = normalizePath(f.file);
      const matched = rangePathOf(given, range);
      const file = matched ?? given;
      findings.push({
        source: pass!.engine,
        file,
        line: f.line,
        severity: f.severity,
        summary: abbreviate(f.summary, FINDING_TEXT_MAX),
        scenario: f.scenario === null ? null : abbreviate(f.scenario, FINDING_TEXT_MAX),
        inRange: matched !== null,
        disposition: null,
      });
    }
  }
  const joined =
    main === null ? '' : [main.raw ?? '', ...(rules !== null ? [`--- rules ---\n${rules.raw ?? ''}`] : [])].join('\n\n').trim();
  const raw = joined === '' ? null : abbreviate(joined, RAW_MAX);
  const engine: ReviewEngine = main?.engine ?? 'code-review';
  const important = findings.filter((f) => f.inRange && f.severity === 'important').length;
  const none = (ranOk: boolean, why: string): ReviewJudgement => ({ verdict: 'none', engine, ranOk, why, findings, raw, important });

  if (main === null) {
    return none(false, '리뷰 결과가 없습니다');
  }
  if (!main.ran || main.findings === null) {
    return none(false, main.why ?? '리뷰 결과를 읽지 못했습니다');
  }
  if ((options.rulesExpected === true && rules === null) || (rules !== null && (!rules.ran || rules.findings === null))) {
    const why = (rules?.why ?? '').trim();
    return none(false, `규칙 검토가 온전하지 않음${why === '' ? '' : `: ${why}`}`);
  }
  const outside = findings.filter((f) => !f.inRange).length;
  for (const pass of [main, rules]) {
    if (pass !== null && pass.capped && findings.some((f) => f.source === pass.engine && !f.inRange)) {
      return none(true, `범위 밖 지적 ${outside}건이 출력 상한을 채움 — 범위 안 지적이 밀려났을 수 있음`);
    }
  }
  const denials = passes.reduce((n, p) => n + p.denials, 0);
  const toolErrors = passes.reduce((n, p) => n + p.toolErrors, 0);
  const notes = [
    ...(outside > 0 ? [`범위 밖 지적 ${outside}건(세지 않음)`] : []),
    ...(denials > 0 ? [`권한 거부 ${denials}건`] : []),
    ...(toolErrors > 0 ? [`도구 오류 ${toolErrors}건`] : []),
  ];
  return {
    verdict: important > 0 ? 'fail' : 'pass',
    engine,
    ranOk: true,
    why: notes.length === 0 ? null : notes.join(' · '),
    findings,
    raw,
    important,
  };
}

type FindingKey = Pick<PrReviewFindingView, 'file' | 'line' | 'summary'>;

/** 요약을 낱말 집합으로(소문자, 두 글자 이상 — 글자·숫자·`_` 만). */
function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((w) => w.length >= 2),
  );
}

/** 두 요약의 낱말 겹침(Jaccard, 0~1). 둘 다 낱말이 없으면 0. */
export function summaryOverlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) {
    return 0;
  }
  let common = 0;
  for (const w of x) {
    if (y.has(w)) {
      common++;
    }
  }
  return common / (x.size + y.size - common);
}

/**
 * 같은 지적인가: 같은 파일 **그리고** (줄 차이가 5 이하 **또는** 요약 낱말의 겹침이 0.4 이상).
 * 수정 세션이 반박한 지적을 다음 리뷰가 또 내면 수정으로 다시 넘기지 않고 사람에게 묻는 데 쓴다.
 */
export function sameFinding(a: FindingKey, b: FindingKey): boolean {
  if (normalizePath(a.file) !== normalizePath(b.file)) {
    return false;
  }
  if (a.line !== null && b.line !== null && Math.abs(a.line - b.line) <= SAME_LINE_GAP) {
    return true;
  }
  return summaryOverlap(a.summary, b.summary) >= SAME_SUMMARY_JACCARD;
}

/** 이번 지적 중 앞에서 반박한 지적과 같은 것이 있는가(범위 안 important 끼리). */
export function repeatsRebutted(current: readonly PrReviewFindingView[], earlier: readonly PrReviewFindingView[]): boolean {
  const rebutted = earlier.filter((f) => f.disposition === 'rebutted');
  return current.some((f) => f.inRange && f.severity === 'important' && rebutted.some((r) => sameFinding(f, r)));
}

/** 수정으로 넘기는 지적(범위 안 important)에 처리를 적는다. 그 밖의 지적은 그대로. */
export function markDisposition(findings: readonly PrReviewFindingView[], disposition: 'fix' | 'rebutted'): PrReviewFindingView[] {
  return findings.map((f) => (f.inRange && f.severity === 'important' ? { ...f, disposition } : f));
}

export interface ReviewCommentInput {
  readonly round: number;
  readonly headSha: string;
  readonly engine: ReviewEngine;
  readonly level: string;
  readonly verdict: 'pass' | 'fail' | 'none';
  readonly why: string | null;
  readonly findings: readonly PrReviewFindingView[];
  /** 서명에 쓰는 에이전트 이름 */
  readonly agentName: string;
  /** 글에서 지울 이 PC 의 절대 경로(홈·작업 디렉터리·작업트리의 두 표기) */
  readonly roots: readonly string[];
}

const SEVERITY_ORDER: Readonly<Record<string, number>> = { important: 0, pre_existing: 1, nit: 2 };

/**
 * PR 에 다는 리뷰 코멘트(회차마다 하나). 머리·판정 한 줄·표(파일:줄 / 심각도 / 지적).
 * **원문·실패 시나리오·전체 요약은 싣지 않는다** — 요약의 첫 문장만 무른 글로(`commentSafe`). 사람 확인 없이 공개되는 글이다.
 * 범위 밖 지적은 요약 없이 「범위 밖 — 세지 않음」. 60,000자를 넘으면 뒤의 줄을 뺀다.
 */
export function reviewCommentBody(i: ReviewCommentInput): string {
  const counted = i.findings.filter((f) => f.inRange && f.severity === 'important').length;
  const verdict =
    i.verdict === 'pass'
      ? '**판정: 통과** — 이 PR 이 바꾼 범위에서 병합을 막을 지적(important)이 없습니다.'
      : i.verdict === 'fail'
        ? `**판정: 지적 ${counted}건** — 이 PR 이 바꾼 범위의 important 지적입니다.`
        : `**판정 없음** — ${i.why === null ? '리뷰가 온전히 돌지 않았습니다' : commentSafe(i.why, i.roots, 300)}. 사람이 확인해 주세요.`;
  const head = `🤖 **Dev Agent 리뷰 ${i.round}회차** · \`${shortSha(i.headSha)}\` · ${i.engine}/${i.level}`;
  const note = i.verdict !== 'none' && i.why !== null ? `\n\n_${commentSafe(i.why, i.roots, 300)}_` : '';
  const foot = `\n\n_지적의 전체 내용은 Dev Agent 화면의 PR 탭에 있습니다 · ${commentSafe(i.agentName, i.roots, 60)} 이슈 에이전트_`;
  const sorted = [...i.findings].sort(
    (a, b) =>
      Number(!a.inRange) - Number(!b.inRange) ||
      (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  let body = `${head}\n\n${verdict}${note}`;
  if (sorted.length > 0) {
    body += '\n\n| 파일:줄 | 심각도 | 지적 |\n|---|---|---|';
    let left = sorted.length;
    for (const f of sorted) {
      const row = `\n| ${commentPath(f.file, f.line, i.roots)} | ${f.severity}${f.source === 'rules' ? ' (규칙)' : ''} | ${f.inRange ? commentSafe(f.summary, i.roots) : '범위 밖 — 세지 않음'} |`;
      if (body.length + row.length + foot.length + 40 > COMMENT_MAX) {
        body += `\n\n…외 ${left}건(길어서 줄임)`;
        break;
      }
      body += row;
      left--;
    }
  }
  return body + foot;
}
