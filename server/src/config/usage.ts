import { isBlank } from '@forgestead/agent-core/config/env.ts';

import { parseBool, parseCount } from './issue.ts';

/**
 * 토큰 사용량 화면 설정(`USAGE_*`, Java 와 같은 키). 상단바 배터리와 홈의 사용량 카드가 보는 값이다(`GET /api/usage`).
 */
export interface UsageConfig {
  /**
   * 5시간 창의 토큰 예산 추정치(입력+출력, 캐시 포함). 구독 사용률을 못 읽을 때 배터리를 이 값으로 추정한다.
   * 한도에 걸리면 그때의 5시간 사용량을 용량으로 배워 덮어쓴다(`bot_setting.usage_window_capacity`).
   */
  readonly windowBudgetTokens: number;
  /** 구독 사용률 API(Claude Code 의 `/usage` 와 같은 곳)를 부른다. 끄면 그 API 를 부르지 않는다. */
  readonly planApi: boolean;
  /** Claude Code 가 로그인 때 저장한 OAuth 인증 파일. null 이면 `~/.claude/.credentials.json`. */
  readonly credentialsFile: string | null;
}

export const DEFAULT_WINDOW_BUDGET_TOKENS = 2_000_000;

export function usageConfig(get: (key: string) => string | undefined): UsageConfig {
  const file = get('USAGE_CREDENTIALS_FILE');
  return {
    // 0 은 기본값이다(Java 도 0 이하를 기본 예산으로 본다)
    windowBudgetTokens:
      parseCount('USAGE_WINDOW_BUDGET', get('USAGE_WINDOW_BUDGET'), DEFAULT_WINDOW_BUDGET_TOKENS) || DEFAULT_WINDOW_BUDGET_TOKENS,
    planApi: parseBool('USAGE_PLAN_API', get('USAGE_PLAN_API'), true),
    credentialsFile: isBlank(file) ? null : file.trim(),
  };
}
