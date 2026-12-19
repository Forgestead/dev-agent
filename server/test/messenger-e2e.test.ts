import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen, type Listener } from '@forgestead/agent-core/http/listen.ts';
import { afterEach, describe, expect, test } from 'bun:test';

import { createServices, type Services } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { Settings } from '../src/setting/settings.ts';

/**
 * 메신저 왕복(통합): 실제 기동 조립 + 실제 Telegram HTTP 어댑터 + 수신 루프 + 명령 라우터를, 이 시험이 띄우는 가짜 Bot API 서버로 돌린다.
 * 실제 Telegram 도, Claude 도 부르지 않는다(토큰 없음 — CI 에서 돈다).
 */

const TOKEN = '111111:FAKE-token-for-tests';
const CHAT = 4242;
const ME = 55;

interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** 가짜 Bot API: 넣어 둔 update 를 getUpdates 로 주고, 봇이 부른 것을 기록한다. 기다리는 getUpdates 는 짧게(0.2초) 기다린다. */
class FakeBotApi {
  readonly calls: Sent[] = [];
  readonly #updates: Record<string, unknown>[] = [];
  #nextId = 1;
  #messageId = 1000;
  readonly listener: Listener;

  constructor() {
    this.listener = listen(0);
    this.listener.serve(async (req) => {
      const url = new URL(req.url);
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
      if (m === null || m[1] !== TOKEN) {
        return Response.json({ ok: false, error_code: 404, description: 'Not Found' }, { status: 404 });
      }
      const method = m[2]!;
      const params = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
      this.calls.push({ method, params });
      return Response.json({ ok: true, result: await this.#result(method, params) });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.listener.port}`;
  }

  /** 사용자가 자기 대화(또는 다른 대화)에 글을 보냈다. */
  say(text: string, chat = CHAT): void {
    const id = this.#nextId++;
    this.#updates.push({
      update_id: id,
      message: {
        message_id: id * 10,
        date: 1_700_000_000,
        from: { id: ME, is_bot: false, first_name: 'Kim' },
        chat: { id: chat, type: 'private' },
        text,
      },
    });
  }

  sent(): string[] {
    return this.calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.params.text));
  }

  async #result(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'getMe':
        return { id: 9000, is_bot: true, first_name: 'Dev Agent', username: 'dev_agent_bot' };
      case 'getUpdates': {
        const offset = typeof params.offset === 'number' ? params.offset : 0;
        const pick = () => this.#updates.filter((u) => (u.update_id as number) >= offset);
        if (pick().length === 0 && Number(params.timeout ?? 0) > 0) {
          await Bun.sleep(200);
        }
        return pick();
      }
      case 'sendMessage':
        return { message_id: this.#messageId++, date: 1_700_000_000, chat: { id: CHAT, type: 'private' }, text: params.text };
      default:
        return true;
    }
  }
}

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`기다림 초과: ${what}`);
    }
    await Bun.sleep(20);
  }
}

let fake: FakeBotApi;
let services: Services;
let database: AppDatabase;
let home: string;

afterEach(async () => {
  await services?.stop();
  await fake?.listener.server.stop(true);
  database?.close();
  rmSync(home, { recursive: true, force: true });
});

function start(): { handler: Handler; base: string } {
  fake = new FakeBotApi();
  home = mkdtempSync(join(tmpdir(), 'messenger-e2e-'));
  database = openMemoryDatabase();
  const env = {
    PLATFORM_MESSENGER: 'telegram',
    TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_CHAT_ID: String(CHAT),
    TELEGRAM_API_URL: fake.url,
    ISSUE_ENABLED: 'false',
    // 시험의 조립은 다른 플랫폼에 알리지도 찾지도 않는다
    FORGESTEAD_PEERS: 'off',
  };
  const config = { ...loadConfig(env, new Map(), home), port: 18_777 };
  services = createServices(config, database);
  const handler = createHandler(config, { status: services.status, routes: services.routes });
  return { handler, base: `http://127.0.0.1:${config.port}` };
}

describe('메신저 왕복(가짜 Bot API)', () => {
  test('자기 대화의 글을 받아 명령으로 답하고, 다른 대화의 글은 버리며, 커서를 저장한다', async () => {
    const { handler, base } = start();
    await services.start();
    // 연결: 봇 확인과 자기 대화에만 `/` 메뉴 등록
    await until(() => fake.calls.some((c) => c.method === 'setMyCommands'), '메뉴 등록');
    expect(fake.calls.find((c) => c.method === 'setMyCommands')!.params.scope).toEqual({ type: 'chat', chat_id: CHAT });
    // 처음 시작은 쌓인 글을 건너뛴다 → 그 뒤에 보낸 글부터 받는다
    await until(() => fake.calls.filter((c) => c.method === 'getUpdates').length >= 2, '첫 수신');

    fake.say('안녕하세요'); // 확인 대기가 없으니 명령 안내
    fake.say('작업 목록');
    fake.say('이슈 상태');
    fake.say('다른 대화의 글', 9999);
    // 기동 끝에 시작 알림(시스템 알림 — Java onReady)
    await until(() => fake.sent().some((t) => t.startsWith('[봇] 시작됨 — ')), '시작 알림');
    const replies = () => fake.sent().filter((t) => !t.startsWith('[봇] 시작됨'));
    await until(() => replies().length >= 3, '세 답');
    const sent = replies();
    expect(sent[0]).toStartWith('[안내] 쓸 수 있는 명령입니다.');
    expect(sent[1]).toStartWith('[작업] ');
    expect(sent[2]).toStartWith('[이슈] ');
    await Bun.sleep(300);
    expect(replies()).toHaveLength(3); // 다른 대화의 글에는 답하지 않는다
    expect(new Settings(database.db).get('messenger_cursor.telegram')).not.toBeNull();

    // 화면: 메신저 탭과 연동 카드
    const notify = (await (await handler(new Request(`${base}/api/messenger-notify`))).json()) as {
      connected: boolean;
      kinds: { key: string; on: boolean }[];
    };
    expect(notify.connected).toBe(true);
    expect(notify.kinds.map((k) => k.key)).toEqual(['issue', 'research', 'workspace', 'system']);
    const platform = (await (await handler(new Request(`${base}/api/platform`))).json()) as {
      ports: { port: string; provider: string; details: Record<string, unknown> }[];
    };
    expect(platform.ports[0]).toMatchObject({ port: 'messenger', provider: 'telegram' });
    expect(platform.ports[0]!.details.receiver).toBe('running');
    expect(JSON.stringify(platform)).not.toContain(TOKEN.split(':')[1]!); // 토큰은 화면 응답에 없다
    const test = await handler(
      new Request(`${base}/api/platform/test`, {
        method: 'POST',
        body: new URLSearchParams({ port: 'messenger' }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    );
    expect(await test.json()).toMatchObject({ ok: true, message: '자기방으로 테스트 메시지를 보냈습니다' });
    expect(fake.sent().at(-1)).toStartWith('[봇] 연동 테스트 — ');
  }, 30_000);

  test('--check 처럼 메신저를 끄고 띄우면 받지도 보내지도 않는다(알림함에는 시작을 남긴다)', async () => {
    const { handler, base } = start();
    await services.start({ messenger: false });
    await Bun.sleep(300);
    expect(fake.calls.filter((c) => c.method === 'getUpdates' || c.method === 'sendMessage')).toEqual([]);
    const notices = (await (await handler(new Request(`${base}/api/notifications`))).json()) as { items: { title: string }[] };
    expect(notices.items.map((n) => n.title)).toContain('Dev Agent 시작됨');
  }, 30_000);

  test('멈추면 기다리던 수신을 깨우고 끝난다', async () => {
    start();
    await services.start();
    await until(() => fake.calls.filter((c) => c.method === 'getUpdates').length >= 2, '첫 수신');
    const t0 = Date.now();
    await services.stop();
    expect(Date.now() - t0).toBeLessThan(5000);
    const status = (await (
      await createHandler(loadConfig({}, new Map(), home), { routes: services.routes })(new Request('http://127.0.0.1:8777/api/platform'))
    ).json()) as {
      ports: { details: Record<string, unknown> }[];
    };
    expect(status.ports[0]!.details.receiver).toBe('stopped');
  }, 30_000);
});
