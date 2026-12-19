import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';

const load = (env: Record<string, string> = {}) => loadConfig(env, new Map(), tmpdir()).usage;

describe('사용량 설정', () => {
  test('기본값: 예산 200만 토큰, 구독 API 켬, 인증 파일은 기본 위치', () => {
    expect(load()).toEqual({ windowBudgetTokens: 2_000_000, planApi: true, credentialsFile: null });
  });

  test('값을 읽는다(Java 와 같은 키). 인증 파일 경로는 앞뒤 공백을 뗀다', () => {
    expect(load({ USAGE_WINDOW_BUDGET: '500000', USAGE_PLAN_API: 'false', USAGE_CREDENTIALS_FILE: ' /secure/cred.json ' })).toEqual({
      windowBudgetTokens: 500_000,
      planApi: false,
      credentialsFile: '/secure/cred.json',
    });
  });

  test('예산 0 이나 읽을 수 없는 값은 기본 예산, 빈 인증 파일은 기본 위치', () => {
    expect(load({ USAGE_WINDOW_BUDGET: '0' }).windowBudgetTokens).toBe(2_000_000);
    expect(load({ USAGE_WINDOW_BUDGET: '-5' }).windowBudgetTokens).toBe(2_000_000);
    expect(load({ USAGE_WINDOW_BUDGET: 'many' }).windowBudgetTokens).toBe(2_000_000);
    expect(load({ USAGE_CREDENTIALS_FILE: '  ' }).credentialsFile).toBeNull();
    expect(load({ USAGE_PLAN_API: 'maybe' }).planApi).toBe(true);
  });
});
