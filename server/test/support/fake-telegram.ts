import { type TelegramConfig, telegramConfig } from '../../src/config/telegram.ts';
import { type TelegramLog, TelegramMessenger } from '../../src/messenger/telegram/adapter.ts';
import type { TelegramApi } from '../../src/messenger/telegram/api.ts';

/** 시험용 가짜 값(실제 토큰 아님). */
export const TOKEN = '111111:FAKE-token-for-tests';
export const CHAT = 4242;

export interface Call {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}

/** 응답 하나: 값 / 오류(던짐) / 함수(받은 signal 로 응답을 만든다 — 기다리는 호출 흉내). */
export type FakeReply = unknown;

/**
 * 가짜 Bot API(Java 시험의 FakeApi): 메서드별 대기열에서 응답을 꺼내 주고 호출을 기록한다. 대기열이 비면 기본 응답.
 * 실제 Telegram 을 부르지 않는다.
 */
export class FakeTelegramApi implements TelegramApi {
  readonly calls: Call[] = [];
  readonly #queues = new Map<string, FakeReply[]>();
  nextMessageId = 900;

  /** 메서드의 다음 응답들을 넣는다. */
  queue(method: string, ...replies: FakeReply[]): this {
    const q = this.#queues.get(method) ?? [];
    q.push(...replies);
    this.#queues.set(method, q);
    return this;
  }

  /** getUpdates 의 다음 응답(update 목록 하나). */
  updates(...updates: unknown[]): this {
    return this.queue('getUpdates', updates);
  }

  async call(method: string, params: Readonly<Record<string, unknown>>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    this.calls.push({ method, params: params as Record<string, unknown>, timeoutMs, signal });
    const q = this.#queues.get(method);
    const r = q !== undefined && q.length > 0 ? q.shift() : this.#default(method);
    if (r instanceof Error) {
      throw r;
    }
    if (typeof r === 'function') {
      return (r as (signal: AbortSignal | undefined) => unknown)(signal);
    }
    return r;
  }

  #default(method: string): unknown {
    switch (method) {
      case 'getMe':
        return { id: 777, is_bot: true, first_name: 'Dev', username: 'dev_bot' };
      case 'getUpdates':
        return [];
      case 'setMyCommands':
      case 'answerCallbackQuery':
      case 'editMessageReplyMarkup':
        return true;
      case 'sendMessage':
        return { message_id: this.nextMessageId++ };
      default:
        throw new Error(`예상하지 않은 호출: ${method}`);
    }
  }

  of(method: string): Call[] {
    return this.calls.filter((c) => c.method === method);
  }
}

/** 로그 기록(수준별). */
export class RecordingLog implements TelegramLog {
  readonly lines: { readonly level: 'debug' | 'info' | 'warn'; readonly message: string }[] = [];

  debug(message: string): void {
    this.lines.push({ level: 'debug', message });
  }

  info(message: string): void {
    this.lines.push({ level: 'info', message });
  }

  warn(message: string): void {
    this.lines.push({ level: 'warn', message });
  }

  text(): string {
    return this.lines.map((l) => l.message).join('\n');
  }

  count(level: 'debug' | 'info' | 'warn', contains = ''): number {
    return this.lines.filter((l) => l.level === level && l.message.includes(contains)).length;
  }
}

/** 설정(토큰은 가짜 값). chatId·apiUrl 이 undefined 면 비운 것. */
export function config(chatId: string | null | undefined, apiUrl?: string, token: string | undefined = TOKEN): TelegramConfig {
  const env: Record<string, string | undefined> = {
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_CHAT_ID: chatId ?? undefined,
    TELEGRAM_API_URL: apiUrl,
  };
  return telegramConfig((k) => env[k]);
}

export interface AdapterOptions {
  readonly chatId?: string | null;
  readonly apiUrl?: string;
  readonly token?: string;
  readonly sleeps?: number[];
  readonly now?: () => number;
  readonly log?: RecordingLog;
}

/** 어댑터(연결 전). 쉬기는 기록만 하고 실제로 쉬지 않는다. */
export function adapter(api: FakeTelegramApi, o: AdapterOptions = {}): TelegramMessenger {
  const sleeps = o.sleeps ?? [];
  return new TelegramMessenger(config('chatId' in o ? o.chatId : String(CHAT), o.apiUrl, 'token' in o ? o.token : TOKEN), {
    api,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    now: o.now ?? (() => 1_000_000),
    log: o.log ?? new RecordingLog(),
  });
}

/** connect() 까지 마친 어댑터(봇 id 777 — 커서는 "777:<offset>"). */
export async function connected(api: FakeTelegramApi, o: AdapterOptions = {}): Promise<TelegramMessenger> {
  const a = adapter(api, o);
  await a.connect();
  return a;
}

/** 사람(또는 봇)이 보낸 message update. text 가 null 이면 글 없음(사진 등). */
export function update(
  id: number,
  chatId: number,
  type: string,
  fromId: number,
  bot: boolean,
  text: string | null,
): Record<string, unknown> {
  return {
    update_id: id,
    message: {
      message_id: id * 10,
      date: 1700000000,
      from: { id: fromId, is_bot: bot, first_name: 'Kim', username: 'kim' },
      chat: { id: chatId, type },
      ...(text === null ? {} : { text }),
    },
  };
}

/** 보낸 이 55 의 1:1 글에 필드(전달 등)를 더 끼운 update. */
export function updateWith(id: number, chatId: number, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    update_id: id,
    message: {
      message_id: id * 10,
      date: 1700000000,
      from: { id: 55, is_bot: false, first_name: 'Kim', username: 'kim' },
      chat: { id: chatId, type: 'private' },
      text,
      ...extra,
    },
  };
}
