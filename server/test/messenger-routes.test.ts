import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { messengerRoutes } from '../src/http/messenger-routes.ts';
import { MessengerService, NOTIFY_OFF_KEY } from '../src/messenger/messenger-service.ts';
import { type MessengerPort, NO_MESSENGER_PORT } from '../src/messenger/port.ts';
import { Settings } from '../src/setting/settings.ts';
import { FakeMessengerPort } from './support/messenger-harness.ts';

/**
 * 메신저 탭 「메신저 알림」 카드 API(`/api/messenger-notify`). Java 에는 이 부분의 시험이 없어 Java `AdminController` 의 응답을
 * 기준으로 새로 썼다.
 */

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

let db: AppDatabase | null = null;
afterEach(() => {
  db?.close();
  db = null;
});

function setup(port: MessengerPort = new FakeMessengerPort()): { handler: Handler; settings: Settings } {
  db = openMemoryDatabase();
  const settings = new Settings(db.db);
  return { handler: createHandler(config, { routes: [messengerRoutes(new MessengerService(port, settings))] }), settings };
}

async function get(handler: Handler): Promise<any> {
  return (await handler(new Request(`${BASE}/api/messenger-notify`))).json();
}

async function post(handler: Handler, form: Record<string, string>): Promise<{ status: number; body: any }> {
  const res = await handler(
    new Request(`${BASE}/api/messenger-notify`, {
      method: 'POST',
      body: new URLSearchParams(form).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }),
  );
  return { status: res.status, body: await res.json() };
}

describe('메신저 알림 API', () => {
  test('유형별 켜짐 상태를 화면 이름·설명과 함께 순서대로 준다', async () => {
    const { handler, settings } = setup();
    settings.set(NOTIFY_OFF_KEY, 'research,summary');

    const body = await get(handler);

    expect(body.connected).toBe(true);
    expect(body.kinds.map((k: any) => [k.key, k.label, k.on])).toEqual([
      ['issue', '이슈 에이전트', true],
      ['research', '리서치', false],
      ['workspace', '작업 공간', true],
      ['system', '시스템(시작·오류)', true],
    ]);
    expect(body.kinds[0].hint).toBe('설계·리뷰 확인 요청, 진행·완료·한도 안내. 끄면 확인은 에이전트 화면과 알림함에서 합니다.');
  });

  test('메신저가 없어도 설정은 보여 준다(connected=false)', async () => {
    const { handler } = setup(NO_MESSENGER_PORT);
    const body = await get(handler);
    expect(body.connected).toBe(false);
    expect(body.kinds).toHaveLength(4);
  });

  test('끄고 켜기 — 결과 문구, 저장된 값', async () => {
    const { handler, settings } = setup();

    expect(await post(handler, { key: 'research', on: 'false' })).toEqual({
      status: 200,
      body: { ok: true, result: '메신저 알림 「리서치」 끔 — 화면(알림함·각 탭)에서만 확인합니다' },
    });
    expect(settings.get(NOTIFY_OFF_KEY)).toBe('research');
    expect((await get(handler)).kinds[1].on).toBe(false);

    expect((await post(handler, { key: 'research', on: 'true' })).body).toEqual({ ok: true, result: '메신저 알림 「리서치」 켬' });
    expect(settings.get(NOTIFY_OFF_KEY)).toBe('');
  });

  test('모르는 유형은 거부한다(저장하지 않는다)', async () => {
    const { handler, settings } = setup();
    expect((await post(handler, { key: 'summary', on: 'false' })).body).toEqual({ ok: false, result: '알 수 없는 알림 유형: summary' });
    expect(settings.get(NOTIFY_OFF_KEY)).toBeNull();
  });

  test('on 이 없거나 참·거짓이 아니면 400(Java @RequestParam boolean)', async () => {
    const { handler } = setup();
    expect((await post(handler, { key: 'issue' })).status).toBe(400);
    expect((await post(handler, { key: 'issue', on: '' })).status).toBe(400);
    expect((await post(handler, { key: 'issue', on: 'maybe' })).status).toBe(400);
    expect((await post(handler, { on: 'true' })).status).toBe(400);
  });
});
