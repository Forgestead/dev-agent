import { sseResponse, type SseChannel } from '@forgestead/agent-core/http/sse.ts';
import { afterEach, describe, expect, test } from 'bun:test';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { ERROR, INFO, IssueEventBus, type IssueEventView, TOOL } from '../src/issue/event-bus.ts';

const databases: AppDatabase[] = [];
const memory = () => {
  const d = openMemoryDatabase();
  databases.push(d);
  return d;
};
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

describe('이벤트 버스', () => {
  test('남기고, 목록은 본문 없이 본문 유무만 알린다', () => {
    const bus = new IssueEventBus(memory().db, () => Date.UTC(2026, 10, 16, 1, 2, 3));
    const a = bus.emit(7, INFO, '분석 시작');
    const b = bus.emit(7, TOOL, 'Bash ls', '출력 본문');
    bus.emit(8, INFO, '다른 세션');

    expect(a.id).toBeGreaterThan(0);
    expect(a.createdAt).toBe('2026-11-16T01:02:03.000Z');
    expect(a.hasDetail).toBe(false);
    expect(b.hasDetail).toBe(true);

    const list = bus.events(7, 0, 100);
    expect(list.map((e) => e.message)).toEqual(['분석 시작', 'Bash ls']);
    expect(list.map((e) => e.detail)).toEqual([null, null]);
    expect(list.map((e) => e.hasDetail)).toEqual([false, true]);
    expect(list[0]!.createdAt).toBe('2026-11-16T01:02:03.000Z');

    // afterId 뒤만, limit 만큼
    expect(bus.events(7, a.id, 100).map((e) => e.id)).toEqual([b.id]);
    expect(bus.events(7, 0, 1).map((e) => e.id)).toEqual([a.id]);
    // 잘못된 limit 는 1 이상으로
    expect(bus.events(7, 0, 0)).toHaveLength(1);

    expect(bus.event(b.id)?.detail).toBe('출력 본문');
    expect(bus.event(9999)).toBeNull();
    expect(bus.lastId(7)).toBe(b.id);
    expect(bus.lastId(99)).toBe(0);
  });

  test('여러 세션의 이벤트를 id 순으로', () => {
    const bus = new IssueEventBus(memory().db);
    const a = bus.emit(1_000_000_001, INFO, '첫 질문');
    bus.emit(5, INFO, '무관');
    const c = bus.emit(1_000_000_002, INFO, '후속 질문');
    expect(bus.eventsIn([1_000_000_001, 1_000_000_002], 0, 100).map((e) => e.id)).toEqual([a.id, c.id]);
    expect(bus.eventsIn([], 0, 100)).toEqual([]);
  });

  test('긴 글은 자른다', () => {
    const bus = new IssueEventBus(memory().db);
    const e = bus.emit(1, INFO, 'm'.repeat(500), 'd'.repeat(20_500));
    expect(e.message).toBe(`${'m'.repeat(400)}…`);
    expect(bus.event(e.id)?.detail).toBe(`${'d'.repeat(20_000)}…`);
  });

  test('세션의 이벤트를 지운다(다른 세션은 그대로)', () => {
    const bus = new IssueEventBus(memory().db);
    bus.emit(1, INFO, 'a');
    bus.emit(2, INFO, 'b');
    bus.clear(1);
    expect(bus.events(1, 0, 10)).toEqual([]);
    expect(bus.events(2, 0, 10)).toHaveLength(1);
  });

  test('듣는 쪽에 바로 알린다. 그만 들으면 오지 않는다', () => {
    const bus = new IssueEventBus(memory().db);
    const got: IssueEventView[] = [];
    const stop = bus.subscribe((e) => got.push(e));
    expect(bus.subscribers()).toBe(1);
    const e = bus.emit(3, ERROR, '실패', '사유');
    expect(got).toEqual([e]);
    expect(got[0]!.detail).toBe('사유');
    stop();
    bus.emit(3, INFO, '뒤');
    expect(got).toHaveLength(1);
    expect(bus.subscribers()).toBe(0);
  });

  test('듣는 쪽이 던지면 그 쪽만 뺀다', () => {
    const bus = new IssueEventBus(memory().db);
    const got: string[] = [];
    bus.subscribe(() => {
      throw new Error('끊긴 연결');
    });
    bus.subscribe((e) => got.push(e.message ?? ''));
    bus.emit(1, INFO, '하나');
    bus.emit(1, INFO, '둘');
    expect(got).toEqual(['하나', '둘']);
    expect(bus.subscribers()).toBe(1);
  });

  test('기록에 실패해도 예외 없이 알린다', () => {
    const d = openMemoryDatabase();
    const bus = new IssueEventBus(d.db);
    const got: IssueEventView[] = [];
    bus.subscribe((e) => got.push(e));
    d.close();
    const e = bus.emit(1, INFO, '닫힌 DB');
    expect(e.id).toBe(0);
    expect(got).toHaveLength(1);
    bus.clear(1);
  });
});

describe('SSE 응답', () => {
  const decoder = new TextDecoder();
  const read = async (reader: { read(): Promise<{ value?: Uint8Array }> }) => decoder.decode((await reader.read()).value);

  test('이벤트를 형식대로 보내고, 끊기면 정리한다', async () => {
    let channel: SseChannel | null = null;
    let cleaned = 0;
    const res = sseResponse((c) => {
      channel = c;
      c.send('hello', '{"subscribers":1}');
      return () => {
        cleaned++;
      };
    });
    expect(res.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    const reader = res.body!.getReader();
    expect(await read(reader)).toBe('event: hello\ndata: {"subscribers":1}\n\n');

    channel!.send('event', '{"id":5}', '5');
    expect(await read(reader)).toBe('event: event\nid: 5\ndata: {"id":5}\n\n');
    // 줄바꿈이 든 데이터는 줄마다 data:
    channel!.send('event', 'a\nb');
    expect(await read(reader)).toBe('event: event\ndata: a\ndata: b\n\n');

    await reader.cancel();
    expect(cleaned).toBe(1);
    // 끊긴 뒤의 전송은 조용히 버린다
    channel!.send('event', 'x');
    channel!.close();
    expect(cleaned).toBe(1);
  });

  test('유휴 연결에 주석 줄을 보낸다', async () => {
    const res = sseResponse(() => () => {}, { pingMs: 5 });
    const reader = res.body!.getReader();
    expect(await read(reader)).toBe(': ping\n\n');
    await reader.cancel();
  });

  test('읽지 않는 연결에 쌓이면 끊는다', async () => {
    let channel: SseChannel | null = null;
    let cleaned = 0;
    const res = sseResponse(
      (c) => {
        channel = c;
        return () => {
          cleaned++;
        };
      },
      { maxQueued: 3 },
    );
    const reader = res.body!.getReader();
    for (let i = 0; i < 10; i++) {
      channel!.send('event', String(i));
    }
    expect(cleaned).toBe(1);
    // 쌓여 있던 것까지 읽으면 끝난다
    let chunks = 0;
    while (!(await reader.read()).done) {
      chunks++;
    }
    expect(chunks).toBe(3);
  });

  test('열면서 바로 닫아도 정리는 한 번', async () => {
    let cleaned = 0;
    const res = sseResponse((c) => {
      c.close();
      return () => {
        cleaned++;
      };
    });
    expect((await res.body!.getReader().read()).done).toBe(true);
    expect(cleaned).toBe(1);
  });
});
