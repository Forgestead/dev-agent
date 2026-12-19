import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { createHandler } from '../src/http/app.ts';
import { type MessengerStatus, NO_MESSENGER_STATUS, platformRoutes } from '../src/http/platform-routes.ts';
import { FakeAgent } from './support/issue-harness.ts';

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;
const models = () => ({
  designModel: 'opus',
  designEffort: 'high',
  devModel: 'sonnet',
  devEffort: 'medium',
  verifyModel: 'haiku',
  verifyEffort: 'low',
  reviewModel: 'haiku',
  reviewEffort: 'low',
});

function handler(messenger: MessengerStatus = NO_MESSENGER_STATUS) {
  const agent = new FakeAgent();
  return createHandler(config, { routes: [platformRoutes({ messenger, agent, models, now: () => new Date(2026, 11, 4, 9, 5, 7) })] });
}

async function post(h: ReturnType<typeof handler>, form: Record<string, string>) {
  const res = await h(
    new Request(`${BASE}/api/platform/test`, {
      method: 'POST',
      body: new URLSearchParams(form),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

describe('연동 카드 API', () => {
  test('포트별 상태(Java PlatformController 와 같은 키), 코딩 에이전트에는 단계별 모델', async () => {
    const res = await handler()(new Request(`${BASE}/api/platform`));
    expect(await res.json()).toEqual({
      ports: [
        {
          port: 'messenger',
          label: '메신저',
          role: '자기 대화 수신 · 알림·답 전송',
          envKey: 'PLATFORM_MESSENGER',
          provider: 'none',
          status: 'warn',
          summary:
            '메신저 미연결 — 알림·확인은 화면에서만. PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 넣으면 연결',
          details: {},
          testHint: '자기방에 테스트 메시지 전송',
        },
        {
          port: 'agent',
          label: '코딩 에이전트',
          role: '이슈 분석 · 수정 · 검증, 질의',
          envKey: null, // 고를 구현체가 하나뿐 — 읽지 않는 PLATFORM_CODING_AGENT 를 안내하지 않는다
          provider: 'fake',
          status: 'ok',
          summary: '',
          details: { models: '기획 opus/high · 개발 sonnet/medium · 테스트 haiku/low' },
          testHint: 'CLI 실행 확인(토큰 없음)',
        },
      ],
      messenger: 'none',
      codingAgent: 'fake',
    });
  });

  test('연결 시험: 메신저 없음은 연결하라는 안내, 코딩 에이전트는 엔진의 selfTest, 모르는 포트', async () => {
    const h = handler();
    expect((await post(h, { port: 'messenger' })).body).toEqual({
      ok: false,
      message: '메신저가 연결돼 있지 않습니다(PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 지정)',
      elapsedMs: 0,
    });
    expect((await post(h, { port: 'agent' })).body).toEqual({ ok: true, message: '', elapsedMs: 0 });
    expect((await post(h, { port: 'db' })).body).toEqual({ ok: false, message: '알 수 없는 포트: db', elapsedMs: 0 });
    expect((await post(h, {})).status).toBe(400);
  });

  test('메신저 시험 글에는 이 PC 의 시각을 단다', async () => {
    const sent: string[] = [];
    const messenger: MessengerStatus = {
      provider: 'telegram',
      health: () => ({ provider: 'telegram', status: 'ok', summary: '연결됨', details: {} }),
      selfTest: async (text) => (sent.push(text), { ok: true, message: '자기방으로 테스트 메시지를 보냈습니다', elapsedMs: 12 }),
    };
    expect((await post(handler(messenger), { port: 'messenger' })).body).toEqual({
      ok: true,
      message: '자기방으로 테스트 메시지를 보냈습니다',
      elapsedMs: 12,
    });
    expect(sent).toEqual(['[봇] 연동 테스트 — 2026-12-04 09:05:07']);
  });
});
