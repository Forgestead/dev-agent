import { describe, expect, test } from 'bun:test';

import type { Choice, SelfInbox } from '../src/messenger/port.ts';
import type { TelegramMessenger } from '../src/messenger/telegram/adapter.ts';
import { TelegramApiError } from '../src/messenger/telegram/api.ts';
import { fitOne, INPUT_KEEP_MS, InputLinks, keyboard, MAX_INPUTS, MAX_MESSAGE } from '../src/messenger/telegram/choices.ts';
import { CHAT, connected, FakeTelegramApi, RecordingLog, TOKEN } from './support/fake-telegram.ts';

/** Java `TelegramChoicesTest`(TC-036 ①~⑧): 가짜 Bot API 로 인라인 키보드·답장 입력·callback_query 수신을 본다. */

const ID_A = 'AAAAAAAAAAAAAAAA';
const ID_B = 'bbbbbbbb_-bbbbbb';

function callback(updateId: number, chatId: number, fromId: number, withMessage: boolean, data: string | null): Record<string, unknown> {
  return {
    update_id: updateId,
    callback_query: {
      id: `cbq${updateId}`,
      from: { id: fromId, is_bot: false, first_name: 'Kim' },
      ...(withMessage ? { message: { message_id: 321, date: 1700000000, chat: { id: chatId, type: 'private' } } } : {}),
      ...(data === null ? {} : { data }),
    },
  };
}

function reply(updateId: number, replyTo: number | null, text: string): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: updateId * 10,
      date: 1700000000,
      from: { id: 55, is_bot: false, first_name: 'Kim' },
      chat: { id: CHAT, type: 'private' },
      ...(replyTo === null ? {} : { reply_to_message: { message_id: replyTo } }),
      text,
    },
  };
}

const rows = (): Choice[][] => [
  [
    { id: ID_A, label: '진행' },
    { id: ID_B, label: '중단' },
  ],
];

function receive(a: TelegramMessenger, api: FakeTelegramApi, ...updates: unknown[]): Promise<SelfInbox> {
  api.updates(...updates);
  return a.receiveSelf('777:10', 1_000);
}

async function rejection(run: () => Promise<unknown>): Promise<Error> {
  const e = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(Error);
  return e as Error;
}

describe('TC-036 선택지 전송', () => {
  test('허용 대화가 있을 때만 버튼을 그린다', async () => {
    expect((await connected(new FakeTelegramApi())).supportsChoices()).toBe(true);
    expect((await connected(new FakeTelegramApi(), { chatId: '' })).supportsChoices()).toBe(false);
    expect((await connected(new FakeTelegramApi(), { chatId: 'not-a-number' })).supportsChoices()).toBe(false);
  });

  test('버튼 줄을 inline_keyboard 로, id 를 callback_data 로 싣는다', async () => {
    const api = new FakeTelegramApi();
    await (await connected(api)).sendSelfChoices('확인해 주세요', rows());

    const p = api.of('sendMessage')[0]!.params;
    expect(p.text).toBe('확인해 주세요');
    expect(p.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: '진행', callback_data: ID_A },
          { text: '중단', callback_data: ID_B },
        ],
      ],
    });
  });

  test('긴 글은 마지막 조각에만 키보드를 싣는다', async () => {
    const api = new FakeTelegramApi();
    const text = `${'가'.repeat(1000)}\n`.repeat(9); // 4000자 기준으로 3조각
    await (await connected(api)).sendSelfChoices(text, rows());

    const sent = api.of('sendMessage');
    expect(sent.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < sent.length - 1; i++) {
      expect(sent[i]!.params).not.toHaveProperty('reply_markup');
    }
    expect(sent[sent.length - 1]!.params).toHaveProperty('reply_markup');
  });

  test('id 형식이 틀린 버튼은 빼고 WARN 한 줄(값 없이)', async () => {
    const api = new FakeTelegramApi();
    const log = new RecordingLog();
    const bad = 'short';
    const tooLong = 'A'.repeat(65);
    await (
      await connected(api, { log })
    ).sendSelfChoices('글', [
      [
        { id: bad, label: '나쁜버튼' },
        { id: ID_A, label: '좋은' },
        { id: tooLong, label: '긴버튼' },
      ],
    ]);

    const kb = (api.of('sendMessage')[0]!.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
    expect(kb[0]).toHaveLength(1);
    expect(kb[0]![0]!.callback_data).toBe(ID_A);
    expect(log.count('warn')).toBe(1);
    expect(log.count('warn', '버튼 2개 제외')).toBe(1);
    for (const secret of [bad, '나쁜버튼', tooLong]) {
      expect(log.text()).not.toContain(secret);
    }
  });

  test('쓸 수 있는 버튼이 없거나 줄이 비면 글만 보낸다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    await a.sendSelfChoices('하나', [[{ id: 'x', label: '나쁨' }]]);
    await a.sendSelfChoices('둘', []);

    expect(api.of('sendMessage')).toHaveLength(2);
    expect(api.of('sendMessage').some((c) => 'reply_markup' in c.params)).toBe(false);
  });

  test('keyboard 는 빈 줄·null 항목을 견딘다', () => {
    expect(keyboard(null)).toEqual({ rows: [], skipped: 0 });
    expect(keyboard([null, [], [null, { id: ID_A, label: 'a' }]])).toEqual({ rows: [[{ text: 'a', callback_data: ID_A }]], skipped: 1 });
  });

  test('허용 대화가 없으면 버튼 글·답장 요청은 보내지 않고 글 전송처럼 거부, 지우기는 아무 일도 하지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: '' });

    await rejection(() => a.sendSelfChoices('글', rows()));
    await rejection(() => a.promptSelf('글', ID_A));
    await a.clearChoices('123');
    expect(api.of('sendMessage')).toEqual([]);
    expect(api.of('editMessageReplyMarkup')).toEqual([]);
  });

  test('버튼 글 전송 실패는 부르는 쪽에 거부로 알린다', async () => {
    const api = new FakeTelegramApi().queue('sendMessage', new TelegramApiError('Telegram sendMessage 실패: HTTP 500', 500, 0));
    const a = await connected(api);
    expect(await rejection(() => a.sendSelfChoices('글', rows()))).toBeInstanceOf(TelegramApiError);
  });
});

describe('TC-036 clearChoices', () => {
  test('editMessageReplyMarkup 을 빈 키보드로 부른다(숫자 id 만)', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    await a.clearChoices('321');
    await a.clearChoices('abc'); // 숫자 아님 — 호출 없음
    await a.clearChoices(null as unknown as string);
    await a.clearChoices('99999999999999999'); // 안전한 정수를 넘음 — 호출 없음

    expect(api.of('editMessageReplyMarkup')).toHaveLength(1);
    const p = api.of('editMessageReplyMarkup')[0]!.params;
    expect(p.chat_id).toBe(CHAT);
    expect(p.message_id).toBe(321);
    expect(p.reply_markup).toEqual({ inline_keyboard: [] });
  });

  test('실패해도 거부하지 않고 WARN(오류 종류·HTTP 상태만)', async () => {
    const api = new FakeTelegramApi().queue(
      'editMessageReplyMarkup',
      new TelegramApiError('Telegram editMessageReplyMarkup 실패: HTTP 400', 400, 0),
    );
    const log = new RecordingLog();
    await (await connected(api, { log })).clearChoices('321');

    expect(log.text()).toContain('TelegramApiError HTTP 400');
    expect(log.text()).not.toContain(TOKEN);
    expect(log.text()).not.toContain(String(CHAT));
  });
});

describe('TC-036 callback_query', () => {
  test('허용된 버튼 누름은 한 번 응답하고 버튼 글 id 와 choiceId 로 넘긴다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);

    const inbox = await receive(a, api, callback(10, CHAT, CHAT, true, ID_A));

    expect(inbox.messages).toHaveLength(1);
    const m = inbox.messages[0]!.message;
    expect(m.choiceId).toBe(ID_A);
    expect(m.id).toBe('321');
    expect(m.body).toBe('');
    expect(m.senderId).toBe(String(CHAT));
    expect(m.rawJson).toBeNull();
    expect(inbox.nextCursor).toBe('777:11');
    expect(api.of('answerCallbackQuery')).toHaveLength(1);
    expect(api.of('answerCallbackQuery')[0]!.params).toEqual({ callback_query_id: 'cbq10' });
    expect(api.of('getUpdates')[0]!.params.allowed_updates).toEqual(['message', 'callback_query']);
  });

  test('거른 누름은 넘기지도 응답하지도 않지만 커서는 전진', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);

    const inbox = await receive(
      a,
      api,
      callback(10, 9999, CHAT, true, ID_A), // 다른 대화
      callback(11, CHAT, 9999, true, ID_A), // 다른 사용자
      callback(12, CHAT, CHAT, false, ID_A), // message 없음(오래된 글)
      callback(13, CHAT, CHAT, true, 'bad'), // 형식이 다른 data
      callback(14, CHAT, CHAT, true, null), // data 없음(게임 버튼 등)
      callback(15, CHAT, 777, true, ID_A), // 봇 자신
    );

    expect(inbox.messages).toEqual([]);
    expect(api.of('answerCallbackQuery')).toEqual([]);
    expect(inbox.nextCursor).toBe('777:16');
  });

  test('허용 대화가 없으면 누름을 무시하고 페어링 후보도 되지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api, { chatId: '' });

    const inbox = await receive(a, api, callback(10, CHAT, CHAT, true, ID_A));

    expect(inbox.messages).toEqual([]);
    expect(api.of('answerCallbackQuery')).toEqual([]);
    expect(inbox.nextCursor).toBe('777:11');
    expect(String(a.health().details.fix)).not.toContain(`id ${CHAT}`);
  });

  test('응답(answerCallbackQuery) 실패여도 선택은 넘긴다', async () => {
    const api = new FakeTelegramApi().queue(
      'answerCallbackQuery',
      new TelegramApiError('Telegram answerCallbackQuery 실패: HTTP 400', 400, 0),
    );
    const a = await connected(api);

    const inbox = await receive(a, api, callback(10, CHAT, CHAT, true, ID_A));

    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]!.message.choiceId).toBe(ID_A);
  });
});

describe('TC-036 답장 입력', () => {
  test('force_reply 로 보내고 그 글에 단 답장을 입력 id 로 넘긴다(한 번만)', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);

    await a.promptSelf('질문을 답장으로 보내 주세요', ID_A);
    expect(api.of('sendMessage')[0]!.params.reply_markup).toEqual({ force_reply: true });
    const inbox = await receive(a, api, reply(10, 900, '서비스 구조 알려줘'));

    const m = inbox.messages[0]!.message;
    expect(m.choiceId).toBe(ID_A);
    expect(m.body).toBe('서비스 구조 알려줘');
    expect(m.id).toBe('100');

    // 연결은 한 번 쓰면 빠진다 — 같은 글에 다시 답장하면 보통 글
    api.updates(reply(11, 900, '또'));
    const again = (await a.receiveSelf('777:11', 1_000)).messages[0]!.message;
    expect(again.choiceId).toBeNull();
  });

  test('모르는 글에 단 답장·답장 아닌 글에는 choiceId 가 없다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    await a.promptSelf('입력', ID_A);

    const inbox = await receive(a, api, reply(10, 12345, '모르는 글에 답장'), reply(11, null, 'x'));

    expect(inbox.messages).toHaveLength(2);
    expect(inbox.messages[0]!.message.choiceId).toBeNull();
    expect(inbox.messages[1]!.message.choiceId).toBeNull();
  });

  test('/ 로 시작하는 답장은 명령으로 바꾸고 choiceId 없이, 연결은 남긴다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    await a.promptSelf('입력', ID_A);

    const inbox = await receive(a, api, reply(10, 900, '/ask shop: 구조'), reply(11, 900, '진짜 입력'));

    const cmd = inbox.messages[0]!.message;
    expect(cmd.choiceId).toBeNull();
    expect(cmd.body).toBe('질문 shop: 구조'); // T-035 변환 그대로
    expect(inbox.messages[1]!.message.choiceId).toBe(ID_A); // 연결이 남아 있었다
  });

  test('10분 지난 답장도 넘기고(만료는 코어 몫), 하루 지난 연결은 정리한다', async () => {
    const api = new FakeTelegramApi();
    let now = 1_000_000;
    const a = await connected(api, { now: () => now });
    await a.promptSelf('입력', ID_A);
    now += 11 * 60 * 1000;

    expect((await receive(a, api, reply(10, 900, '늦은 답'))).messages[0]!.message.choiceId).toBe(ID_A);

    await a.promptSelf('입력', ID_B);
    now += INPUT_KEEP_MS + 1;
    api.updates(reply(11, 901, '하루 뒤'));
    expect((await a.receiveSelf('777:11', 1_000)).messages[0]!.message.choiceId).toBeNull();
  });

  test('4096자를 넘는 답장 요청은 잘라 한 글로 보낸다', async () => {
    const api = new FakeTelegramApi();
    await (await connected(api)).promptSelf('가'.repeat(5000), ID_A);

    expect(api.of('sendMessage')).toHaveLength(1);
    expect((api.of('sendMessage')[0]!.params.text as string).length).toBe(MAX_MESSAGE);
  });

  test('자르기는 서로게이트 쌍을 가르지 않는다', () => {
    const text = `${'a'.repeat(MAX_MESSAGE - 1)}😀tail`;
    const cut = fitOne(text);
    expect(cut).toBe('a'.repeat(MAX_MESSAGE - 1));
  });

  test('답장 요청에 쓸 입력 id 가 비면 글만 보낸다', async () => {
    const api = new FakeTelegramApi();
    await (await connected(api)).promptSelf('입력', ' ');
    expect(api.of('sendMessage')).toHaveLength(1);
    expect(api.of('sendMessage')[0]!.params).not.toHaveProperty('reply_markup');
  });

  test('연결표는 가장 최근 100개만 둔다', () => {
    const t = new InputLinks();
    for (let i = 0; i < 150; i++) {
      t.link(`m${i}`, `id${i}`, 1000);
    }
    expect(t.size).toBe(MAX_INPUTS);
    expect(t.take('m0', 1000)).toBeNull();
    expect(t.take('m149', 1000)).toBe('id149');
    expect(t.take('m149', 1000)).toBeNull(); // 꺼내면서 지워진다
  });
});

describe('TC-036 로그·health', () => {
  test('로그·health 에 callback_data·버튼 글자·답장 글·대화 id·토큰이 없다', async () => {
    const api = new FakeTelegramApi()
      .queue('answerCallbackQuery', new TelegramApiError('Telegram answerCallbackQuery 실패: HTTP 400', 400, 0))
      .queue('editMessageReplyMarkup', new TelegramApiError('Telegram editMessageReplyMarkup 실패: HTTP 400', 400, 0));
    const log = new RecordingLog();
    const a = await connected(api, { log });
    await a.sendSelfChoices('글', [
      [
        { id: 'bad', label: '비밀라벨' },
        { id: ID_A, label: '비밀라벨2' },
      ],
    ]);
    await a.promptSelf('입력', ID_B);
    await receive(a, api, callback(10, CHAT, CHAT, true, ID_A), callback(11, 1, CHAT, true, ID_A), reply(12, 900, '비밀답장글'));
    await a.clearChoices('321');

    const all = log.text() + JSON.stringify(a.health());
    for (const secret of [ID_A, ID_B, '비밀라벨', '비밀답장글', String(CHAT), TOKEN]) {
      expect(all).not.toContain(secret);
    }
    expect(log.count('debug', 'callback accepted')).toBeGreaterThan(0);
    expect(log.count('debug', 'callback rejected')).toBeGreaterThan(0);
  });

  test('health 는 호출하지 않는다', async () => {
    const api = new FakeTelegramApi();
    const a = await connected(api);
    const before = api.calls.length;
    a.health();
    expect(api.calls.length).toBe(before);
  });
});
