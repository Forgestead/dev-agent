import { isBlank } from '@forgestead/agent-core/config/env.ts';

import { parseBool, parseCount } from './issue.ts';

/**
 * 질의(리서치) 설정(`RESEARCH_*`). 「리서치」 탭이나 자기 대화 `질문 …` 으로 들어온 질문을, 대상 프로젝트의 읽기 전용
 * worktree 에서 세션이 소스를 훑어 마크다운 문서로 답한다. 코드 수정·빌드 없음, 후속 질문은 같은 세션을 잇는다.
 */
export interface ResearchConfig {
  readonly enabled: boolean;
  /** 질문 1건 실행 상한. */
  readonly timeoutMs: number;
  /** 질문 1건 턴 상한. */
  readonly maxTurns: number;
  /** 기본 모델. null 이면 에이전트 설정의 「기획」 모델. */
  readonly model: string | null;
  /** 기본 노력. null 이면 「기획」 노력. */
  readonly effort: string | null;
  /** 결과 문서 저장 상한(넘는 부분은 잘라 저장). */
  readonly maxResultChars: number;
  /** 2차 검증 기본값(질의마다 화면에서 끌 수 있다). */
  readonly verify: boolean;
  /** 첨부 이미지 보관 일수: 스레드가 끝난 뒤 이만큼 지나면 파일을 지운다. 0 = 지우지 않는다. */
  readonly attachmentKeepDays: number;
}

export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_MAX_TURNS = 60;
export const DEFAULT_MAX_RESULT_CHARS = 60_000;

export function researchConfig(get: (key: string) => string | undefined): ResearchConfig {
  const optional = (key: string) => (isBlank(get(key)) ? null : get(key)!.trim());
  // 0 은 「상한 없음」이 아니라 기본값이다(Java `timeoutOr`·`maxTurnsOr`·`maxResultCharsOr` 와 같다)
  const positive = (key: string, fallback: number) => parseCount(key, get(key), fallback) || fallback;
  return {
    enabled: parseBool('RESEARCH_ENABLED', get('RESEARCH_ENABLED'), true),
    timeoutMs: positive('RESEARCH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
    maxTurns: positive('RESEARCH_MAX_TURNS', DEFAULT_MAX_TURNS),
    model: optional('RESEARCH_MODEL'),
    effort: optional('RESEARCH_EFFORT'),
    maxResultChars: positive('RESEARCH_MAX_RESULT_CHARS', DEFAULT_MAX_RESULT_CHARS),
    verify: parseBool('RESEARCH_VERIFY', get('RESEARCH_VERIFY'), true),
    attachmentKeepDays: parseCount('RESEARCH_ATTACHMENT_KEEP_DAYS', get('RESEARCH_ATTACHMENT_KEEP_DAYS'), 7),
  };
}
