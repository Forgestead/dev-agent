import { resultText, type StreamMessage } from '@forgestead/agent-core/claude/stream.ts';

import type { ReviewLevel } from '../../api/agent.ts';
import type { ReviewPass } from '../coding-agent.ts';
import { isCapped, parseFindings } from './review-parse.ts';

/**
 * 리뷰 한 차례의 스트림을 보고 「온전히 돌았는가」를 가린다(순수 함수). 리뷰가 조용히 헛돌았는데(명령을 부르지 않음·다른 범위를 읽음·
 * 파일 내용만 보고 답함) 그 결과를 「지적 없음」으로 읽으면 리뷰하지 않은 PR 이 통과한다 — 그래서 실제로 실행됐다는 증거를 스트림에서 찾는다.
 *
 * 조건과 메시지 모양은 Claude Code 2.1.337(SDK 0.3.336)에서 엔진과 같은 옵션으로 뜬 스트림을 보고 정했다
 * (고정 자료 `test/fixtures/review/*.json`). 공식 문서에 없는 계약이라 Claude Code 를 올리면 `bun run engine:smoke review` 로 다시 본다.
 */

export interface DetectContext {
  readonly level: ReviewLevel;
  /** 비교 기준(merge-base)의 전체 SHA. */
  readonly base: string;
  /** 작업트리 경로(여러 표기 가능 — 원문의 절대 경로를 상대 경로로 바꿀 때 쓴다). */
  readonly cwd: string | readonly string[];
}

/** 명령에서 기준 커밋으로 알아보는 최소 길이(전체 SHA 를 줄여 적은 것도 받는다). */
const BASE_PREFIX = 12;
const SKILL = 'code-review';

/** init 메시지에 `Skill` 도구와 `code-review` 명령이 있는가(없으면 이 Claude Code 로는 `/code-review` 를 부를 수 없다). init 이 없으면 null. */
export function codeReviewAvailable(messages: readonly StreamMessage[]): boolean | null {
  const init = initOf(messages);
  if (init === null) {
    return null;
  }
  return strings(init.tools).includes('Skill') && strings(init.slash_commands).includes(SKILL);
}

/**
 * `/code-review` 차례. `ran=true` 는 아래가 **모두** 맞을 때다:
 * 1. init 의 도구에 `Skill`, 명령에 `code-review`.
 * 2. 최상위에서 `Skill(code-review)` 를 정확히 한 번, 인자 `<수준> <base>...HEAD` 로 불렀다.
 * 3. 그 결과가 오류가 아니고 포크 실행의 결과(`success`·`commandName`·`status: 'forked'`·글 `result`)다.
 * 4. 그 호출에 묶인 작업이 이 범위(``Review target: `<base>...HEAD` ``)로 시작했고 끝났다(`completed`).
 * 5. 포크 안에서 이 범위의 diff 를 실제로 읽었다({@link readRangeDiff}).
 * 6. 원문이 읽힌다.
 */
export function detectCodeReview(messages: readonly StreamMessage[], context: DetectContext): ReviewPass {
  const { denials, toolErrors } = countDenials(messages);
  const fallbackRaw = finalText(messages);
  const fail = (why: string, raw: string | null = fallbackRaw, findings: ReviewPass['findings'] = null): ReviewPass => ({
    engine: 'code-review',
    ran: false,
    why,
    raw,
    findings,
    capped: findings !== null && isCapped(findings.length, 'code-review', context.level),
    denials,
    toolErrors,
  });

  // 1
  const init = initOf(messages);
  if (init === null) {
    return fail('리뷰 세션이 시작되지 않았습니다');
  }
  if (!strings(init.tools).includes('Skill')) {
    return fail('Skill 도구가 없습니다(슬래시 명령 꺼짐)');
  }
  if (!strings(init.slash_commands).includes(SKILL)) {
    return fail('이 Claude Code 에 /code-review 명령이 없습니다');
  }

  // 2
  const calls = toolUses(messages, null).filter((u) => u.name === 'Skill' && u.input.skill === SKILL);
  if (calls.length === 0) {
    return fail('/code-review 를 부르지 않았습니다');
  }
  if (calls.length > 1) {
    return fail(`/code-review 를 여러 번 불렀습니다(${calls.length}번)`);
  }
  const call = calls[0]!;
  const range = `${context.base}...HEAD`;
  if (call.input.args !== `${context.level} ${range}`) {
    return fail(
      `/code-review 의 인자가 다릅니다: ${short(typeof call.input.args === 'string' ? call.input.args : JSON.stringify(call.input.args ?? null), 80)}`,
    );
  }

  // 3
  const answer = toolResults(messages).get(call.id);
  if (answer === undefined) {
    return fail('/code-review 의 결과가 오지 않았습니다');
  }
  const forked = answer.toolUseResult;
  if (answer.isError || typeof forked === 'string') {
    return fail(`/code-review 가 오류로 끝났습니다: ${short(typeof forked === 'string' ? forked : answer.text, 160)}`);
  }
  if (
    !isRecord(forked) ||
    forked.success !== true ||
    forked.commandName !== SKILL ||
    forked.status !== 'forked' ||
    typeof forked.result !== 'string'
  ) {
    return fail('/code-review 의 결과 모양이 다릅니다(포크 실행이 아님)');
  }
  const raw = forked.result;
  const findings = parseFindings(raw, context.cwd);

  // 4
  const tasks = messages.filter((m) => m.type === 'system' && m.tool_use_id === call.id);
  const started = tasks.find((m) => m.subtype === 'task_started');
  if (started === undefined || typeof started.prompt !== 'string' || !started.prompt.startsWith(`Review target: \`${range}\``)) {
    return fail('/code-review 의 리뷰 대상이 이 PR 범위가 아닙니다', raw, findings);
  }
  if (!tasks.some((m) => m.subtype === 'task_notification' && m.status === 'completed')) {
    return fail('/code-review 작업이 끝나지 않았습니다', raw, findings);
  }

  // 5
  if (!readRangeDiff(messages, call.id, context.base)) {
    return fail('리뷰가 이 PR 범위의 diff 를 읽지 않았습니다', raw, findings);
  }

  // 6
  if (findings === null) {
    return fail('리뷰 결과를 읽지 못했습니다', raw);
  }
  return {
    engine: 'code-review',
    ran: true,
    why: null,
    raw,
    findings,
    capped: isCapped(findings.length, 'code-review', context.level),
    denials,
    toolErrors,
  };
}

/**
 * 내장 리뷰어·맞춤 규칙 차례(명령 없이 프롬프트로 시킨 리뷰). `ran=true` 는 결과가 오류가 아니고, 최상위에서 이 범위의 diff 를 실제로
 * 읽었고, 원문(마지막 답)이 읽힐 때다.
 */
export function detectDiffReview(messages: readonly StreamMessage[], engine: 'builtin' | 'rules', context: DetectContext): ReviewPass {
  const { denials, toolErrors } = countDenials(messages);
  const raw = finalText(messages);
  const findings = raw === null ? null : parseFindings(raw, context.cwd);
  const pass = (ran: boolean, why: string | null): ReviewPass => ({
    engine,
    ran,
    why,
    raw,
    findings,
    capped: findings !== null && isCapped(findings.length, engine, context.level),
    denials,
    toolErrors,
  });
  const result = resultOf(messages);
  if (result === null) {
    return pass(false, '리뷰 세션이 결과 없이 끝났습니다');
  }
  if (result.is_error === true || (typeof result.subtype === 'string' && result.subtype !== 'success')) {
    return pass(false, `리뷰 세션이 오류로 끝났습니다: ${short(raw ?? String(result.subtype ?? ''), 160)}`);
  }
  if (!readRangeDiff(messages, null, context.base)) {
    return pass(false, '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다');
  }
  if (findings === null) {
    return pass(false, '리뷰 결과를 읽지 못했습니다');
  }
  return pass(true, null);
}

/**
 * 이 범위의 diff 를 실제로 읽었는가. `parent` 아래의 Bash 호출과 그 결과에서 증거를 찾는다(결과에 `diff --git ` 줄이 있어야 읽은 것이다 —
 * 큰 출력이 파일로 넘어가 미리보기만 온 `<persisted-output>` 도 그 줄이 보이면 된다). 둘 중 하나면 참:
 *
 * - **범위의 diff 전문**: 명령의 한 토막이 `git … diff` 이고 기준 커밋(전체 SHA 또는 앞 12자 이상)을 담고 통계만 보는 것
 *   (`--stat`·`--name-only` …)이 아니며, 결과에 `diff --git ` 줄이 있다.
 * - **범위를 통계로 확인 + HEAD 까지의 diff 전문**: 기준을 담은 `git diff … --stat` 의 결과(`N files changed`)가 있고, 다른 토막·다른 호출이
 *   `git diff <ref>...HEAD`(또는 `..HEAD`) 전문을 읽었다. medium 은 `git diff main...HEAD; git diff <base>...HEAD --stat` 처럼 읽기도 한다
 *   (실측 6번 중 1번). 그 diff 는 이 범위를 품는다 — 기본 브랜치에는 이 PR 의 커밋이 없으니 그쪽 merge-base 가 이 범위의 기준보다 뒤일 수
 *   없다(넘치는 쪽은 부르는 쪽이 「범위 밖」으로 가른다). `<ref>` 는 이름 있는 참조여야 한다({@link fromNamedRef} — `HEAD~1...HEAD` 나
 *   다른 SHA 에서 시작한 diff 는 이 PR 의 뒤쪽 커밋만 보인다).
 *
 * 참이 아닌 것(실측): `git diff <base>...HEAD --stat` 만 돌린 것, `git diff origin/HEAD...HEAD` 가 `fatal` 로 끝나고 통계만 나온 것,
 * diff 명령이 권한 거부로 돌지 않아 파일 내용만 읽은 것, 기본 브랜치와의 diff 만 읽고 이 범위는 보지 않은 것, 시험 파일을 빼고 읽어 빈 diff.
 *
 * 결과의 `is_error` 는 보지 않는다: 거부된 호출의 결과에는 diff 가 없고, diff 를 낸 뒤 뒤 토막이 실패한 호출은 읽은 것이다.
 */
export function readRangeDiff(messages: readonly StreamMessage[], parent: string | null, base: string): boolean {
  if (base.length < BASE_PREFIX) {
    return false;
  }
  const results = toolResults(messages);
  let rangeChecked = false;
  let fullRead = false;
  for (const use of toolUses(messages, parent)) {
    const answer = results.get(use.id);
    if (use.name !== 'Bash' || typeof use.input.command !== 'string' || answer === undefined) {
      continue;
    }
    const kinds = diffKinds(use.input.command, base);
    const patch = /^diff --git /m.test(answer.text);
    if (kinds.rangeFull && patch) {
      return true;
    }
    rangeChecked ||= kinds.rangeStat && /\d+ files? changed/.test(answer.text);
    fullRead ||= kinds.otherFull && patch;
  }
  return rangeChecked && fullRead;
}

const STAT_ONLY = /(?:^|\s)--(?:stat|shortstat|numstat|dirstat|summary|name-only|name-status|quiet|check)\b/;
const STAT_SUMMARY = /(?:^|\s)--(?:stat|shortstat)\b/;
const WITH_PATCH = /(?:^|\s)(?:-p|-u|--patch)(?:\s|$)/;
/** `<참조>...HEAD`(`..HEAD`)의 앞쪽 참조. */
const TO_HEAD = /(?:^|[\s'"])([^\s'"]+?)\.{2,3}HEAD(?=\s|$|['"])/g;
/** 이름으로 적은 참조에 쓰이는 글자만(`~`·`^`·`@{…}`·`$변수`·`$(…)` 가 든 것은 이름이 아니다). */
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
/** `HEAD` 와 git 이 스스로 옮기는 참조(`ORIG_HEAD`·`FETCH_HEAD`·`MERGE_HEAD` …). `origin/HEAD` 는 기본 브랜치라 여기 들지 않는다. */
const MOVING_REF = /^(?:[a-z]+_)*head(?![a-z0-9])/i;
const HEX_SHA = /^[0-9a-f]{7,}$/i;

/**
 * 「다른 기준에서 HEAD 까지」의 그 기준이 이름 있는 참조(`main`·`origin/HEAD`·`origin/develop` …)인가. 그런 diff 만 이 범위를 품는다고 본다.
 * `HEAD~1...HEAD`·`HEAD^..HEAD`·`<PR 중간 커밋 SHA>...HEAD` 는 이 PR 의 뒤쪽 커밋만 보인다 — 범위를 통계로만 확인하고 마지막 커밋의 diff 를
 * 읽은 리뷰를 온전하다고 하지 않는다. 이 범위의 기준 SHA 자신은 `rangeFull` 이 다룬다. 16진 글자만으로 된 7자 이상의 브랜치 이름은
 * SHA 와 가를 수 없어 받지 않는다(온전하지 않은 쪽으로 — 내장 리뷰어가 한 번 더 본다).
 */
function fromNamedRef(piece: string): boolean {
  for (const m of piece.matchAll(TO_HEAD)) {
    const ref = m[1]!;
    if (REF_NAME.test(ref) && !MOVING_REF.test(ref) && !HEX_SHA.test(ref)) {
      return true;
    }
  }
  return false;
}

/** 명령의 토막(`;`·`&&`·`||`·줄바꿈으로 나눈 것)들이 무엇을 내는가: 이 기준과의 diff 전문 / 이 기준과의 통계 / 이름 있는 다른 기준에서 HEAD 까지의 diff 전문. */
function diffKinds(command: string, base: string): { rangeFull: boolean; rangeStat: boolean; otherFull: boolean } {
  const prefix = base.slice(0, BASE_PREFIX);
  const kinds = { rangeFull: false, rangeStat: false, otherFull: false };
  for (const piece of command.split(/;|&&|\|\||\n/)) {
    // 파이프 뒤(`| head -400`)는 보지 않는다
    const head = piece.split('|')[0]!;
    if (!/\bgit\b.*\sdiff(?:\s|$)/.test(head)) {
      continue;
    }
    const full = !STAT_ONLY.test(head) || WITH_PATCH.test(head);
    if (head.includes(prefix)) {
      kinds.rangeFull ||= full;
      kinds.rangeStat ||= STAT_SUMMARY.test(head);
    } else {
      kinds.otherFull ||= full && fromNamedRef(head);
    }
  }
  return kinds;
}

// ---------------------------------------------------------------- 스트림 읽기

interface ToolUse {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

interface ToolAnswer {
  readonly isError: boolean;
  readonly text: string;
  /** 그 결과 메시지의 `tool_use_result`(오류면 글, 포크 실행이면 객체). */
  readonly toolUseResult: unknown;
}

function initOf(messages: readonly StreamMessage[]): StreamMessage | null {
  return messages.find((m) => m.type === 'system' && m.subtype === 'init') ?? null;
}

function resultOf(messages: readonly StreamMessage[]): StreamMessage | null {
  return messages.findLast((m) => m.type === 'result') ?? null;
}

/** 마지막 답(result 의 글). 없으면 null. */
function finalText(messages: readonly StreamMessage[]): string | null {
  const result = resultOf(messages);
  return result !== null && typeof result.result === 'string' && result.result.trim() !== '' ? result.result : null;
}

/** `parent` 바로 아래의 도구 호출(null = 최상위). */
function toolUses(messages: readonly StreamMessage[], parent: string | null): ToolUse[] {
  const out: ToolUse[] = [];
  for (const m of messages) {
    if (m.type !== 'assistant' || (m.parent_tool_use_id ?? null) !== parent) {
      continue;
    }
    for (const block of contentBlocks(m)) {
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        out.push({ id: block.id, name: block.name, input: isRecord(block.input) ? block.input : {} });
      }
    }
  }
  return out;
}

/** 도구 호출 id → 결과. */
function toolResults(messages: readonly StreamMessage[]): Map<string, ToolAnswer> {
  const out = new Map<string, ToolAnswer>();
  for (const m of messages) {
    if (m.type !== 'user') {
      continue;
    }
    for (const block of contentBlocks(m)) {
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        out.set(block.tool_use_id, { isError: block.is_error === true, text: resultText(block.content), toolUseResult: m.tool_use_result });
      }
    }
  }
  return out;
}

/**
 * 세지 않는 거부: 포크가 결과를 넘기려고 부르는 `ReportFindings` 는 허용 목록 밖이라 늘 거부되고 리뷰는 글로 답한다(위 PR 리뷰의
 * 알려진 흔들림) — 리뷰가 덜 본 것이 아니므로 자동 병합 관문의 「거부 0」에서 뺀다. 그 도구의 실패는 도구 오류로도 세지 않는다
 * (리뷰는 그 도구 없이 글로 답한다 — 판정과 무관하다).
 */
const UNCOUNTED_DENIALS: ReadonlySet<string> = new Set(['ReportFindings']);

/**
 * 거부로 읽는 도구 결과 글. 실측(Claude Code 2.1.337): 권한 방식·Bash 규칙 거부는 `Permission to use Bash with command … has been
 * denied.`, `Read(~/…)` 규칙 거부는 `File is in a directory that is denied by your permission settings.` — 뒤의 것은
 * `system/permission_denied` 를 내지 않고 result 의 `permission_denials` 에만 온다. 포크 안의 규칙 거부가 바깥 result 에 오는지는
 * 재지 않았으므로 글로도 거부를 알아본다(닫힌 쪽 — OS 의 `Permission denied` 같은 실패도 거부로 센다).
 */
const DENIED_TEXT = /\bdenied\b/i;

/**
 * 권한 거부 수와 그 밖의 도구 오류 수. 거부 한 건은 여러 곳(`system/permission_denied`, 그 도구 결과의 `is_error`, result 의
 * `permission_denials`)에 나타나므로 도구 호출 id 로 한 번씩 센다 — 포크 안의 권한 방식 거부도 앞의 두 곳에 오고 바깥 result 에도
 * 실린다(고정 자료 `medium-big`). 거부 기록이 없어도 결과 글이 거부 꼴(`DENIED_TEXT`)이면 거부다.
 * 그 밖에 `is_error` 만 있는 결과는 명령이 돌았다가 실패한 것(도구 오류)이라 따로 센다: low `/code-review` 의
 * `':!__tests__'` pathspec 이 git 에서 `Unimplemented pathspec magic '_'` 로 끝나고 리뷰어가 다른 꼴로 다시 읽는 일이
 * 실제 GitHub 실측(2026-12-07)에서 나왔다 — 리뷰가 범위 diff 를 읽었는지는 `readRangeDiff` 가 따로 본다.
 * `UNCOUNTED_DENIALS` 의 도구는 어느 쪽에도 세지 않는다(이름은 어느 깊이의 호출에서든 id 로 찾는다).
 */
function countDenials(messages: readonly StreamMessage[]): { denials: number; toolErrors: number } {
  const ids = new Set<string>();
  const names = new Map<string, string>();
  const named = (id: string, name: unknown): void => {
    if (typeof name === 'string' && !names.has(id)) {
      names.set(id, name);
    }
  };
  for (const m of messages) {
    if (m.type === 'system' && m.subtype === 'permission_denied' && typeof m.tool_use_id === 'string') {
      ids.add(m.tool_use_id);
      named(m.tool_use_id, m.tool_name);
    } else if (m.type === 'result' && Array.isArray(m.permission_denials)) {
      for (const d of m.permission_denials) {
        if (isRecord(d) && typeof d.tool_use_id === 'string') {
          ids.add(d.tool_use_id);
          named(d.tool_use_id, d.tool_name);
        }
      }
    } else if (m.type === 'assistant') {
      for (const block of contentBlocks(m)) {
        if (block.type === 'tool_use' && typeof block.id === 'string') {
          named(block.id, block.name);
        }
      }
    }
  }
  const failed: string[] = [];
  for (const [id, answer] of toolResults(messages)) {
    if (answer.isError && !ids.has(id)) {
      if (DENIED_TEXT.test(answer.text)) {
        ids.add(id);
      } else {
        failed.push(id);
      }
    }
  }
  const counted = (id: string): boolean => !UNCOUNTED_DENIALS.has(names.get(id) ?? '');
  return { denials: [...ids].filter(counted).length, toolErrors: failed.filter(counted).length };
}

function contentBlocks(m: StreamMessage): Record<string, unknown>[] {
  const content = isRecord(m.message) ? m.message.content : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function short(s: string, max: number): string {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
