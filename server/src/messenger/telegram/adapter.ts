import { randomInt } from 'node:crypto';

import { isBlank } from '@forgestead/agent-core/config/env.ts';
import { log } from '@forgestead/agent-core/log.ts';
import type { HealthStatus, PortHealth } from '@forgestead/agent-core/platform/port-health.ts';

import { allowedChatId, apiUrlKind, hasToken, type TelegramConfig } from '../../config/telegram.ts';
import type { Choice, IncomingMessage, MessengerPort, SelfInbox, SelfMessage } from '../port.ts';
import { type TelegramApi, TelegramApiError } from './api.ts';
import { fitOne, forceReplyMarkup, ID_FORMAT, inlineMarkup, InputLinks, isHighSurrogate, keyboard } from './choices.ts';
import { menu, translate } from './commands.ts';
import { TelegramHttpApi } from './http-api.ts';

export const TELEGRAM = 'telegram';

/** sendMessage 한 건의 글자 수 한도(4096)보다 작게 잡은 분할 단위(UTF-16 단위). */
export const MAX_CHUNK = 4000;
/** getUpdates 한 번에 받는 최대 update 수(Bot API 한도). */
export const UPDATE_LIMIT = 100;
/** 처음 시작 때 쌓인 update 를 비우는 호출 상한(100건 × 상한). */
export const MAX_DRAIN_CALLS = 50;
/** getUpdates 의 HTTP 상한 = 기다림(timeout) + 이 여유. */
export const HTTP_MARGIN_MS = 10_000;
/** 429 의 retry_after 를 기다리는 상한(초). */
export const MAX_RETRY_AFTER_SECONDS = 10;
/** 기다리지 않는 호출(getMe·sendMessage 등)의 상한. */
export const SHORT_CALL_MS = 15_000;
/** setMyCommands 실패 뒤 다시 부르기까지의 최소 간격(06 §4.2 규칙 2). */
export const COMMANDS_RETRY_MS = 10 * 60 * 1000;
/** 페어링 코드: 헷갈리는 글자(0 O 1 I L)를 뺀 영대문자·숫자 8자. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
/** 후보 이름(안내 문구에 들어가는 표시)의 최대 글자 수(코드 포인트). */
export const MAX_NAME_CHARS = 64;

const NO_CHAT_MESSAGE = 'TELEGRAM_CHAT_ID 미설정 — 연동 카드의 안내 참고';
/** 전달·봇 경유 글임을 나타내는 message 필드(하나라도 있으면 버린다). */
const FORWARD_FIELDS = ['forward_origin', 'forward_from', 'forward_from_chat', 'forward_sender_name', 'forward_date', 'via_bot'];
/** clearChoices 가 받는 메시지 id(숫자만). */
const DIGITS = /^\d{1,18}$/;
/** 안내 문구의 표시 이름에서 뺄 글자: 제어·서식(양방향 제어 포함)·줄/문단 구분. */
const UNSAFE_NAME_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** 어댑터 로그. `log.ts` 에는 DEBUG 가 없어 기본값은 DEBUG 를 버린다. **글·버튼 글자·id 값·토큰을 싣지 않는다**(종류·건수만). */
export interface TelegramLog {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

const DEFAULT_LOG: TelegramLog = {
  debug: () => {},
  info: (m) => log.info(m),
  warn: (m) => log.warn(m),
};

export interface TelegramMessengerOptions {
  /** Bot API 호출 층(기본: fetch 로 실제 Telegram 을 부르는 `TelegramHttpApi`). 시험은 가짜를 넣는다. */
  readonly api?: TelegramApi;
  /** 429 뒤 기다리기(기본 `Bun.sleep`). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 지금 시각(밀리초). */
  readonly now?: () => number;
  readonly log?: TelegramLog;
}

type Json = Record<string, unknown>;

/** setMyCommands 결과: pending(연결 전) / registered / failed. 허용 대화가 없으면 화면에는 skipped. */
type CommandsState = 'pending' | 'registered' | 'failed';

/** 페어링 코드를 보낸 1:1 대화(메모리에만 — 연동 카드 안내용). */
interface Candidate {
  readonly chatId: number;
  readonly name: string;
  readonly at: Date;
}

/**
 * Telegram 메신저 어댑터(`PLATFORM_MESSENGER=telegram`, Java `TelegramMessengerAdapter`). 봇과의 **1:1 대화 하나**가 「자기 대화」다.
 * 수신은 Bot API `getUpdates` long polling(커서 = offset), 전송은 `sendMessage`(평문).
 * - 허용 대화(`TELEGRAM_CHAT_ID`)가 비었거나 정수가 아니면 수신은 하되 **어떤 글도 넘기지 않는다**(커서는 전진). 대신 만들 때 정한
 *   **페어링 코드**(메모리에만)를 `health().details.fix` 로 안내하고, 그 코드를 본문으로 보낸 1:1 대화의 id·이름·시각만 기억해 다시
 *   안내한다(코드가 다른 글은 후보가 되지 않는다).
 * - 커서 = `<봇 id>:<offset>`. 형식이 아니거나 봇 id 가 다르거나 커서가 없으면(처음 시작·토큰 교체) 쌓여 있던 update 를 명령으로
 *   처리하지 않고 건너뛴다.
 * - 자기 대화가 아닌 곳(다른 대화·그룹)의 글, 봇이 보낸 글(봇 계정·이 봇 자신), 전달(forward)·봇 경유(via_bot) 글은 버린다. Telegram 은
 *   봇이 보낸 글을 getUpdates 로 돌려주지 않고 봇 글은 다른 계정(`is_bot`)이라, 봇 메시지 접두어(`[이슈]` …)로 거르지 않는다(Java 와 같다).
 * - 토큰·대화 id 를 로그·오류 글·health 에 싣지 않는다(오류는 {@link TelegramApiError} — cause 없음). 글·버튼 글자도 로그에 남기지 않는다.
 */
export class TelegramMessenger implements MessengerPort {
  readonly provider = TELEGRAM;

  readonly #config: TelegramConfig;
  readonly #api: TelegramApi;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #log: TelegramLog;
  readonly #allowedChatId: number | null;
  /** 허용 대화가 없을 때만 있는 페어링 코드(메모리에만 — 로그·DB·파일에 쓰지 않는다). */
  readonly #pairingCode: string | null;
  /** 답장 입력 연결표(요청 글 id → 입력 id, 메모리에만). */
  readonly #links = new InputLinks();

  #connected = false;
  /** 진행 중인 연결(같은 때 들어온 connect() 가 getMe 를 두 번 부르지 않게). */
  #connecting: Promise<void> | null = null;
  #botId = '0';
  #botLabel: string | null = null;
  /** getMe 의 username(`@` 없이) — `/명령@이름` 확인용. */
  #botUsername: string | null = null;
  #commandsState: CommandsState = 'pending';
  /** 마지막 setMyCommands 실패 시각(밀리초). */
  #commandsFailedAt = 0;
  #registering = false;
  #lastReceiveAt: number | null = null;
  #candidate: Candidate | null = null;

  constructor(config: TelegramConfig, options: TelegramMessengerOptions = {}) {
    this.#config = config;
    this.#api = options.api ?? new TelegramHttpApi(config);
    this.#sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? DEFAULT_LOG;
    this.#allowedChatId = allowedChatId(config);
    this.#pairingCode = this.#allowedChatId === null ? newPairingCode() : null;
    if (this.#allowedChatId === null) {
      this.#log.warn(
        'TELEGRAM_CHAT_ID 미설정 또는 숫자 아님 — 수신한 글은 명령으로 처리하지 않습니다(설정 탭 「시스템」 구획의 연동 카드 안내 참고)',
      );
    }
  }

  // ---------------------------------------------------------------- 상태

  health(): PortHealth {
    const allowed = this.#allowedChatId;
    const chat = this.#config.chatId === null ? 'unset' : allowed === null ? 'invalid' : 'set';
    const last = this.#lastReceiveAt === null ? null : stamp(new Date(this.#lastReceiveAt));
    const kind = apiUrlKind(this.#config.apiUrl);
    const details: Record<string, unknown> = {};
    let status: HealthStatus;
    let summary: string;
    if (!hasToken(this.#config)) {
      status = 'down';
      summary = 'TELEGRAM_BOT_TOKEN 없음';
    } else if (allowed === null) {
      status = 'warn';
      // 페어링 안내(코드 또는 찾은 대화 id)는 요약 끝에도 싣는다 — 연동 카드는 요약만 보여 준다
      // (설치 점검은 요약 끝의 이 글을 떼고 details.fix 를 고치는 방법으로 보여 준다 — ops/doctor.ts 의 messengerCheck)
      summary = `허용 대화 미설정 — ${this.#fixText()}`;
      details.fix = this.#fixText(); // 미설정 안내가 API 주소 안내보다 먼저
    } else if (kind !== 'default') {
      status = 'warn';
      summary = `기본이 아닌 Bot API 주소를 쓰는 중(${kind})`;
      details.fix = 'TELEGRAM_API_URL 을 지우면 기본 주소를 씁니다';
    } else {
      status = 'ok';
      summary = `${this.#botLabel ?? '봇 확인 전'} · 허용 대화 설정됨 · 마지막 수신 ${last ?? '없음'}`;
    }
    const put = (key: string, value: unknown) => {
      if (value != null) {
        details[key] = value;
      }
    };
    put('bot', this.#botLabel);
    put('chat', chat);
    put('lastReceiveAt', last);
    put('apiUrl', kind);
    put('commands', allowed === null ? 'skipped' : this.#commandsState);
    return { provider: TELEGRAM, status, summary, details };
  }

  #fixText(): string {
    const c = this.#candidate;
    if (c === null) {
      return `Telegram 에서 봇에게 1:1 로 코드 ${this.#pairingCode} 를 보낸 뒤 이 카드를 새로 보세요`;
    }
    return `코드를 보낸 1:1 대화: id ${c.chatId} (${c.name}, ${stamp(c.at)}) — 이 값을 .env 의 TELEGRAM_CHAT_ID 에 넣고 재시작하세요`;
  }

  /** 이 어댑터의 페어링 코드(허용 대화가 있으면 null). 화면에는 `health()` 의 요약·`details.fix` 로 나간다. */
  pairingCode(): string | null {
    return this.#pairingCode;
  }

  selfId(): string {
    return this.#botId;
  }

  /** 토큰과 허용 대화가 있어야 보낼 수 있다(페어링 전에는 받기만). */
  canSend(): boolean {
    return hasToken(this.#config) && this.#allowedChatId !== null;
  }

  async connect(): Promise<void> {
    this.#requireToken();
    if (this.#connected) {
      if (this.#commandsState === 'failed') {
        await this.#registerCommands(); // 실패했으면 다음 connect() 에서 다시 시도(10분 간격)
      }
      return;
    }
    this.#connecting ??= this.#connectOnce().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async #connectOnce(): Promise<void> {
    const me = obj(await this.#api.call('getMe', {}, SHORT_CALL_MS));
    const id = idText(me?.id);
    this.#botId = id === '' ? '0' : id;
    const username = str(me?.username).trim();
    this.#botLabel = username === '' ? str(me?.first_name, 'bot') : `@${username}`;
    this.#botUsername = username === '' ? null : username;
    this.#connected = true;
    await this.#registerCommands();
  }

  /**
   * 허용 대화 하나에만 `/` 메뉴를 등록한다(06 §4.2 규칙 2). 같은 프로세스에서 성공했으면 다시 부르지 않는다.
   * 실패는 연결 실패가 아니다: 오류 종류(와 HTTP 상태)만 WARN 으로 남긴다(토큰·주소·chat id·본문 없음). 실패 뒤 10분은 다시 부르지
   * 않는다 — connect() 는 수신·전송마다 불린다.
   */
  async #registerCommands(): Promise<void> {
    const allowed = this.#allowedChatId;
    if (allowed === null || this.#commandsState === 'registered' || this.#registering) {
      return;
    }
    const retry = this.#commandsState === 'failed';
    if (retry && this.#now() - this.#commandsFailedAt < COMMANDS_RETRY_MS) {
      return;
    }
    this.#registering = true;
    try {
      await this.#api.call('setMyCommands', { commands: menu(), scope: { type: 'chat', chat_id: allowed } }, SHORT_CALL_MS);
      this.#commandsState = 'registered';
      if (retry) {
        this.#log.info('Telegram / 명령 메뉴 등록 성공(이전 실패 뒤 재시도)');
      }
    } catch (e) {
      this.#commandsState = 'failed';
      this.#commandsFailedAt = this.#now();
      if (retry) {
        this.#log.debug(`Telegram / 명령 메뉴 재등록 실패(${failure(e)})`);
      } else {
        this.#log.warn(`Telegram / 명령 메뉴 등록 실패(${failure(e)}) — 한글 명령은 그대로 동작합니다`);
      }
    } finally {
      this.#registering = false;
    }
  }

  reset(): void {
    this.#connected = false;
  }

  // ---------------------------------------------------------------- 수신

  /**
   * `timeoutMs` 는 초 단위로 내려(버림) getUpdates 의 기다림으로 쓰고, HTTP 상한은 거기에 10초를 더한다.
   * `signal` 이 켜지면 기다림을 끊고 **받은 커서 그대로 빈 결과**를 준다(종료 중 실패로 세지 않게 — 거부하지 않는다).
   */
  async receiveSelf(cursor: string | null, timeoutMs: number, signal?: AbortSignal): Promise<SelfInbox> {
    this.#requireToken();
    const bot = this.#requireBotId();
    const idle: SelfInbox = { messages: [], nextCursor: cursor };
    if (signal?.aborted) {
      return idle;
    }
    const offset = parseCursor(cursor, bot);
    let updates: unknown[];
    try {
      if (offset === null) {
        return await this.#skipBacklog(bot, signal);
      }
      updates = await this.#getUpdates(offset, Math.max(0, Math.floor(timeoutMs / 1000)), signal);
    } catch (e) {
      if (signal?.aborted) {
        return idle;
      }
      throw e;
    }
    if (updates.length === 0) {
      return idle;
    }
    const out: SelfMessage[] = [];
    let next = offset;
    for (const raw of updates) {
      const u = obj(raw);
      const id = int(u?.update_id);
      if (u === null || id === null || id < 0) {
        continue;
      }
      next = Math.max(next, id + 1);
      const m = await this.#accept(u);
      if (m !== null) {
        out.push({ message: m, cursorAfter: cursorOf(bot, id + 1) });
      }
    }
    if (out.length > 0) {
      this.#lastReceiveAt = this.#now();
      this.#log.debug(`Telegram 수신 ${out.length}건`);
    }
    return { messages: out, nextCursor: cursorOf(bot, next) };
  }

  /**
   * 처음 시작(커서 없음·형식 아님·다른 봇): 쌓인 update 를 글 0건으로 비우고 마지막 update_id+1 만 커서로 돌려준다.
   * 대기 update 가 없으면 offset 0(= 확인하지 않은 update 부터)을 돌려줘 이후 long polling 으로 넘어가게 한다.
   */
  async #skipBacklog(bot: string, signal?: AbortSignal): Promise<SelfInbox> {
    let next = 0;
    let offset: number | null = null;
    for (let i = 0; i < MAX_DRAIN_CALLS; i++) {
      const updates = await this.#getUpdates(offset, 0, signal);
      let last = -1;
      for (const raw of updates) {
        const u = obj(raw);
        last = Math.max(last, int(u?.update_id) ?? -1);
        if (u !== null) {
          this.#remember(u); // 페어링 후보만 갱신, 명령으로는 넘기지 않는다
        }
      }
      if (last >= 0) {
        next = last + 1;
        offset = next;
      }
      if (updates.length < UPDATE_LIMIT) {
        break;
      }
    }
    return { messages: [], nextCursor: cursorOf(bot, next) };
  }

  async #getUpdates(offset: number | null, timeoutSeconds: number, signal?: AbortSignal): Promise<unknown[]> {
    const p: Json = {};
    if (offset !== null) {
      p.offset = offset;
    }
    p.timeout = timeoutSeconds;
    p.limit = UPDATE_LIMIT;
    p.allowed_updates = ['message', 'callback_query'];
    const result = await this.#api.call('getUpdates', p, timeoutSeconds * 1000 + HTTP_MARGIN_MS, signal);
    return Array.isArray(result) ? result : [];
  }

  /** update 가 허용 대화의 사람이 직접 보낸 텍스트면 메시지로, 아니면 null(페어링 후보 확인은 항상). */
  async #accept(update: Json): Promise<IncomingMessage | null> {
    const cb = field(update, 'callback_query');
    if (cb !== null) {
      return this.#acceptCallback(cb);
    }
    const msg = this.#remember(update);
    const allowed = this.#allowedChatId;
    if (msg === null || allowed === null || int(field(msg, 'chat')?.id) !== allowed || isForwarded(msg)) {
      return null;
    }
    const fromNode = field(msg, 'from');
    const from = idText(fromNode?.id);
    if (from.trim() === '' || from === this.#botId) {
      return null; // 봇 자신(getUpdates 는 보통 돌려주지 않지만 방어)
    }
    const name = senderName(fromNode);
    const at = sentAt(msg);
    let body = str(msg.text);
    const input = this.#acceptInputReply(msg, from, name, body, at);
    if (input !== null) {
      return input;
    }
    const cmd = translate(body, this.#botUsername);
    if (cmd !== null) {
      if (cmd.reply !== undefined) {
        await this.#replyToSelf(cmd.reply);
        return null;
      }
      body = cmd.forward;
    }
    return { id: idText(msg.message_id), senderId: from, senderName: name, body, sentAt: at, rawJson: null, choiceId: null };
  }

  /** 사용자가 친 / 명령의 답(알림이 아니므로 유형 끄기 대상 아님). 전송 실패는 수신을 막지 않는다 — 본문 없이 WARN. */
  async #replyToSelf(text: string): Promise<void> {
    try {
      await this.sendSelf(text);
    } catch (e) {
      this.#log.warn(`Telegram / 명령 답 전송 실패(${errorName(e)})`);
    }
  }

  /**
   * 사람이 보낸 1:1 텍스트 message 를 돌려준다(그 밖은 null — edited_message 등 message 가 아닌 update·그룹·사진·봇 발신).
   * 허용 대화가 없고 본문이 페어링 코드와 같으면(앞뒤 공백·대소문자 무시, 전달 글 제외) 그 대화를 후보로 기억한다.
   */
  #remember(update: Json): Json | null {
    const msg = field(update, 'message');
    if (
      msg === null ||
      str(field(msg, 'chat')?.type) !== 'private' ||
      typeof msg.text !== 'string' ||
      field(msg, 'from')?.is_bot === true
    ) {
      return null;
    }
    const code = this.#pairingCode;
    if (code !== null && !isForwarded(msg) && code.toLowerCase() === msg.text.trim().toLowerCase()) {
      const chatId = int(field(msg, 'chat')?.id);
      if (chatId !== null) {
        this.#candidate = { chatId, name: label(field(msg, 'from')), at: sentAt(msg) };
      }
    }
    return msg;
  }

  // ---------------------------------------------------------------- 전송

  async sendSelf(text: string): Promise<void> {
    this.#requireToken();
    if (this.#allowedChatId === null) {
      throw new Error(NO_CHAT_MESSAGE);
    }
    if (isBlank(text)) {
      return;
    }
    for (const chunk of split(text, MAX_CHUNK)) {
      await this.#sendOne(chunk, null);
    }
  }

  // ---------------------------------------------------------------- 선택지(버튼) — 02 §2.3

  supportsChoices(): boolean {
    return this.#allowedChatId !== null;
  }

  /** 나눠 보내되 `inline_keyboard` 는 마지막 조각에만 싣는다. 허용 대화가 없거나 쓸 수 있는 버튼이 없으면 글만. */
  async sendSelfChoices(text: string, rows: readonly (readonly Choice[])[]): Promise<void> {
    const kb = this.#allowedChatId === null ? null : keyboard(rows);
    if (kb !== null && kb.skipped > 0) {
      this.#log.warn(`Telegram 선택지: 형식이 맞지 않는 버튼 ${kb.skipped}개 제외`);
    }
    if (kb === null || kb.rows.length === 0) {
      await this.sendSelf(text);
      return;
    }
    this.#requireToken();
    if (isBlank(text)) {
      return;
    }
    const chunks = split(text, MAX_CHUNK);
    for (let i = 0; i < chunks.length; i++) {
      await this.#sendOne(chunks[i]!, i === chunks.length - 1 ? inlineMarkup(kb.rows) : null);
    }
  }

  /** 답장 입력 요청: force_reply 로 한 글을 보내고 그 글 id → 입력 id 를 연결표에 넣는다. */
  async promptSelf(text: string, inputId: string): Promise<void> {
    if (this.#allowedChatId === null || isBlank(inputId)) {
      await this.sendSelf(text);
      return;
    }
    this.#requireToken();
    if (isBlank(text)) {
      return;
    }
    const sent = obj(await this.#sendOne(fitOne(text), forceReplyMarkup()));
    const messageId = idText(sent?.message_id);
    if (messageId.trim() !== '') {
      this.#links.link(messageId, inputId, this.#now());
    }
  }

  /** 버튼 줄 지우기. 실패해도 거부하지 않는다(WARN — 오류 종류·HTTP 상태만). */
  async clearChoices(messageId: string): Promise<void> {
    const allowed = this.#allowedChatId;
    if (allowed === null || messageId == null || !DIGITS.test(messageId) || !Number.isSafeInteger(Number(messageId))) {
      return;
    }
    const p = { chat_id: allowed, message_id: Number(messageId), reply_markup: { inline_keyboard: [] } };
    try {
      await this.#api.call('editMessageReplyMarkup', p, SHORT_CALL_MS);
    } catch (e) {
      this.#log.warn(`Telegram 버튼 지우기 실패(${failure(e)})`);
    }
  }

  /**
   * 허용 대화·허용 사용자의 버튼 누름만 넘긴다(06 규칙 6·7). 검사에 걸리면 응답도 하지 않는다.
   * 통과하면 바로 answerCallbackQuery(글자 없음) 한 번 — 실패해도 처리는 계속한다.
   */
  async #acceptCallback(cb: Json): Promise<IncomingMessage | null> {
    const msg = field(cb, 'message');
    const from = field(cb, 'from');
    const data = str(cb.data);
    const rejected = this.#callbackRejection(msg, from, data);
    if (rejected !== null || msg === null) {
      this.#log.debug(`Telegram callback rejected: ${rejected ?? 'message'}`);
      return null;
    }
    await this.#answerCallback(str(cb.id));
    this.#log.debug('Telegram callback accepted');
    return {
      id: idText(msg.message_id),
      senderId: idText(from?.id),
      senderName: senderName(from),
      body: '',
      sentAt: new Date(this.#now()),
      rawJson: null,
      choiceId: data,
    };
  }

  /** 검사에 걸린 이유(종류만), 통과하면 null. */
  #callbackRejection(msg: Json | null, from: Json | null, data: string): string | null {
    const allowed = this.#allowedChatId;
    if (allowed === null) {
      return 'chat';
    }
    if (msg === null) {
      return 'message';
    }
    if (int(field(msg, 'chat')?.id) !== allowed || int(from?.id) !== allowed) {
      return 'chat';
    }
    if (from?.is_bot === true || idText(from?.id) === this.#botId) {
      return 'bot';
    }
    return ID_FORMAT.test(data) ? null : 'data';
  }

  async #answerCallback(callbackId: string): Promise<void> {
    try {
      await this.#api.call('answerCallbackQuery', { callback_query_id: callbackId }, SHORT_CALL_MS);
    } catch (e) {
      this.#log.warn(`Telegram 버튼 누름 응답 실패(${failure(e)})`);
    }
  }

  /**
   * 답장 입력(06 규칙 5): 연결된 요청 글에 대한 답장이면 입력 id 를 choiceId 로 넘기고 연결을 뺀다.
   * `/` 로 시작하는 답장은 입력이 아니라 명령이다(연결은 남김). 만료 판정은 코어 몫.
   */
  #acceptInputReply(msg: Json, from: string, name: string, body: string, at: Date): IncomingMessage | null {
    const replyTo = idText(field(msg, 'reply_to_message')?.message_id);
    if (replyTo.trim() === '' || body.trimStart().startsWith('/')) {
      return null;
    }
    const inputId = this.#links.take(replyTo, this.#now());
    if (inputId === null) {
      return null;
    }
    return { id: idText(msg.message_id), senderId: from, senderName: name, body, sentAt: at, rawJson: null, choiceId: inputId };
  }

  /** 한 글 전송. 429 면 retry_after(1~10초)를 기다려 한 번만 다시 보낸다 — 또 실패면 거부. */
  async #sendOne(chunk: string, markup: Json | null): Promise<unknown> {
    const p: Json = { chat_id: this.#allowedChatId, text: chunk, link_preview_options: { is_disabled: true } }; // parse_mode 없음 — 평문
    if (markup !== null) {
      p.reply_markup = markup;
    }
    try {
      return await this.#api.call('sendMessage', p, SHORT_CALL_MS);
    } catch (e) {
      if (!(e instanceof TelegramApiError) || e.status !== 429) {
        throw e;
      }
      await this.#sleep(Math.min(Math.max(e.retryAfterSeconds, 1), MAX_RETRY_AFTER_SECONDS) * 1000);
      return this.#api.call('sendMessage', p, SHORT_CALL_MS);
    }
  }

  #requireToken(): void {
    if (!hasToken(this.#config)) {
      throw new Error('TELEGRAM_BOT_TOKEN 없음');
    }
  }

  #requireBotId(): string {
    if (this.#botId === '0') {
      throw new Error('봇 확인 전 — connect() 필요');
    }
    return this.#botId;
  }
}

// ---------------------------------------------------------------- 순수 함수

/**
 * 줄바꿈 경계를 우선해 `max` UTF-16 단위 이하로 나눈다(서로게이트 쌍은 자르지 않는다). 빈 조각(공백뿐인 조각 포함)은 만들지 않는다 —
 * Telegram 은 빈 글을 거부한다.
 */
export function split(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    const onNewline = cut > 0;
    if (!onNewline) {
      cut = max;
      if (cut > 1 && isHighSurrogate(rest.charCodeAt(cut - 1))) {
        cut--;
      }
    }
    const part = rest.slice(0, cut);
    if (!isBlank(part)) {
      parts.push(part);
    }
    rest = rest.slice(onNewline ? cut + 1 : cut);
  }
  if (!isBlank(rest)) {
    parts.push(rest);
  }
  return parts;
}

/** 안내 문구에 넣는 표시 이름: 제어·서식(양방향 제어 포함)·줄/문단 구분 글자를 빼고 64자(코드 포인트)로 자른다. */
export function sanitize(raw: string): string {
  let out = '';
  let count = 0;
  for (const ch of raw) {
    if (count >= MAX_NAME_CHARS) {
      break;
    }
    if (!UNSAFE_NAME_CHAR.test(ch)) {
      out += ch;
      count++;
    }
  }
  const trimmed = out.trim();
  return trimmed === '' ? '이름 없음' : trimmed;
}

function newPairingCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

function cursorOf(bot: string, offset: number): string {
  return `${bot}:${offset}`;
}

/** 커서가 지금 봇의 `<봇 id>:<offset>` 이면 offset, 아니면(없음·형식 아님·다른 봇·예전 숫자 커서) null. */
function parseCursor(cursor: string | null, bot: string): number | null {
  if (cursor == null) {
    return null;
  }
  const c = cursor.trim();
  const prefix = `${bot}:`;
  if (!c.startsWith(prefix)) {
    return null;
  }
  const rest = c.slice(prefix.length);
  if (!/^\d{1,16}$/.test(rest)) {
    return null;
  }
  const offset = Number(rest);
  return Number.isSafeInteger(offset) ? offset : null;
}

function isForwarded(msg: Json): boolean {
  return FORWARD_FIELDS.some((f) => Object.hasOwn(msg, f));
}

function senderName(from: Json | null): string {
  const first = str(from?.first_name);
  return first.trim() === '' ? str(from?.username) : first;
}

function label(from: Json | null): string {
  const name = senderName(from);
  const user = str(from?.username);
  const text =
    name.trim() === '' ? (user.trim() === '' ? '이름 없음' : `@${user}`) : user.trim() === '' || user === name ? name : `${name}, @${user}`;
  return sanitize(text);
}

function sentAt(msg: Json): Date {
  return new Date((int(msg.date) ?? 0) * 1000);
}

/** 화면 표시 시각(이 PC 의 시간대, 분까지 — Java 의 `yyyy-MM-dd HH:mm`). */
function stamp(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** 오류의 이름만(오류 글에는 토큰이 든 주소가 있을 수 있다). */
function errorName(e: unknown): string {
  return e instanceof Error ? e.name : 'Error';
}

/** 실패 기록용: 오류 이름 + (Bot API 실패면) HTTP 상태. */
function failure(e: unknown): string {
  return errorName(e) + (e instanceof TelegramApiError ? ` HTTP ${e.status}` : '');
}

function obj(v: unknown): Json | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null;
}

function field(o: Json | null | undefined, key: string): Json | null {
  return o == null ? null : obj(o[key]);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : v === undefined ? fallback : '';
}

function int(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}

/** id 값 → 글(Telegram 은 수로 준다). 없으면 빈 글. */
function idText(v: unknown): string {
  return typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' ? v : '';
}
