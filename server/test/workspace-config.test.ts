import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';

const load = (env: Record<string, string> = {}) => loadConfig(env, new Map(), tmpdir()).workspace;

describe('작업 공간 설정', () => {
  test('기본값: 켜짐, 2시간·300턴, 동시 2건, 답변 4만 자, 모델은 개발 모델을 따름', () => {
    expect(load()).toEqual({
      enabled: true,
      baseDir: null,
      model: null,
      effort: null,
      timeoutMs: 7_200_000,
      maxTurns: 300,
      concurrency: 2,
      maxAnswerChars: 40_000,
    });
  });

  test('값을 읽는다. 0 은 기본값, 동시 처리는 6건까지', () => {
    expect(
      load({
        WORKSPACE_ENABLED: 'false',
        WORKSPACE_BASE_DIR: ' /work/projects ',
        WORKSPACE_MODEL: 'sonnet',
        WORKSPACE_EFFORT: 'low',
        WORKSPACE_TIMEOUT_MS: '0',
        WORKSPACE_MAX_TURNS: '50',
        WORKSPACE_CONCURRENCY: '9',
        WORKSPACE_MAX_ANSWER_CHARS: '100',
      }),
    ).toEqual({
      enabled: false,
      baseDir: '/work/projects',
      model: 'sonnet',
      effort: 'low',
      timeoutMs: 7_200_000,
      maxTurns: 50,
      concurrency: 6,
      maxAnswerChars: 100,
    });
  });

  test('읽을 수 없는 숫자는 기본값', () => {
    expect(load({ WORKSPACE_MAX_TURNS: 'many' }).maxTurns).toBe(300);
  });
});
