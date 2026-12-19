import type { NotificationItem } from '@api/common.ts';
import { describe, expect, test } from 'bun:test';

import { addTo, badgeOf, mergeNotices, NOTICE_MAX, notices, parseStore, resetNoticesForTest } from '../src/lib/notices.ts';

const srv = (at: number, extra: Partial<NotificationItem> = {}): NotificationItem => ({
  id: at,
  kind: 'issue',
  level: 'info',
  title: `서버 ${at}`,
  body: null,
  link: '/agent.html#ref=a%2Fb%231',
  at,
  ...extra,
});

describe('알림함', () => {
  test('저장된 값: 모양이 다르면 빈 값, 숫자가 아닌 시각의 항목은 뺀다', () => {
    expect(parseStore(null)).toEqual({ seen: 0, cleared: 0, items: [] });
    expect(parseStore('x')).toEqual({ seen: 0, cleared: 0, items: [] });
    expect(parseStore({ items: 'x' })).toEqual({ seen: 0, cleared: 0, items: [] });
    expect(parseStore({ seen: 5, items: [{ t: 1, m: 'a', k: '', p: 'home' }, { t: 'x' }, null] })).toEqual({
      seen: 5,
      cleared: 0,
      items: [{ t: 1, m: 'a', k: '', p: 'home' }],
    });
  });

  test('화면 알림과 플랫폼 알림을 최신순으로, 비운 시각 이전의 플랫폼 알림은 뺀다, 출처 이름', () => {
    const all = mergeNotices(
      {
        seen: 0,
        cleared: 15,
        items: [
          { t: 30, m: '저장했습니다', k: 'ok', p: 'messenger' },
          { t: 5, m: '옛 화면', k: '', p: 'nope' },
        ],
      },
      [srv(10), srv(20, { kind: 'maintain', level: 'err', body: '본문', link: '#maintain' })],
    );
    expect(all.map((n) => [n.t, n.m, n.k, n.src, n.link])).toEqual([
      [30, '저장했습니다', 'ok', '메신저 화면', null],
      [20, '서버 20', 'err', '플랫폼 관리', '#maintain'],
      [5, '옛 화면', '', 'nope 화면', null],
    ]);
    expect(all[1]!.b).toBe('본문');
  });

  test('3.3.0 전에 남긴 플랫폼 화면의 토스트도 「설정 화면」으로 보인다', () => {
    const all = mergeNotices(
      {
        seen: 0,
        cleared: 0,
        items: [
          { t: 1, m: '옛 기록', k: '', p: 'platform' },
          { t: 2, m: '새 기록', k: '', p: 'settings' },
        ],
      },
      [],
    );
    expect(all.map((n) => n.src)).toEqual(['설정 화면', '설정 화면']);
  });

  test('배지: 읽은 시각 뒤의 것만 세고, 오류가 있으면 err, 경고·대기면 warn', () => {
    const all = mergeNotices({ seen: 0, cleared: 0, items: [] }, [srv(10), srv(20, { level: 'wait' }), srv(30)]);
    expect(badgeOf(all, 15)).toEqual({ count: 2, hot: 'warn' });
    expect(badgeOf(all, 30)).toEqual({ count: 0, hot: '' });
    const withErr = mergeNotices({ seen: 0, cleared: 0, items: [{ t: 40, m: '실패', k: 'err', p: '' }] }, [srv(20, { level: 'wait' })]);
    expect(badgeOf(withErr, 0).hot).toBe('err');
  });

  test('더하기: 최신이 앞, 100건까지, 글은 500자까지, 열려 있으면 읽은 것으로', () => {
    let d = { seen: 1, cleared: 0, items: [] as { t: number; m: string; k: string; p: string }[] };
    for (let i = 0; i < NOTICE_MAX + 5; i++) {
      d = addTo(d, `n${i}`, '', 'home', i + 10, false) as typeof d;
    }
    expect(d.items.length).toBe(NOTICE_MAX);
    expect(d.items[0]!.m).toBe(`n${NOTICE_MAX + 4}`);
    expect(d.seen).toBe(1);
    const opened = addTo(d, 'x'.repeat(600), 'err', 'agent', 999, true);
    expect(opened.items[0]!.m.length).toBe(500);
    expect(opened.seen).toBe(999);
  });
});

describe('알림함 — 저장소를 못 쓰는 브라우저', () => {
  // 시험 환경에는 localStorage 가 없다(쓰기는 버려지고 읽으면 null) — 저장소가 막힌 브라우저와 같다
  test('읽음 시각과 화면 알림이 메모리에 남는다(다음 조회·다음 토스트에 빈 값으로 돌아가지 않는다)', () => {
    resetNoticesForTest();
    notices.setServer([srv(10), srv(20)]);
    const seen = notices.snapshot().local.seen;
    expect(seen).toBeGreaterThan(0);
    notices.add('첫째', 'ok');
    notices.add('둘째', 'err');
    expect(notices.snapshot().local.items.map((n) => n.m)).toEqual(['둘째', '첫째']);
    notices.setServer([srv(10), srv(20), srv(30)]);
    expect(notices.snapshot().local.seen).toBe(seen);
    expect(notices.snapshot().local.items.length).toBe(2);
    notices.setOpen(true);
    notices.setOpen(false);
    notices.setServer([srv(10)]);
    expect(notices.snapshot().local.seen).toBeGreaterThanOrEqual(seen);
    expect(badgeOf(mergeNotices(notices.snapshot().local, notices.snapshot().server), notices.snapshot().local.seen).count).toBe(0);
  });
});
