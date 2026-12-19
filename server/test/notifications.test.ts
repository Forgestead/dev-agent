import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { notification } from '../src/db/schema.ts';
import { createHandler } from '../src/http/app.ts';
import { notificationRoutes } from '../src/http/notification-routes.ts';
import { issueLevel, issueLink, issueNotice, KEEP, Notifications } from '../src/notify/notifications.ts';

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

describe('이슈 안내문 분류', () => {
  test('첫 줄이 제목, 나머지가 본문', () => {
    const n = issueNotice('[이슈] 분석 시작: shop#12 — 로그인 오류\n소스를 받아 원인/설계를 정리합니다.')!;
    expect(n.kind).toBe('issue');
    expect(n.level).toBe('info');
    expect(n.title).toBe('분석 시작: shop#12 — 로그인 오류');
    expect(n.body).toBe('소스를 받아 원인/설계를 정리합니다.');
    expect(n.link).toBe('/agent');
  });

  test('확인을 기다리는 알림은 wait', () => {
    expect(issueLevel('설계안 shop#12 — 로그인 오류')).toBe('wait');
    expect(issueLevel('수정 완료 shop#12')).toBe('wait');
    expect(issueLevel('shop#12 설계 확인을 3시간째 기다리고 있습니다.')).toBe('wait');
    // 검증 시작 안내는 확인 대기가 아니다
    expect(issueLevel('수정 완료 — 검증 1회차 (shop#12): 빌드·정적검사 후 독립 리뷰어가 확인합니다.')).toBe('info');
  });

  test('자동 진행 알림은 info — 「설계안」·「실패」 규칙보다 먼저', () => {
    expect(issueLevel('설계안(자동 진행) shop#12 — 로그인 오류')).toBe('info');
    // 이슈 제목의 「실패」를 실패 알림으로 읽지 않는다
    expect(issueLevel('설계안(자동 진행) shop#12 — 로그인 실패 수정')).toBe('info');
    expect(issueLevel('수정 완료(자동 진행) shop#12')).toBe('info');
    // 자동이 아닌 설계안은 그대로
    expect(issueLevel('설계안 shop#12 — 로그인 오류')).toBe('wait');
  });

  test('PR 뒤 알림 수준: 맨 앞에서 가른다(이슈 제목의 「실패」에 끌려가지 않게)', () => {
    expect(issueLevel('병합 대기 acme/shop#1: CI 시간 초과(60분)')).toBe('wait');
    expect(issueLevel('병합 대기 acme/shop#1: 봇 검사 실패 — 변경은 작업트리에 남김')).toBe('wait');
    expect(issueLevel('PR 올림 acme/shop#1 — 로그인 실패 수정')).toBe('info');
    expect(issueLevel('CI 수정 푸시 acme/shop#1 (1회차) — 실패 수정')).toBe('info');
    expect(issueLevel('피드백 반영 푸시 acme/shop#1')).toBe('info');
    expect(issueLevel('예상하지 못한 병합 acme/shop#1 — 봇이 부르지 않은 병합')).toBe('warn');
    expect(issueLevel('완료 acme/shop#1 병합 → develop')).toBe('ok');
  });

  test('실패·경고·완료 수준', () => {
    expect(issueLevel('실패 shop#12 (FIXING)')).toBe('err');
    expect(issueLevel('⚠️ 푸시 실패 shop#12')).toBe('err');
    expect(issueLevel('⚠ Claude 사용량 한도에 도달했습니다 (리셋 14:20).')).toBe('warn');
    expect(issueLevel('중단됨 shop#12 (사용자 요청).')).toBe('warn');
    expect(issueLevel('완료 shop#12 — 로그인 오류')).toBe('ok');
  });

  test('되받아치기와 나눠 보낸 글의 이어지는 조각은 알림이 아니다', () => {
    expect(issueNotice('[이슈] (관리 페이지 답변) 진행')).toBeNull();
    expect(issueNotice('[이슈] (계속 2/3)\n나머지')).toBeNull();
    expect(issueNotice('  ')).toBeNull();
    expect(issueNotice(null)).toBeNull();
  });

  test('글에 이슈 참조가 있으면 그 세션으로 가는 주소', () => {
    expect(issueLink('설계안 grp/sub/repo#12 — 로그인 오류\n본문')).toBe('/agent#ref=grp%2Fsub%2Frepo%2312');
    expect(issueLink('분석 시작: g/r#7 — 제목')).toBe('/agent#ref=g%2Fr%237');
    expect(issueLink('진행 중인 이슈: 없음')).toBe('/agent');
    expect(issueLink(null)).toBe('/agent');
  });
});

describe('알림함 기록', () => {
  test('남기고 최신순으로 돌려준다', () => {
    const n = new Notifications(memory().db, () => Date.UTC(2026, 10, 17));
    n.add('system', 'info', '시작됨');
    n.addIssue('[이슈] 완료 acme/shop#3 — 제목\n브랜치: fix/3');
    n.addIssue('[이슈] (관리 페이지 답변) 진행');
    const list = n.recent();
    expect(list.map((x) => x.title)).toEqual(['완료 acme/shop#3 — 제목', '시작됨']);
    expect(list[0]!.kind).toBe('issue');
    expect(list[0]!.level).toBe('ok');
    expect(list[0]!.body).toBe('브랜치: fix/3');
    expect(list[0]!.link).toBe('/agent#ref=acme%2Fshop%233');
    expect(list[0]!.createdAt.toISOString()).toBe('2026-11-17T00:00:00.000Z');
    expect(list[1]!.body).toBeNull();
  });

  test('제목이 없으면 남기지 않고, 긴 글은 자른다', () => {
    const n = new Notifications(memory().db);
    n.add('system', 'info', '   ');
    expect(n.recent()).toEqual([]);
    n.add('system', 'info', 't'.repeat(300), `  ${'b'.repeat(900)}  `);
    const row = n.recent()[0]!;
    expect(row.title).toBe(`${'t'.repeat(159)}…`);
    expect(row.body).toBe(`${'b'.repeat(599)}…`);
    n.add('system', 'info', '빈 본문', '   ');
    expect(n.recent()[0]!.body).toBeNull();
  });

  test('화면에는 60건, 저장은 최근 200건만', () => {
    const d = memory();
    const n = new Notifications(d.db);
    for (let i = 1; i <= KEEP + 50; i++) {
      n.add('system', 'info', `알림 ${i}`);
    }
    expect(n.recent()).toHaveLength(60);
    expect(n.recent()[0]!.title).toBe(`알림 ${KEEP + 50}`);
    const all = d.db.select().from(notification).all();
    expect(all).toHaveLength(KEEP);
    expect(all[0]!.title).toBe('알림 51');
  });

  test('저장에 실패해도 예외를 던지지 않는다', () => {
    const d = openMemoryDatabase();
    const n = new Notifications(d.db);
    d.close();
    n.add('system', 'err', '닫힌 DB');
    expect(n.recent()).toEqual([]);
  });
});

describe('알림함 화면 API', () => {
  test('최신순 목록(Java NotificationController 와 같은 키, 시각은 밀리초)', async () => {
    let clock = Date.UTC(2026, 11, 4, 9, 0, 0);
    const n = new Notifications(memory().db, () => (clock += 1000));
    n.add('issue', 'warn', '확인 필요', '설계안을 봐 주세요', '/agent.html#ref=me/a#1');
    n.add('system', 'ok', '기동');
    const config = loadConfig({}, new Map(), tmpdir());
    const res = await createHandler(config, { routes: [notificationRoutes(n)] })(
      new Request(`http://127.0.0.1:${config.port}/api/notifications`),
    );
    expect(await res.json()).toEqual({
      items: [
        { id: 2, kind: 'system', level: 'ok', title: '기동', body: null, link: null, at: Date.UTC(2026, 11, 4, 9, 0, 2) },
        {
          id: 1,
          kind: 'issue',
          level: 'warn',
          title: '확인 필요',
          body: '설계안을 봐 주세요',
          link: '/agent.html#ref=me/a#1',
          at: Date.UTC(2026, 11, 4, 9, 0, 1),
        },
      ],
    });
  });
});
