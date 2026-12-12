import { afterEach, describe, expect, test } from 'bun:test';

import { UsageLimitError } from '../src/agent/coding-agent.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { IssueNotifier, type SelfChannel, splitMessage, type WaitTarget } from '../src/issue/notifier.ts';
import { Notifications } from '../src/notify/notifications.ts';
import { AlertService, errorText } from '../src/ops/alerts.ts';
import { UsageLog } from '../src/usage/usage-log.ts';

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

interface Sent {
  text: string;
  wait: WaitTarget | null;
}

function setup(options: { enabled?: boolean; maxMessageChars?: number; fail?: boolean } = {}) {
  const sent: Sent[] = [];
  const alerts: string[] = [];
  const notifications = new Notifications(memory().db);
  let enabled = options.enabled ?? true;
  const channel: SelfChannel = {
    enabled: () => enabled,
    send: async (text, wait) => {
      await Promise.resolve();
      if (options.fail) {
        throw new Error('네트워크');
      }
      sent.push({ text, wait });
    },
  };
  const notifier = new IssueNotifier({
    issue: { maxMessageChars: options.maxMessageChars ?? 3500 },
    notifications,
    alerts: { alert: (context) => alerts.push(context) },
    usage: { limitUntilText: () => '14:20' },
    channel,
  });
  return { notifier, sent, alerts, notifications, turnOff: () => (enabled = false) };
}

const WAIT: WaitTarget = { sessionId: 7, ref: 'acme/shop#3', state: 'DESIGN_WAIT', generation: 2 };

describe('이슈 알림', () => {
  test('알림함에 남기고 자기 대화로 보낸다', async () => {
    const { notifier, sent, notifications } = setup();
    notifier.sendSelf('[이슈] 분석 시작: acme/shop#3 — 제목\n소스를 받습니다.');
    await notifier.flush();
    expect(sent).toEqual([{ text: '[이슈] 분석 시작: acme/shop#3 — 제목\n소스를 받습니다.', wait: null }]);
    expect(notifications.recent()[0]!.title).toBe('분석 시작: acme/shop#3 — 제목');
  });

  test('메신저 알림을 껐으면 알림함에만 남는다', async () => {
    const { notifier, sent, notifications } = setup({ enabled: false });
    notifier.sendWait('[이슈] 설계안 acme/shop#3 — 제목', WAIT);
    await notifier.flush();
    expect(sent).toEqual([]);
    expect(notifications.recent()).toHaveLength(1);
    expect(notifications.recent()[0]!.level).toBe('wait');
  });

  test('메신저가 없어도(기본) 알림함에는 남는다', () => {
    const notifications = new Notifications(memory().db);
    const notifier = new IssueNotifier({
      issue: { maxMessageChars: 3500 },
      notifications,
      alerts: { alert: () => {} },
      usage: { limitUntilText: () => null },
    });
    notifier.sendSelf('[이슈] 완료 acme/shop#3 — 제목');
    expect(notifications.recent()[0]!.level).toBe('ok');
  });

  test('긴 글은 나눠 보내고 버튼은 마지막 조각에만', async () => {
    const { notifier, sent, notifications } = setup({ maxMessageChars: 500 });
    const lines = Array.from({ length: 40 }, (_, i) => `줄 ${i} ${'가'.repeat(40)}`);
    notifier.sendWait(`[이슈] 설계안 acme/shop#3\n${lines.join('\n')}`, WAIT);
    await notifier.flush();
    expect(sent.length).toBeGreaterThan(2);
    expect(sent[0]!.text.startsWith('[이슈] 설계안')).toBe(true);
    expect(sent[1]!.text.startsWith(`[이슈] (계속 2/${sent.length})\n`)).toBe(true);
    expect(sent.map((s) => s.wait)).toEqual([...sent.slice(1).map(() => null), WAIT]);
    for (const s of sent) {
      expect(s.text.length).toBeLessThanOrEqual(500 + 30);
    }
    // 내용은 빠짐없이
    const joined = sent.map((s) => s.text.replace(/^\[이슈\] \(계속 \d+\/\d+\)\n/, '')).join('\n');
    expect(joined).toBe(`[이슈] 설계안 acme/shop#3\n${lines.join('\n')}`);
    // 알림함에는 한 건
    expect(notifications.recent()).toHaveLength(1);
  });

  test('전송 순서를 지키고, 실패해도 예외가 새지 않는다', async () => {
    const ok = setup();
    ok.notifier.sendSelf('[이슈] 하나');
    ok.notifier.sendSelf('[이슈] 둘');
    ok.notifier.sendSelf('[이슈] 셋');
    await ok.notifier.flush();
    expect(ok.sent.map((s) => s.text)).toEqual(['[이슈] 하나', '[이슈] 둘', '[이슈] 셋']);

    const bad = setup({ fail: true });
    bad.notifier.sendSelf('[이슈] 실패해도');
    await bad.notifier.flush();
    expect(bad.sent).toEqual([]);
  });

  test('한도 알림은 같은 리셋 시각에 한 번만', async () => {
    const { notifier, sent, alerts } = setup();
    const until = new Date(Date.UTC(2026, 10, 16, 5, 20));
    notifier.notifyLimit(new UsageLimitError('limit', until, 3));
    notifier.notifyLimit(new UsageLimitError('limit', new Date(until.getTime()), 5));
    await notifier.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('⚠ Claude 사용량 한도에 도달했습니다 (리셋 14:20).');
    expect(alerts).toEqual(['Claude 사용량 한도 (리셋 14:20)']);
    // 다음 한도 창은 다시 알린다
    notifier.notifyLimit(new UsageLimitError('limit', new Date(until.getTime() + 5 * 3_600_000), 1));
    await notifier.flush();
    expect(sent).toHaveLength(2);
  });
});

describe('글 나누기', () => {
  test('짧으면 그대로, 상한은 최소 500', () => {
    expect(splitMessage('짧은 글', 10)).toEqual(['짧은 글']);
    expect(splitMessage('a'.repeat(500), 10)).toEqual(['a'.repeat(500)]);
  });

  test('줄 경계에서 나누고 경계의 줄바꿈은 버린다', () => {
    const text = `${'a'.repeat(400)}\n${'b'.repeat(400)}\n${'c'.repeat(100)}`;
    expect(splitMessage(text, 500)).toEqual(['a'.repeat(400), 'b'.repeat(400), 'c'.repeat(100)]);
  });

  test('줄 경계가 앞쪽 절반에만 있으면 글자 수로 자른다', () => {
    const text = `${'a'.repeat(100)}\n${'b'.repeat(900)}`;
    const parts = splitMessage(text, 500);
    expect(parts[0]).toHaveLength(500);
    expect(parts.join('')).toBe(text);
  });
});

describe('오류 알림', () => {
  test('알림함에 남기고 쿨다운 안의 것은 버린다', () => {
    const notifications = new Notifications(memory().db);
    let now = 1_800_000_000_000;
    const sent: string[] = [];
    const alerts = new AlertService(notifications, { now: () => now, sendSelf: (t) => sent.push(t) });
    alerts.alert('이슈 에이전트 acme/shop#3 분석 단계', new Error('git 실패'));
    alerts.alert('바로 뒤의 오류', new Error('x'));
    expect(notifications.recent().map((n) => n.title)).toEqual(['오류: 이슈 에이전트 acme/shop#3 분석 단계']);
    expect(notifications.recent()[0]).toMatchObject({ kind: 'system', level: 'err', body: 'Error: git 실패', link: '/settings#s=system' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.startsWith('[봇 오류] 이슈 에이전트 acme/shop#3 분석 단계 — ')).toBe(true);
    now += 30 * 60_000;
    alerts.alert('쿨다운 뒤', 'boom');
    expect(notifications.recent()[0]!.title).toBe('오류: 쿨다운 뒤');
    expect(notifications.recent()[0]!.body).toBe('boom');
  });

  test('전달에 실패해도 예외가 새지 않는다', () => {
    const alerts = new AlertService(new Notifications(memory().db), {
      sendSelf: () => {
        throw new Error('메신저 장애');
      },
    });
    alerts.alert('x', new Error('y'));
  });

  test('오류 글', () => {
    expect(errorText(new TypeError('나쁜 값'))).toBe('TypeError: 나쁜 값');
    expect(errorText('문자열')).toBe('문자열');
  });
});

describe('한도 표시', () => {
  test('걸린 적이 없으면 비어 있다', () => {
    const usage = new UsageLog(memory().db);
    expect(usage.limitUntilText()).toBeNull();
    expect(usage.limitInfo()).toEqual({ active: false, until: null, untilText: null, lastHitAt: null, message: null });
  });

  test('리셋 시각을 이 PC 의 시간대로', () => {
    let now = new Date(2026, 10, 16, 12, 1, 0).getTime();
    const usage = new UsageLog(memory().db, () => now);
    const until = new Date(2026, 10, 16, 14, 5, 0);
    usage.noteLimit(until, "You've hit your session limit");
    expect(usage.limitUntilText()).toBe('14:05');
    expect(usage.limitInfo()).toEqual({
      active: true,
      until: until.toISOString(),
      untilText: '14:05',
      lastHitAt: new Date(now).toISOString(),
      message: "You've hit your session limit",
    });
    now = until.getTime() + 1;
    expect(usage.limitInfo().active).toBe(false);
    expect(usage.limitInfo().untilText).toBe('14:05');
  });
});
