import { listen, type Listener } from '@forgestead/agent-core/http/listen.ts';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { TelegramApiError } from '../src/messenger/telegram/api.ts';
import { TelegramHttpApi } from '../src/messenger/telegram/http-api.ts';
import { config } from './support/fake-telegram.ts';

/** Java `TelegramHttpApiTest`: 로컬 가짜 HTTP 서버만 쓴다. 실패 오류의 글·문자열에 토큰이 없고 cause 가 없음을 가짜 토큰으로 본다. */

const TOKEN = '222222:FAKE-token-for-tests'; // 시험용 가짜 값

type Handler = (req: Request) => Response | Promise<Response>;

let listener: Listener;
let lastPath: string | null;
let lastBody: string | null;
let status: number;
let replyBody: string;
let handler: Handler | null;

beforeEach(() => {
  lastPath = null;
  lastBody = null;
  status = 200;
  replyBody = '{"ok":true,"result":[]}';
  handler = null;
  // 서버는 listen 으로만 띄운다(Bun 의 기본 유휴 제한을 끈다 — CLAUDE.md)
  listener = listen(0);
  listener.serve(async (req) => {
    if (handler !== null) {
      return handler(req);
    }
    lastPath = new URL(req.url).pathname;
    lastBody = await req.text();
    return new Response(replyBody, { status, headers: { 'Content-Type': 'application/json' } });
  });
});

afterEach(() => {
  void listener.server.stop(true);
});

const base = () => `http://127.0.0.1:${listener.port}`;
const api = (token: string = TOKEN, maxResponseBytes?: number) =>
  new TelegramHttpApi(config('1', `${base()}/`, token), maxResponseBytes === undefined ? {} : { maxResponseBytes });

async function failure(run: () => Promise<unknown>): Promise<TelegramApiError> {
  const e = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(TelegramApiError);
  return e as TelegramApiError;
}

/** 오류의 어느 표현에도 토큰(일부 포함)이 없고 원인 오류가 붙지 않았다. */
function expectNoToken(e: TelegramApiError): void {
  for (const text of [String(e), e.message, e.stack ?? '', JSON.stringify(e)]) {
    expect(text).not.toContain('FAKE-token');
    expect(text).not.toContain('222222');
  }
  expect(e.cause).toBeUndefined();
}

describe('Telegram Bot API 호출(HTTP)', () => {
  test('JSON 을 /bot<토큰>/<메서드> 로 POST 하고 result 를 돌려준다', async () => {
    replyBody = '{"ok":true,"result":{"id":9}}';
    const r = (await api().call('getMe', { a: 1 }, 5_000)) as { id: number };
    expect(r.id).toBe(9);
    expect(lastPath).toBe(`/bot${TOKEN}/getMe`); // 끝 / 를 뗀 기준 주소에 붙는다
    expect(lastBody).toBe('{"a":1}');
  });

  test('API 오류는 상태와 잘린 description 을 싣고 토큰은 가린다', async () => {
    status = 401;
    replyBody = JSON.stringify({ ok: false, error_code: 401, description: `Unauthorized ${TOKEN} ${'x'.repeat(500)}` });
    const e = await failure(() => api().call('getMe', {}, 5_000));
    expect(e.status).toBe(401);
    expect(e.message.startsWith('Telegram getMe 실패: HTTP 401 Unauthorized')).toBe(true);
    expect(e.message.length).toBeLessThan(300);
    expectNoToken(e);
  });

  test('429 는 retry_after 를 싣는다', async () => {
    status = 429;
    replyBody = '{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":7}}';
    const e = await failure(() => api().call('sendMessage', {}, 5_000));
    expect(e.status).toBe(429);
    expect(e.retryAfterSeconds).toBe(7);
  });

  test('JSON 이 아닌 본문은 상태만', async () => {
    status = 502;
    replyBody = '<html>bad gateway</html>';
    const e = await failure(() => api().call('getUpdates', {}, 5_000));
    expect(e.message).toBe('Telegram getUpdates 실패: HTTP 502');
  });

  test('200 이어도 ok 가 아니면 실패', async () => {
    replyBody = '{"ok":false,"description":"Bad Request: chat not found"}';
    const e = await failure(() => api().call('sendMessage', {}, 5_000));
    expect(e.message).toBe('Telegram sendMessage 실패: HTTP 200 Bad Request: chat not found');
  });

  test('넘겨주는 응답(3xx)은 따라가지 않고 실패로 본다', async () => {
    handler = () => new Response(null, { status: 302, headers: { Location: `${base()}/elsewhere` } });
    const e = await failure(() => api().call('getMe', {}, 5_000));
    expect(e.status).toBe(302);
  });

  test('연결 실패는 원인 오류의 이름만, cause·토큰 없음', async () => {
    const port = listener.port;
    await listener.server.stop(true);
    const dead = new TelegramHttpApi(config('1', `http://127.0.0.1:${port}`, TOKEN));
    const e = await failure(() => dead.call('getMe', {}, 2_000));
    expect(e.message.startsWith('Telegram getMe 실패: 연결 실패(')).toBe(true);
    expect(e.status).toBe(0);
    expectNoToken(e);
  });

  test('주소에 넣을 수 없는 글자가 든 토큰은 보내지 않는다', async () => {
    const bad = `bad token with spaces\n${TOKEN}`;
    const e = await failure(() => api(bad).call('getMe', {}, 2_000));
    expect(e.message).toContain('토큰 형식');
    expect(lastPath).toBeNull(); // 요청이 나가지 않았다
    expectNoToken(e);
    for (const token of ['a/b', 'a?b', 'a#b', '']) {
      await failure(() => api(token).call('getMe', {}, 2_000));
    }
    expect(lastPath).toBeNull();
  });

  test('원격 호스트의 평문 http 는 요청 전에 거부한다', async () => {
    const remote = new TelegramHttpApi(config('1', 'http://example.invalid', TOKEN));
    const e = await failure(() => remote.call('getMe', {}, 2_000));
    expect(e.message).toContain('https');
    expectNoToken(e);
  });

  test('사용자 정보가 든 주소는 요청 전에 거부하고 그 값을 싣지 않는다', async () => {
    const withUser = new TelegramHttpApi(config('1', 'https://user:pw@api.telegram.org', TOKEN));
    const e = await failure(() => withUser.call('getMe', {}, 2_000));
    expectNoToken(e);
    expect(String(e)).not.toContain('user:pw');
  });

  test('응답이 상한을 넘으면 실패, 딱 상한이면 성공', async () => {
    const ok = '{"ok":true,"result":[]}';
    const limit = new TextEncoder().encode(ok).length;
    replyBody = ok;
    const atLimit = api(TOKEN, limit);
    expect(Array.isArray(await atLimit.call('getUpdates', {}, 5_000))).toBe(true);

    replyBody = `{"ok":true,"result":"${'z'.repeat(100_000)}"}`;
    const e = await failure(() => atLimit.call('getUpdates', {}, 5_000));
    expect(e.message).toContain('응답이 너무 큽니다');
    expectNoToken(e);
  });

  test('TC-038 ③⑤: 헤더 뒤 본문이 멈추면 상한 안에 실패로 끝나고 연결을 닫는다', async () => {
    let clientGone: () => void = () => {};
    const gone = new Promise<void>((resolve) => {
      clientGone = resolve;
    });
    handler = (req) => {
      req.signal.addEventListener('abort', () => clientGone(), { once: true });
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent >= 100) {
            controller.close();
            return;
          }
          await Bun.sleep(100); // 느리게 1바이트씩 — JSON 이 끝나지 않는다
          sent++;
          controller.enqueue(new TextEncoder().encode('x'));
        },
        cancel() {
          clientGone();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const t0 = performance.now();
    const e = await failure(() => api().call('getUpdates', {}, 1_000));
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(2_500);
    expect(e.message).toBe('Telegram getUpdates 실패: 응답 본문 시간 초과');
    expectNoToken(e);
    expect(e.message).not.toContain('127.0.0.1');
    const closed = await Promise.race([gone.then(() => true), Bun.sleep(5_000).then(() => false)]);
    expect(closed).toBe(true);
  });

  test('TC-038 ④: 본문이 상한 안에 오면 결과를 돌려준다', async () => {
    replyBody = '{"ok":true,"result":{"id":3}}';
    expect(((await api().call('getMe', {}, 2_000)) as { id: number }).id).toBe(3);
  });

  test('헤더가 오지 않으면 상한에서 연결 실패(시간 초과)로 끝난다', async () => {
    handler = async () => {
      await Bun.sleep(3_000);
      return new Response('{"ok":true,"result":[]}');
    };
    const t0 = performance.now();
    const e = await failure(() => api().call('getUpdates', {}, 500));
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(e.message).toBe('Telegram getUpdates 실패: 연결 실패(TimeoutError)');
  });

  test('signal 이 켜지면 기다림을 끊고 「중단됨」으로 끝난다', async () => {
    handler = async () => {
      await Bun.sleep(3_000);
      return new Response('{"ok":true,"result":[]}');
    };
    const controller = new AbortController();
    const t0 = performance.now();
    const pending = failure(() => api().call('getUpdates', { timeout: 25 }, 35_000, controller.signal));
    await Bun.sleep(50);
    controller.abort();
    const e = await pending;
    expect(performance.now() - t0).toBeLessThan(1_500);
    expect(e.message).toBe('Telegram getUpdates 실패: 중단됨');
    expectNoToken(e);
  });

  test('오래 사는 signal 에 호출마다 건 듣기를 끝나면 뗀다', async () => {
    const controller = new AbortController();
    const added = spyOn(controller.signal, 'addEventListener');
    const removed = spyOn(controller.signal, 'removeEventListener');
    for (let i = 0; i < 3; i++) {
      await api().call('getUpdates', {}, 2_000, controller.signal);
    }
    status = 500;
    await failure(() => api().call('getUpdates', {}, 2_000, controller.signal));
    expect(added).toHaveBeenCalledTimes(4);
    expect(removed).toHaveBeenCalledTimes(4);
  });

  test('이미 켜진 signal 이면 요청하지 않는다', async () => {
    const controller = new AbortController();
    controller.abort();
    const e = await failure(() => api().call('getMe', {}, 2_000, controller.signal));
    expect(e.message).toBe('Telegram getMe 실패: 중단됨');
    expect(lastPath).toBeNull();
  });
});
