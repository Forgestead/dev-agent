import { afterEach, describe, expect, test } from 'bun:test';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { ABORTED, DONE, eventId, FAILED, isActive, isIssueDraft, jobView, NEW, projectList, RUNNING } from '../src/research/job.ts';
import { type NewJob, ResearchJobStore } from '../src/research/job-store.ts';

const databases: AppDatabase[] = [];
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

const START = Date.UTC(2026, 10, 16, 0, 0, 0);

/** 시각이 호출마다 1초씩 가는 저장소. */
function store(): ResearchJobStore {
  const d = openMemoryDatabase();
  databases.push(d);
  let t = START;
  return new ResearchJobStore(d.db, () => (t += 1000));
}

const root = (question = '배치 잡 목록'): NewJob => ({
  parentId: null,
  rootId: 0,
  question,
  projects: 'acme/batch',
  model: 'opus',
  effort: 'high',
  claudeSessionId: null,
  notify: false,
  requester: 'dashboard',
  verify: true,
  kind: 'doc',
});
const followup = (parentId: number, rootId: number, question = '후속'): NewJob => ({
  ...root(question),
  parentId,
  rootId,
  claudeSessionId: 'sid-1',
});

describe('질의 저장소', () => {
  test('루트는 rootId 가 자기 id, 후속 질문은 루트의 id', () => {
    const s = store();
    const a = s.insert(root());
    expect(a.rootId).toBe(a.id);
    expect(s.find(a.id)!.rootId).toBe(a.id);
    expect(a.state).toBe(NEW);
    expect(a.turns).toBe(0);
    expect(a.kind).toBe('doc');
    expect(a.attachments).toBeNull();

    const b = s.insert(followup(a.id, a.id));
    expect(b.rootId).toBe(a.id);
    expect(b.parentId).toBe(a.id);
    expect(s.findThread(a.id).map((j) => j.id)).toEqual([a.id, b.id]);
    expect(s.find(999)).toBeNull();
  });

  test('통째로 쓰면 결과·시각이 남고 고친 시각이 객체에도 반영된다', () => {
    const s = store();
    const a = s.insert(root());
    const before = a.updatedAt.getTime();
    a.state = DONE;
    a.resultMd = '# 문서';
    a.turns = 12;
    a.inputTokens = 1000;
    a.outputTokens = 200;
    a.elapsedMs = 30_000;
    a.verifyState = 'PASS';
    a.verifyMd = '## 판정\nPASS';
    a.startedAt = new Date(START + 5000);
    a.finishedAt = new Date(START + 9000);
    expect(s.update(a)).toBe(true);
    expect(a.updatedAt.getTime()).toBeGreaterThan(before);

    const read = s.find(a.id)!;
    expect(read).toEqual(a);
    expect(s.update({ ...a, id: 999 })).toBe(false);
  });

  test('대기열은 오래된 것부터', () => {
    const s = store();
    const a = s.insert(root('a'));
    const b = s.insert(root('b'));
    expect(s.findNextNew()!.id).toBe(a.id);
    a.state = RUNNING;
    s.update(a);
    expect(s.findNextNew()!.id).toBe(b.id);
    expect(s.findByState(RUNNING).map((j) => j.id)).toEqual([a.id]);
    b.state = ABORTED;
    s.update(b);
    expect(s.findNextNew()).toBeNull();
  });

  test('루트 목록: 최신 순, 후속 질문 제외, 본문은 싣지 않는다', () => {
    const s = store();
    const a = s.insert(root('a'));
    s.insert(followup(a.id, a.id));
    const b = s.insert(root('b'));
    a.resultMd = '긴 문서';
    a.verifyMd = '검증 보고';
    s.update(a);

    const roots = s.findRoots(10);
    expect(roots.map((j) => j.id)).toEqual([b.id, a.id]);
    expect(roots[1]!.resultMd).toBeNull();
    expect(roots[1]!.verifyMd).toBeNull();
    expect(s.findRoots(1).map((j) => j.id)).toEqual([b.id]);
  });

  test('스레드 요약: 후속 수, 마지막 항목의 상태, 가장 늦게 바뀐 시각', () => {
    const s = store();
    const a = s.insert(root('a'));
    a.state = DONE;
    s.update(a);
    const a2 = s.insert(followup(a.id, a.id));
    a2.state = FAILED;
    s.update(a2);
    const a3 = s.insert(followup(a2.id, a.id));
    const b = s.insert(root('b'));

    const sum = new Map(s.summaries([a.id, b.id]).map((x) => [x.id, x]));
    expect(sum.get(a.id)!.followups).toBe(2);
    expect(sum.get(a.id)!.state).toBe(NEW); // 마지막 항목(a3)의 상태
    expect(sum.get(a.id)!.updatedAt).toEqual(s.find(a3.id)!.updatedAt);
    expect(sum.get(b.id)).toMatchObject({ followups: 0, state: NEW });
    expect(s.summaries([])).toEqual([]);
  });

  test('스레드가 끝난 시각: 진행 중인 항목이 있으면 없음, 아니면 가장 늦은 종료 시각', () => {
    const s = store();
    const a = s.insert(root());
    expect(s.threadDoneAt(a.id)).toBeNull(); // NEW
    a.state = DONE;
    a.finishedAt = new Date(START + 60_000);
    s.update(a);
    expect(s.threadDoneAt(a.id)).toEqual(new Date(START + 60_000));

    const b = s.insert(followup(a.id, a.id));
    expect(s.threadDoneAt(a.id)).toBeNull(); // 후속 질문이 대기 중
    b.state = FAILED;
    b.finishedAt = new Date(START + 120_000);
    s.update(b);
    expect(s.threadDoneAt(a.id)).toEqual(new Date(START + 120_000));

    // 종료 시각이 없는 끝난 항목은 고친 시각으로 본다
    const other = s.insert(root('다른 스레드'));
    other.state = ABORTED;
    s.update(other);
    expect(s.threadDoneAt(other.id)).toEqual(other.updatedAt);
    expect(s.threadDoneAt(999)).toBeNull();
  });

  test('첨부 이름을 적고 비운다 — 고친 시각은 그대로', () => {
    const s = store();
    const a = s.insert(root());
    const at = s.find(a.id)!.updatedAt;
    s.setAttachments(a.id, '1.png,2.jpg');
    expect(s.find(a.id)!.attachments).toBe('1.png,2.jpg');
    expect(s.find(a.id)!.updatedAt).toEqual(at);
    s.setAttachments(a.id, null);
    expect(s.find(a.id)!.attachments).toBeNull();
    s.setAttachments(999, 'x'); // 없는 질의는 아무 일도 없다
  });
});

describe('질의 항목', () => {
  test('화면 모양: 시각은 ISO 문자열, active 가 붙는다', () => {
    const s = store();
    const a = s.insert(root());
    const view = jobView(a);
    expect(view.createdAt).toBe(a.createdAt.toISOString());
    expect(view.startedAt).toBeNull();
    expect(view.finishedAt).toBeNull();
    expect(view.active).toBe(true);
    expect(jobView({ ...a, state: DONE, finishedAt: new Date(START) })).toMatchObject({
      active: false,
      finishedAt: new Date(START).toISOString(),
    });
  });

  test('진행 중·이슈 초안·프로젝트 목록·이벤트 id', () => {
    expect([NEW, RUNNING, DONE, FAILED, ABORTED].map((state) => isActive({ state }))).toEqual([true, true, false, false, false]);
    expect(isIssueDraft({ kind: 'issue' })).toBe(true);
    expect(isIssueDraft({ kind: 'doc' })).toBe(false);
    expect(projectList(' acme/batch , acme/api@release/1.0 ,, ')).toEqual(['acme/batch', 'acme/api@release/1.0']);
    expect(projectList(null)).toEqual([]);
    expect(eventId(7)).toBe(1_000_000_007);
  });
});
