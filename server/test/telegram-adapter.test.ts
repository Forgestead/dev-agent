import { describe, expect, test } from 'bun:test';

import type { SelfInbox } from '../src/messenger/port.ts';
import {
  CODE_ALPHABET,
  CODE_LENGTH,
  COMMANDS_RETRY_MS,
  MAX_CHUNK,
  MAX_NAME_CHARS,
  sanitize,
  split,
  TelegramMessenger,
  UPDATE_LIMIT,
} from '../src/messenger/telegram/adapter.ts';
import { TelegramApiError } from '../src/messenger/telegram/api.ts';
import { FEEDBACK_USAGE, helpText, TABLE, UNKNOWN_REPLY } from '../src/messenger/telegram/commands.ts';
import { adapter, CHAT, config, connected, FakeTelegramApi, RecordingLog, TOKEN, update, updateWith } from './support/fake-telegram.ts';

/** Java `TelegramMessengerAdapterTest`(TC-018~020·TC-033·TC-034): 가짜 Bot API 로 수신 해석·거르기·분할 전송·허용 대화 미설정을 본다. */

const bodies = (inbox: SelfInbox) => inbox.messages.map((m) => m.message.body);

async function rejection(run: () => Promise<unknown>): Promise<Error> {
  const e = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(Error);
  return e as Error;
}

/** 허용 대화에서 온 글 하나(update_id 20)를 받는다. */
async function feed(api: FakeTelegramApi, a: TelegramMessenger, chat: number, text: string): Promise<SelfInbox> {
  api.updates(updateWith(20, chat, text));
  return a.receiveSelf('777:20', 1_000);
}

describe('TC-018 수신', () => {
  test('허용 사용자의 글을 순서대로, 글마다 그 뒤의 커서를 단다', async () => {
    const api = new FakeTelegramApi().updates(
      update(10, CHAT, 'private', 55, false, '이슈 스캔'),
      update(11, CHAT, 'private', 55, false, '진행'),
    );
    const a = await connected(api);

    const inbox = await a.receiveSelf('777:10', 25_000);

    expect(bodies(inbox)).toEqual(['이슈 스캔', '진행']);
    expect(inbox.messages.map((m) => m.cursorAfter)).toEqual(['777:11', '777:12']);
    expect(inbox.nextCursor).toBe('777:12');
    const first = inbox.messages[0]!.message;
    expect(first.id).toBe('100');
    expect(first.senderId).toBe('55');
    expect(first.senderName).toBe('Kim');
    expect(first.rawJson).toBeNull();
    expect(first.choiceId).toBeNull();
    expect(first.sentAt.getTime()).toBe(1700000000 * 1000);
    const call = api.of('getUpdates')[0]!;
    expect(call.params.offset).toBe(10); // 커서의 offset 부분만 넘긴다
    expect(call.params.timeout).toBe(25);
    expect(call.params.allowed_updates).toEqual(['message', 'callback_query']);
    expect(call.timeoutMs).toBe(35_000); // HTTP 상한은 기다림 + 10초
  });

  test('빈 결과면 커서를 그대로 둔다', async () => {
    const a = await connected(new FakeTelegramApi());
    const inbox = await a.receiveSelf('777:10', 1_000);
    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:10');
  });

  test('health 는 호출 없이 봇·마지막 수신을 보여 주고 토큰·대화 id 를 싣지 않는다', async () => {
    const api = new FakeTelegramApi().updates(update(10, CHAT, 'private', 55, false, 'hi'));
    const a = await connected(api);
    await a.receiveSelf('777:10', 1_000);
    const before = api.calls.length;

    const h = a.health();

    expect(api.calls.length).toBe(before);
    expect(h.provider).toBe('telegram');
    expect(h.status).toBe('ok');
    expect(h.summary).toContain('@dev_bot');
    expect(h.summary).toContain('허용 대화 설정됨');
    expect(h.summary).toContain('마지막 수신');
    expect(h.summary).not.toContain('마지막 수신 없음');
    expect(h.details.bot).toBe('@dev_bot');
    expect(h.details.chat).toBe('set');
    expect(h.details).not.toHaveProperty('fix');
    expect(h.details.apiUrl).toBe('default');
    const all = JSON.stringify(h);
    expect(all).not.toContain(String(CHAT));
    expect(all).not.toContain(TOKEN);
  });

  test('connect 는 reset 전까지 getMe 를 한 번만 부른다', async () => {
    const api = new FakeTelegramApi();
    const a = adapter(api);
    expect(a.selfId()).toBe('0');
    await a.connect();
    await a.connect();
    expect(api.of('getMe')).toHaveLength(1);
    expect(a.selfId()).toBe('777');
    a.reset();
    await a.connect();
    expect(api.of('getMe')).toHaveLength(2);
  });

  test('같은 때 들어온 connect 들은 getMe 를 한 번만 부른다', async () => {
    const api = new FakeTelegramApi();
    const a = adapter(api);
    await Promise.all([a.connect(), a.connect(), a.connect()]);
    expect(api.of('getMe')).toHaveLength(1);
    expect(api.of('setMyCommands')).toHaveLength(1);
  });

  test('토큰이 없으면 down, connect·수신은 토큰 글 없이 거부된다', async () => {
    const api = new FakeTelegramApi();
    const a = adapter(api, { token: '' });
    expect(a.health().status).toBe('down');
    expect(a.health().summary).toContain('TELEGRAM_BOT_TOKEN 없음');
    expect((await rejection(() => a.connect())).message).toBe('TELEGRAM_BOT_TOKEN 없음');
    expect((await rejection(() => a.receiveSelf('1', 0))).message).toBe('TELEGRAM_BOT_TOKEN 없음');
    expect(api.calls).toEqual([]);
  });

  test('connect 전의 수신은 API 를 부르지 않고 거부된다', async () => {
    const api = new FakeTelegramApi();
    const a = adapter(api);
    await rejection(() => a.receiveSelf('777:1', 0));
    expect(api.of('getUpdates')).toEqual([]);
  });

  test('getMe 실패는 connect 의 거부로 올라가고, 다음 connect 가 다시 시도한다', async () => {
    const api = new FakeTelegramApi().queue('getMe', new TelegramApiError('Telegram getMe 실패: HTTP 401 Unauthorized', 401, 0));
    const a = adapter(api);
    expect(await rejection(() => a.connect())).toBeInstanceOf(TelegramApiError);
    expect(a.selfId()).toBe('0');
    await a.connect();
    expect(a.selfId()).toBe('777');
    expect(api.of('getMe')).toHaveLength(2);
  });
});

describe('수신 중단(signal)', () => {
  test('기다리는 중 signal 이 켜지면 받은 커서 그대로 빈 결과를 준다(거부하지 않는다)', async () => {
    const api = new FakeTelegramApi().queue(
      'getUpdates',
      (signal: AbortSignal | undefined) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new TelegramApiError('Telegram getUpdates 실패: 중단됨', 0, 0)), { once: true });
        }),
    );
    const a = await connected(api);
    const controller = new AbortController();

    const pending = a.receiveSelf('777:10', 25_000, controller.signal);
    await Bun.sleep(5);
    controller.abort();

    expect(await pending).toEqual({ messages: [], nextCursor: '777:10' });
    expect(api.of('getUpdates')[0]!.signal).toBe(controller.signal);
  });

  test('이미 켜진 signal 이면 부르지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    const controller = new AbortController();
    controller.abort();
    expect(await a.receiveSelf(null, 25_000, controller.signal)).toEqual({ messages: [], nextCursor: null });
    expect(api.of('getUpdates')).toEqual([]);
  });

  test('처음 시작의 비우기 중에 켜져도 빈 결과(커서 그대로)', async () => {
    const controller = new AbortController();
    const api = new FakeTelegramApi().queue('getUpdates', () => {
      controller.abort();
      throw new TelegramApiError('Telegram getUpdates 실패: 중단됨', 0, 0);
    });
    const a = await connected(api);
    expect(await a.receiveSelf(null, 25_000, controller.signal)).toEqual({ messages: [], nextCursor: null });
  });

  test('signal 과 무관한 실패는 거부로 올라간다', async () => {
    const api = new FakeTelegramApi().queue('getUpdates', new TelegramApiError('Telegram getUpdates 실패: HTTP 502', 502, 0));
    const a = await connected(api);
    expect(await rejection(() => a.receiveSelf('777:10', 1_000, new AbortController().signal))).toBeInstanceOf(TelegramApiError);
  });
});

describe('TC-019 거르기', () => {
  test('다른 대화·그룹·글 없음·봇·봇 자신·편집 글은 버리되 커서는 전진', async () => {
    const api = new FakeTelegramApi().updates(
      update(20, 999, 'private', 5, false, '다른 대화'),
      update(21, CHAT, 'group', 5, false, '그룹'),
      update(22, CHAT, 'private', 5, false, null),
      update(23, CHAT, 'private', 6, true, '봇 글'),
      update(24, CHAT, 'private', 777, false, '봇 자신 id'),
      { update_id: 25, edited_message: { message_id: 1, chat: { id: CHAT, type: 'private' }, text: '편집' } },
      update(26, CHAT, 'private', 5, false, '정상'),
    );
    const a = await connected(api);

    const inbox = await a.receiveSelf('777:20', 1_000);

    expect(bodies(inbox)).toEqual(['정상']);
    expect(inbox.nextCursor).toBe('777:27');
    expect(api.of('sendMessage')).toEqual([]); // 걸러진 글에는 답하지 않는다
  });

  test('버린 글뿐이어도 커서는 전진', async () => {
    const api = new FakeTelegramApi().updates(update(30, 999, 'private', 5, false, 'x'));
    const inbox = await (await connected(api)).receiveSelf('777:30', 1_000);
    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:31');
  });

  test('허용 대화의 전달·봇 경유 글도 넘기지 않는다(커서는 전진)', async () => {
    const api = new FakeTelegramApi().updates(
      updateWith(80, CHAT, '전달1', { forward_origin: { type: 'user' } }),
      updateWith(81, CHAT, '전달2', { forward_from: { id: 9 } }),
      updateWith(82, CHAT, '전달3', { forward_from_chat: { id: -9 } }),
      updateWith(83, CHAT, '전달4', { forward_sender_name: 'hidden' }),
      updateWith(84, CHAT, '전달5', { forward_date: 1700000000 }),
      updateWith(85, CHAT, '봇경유', { via_bot: { id: 9 } }),
      updateWith(86, CHAT, '직접'),
    );
    const inbox = await (await connected(api)).receiveSelf('777:80', 1_000);
    expect(bodies(inbox)).toEqual(['직접']);
    expect(inbox.nextCursor).toBe('777:87');
  });

  test('update_id 가 없거나 수가 아닌 update 는 건너뛴다', async () => {
    const api = new FakeTelegramApi().updates({ message: {} }, { update_id: 'x' }, null, update(40, CHAT, 'private', 5, false, '정상'));
    const inbox = await (await connected(api)).receiveSelf('777:39', 1_000);
    expect(bodies(inbox)).toEqual(['정상']);
    expect(inbox.nextCursor).toBe('777:41');
  });
});

describe('처음 시작 정책', () => {
  test('쌓인 글을 넘기지 않고 마지막 다음 커서를 준다(기다리지 않는다)', async () => {
    const api = new FakeTelegramApi().updates(
      update(40, CHAT, 'private', 5, false, '옛 명령'),
      update(41, CHAT, 'private', 5, false, '옛 명령2'),
    );
    const a = await connected(api);

    const inbox = await a.receiveSelf(null, 25_000);

    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:42');
    expect(api.of('getUpdates')[0]!.params.timeout).toBe(0);
    expect(api.of('getUpdates')[0]!.params).not.toHaveProperty('offset');
  });

  test('쌓인 글이 없으면 null 이 아닌 「봇 id:0」, 형식이 아닌 커서도 처음 시작', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    expect((await a.receiveSelf(null, 25_000)).nextCursor).toBe('777:0');
    api.updates(update(50, CHAT, 'private', 5, false, 'x'));
    expect((await a.receiveSelf('abc', 25_000)).nextCursor).toBe('777:51');
  });

  test('다른 봇의 커서·예전 숫자 커서·형식이 틀린 커서는 처음 시작으로 본다', async () => {
    for (const cursor of ['999:10', '10', '777:abc', '777:-5', '777']) {
      const api = new FakeTelegramApi().updates(update(60, CHAT, 'private', 5, false, '옛 명령'));
      const inbox = await (await connected(api)).receiveSelf(cursor, 25_000);
      expect(inbox.messages).toEqual([]);
      expect(inbox.nextCursor).toBe('777:61');
      expect(api.of('getUpdates')[0]!.params.timeout).toBe(0);
    }
  });

  test('한 쪽(100건)을 넘게 쌓여 있으면 여러 번 비운다', async () => {
    const page = Array.from({ length: UPDATE_LIMIT }, (_, i) => update(100 + i, CHAT, 'private', 5, false, 'x'));
    const api = new FakeTelegramApi().updates(...page).updates(update(300, CHAT, 'private', 5, false, '끝'));
    const inbox = await (await connected(api)).receiveSelf(null, 25_000);
    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:301');
    expect(api.of('getUpdates')[1]!.params.offset).toBe(200);
  });
});

describe('TC-033 허용 대화 미설정·숫자 아님', () => {
  test('어떤 글도 넘기지 않고 커서는 전진, 페어링 코드를 안내한다', async () => {
    for (const chat of ['', null, 'my_bot_name']) {
      const api = new FakeTelegramApi().updates(
        update(60, CHAT, 'private', 5, false, '이슈 스캔'),
        update(61, 321, 'private', 9, false, '나중 글'),
      );
      const log = new RecordingLog();
      const a = await connected(api, { chatId: chat, log });

      const before = a.health();
      expect(before.status).toBe('warn');
      expect(before.details.chat).toBe(chat === null || chat === '' ? 'unset' : 'invalid');
      const code = a.pairingCode()!;
      expect(code).toHaveLength(CODE_LENGTH);
      expect([...code].every((c) => CODE_ALPHABET.includes(c))).toBe(true);
      expect(String(before.details.fix)).toContain(`코드 ${code}`);
      expect(JSON.stringify(before.details)).not.toContain('my_bot_name');
      expect(log.count('warn', 'TELEGRAM_CHAT_ID 미설정')).toBe(1);
      expect(log.text()).not.toContain(code); // 코드는 로그에 남기지 않는다

      const inbox = await a.receiveSelf('777:60', 1_000);

      expect(inbox.messages).toEqual([]);
      expect(inbox.nextCursor).toBe('777:62');
      const fix = String(a.health().details.fix);
      expect(fix).toContain(`코드 ${code}`); // 코드 없는 글은 후보가 아니다
      expect(fix).not.toContain('id 321');
      expect(fix).not.toContain(TOKEN);
    }
  });

  test('코드 글자에는 헷갈리는 글자가 없고 어댑터마다 다르다', () => {
    expect([...'0O1IL'].some((c) => CODE_ALPHABET.includes(c))).toBe(false);
    const a = adapter(new FakeTelegramApi(), { chatId: '' });
    const b = adapter(new FakeTelegramApi(), { chatId: '' });
    expect(a.pairingCode()).not.toBe(b.pairingCode());
    expect(adapter(new FakeTelegramApi()).pairingCode()).toBeNull(); // 허용 대화가 있으면 코드 없음
  });

  test('코드와 같은 글(공백·대소문자 무시)의 1:1 대화만 후보가 된다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: '' });
    const code = a.pairingCode()!;
    api.updates(
      update(70, 555, 'group', 5, false, code), // 그룹
      update(71, 556, 'private', 6, true, code), // 봇
      update(72, 557, 'private', 7, false, '아무 글'), // 코드 아님
      update(73, 321, 'private', 9, false, `  ${code.toLowerCase()} `), // 공백·소문자
    );
    const inbox = await a.receiveSelf('777:70', 1_000);
    expect(inbox.messages).toEqual([]); // 코드 글도 명령으로는 넘기지 않는다
    const fix = String(a.health().details.fix);
    expect(fix).toContain('id 321');
    expect(fix).toContain('Kim, @kim');
    expect(fix).toContain('TELEGRAM_CHAT_ID');
    expect(fix).not.toContain(code);
    expect(fix).not.toContain(TOKEN);
    // 연동 카드는 요약을 보여 준다 — 찾은 대화 id 도 요약에 있다(설치 점검은 아직 옮기지 않았다)
    expect(a.health().summary).toContain('id 321');
  });

  test('페어링 안내는 연동 카드가 보여 주는 요약에 싣고, 페어링 전에는 보낼 수 없다', async () => {
    const a = await connected(new FakeTelegramApi(), { chatId: '' });
    const code = a.pairingCode()!;
    expect(a.health().summary).toBe(`허용 대화 미설정 — Telegram 에서 봇에게 1:1 로 코드 ${code} 를 보낸 뒤 이 카드를 새로 보세요`);
    expect(a.canSend()).toBe(false); // 알림을 보내지 않게(보내면 매번 실패해 down 이 된다)
    expect(adapter(new FakeTelegramApi()).canSend()).toBe(true);
    expect(adapter(new FakeTelegramApi(), { token: '' }).canSend()).toBe(false);
  });

  test('마지막으로 코드를 보낸 대화가 후보, 전달·봇 경유 코드는 후보가 아니다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: '' });
    const code = a.pairingCode()!;
    api.updates(
      updateWith(80, 111, code),
      updateWith(81, 222, code),
      updateWith(82, 333, code, { forward_origin: { type: 'user' } }),
      updateWith(83, 444, code, { via_bot: { id: 9 } }),
    );
    await a.receiveSelf('777:80', 1_000);
    const fix = String(a.health().details.fix);
    expect(fix).toContain('id 222');
    expect(fix).not.toContain('id 333');
    expect(fix).not.toContain('id 444');
  });

  test('처음 시작의 비우기 중에도 후보를 찾는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: '' });
    api.updates(update(90, 321, 'private', 9, false, a.pairingCode()));
    const inbox = await a.receiveSelf(null, 25_000);
    expect(inbox.messages).toEqual([]);
    expect(String(a.health().details.fix)).toContain('id 321');
  });

  test('후보 이름은 제어·서식 글자를 빼고 64자로 자른다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: '' });
    const evil = `A‮B​C\n\u0007${'x'.repeat(100)}`; // RLO·ZWSP·줄바꿈·제어 글자
    api.updates({
      update_id: 95,
      message: {
        message_id: 1,
        date: 1700000000,
        from: { id: 5, is_bot: false, first_name: evil },
        chat: { id: 321, type: 'private' },
        text: a.pairingCode(),
      },
    });
    await a.receiveSelf('777:95', 1_000);
    const fix = String(a.health().details.fix);
    const name = fix.slice(fix.indexOf('(') + 1, fix.indexOf(', 20'));
    expect(name.startsWith('ABCxxx')).toBe(true);
    expect(name.length).toBeLessThanOrEqual(MAX_NAME_CHARS);
    expect(/[\p{Cc}\p{Cf}]/u.test(name)).toBe(false);
  });

  test('남는 글자가 없으면 「이름 없음」', () => {
    expect(sanitize('​‮')).toBe('이름 없음');
    expect(sanitize('y'.repeat(200))).toHaveLength(64);
  });

  test('기본이 아닌 API 주소는 warn 과 종류만 싣는다(주소 원문 없음)', () => {
    const api = new FakeTelegramApi();
    for (const [url, kind] of [
      ['https://proxy.example.invalid', 'custom'],
      ['http://127.0.0.1:9', 'insecure-loopback'],
    ] as const) {
      const h = adapter(api, { apiUrl: url }).health();
      expect(h.status).toBe('warn');
      expect(h.details.apiUrl).toBe(kind);
      expect(String(h.details.fix)).toContain('TELEGRAM_API_URL');
      expect(JSON.stringify(h)).not.toContain('example.invalid');
      expect(JSON.stringify(h)).not.toContain('127.0.0.1');
    }
    // 미설정 안내가 API 주소 안내보다 먼저
    const unset = adapter(api, { chatId: '', apiUrl: 'http://127.0.0.1:9' }).health();
    expect(String(unset.details.fix)).toContain('코드 ');
    expect(unset.details.apiUrl).toBe('insecure-loopback');
  });

  test('허용 대화 없이 보내면 토큰·주소 없는 글로 거부된다', async () => {
    const a = adapter(new FakeTelegramApi(), { chatId: 'bot_name' });
    const e = await rejection(() => a.sendSelf('알림'));
    expect(e.message).toContain('TELEGRAM_CHAT_ID 미설정');
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain('http');
  });
});

describe('TC-020 전송', () => {
  test('긴 글은 순서대로 나눠 보내고 조각마다 한도 안, 평문, 링크 미리보기 끔', async () => {
    const api = new FakeTelegramApi();
    const a = adapter(api);
    let text = '';
    for (let i = 0; i < 9; i++) {
      text += `${String(i).repeat(1000)}\n`;
    }

    await a.sendSelf(text);

    const sends = api.of('sendMessage');
    expect(sends.length).toBeGreaterThanOrEqual(3);
    let joined = '';
    for (const c of sends) {
      const t = c.params.text as string;
      expect(t.length).toBeLessThanOrEqual(MAX_CHUNK);
      expect(c.params.chat_id).toBe(CHAT);
      expect(c.params).not.toHaveProperty('parse_mode');
      expect(c.params.link_preview_options).toEqual({ is_disabled: true });
      joined += `${t}\n`;
    }
    expect(joined.trim()).toBe(text.trim()); // 순서·내용 보존
    expect((sends[0]!.params.text as string).startsWith('0')).toBe(true);
  });

  test('나누기는 서로게이트 쌍을 자르지 않고 줄바꿈 없는 글도 나눈다', () => {
    const text = '😀'.repeat(2001); // 4002 단위, 줄바꿈 없음
    const parts = split(text, MAX_CHUNK);
    expect(parts.join('')).toBe(text);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(MAX_CHUNK);
      const last = p.charCodeAt(p.length - 1);
      const first = p.charCodeAt(0);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    }
  });

  test('공백뿐인 조각은 만들지 않는다', () => {
    const parts = split(`a\n${' '.repeat(10)}\n${'\n'.repeat(10)}b`, 5);
    expect(parts.every((p) => p.trim() !== '')).toBe(true);
    expect(parts.join('')).toContain('a');
    expect(parts.join('')).toContain('b');
  });

  test('짧은 글은 한 번, 빈 글은 보내지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = adapter(api);
    await a.sendSelf('  ');
    await a.sendSelf('');
    await a.sendSelf('*bold* _x_ [link]');
    expect(api.of('sendMessage')).toHaveLength(1);
    expect(api.of('sendMessage')[0]!.params.text).toBe('*bold* _x_ [link]');
  });

  test('429 는 retry_after 만큼 기다려 한 번 다시 보낸다', async () => {
    const api = new FakeTelegramApi().queue('sendMessage', new TelegramApiError('Telegram sendMessage 실패: HTTP 429', 429, 3));
    const sleeps: number[] = [];
    await adapter(api, { sleeps }).sendSelf('hi');
    expect(sleeps).toEqual([3_000]);
    expect(api.of('sendMessage')).toHaveLength(2);
  });

  test('429 의 기다림은 10초까지, 다시 실패하면 거부', async () => {
    const api = new FakeTelegramApi().queue('sendMessage', new TelegramApiError('x', 429, 999), new TelegramApiError('y', 429, 1));
    const sleeps: number[] = [];
    const a = adapter(api, { sleeps });
    expect(await rejection(() => a.sendSelf('hi'))).toBeInstanceOf(TelegramApiError);
    expect(sleeps).toEqual([10_000]);
    expect(api.of('sendMessage')).toHaveLength(2);
  });

  test('그 밖의 실패는 다시 보내지 않는다', async () => {
    const api = new FakeTelegramApi().queue('sendMessage', new TelegramApiError('x', 400, 0));
    const a = adapter(api);
    expect(await rejection(() => a.sendSelf('hi'))).toBeInstanceOf(TelegramApiError);
    expect(api.of('sendMessage')).toHaveLength(1);
  });
});

describe('TC-034 / 명령 메뉴', () => {
  test('connect 가 허용 대화 범위로 메뉴를 한 번 등록하고 reset 뒤에도 다시 하지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);

    const calls = api.of('setMyCommands');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.scope).toEqual({ type: 'chat', chat_id: CHAT });
    const cmds = calls[0]!.params.commands as { command: string; description: string }[];
    expect(cmds).toHaveLength(TABLE.length);
    expect(cmds.length).toBeLessThanOrEqual(100);
    for (const c of cmds) {
      expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(c.description.length).toBeGreaterThanOrEqual(1);
      expect(c.description.length).toBeLessThanOrEqual(256);
      expect(/[가-힣]/.test(c.description)).toBe(true);
    }
    expect(a.health().details.commands).toBe('registered');

    a.reset();
    await a.connect();
    expect(api.of('setMyCommands')).toHaveLength(1);
    expect(api.of('getMe')).toHaveLength(2);
  });

  test('등록 실패는 연결을 막지 않고, 10분 뒤 다음 connect 에서 다시 하며 새는 것이 없다', async () => {
    const api = new FakeTelegramApi().queue('setMyCommands', new TelegramApiError('Telegram setMyCommands 실패: HTTP 500', 500, 0));
    const log = new RecordingLog();
    let now = 1_000_000;
    const a = adapter(api, { log, now: () => now });
    await a.connect(); // 거부 없음

    const h = a.health();
    expect(h.details.commands).toBe('failed');
    await a.connect(); // 10분 안: 이미 연결된 상태여도 다시 하지 않는다
    a.reset();
    await a.connect(); // 다시 연결하는 길도 마찬가지
    expect(api.of('setMyCommands')).toHaveLength(1);
    now += COMMANDS_RETRY_MS;
    await a.connect(); // 10분 뒤: 다시 해서 성공
    expect(api.of('setMyCommands')).toHaveLength(2);
    expect(a.health().details.commands).toBe('registered');

    const all = log.text() + JSON.stringify(h);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(String(CHAT));
    expect(log.text()).toContain('TelegramApiError HTTP 500');
    expect(log.count('warn', '등록 실패')).toBe(1);
    expect(log.count('info', '등록 성공')).toBe(1);
  });

  test('거듭된 실패는 WARN 한 번, 뒤의 것은 DEBUG', async () => {
    const api = new FakeTelegramApi().queue(
      'setMyCommands',
      new TelegramApiError('Telegram setMyCommands 실패: HTTP 400', 400, 0),
      new TelegramApiError('Telegram setMyCommands 실패: HTTP 400', 400, 0),
    );
    const log = new RecordingLog();
    let now = 5;
    const a = adapter(api, { log, now: () => now });
    await a.connect();
    now += COMMANDS_RETRY_MS;
    await a.connect(); // 두 번째 실패
    expect(api.of('setMyCommands')).toHaveLength(2);
    expect(a.health().details.commands).toBe('failed');
    expect(log.count('warn')).toBe(1);
    expect(log.count('debug', '재등록 실패')).toBe(1);
  });

  test('repo#n 자리에 다른 글을 넣으면 사용법을 답하고 넘기지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    api.updates(updateWith(20, CHAT, '/go shop'), updateWith(21, CHAT, '/stop shop#1 지금'), updateWith(22, CHAT, '/go shop#1 좋습니다'));
    const inbox = await a.receiveSelf('777:20', 1_000);
    expect(inbox.messages).toEqual([]);
    expect(api.of('sendMessage').map((c) => c.params.text)).toEqual([
      '사용법: /go [repo#n]',
      '사용법: /stop [repo#n]',
      '사용법: /go [repo#n]',
    ]);
  });

  test('허용 대화가 없으면 등록도 변환도 하지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: null });
    expect(api.of('setMyCommands')).toEqual([]);
    expect(a.health().details.commands).toBe('skipped');
    api.updates(update(20, CHAT, 'private', 55, false, '/scan'));
    const inbox = await a.receiveSelf('777:20', 1_000);
    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:21');
    expect(api.of('sendMessage')).toEqual([]);
  });

  test('/ 명령을 한글 명령으로 바꾸고 id·보낸 이는 그대로', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    const inbox = await feed(api, a, CHAT, '/scan');
    const m = inbox.messages[0]!.message;
    expect(m.body).toBe('이슈 스캔');
    expect(m.id).toBe('200');
    expect(m.senderId).toBe('55');
    expect(inbox.messages[0]!.cursorAfter).toBe('777:21');
  });

  test('다른 대화나 전달된 / 글은 조용히 버린다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    api.updates(updateWith(20, CHAT + 1, '/scan'), updateWith(21, CHAT, '/scan', { forward_origin: { type: 'user' } }));
    const inbox = await a.receiveSelf('777:20', 1_000);
    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:22');
    expect(api.of('sendMessage')).toEqual([]);
  });

  test('모르는 명령·도움말·빈 피드백·다른 봇 이름은 어댑터가 답하고 넘기지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    api.updates(
      updateWith(20, CHAT, '/nope'),
      updateWith(21, CHAT, '/help'),
      updateWith(22, CHAT, '/feedback'),
      updateWith(23, CHAT, '/scan@other_bot'),
    );
    const inbox = await a.receiveSelf('777:20', 1_000);
    expect(inbox.messages).toEqual([]);
    expect(inbox.nextCursor).toBe('777:24');
    expect(api.of('sendMessage').map((c) => c.params.text)).toEqual([UNKNOWN_REPLY, helpText(), FEEDBACK_USAGE, UNKNOWN_REPLY]);
  });

  test('이 봇의 이름이 붙은 명령은 대소문자와 무관하게 받는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    expect(bodies(await feed(api, a, CHAT, '/SCAN@Dev_Bot'))).toEqual(['이슈 스캔']);
  });

  test('답 전송 실패는 수신을 멈추지 않는다(WARN 에 글 없음)', async () => {
    const api = new FakeTelegramApi().queue('sendMessage', new TelegramApiError('Telegram sendMessage 실패: HTTP 500', 500, 0));
    const log = new RecordingLog();
    const a = await connected(api, { log });
    api.updates(updateWith(20, CHAT, '/nope'), updateWith(21, CHAT, '/scan'));
    const inbox = await a.receiveSelf('777:20', 1_000);
    expect(bodies(inbox)).toEqual(['이슈 스캔']);
    expect(inbox.nextCursor).toBe('777:22');
    expect(log.count('warn', '명령 답 전송 실패(TelegramApiError)')).toBe(1);
    expect(log.text()).not.toContain(UNKNOWN_REPLY);
  });

  test('보통 글은 그대로 넘긴다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    expect(bodies(await feed(api, a, CHAT, '진행'))).toEqual(['진행']);
  });
});

describe('설정 연결', () => {
  test('API 층을 주지 않으면 설정의 주소로 실제 HTTP 층을 만든다(만들기만 — 부르지 않는다)', () => {
    const a = new TelegramMessenger(config(String(CHAT)));
    expect(a.provider).toBe('telegram');
    expect(a.supportsChoices()).toBe(true);
    expect(a.health().summary).toContain('봇 확인 전');
  });
});
