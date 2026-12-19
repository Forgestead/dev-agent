import { Params } from '@forgestead/agent-core/http/params.ts';
import type { Hono } from 'hono';

import type { ActionResult, MessengerNotify } from '../api/common.ts';
import { type MessengerService, NOTICE_HINTS, NOTICES } from '../messenger/messenger-service.ts';

/** 메신저 탭 「메신저 알림」 카드 API. 경로·응답은 Java `AdminController` 의 이 부분과 같다. 바꾼 값은 다음 알림부터 적용된다. */
export function messengerRoutes(messenger: Pick<MessengerService, 'connected' | 'notifyOn' | 'setNotify'>): (app: Hono) => void {
  return (app) => {
    /** 플랫폼이 자기 대화로 보내는 알림의 유형별 켜짐 상태. */
    app.get('/api/messenger-notify', (c) =>
      c.json({
        connected: messenger.connected,
        kinds: [...NOTICES].map(([key, label]) => ({ key, label, hint: NOTICE_HINTS.get(key) ?? '', on: messenger.notifyOn(key) })),
      } satisfies MessengerNotify),
    );

    /** 알림 유형 하나를 켜거나 끈다(재시작 불필요). */
    app.post('/api/messenger-notify', async (c) => {
      const params = await Params.of(c.req.raw);
      const key = params.required('key');
      const on = params.requiredBool('on');
      const label = NOTICES.get(key);
      if (label === undefined) {
        return c.json({ ok: false, result: `알 수 없는 알림 유형: ${key}` } satisfies ActionResult);
      }
      messenger.setNotify(key, on);
      return c.json({
        ok: true,
        result: `메신저 알림 「${label}」 ${on ? '켬' : '끔 — 화면(알림함·각 탭)에서만 확인합니다'}`,
      } satisfies ActionResult);
    });
  };
}
