import { isBlank } from '@forgestead/agent-core/config/env.ts';

import { parseBool, parseCount } from './issue.ts';

/**
 * 작업 공간 설정(`WORKSPACE_*`). 사용자가 등록한 폴더를 작업 디렉터리로 한 세션과 대화하며 파일을 고치고 명령을 돌린다.
 * 폴더·권한은 화면에서 등록하고(DB), 여기에는 실행 상한 같은 공통 값만 둔다. 키는 Java 판과 같다.
 */
export interface WorkspaceConfig {
  readonly enabled: boolean;
  /** 폴더 찾아보기를 시작할 위치. null 이면 사용자 홈. */
  readonly baseDir: string | null;
  /** 기본 모델. null 이면 에이전트 설정의 「개발」 모델(요청마다 화면에서 고를 수 있다). */
  readonly model: string | null;
  /** 기본 노력. null 이면 「개발」 노력. */
  readonly effort: string | null;
  /** 요청 1건 실행 상한. */
  readonly timeoutMs: number;
  /** 요청 1건 턴 상한. */
  readonly maxTurns: number;
  /** 동시에 도는 요청 수(작업 공간이 달라야 한다 — 같은 작업 공간은 항상 하나). 1~6. */
  readonly concurrency: number;
  /** 답변 저장 상한(글자 수). */
  readonly maxAnswerChars: number;
}

export const DEFAULT_WORKSPACE_TIMEOUT_MS = 2 * 60 * 60_000;
export const DEFAULT_WORKSPACE_MAX_TURNS = 300;
export const DEFAULT_WORKSPACE_CONCURRENCY = 2;
export const DEFAULT_MAX_ANSWER_CHARS = 40_000;

export function workspaceConfig(get: (key: string) => string | undefined): WorkspaceConfig {
  const optional = (key: string) => (isBlank(get(key)) ? null : get(key)!.trim());
  // 0 은 「상한 없음」이 아니라 기본값이다(Java `timeoutOr`·`maxTurnsOr` 와 같다)
  const positive = (key: string, fallback: number) => parseCount(key, get(key), fallback) || fallback;
  return {
    enabled: parseBool('WORKSPACE_ENABLED', get('WORKSPACE_ENABLED'), true),
    baseDir: optional('WORKSPACE_BASE_DIR'),
    model: optional('WORKSPACE_MODEL'),
    effort: optional('WORKSPACE_EFFORT'),
    timeoutMs: positive('WORKSPACE_TIMEOUT_MS', DEFAULT_WORKSPACE_TIMEOUT_MS),
    maxTurns: positive('WORKSPACE_MAX_TURNS', DEFAULT_WORKSPACE_MAX_TURNS),
    concurrency: Math.min(positive('WORKSPACE_CONCURRENCY', DEFAULT_WORKSPACE_CONCURRENCY), 6),
    maxAnswerChars: positive('WORKSPACE_MAX_ANSWER_CHARS', DEFAULT_MAX_ANSWER_CHARS),
  };
}
