import { isBlank, splitCsv } from '@forgestead/agent-core/config/env.ts';
import { log } from '@forgestead/agent-core/log.ts';

/**
 * 이슈 에이전트 설정(`ISSUE_*`). 라벨이 붙은 열린 이슈를 폴링해: 소스 준비 → 분석·설계(확인) → 수정 → 검증 → 리뷰(확인)
 * → 컨벤션 브랜치 커밋·푸시 → 이슈 코멘트·Draft PR. 모델·실행 상한은 `AgentConfig`.
 */
export interface IssueConfig {
  readonly enabled: boolean;
  /** 대상 저장소 초기값(`owner/repo`). 화면에서 바꾼 값(`bot_setting.projects`)이 먼저다. */
  readonly projects: readonly string[];
  /** 이 라벨이 붙은 열린 이슈만 자동 처리한다. 비면 자동 처리를 하지 않는다. */
  readonly label: string;
  readonly scanIntervalMs: number;
  /** 자기 대화 답변 폴링 주기. */
  readonly replyPollIntervalMs: number;
  /** 저장소 clone 루트(홈 기준 상대 경로 또는 절대 경로). */
  readonly workDir: string;
  readonly gitUserName: string;
  readonly gitUserEmail: string;
  /** 푸시 뒤 이슈에 코멘트. */
  readonly commentOnIssue: boolean;
  /** 푸시 뒤 Draft PR 생성. */
  readonly createPr: boolean;
  /** 앞 건이 확인 대기 중일 때 다음 이슈를 미리 분석(READY). */
  readonly prefetch: boolean;
  /** 확인 대기가 이 시간 넘게 이어지면 다시 알린다. 0 = 끔. */
  readonly waitRemindMs: number;
  /** 동시에 진행할 이슈 세션 수(1~8). */
  readonly concurrency: number;
  /** 허용 브랜치 접두어 = 작업 유형. 브랜치는 `{유형}/{이슈 번호}`. */
  readonly prefixes: readonly string[];
  /** 분석 단계 허용 도구. */
  readonly analyzeTools: readonly string[];
  /** 수정 단계 허용 도구(`Bash(<접두어>:*)` 로 빌드·테스트 명령만). push·commit 은 플랫폼이 한다. */
  readonly fixTools: readonly string[];
  /** 프롬프트에 안내할 검증 명령 설명. */
  readonly testHint: string;
  /** 메신저 글 하나의 길이 상한(넘으면 나눠 보낸다). */
  readonly maxMessageChars: number;
  readonly verify: VerifyConfig;
}

/**
 * 검증 단계(FIXING → VERIFYING → REVIEW_WAIT). 플랫폼이 직접 돌리는 검사(컴파일·문법) + 독립 리뷰어 세션.
 * 실패하면 실패 내역을 넣어 자동 재수정(`maxRetries` 회), 그래도 실패면 실패 내역과 함께 리뷰 대기로 올린다.
 */
export interface VerifyConfig {
  readonly enabled: boolean;
  /** 검증 실패 때 자동 재수정 횟수. 0 = 재수정 없이 바로 리뷰 대기. */
  readonly maxRetries: number;
  /** 독립 리뷰어 세션을 쓴다. */
  readonly reviewer: boolean;
  /** 플랫폼이 돌리는 검사 명령 하나의 상한. */
  readonly commandTimeoutMs: number;
  /** 프로젝트별 검사 명령 `group/repo=명령;group/repo2=명령`. 비면 pom/gradle 을 보고 정한다. */
  readonly commands: string;
  /** 리뷰어 허용 도구(읽기 전용). */
  readonly tools: readonly string[];
}

const DEFAULT_ANALYZE_TOOLS = 'Read,Grep,Glob,LS,Bash(git log:*),Bash(git show:*),Bash(git blame:*)';
const DEFAULT_FIX_TOOLS =
  'Read,Grep,Glob,LS,Edit,Write,MultiEdit,Bash(git diff:*),Bash(git status:*),Bash(git log:*),Bash(gradlew:*),Bash(./gradlew:*),' +
  'Bash(gradlew.bat:*),Bash(mvn:*),Bash(./mvnw:*),Bash(npm test:*),Bash(npm run:*),Bash(npx vitest:*),Bash(npx jest:*),Bash(node --check:*)';
const DEFAULT_VERIFY_TOOLS = 'Read,Grep,Glob,LS,Bash(git diff:*),Bash(git status:*),Bash(git log:*)';
const DEFAULT_TEST_HINT = 'Gradle 프로젝트는 gradlew test (또는 영향 모듈만 :module:test), Maven 은 mvn -q test, Node 는 npm test 를 실행';
const DEFAULT_PREFIXES = ['feature', 'fix', 'refactor', 'doc', 'hotfix'];

export function issueConfig(get: (key: string) => string | undefined): IssueConfig {
  const text = (key: string, fallback: string) => (isBlank(get(key)) ? fallback : get(key)!.trim());
  const list = (key: string, fallback: string) => splitCsv(isBlank(get(key)) ? fallback : get(key));
  const prefixes = splitCsv(get('ISSUE_BRANCH_PREFIXES'));
  const label = get('ISSUE_LABEL');
  return {
    enabled: parseBool('ISSUE_ENABLED', get('ISSUE_ENABLED'), false),
    projects: splitCsv(get('ISSUE_PROJECTS')),
    // 키를 두고 값을 비우면 자동 처리를 끈다는 뜻이다(없으면 기본 라벨)
    label: label === undefined ? 'ai-fix' : label.trim(),
    scanIntervalMs: parseCount('ISSUE_SCAN_INTERVAL_MS', get('ISSUE_SCAN_INTERVAL_MS'), 120_000),
    replyPollIntervalMs: parseCount('ISSUE_REPLY_POLL_MS', get('ISSUE_REPLY_POLL_MS'), 5_000),
    workDir: text('ISSUE_WORK_DIR', 'work'),
    gitUserName: text('ISSUE_GIT_USER_NAME', 'dev-agent'),
    gitUserEmail: text('ISSUE_GIT_USER_EMAIL', 'dev-agent@example.com'),
    commentOnIssue: parseBool('ISSUE_COMMENT_ON_ISSUE', get('ISSUE_COMMENT_ON_ISSUE'), true),
    createPr: parseBool('ISSUE_CREATE_PR', get('ISSUE_CREATE_PR'), true),
    prefetch: parseBool('ISSUE_PREFETCH', get('ISSUE_PREFETCH'), true),
    waitRemindMs: parseCount('ISSUE_WAIT_REMIND_MS', get('ISSUE_WAIT_REMIND_MS'), 14_400_000),
    concurrency: clampConcurrency(parseCount('ISSUE_CONCURRENCY', get('ISSUE_CONCURRENCY'), 2)),
    prefixes: prefixes.length === 0 ? DEFAULT_PREFIXES : prefixes,
    analyzeTools: list('ISSUE_AGENT_ANALYZE_TOOLS', DEFAULT_ANALYZE_TOOLS),
    fixTools: list('ISSUE_AGENT_FIX_TOOLS', DEFAULT_FIX_TOOLS),
    testHint: text('ISSUE_AGENT_TEST_HINT', DEFAULT_TEST_HINT),
    maxMessageChars: parseCount('ISSUE_AGENT_MAX_MESSAGE_CHARS', get('ISSUE_AGENT_MAX_MESSAGE_CHARS'), 3_000),
    verify: {
      enabled: parseBool('ISSUE_VERIFY_ENABLED', get('ISSUE_VERIFY_ENABLED'), true),
      maxRetries: parseCount('ISSUE_VERIFY_MAX_RETRIES', get('ISSUE_VERIFY_MAX_RETRIES'), 2),
      reviewer: parseBool('ISSUE_VERIFY_REVIEWER', get('ISSUE_VERIFY_REVIEWER'), true),
      commandTimeoutMs: parseCount('ISSUE_VERIFY_COMMAND_TIMEOUT_MS', get('ISSUE_VERIFY_COMMAND_TIMEOUT_MS'), 900_000),
      commands: text('ISSUE_VERIFY_COMMANDS', ''),
      tools: list('ISSUE_VERIFY_TOOLS', DEFAULT_VERIFY_TOOLS),
    },
  };
}

function clampConcurrency(n: number): number {
  return n <= 0 ? 1 : Math.min(n, 8);
}

/** 0 이상의 정수 설정값. 읽을 수 없으면 기본값을 쓰고 알린다. */
export function parseCount(key: string, value: string | undefined, fallback: number): number {
  if (isBlank(value)) {
    return fallback;
  }
  const text = value.trim();
  if (!/^\d{1,12}$/.test(text)) {
    log.warn(`${key} 값을 읽을 수 없어 기본값 ${fallback} 을 씁니다.`);
    return fallback;
  }
  return Number(text);
}

const TRUE_WORDS = new Set(['true', 'on', 'yes', '1']);
const FALSE_WORDS = new Set(['false', 'off', 'no', '0']);

/** 참·거짓 설정값(true·on·yes·1 / false·off·no·0, 대소문자 무시). 읽을 수 없으면 기본값을 쓰고 알린다. */
export function parseBool(key: string, value: string | undefined, fallback: boolean): boolean {
  if (isBlank(value)) {
    return fallback;
  }
  const word = value.trim().toLowerCase();
  if (TRUE_WORDS.has(word)) {
    return true;
  }
  if (FALSE_WORDS.has(word)) {
    return false;
  }
  log.warn(`${key} 값을 읽을 수 없어 기본값 ${fallback} 을 씁니다.`);
  return fallback;
}
