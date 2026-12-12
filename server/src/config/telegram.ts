import { isBlank } from '@forgestead/agent-core/config/env.ts';

/**
 * Telegram 메신저 어댑터 설정(`TELEGRAM_*`, Java `TelegramProperties` 와 같은 키). `PLATFORM_MESSENGER=telegram` 일 때만 쓰인다.
 * 토큰·대화 id 는 `.env` 의 `TELEGRAM_BOT_TOKEN`·`TELEGRAM_CHAT_ID` 에만 둔다. 둘 다 비어도 기동된다(어댑터의 `health()` 가 알려 준다).
 * **토큰은 Bot API 주소(`/bot<토큰>/…`)에 들어간다 — 토큰도, 토큰이 든 주소도 로그·오류 글·응답에 싣지 말 것.**
 */
export interface TelegramConfig {
  /** BotFather 가 준 토큰(앞뒤 공백 제거). 없으면 null. 비밀값(`platform/child-env.ts` 의 `SECRET_KEYS`). */
  readonly botToken: string | null;
  /** 허용할 1:1 대화 id 원문(앞뒤 공백 제거). 없으면 null. 정수가 아니면 어떤 글도 명령이 되지 않는다(`allowedChatId`). */
  readonly chatId: string | null;
  /** Bot API 기준 주소(끝 `/` 없음). https 만 쓸 수 있다(`isSafeApiUrl`). */
  readonly apiUrl: string;
}

export const DEFAULT_TELEGRAM_API_URL = 'https://api.telegram.org';

export function telegramConfig(get: (key: string) => string | undefined): TelegramConfig {
  const token = get('TELEGRAM_BOT_TOKEN');
  const chat = get('TELEGRAM_CHAT_ID');
  const url = get('TELEGRAM_API_URL');
  return {
    botToken: isBlank(token) ? null : token.trim(),
    chatId: isBlank(chat) ? null : chat.trim(),
    apiUrl: isBlank(url) ? DEFAULT_TELEGRAM_API_URL : url.trim().replace(/\/+$/, ''),
  };
}

export function hasToken(config: TelegramConfig): boolean {
  return config.botToken !== null;
}

/**
 * 허용 대화 id. 비었거나 정수가 아니면 null. Telegram 의 id 는 유효 비트가 52 이하라고 문서에 적혀 있어 JavaScript 수로 정확히 담긴다 —
 * 그 범위(안전한 정수)를 넘는 값은 잘못 적은 것으로 본다.
 */
export function allowedChatId(config: TelegramConfig): number | null {
  const text = config.chatId;
  if (text === null || !/^[+-]?\d{1,16}$/.test(text)) {
    return null;
  }
  const id = Number(text);
  return Number.isSafeInteger(id) ? id : null;
}

/** 화면에 싣는 API 주소의 종류(주소 원문은 싣지 않는다): 기본 / 평문 http 의 loopback(시험용) / 그 밖의 https / 받지 않는 주소. */
export type TelegramApiUrlKind = 'default' | 'insecure-loopback' | 'custom' | 'rejected';

export function apiUrlKind(apiUrl: string): TelegramApiUrlKind {
  if (apiUrl === DEFAULT_TELEGRAM_API_URL) {
    return 'default';
  }
  if (!isSafeApiUrl(apiUrl)) {
    return 'rejected'; // 모든 호출이 거부된다 — 평문 http 의 원격 주소 등
  }
  return apiUrl.toLowerCase().startsWith('http://') ? 'insecure-loopback' : 'custom';
}

/** 주소의 사용자 정보 자리(`scheme://<여기>/…` 의 `@` 앞). */
const AUTHORITY = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/;

/**
 * 토큰을 실어 보내도 되는 주소인가: https, 또는 시험용 loopback(localhost·127.0.0.1)의 http 만(토큰이 평문으로 나가지 않게).
 * 사용자 정보(`user:pw@`)·질의(`?`)·조각(`#`)이 있는 주소는 거부한다 — 토큰 경로를 붙일 때 뜻이 바뀌거나 자격 증명이 섞인다.
 * 빈 질의(`…/?`)도 거부하려고 글자로 본다(URL 객체는 빈 질의를 없는 것으로 읽는다).
 */
export function isSafeApiUrl(apiUrl: string): boolean {
  if (apiUrl.includes('?') || apiUrl.includes('#') || (AUTHORITY.exec(apiUrl)?.[1] ?? '').includes('@')) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === '' || url.username !== '' || url.password !== '') {
    return false;
  }
  return url.protocol === 'https:' || (url.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1'));
}
