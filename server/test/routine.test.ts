import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { routineRoutes } from '../src/http/routine-routes.ts';
import { dayKey, isDue, MAX_ROUTINES, nextRun, normalize, type Routine, type RoutineInput } from '../src/routine/routine.ts';
import { RoutineService } from '../src/routine/routine-service.ts';
import { RoutineStore } from '../src/routine/routine-store.ts';
import { result } from './support/issue-harness.ts';
import { DOC, type ResearchHarness, researchHarness } from './support/research-harness.ts';

/** 이 PC 의 시간대로 2026-11-<day> <hour>:<min>. 2026-11-16 은 월요일. */
function at(day: number, hour: number, min: number, sec = 0): Date {
  return new Date(2026, 10, day, hour, min, sec);
}

function routine(days: string, runAt: string, overrides: Partial<Routine> = {}): Routine {
  return {
    id: 1,
    name: '주간 정리',
    question: '배치 잡 목록 정리',
    projects: 'grp/batch',
    model: null,
    effort: null,
    verify: null,
    days,
    runAt,
    notify: false,
    enabled: true,
    lastRunAt: null,
    lastJobId: null,
    createdAt: at(10, 8, 0),
    updatedAt: at(10, 8, 0),
    ...overrides,
  };
}

/** Java `RoutineServiceTest` 를 옮긴 것(시각은 Asia/Seoul 고정 대신 이 PC 의 시간대). */
describe('실행할 때', () => {
  test('고른 요일의 예약 시각이 지난 뒤에만', () => {
    expect(dayKey(at(16, 12, 0))).toBe('MON');
    const r = routine('MON,WED', '09:00');
    expect(isDue(r, at(16, 8, 59))).toBe(false); // 예약 시각 전
    expect(isDue(r, at(16, 9, 0))).toBe(true);
    expect(isDue(r, at(16, 15, 30))).toBe(true); // 놓친 실행은 같은 날 따라잡는다
    expect(isDue(r, at(17, 9, 0))).toBe(false); // 화요일은 대상 아님
    expect(isDue(r, at(18, 9, 1))).toBe(true);
  });

  test('하루에 두 번 돌지 않고, 고친 직후에도 돌지 않는다', () => {
    const r = routine('', '09:00', { lastRunAt: at(16, 9, 0, 20) });
    expect(isDue(r, at(16, 9, 5))).toBe(false); // 오늘 이미 실행
    expect(isDue(r, at(17, 9, 0))).toBe(true); // 다음 날은 다시

    const edited = routine('', '09:00', { updatedAt: at(16, 14, 0) });
    expect(isDue(edited, at(16, 14, 1))).toBe(false); // 오후에 만든 09:00 루틴이 곧바로 돌지 않는다
    expect(isDue(edited, at(17, 9, 0))).toBe(true);
  });

  test('꺼져 있거나 시각이 잘못됐으면 돌지 않는다', () => {
    const off = routine('', '09:00', { enabled: false });
    expect(isDue(off, at(16, 10, 0))).toBe(false);
    expect(isDue(routine('', '9시'), at(16, 10, 0))).toBe(false);
    expect(nextRun(off, at(16, 10, 0))).toBeNull();
  });

  test('다음 실행: 다음 대상 요일로 건너뛴다(달이 바뀌어도)', () => {
    const r = routine('MON,WED', '09:00', { lastRunAt: at(16, 9, 0, 5) });
    expect(nextRun(r, at(16, 10, 0))).toEqual(at(18, 9, 0));
    expect(nextRun(routine('MON', '09:00'), at(16, 7, 0))).toEqual(at(16, 9, 0));
    // 따라잡을 실행이 남아 있으면 오늘 시각(이미 지났어도)
    expect(nextRun(routine('MON', '09:00'), at(16, 10, 0))).toEqual(at(16, 9, 0));
    // 11-30(월) 다음 월요일은 12-07
    expect(nextRun(routine('MON', '09:00', { lastRunAt: at(30, 9, 0, 5) }), at(30, 10, 0))).toEqual(new Date(2026, 11, 7, 9, 0));
  });
});

describe('입력 정리', () => {
  const base: RoutineInput = { name: '주간 정리', question: '배치 잡 목록 정리', projects: 'grp/batch', runAt: '09:00' };

  test('요일·시각·프로젝트·모델을 정리한다', () => {
    const v = normalize({
      ...base,
      days: 'mon, FRI ,xyz',
      runAt: ' 09:30 ',
      projects: ' grp/batch , grp/api@develop ',
      model: ' ',
      name: ' 이름 ',
      question: ' 질문 ',
    });
    expect(v).toEqual({
      name: '이름',
      question: '질문',
      projects: 'grp/batch,grp/api@develop',
      runAt: '09:30',
      days: 'MON,FRI',
      model: null,
      effort: null,
      verify: null,
      notify: false,
      enabled: true,
    });
    expect(normalize({ ...base, days: 'MON,TUE,WED,THU,FRI,SAT,SUN' }).days).toBe(''); // 7일 모두는 매일과 같다
  });

  test('받을 수 없는 값', () => {
    expect(() => normalize({ ...base, runAt: '25:00' })).toThrow('실행 시각은 HH:mm 형식(예: 09:00)으로 입력하세요.');
    expect(() => normalize({ ...base, projects: ' ' })).toThrow('대상 프로젝트를 하나 이상 고르세요.');
    expect(() => normalize({ ...base, model: 'gpt' })).toThrow('모델은 [fable, opus, sonnet, haiku] 중 하나여야 합니다.');
    expect(() => normalize({ ...base, effort: 'max' })).toThrow('노력은 [low, medium, high] 중 하나여야 합니다.');
    expect(() => normalize({ ...base, name: ' ' })).toThrow('이름을 1~80자로 입력하세요.');
    expect(() => normalize({ ...base, name: '가'.repeat(81) })).toThrow('이름을 1~80자로 입력하세요.');
    expect(() => normalize({ ...base, question: '' })).toThrow('질문을 입력하세요.');
    expect(() => normalize({ ...base, question: 'x'.repeat(4001) })).toThrow('질문은 4,000자 이하로 입력하세요.');
  });
});

describe('루틴 실행기', () => {
  let h: ResearchHarness;
  let store: RoutineStore;
  let service: RoutineService;
  let handler: Handler;
  /** 루틴 쪽 시계(이 PC 의 시간대로 읽는 벽시계). 질의 틀의 시계와 따로 둔다. */
  let wall: Date;

  afterEach(() => {
    h?.close();
  });

  function setup(env: Record<string, string> = {}): void {
    h = researchHarness({ env, projects: ['grp/batch', 'grp/api'] });
    wall = at(10, 8, 0);
    store = new RoutineStore(h.database.db, () => wall.getTime());
    service = new RoutineService(store, h.service, h.notifications, () => wall.getTime());
    const config = loadConfig({}, new Map(), tmpdir());
    handler = createHandler(config, { routes: [routineRoutes(service, () => wall.getTime())] });
  }

  async function call(method: string, path: string, form?: Record<string, string>): Promise<{ status: number; body: any }> {
    const init: RequestInit = { method };
    if (form !== undefined) {
      init.body = new URLSearchParams(form).toString();
      init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    }
    const res = await handler(new Request(`http://127.0.0.1:8777${path}`, init));
    return { status: res.status, body: await res.json() };
  }

  const form = {
    name: '주간 정리',
    question: '배치 잡 목록 정리',
    projects: 'batch,api@develop',
    runAt: '09:00',
    days: 'MON,WED',
    model: '',
    effort: '',
    notify: 'true',
  };

  test('예약 시각이 되면 질의로 접수하고, 같은 날 다시 접수하지 않는다', async () => {
    setup();
    h.github.branchNames.set('grp/api', ['main', 'develop']);
    expect((await call('POST', '/api/routines', form)).body).toEqual({ ok: true, result: "루틴 '주간 정리' 저장" });

    wall = at(16, 8, 59);
    await service.tick();
    expect(h.jobs.findRoots(10)).toHaveLength(0);

    h.agent.script.push(result(DOC));
    wall = at(16, 9, 0, 30);
    await service.tick();
    await service.tick();
    const jobs = h.jobs.findRoots(10);
    expect(jobs).toHaveLength(1);
    expect([jobs[0]!.projects, jobs[0]!.requester, jobs[0]!.notify, jobs[0]!.model, jobs[0]!.verify]).toEqual([
      'grp/batch,grp/api@develop',
      'routine',
      true,
      'opus',
      false,
    ]);
    const r = store.findAll()[0]!;
    expect([r.lastJobId, r.lastRunAt]).toEqual([jobs[0]!.id, at(16, 9, 0, 30)]);
    expect(r.updatedAt).toEqual(at(10, 8, 0)); // 실행 기록은 고친 시각을 바꾸지 않는다
    await h.settle();
    expect(h.sent).toHaveLength(1); // 알림을 켠 루틴은 끝나면 메신저로
  });

  test('접수에 실패해도 오늘 치는 소진한다(1분마다 같은 오류를 되풀이하지 않게)', async () => {
    setup();
    store.insert(normalize({ name: '없는 프로젝트', question: '질문', projects: 'gone/repo', runAt: '09:00' }));
    wall = at(16, 9, 1);
    await service.tick();
    const r = store.findAll()[0]!;
    expect([r.lastJobId, r.lastRunAt]).toEqual([null, at(16, 9, 1)]);
    expect(h.jobs.findRoots(10)).toHaveLength(0);
    // 지켜보는 사람이 없으니 알림함에 남긴다
    const n = h.notifications.recent()[0]!;
    expect([n.kind, n.level, n.title, n.link]).toEqual(['research', 'err', "루틴 '없는 프로젝트' 접수 실패", '/research']);
    expect(n.body).toContain('gone/repo');
    // 다음 틱에는 되풀이하지 않는다
    wall = at(16, 9, 2);
    await service.tick();
    expect(h.notifications.recent()).toHaveLength(1);
  });

  test('질의가 꺼져 있으면 돌지 않는다', async () => {
    setup({ RESEARCH_ENABLED: 'false' });
    store.insert(normalize({ name: '루틴', question: '질문', projects: 'batch', runAt: '09:00' }));
    wall = at(16, 9, 1);
    await service.tick();
    expect(store.findAll()[0]!.lastRunAt).toBeNull();
  });

  test('목록·수정·켜고 끄기·삭제', async () => {
    setup();
    await call('POST', '/api/routines', form);
    wall = at(16, 10, 0);
    let list = (await call('GET', '/api/routines')).body;
    expect(list.days).toEqual(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
    expect(list.routines).toEqual([
      {
        id: 1,
        name: '주간 정리',
        question: '배치 잡 목록 정리',
        projects: ['batch', 'api@develop'],
        model: null,
        effort: null,
        verify: null,
        days: ['MON', 'WED'],
        runAt: '09:00',
        notify: true,
        enabled: true,
        lastRunAt: null,
        lastJobId: null,
        nextRunAt: at(16, 9, 0).toISOString(), // 오늘 치를 아직 따라잡지 않았다
      },
    ]);

    // 끄기(화면은 같은 값에 enabled 만 바꿔 보낸다)
    expect((await call('POST', '/api/routines', { ...form, id: '1', enabled: 'false', verify: 'true' })).body.ok).toBe(true);
    list = (await call('GET', '/api/routines')).body;
    expect(list.routines[0]).toMatchObject({ enabled: false, verify: true, nextRunAt: null });

    expect((await call('POST', '/api/routines', { ...form, id: '9' })).body).toEqual({ ok: false, result: '루틴 #9 이 없습니다.' });
    expect((await call('POST', '/api/routines', { ...form, runAt: '9시' })).body).toEqual({
      ok: false,
      result: '실행 시각은 HH:mm 형식(예: 09:00)으로 입력하세요.',
    });
    expect((await call('POST', '/api/routines', { name: '이름만' })).status).toBe(400);

    expect((await call('POST', '/api/routines/delete', { id: '1' })).body).toEqual({ ok: true, result: '루틴을 삭제했습니다' });
    expect((await call('POST', '/api/routines/delete', { id: '1' })).body).toEqual({ ok: false, result: '루틴 #1 이 없습니다' });
    expect((await call('GET', '/api/routines')).body.routines).toEqual([]);
  });

  test(`${MAX_ROUTINES}개까지 등록할 수 있다`, async () => {
    setup();
    for (let i = 0; i < MAX_ROUTINES; i++) {
      store.insert(normalize({ name: `루틴 ${i}`, question: '질문', projects: 'batch', runAt: '09:00' }));
    }
    expect((await call('POST', '/api/routines', form)).body).toEqual({
      ok: false,
      result: `루틴은 ${MAX_ROUTINES}개까지 등록할 수 있습니다.`,
    });
  });

  test('지금 실행: 접수한 질의 id 를 돌려준다', async () => {
    setup();
    await call('POST', '/api/routines', { ...form, projects: 'batch' });
    h.agent.script.push(result(DOC));
    expect((await call('POST', '/api/routines/run', { id: '1' })).body).toEqual({ ok: true, result: '질의 #1 로 접수했습니다', jobId: 1 });
    expect(store.find(1)!.lastJobId).toBe(1);
    expect((await call('POST', '/api/routines/run', { id: '7' })).body).toEqual({ ok: false, result: '루틴 #7 이 없습니다.' });
    await h.settle();

    // 대상 프로젝트에서 빠진 루틴은 이유를 알린다
    store.update(1, normalize({ name: '주간 정리', question: '질문', projects: 'gone/repo', runAt: '09:00' }));
    expect((await call('POST', '/api/routines/run', { id: '1' })).body).toMatchObject({
      ok: false,
      result: expect.stringContaining('대상 프로젝트가 아닙니다'),
    });
  });
});
