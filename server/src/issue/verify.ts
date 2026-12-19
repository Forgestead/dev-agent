import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { blockCredentials, emptyGhConfigDir } from '@forgestead/agent-core/platform/credential-block.ts';
import { isWindows, shellLine, viaShell } from '@forgestead/agent-core/platform/os.ts';
import { killTree } from '@forgestead/agent-core/platform/process-tree.ts';

import type { VerifyConfig } from '../config/issue.ts';
import { type IssueSession, sessionRef } from './session.ts';
import { section } from './texts.ts';

/**
 * 검증 단계의 결정적 검사: 코드를 쓴 모델의 보고와 무관하게 플랫폼이 직접 돌린다.
 *
 * - 바뀐 .js → `node --check`
 * - 바뀐 .jsp → 검사 도구가 없어 건너뜀(SKIP)으로 보고하고 리뷰어가 코드로 확인
 * - 프로젝트 빌드 명령 — `ISSUE_VERIFY_COMMANDS` 의 프로젝트별 명령, 없으면 pom.xml → `mvn -o -q compile`, gradle → `gradlew compileJava`
 *
 * 리뷰어 프롬프트 생성과 판정 해석도 여기 둔다. 실행 중 중단이 요청되면 돌던 검사를 죽이고 다음 검사로 넘어가지 않는다.
 * 검사 명령은 자격 차단 환경(`platform/credential-block.ts`)에서 돈다 — `GH_TOKEN`·ssh-agent 가 있어야 하는 빌드는 여기서 실패한다.
 *
 * 보고서 글(`[OK]/[SKIP]/[FAIL]`, 검사 이름, 건너뜀·타임아웃 문구)과 리뷰어 프롬프트는 화면 계약이다 —
 * 에이전트 화면의 검증 탭이 이 틀로 배지를 그리고, 질의 검증도 `parseVerdict` 를 다시 쓴다.
 */

/** 검사 1건의 결과. */
export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly output: string;
  readonly elapsedMs: number;
}

export type CheckStatus = 'OK' | 'SKIP' | 'FAIL';

/** 리뷰어 판정. */
export type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN';

export interface VerifyServiceOptions {
  /** 걸린 시간을 재는 시계(밀리초). */
  readonly now?: () => number;
  /** 검사 명령이 도는 동안 중단 요청을 확인하는 주기. */
  readonly abortPollMs?: number;
  /** 프로젝트 설정(설정 → 대상 프로젝트)의 검사 명령. 있으면 `.env` 의 `ISSUE_VERIFY_COMMANDS` 보다 먼저다. */
  readonly projectCommand?: (projectPath: string) => string | null;
}

/** 리뷰어 프롬프트에 쓰는 세션 필드. */
export type ReviewedSession = Pick<IssueSession, 'projectPath' | 'issueNumber' | 'issueTitle' | 'designText' | 'changeSummary'>;

/** 검사 명령의 상한이 0 이하로 설정됐을 때 쓰는 값. */
const DEFAULT_TIMEOUT_MS = 600_000;
/** `setTimeout` 이 받는 가장 큰 지연. 넘으면 바로 울린다. */
const MAX_TIMER_MS = 2_147_483_647;
/** `node --check` 한 파일의 상한. */
const JS_CHECK_TIMEOUT_MS = 60_000;
/** 출력에서 남기는 마지막 줄 수. */
const TAIL_LINES = 60;
const ABORT_POLL_MS = 250;
/** 명령이 끝난 뒤 남은 출력을 기다리는 상한(명령이 띄워 둔 프로세스가 출력 통로를 잡고 있으면 끝이 오지 않는다). */
const DRAIN_MS = 5_000;
/** 죽인 명령이 실제로 끝나기를 기다리는 상한. */
const KILL_WAIT_MS = 5_000;

export class VerifyService {
  readonly #verify: VerifyConfig;
  readonly #now: () => number;
  readonly #abortPollMs: number;
  readonly #projectCommand: ((projectPath: string) => string | null) | null;

  constructor(verify: VerifyConfig, options: VerifyServiceOptions = {}) {
    this.#verify = verify;
    this.#now = options.now ?? Date.now;
    this.#abortPollMs = options.abortPollMs ?? ABORT_POLL_MS;
    this.#projectCommand = options.projectCommand ?? null;
  }

  cfg(): VerifyConfig {
    return this.#verify;
  }

  enabled(): boolean {
    return this.#verify.enabled;
  }

  // ---------------------------------------------------------------- 결정적 검사

  /**
   * 플랫폼이 직접 돌리는 검사 전부. `aborted` 가 true 를 돌려주면 남은 검사는 건너뛴다.
   * `changedFiles` 는 worktree 기준 상대 경로(`/` 구분)다.
   */
  async runChecks(
    worktree: string,
    projectPath: string | null | undefined,
    changedFiles: readonly string[],
    aborted: () => boolean,
  ): Promise<Check[]> {
    const out: Check[] = [];
    const js: string[] = [];
    const jsp: string[] = [];
    for (const f of changedFiles) {
      if (!isRegularFile(resolve(worktree, f))) {
        continue; // 삭제된 파일
      }
      const l = f.toLowerCase();
      if (l.endsWith('.js') && !l.includes('/lib/') && !l.includes('.min.')) {
        js.push(f);
      } else if (l.endsWith('.jsp')) {
        jsp.push(f);
      }
    }
    if (js.length > 0 && !aborted()) {
      // node --check 는 파일 1개씩: 하나라도 실패하면 FAIL
      let sb = '';
      let ok = true;
      let ran = 0;
      const t0 = this.#now();
      for (const f of js) {
        if (aborted()) {
          break; // 중단됐으면 남은 파일은 돌리지 않는다
        }
        const c = await this.#exec(`node --check ${f}`, worktree, ['node', '--check', f], JS_CHECK_TIMEOUT_MS, aborted);
        if (c.skipped) {
          // node 가 없다(실행 불가): 통과로 적지 않는다 — 돈 검사가 없으면 리뷰 확인 자동이 올리지 않는다
          sb += `SKIP ${f}\n${indent(c.output)}\n`;
          continue;
        }
        ran += 1;
        sb += `${c.ok ? 'OK   ' : 'FAIL '}${f}\n`;
        if (!c.ok) {
          ok = false;
          sb += `${indent(c.output)}\n`;
        }
      }
      out.push({ name: `JS 문법(node --check) ${js.length}개`, ok, skipped: ran === 0, output: sb.trim(), elapsedMs: this.#now() - t0 });
    }
    if (jsp.length > 0 && !aborted()) {
      out.push({
        name: `JSP 컴파일 ${jsp.length}개`,
        ok: true,
        skipped: true,
        output: 'JSP 컴파일 검사는 제공하지 않아 건너뜀 — 리뷰어가 코드로 확인',
        elapsedMs: 0,
      });
    }
    if (!aborted()) {
      const build = this.buildCommand(worktree, projectPath);
      if (build === null) {
        out.push({
          name: '빌드',
          ok: true,
          skipped: true,
          output: '빌드 명령을 정하지 못해 건너뜀(설정 → 대상 프로젝트의 검사 명령 또는 .env 의 ISSUE_VERIFY_COMMANDS 에 지정 가능)',
          elapsedMs: 0,
        });
      } else {
        out.push(await this.#exec(`빌드: ${displayCmd(build).join(' ')}`, worktree, build, this.#verify.commandTimeoutMs, aborted));
      }
    }
    return out;
  }

  /** 프로젝트 설정 → `.env` → 빌드 도구 자동 감지. null 이면 생략. */
  buildCommand(worktree: string, projectPath: string | null | undefined): string[] | null {
    const configured = this.configuredCommand(projectPath);
    if (configured !== null) {
      return shellLine(configured);
    }
    if (isRegularFile(join(worktree, 'pom.xml'))) {
      return viaShell('mvn', '-o', '-q', '-B', '-DskipTests', '-Dmaven.test.skip=true', 'compile');
    }
    if (!isWindows() && isRegularFile(join(worktree, 'gradlew'))) {
      return ['sh', 'gradlew', '--no-daemon', '-q', 'compileJava'];
    }
    if (isWindows() && isRegularFile(join(worktree, 'gradlew.bat'))) {
      return viaShell('gradlew.bat', '--no-daemon', '-q', 'compileJava'); // 데몬이 남으면 작업 폴더의 파일을 잡은 채 남는다
    }
    if (isRegularFile(join(worktree, 'build.gradle')) || isRegularFile(join(worktree, 'build.gradle.kts'))) {
      return viaShell('gradle', '--no-daemon', '-q', 'compileJava');
    }
    return null;
  }

  /** 이 프로젝트의 검사 명령: 프로젝트 설정 → `.env` 의 `ISSUE_VERIFY_COMMANDS`. 없으면 null(빌드 도구 자동 감지로). */
  configuredCommand(projectPath: string | null | undefined): string | null {
    if (projectPath != null && this.#projectCommand !== null) {
      const own = (this.#projectCommand(projectPath) ?? '').trim();
      if (own !== '') {
        return own;
      }
    }
    return this.envCommand(projectPath);
  }

  /** `group/repo=cmd;group/repo2=cmd` 에서 이 프로젝트의 명령. 대소문자 무시, 끝부분(repo) 일치도 받는다. */
  envCommand(projectPath: string | null | undefined): string | null {
    const all = this.#verify.commands;
    if (all == null || all.trim() === '' || projectPath == null) {
      return null;
    }
    const p = projectPath.toLowerCase();
    let suffixHit: string | null = null;
    for (const entry of all.split(';')) {
      const eq = entry.indexOf('=');
      if (eq <= 0) {
        continue;
      }
      const key = entry.slice(0, eq).trim().toLowerCase();
      const cmd = entry.slice(eq + 1).trim();
      if (cmd === '') {
        continue;
      }
      if (key === p) {
        return cmd; // 정확 일치 우선
      }
      if (suffixHit === null && p.endsWith(`/${key}`)) {
        suffixHit = cmd;
      }
    }
    return suffixHit;
  }

  /**
   * 명시한 검사 명령 하나만 돌린다(§2-3 의 로컬 검사 — CI 가 없을 때). 프로젝트 설정 → `.env` 의 명령, 없으면 null.
   * 빌드 도구 자동 감지(`buildCommand`)는 쓰지 않는다 — 컴파일만 하는 검사를 「CI 통과」로 치지 않는다.
   */
  async runCommand(worktree: string, projectPath: string | null | undefined, aborted: () => boolean): Promise<Check | null> {
    const cmd = this.configuredCommand(projectPath);
    if (cmd === null) {
      return null;
    }
    return this.#exec(`검사 명령: ${cmd}`, worktree, shellLine(cmd), this.#verify.commandTimeoutMs, aborted);
  }

  /**
   * 명령 하나를 돌려 검사 결과로 만든다. 표준 출력과 표준 오류를 한 글로 모은다(받은 순서대로).
   * 상한을 넘기거나 도는 동안 중단이 요청되면 명령과 그 자손(gradle·node)을 함께 죽인다.
   */
  async #exec(name: string, cwd: string, cmd: readonly string[], timeoutMs: number, aborted: () => boolean): Promise<Check> {
    const t0 = this.#now();
    const done = (ok: boolean, skipped: boolean, output: string): Check => ({ name, ok, skipped, output, elapsedMs: this.#now() - t0 });

    // 세션이 고친 빌드 스크립트를 봇이 돌린다 — 이슈 세션과 같은 자격 차단(사용자의 git·gh 인증을 실수로 쓰지 않게)
    const env = blockCredentials(cleanEnv(), emptyGhConfigDir());
    // 데몬 금지(남은 데몬이 작업 폴더의 파일을 잡는다). Windows 는 환경변수 이름의 대소문자를 가리지 않는다
    const gradleOpts = (isWindows() ? Object.keys(env).find((k) => k.toUpperCase() === 'GRADLE_OPTS') : undefined) ?? 'GRADLE_OPTS';
    env[gradleOpts] = `${env[gradleOpts] ?? ''} -Dorg.gradle.daemon=false`.trim();

    let child: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;
    try {
      child = Bun.spawn([...cmd], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    } catch (e) {
      return done(true, true, `실행 불가(${(e as Error).message}) — 건너뜀`);
    }
    const output = collect([child.stdout, child.stderr]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    try {
      const stopped = new Promise<'timeout' | 'abort'>((stop) => {
        timer = setTimeout(() => stop('timeout'), Math.min(timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS, MAX_TIMER_MS));
        poll = setInterval(() => {
          if (aborted()) {
            stop('abort');
          }
        }, this.#abortPollMs);
      });
      const end = await Promise.race([child.exited, stopped]);
      if (typeof end !== 'number') {
        // Java 는 도는 검사를 중단 요청으로 끊지 않고 끝난 뒤에 다음 검사만 건너뛰었다. 여기서는 바로 죽이고,
        // 글은 Java 가 대기 중 인터럽트에 적던 것과 같게 둔다
        await killTree(child.pid);
        await within(child.exited, KILL_WAIT_MS);
        return done(false, false, end === 'timeout' ? `타임아웃(${Math.trunc(timeoutMs / 1000)}s)` : '인터럽트');
      }
      // Java 는 출력의 끝을 한없이 기다렸다 — 명령이 남긴 프로세스가 출력 통로를 잡고 있으면 검증이 멈춘다
      await within(output.finished, DRAIN_MS);
      const o = tail(output.text(), TAIL_LINES);
      return done(end === 0, false, o.trim() === '' ? `(출력 없음, exit ${end})` : o);
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      output.cancel();
    }
  }

  // ---------------------------------------------------------------- 리뷰어

  /** 독립 리뷰어 프롬프트. 이슈·설계·수정 보고·diff·플랫폼 검사 결과를 주고 PASS/FAIL 을 받는다. */
  reviewerPrompt(
    s: ReviewedSession,
    issueDescription: string | null | undefined,
    diff: string | null | undefined,
    checks: readonly Check[],
    round: number,
  ): string {
    let sb = '';
    sb += `다음 이슈를 고친 변경이 이슈를 실제로 해결하는지, 회귀 위험은 없는지 독립적으로 검증하세요(검증 ${round}회차).\n\n`;
    // 제목이 없으면 Java 처럼 'null' 이 적힌다(제목 없는 세션은 만들어지지 않는다)
    sb += `## 이슈 ${sessionRef(s)}\n${String(s.issueTitle)}\n`;
    if (!isBlank(issueDescription)) {
      sb += `${abbreviate(issueDescription, 4000)}\n`;
    }
    if (!isBlank(s.designText)) {
      sb += `\n## 승인된 설계안\n${abbreviate(s.designText, 4000)}\n`;
    }
    if (!isBlank(s.changeSummary)) {
      sb += `\n## 수정 세션의 보고(검증 대상 — 그대로 믿지 말 것)\n${abbreviate(s.changeSummary, 3000)}\n`;
    }
    sb += `\n## 봇이 직접 돌린 검사\n${checks.length === 0 ? '(없음)' : report(checks)}\n`;
    sb += `\n## git diff\n${isBlank(diff) ? '(변경 없음)' : diff}\n`;
    sb +=
      '\n검증 방법:\n' +
      '1) diff 를 이슈·설계와 대조해 (a) 이슈의 원인이 실제로 제거됐는지 (b) 설계와 다른 변경이 섞였는지 (c) 널/예외/기존 동작 회귀 가능성을 확인.\n' +
      '2) 필요한 파일은 Read/Grep 으로 직접 열어 보세요.\n' +
      '3) 화면 동작은 코드로 판단하고 한계를 근거에 적으세요.\n' +
      '4) 봇 검사에 FAIL 이 있으면 반드시 FAIL 입니다.\n\n' +
      '출력은 다음 형식만(1200자 이내):\n' +
      '## 판정\nPASS 또는 FAIL (한 단어)\n' +
      '## 근거\n(확인한 것과 결과 3~6줄)\n' +
      "## 수정 요청\n(FAIL 일 때만: 수정 세션이 바로 고칠 수 있게 파일·위치·무엇을 어떻게. PASS 면 '없음')";
    return sb;
  }
}

export function checkStatus(c: Pick<Check, 'ok' | 'skipped'>): CheckStatus {
  return c.skipped ? 'SKIP' : c.ok ? 'OK' : 'FAIL';
}

export function allOk(checks: readonly Check[]): boolean {
  return checks.every((c) => c.ok || c.skipped);
}

/** 실제로 돌아 통과한 검사가 하나라도 있는지(건너뜀·「실행 불가」는 돈 것이 아니다). 리뷰 확인 자동의 조건이다. */
export function anyCheckPassed(checks: readonly Check[]): boolean {
  return checks.some((c) => c.ok && !c.skipped);
}

/** 검사 결과를 마크다운(메신저·대시보드 공용)으로. */
export function report(checks: readonly Check[]): string {
  let sb = '';
  for (const c of checks) {
    sb += `- [${checkStatus(c)}] ${c.name}`;
    if (!c.skipped) {
      sb += ` (${Math.trunc(c.elapsedMs / 1000)}s)`;
    }
    if (c.skipped || !c.ok) {
      sb += `\n${indent(c.output)}`;
    }
    sb += '\n';
  }
  return sb.trim();
}

/** `## 판정` 절의 첫 단어로 판정. 형식을 어겼으면 본문에서 PASS/FAIL 로 시작하는 줄을 찾고, 그래도 없으면 UNKNOWN. */
export function parseVerdict(text: string | null | undefined): Verdict {
  if (text == null || text.trim() === '') {
    return 'UNKNOWN';
  }
  const sec = section(text, '판정');
  const probe = sec === text.trim() ? '' : sec; // section 은 못 찾으면 전체를 돌려준다
  for (const src of [probe, text]) {
    for (const line of lines(src)) {
      const u = line
        .trim()
        .toUpperCase()
        .replace(/[^A-Z]/g, ' ')
        .trim();
      if (u.startsWith('PASS')) {
        return 'PASS';
      }
      if (u.startsWith('FAIL')) {
        return 'FAIL';
      }
    }
    if (probe !== '') {
      break; // 판정 절은 있는데 단어가 없음 → 전체에서 찾지 않는다
    }
  }
  return 'UNKNOWN';
}

// ---------------------------------------------------------------- 유틸

/** 여러 출력 통로를 받은 순서대로 한 글로 모은다(통로마다 따로 풀어 글자가 조각 경계에서 깨지지 않게). */
function collect(streams: readonly ReadableStream<Uint8Array>[]): { text: () => string; finished: Promise<void>; cancel: () => void } {
  const parts: string[] = [];
  const readers = streams.map((s) => s.getReader());
  const finished = Promise.all(
    readers.map(async (reader) => {
      const decoder = new TextDecoder('utf-8');
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
      } catch {
        // 읽기 실패 — 받은 데까지만 쓴다
      }
    }),
  ).then(() => undefined);
  return {
    text: () => parts.join(''),
    finished,
    cancel: () => {
      for (const reader of readers) {
        void reader.cancel().catch(() => undefined);
      }
    },
  };
}

/** `promise` 를 기다리되 `ms` 를 넘기지 않는다. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((wake) => {
        timer = setTimeout(wake, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 이름에 보일 명령: Windows 의 `cmd /c` 는 빼고, `.cmd` 파일은 경로 없이 이름만. */
function displayCmd(cmd: readonly string[]): string[] {
  const out: string[] = [];
  for (const c of cmd) {
    if (c === 'cmd' || c === '/c') {
      continue;
    }
    const slash = Math.max(c.lastIndexOf('\\'), c.lastIndexOf('/'));
    out.push(slash >= 0 && c.toLowerCase().endsWith('.cmd') ? c.slice(slash + 1) : c);
  }
  return out;
}

function indent(s: string | null | undefined): string {
  if (s == null || s.trim() === '') {
    return '';
  }
  return lines(s.trim())
    .map((l) => `    ${l}`)
    .join('\n');
}

function tail(s: string | null | undefined, count: number): string {
  if (s == null) {
    return '';
  }
  const all = lines(s.trim());
  const from = Math.max(0, all.length - count);
  return (from > 0 ? `… (${from}줄 생략)\n` : '') + all.slice(from).join('\n');
}

/** 길면 앞부분만(잘랐다는 표시를 다음 줄에 단다). `texts.ts` 의 `abbreviate` 와 표시가 다르다. */
function abbreviate(s: string | null | undefined, max: number): string {
  if (s == null) {
    return '';
  }
  return s.length <= max ? s : `${s.slice(0, max)}\n… (생략)`;
}

function isBlank(s: string | null | undefined): boolean {
  return s == null || s.trim() === '';
}

/** 줄로 나눈다(`\n`·`\r\n`·`\r`). 끝의 줄바꿈 뒤에 빈 줄을 만들지 않고, 빈 글은 줄이 없다. */
function lines(s: string): string[] {
  if (s === '') {
    return [];
  }
  const out = s.split(/\r\n|\r|\n/);
  if (out[out.length - 1] === '') {
    out.pop();
  }
  return out;
}
