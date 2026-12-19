import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { createHandler } from '../src/http/app.ts';
import { EXIT_DELAY_MS, EXIT_RESTART, systemRoutes } from '../src/http/system-routes.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

function setup(supervised: boolean, busy = 0) {
  const exits: number[] = [];
  const handler = createHandler(config, {
    routes: [systemRoutes({ supervised, busy: () => busy, exit: (code) => void exits.push(code) })],
  });
  const post = async (path: string, form: Record<string, string> = {}) => {
    const res = await handler(
      new Request(BASE + path, {
        method: 'POST',
        body: new URLSearchParams(form),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    );
    return (await res.json()) as { ok: boolean; result: string };
  };
  return { exits, post };
}

describe('재시작·종료 API(Java SystemController 와 같은 글)', () => {
  test('감시자 없이 실행 중이면 재시작을 거부한다(종료는 된다)', async () => {
    const s = setup(false);
    expect(await s.post('/api/system/restart')).toEqual({
      ok: false,
      result: '감시자 없이 실행 중이라 다시 띄울 수 없습니다. 직접 종료 후 시작하세요.',
    });
    expect(await s.post('/api/system/shutdown')).toEqual({ ok: true, result: '종료합니다.' });
    await Bun.sleep(EXIT_DELAY_MS + 100);
    expect(s.exits).toEqual([0]);
  });

  test('작업 중인 세션이 있으면 거부하고, force 면 강행한다(응답 뒤에 종료 코드 10)', async () => {
    const s = setup(true, 2);
    expect(await s.post('/api/system/restart')).toEqual({ ok: false, result: '작업 중인 세션이 2건 있습니다. 끝난 뒤 다시 시도하세요.' });
    expect(await s.post('/api/system/restart', { force: 'true' })).toEqual({
      ok: true,
      result: '재시작합니다. 10초쯤 뒤 화면이 다시 연결됩니다.',
    });
    expect(s.exits).toEqual([]); // 응답이 나간 뒤에 끝낸다
    await Bun.sleep(EXIT_DELAY_MS + 100);
    expect(s.exits).toEqual([EXIT_RESTART]);
  });

  test('연타해도 종료는 한 번만 시작한다', async () => {
    const s = setup(true);
    expect((await s.post('/api/system/restart')).result).toBe('재시작합니다. 10초쯤 뒤 화면이 다시 연결됩니다.');
    expect(await s.post('/api/system/restart')).toEqual({ ok: true, result: '이미 종료 중입니다.' });
    expect(await s.post('/api/system/shutdown')).toEqual({ ok: true, result: '이미 종료 중입니다.' });
    await Bun.sleep(EXIT_DELAY_MS + 100);
    expect(s.exits).toEqual([EXIT_RESTART]);
  });
});
