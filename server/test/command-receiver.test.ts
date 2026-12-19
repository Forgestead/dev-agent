import { afterEach, describe, expect, test } from 'bun:test';

import { MessengerReceiver } from '../src/command/receiver.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { botSetting } from '../src/db/schema.ts';
import { MessengerService } from '../src/messenger/messenger-service.ts';
import type { IncomingMessage } from '../src/messenger/port.ts';
import { Settings } from '../src/setting/settings.ts';
import { captureLogs, FakeMessengerPort, incoming } from './support/messenger-harness.ts';

/**
 * 수신 루프(Java `MessengerReceiverTest`, TC-011 재수신): 커서를 저장하고 그 뒤부터만 받는다 — 같은 글을 두 번 처리하지 않는다
 * (재시작 포함, 글 단위). 루프가 예외·어댑터의 즉시 응답에도 살아 있고 멈출 수 있는지.
 *
 * Java 와 다른 점(옮기면서 바꾼 것)
 * - 스레드 대신 Promise 루프다. `threadAlive()` 는 없어서 「멈춘 뒤 더 받지 않는다」로 본다.
 * - 「첫 글 처리 중 프로세스가 죽는다」(Java: 라우터가 OutOfMemoryError 를 던져 pollOnce 밖으로 샌다)는 TS 에서 모든 오류를 글 단위로
 *   잡으므로, 라우터가 끝나지 않는 것(그 사이 프로세스가 죽은 셈)으로 흉내 낸다.
 * - 「처리 중 stop」: Java 는 루프 없이 부른 pollOnce 도 stop() 으로 멈췄다(필드 하나). TS 의 pollOnce 는 신호를 인자로 받으므로
 *   ① 신호를 직접 넘겨 끊는 것과 ② 루프를 돌리다 stop() 하는 것 둘로 옮겼다.
 * - 루프 시험의 최소 간격은 0 이 아니라 5ms 다: 바로 답하는 가짜 어댑터와 쉬지 않는 루프는 마이크로태스크만으로 돌아 이벤트 루프
 *   (타이머)를 막는다(Java 는 자기 스레드만 바쁘다). 실제 최소 간격은 1초.
 * - uncaught handler 시험은 루프 자체를 끝내는 것(쉬기가 실패)으로 옮겼다.
 */

const WAIT_MS = 10;
const LOOP_GAP_MS = 5;
const CURSOR_KEY = 'messenger_cursor.fake';

const databases: AppDatabase[] = [];
const started: MessengerReceiver[] = [];
afterEach(async () => {
  for (const r of started.splice(0)) {
    await r.stop();
  }
  for (const d of databases.splice(0)) {
    d.close();
  }
});

/** 조건이 참이 될 때까지 기다린다(상한 3초). */
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error('기다리던 일이 일어나지 않았습니다');
    }
    await Bun.sleep(2);
  }
}

function rig(port = new FakeMessengerPort()) {
  const d = openMemoryDatabase();
  databases.push(d);
  const settings = new Settings(d.db);
  const messenger = new MessengerService(port, settings);
  const routed: string[] = [];
  const notices: unknown[][] = [];
  const sleeps: number[] = [];
  const r = {
    port,
    db: d,
    settings,
    messenger,
    routed,
    notices,
    sleeps,
    /** 라우터가 글을 받은 뒤 할 일(던지기·멈추기·끝나지 않기 흉내). */
    onRoute: null as ((body: string) => unknown) | null,
    /** 쉬기(기본: 요청한 시간만 기록하고 1ms 만 쉰다). */
    sleep: async (ms: number, _signal: AbortSignal) => {
      sleeps.push(ms);
      await Bun.sleep(1);
    },
    /** 새 수신 루프 — `svc` 를 주면 그 서비스로(재시작 흉내: 같은 설정, 새 인스턴스). */
    receiver(minGapMs = LOOP_GAP_MS, svc: MessengerService = messenger): MessengerReceiver {
      return new MessengerReceiver({
        messenger: svc,
        route: async (body) => {
          routed.push(body);
          await r.onRoute?.(body);
        },
        notifications: { add: (...args: unknown[]) => notices.push(args) },
        timing: { longPollMs: WAIT_MS, minGapMs },
        sleep: (ms, signal) => r.sleep(ms, signal),
      });
    },
    /** 루프를 띄운다(끝날 때 멈춘다). */
    start(minGapMs = LOOP_GAP_MS): MessengerReceiver {
      const receiver = r.receiver(minGapMs);
      receiver.start();
      started.push(receiver);
      return receiver;
    },
  };
  return r;
}

// ---- pollOnce: 커서

describe('한 번 받기: 커서', () => {
  test('새 글을 차례로 라우터에 넘기고 커서를 저장한다', async () => {
    const t = rig();
    t.port.userSays('이슈 스캔', '진행');

    const handled = await t.receiver().pollOnce(WAIT_MS);

    expect(handled).toBe(2);
    expect(t.routed).toEqual(['이슈 스캔', '진행']);
    expect(t.settings.get(CURSOR_KEY)).toBe('2');
  });

  test('커서 키는 어댑터별이다', async () => {
    const t = rig();
    t.port.userSays('x');
    await t.receiver().pollOnce(WAIT_MS);
    expect(
      t.db.db
        .select()
        .from(botSetting)
        .all()
        .map((row) => row.key),
    ).toEqual([CURSOR_KEY]);
  });

  test('같은 커서로 다시 받으면 처리하지 않는다', async () => {
    const t = rig();
    t.port.userSays('이슈 스캔');
    const r = t.receiver();

    await r.pollOnce(WAIT_MS);
    const again = await r.pollOnce(WAIT_MS);

    expect(again).toBe(0);
    expect(t.routed).toEqual(['이슈 스캔']);
  });

  test('재시작해도 커서가 남아 같은 글을 두 번 처리하지 않는다', async () => {
    const t = rig();
    t.port.userSays('이슈 스캔');
    await t.receiver().pollOnce(WAIT_MS);

    const afterRestart = t.receiver(LOOP_GAP_MS, new MessengerService(t.port, t.settings)); // 새 인스턴스, 같은 bot_setting
    t.port.userSays('질문 batch: x');
    await afterRestart.pollOnce(WAIT_MS);

    expect(t.routed).toEqual(['이슈 스캔', '질문 batch: x']);
  });

  test('커서가 앞으로 가지 않은 재수신은 무시한다', async () => {
    const t = rig();
    t.settings.set(CURSOR_KEY, '5');
    t.port.receive = () => ({ messages: [{ message: incoming('5', '이슈 스캔'), cursorAfter: '5' }], nextCursor: '5' });

    expect(await t.receiver().pollOnce(WAIT_MS)).toBe(0);
    expect(t.routed).toEqual([]);
  });

  test('한 글의 실패가 다음 글을 막지 않고, 로그에는 글을 남기지 않는다', async () => {
    const t = rig();
    t.port.userSays('첫째', '둘째');
    t.onRoute = (body) => {
      if (body === '첫째') {
        throw new Error('boom 첫째');
      }
    };
    const logs = captureLogs();
    try {
      await t.receiver().pollOnce(WAIT_MS);
    } finally {
      logs.restore();
    }

    expect(t.routed).toEqual(['첫째', '둘째']);
    expect(t.settings.get(CURSOR_KEY)).toBe('2');
    expect(logs.lines().some((l) => l.includes('메신저 글 처리(길이 2) 실패: Error'))).toBe(true);
    expect(logs.lines().some((l) => l.includes('첫째'))).toBe(false);
  });

  test('글 없이 커서만 앞으로 가도 커서를 저장한다', async () => {
    const t = rig();
    t.port.receive = () => ({ messages: [], nextCursor: '9' });

    expect(await t.receiver().pollOnce(WAIT_MS)).toBe(0);
    expect(t.settings.get(CURSOR_KEY)).toBe('9');
  });

  test('커서는 글마다 처리 직전에 저장한다 — 첫 글 처리 중 죽으면 둘째 글은 다음 수신에서 온다', async () => {
    const t = rig();
    t.port.userSays('첫째', '둘째');
    t.onRoute = (body) => (body === '첫째' ? new Promise(() => {}) : undefined); // 첫 글 처리 중 프로세스가 죽는 것을 흉내(끝나지 않음)

    void t.receiver().pollOnce(WAIT_MS);
    await until(() => t.routed.length === 1);
    expect(t.settings.get(CURSOR_KEY)).toBe('1'); // 묶음 끝(2)이 아니라 첫 글 뒤까지만 저장

    t.onRoute = null;
    t.routed.length = 0;
    await t.receiver(LOOP_GAP_MS, new MessengerService(t.port, t.settings)).pollOnce(WAIT_MS); // 재시작 뒤 수신
    expect(t.routed).toEqual(['둘째']); // 처리한 글은 다시 오지 않고, 아직 처리하지 않은 글은 유실되지 않는다
  });

  test('묶음 중간에 신호가 켜지면 남은 글은 처리하지 않고 커서도 그 글까지만', async () => {
    const t = rig();
    t.port.userSays('첫째', '둘째');
    const controller = new AbortController();
    t.onRoute = (body) => {
      if (body === '첫째') {
        controller.abort(); // 첫 글 처리 중 종료 요청
      }
    };

    expect(await t.receiver().pollOnce(WAIT_MS, controller.signal)).toBe(1);

    expect(t.routed).toEqual(['첫째']);
    expect(t.settings.get(CURSOR_KEY)).toBe('1');
  });

  test('루프가 첫 글을 처리하는 중에 stop() 하면 남은 글은 다음 시작 때 받는다', async () => {
    const t = rig();
    t.port.userSays('첫째', '둘째');
    let stopping: Promise<void> | null = null;
    const r = t.receiver();
    t.onRoute = (body) => {
      if (body === '첫째') {
        stopping = r.stop(); // 기다리지 않는다(루프가 이 처리를 기다리고 있다)
      }
    };

    r.start();
    await until(() => stopping !== null);
    await stopping;

    expect(t.routed).toEqual(['첫째']);
    expect(t.settings.get(CURSOR_KEY)).toBe('1');
    expect(r.running).toBe(false);
    expect(t.messenger.health().details.receiver).toBe('stopped');
  });
});

// ---- 수신 루프

describe('수신 루프', () => {
  test('수신이 실패하면 reset 하고 백오프(2초 → 4초) 뒤 다시 받는다 — 로그에 예외 글(토큰)은 남기지 않는다', async () => {
    const t = rig();
    let calls = 0;
    t.port.receive = (cursor) => {
      if (++calls <= 2) {
        throw new Error('https://api.example/bot123456:SECRET/getUpdates 실패');
      }
      return t.port.inboxAfter(cursor);
    };
    t.port.userSays('이슈 스캔');
    const logs = captureLogs();
    try {
      t.start();
      await until(() => t.routed.includes('이슈 스캔'));
    } finally {
      logs.restore();
    }

    expect(t.port.resets).toBeGreaterThanOrEqual(2);
    expect(t.sleeps).toContain(2000);
    expect(t.sleeps).toContain(4000);
    expect(logs.lines().some((l) => l.includes('메신저 수신 실패 — 2000ms 뒤 재시도: Error'))).toBe(true);
    expect(logs.lines().some((l) => l.includes('SECRET'))).toBe(false);
  });

  test('Error 가 아닌 것이 던져지고 reset 마저 실패해도 루프는 산다', async () => {
    const t = rig();
    let calls = 0;
    t.port.receive = (cursor) => {
      if (++calls === 1) {
        throw { name: 'NoClassDefFoundError', message: 'x/Y' }; // Java 의 Error 자리: Error 가 아닌 값
      }
      return t.port.inboxAfter(cursor);
    };
    t.port.afterReset = () => {
      throw new Error('reset 도 실패');
    };
    t.port.userSays('진행');

    const r = t.start();

    await until(() => t.routed.includes('진행'));
    expect(t.port.resets).toBe(1);
    expect(r.running).toBe(true);
  });

  test('stop() 은 루프를 끝낸다 — 그 뒤로는 받지 않는다', async () => {
    const t = rig();
    const r = t.start();
    expect(r.running).toBe(true);
    await until(() => t.port.receives > 0);

    await r.stop();

    expect(r.running).toBe(false);
    const receives = t.port.receives;
    await Bun.sleep(30);
    expect(t.port.receives).toBe(receives);
  });

  test('health 의 receiver 가 루프의 생존을 보여 준다(running → stopped)', async () => {
    const t = rig();
    const r = t.start();

    expect(t.messenger.health().details.receiver).toBe('running');

    await r.stop();

    expect(t.messenger.health().details.receiver).toBe('stopped');
  });

  test('메신저 없음(none)이면 루프를 시작하지 않는다', async () => {
    const t = rig();
    t.port.provider = 'none';

    const r = t.start();

    expect(r.running).toBe(false);
    await Bun.sleep(20);
    expect(t.port.receives).toBe(0);
    expect(t.messenger.health().details.receiver).toBeUndefined();
  });

  test('바로 빈 결과를 주는 어댑터면 최소 간격만큼 쉰다(쉬지 않고 돌지 않는다)', async () => {
    const t = rig();
    const minGap = 500;
    t.start(minGap);

    await until(() => t.sleeps.length > 0);

    const first = t.sleeps[0]!;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(minGap);
  });

  test('stop() 은 기다리는 수신을 깨워 바로 끝난다', async () => {
    const t = rig();
    t.port.receive = (cursor, _timeoutMs, signal) =>
      new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ messages: [], nextCursor: cursor }), { once: true }));
    const r = t.start();
    await until(() => t.port.receives === 1);

    const t0 = Date.now();
    await r.stop();

    expect(Date.now() - t0).toBeLessThan(1000);
    expect(t.messenger.health().details.receiver).toBe('stopped');
  });

  test('루프가 끝나 버리면 오류 로그와 시스템 알림을 남기고 health 에 보인다(Java uncaught handler)', async () => {
    const t = rig();
    t.sleep = async () => {
      await Bun.sleep(1);
      throw new Error('쉬기 실패'); // 최소 간격·백오프 쉬기가 모두 실패 → 루프 밖으로
    };
    const logs = captureLogs();
    try {
      t.start();
      await until(() => t.notices.length > 0);
    } finally {
      logs.restore();
    }

    expect(t.notices).toEqual([['system', 'err', '메신저 수신 루프가 멈췄습니다', 'Error — 앱을 재시작해 주세요', '/settings#s=system']]);
    expect(t.messenger.health().details.receiver).toBe('died: Error');
    expect(logs.lines().some((l) => l.includes('메신저 수신 루프가 예기치 않게 끝났습니다(Error)'))).toBe(true);
  });

  // TS 버그: 루프가 끝나 버려도 running 이 true 로 남고(컨트롤러를 비우지 않음) start() 로 다시 띄울 수 없다 — Java uncaught handler 는 running=false
  test('루프가 끝나 버리면 running 은 false 다(Java isRunning)', async () => {
    const t = rig();
    t.sleep = async () => {
      await Bun.sleep(1);
      throw new Error('쉬기 실패');
    };
    const r = t.start();
    await until(() => t.notices.length > 0);

    expect(r.running).toBe(false);
  });
});

// ---- 선택지 글(Java MessengerReceiverChoiceTest)

describe('수신 연결: 선택지 글', () => {
  function choiceRig(messages: readonly IncomingMessage[], choice?: (m: IncomingMessage) => Promise<void>) {
    const t = rig();
    t.port.push(...messages);
    const handled: IncomingMessage[] = [];
    const receiver = new MessengerReceiver({
      messenger: t.messenger,
      route: async (body) => {
        t.routed.push(body);
      },
      choice:
        choice === undefined
          ? undefined
          : async (m) => {
              handled.push(m);
              await choice(m);
            },
      notifications: { add: () => {} },
      timing: { longPollMs: WAIT_MS, minGapMs: LOOP_GAP_MS },
    });
    return { t, handled, receiver };
  }

  test('choiceId 가 있는 글(본문이 빈 버튼 눌림 포함)은 선택지 처리로, 없는 글은 지금처럼 route 로', async () => {
    const press = incoming('1', '', 'abcdefghijklmnop');
    const reply = incoming('2', '답장 글', 'qrstuvwxyz012345');
    const plain = incoming('3', '이슈 상태');
    const { t, handled, receiver } = choiceRig([press, reply, plain], async () => {});

    expect(await receiver.pollOnce(WAIT_MS)).toBe(3);

    expect(handled).toEqual([press, reply]);
    expect(t.routed).toEqual(['이슈 상태']); // 빈 글·답장 글은 route 로 가지 않는다
    expect(t.settings.get(CURSOR_KEY)).toBe('3');
  });

  test('선택지 처리 실패가 다음 글을 막지 않는다', async () => {
    const press = incoming('1', '', 'abcdefghijklmnop');
    const { t, receiver } = choiceRig([press, incoming('2', '이슈 상태')], async () => {
      throw new Error('boom');
    });

    expect(await receiver.pollOnce(WAIT_MS)).toBe(2);
    expect(t.routed).toEqual(['이슈 상태']);
  });

  test('선택지 처리기가 없으면 그런 글은 건너뛴다(센 수에는 든다, Java 옛 생성자)', async () => {
    const { t, receiver } = choiceRig([incoming('1', '', 'abcdefghijklmnop'), incoming('2', '   '), incoming('3', '진행')]);

    expect(await receiver.pollOnce(WAIT_MS)).toBe(2); // 빈칸뿐인 보통 글은 세지 않는다
    expect(t.routed).toEqual(['진행']);
    expect(t.settings.get(CURSOR_KEY)).toBe('3');
  });
});
