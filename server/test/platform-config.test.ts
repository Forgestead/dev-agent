import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';

const load = (env: Record<string, string> = {}) => loadConfig(env, new Map(), tmpdir()).platform;

describe('포트 구현체 고르기', () => {
  test('메신저: 기본은 none, 대소문자·공백은 정리, 모르는 값은 none 으로 띄운다', () => {
    expect(load()).toEqual({ messenger: 'none' });
    expect(load({ PLATFORM_MESSENGER: ' Telegram ' })).toEqual({ messenger: 'telegram' });
    expect(load({ PLATFORM_MESSENGER: 'slack' })).toEqual({ messenger: 'none' });
  });
});
