import { isBlank, splitCsv } from '@forgestead/agent-core/config/env.ts';

import { parseBool, parseCount } from './issue.ts';

/**
 * 플랫폼 관리(자기 유지보수) 설정(`MAINTAIN_*`, Java 와 같은 키). 상단바 렌치 버튼의 채팅 창에서 받은 요청을, 이 플랫폼의 소스
 * 저장소에서 도는 Claude 세션이 처리한다(버그 확인·수정·테스트·커밋·스킬 등록). 푸시는 세션이 아니라 화면 버튼이 한다.
 */
export interface MaintainConfig {
  readonly enabled: boolean;
  /** 플랫폼 소스 저장소. null 이면 홈(실행한 폴더)이나 그 위 폴더가 소스 저장소일 때만 켜진다(실행 파일만 받은 설치는 꺼짐). */
  readonly repoDir: string | null;
  /** 기본 모델. null 이면 에이전트 설정의 「개발」 모델(대화마다 창에서 고를 수 있다). */
  readonly model: string | null;
  /** 기본 노력. null 이면 「개발」 노력. */
  readonly effort: string | null;
  /** 요청 1건 실행 상한. */
  readonly timeoutMs: number;
  /** 요청 1건 턴 상한. */
  readonly maxTurns: number;
  /** 묻지 않고 쓸 도구(`git push` 는 넣어도 엔진이 금지한다). */
  readonly tools: readonly string[];
  /** 답변 저장 상한(글자 수). */
  readonly maxAnswerChars: number;
}

export const DEFAULT_MAINTAIN_TIMEOUT_MS = 2 * 60 * 60_000;
export const DEFAULT_MAINTAIN_MAX_TURNS = 300;
export const DEFAULT_MAINTAIN_MAX_ANSWER_CHARS = 40_000;

/**
 * 편집 + 빌드·테스트 + 로컬 커밋 + 로컬 API(curl). 백엔드(`server/`)와 화면 앱(`web/`)의 확인 명령 셋씩(시험·형 검사·빌드) —
 * 세션은 저장소 루트에서 돌므로 `--cwd server`·`--cwd web` 로 부른다(경로·`cd …&&` 를 붙이면 허용 규칙의 접두가 달라져 거부된다).
 * 화면 앱의 빌드 결과(`server/static/app`)는 떠 있는 플랫폼이 다음 요청부터 그대로 내준다(소스 실행).
 * **`--no-env-file` 을 반드시 붙이고 명령을 이 여섯으로 좁힌다**: Bun 은 실행한 폴더의 `.env` 를 읽으므로 `bun --cwd server …` 를
 * 통째로 허용하면 `bun --cwd server -e 'console.log(process.env.GITHUB_TOKEN)'` 로 토큰이 세션에 들어온다(실측 — `.env` 읽기 금지·
 * `cleanEnv` 를 우회한다). `bun run …` 에 붙여도 스크립트 안에서 다시 띄운 bun 은 `.env` 를 읽으므로 시험은 시험 실행기를 바로
 * 부른다(`bun test --no-env-file --cwd …`). `bun --no-env-file --cwd server test` 는 시험 실행기가 아니라 package.json 의 `test`
 * 스크립트를 돌린다(실측 — 그래서 그 스크립트에도 `--no-env-file` 을 붙였다).
 */
export const DEFAULT_MAINTAIN_TOOLS: readonly string[] = [
  'Read',
  'Grep',
  'Glob',
  'LS',
  'Edit',
  'Write',
  'MultiEdit',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git blame:*)',
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git restore:*)',
  'Bash(git stash:*)',
  'Bash(git branch:*)',
  'Bash(git mv:*)',
  'Bash(git rm:*)',
  'Bash(bun test --no-env-file --cwd server:*)',
  'Bash(bun run --no-env-file --cwd server typecheck:*)',
  'Bash(bun run --no-env-file --cwd server build:*)',
  'Bash(bun test --no-env-file --cwd web:*)',
  'Bash(bun run --no-env-file --cwd web typecheck:*)',
  'Bash(bun run --no-env-file --cwd web build:*)',
  'Bash(curl -s:*)',
  'Bash(ls:*)',
  'Bash(tail:*)',
  'Bash(head:*)',
  'Bash(grep:*)',
  'Bash(wc:*)',
];

export function maintainConfig(get: (key: string) => string | undefined): MaintainConfig {
  const optional = (key: string) => (isBlank(get(key)) ? null : get(key)!.trim());
  // 0 은 「상한 없음」이 아니라 기본값이다(Java `timeoutOr`·`maxTurnsOr` 와 같다)
  const positive = (key: string, fallback: number) => parseCount(key, get(key), fallback) || fallback;
  const tools = splitCsv(get('MAINTAIN_TOOLS'));
  return {
    enabled: parseBool('MAINTAIN_ENABLED', get('MAINTAIN_ENABLED'), true),
    repoDir: optional('MAINTAIN_REPO_DIR'),
    model: optional('MAINTAIN_MODEL'),
    effort: optional('MAINTAIN_EFFORT'),
    timeoutMs: positive('MAINTAIN_TIMEOUT_MS', DEFAULT_MAINTAIN_TIMEOUT_MS),
    maxTurns: positive('MAINTAIN_MAX_TURNS', DEFAULT_MAINTAIN_MAX_TURNS),
    tools: tools.length === 0 ? DEFAULT_MAINTAIN_TOOLS : tools,
    maxAnswerChars: positive('MAINTAIN_MAX_ANSWER_CHARS', DEFAULT_MAINTAIN_MAX_ANSWER_CHARS),
  };
}
