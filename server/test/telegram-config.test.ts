import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { allowedChatId, apiUrlKind, DEFAULT_TELEGRAM_API_URL, hasToken, isSafeApiUrl, telegramConfig } from '../src/config/telegram.ts';

/** Java `TelegramPropertiesTest` + `TelegramHttpApiTest` 의 주소 정책: Telegram 설정 읽기. */

const TOKEN = '333333:FAKE-token-for-tests'; // 시험용 가짜 값
const load = (env: Record<string, string> = {}, file: Record<string, string> = {}) =>
  loadConfig(env, new Map(Object.entries(file)), tmpdir()).telegram;
const of = (env: Record<string, string | undefined>) => telegramConfig((k) => env[k]);

describe('Telegram 설정', () => {
  test('기본값: 토큰·대화 없음, 공개 Bot API 주소', () => {
    const c = load();
    expect(c).toEqual({ botToken: null, chatId: null, apiUrl: DEFAULT_TELEGRAM_API_URL });
    expect(hasToken(c)).toBe(false);
    expect(allowedChatId(c)).toBeNull();
    expect(apiUrlKind(c.apiUrl)).toBe('default');
  });

  test('.env 와 OS 환경변수에서 읽고 앞뒤 공백과 주소 끝 / 를 뗀다', () => {
    const c = load(
      { TELEGRAM_CHAT_ID: ' 42 ' },
      { TELEGRAM_BOT_TOKEN: ` ${TOKEN} `, TELEGRAM_API_URL: ' https://tg.example.invalid/proxy// ' },
    );
    expect(c).toEqual({ botToken: TOKEN, chatId: '42', apiUrl: 'https://tg.example.invalid/proxy' });
    expect(hasToken(c)).toBe(true);
    expect(allowedChatId(c)).toBe(42);
  });

  test('빈 값은 없는 것과 같다(빈 토큰·빈 주소는 기본값)', () => {
    const c = of({ TELEGRAM_BOT_TOKEN: '  ', TELEGRAM_CHAT_ID: '', TELEGRAM_API_URL: ' ' });
    expect(c).toEqual({ botToken: null, chatId: null, apiUrl: DEFAULT_TELEGRAM_API_URL });
  });

  test('허용 대화 id 는 정수만(부호 허용), 그 밖은 null', () => {
    const id = (v: string) => allowedChatId(of({ TELEGRAM_CHAT_ID: v }));
    expect(id('4242')).toBe(4242);
    expect(id('-1001234567890')).toBe(-1001234567890);
    expect(id('+7')).toBe(7);
    expect(id('my_bot_name')).toBeNull();
    expect(id('12.5')).toBeNull();
    expect(id('1e3')).toBeNull();
    expect(id('0x10')).toBeNull();
    expect(id('99999999999999999')).toBeNull(); // 안전한 정수를 넘으면 잘못 적은 값
  });

  test('주소 종류: 기본 / 평문 http / 그 밖', () => {
    expect(apiUrlKind('https://api.telegram.org')).toBe('default');
    // 평문 http 는 loopback 만 시험용으로 받는다 — 원격 http 는 모든 호출이 거부되는 주소다
    expect(apiUrlKind('http://127.0.0.1:9')).toBe('insecure-loopback');
    expect(apiUrlKind('http://proxy.example')).toBe('rejected');
    expect(apiUrlKind('https://proxy.example')).toBe('custom');
    expect(apiUrlKind('http://127.0.0.1:9')).toBe('insecure-loopback');
    expect(apiUrlKind('HTTP://localhost')).toBe('insecure-loopback');
    expect(apiUrlKind('https://proxy.example.invalid')).toBe('custom');
  });

  test('토큰을 실어 보낼 주소: https 또는 시험용 loopback http, 사용자 정보·질의·조각 금지', () => {
    expect(isSafeApiUrl('https://api.telegram.org')).toBe(true);
    expect(isSafeApiUrl('https://tg.example.invalid/proxy')).toBe(true);
    expect(isSafeApiUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isSafeApiUrl('http://localhost:8080')).toBe(true);
    expect(isSafeApiUrl('ftp://x')).toBe(false);
    expect(isSafeApiUrl('http://remote.example.invalid')).toBe(false);
    expect(isSafeApiUrl('https://user:pw@api.telegram.org')).toBe(false);
    expect(isSafeApiUrl('https://evil@api.telegram.org')).toBe(false);
    expect(isSafeApiUrl('https://@api.telegram.org')).toBe(false);
    expect(isSafeApiUrl('https://api.telegram.org?x=1')).toBe(false);
    expect(isSafeApiUrl('https://api.telegram.org/?')).toBe(false);
    expect(isSafeApiUrl('https://api.telegram.org#frag')).toBe(false);
    expect(isSafeApiUrl('http://127.0.0.1:8080?x')).toBe(false);
    expect(isSafeApiUrl('주소 아님')).toBe(false);
  });
});
