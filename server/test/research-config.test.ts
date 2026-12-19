import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';

const load = (env: Record<string, string> = {}) => loadConfig(env, new Map(), tmpdir()).research;

describe('질의 설정', () => {
  test('기본값: 켜짐, 30분·60턴, 모델은 기획 모델을 따름, 검증 켜짐, 첨부 7일', () => {
    expect(load()).toEqual({
      enabled: true,
      timeoutMs: 1_800_000,
      maxTurns: 60,
      model: null,
      effort: null,
      maxResultChars: 60_000,
      verify: true,
      attachmentKeepDays: 7,
    });
  });

  test('값을 읽는다', () => {
    expect(
      load({
        RESEARCH_ENABLED: 'false',
        RESEARCH_TIMEOUT_MS: '600000',
        RESEARCH_MAX_TURNS: '20',
        RESEARCH_MODEL: ' sonnet ',
        RESEARCH_EFFORT: 'low',
        RESEARCH_MAX_RESULT_CHARS: '1000',
        RESEARCH_VERIFY: 'off',
        RESEARCH_ATTACHMENT_KEEP_DAYS: '30',
      }),
    ).toEqual({
      enabled: false,
      timeoutMs: 600_000,
      maxTurns: 20,
      model: 'sonnet',
      effort: 'low',
      maxResultChars: 1_000,
      verify: false,
      attachmentKeepDays: 30,
    });
  });

  test('상한의 0 은 기본값이다(상한 없음이 아니다). 첨부 보관의 0 은 「지우지 않는다」', () => {
    const c = load({
      RESEARCH_TIMEOUT_MS: '0',
      RESEARCH_MAX_TURNS: '0',
      RESEARCH_MAX_RESULT_CHARS: '0',
      RESEARCH_ATTACHMENT_KEEP_DAYS: '0',
    });
    expect(c.timeoutMs).toBe(1_800_000);
    expect(c.maxTurns).toBe(60);
    expect(c.maxResultChars).toBe(60_000);
    expect(c.attachmentKeepDays).toBe(0);
  });

  test('빈 모델·노력은 없는 것으로 본다', () => {
    const c = load({ RESEARCH_MODEL: ' ', RESEARCH_EFFORT: '' });
    expect(c.model).toBeNull();
    expect(c.effort).toBeNull();
  });
});
