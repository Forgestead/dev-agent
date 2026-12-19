import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';

import { WORK_DIR_RULE } from '@forgestead/agent-core/claude/path-rules.ts';
import { log } from '@forgestead/agent-core/log.ts';
import { realPath, realPathOr } from '@forgestead/agent-core/platform/real-path.ts';

import type { Permission, Stage } from '../coding-agent.ts';

/**
 * 세션의 도구 허용·금지와 권한 방식. **도구 금지는 이 파일 한 곳**에서 만든다.
 * 금지는 허용·권한 방식보다 먼저 적용된다(「바로 실행」에서도 — 실측).
 * 파일 도구를 작업 폴더 안으로 묶는 것({@link scopeFileTools})도 여기서 한다.
 */

/** 플랫폼 관리 세션이 curl 로 부르지 못하게 할 로컬 API. 부분 문자열 패턴이라 하위 경로도 덮는다. */
const MAINTAIN_DENIED_APIS: readonly string[] = [
  // 자기 자신에게 지시를 밀어 넣거나 플랫폼을 내리는 호출
  'api/maintain',
  'api/system/restart',
  'api/system/shutdown',
  'api/system/import',
  // 이슈 세션을 움직이는 호출
  'api/issues-reply',
  'api/issues-create',
  'api/issues-command',
  // 다음 세션의 권한·대상을 넓히는 호출
  'api/mcp-servers',
  'api/agent-subagents',
  'api/agent-teams',
  'api/agent-models',
  'api/issues-projects',
  'api/issues-repos',
  'api/issues-start',
  'api/issues-list',
  // 병합(사람 확인으로만 — 화면은 fromPage 도 요구한다)을 플랫폼 관리 세션이 curl 로 부르지 못하게(§6-4, 3.5.0)
  'api/issues-merge',
  // 브랜치 규칙·검사 명령(셸 명령)·PR 전 확인 자동(3.4.0)
  'api/project-settings',
  'api/issue-automation',
  // 구성 묶음 가져오기: 한 번에 MCP 서버 등록·서브/팀 에이전트·모델·대상 프로젝트를 바꾼다(위의 것들을 한꺼번에)
  'api/bundle',
  // 작업 공간 전체: Origin 을 붙여 화면인 척할 수 있고, 등록 수정으로 확인 후 → 바로 실행·MCP 추가도 된다
  'api/workspaces',
];

/**
 * `.env` 를 읽는 흔한 명령. `.env.example`·`env.template` 은 걸리지 않는다.
 * 파일 이름을 적지 않는 `grep -r`, 따옴표(`".env"`), glob(`.env*`)까지는 못 막는다.
 */
const ENV_READ_COMMANDS: readonly string[] = ['cat', 'head', 'tail', 'less', 'more', 'grep', 'sort'];

export const EDIT_TOOLS: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/**
 * 파일을 읽는 도구. 허용 목록에 **이름만** 적으면 작업 폴더 밖도 읽힌다(Claude Code 2.1.346, `dontAsk` 의 Read·Glob·Grep 실측) —
 * {@link scopeFileTools} 가 경로 규칙으로 바꾼다. `LS` 는 지금 Claude Code 에 없는 도구지만 설정에 남아 있어 같이 묶는다.
 */
export const READ_FILE_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob', 'LS'];
/** 파일을 쓰는 도구. 이름만 적으면 밖도 써진다(`acceptEdits` 의 Write 실측). {@link EDIT_TOOLS} 와 같은 목록이다. */
export const WRITE_FILE_TOOLS: readonly string[] = EDIT_TOOLS;

/**
 * 작업 폴더(`cwd`) 밖에서 세션이 꼭 읽거나 써야 하는 자리(절대 경로). 이슈의 참고 저장소, 질의의 다른 저장소·첨부, 플랫폼 스킬 파일,
 * 플랫폼 관리의 임시 파일 자리가 그렇다. 쓰는 자리는 읽기도 한다.
 */
export interface PathScope {
  readonly readDirs?: readonly string[] | null;
  readonly writeDirs?: readonly string[] | null;
}

/**
 * gitignore 패턴 문법 글자. Claude Code 는 권한 규칙의 경로를 gitignore 패턴으로 읽는다(문서: `Edit(./Finance (2024)/**)` 는
 * 그 이름 그대로 맞는다 — 괄호·중괄호, 가운데의 `!` 는 보통 글자다). 남는 문법 글자는 `*`·`?`·`[`·`]`·`\` 다.
 */
const GITIGNORE_SPECIAL = /[*?[\]\\]/g;

/** 한 번 알린 경로(같은 경로를 실행마다 다시 알리지 않는다). */
const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (!warned.has(key)) {
    warned.add(key);
    log.warn(message);
  }
}

/**
 * 절대 경로 폴더를 권한 규칙의 POSIX 꼴(앞 `/`, 끝 `/` 없음)로. Windows 는 `C:\a\b` → `/c/a/b`(Claude Code 문서: 견주기 전에 POSIX
 * 꼴로 바꾼다 — Windows 에서는 재지 않았다). 절대 경로가 아니거나 드라이브가 없는 경로(네트워크 경로 `\\server\share`), 루트면 null.
 */
function posixPathOf(dir: string, windows: boolean): string | null {
  let path: string;
  if (windows) {
    if (!win32.isAbsolute(dir)) {
      return null;
    }
    const drive = /^([A-Za-z]):\\(.*)$/.exec(win32.resolve(dir));
    if (drive === null) {
      return null;
    }
    path = `/${drive[1]!.toLowerCase()}/${drive[2]!.replaceAll('\\', '/')}`;
  } else {
    if (!posix.isAbsolute(dir)) {
      return null;
    }
    path = posix.resolve(dir);
  }
  path = path.replace(/\/+$/, '');
  return path === '' ? null : path;
}

/** 받은 경로와 링크를 푼 실제 경로(Claude Code 는 링크를 푼 경로로 견준다 — macOS `/var` → `/private/var`)의 POSIX 꼴, 겹치지 않게. */
function posixPathsOf(dir: string, windows: boolean): string[] {
  const out: string[] = [];
  for (const path of [dir, realPathOr(dir)]) {
    const p = posixPathOf(path, windows);
    if (p !== null && !out.includes(p)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * **허용** 규칙의 경로(`//<절대 경로>/**`): 작업 폴더 밖 자리를 세션에 열 때 쓴다. gitignore 문법 글자(`*?[]\`)가 든 경로는 규칙을
 * 만들지 않는다 — 그 자리를 못 읽을 뿐 더 넓게 열리지는 않는다(빠지는 쪽이 안전하다). 괄호·중괄호·`!` 는 보통 글자라 그대로 연다.
 */
export function dirRules(dir: string, windows: boolean = process.platform === 'win32'): string[] {
  const paths = posixPathsOf(dir, windows);
  const out = paths.filter((p) => !p.match(GITIGNORE_SPECIAL)).map((p) => `/${p}/**`);
  if (out.length === 0) {
    warnOnce(`allow:${dir}`, `작업 폴더 밖 자리의 읽기 허용 규칙을 만들지 못해 이 자리를 세션에 열지 않습니다(경로 글자 또는 꼴): ${dir}`);
  }
  return out;
}

/**
 * **금지** 규칙의 경로: 빠지면 안 된다. gitignore 문법 글자가 든 경로는 두 꼴을 함께 만든다 — 글자 앞에 `\` 를 붙인 것과, 그 글자
 * 자리를 `?`(아무 한 글자, `/` 제외)로 바꾼 것. 뒤의 것은 같은 자리의 비슷한 이름까지 막지만(금지는 넓어도 된다), Claude Code 가
 * `\` 이스케이프를 따르지 않아도 막는다. 절대 경로 꼴을 만들 수 없으면(네트워크 경로 등) 빈 목록과 함께 경고를 남긴다.
 */
export function denyDirRules(dir: string, windows: boolean = process.platform === 'win32'): string[] {
  const out: string[] = [];
  for (const p of posixPathsOf(dir, windows)) {
    const forms =
      p.match(GITIGNORE_SPECIAL) === null ? [p] : [p.replace(GITIGNORE_SPECIAL, (c) => `\\${c}`), p.replace(GITIGNORE_SPECIAL, '?')];
    for (const form of forms) {
      const rule = `/${form}/**`;
      if (!out.includes(rule)) {
        out.push(rule);
      }
    }
  }
  if (out.length === 0) {
    warnOnce(
      `deny:${dir}`,
      `이 자리의 읽기 금지 규칙을 만들지 못했습니다(절대 경로가 아니거나 네트워크 경로) — 세션이 읽을 수 있습니다: ${dir}`,
    );
  }
  return out;
}

/**
 * 허용 목록의 **이름만 적은 파일 도구**를 작업 폴더 안으로 묶는다: `Read` → `Read(./**)` + 밖의 읽을 자리마다 `Read(//<자리>/**)`.
 * 쓰는 도구(`Edit`·`Write` …)는 작업 폴더와 쓰는 자리만. 이미 규칙이 붙은 것(`Read(./src/**)`·`Bash(git log:*)`)과 다른 도구는
 * 그대로 둔다 — 설정에 일부러 적은 경로 규칙은 사람의 선택이다.
 *
 * `./**` 는 작업 폴더 안만 허용하고 `../`·밖의 절대 경로를 거부했다(Claude Code 2.1.346, research·video smoke 실측 — core `inWorkDir`).
 * 금지 목록은 이것보다 먼저다(`.env`·홈의 비밀 자리·플랫폼 알림 폴더는 안에 있어도 막힌다).
 */
export function scopeFileTools(allowed: readonly string[] | null | undefined, scope: PathScope = {}): string[] {
  const writeRules = (scope.writeDirs ?? []).flatMap((d) => dirRules(d));
  const readRules = [...(scope.readDirs ?? []).flatMap((d) => dirRules(d)), ...writeRules];
  const out: string[] = [];
  const add = (rule: string) => {
    if (!out.includes(rule)) {
      out.push(rule);
    }
  };
  for (const tool of allowed ?? []) {
    const reads = READ_FILE_TOOLS.includes(tool);
    if (!reads && !WRITE_FILE_TOOLS.includes(tool)) {
      add(tool);
      continue;
    }
    add(`${tool}(${WORK_DIR_RULE})`);
    for (const rule of reads ? readRules : writeRules) {
      add(`${tool}(${rule})`);
    }
  }
  return out;
}

/**
 * 「확인 후 실행」에서도 사용자에게 묻지 않는 도구: 세션 안에서만 돌고 파일·명령·네트워크에 닿지 않는 것
 * (할 일 목록, 도구 찾기, 서브 에이전트 띄우기와 그 상태 — 서브 에이전트가 쓰는 도구는 따로 확인을 거친다).
 * 여기 없는 도구는 모르는 도구까지 전부 묻는다. Claude Code 에 내부 도구가 새로 생겨 확인 창이 뜨면 여기에 더한다.
 */
export const ASK_INTERNAL_TOOLS: ReadonlySet<string> = new Set([
  'Agent',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'TaskUpdate',
  'TodoWrite',
  'ToolSearch',
  'ListAgents',
  'McpTaskCheck',
  'ReportFindings',
  'SendMessage',
  'Skill',
  'EnterPlanMode',
  'ExitPlanMode',
  'BashOutput',
  'KillShell',
]);

/**
 * 플랫폼 세션에서 쓸 일이 없는 도구(Claude Code 2.1.336 의 도구 목록 기준).
 * 세션이 끝난 뒤에도 남는 것(예약·원격 실행), 밖으로 내보내는 것(알림·게시·공유), 작업 디렉터리를 옮기는 것(worktree —
 * 변경분 비교가 그 폴더를 기준으로 한다), 답할 사람이 없는 질문 창이다. 「바로 실행」에서도 금지한다.
 */
const OUT_OF_SCOPE_TOOLS: readonly string[] = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'RemoteTrigger',
  'ScheduleWakeup',
  'PushNotification',
  'PublishPlugin',
  'ShareOnboardingGuide',
  'DesignSync',
  'EnterWorktree',
  'ExitWorktree',
  'AskUserQuestion',
];

/**
 * PR 리뷰(REVIEW) 세션의 허용 목록 — 이것이 전부다. 이 상태에서 `cat`·`ls`·`wc`·`git branch -a`·`git ls-files`·`… | sort | uniq -c` 는
 * Claude Code 가 읽기 전용으로 통과시킨다(허용 불필요, 2.1.337 실측). `Bash(sort:*)`·`Bash(git branch:*)` 를 더하면
 * `sort -o 파일`·`git branch -m` 이 열리니 더하지 않는다. 읽기 도구는 작업트리 안만({@link scopeFileTools} 와 같은 꼴).
 */
export const REVIEW_TOOLS: readonly string[] = [
  `Read(${WORK_DIR_RULE})`,
  `Grep(${WORK_DIR_RULE})`,
  `Glob(${WORK_DIR_RULE})`,
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git merge-base:*)',
  'Bash(git rev-parse:*)',
  'Bash(git blame:*)',
  'Bash(git status:*)',
];

/**
 * 모든 세션이 `Read` 로 열지 못하게 하는 홈의 흔한 비밀 자리(`~/` 는 Claude Code 권한 규칙에서 홈 기준 경로다). `Read(~/…)` 금지는
 * Read·Grep 과 셸의 `cat` 에 걸린다(2.1.337 실측). 3.6.0 에는 PR 리뷰에만 걸었고, 3.8.2 부터 모든 세션에 건다 — 「바로 실행」처럼
 * 작업 폴더 밖 읽기가 열린 세션에서도 이 자리는 막는다. 목록에 없는 자리는 막지 못한다(사고 막기지 보안 경계가 아니다).
 */
export const HOME_SECRET_READS: readonly string[] = [
  'Read(~/.ssh/**)',
  'Read(~/.config/gh/**)',
  'Read(~/.git-credentials)',
  'Read(~/.netrc)',
  'Read(~/.aws/**)',
  'Read(~/.claude/.credentials.json)',
  'Read(~/.npmrc)',
  'Read(~/.docker/config.json)',
  // core v0.1.3 의 `SECRET_READS` 와 맞춘 것. dev 엔진은 core 실행기를 쓰지 않아 core 의 금지가 걸리지 않는다.
  // core 목록의 자리를 모두 막는지 `test/agent-tools.test.ts` 가 본다(알림 폴더는 아래 `FORGESTEAD_HOME_READ`)
  'Read(~/.gnupg/**)',
  'Read(~/.pypirc)',
  // git 의 XDG 자격 증명 저장 자리(`git credential-store` 가 `~/.git-credentials` 와 함께 읽는다)
  'Read(~/.config/git/credentials)',
];

/** Forgestead 플랫폼의 홈 폴더. 그 아래 알림 폴더(`run/`)의 파일에 프로세스의 토큰이 든다. */
export const FORGESTEAD_HOME_READ = 'Read(~/.forgestead/**)';

/**
 * 플랫폼 알림 폴더 읽기 금지: `~/.forgestead` 전체와, 설정한 알림 폴더(`FORGESTEAD_RUN_DIR`, 기본 `~/.forgestead/run`)의 절대 경로.
 * 절대 경로 꼴은 `~/` 가 풀리지 않는 환경(Windows 는 재지 않았다)에서도 알림 파일을 막는다.
 */
export function forgesteadReads(runDir: string | null | undefined): string[] {
  return [FORGESTEAD_HOME_READ, ...(runDir == null || runDir.trim() === '' ? [] : denyDirRules(runDir).map((rule) => `Read(${rule})`))];
}

/**
 * 허용한 읽기 전용 git 으로 저장소와 무관한 파일을 읽거나 쓰는 꼴(`.env` 금지도 비켜 간다). `git diff` 는 수정·검증·플랫폼 관리·PR 리뷰,
 * `git blame` 은 분석·질의·플랫폼 관리·PR 리뷰가 허용한다 — 모든 세션에서 막는다.
 * - `git diff --no-index <파일> <파일>`: 3.6.0 에는 PR 리뷰에만 걸었다.
 * - `git diff <파일> /dev/null`: 한쪽이 작업트리 밖이면 git 이 스스로 no-index 로 돈다(`.env` 내용이 나온다 — git 에서 확인, PR #46 검수).
 * - `git blame --contents=<파일> -- <추적 파일>`: 그 파일 전체를 줄마다 찍는다(git 에서 확인, PR #46 검수).
 * - `git diff|log|show --output=<파일>`: 출력을 아무 파일에나 쓴다.
 * 그 밖의 작업트리 밖 경로를 준 `git diff` 는 Claude Code 의 경로 검사에 맡긴다(readscope 로 잰다).
 */
const GIT_FILE_ESCAPES: readonly string[] = [
  'Bash(git diff --no-index:*)',
  'Bash(git diff * --no-index*)',
  'Bash(git diff */dev/null*)',
  'Bash(git blame *--contents*)',
  'Bash(git diff *--output*)',
  'Bash(git log *--output*)',
  'Bash(git show *--output*)',
];

/**
 * 작업 폴더 안의 `.claude/settings.local.json` 쓰기 금지(PR #46 검수). 이 파일은 저장소에 올라가지 않아 PR 의 diff 에도 보이지 않는데,
 * 같은 작업 폴더의 다음 세션(검증 리뷰어·이어 쓰는 수정)이 설정으로 싣는다 — 수정 세션이 허용 규칙·추가 작업 폴더·훅을 심는 길을 닫는다.
 * 올라가는 `.claude/settings.json` 은 막지 않는다: PR 의 diff 에 보이고, PR 리뷰의 설정 파일 가드가 사람에게 넘긴다.
 * Edit 규칙은 파일을 고치는 도구 전부에 걸린다(문서) — Write 도 함께 적어 둔다.
 */
const LOCAL_SETTINGS_WRITES: readonly string[] = ['Edit(**/.claude/settings.local.json)', 'Write(**/.claude/settings.local.json)'];

/** PR 리뷰 세션에만 더 금지하는 것: 밖으로 나가는 길(웹·gh·원격 git). 리뷰는 이 PC 의 작업트리만 읽는다. */
const REVIEW_DENIED: readonly string[] = [
  'WebFetch',
  'WebSearch',
  'Bash(gh:*)',
  'Bash(git push:*)',
  'Bash(git fetch:*)',
  'Bash(git pull:*)',
];

/** 세션마다 더 막을 자리. */
export interface DenyPaths {
  /** 플랫폼 알림 폴더(`FORGESTEAD_RUN_DIR`). 비우면 `~/.forgestead/**` 만 막는다. */
  readonly runDir?: string | null;
}

export function disallowedTools(stage: Stage, maintain: boolean, subagents: boolean, teams: boolean, paths: DenyPaths = {}): string[] {
  const review = stage === 'REVIEW';
  // PowerShell: Bash 권한 패턴을 우회하는 도구(허용 목록에 없어도 실행된 실측)
  const deny: string[] = ['PowerShell', 'Read(./.env)', 'Read(**/.env)', 'Read(//**/.env)'];
  for (const command of ENV_READ_COMMANDS) {
    deny.push(`Bash(${command} *.env)`, `Bash(${command} *.env *)`);
  }
  // 작업 폴더 밖 읽기가 열린 세션(「바로 실행」·셸)에서도 닫아 둘 자리
  deny.push(...HOME_SECRET_READS, ...forgesteadReads(paths.runDir), ...GIT_FILE_ESCAPES, ...LOCAL_SETTINGS_WRITES);
  if (stage !== 'FIX' && !maintain) {
    deny.push(...EDIT_TOOLS);
  }
  if (maintain) {
    deny.push('Bash(git push:*)');
    for (const api of MAINTAIN_DENIED_APIS) {
      deny.push(`Bash(curl *${api}*)`);
    }
  } else {
    // 로컬 API 는 플랫폼 관리 세션만 부른다
    deny.push('Bash(curl:*)', 'Bash(wget:*)');
  }
  if (review) {
    deny.push(...REVIEW_DENIED);
  }
  // PR 리뷰는 설정 토글과 무관하게 서브·팀 에이전트를 쓰지 않는다(리뷰 한 번이 에이전트 여럿으로 불어나지 않게)
  if (!subagents || review) {
    // Workflow 는 에이전트 여럿을 띄운다
    deny.push('Agent', 'Task', 'Workflow');
  }
  if (!teams || review) {
    // 환경변수만으로는 팀 도구가 사라지지 않는다(사용자 settings.json 이 우선) — 도구 금지가 실제 효과다
    deny.push('SendMessage', 'TeamCreate', 'TeamDelete');
  }
  deny.push(...OUT_OF_SCOPE_TOOLS);
  return deny;
}

/**
 * 허용 목록. 「확인 후 실행」이면 MCP 도구를 넣지 않는다 — 허용 목록의 도구는 확인을 거치지 않고 바로 돈다
 * (DB 쓰기 같은 MCP 호출도 화면에서 묻게).
 */
export function allowList(
  base: readonly string[] | null | undefined,
  mcpTools: readonly string[] | null | undefined,
  ask: boolean,
): string[] {
  const out = [...(base ?? [])];
  if (!ask && mcpTools != null) {
    out.push(...mcpTools);
  }
  return out;
}

export type SdkPermissionMode = 'bypassPermissions' | 'default' | 'acceptEdits' | 'dontAsk';

/**
 * 권한 방식.
 * - 「바로 실행」: `bypassPermissions`.
 * - 「확인 후 실행」: `default` — 허용되지 않은 호출이 확인 콜백으로 간다. `acceptEdits` 를 쓰면 편집이 묻지 않고 돈다.
 * - 그 밖의 수정 세션(수정 단계·플랫폼 관리): `acceptEdits` — 편집과 작업 폴더 안의 파일 명령(touch·mv·rm 등)은 그냥 돌고,
 *   나머지는 허용 목록에 있어야 한다.
 * - 읽기 전용 세션(분석·검증·질의·PR 리뷰): `dontAsk` — 허용 목록 밖은 모두 거부한다. `acceptEdits` 면 편집 도구를 금지해도
 *   `touch`·`rm` 같은 파일 명령이 허용 목록 없이 돈다(실측).
 */
export function permissionMode(permission: Permission | null | undefined, stage: Stage, maintain: boolean): SdkPermissionMode {
  if (permission?.mode === 'bypass') {
    return 'bypassPermissions';
  }
  if (permission?.mode === 'ask') {
    return 'default';
  }
  return stage === 'FIX' || maintain ? 'acceptEdits' : 'dontAsk';
}

/**
 * 「확인 후 실행」에서 묻지 않고 도는 도구 이름: 허용 목록 중 이름만 적은 것(`Bash(git log:*)` 같은 범위 규칙은 빼고 묻는다).
 * 파일 도구(`Read` …)는 여기 넣지 않는다 — {@link askFreeFileTools} 가 경로를 보고 정한다.
 */
export function askFreeNames(allowed: readonly string[] | null | undefined): Set<string> {
  return new Set(
    (allowed ?? []).filter((t) => /^[A-Za-z][A-Za-z0-9_]*$/.test(t) && !READ_FILE_TOOLS.includes(t) && !WRITE_FILE_TOOLS.includes(t)),
  );
}

/** 「확인 후 실행」에서 작업 폴더(와 밖의 자리) 안일 때만 묻지 않는 파일 도구: 허용 목록에 이름만 적은 파일 도구. */
export function askFreeFileTools(allowed: readonly string[] | null | undefined): Set<string> {
  return new Set((allowed ?? []).filter((t) => READ_FILE_TOOLS.includes(t) || WRITE_FILE_TOOLS.includes(t)));
}

/**
 * 파일 도구 호출이 닿는 경로(입력 그대로). 알 수 없으면 null — 부르는 쪽은 밖으로 본다(묻는다).
 * Glob 의 패턴이 절대 경로·`~`·`..` 로 밖을 가리킬 수 있어 그런 패턴도 null 이다.
 */
export function fileToolPaths(tool: string, input: unknown): string[] | null {
  const o = (input ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  switch (tool) {
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit': {
      const p = text(o.file_path);
      return p === null ? null : [p];
    }
    case 'NotebookEdit': {
      const p = text(o.notebook_path);
      return p === null ? null : [p];
    }
    case 'Grep':
    case 'LS':
      // 경로를 주지 않으면 작업 폴더를 찾는다
      return [text(o.path) ?? '.'];
    case 'Glob': {
      // 패턴의 고정된 앞부분(첫 글롭 조각 전까지)이 가리키는 폴더를 본다. 절대·`~` 패턴은 그 자리, 아니면 `path`(없으면 작업 폴더) 아래.
      // 글롭 조각 뒤의 `..` 는 어디로 갈지 알 수 없어 null(밖으로 본다)
      const base = text(o.path) ?? '.';
      const pattern = text(o.pattern) ?? '';
      if (process.platform !== 'win32' && !pattern.startsWith('/') && win32.isAbsolute(pattern) && /^[A-Za-z]:/.test(pattern)) {
        return null;
      }
      const parts = pattern.split(/[\\/]/);
      const first = parts.findIndex((seg) => /[*?[{]/.test(seg));
      if (first !== -1 && parts.slice(first).includes('..')) {
        return null;
      }
      const prefix = (first === -1 ? parts : parts.slice(0, first)).join('/');
      if (prefix === '') {
        return [pattern.startsWith('/') ? '/' : base];
      }
      return [prefix.startsWith('~') || isAbsolute(prefix) || win32.isAbsolute(prefix) ? prefix : join(base, prefix)];
    }
    default:
      return null;
  }
}

/**
 * `path` 가 `roots` 중 하나의 안(그 폴더 자신 포함)인가. 상대 경로는 `cwd` 기준, `~` 는 홈. 링크를 푼 실제 경로로 견준다 —
 * 작업 폴더 안의 링크가 밖을 가리키면 밖이다. 없는 파일(새로 쓸 파일)은 있는 가장 가까운 위 폴더의 실제 경로에 나머지를 붙여 본다.
 */
export function insideDirs(path: string, cwd: string, roots: readonly string[]): boolean {
  const expanded = path === '~' ? homedir() : path.startsWith('~/') || path.startsWith('~\\') ? join(homedir(), path.slice(2)) : path;
  const target = realOrNearest(resolve(cwd, expanded));
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  return roots.some((root) => {
    const rel = relative(fold(realOrNearest(resolve(root))), fold(target));
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

/**
 * 「확인 후 실행」: 이 파일 도구 호출이 작업 폴더와 밖의 자리 안에 머무는가(그러면 묻지 않고 돌린다). 읽는 도구는 읽는 자리·쓰는 자리,
 * 쓰는 도구는 쓰는 자리만 본다. 경로를 알 수 없으면 false(묻는다).
 */
export function fileCallInScope(tool: string, input: unknown, cwd: string, scope: PathScope = {}): boolean {
  const paths = fileToolPaths(tool, input);
  if (paths === null) {
    return false;
  }
  const writes = WRITE_FILE_TOOLS.includes(tool);
  const roots = [cwd, ...(scope.writeDirs ?? []), ...(writes ? [] : (scope.readDirs ?? []))];
  return paths.every((p) => insideDirs(p, cwd, roots));
}

/** 파일 도구(읽기·쓰기)인가. */
export function isFileTool(tool: string): boolean {
  return READ_FILE_TOOLS.includes(tool) || WRITE_FILE_TOOLS.includes(tool);
}

/**
 * 설정(`*_TOOLS`)에 일부러 적은 파일 도구의 경로 규칙(`Read(//opt/docs/**)`·`Read(~/notes/**)`)이 가리키는 자리: 패턴의 고정된 앞부분
 * (첫 글롭 조각 전까지). 범위 지킴 훅({@link scopeGuardDecision})이 사람이 연 자리를 막지 않게 범위에 더한다. 작업 폴더 기준 규칙
 * (`./…`·`/…`·이름만)은 작업 폴더 안이라 따로 더하지 않는다. `!` 로 시작하는 규칙은 빼는 규칙이라 보지 않는다.
 */
export function explicitRuleRoots(
  allowed: readonly string[] | null | undefined,
  windows: boolean = process.platform === 'win32',
): PathScope {
  const readDirs: string[] = [];
  const writeDirs: string[] = [];
  for (const entry of allowed ?? []) {
    const m = /^([A-Za-z]+)\((.+)\)$/.exec(entry.trim());
    if (m === null || !isFileTool(m[1]!)) {
      continue;
    }
    const pattern = m[2]!.trim();
    let base: string;
    let rest: string;
    if (pattern.startsWith('//')) {
      const drive = windows ? /^\/\/([A-Za-z])(?:\/|$)(.*)$/.exec(pattern) : null;
      [base, rest] = drive === null ? ['/', pattern.slice(2)] : [`${drive[1]!.toUpperCase()}:\\`, drive[2]!];
    } else if (pattern.startsWith('~/')) {
      [base, rest] = [homedir(), pattern.slice(2)];
    } else {
      continue;
    }
    const parts = rest.split('/');
    const first = parts.findIndex((seg) => /[*?[]/.test(seg));
    const root = (windows ? win32.join : posix.join)(base, ...(first === -1 ? parts : parts.slice(0, first)));
    (WRITE_FILE_TOOLS.includes(m[1]!) ? writeDirs : readDirs).push(root);
  }
  return { readDirs, writeDirs };
}

/** 범위 지킴 훅이 막을 때 세션에 돌려주는 까닭. */
export const OUT_OF_SCOPE_REASON = '작업 폴더 밖이라 이 세션에서 열 수 없습니다(플랫폼 읽기 범위).';

/**
 * 범위 지킴(3.8.2, PR #46 검수): 허용 목록을 쓰는 세션(`dontAsk`·`acceptEdits`)의 PreToolUse 훅이 내릴 판단. 파일 도구 호출이 작업 폴더와
 * 연 자리, 같은 세션의 넘친 출력 파일 밖이면 거부한다. 그 세션들은 사용자·대상 저장소의 Claude Code 설정을 함께 싣는데, 그 설정의
 * 이름만 적은 `Read` 허용이나 `additionalDirectories` 가 `scopeFileTools` 의 경로 규칙을 비켜 간다 — 훅의 거부는 설정의 허용보다 앞선다.
 * 파일 도구가 아니면 null(손대지 않는다).
 */
export function scopeGuardDecision(
  tool: string,
  input: unknown,
  ctx: { readonly cwd: string; readonly scope: PathScope; readonly sessionIds: readonly string[]; readonly configDir: string },
): 'allow' | 'deny' | null {
  if (!isFileTool(tool)) {
    return null;
  }
  if (fileCallInScope(tool, input, ctx.cwd, ctx.scope)) {
    return 'allow';
  }
  return ctx.sessionIds.some((sid) => ownToolResult(tool, input, ctx.cwd, sid, ctx.configDir)) ? 'allow' : 'deny';
}

/**
 * 「확인 후 실행」: 이 세션의 넘친 출력 파일을 읽는 Read 인가(`<Claude 설정 폴더>/projects/<slug>/<세션 id>/tool-results/…`).
 * Claude Code 는 큰 출력을 이 파일에 저장하고 읽으라고 한다. 허용 목록을 쓰는 세션에서는 `Read(./**)` 만으로도 읽힌다
 * (2.1.347, 분석·PR 리뷰 실측) — 「확인 후 실행」에서도 묻지 않게 같은 세션의 그 자리만 연다.
 */
export function ownToolResult(tool: string, input: unknown, cwd: string, sessionId: string, configDir: string): boolean {
  const paths = tool === 'Read' ? fileToolPaths(tool, input) : null;
  if (paths === null || sessionId.trim() === '') {
    return false;
  }
  const projects = realOrNearest(resolve(configDir, 'projects'));
  return paths.every((p) => {
    const rel = relative(projects, realOrNearest(resolve(cwd, p)));
    const parts = rel.split(/[\\/]/);
    return !rel.startsWith('..') && !isAbsolute(rel) && parts.length >= 4 && parts[1] === sessionId && parts[2] === 'tool-results';
  });
}

function realOrNearest(path: string): string {
  const rest: string[] = [];
  let at = path;
  for (;;) {
    try {
      return join(realPath(at), ...rest);
    } catch {
      const up = dirname(at);
      if (up === at) {
        return path;
      }
      rest.unshift(basename(at));
      at = up;
    }
  }
}

/** 검증 단계에만 붙는 안내. */
export function stageNote(stage: Stage): string {
  return stage === 'VERIFY' ? '당신은 수정 세션과 분리된 독립 리뷰어입니다. 파일을 수정하지 말고 읽기·실행·확인만 하세요.' : '';
}

/** 스킬을 고를 때 쓰는 단계 키. REVIEW 는 `review` 지만 리뷰 세션에는 스킬 안내를 싣지 않는다(맞춤 규칙은 규칙 차례의 프롬프트로만 간다). */
export function skillStageKey(stage: Stage, source: string): string {
  if (source === 'maintain' || source === 'workspace' || source === 'research') {
    return source;
  }
  return stage.toLowerCase();
}
