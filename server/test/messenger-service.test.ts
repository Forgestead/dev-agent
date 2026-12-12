import { afterEach, describe, expect, test } from 'bun:test';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import {
  describe as describeError,
  MessengerService,
  NOTICE_ISSUE,
  NOTICE_RESEARCH,
  NOTICE_SYSTEM,
  NOTICES,
  NOTIFY_OFF_KEY,
} from '../src/messenger/messenger-service.ts';
import { type MessengerPort, NO_MESSENGER_PORT } from '../src/messenger/port.ts';
import { Settings } from '../src/setting/settings.ts';
import { FakeMessengerPort } from './support/messenger-harness.ts';

/**
 * 메신저 서비스(Java `MessengerServiceTest` + `SettingServiceNotifyTest`): 포트가 자기 대화 하나만 다루고, 알림 유형 켜고 끄기가
 * 코어에서 적용되는지 — 가짜 포트와 메모리 DB 의 설정으로 확인한다. 알림 끄기 저장은 Java 에서 `SettingService` 에 있었고 TS 에서는
 * `MessengerService.setNotify`·`notifyOff` 로 옮겨 왔다.
 */

const databases: AppDatabase[] = [];
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

function setup<P extends MessengerPort>(port: P) {
  const d = openMemoryDatabase();
  databases.push(d);
  const settings = new Settings(d.db);
  return { port, settings, svc: new MessengerService(port, settings) };
}

describe('메신저 서비스', () => {
  test('자기 대화로만 보낸다', async () => {
    const { port, svc } = setup(new FakeMessengerPort());
    await svc.sendToSelf('hi');
    expect(port.sent).toEqual(['hi']);
  });

  test('플랫폼 알림은 유형별로 끌 수 있다(TC-011)', async () => {
    const { port, settings, svc } = setup(new FakeMessengerPort());
    settings.set(NOTIFY_OFF_KEY, NOTICE_RESEARCH);

    expect(await svc.notifySelf(NOTICE_RESEARCH, '[질의] 완료')).toBe(false);
    expect(await svc.notifySelf(NOTICE_ISSUE, '[이슈] 확인')).toBe(true);
    await svc.sendToSelf('[이슈] 명령의 답은 항상'); // 알림이 아닌 전송은 설정과 무관
    expect(port.sent).toEqual(['[이슈] 확인', '[이슈] 명령의 답은 항상']);
    expect(svc.notifyOn(NOTICE_SYSTEM)).toBe(true);
  });

  test('알림 유형은 이슈·리서치·작업 공간·시스템(순서대로)', () => {
    expect([...NOTICES.keys()]).toEqual(['issue', 'research', 'workspace', 'system']);
  });
});

describe('알림 끄기 저장(Java SettingServiceNotifyTest)', () => {
  test('저장된 값은 그대로 읽는다(없어진 유형 포함)', () => {
    const { settings, svc } = setup(new FakeMessengerPort());
    settings.set(NOTIFY_OFF_KEY, 'summary,mention,research');

    expect(svc.notifyOff()).toEqual(new Set(['summary', 'mention', 'research']));
    expect(svc.notifyOn(NOTICE_RESEARCH)).toBe(false);
    expect(svc.notifyOn(NOTICE_ISSUE)).toBe(true);
  });

  test('저장할 때 없어진 유형(summary·mention)은 버린다', () => {
    const { settings, svc } = setup(new FakeMessengerPort());
    settings.set(NOTIFY_OFF_KEY, 'summary,issue');

    svc.setNotify('system', false);

    expect(settings.get(NOTIFY_OFF_KEY)).toBe('issue,system');
  });

  test('아무것도 저장돼 있지 않으면 전부 켜짐', () => {
    const { svc } = setup(new FakeMessengerPort());
    expect(svc.notifyOff()).toEqual(new Set());
    for (const kind of NOTICES.keys()) {
      expect(svc.notifyOn(kind)).toBe(true);
    }
  });

  test('켜면 목록에서 빠지고, 빈칸·쉼표만 있는 값은 빈 목록으로 읽는다', () => {
    const { settings, svc } = setup(new FakeMessengerPort());
    settings.set(NOTIFY_OFF_KEY, ' research , ,issue ');
    expect(svc.notifyOff()).toEqual(new Set(['research', 'issue']));

    svc.setNotify('research', true);

    expect(settings.get(NOTIFY_OFF_KEY)).toBe('issue');
    expect(svc.notifyOn(NOTICE_RESEARCH)).toBe(true);
  });
});

describe('수신 커서·상태·연결 시험', () => {
  test('커서 키는 어댑터별이다', () => {
    const { settings, svc } = setup(new FakeMessengerPort());
    expect(svc.cursorKey()).toBe('messenger_cursor.fake');
    expect(svc.loadCursor()).toBeNull();

    svc.saveCursor('42');

    expect(settings.get('messenger_cursor.fake')).toBe('42');
    expect(svc.loadCursor()).toBe('42');
  });

  test('health 는 어댑터 상태에 수신 루프 상태를 덧붙이고, 최근 호출이 실패면 down', async () => {
    const port = new FakeMessengerPort();
    const clock = { now: 1_000_000 }; // 성공·실패의 앞뒤는 밀리초 시각으로 가린다 — 같은 밀리초면 실패로 본다(Java CallStats 와 같다)
    const svc = new MessengerService(port, setup(port).settings, () => clock.now);
    expect(svc.health().details.receiver).toBeUndefined(); // 루프 상태가 없으면 표시하지 않는다
    expect(svc.health().details.adapter).toBe('fake');

    svc.setReceiverState('running');
    expect(svc.health()).toMatchObject({ provider: 'fake', status: 'ok', details: { receiver: 'running', adapter: 'fake' } });

    port.receive = () => {
      throw new Error('네트워크');
    };
    await expect(svc.receiveSelf(null, 10)).rejects.toThrow('네트워크');
    expect(svc.health().status).toBe('down');

    port.receive = null;
    clock.now += 1;
    await svc.receiveSelf(null, 10);
    expect(svc.health().status).toBe('ok');
  });

  test('연결 시험: 메신저가 없으면 거부, 있으면 자기 대화로 한 줄', async () => {
    const none = setup(NO_MESSENGER_PORT);
    expect(none.svc.connected).toBe(false);
    expect(await none.svc.selfTest('시험')).toMatchObject({ ok: false, elapsedMs: 0 });

    const { port, svc } = setup(new FakeMessengerPort());
    expect(svc.connected).toBe(true);
    const r = await svc.selfTest('시험');
    expect(r.ok).toBe(true);
    expect(r.message).toBe('자기방으로 테스트 메시지를 보냈습니다');
    expect(port.sent).toEqual(['시험']);
  });

  test('버튼 줄이 비면 버튼 없는 글로 보낸다', async () => {
    const { port, svc } = setup(new FakeMessengerPort());
    await svc.sendWithChoices('글만', []);
    await svc.sendWithChoices('버튼', [[{ id: 'a'.repeat(16), label: '진행' }]]);
    expect(port.sent).toEqual(['글만']);
    expect(port.choiceSends.map((s) => s.text)).toEqual(['버튼']);
  });

  test('오류 설명은 이름만(어댑터 예외 글에는 토큰이 든 주소가 있을 수 있다)', () => {
    expect(describeError(new TypeError('https://api.example/bot123456:SECRET/getUpdates'))).toBe('TypeError');
    expect(describeError('bot123:SECRET')).toBe('string');
  });
});

describe('메신저 없음 어댑터', () => {
  test('받을 것도 보낼 곳도 없다 — 커서는 그대로, 전송은 버린다, 버튼 없음', async () => {
    expect(NO_MESSENGER_PORT.provider).toBe('none');
    expect(NO_MESSENGER_PORT.health().status).toBe('warn');
    expect(await NO_MESSENGER_PORT.receiveSelf('7', 10)).toEqual({ messages: [], nextCursor: '7' });
    await NO_MESSENGER_PORT.sendSelf('버려짐');
    expect(NO_MESSENGER_PORT.supportsChoices()).toBe(false);
  });
});
