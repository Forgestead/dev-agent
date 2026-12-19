import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { AgentError, type RunRequest, type RunResult, UsageLimitError } from '../src/agent/coding-agent.ts';
import { ABORTED, DONE, FAILED, NEW, RUNNING } from '../src/research/job.ts';
import { MAX_QUESTION } from '../src/research/service.ts';
import { result } from './support/issue-harness.ts';
import { DOC, FAIL, PASS, png, type ResearchHarness, researchHarness } from './support/research-harness.ts';

let h: ResearchHarness;

afterEach(() => {
  h?.close();
});

/** 밖에서 풀어 주는 에이전트 단계(겹침 시험용). */
function held(): {
  step: (request: RunRequest) => Promise<RunResult>;
  started: Promise<void>;
  finish(r: RunResult): void;
  fail(e: Error): void;
} {
  let finish!: (r: RunResult) => void;
  let fail!: (e: Error) => void;
  let begun!: () => void;
  const started = new Promise<void>((r) => (begun = r));
  const done = new Promise<RunResult>((res, rej) => {
    finish = res;
    fail = rej;
  });
  return {
    step: () => {
      begun();
      return done;
    },
    started,
    finish,
    fail,
  };
}

describe('질의 접수', () => {
  test('TC-026 대상 프로젝트가 아닌 저장소는 받지 않는다', async () => {
    h = researchHarness({ projects: ['acme/batch'] });
    await expect(h.service.submit({ question: '목록', projects: ['other/secret'] })).rejects.toThrow(
      "'other/secret' 는 대상 프로젝트가 아닙니다",
    );
    await expect(h.service.normalizeProjects(['acme/batch', 'evil/repo'], false)).rejects.toThrow('대상 프로젝트가 아닙니다');
    expect(h.jobs.findRoots(10)).toHaveLength(0);
    expect(h.github.calls.filter((c) => c.startsWith('project other'))).toHaveLength(0); // 대상 밖은 GitHub 에 묻지도 않는다
  });

  test('마지막 마디로 가리킬 수 있고, 여럿에 걸리면 전체 경로를 요구한다', async () => {
    h = researchHarness({ projects: ['acme/shop/batch', 'acme/scheduler', 'other/batch'] });
    expect(await h.service.normalizeProjects(['Scheduler'], false)).toEqual(['acme/scheduler']);
    expect(await h.service.normalizeProjects(['ACME/shop/BATCH'], false)).toEqual(['acme/shop/batch']);
    await expect(h.service.normalizeProjects(['batch'], false)).rejects.toThrow(
      "'batch' 에 해당하는 프로젝트가 여러 개입니다: [acme/shop/batch, other/batch]",
    );
    expect(await h.service.normalizeProjects(['scheduler', ' ', null, 'acme/scheduler'], false)).toEqual(['acme/scheduler']); // 같은 항목은 한 번
  });

  test('브랜치: 기본 브랜치는 표기를 생략하고, 없는 브랜치는 거부하고, 같은 프로젝트의 다른 브랜치는 함께 받는다', async () => {
    h = researchHarness();
    h.github.branchNames.set('acme/batch', ['main', 'develop', 'feature/123']);
    expect(await h.service.normalizeProjects(['batch@main'], true)).toEqual(['acme/batch']);
    expect(await h.service.normalizeProjects(['batch@develop', 'batch', 'batch@feature/123'], true)).toEqual([
      'acme/batch@develop',
      'acme/batch',
      'acme/batch@feature/123',
    ]);
    await expect(h.service.normalizeProjects(['batch@nope'], true)).rejects.toThrow("'acme/batch' 에 'nope' 브랜치가 없습니다.");
    // 확인하지 않을 때는 GitHub 를 부르지 않고 표기 그대로
    h.github.calls.length = 0;
    expect(await h.service.normalizeProjects(['batch@nope'], false)).toEqual(['acme/batch@nope']);
    expect(h.github.calls).toEqual([]);
  });

  test('받을 수 없는 입력', async () => {
    h = researchHarness();
    await expect(h.service.submit({ question: '  ', projects: ['batch'] })).rejects.toThrow('질문을 입력하세요.');
    await expect(h.service.submit({ question: 'x'.repeat(MAX_QUESTION + 1), projects: ['batch'] })).rejects.toThrow(
      '질문이 너무 깁니다(4000자 이내).',
    );
    await expect(h.service.submit({ question: '목록', projects: [] })).rejects.toThrow('대상 프로젝트를 하나 이상 고르세요.');
    await expect(h.service.submit({ question: '목록', projects: ['batch'], model: 'gpt' })).rejects.toThrow('모델은 [');
    await expect(h.service.submit({ question: '목록', projects: ['batch'], effort: 'extreme' })).rejects.toThrow('노력 단계는 [');
    await expect(h.service.submit({ question: '목록', projects: ['batch'], attachments: ['없는-파일.png'] })).rejects.toThrow(
      '첨부 이미지를 찾을 수 없습니다',
    );
    await expect(h.service.submit({ question: '이어서', parentId: 99 })).rejects.toThrow('이어갈 질의를 찾을 수 없습니다: #99');
    expect(h.jobs.findRoots(10)).toHaveLength(0);
  });

  test('꺼져 있으면 받지 않는다(질의 설정 또는 이슈 에이전트 설정)', async () => {
    h = researchHarness({ env: { RESEARCH_ENABLED: 'false' } });
    expect(h.service.enabled).toBe(false);
    await expect(h.service.submit({ question: '목록', projects: ['batch'] })).rejects.toThrow('질의 워크플로우가 비활성 상태입니다');
    expect(() => h.service.stageAttachment(png())).toThrow('질의 워크플로우가 비활성 상태입니다.');
    h.close();
    h = researchHarness({ env: { ISSUE_ENABLED: 'false' } });
    expect(h.service.enabled).toBe(false);
  });

  test('모델·노력을 주지 않으면 「기획」 단계의 값, 질의 설정이 있으면 그 값', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC));
    const a = await h.service.submit({ question: '목록', projects: ['batch'] });
    expect([a.model, a.effort, a.verify, a.kind, a.rootId]).toEqual(['opus', 'high', false, 'doc', a.id]);
    const b = await h.service.submit({
      question: '목록',
      projects: ['batch'],
      model: ' Sonnet ',
      effort: 'LOW',
      verify: true,
      kind: 'issue',
    });
    expect([b.model, b.effort, b.verify, b.kind]).toEqual(['sonnet', 'low', true, 'issue']);
    await h.settle().catch(() => {});
    h.close();
    h = researchHarness({ env: { RESEARCH_MODEL: 'haiku', RESEARCH_EFFORT: 'medium', RESEARCH_VERIFY: 'true' } });
    h.agent.script.push(result(DOC), result(PASS));
    const c = await h.service.submit({ question: '목록', projects: ['batch'] });
    expect([c.model, c.effort, c.verify]).toEqual(['haiku', 'medium', true]);
    await h.settle();
  });
});

describe('질의 실행', () => {
  test('첫 질문: 읽기 전용 작업트리에서 새 세션으로 돌리고 문서를 남긴다', async () => {
    h = researchHarness({ projects: ['acme/batch', 'acme/api'] });
    h.github.branchNames.set('acme/api', ['main', 'develop']);
    h.agent.script.push(result(`\n${DOC}\n`, { turns: 7, inputTokens: 100, cacheReadTokens: 50, outputTokens: 30, elapsedMs: 65_400 }));
    const j = await h.service.submit({ question: 'Batch job 목록 정리해줘', projects: ['batch', 'api@develop'], requester: 'dashboard' });
    await h.settle();

    const done = h.job(j.id);
    expect(done.state).toBe(DONE);
    expect(done.resultMd).toBe(DOC);
    expect(done.claudeSessionId).toBe('sid-1');
    expect([done.turns, done.outputTokens, done.elapsedMs]).toEqual([7, 30, 65_400]);
    expect(done.inputTokens).toBe(150);
    expect(done.finishedAt).not.toBeNull();
    expect(done.verifyState).toBeNull();

    const [req] = h.agent.requests;
    expect(req!.cwd).toBe(join(h.git.root, 'acme__batch__ref', 'main'));
    expect([req!.sessionId, req!.resume, req!.stage]).toEqual(['sid-1', false, 'ANALYZE']);
    expect(req!.allowedTools).toContain('Read');
    // 작업 디렉터리(첫 저장소) 밖에서 읽을 수 있는 곳은 함께 볼 저장소뿐이다(3.8.2 — 엔진이 그 폴더만 연다)
    expect(req!.readDirs).toEqual([resolve(join(h.git.root, 'acme__api__ref', 'develop'))]);
    expect(req!.overrides).toEqual({ model: 'opus', effort: 'high', timeoutMs: 1_800_000, maxTurns: 60, source: 'research' });
    expect(req!.prompt).toBe('다음 질문에 대해 프로젝트 소스를 조사해 문서로 정리해 주세요.\n\n--- 질문 ---\nBatch job 목록 정리해줘');
    expect(req!.systemAppend).toContain('함께 볼 프로젝트');
    expect(req!.systemAppend).toContain('- acme/api (develop): ');
    expect(h.git.calls).toEqual(['prepareReference acme/batch@main', 'prepareReference acme/api@develop']);

    const log = h.log(j.id);
    expect(log[0]).toBe('STATE 리서치 접수 → NEW');
    expect(log).toContain('INFO 질문: Batch job 목록 정리해줘');
    expect(log).toContain('STATE NEW → RUNNING');
    expect(log).toContain('CLAUDE ▶ 질의 시작 (opus/high, 상한 30분/60턴)');
    expect(log).toContain('CLAUDE ■ 질의 완료 · 7턴 · 토큰 in=150 out=30 · 65s');
    expect(log.at(-1)).toBe('STATE RUNNING → DONE');

    const [notice] = h.notifications.recent();
    expect([notice!.kind, notice!.level, notice!.title, notice!.link]).toEqual([
      'research',
      'ok',
      `리서치 #${j.id} 완료: Batch job 목록 정리해줘`,
      `/research#r=${j.id}`,
    ]);
    expect(h.sent).toEqual([]); // 화면에서 올린 질문은 메신저로 알리지 않는다
    expect(h.service.busy()).toBe(false);
  });

  test('후속 질문: 첫 질문의 세션을 이어 쓰고 프로젝트·모델을 물려받는다', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC), result('# 후속\n## 요약\n더 자세히'));
    const root = await h.service.submit({
      question: '목록',
      projects: ['batch'],
      model: 'sonnet',
      effort: 'low',
      verify: true,
      kind: 'issue',
    });
    h.agent.script.splice(1, 0, result(PASS));
    await h.settle();
    // 검증을 켠 첫 질문: 작성 → 검증(PASS)
    expect(h.job(root.id).verifyState).toBe('PASS');

    h.agent.script.push(result(PASS));
    const next = await h.service.submit({ question: '더 자세히', parentId: root.id, model: 'haiku', projects: ['ignored'] });
    expect([next.rootId, next.parentId, next.projects, next.model, next.effort, next.claudeSessionId]).toEqual([
      root.id,
      root.id,
      'acme/batch',
      'sonnet',
      'low',
      'sid-1',
    ]);
    expect(next.verify).toBe(true); // 검증 여부는 첫 질문의 값
    expect(next.kind).toBe('doc'); // 결과 형식은 물려받지 않는다
    await h.settle();

    const req = h.agent.requests[2]!;
    expect([req.sessionId, req.resume]).toEqual(['sid-1', true]);
    expect(req.prompt).toStartWith('앞선 조사에 이어지는 추가 질문입니다.');
    expect(h.log(next.id)).toContain('CLAUDE ▶ 질의 이어서 시작 (sonnet/low, 상한 30분/60턴)');
    expect(h.log(next.id)[0]).toBe('STATE 후속 질문 접수 → NEW');
    expect(h.job(next.id).state).toBe(DONE);

    // 세 번째 질문은 마지막 항목 뒤에 붙는다
    h.agent.script.push(result(DOC));
    const third = await h.service.submit({ question: '하나 더', parentId: root.id, verify: false });
    expect(third.parentId).toBe(next.id);
    await h.settle();
    expect(h.jobs.findThread(root.id).map((x) => x.id)).toEqual([root.id, next.id, third.id]);
  });

  test('앞 질문이 진행 중이거나 세션이 없는 스레드에는 후속 질문을 받지 않는다', async () => {
    h = researchHarness();
    const run = held();
    h.agent.script.push(run.step);
    const root = await h.service.submit({ question: '목록', projects: ['batch'] });
    await run.started;
    expect(h.job(root.id).state).toBe(RUNNING);
    await expect(h.service.submit({ question: '이어서', parentId: root.id })).rejects.toThrow('이 스레드의 이전 질문이 아직 진행 중입니다');
    run.fail(new AgentError('claude(agent) 실패 (exit=1): 끊김'));
    await h.settle();
    expect(h.job(root.id).state).toBe(FAILED);

    // 실행되지 않고 닫힌 첫 질문(세션 없음)
    h.usage.limited = true;
    const queued = await h.service.submit({ question: '대기', projects: ['batch'] });
    expect(h.service.abort(queued.id)).toBe(`#${queued.id} 중단 요청을 접수했습니다.`);
    await expect(h.service.submit({ question: '이어서', parentId: queued.id })).rejects.toThrow('이 스레드는 이어갈 세션이 없습니다');
  });

  test('첫 질문이 Claude 에 닿지 못한 스레드: 후속 질문은 새 세션으로 처음부터 묻고, 다음 질문은 그 세션을 잇는다', async () => {
    h = researchHarness();
    h.git.failing.set('prepareReference', new Error('git fetch 실패'));
    const root = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    expect([h.job(root.id).state, h.job(root.id).claudeSessionId]).toEqual([FAILED, 'sid-1']);
    h.git.failing.delete('prepareReference');

    h.agent.script.push(new AgentError('claude(agent) 실패 (exit=1): No conversation found with session ID: sid-1'), result(DOC));
    const next = await h.service.submit({ question: '이어서', parentId: root.id });
    await h.settle();
    const [first, again] = h.agent.requests;
    expect([first!.sessionId, first!.resume]).toEqual(['sid-1', true]);
    expect([again!.sessionId, again!.resume]).toEqual(['sid-2', false]);
    expect(again!.prompt).toStartWith('다음 질문에 대해');
    expect(h.log(next.id)).toContain('INFO 이전 대화 세션을 찾지 못해 새 세션으로 시작합니다(앞선 대화 맥락 없음)');
    expect([h.job(next.id).state, h.job(next.id).claudeSessionId]).toEqual([DONE, 'sid-2']);
    expect(h.job(root.id).claudeSessionId).toBe('sid-2');

    h.agent.script.push(result(DOC));
    const third = await h.service.submit({ question: '하나 더', parentId: root.id });
    await h.settle();
    expect([h.agent.requests[2]!.sessionId, h.agent.requests[2]!.resume]).toEqual(['sid-2', true]);
    expect(h.job(third.id).state).toBe(DONE);
  });

  test('세션이 없다는 오류가 아니거나 첫 질문이면 다시 시도하지 않는다', async () => {
    h = researchHarness();
    h.agent.script.push(new AgentError('claude(agent) 실패 (exit=1): No conversation found with session ID: sid-1'));
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    expect(h.job(j.id).state).toBe(FAILED);
    expect(h.agent.requests).toHaveLength(1);
  });

  test('이슈 초안: 요청 글이 이슈 틀을 쓴다', async () => {
    h = researchHarness();
    h.agent.script.push(result('# 로그인 오류 수정\n## 배경\n…'));
    const j = await h.service.submit({ question: '로그인 오류', projects: ['batch'], kind: 'issue' });
    await h.settle();
    expect(h.agent.requests[0]!.prompt).toStartWith('다음 요청에 대해 프로젝트 소스를 조사한 뒤, 결과를 GitHub 이슈 초안으로');
    expect(h.job(j.id).kind).toBe('issue');
  });

  test('첨부 이미지: 질의 폴더로 옮기고 경로를 프롬프트에 적는다', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC));
    const a = h.service.stageAttachment(png());
    const b = h.service.stageAttachment(png());
    const j = await h.service.submit({ question: '이 화면', projects: ['batch'], attachments: [a, b, a] });
    expect(j.attachments).toBe('1.png,2.png');
    expect(h.job(j.id).attachments).toBe('1.png,2.png');
    await h.settle();
    const file = h.service.attachmentFile(j.id, '1.png');
    expect(file).toBe(join(h.attachRoot, String(j.id), '1.png'));
    expect(h.agent.requests[0]!.prompt).toContain('--- 첨부 이미지 ---');
    expect(h.agent.requests[0]!.prompt).toContain(`- ${join(h.attachRoot, String(j.id), '2.png').replaceAll('\\', '/')}`);
    expect(h.log(j.id)).toContain('INFO 첨부 이미지 2개');
    // 첨부는 작업 디렉터리 밖이다 — 이 질의의 첨부 폴더만 읽게 연다
    expect(h.agent.requests[0]!.readDirs).toEqual([join(h.attachRoot, String(j.id))]);
    expect(h.service.attachmentFile(j.id, '../1.png')).toBeNull();
  });

  test('후속 질문은 스레드의 앞 질문 첨부도 읽게 연다(같은 세션 맥락에 그 경로가 남아 있다)', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC));
    const root = await h.service.submit({ question: '이 화면', projects: ['batch'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    // 첨부 없는 후속 질문: 「그 스크린샷 다시 봐」가 앞 질문의 첨부를 읽어야 한다
    h.agent.script.push(result(DOC));
    const next = await h.service.submit({ question: '그 스크린샷 다시 봐', parentId: root.id });
    await h.settle();
    expect(h.job(next.id).attachments ?? '').toBe('');
    expect(h.agent.requests[1]!.readDirs).toEqual([join(h.attachRoot, String(root.id))]);
    // 후속 질문에도 첨부가 있으면 둘 다
    h.agent.script.push(result(DOC));
    const third = await h.service.submit({ question: '이것도', parentId: root.id, attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    expect(h.agent.requests[2]!.readDirs).toEqual([join(h.attachRoot, String(root.id)), join(h.attachRoot, String(third.id))]);
    // 다른 스레드의 첨부는 열지 않는다
    h.agent.script.push(result(DOC));
    const other = await h.service.submit({ question: '다른 질문', projects: ['batch'] });
    await h.settle();
    expect(h.agent.requests[3]!.readDirs).toEqual([]);
    expect(other.rootId).toBe(other.id);
  });

  test('첨부를 옮기지 못하면 접수하지 않는다(질의가 대기열에 남지 않는다)', async () => {
    h = researchHarness();
    const a = h.service.stageAttachment(png());
    mkdirSync(h.attachRoot, { recursive: true });
    writeFileSync(join(h.attachRoot, '1'), 'x'); // 질의 #1 의 첨부 폴더 자리를 파일이 막는다
    await expect(h.service.submit({ question: '이 화면', projects: ['batch'], attachments: [a] })).rejects.toThrow('첨부 저장 실패');
    expect(h.jobs.find(1)).toBeNull();
    h.service.tick();
    await h.settle();
    expect(h.agent.requests).toHaveLength(0);
    // 다시 올리면 받는다(다음 번호, 막던 파일과 무관)
    h.agent.script.push(result(DOC));
    const j = await h.service.submit({ question: '이 화면', projects: ['batch'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    expect(h.job(j.id).state).toBe(DONE);
  });

  test('한 번에 하나씩, 접수한 순서대로 돌린다', async () => {
    h = researchHarness();
    const first = held();
    h.agent.script.push(first.step, result('# 둘째'));
    const a = await h.service.submit({ question: '첫째', projects: ['batch'] });
    const b = await h.service.submit({ question: '둘째', projects: ['batch'] });
    await first.started;
    expect([h.job(a.id).state, h.job(b.id).state]).toEqual([RUNNING, NEW]);
    expect(h.service.busy()).toBe(true);
    expect(h.agent.requests).toHaveLength(1);
    first.finish(result('# 첫째'));
    await h.settle();
    expect([h.job(a.id).state, h.job(b.id).state]).toEqual([DONE, DONE]);
    expect(h.agent.requests.map((r) => r.sessionId)).toEqual(['sid-1', 'sid-2']);
  });

  test('오류로 끝난 결과·실행 실패는 FAILED 로 닫고 다음 질의로 넘어간다', async () => {
    h = researchHarness();
    h.agent.script.push(result('API Error: overloaded', { error: true }), new AgentError('claude(agent) 실패 (exit=1): 끊김'), result(DOC));
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });
    const c = await h.service.submit({ question: '셋', projects: ['batch'] });
    await h.settle();
    expect([h.job(a.id).state, h.job(a.id).lastError]).toEqual([FAILED, 'Claude 오류: API Error: overloaded']);
    expect(h.log(a.id)).toContain('CLAUDE ■ 질의 완료 · 3턴 · 토큰 in=100 out=20 · 12s · 오류');
    expect([h.job(b.id).state, h.job(b.id).lastError]).toEqual([FAILED, 'claude(agent) 실패 (exit=1): 끊김']);
    expect(h.job(c.id).state).toBe(DONE);
    expect(h.notifications.recent().map((n) => n.level)).toEqual(['ok', 'err', 'err']);
  });

  test('저장소 준비가 실패하면 FAILED', async () => {
    h = researchHarness();
    h.git.failing.set('prepareReference', new Error('git fetch 실패'));
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    expect([h.job(j.id).state, h.job(j.id).lastError]).toEqual([FAILED, 'git fetch 실패']);
    expect(h.agent.requests).toHaveLength(0);
  });

  test('결과가 길면 상한에서 자른다', async () => {
    h = researchHarness({ env: { RESEARCH_MAX_RESULT_CHARS: '100' } });
    h.agent.script.push(result('가'.repeat(150)));
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    expect(h.job(j.id).resultMd).toBe(`${'가'.repeat(100)}\n\n…(결과가 길어 100자에서 잘랐습니다)`);
  });

  test('실행 뒤 참고 작업트리에 변경이 생겼으면 되돌리고 기록한다', async () => {
    h = researchHarness();
    const dir = join(h.git.root, 'acme__batch__ref', 'main');
    h.agent.script.push(() => {
      h.git.refChanges.set(dir, '?? notes.txt');
      return result(DOC);
    });
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    expect(h.git.refResets).toEqual([dir]);
    expect(h.log(j.id)).toContain('ERROR ⚠ 저장소 acme/batch 에 변경이 생겨 되돌렸습니다(읽기 전용)');
    expect(h.job(j.id).state).toBe(DONE);
  });
});

describe('사용량 한도', () => {
  test('한도 동안은 대기열에 두고 한 번만 알린다. 풀리면 주기 작업이 시작한다', async () => {
    h = researchHarness();
    h.usage.limited = true;
    h.usage.untilText = '14:20';
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    h.service.tick();
    await h.settle();
    expect(h.job(j.id).state).toBe(NEW);
    expect(h.agent.requests).toHaveLength(0);
    expect(h.log(j.id).filter((l) => l.includes('사용량 한도'))).toEqual(['INFO Claude 사용량 한도 — 리셋(14:20) 뒤 자동 시작']);

    h.usage.limited = false;
    h.agent.script.push(result(DOC));
    h.service.tick();
    await h.settle();
    expect(h.job(j.id).state).toBe(DONE);
  });

  test('실행 중에 한도에 닿으면 NEW 로 되돌리고 곧바로 다시 집지 않는다', async () => {
    h = researchHarness();
    h.usage.untilText = '14:20';
    // 실제로는 한도 신호를 받은 엔진이 사용량 기록에 한도를 남긴다 → 그 뒤의 접수·주기 작업이 같은 질의를 다시 집지 않는다
    h.agent.script.push(() => {
      h.usage.limited = true;
      throw new UsageLimitError("You've hit your session limit", new Date(Date.UTC(2026, 10, 16, 5, 20)), 2);
    });
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });
    await h.settle();
    const back = h.job(a.id);
    expect([back.state, back.startedAt, back.finishedAt]).toEqual([NEW, null, null]);
    expect(back.lastError).toStartWith('Claude 사용량 한도 도달');
    expect(h.log(a.id)).toContain('STATE RUNNING → NEW (사용량 한도, 리셋 14:20 뒤 자동 재시작)');
    expect(h.job(b.id).state).toBe(NEW);
    expect(h.agent.requests).toHaveLength(1); // 같은 질의를 맴돌며 다시 돌리지 않는다
    expect(h.notifications.recent()).toHaveLength(0);

    h.service.tick();
    await h.settle();
    expect(h.agent.requests).toHaveLength(1);

    // 한도가 풀리면 주기 작업이 다시 시작한다. 첫 질문은 세션을 새로 만든다
    h.usage.limited = false;
    h.agent.script.push(result(DOC), result(DOC));
    h.service.tick();
    await h.settle();
    expect([h.job(a.id).state, h.job(b.id).state]).toEqual([DONE, DONE]);
    expect(h.agent.requests.map((r) => [r.sessionId, r.resume])).toEqual([
      ['sid-1', false],
      ['sid-2', false],
      ['sid-3', false],
    ]);
  });
});

describe('2차 검증', () => {
  const verifyOn = { env: { RESEARCH_VERIFY: 'true' } };

  test('PASS: 독립 세션(「테스트」 모델)이 검증하고 문서는 그대로', async () => {
    h = researchHarness(verifyOn);
    h.agent.script.push(
      result(DOC, { turns: 5, inputTokens: 100, outputTokens: 20, elapsedMs: 10_000 }),
      result(PASS, { turns: 2, inputTokens: 40, outputTokens: 5, elapsedMs: 3_000 }),
    );
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    const done = h.job(j.id);
    expect([done.state, done.verifyState, done.resultMd, done.verifyMd]).toEqual([DONE, 'PASS', DOC, PASS]);
    expect([done.turns, done.inputTokens, done.outputTokens, done.elapsedMs]).toEqual([7, 140, 25, 13_000]); // 검증 비용을 더한다
    const v = h.agent.requests[1]!;
    expect([v.sessionId, v.resume, v.stage]).toEqual(['sid-2', false, 'ANALYZE']);
    expect(v.overrides).toEqual({ model: 'haiku', effort: 'low', timeoutMs: 1_800_000, maxTurns: 60, source: 'research' });
    expect(v.systemAppend).toStartWith('당신은 조사 문서의 사실 검증자입니다.');
    expect(v.systemAppend).toContain('\n- acme/batch (main): ');
    // 검증자도 작성 세션과 같은 자리만 읽는다(저장소 하나·첨부 없음 → 밖의 자리 없음)
    expect(v.readDirs).toEqual([]);
    expect(v.prompt).toEndWith(`--- 질문 ---\n목록\n\n--- 검증할 문서 ---\n${DOC}`);
    expect(h.log(j.id)).toContain('CLAUDE ▶ 2차 검증 시작 (haiku/low, 독립 세션)');
    expect(h.log(j.id)).toContain('CLAUDE ■ 2차 검증 완료 · PASS · 2턴 · 토큰 in=40 out=5 · 3s');
  });

  test('FAIL: 지적(「문제」 절)을 작성 세션에 돌려 한 번 고친다', async () => {
    h = researchHarness(verifyOn);
    const fixed = '# Batch job 목록\n## 요약\n총 4개';
    h.agent.script.push(result(DOC), result(FAIL), result(`${fixed}\n`));
    const j = await h.service.submit({ question: '목록', projects: ['batch'] });
    await h.settle();
    const done = h.job(j.id);
    expect([done.state, done.verifyState, done.resultMd, done.verifyMd]).toEqual([DONE, 'FIXED', fixed, FAIL]);
    const fix = h.agent.requests[2]!;
    expect([fix.sessionId, fix.resume]).toEqual(['sid-1', true]);
    expect(fix.overrides!.model).toBe('opus');
    expect(fix.prompt).toEndWith('--- 검증자 지적 ---\n- job 은 4개다(Jobs.java:40 의 d 가 빠졌다)');
    expect(fix.prompt).toContain("'검증 반영:' 으로 시작하는 줄");
    expect(done.turns).toBe(9);
  });

  test('2차 검증과 지적 반영 세션도 작성 세션과 같은 밖의 자리를 연다(PR #46 검수 — 시험 빈틈)', async () => {
    h = researchHarness({ ...verifyOn, projects: ['acme/batch', 'acme/api'] });
    h.github.branchNames.set('acme/api', ['main']);
    h.agent.script.push(result(DOC), result(FAIL), result(DOC));
    const j = await h.service.submit({ question: '목록', projects: ['batch', 'api'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    const expected = [resolve(join(h.git.root, 'acme__api__ref', 'main')), join(h.attachRoot, String(j.id))];
    const [write, verify, revise] = h.agent.requests;
    expect(write!.readDirs).toEqual(expected);
    expect(verify!.readDirs).toEqual(expected);
    expect([revise!.resume, revise!.readDirs]).toEqual([true, expected]);
  });

  test('이슈 초안의 지적 반영은 검증 메모가 섞이지 않는 틀을 쓴다', async () => {
    h = researchHarness(verifyOn);
    h.agent.script.push(result('# 제목\n## 배경\n…'), result(FAIL), result('# 제목\n## 배경\n고침'));
    await h.service.submit({ question: '오류', projects: ['batch'], kind: 'issue' });
    await h.settle();
    expect(h.agent.requests[2]!.prompt).toContain('검증 과정에 대한 언급이나 앞뒤 설명 문장은 넣지 마세요.');
  });

  test('지적 반영이 실패하거나 빈 글이면 원 문서를 주고 FAIL 로 남긴다', async () => {
    h = researchHarness(verifyOn);
    h.agent.script.push(
      result(DOC),
      result(FAIL),
      new AgentError('claude(agent) 실패 (exit=1): 끊김'),
      result(DOC),
      result(FAIL),
      result('  '),
    );
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });
    await h.settle();
    expect([h.job(a.id).state, h.job(a.id).verifyState, h.job(a.id).resultMd]).toEqual([DONE, 'FAIL', DOC]);
    expect(h.log(a.id)).toContain('ERROR 검증 지적 반영 실패(원 문서 제공): claude(agent) 실패 (exit=1): 끊김');
    expect([h.job(b.id).state, h.job(b.id).verifyState, h.job(b.id).resultMd]).toEqual([DONE, 'FAIL', DOC]);
  });

  test('검증을 돌리지 못했거나 판정을 읽지 못하면 문서는 살리고 SKIPPED', async () => {
    h = researchHarness(verifyOn);
    h.agent.script.push(
      result(DOC),
      new AgentError('claude(agent) 상한 초과'),
      result(DOC),
      result('판정을 내리기 어렵습니다'),
      result(DOC),
      result('오류', { error: true }),
    );
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });
    const c = await h.service.submit({ question: '셋', projects: ['batch'] });
    await h.settle();
    expect([h.job(a.id).state, h.job(a.id).verifyState, h.job(a.id).resultMd]).toEqual([DONE, 'SKIPPED', DOC]);
    expect(h.job(a.id).verifyMd).toBe('검증을 실행하지 못했습니다: claude(agent) 상한 초과');
    expect(h.log(a.id)).toContain('ERROR 2차 검증 실행 실패(문서는 그대로 제공): claude(agent) 상한 초과');
    expect([h.job(b.id).state, h.job(b.id).verifyState, h.job(b.id).verifyMd]).toEqual([DONE, 'SKIPPED', '판정을 내리기 어렵습니다']);
    expect([h.job(c.id).state, h.job(c.id).verifyState]).toEqual([DONE, 'SKIPPED']);
    expect(h.agent.requests).toHaveLength(6); // 고치는 세션은 띄우지 않았다
  });

  test('질의마다 검증을 끌 수 있다', async () => {
    h = researchHarness(verifyOn);
    h.agent.script.push(result(DOC));
    const j = await h.service.submit({ question: '목록', projects: ['batch'], verify: false });
    await h.settle();
    expect([h.job(j.id).state, h.job(j.id).verifyState]).toEqual([DONE, null]);
    expect(h.agent.requests).toHaveLength(1);
  });
});

describe('중단', () => {
  test('대기열의 질의는 바로 닫는다', async () => {
    h = researchHarness();
    const run = held();
    h.agent.script.push(run.step);
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });
    await run.started;
    expect(h.service.abort(b.id)).toBe(`#${b.id} 중단 요청을 접수했습니다.`);
    expect([h.job(b.id).state, h.job(b.id).lastError]).toEqual([ABORTED, '사용자 중단(대기열)']);
    expect(h.log(b.id)).toContain(`STATE NEW → ABORTED`);
    run.finish(result(DOC));
    await h.settle();
    expect(h.job(a.id).state).toBe(DONE);
    expect(h.agent.requests).toHaveLength(1);
    expect(h.service.abort(b.id)).toBe(`#${b.id} 는 이미 종료된 질의입니다 (ABORTED).`);
    expect(h.service.abort(999)).toBe('질의를 찾을 수 없습니다: #999');
  });

  test('실행 중인 질의: 세션을 끝내고 ABORTED 로 닫는다(결과가 와도 버린다)', async () => {
    h = researchHarness();
    const run = held();
    h.agent.script.push(run.step, result('# 둘째'));
    h.agent.killable.add('sid-1');
    const a = await h.service.submit({ question: '하나', projects: ['batch'], notify: true, requester: 'messenger' });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });
    await run.started;
    expect(h.service.abort(a.id)).toBe(`#${a.id} 중단 요청을 접수했습니다. (실행 중이던 질의를 종료합니다)`);
    expect(h.agent.killed).toEqual(['sid-1']);
    run.finish(result(DOC));
    await h.settle();
    const done = h.job(a.id);
    expect([done.state, done.resultMd, done.lastError]).toEqual([ABORTED, null, '사용자 중단']);
    expect(h.log(a.id)).toContain('INFO 중단 요청 — 실행 중인 Claude 프로세스 종료');
    expect(h.sent).toEqual([`[질의] #${a.id} 중단: 하나\n사용자 중단\nhttp://localhost:8777/research#r=${a.id}`]);
    expect(h.notifications.recent().find((n) => n.title.includes(`#${a.id}`))!.level).toBe('warn');
    // 다음 질의는 이어서 돈다
    expect(h.job(b.id).state).toBe(DONE);
  });

  test('실행이 끊기며 예외로 끝나도 ABORTED(실패가 아니다)', async () => {
    h = researchHarness();
    const run = held();
    h.agent.script.push(run.step);
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    await run.started;
    h.service.abort(a.id);
    run.fail(new AgentError('claude(agent) 사용자 중단'));
    await h.settle();
    expect([h.job(a.id).state, h.job(a.id).lastError]).toEqual([ABORTED, '사용자 중단']);
  });

  test('검증 중의 중단: 검증자 세션을 끝내고, 고치는 세션을 띄우지 않는다', async () => {
    h = researchHarness({ env: { RESEARCH_VERIFY: 'true' } });
    const verify = held();
    h.agent.script.push(result(DOC), verify.step);
    h.agent.killable.add('sid-2');
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    await verify.started;
    expect(h.service.abort(a.id)).toContain('(실행 중이던 질의를 종료합니다)');
    expect(h.agent.killed).toEqual(['sid-1', 'sid-2']);
    verify.finish(result(FAIL));
    await h.settle();
    expect(h.job(a.id).state).toBe(ABORTED);
    expect(h.agent.requests).toHaveLength(2);
  });
});

describe('기동 정리', () => {
  test('실행 중이던 질의는 실패로 닫고 대기열을 이어서 돌린다', async () => {
    h = researchHarness();
    const stuck = h.jobs.insert({
      parentId: null,
      rootId: 0,
      question: '멈춘 질의',
      projects: 'acme/batch',
      model: 'opus',
      effort: 'high',
      claudeSessionId: 'old',
      notify: false,
      requester: 'dashboard',
      verify: false,
      kind: 'doc',
    });
    stuck.state = RUNNING;
    h.jobs.update(stuck);
    const waiting = h.jobs.insert({
      parentId: null,
      rootId: 0,
      question: '기다리던 질의',
      projects: 'acme/batch',
      model: 'opus',
      effort: 'high',
      claudeSessionId: null,
      notify: false,
      requester: 'dashboard',
      verify: false,
      kind: 'doc',
    });
    h.agent.script.push(result(DOC));
    h.service.start();
    await h.settle();
    expect([h.job(stuck.id).state, h.job(stuck.id).lastError]).toEqual([FAILED, '봇 재기동으로 중단됨']);
    expect(h.job(stuck.id).finishedAt).not.toBeNull();
    expect(h.log(stuck.id)).toEqual(['ERROR 봇 재기동으로 중단됨']);
    expect(h.job(waiting.id).state).toBe(DONE);
  });

  test('꺼져 있으면 대기열을 돌리지 않는다. 실행 중이던 질의는 그래도 닫는다', async () => {
    h = researchHarness({ env: { RESEARCH_ENABLED: 'false' } });
    const insert = (question: string) =>
      h.jobs.insert({
        parentId: null,
        rootId: 0,
        question,
        projects: 'acme/batch',
        model: 'opus',
        effort: 'high',
        claudeSessionId: null,
        notify: false,
        requester: null,
        verify: false,
        kind: 'doc',
      });
    const j = insert('질의');
    const stuck = insert('멈춘 질의');
    stuck.state = RUNNING;
    h.jobs.update(stuck);
    h.service.start();
    h.service.tick();
    await h.settle();
    expect(h.job(j.id).state).toBe(NEW);
    expect([h.job(stuck.id).state, h.job(stuck.id).lastError]).toEqual([FAILED, '봇 재기동으로 중단됨']);
    expect(h.agent.requests).toHaveLength(0);
  });

  test('이 프로세스가 돌리지 않는 RUNNING 질의(기동 정리 전에 남은 것)도 중단하면 닫힌다', async () => {
    h = researchHarness();
    const stuck = h.jobs.insert({
      parentId: null,
      rootId: 0,
      question: '멈춘 질의',
      projects: 'acme/batch',
      model: 'opus',
      effort: 'high',
      claudeSessionId: 'old',
      notify: false,
      requester: null,
      verify: false,
      kind: 'doc',
    });
    stuck.state = RUNNING;
    h.jobs.update(stuck);
    expect(h.service.abort(stuck.id)).toBe(`#${stuck.id} 중단 요청을 접수했습니다.`);
    expect([h.job(stuck.id).state, h.job(stuck.id).lastError]).toEqual([ABORTED, '사용자 중단']);
    expect(h.log(stuck.id)).toContain('STATE RUNNING → ABORTED');
  });
});

describe('메신저', () => {
  test('`질문 …` 접수: 한 줄 안내, 끝나면 요약을 평문으로 알린다', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC));
    const reply = await h.service.submitFromMessenger('batch: 스케줄 job 목록');
    const [root] = h.jobs.findRoots(1);
    expect(reply).toBe(
      `#${root!.id} 접수 (acme/batch · opus/high). 소스를 훑어 문서로 정리한 뒤 알려드립니다(보통 5~20분). 진행: http://localhost:8777/research#r=${root!.id}`,
    );
    expect([root!.notify, root!.requester]).toEqual([true, 'messenger']);
    await h.settle();
    expect(h.sent).toEqual([
      `[질의] #${root!.id} 완료: 스케줄 job 목록\n- 총 3개 job\n전체 문서: http://localhost:8777/research#r=${root!.id}`,
    ]);
  });

  test('요약 절이 없으면 문서 앞부분을, 실패하면 이유를 알린다', async () => {
    h = researchHarness();
    h.agent.script.push(result('절 없는 답'), new AgentError('claude(agent) 실패 (exit=1): 끊김'));
    await h.service.submitFromMessenger('batch: 하나');
    await h.service.submitFromMessenger('batch: 둘');
    await h.settle();
    const [second, first] = h.jobs.findRoots(2);
    expect(h.sent).toEqual([
      `[질의] #${first!.id} 완료: 하나\n절 없는 답\n전체 문서: http://localhost:8777/research#r=${first!.id}`,
      `[질의] #${second!.id} 실패: 둘\nclaude(agent) 실패 (exit=1): 끊김\nhttp://localhost:8777/research#r=${second!.id}`,
    ]);
  });

  test('읽지 못한 명령에는 사용법을 돌려준다', async () => {
    h = researchHarness({ projects: ['acme/batch', 'acme/api'] });
    const usage = await h.service.submitFromMessenger('목록 정리해줘');
    expect(usage).toStartWith('사용법: 질문 <프로젝트[@브랜치][,프로젝트…]>: <질문>');
    expect(usage).toEndWith('\n대상 프로젝트: [acme/batch, acme/api]');
    expect(usage).not.toContain('생략 가능');
    h.close();
    h = researchHarness();
    expect(await h.service.submitFromMessenger('')).toContain("(대상 프로젝트가 1개면 '프로젝트:' 생략 가능)");
  });

  test('질의 알림을 껐으면 메신저로 보내지 않는다(알림함에는 남는다)', async () => {
    h = researchHarness({ channelOn: false });
    h.agent.script.push(result(DOC));
    await h.service.submitFromMessenger('batch: 목록');
    await h.settle();
    expect(h.sent).toEqual([]);
    expect(h.notifications.recent()).toHaveLength(1);
  });
});

describe('조회', () => {
  test('브랜치 목록: 기본 브랜치를 맨 앞에. 검색하면 받은 순서 그대로', async () => {
    h = researchHarness();
    h.github.branchNames.set('acme/batch', ['feature/1', 'develop', 'main', 'feature/2']);
    expect(await h.service.branches('batch@develop', null)).toEqual({
      project: 'acme/batch',
      defaultBranch: 'main',
      branches: ['main', 'feature/1', 'develop', 'feature/2'],
    });
    expect((await h.service.branches('acme/batch', 'feat')).branches).toEqual(['feature/1', 'feature/2']);
    await expect(h.service.branches('', null)).rejects.toThrow('프로젝트를 지정하세요.');
    await expect(h.service.branches('other/repo', null)).rejects.toThrow('대상 프로젝트가 아닙니다');
  });

  test('목록: 스레드마다 마지막 항목의 상태와 후속 질문 수, 실행 중인 질의', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC));
    const a = await h.service.submit({ question: '하나', projects: ['batch'], requester: 'dashboard' });
    await h.settle();
    const run = held();
    h.agent.script.push(run.step);
    const follow = await h.service.submit({ question: '이어서', parentId: a.id });
    await run.started;
    h.agent.running.set('sid-1', { model: 'opus', effort: 'high', stage: 'ANALYZE', startedAt: 1234 });
    const b = await h.service.submit({ question: '둘', projects: ['batch'] });

    const view = h.service.overview(80);
    expect(view.enabled).toBe(true);
    expect(view.threads.map((t) => [t.id, t.state, t.followups])).toEqual([
      [b.id, NEW, 0],
      [a.id, RUNNING, 1],
    ]);
    expect(view.threads[1]).toMatchObject({
      question: '하나',
      projects: ['acme/batch'],
      model: 'opus',
      effort: 'high',
      verify: false,
      kind: 'doc',
      requester: 'dashboard',
    });
    expect(typeof view.threads[1]!.createdAt).toBe('string');
    expect(view.runningId).toBe(follow.id);
    expect(view.running).toEqual({ id: follow.id, rootId: a.id, model: 'opus', effort: 'high', startedAt: 1234 });
    expect([view.limited, view.limitUntil]).toEqual([false, null]);

    h.usage.limited = true;
    h.usage.untilText = '14:20';
    expect(h.service.overview(80)).toMatchObject({ limited: true, limitUntil: '14:20' });
    h.usage.limited = false;
    run.finish(result(DOC));
    h.agent.script.push(result(DOC));
    await h.settle();
    expect(h.service.overview(1)).toMatchObject({ runningId: null });
    expect(h.service.overview(1).threads).toHaveLength(1);
    expect(h.service.overview(80).running).toBeUndefined();
  });

  test('스레드: 항목 전부와 이벤트(모든 항목, id 순). 없으면 null', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC), result('# 후속'));
    const a = await h.service.submit({ question: '하나', projects: ['batch'] });
    await h.settle();
    const b = await h.service.submit({ question: '이어서', parentId: a.id });
    await h.settle();
    const t = h.service.thread(b.id, 0, 2000)!;
    expect(t.rootId).toBe(a.id);
    expect(t.items.map((i) => [i.id, i.state, i.resultMd, i.active])).toEqual([
      [a.id, DONE, DOC, false],
      [b.id, DONE, '# 후속', false],
    ]);
    expect(t.eventIds).toEqual([1_000_000_000 + a.id, 1_000_000_000 + b.id]);
    expect(t.events.map((e) => e.id)).toEqual([...t.events.map((e) => e.id)].sort((x, y) => x - y));
    expect(t.events.some((e) => e.sessionId === 1_000_000_000 + b.id)).toBe(true);
    const after = t.events.at(-2)!.id;
    expect(h.service.thread(a.id, after, 2000)!.events).toHaveLength(1);
    expect(h.service.thread(999, 0, 2000)).toBeNull();
  });

  test('선택지', () => {
    h = researchHarness({ projects: ['acme/batch', 'acme/api'] });
    expect(h.service.options()).toEqual({
      enabled: true,
      projects: ['acme/batch', 'acme/api'],
      models: ['fable', 'opus', 'sonnet', 'haiku'],
      efforts: ['low', 'medium', 'high'],
      defaultModel: 'opus',
      defaultEffort: 'high',
      timeoutMin: 30,
      maxTurns: 60,
      defaultVerify: false,
    });
  });
});

describe('첨부 정리', () => {
  const DAY = 24 * 60 * 60 * 1000;

  test('스레드가 끝나고 보관 기간이 지난 질의의 이미지만 지운다', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC), result(DOC));
    const old = await h.service.submit({ question: '옛 질의', projects: ['batch'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    h.clock.now += 8 * DAY;
    const fresh = await h.service.submit({ question: '새 질의', projects: ['batch'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();

    expect(h.service.sweepAttachments()).toBe(1);
    expect(existsSync(join(h.attachRoot, String(old.id)))).toBe(false);
    expect(h.job(old.id).attachments).toBeNull();
    expect(h.job(old.id).resultMd).toBe(DOC); // 문서는 그대로
    expect(h.job(fresh.id).attachments).toBe('1.png');
    expect(existsSync(join(h.attachRoot, String(fresh.id), '1.png'))).toBe(true);
    expect(h.service.sweepAttachments()).toBe(0);
  });

  test('후속 질문을 하면 기준 시각이 밀리고, 진행 중인 스레드는 건드리지 않는다', async () => {
    h = researchHarness();
    h.agent.script.push(result(DOC));
    const root = await h.service.submit({ question: '질의', projects: ['batch'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    h.clock.now += 8 * DAY;
    const run = held();
    h.agent.script.push(run.step);
    await h.service.submit({ question: '이어서', parentId: root.id });
    await run.started;
    expect(h.service.sweepAttachments()).toBe(0); // 진행 중
    run.finish(result(DOC));
    await h.settle();
    expect(h.service.sweepAttachments()).toBe(0); // 방금 끝났다
    h.clock.now += 8 * DAY;
    expect(h.service.sweepAttachments()).toBe(1);
  });

  test('보관 기간이 0 이면 지우지 않는다', async () => {
    h = researchHarness({ env: { RESEARCH_ATTACHMENT_KEEP_DAYS: '0' } });
    h.agent.script.push(result(DOC));
    const j = await h.service.submit({ question: '질의', projects: ['batch'], attachments: [h.service.stageAttachment(png())] });
    await h.settle();
    h.clock.now += 400 * DAY;
    expect(h.service.sweepAttachments()).toBe(0);
    expect(h.job(j.id).attachments).toBe('1.png');
  });
});
