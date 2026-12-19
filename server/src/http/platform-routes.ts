import { Params } from '@forgestead/agent-core/http/params.ts';
import type { PortHealth, TestResult } from '@forgestead/agent-core/platform/port-health.ts';
import type { Hono } from 'hono';

import type { CodingAgent } from '../agent/coding-agent.ts';
import type { PlatformInfo, PortEntry } from '../api/platform.ts';
import type { AgentModels } from '../setting/agent-settings.ts';

/** 연동 카드가 보는 메신저 쪽(조립에서는 `MessengerService`). */
export interface MessengerStatus {
  readonly provider: string;
  health(): PortHealth;
  /** 자기 대화로 시험 글을 보낸다. */
  selfTest(text: string): Promise<TestResult>;
}

/** 메신저 없음(Java `NoMessengerAdapter` 와 같은 글) — 시험용. 조립은 `MessengerService` 를 넘긴다. */
export const NO_MESSENGER_STATUS: MessengerStatus = {
  provider: 'none',
  health: () => ({
    provider: 'none',
    status: 'warn',
    summary: '메신저 미연결 — 알림·확인은 화면에서만. PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 넣으면 연결',
    details: {},
  }),
  selfTest: () =>
    Promise.resolve({
      ok: false,
      message: '메신저가 연결돼 있지 않습니다(PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 지정)',
      elapsedMs: 0,
    }),
};

export interface PlatformRoutesDeps {
  readonly messenger: MessengerStatus;
  readonly agent: Pick<CodingAgent, 'provider' | 'health' | 'selfTest'>;
  readonly models: () => AgentModels;
  readonly now?: () => Date;
}

function entry(port: string, label: string, role: string, envKey: string | null, h: PortHealth, testHint: string): PortEntry {
  return { port, label, role, envKey, provider: h.provider, status: h.status, summary: h.summary, details: h.details, testHint };
}

/** 시험 글의 시각(이 PC 의 시간대 — Java 는 Asia/Seoul 고정이었다). */
function stamp(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

/**
 * 설정 탭 「시스템」 구획의 「연동」 카드: 포트 구현체의 상태와 연결 시험. 경로·응답은 Java `PlatformController` 와 같다.
 * 상태 조회는 각 포트의 `health()`(즉시 응답)만 모으고, 실제 호출은 시험 버튼을 눌렀을 때만 한다. 구현체 전환은 화면에서 하지 않는다
 * (`.env` 의 `PLATFORM_*` + 재시작).
 */
export function platformRoutes(d: PlatformRoutesDeps): (app: Hono) => void {
  return (app) => {
    app.get('/api/platform', (c) => {
      const m = d.models();
      const ag = d.agent.health();
      const agentHealth: PortHealth = {
        ...ag,
        details: {
          ...ag.details,
          models: `기획 ${m.designModel}/${m.designEffort} · 개발 ${m.devModel}/${m.devEffort} · 테스트 ${m.verifyModel}/${m.verifyEffort}`,
        },
      };
      return c.json({
        ports: [
          entry(
            'messenger',
            '메신저',
            '자기 대화 수신 · 알림·답 전송',
            'PLATFORM_MESSENGER',
            d.messenger.health(),
            '자기방에 테스트 메시지 전송',
          ),
          entry('agent', '코딩 에이전트', '이슈 분석 · 수정 · 검증, 질의', null, agentHealth, 'CLI 실행 확인(토큰 없음)'),
        ],
        // 예전 형식(이름만)도 유지
        messenger: d.messenger.provider,
        codingAgent: d.agent.provider,
      } satisfies PlatformInfo);
    });

    /** 연결 시험. port = messenger | agent */
    app.post('/api/platform/test', async (c) => {
      const port = (await Params.of(c.req.raw)).required('port');
      let r: TestResult;
      if (port === 'messenger') {
        r = await d.messenger.selfTest(`[봇] 연동 테스트 — ${stamp(d.now?.() ?? new Date())}`);
      } else if (port === 'agent') {
        r = await d.agent.selfTest();
      } else {
        r = { ok: false, message: `알 수 없는 포트: ${port}`, elapsedMs: 0 };
      }
      return c.json({ ok: r.ok, message: r.message, elapsedMs: r.elapsedMs } satisfies TestResult);
    });
  };
}
