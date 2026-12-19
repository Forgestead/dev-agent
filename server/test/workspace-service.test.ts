import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import {
  AgentError,
  AgentTimeoutError,
  type AskDecision,
  type RunRequest,
  type RunResult,
  UsageLimitError,
} from '../src/agent/coding-agent.ts';
import type { WorkspaceOverview } from '../src/api/lists.ts';
import { READ_TOOLS } from '../src/workspace/service.ts';
import { ABORTED, ASK, DONE, FAILED, NEW, ORIGIN_MESSENGER, RUNNING } from '../src/workspace/workspace.ts';
import { result } from './support/issue-harness.ts';
import { type WorkspaceHarness, workspaceHarness } from './support/workspace-harness.ts';

let h: WorkspaceHarness;

afterEach(() => {
  h?.close();
});

/** 켜진 설치의 개요로 좁힌다(꺼져 있으면 시험 실패). */
function on(ov: WorkspaceOverview): Extract<WorkspaceOverview, { enabled: true }> {
  expect(ov.enabled).toBe(true);
  return ov as Extract<WorkspaceOverview, { enabled: true }>;
}

/** 밖에서 풀어 주는 에이전트 단계(겹침 시험용). */
function held(): {
  step: (request: RunRequest) => Promise<RunResult>;
  started: Promise<RunRequest>;
  finish(r: RunResult): void;
  fail(e: Error): void;
} {
  let finish!: (r: RunResult) => void;
  let fail!: (e: Error) => void;
  let begun!: (r: RunRequest) => void;
  const started = new Promise<RunRequest>((r) => (begun = r));
  const done = new Promise<RunResult>((res, rej) => {
    finish = res;
    fail = rej;
  });
  return {
    step: (request) => {
      begun(request);
      return done;
    },
    started,
    finish,
    fail,
  };
}

/** 조건이 맞을 때까지 기다린다(확인 대기처럼 비동기로 생기는 것). */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) {
      return;
    }
    await Bun.sleep(5);
  }
  throw new Error(`기다림 초과: ${what}`);
}

/** 엔진이 「확인 후 실행」에서 하는 것처럼 도구 실행 전에 묻는다. */
function ask(req: RunRequest, tool: string, input: Record<string, unknown>, signal = new AbortController().signal): Promise<AskDecision> {
  const p = req.overrides?.access?.permission;
  if (p?.mode !== 'ask') {
    throw new Error('확인 후 실행이 아니다');
  }
  return p.decide(tool, input, { signal, toolUseId: 'tu-1' });
}

describe('등록', () => {
  test('등록·수정: 이름이 없으면 폴더 이름, 같은 폴더는 두 번 받지 않는다', async () => {
    h = workspaceHarness();
    const dir = h.folder('paper');
    const w = await h.service.save(null, { path: `"${dir}"` });
    expect([w.name, w.path, w.mode, w.mcpServers, w.skills, w.opsMcp]).toEqual(['paper', dir, 'bypass', '', '', false]);
    await expect(h.service.save(null, { name: '다른 이름', path: dir })).rejects.toThrow('이미 등록된 폴더입니다: paper');
    await expect(h.service.save(null, { path: h.folder('x'), mode: 'full' })).rejects.toThrow(
      '권한은 [bypass, ask] 중 하나여야 합니다: full',
    );
    await expect(h.service.save(null, { name: '가'.repeat(81), path: h.folder('y') })).rejects.toThrow('이름이 너무 깁니다(80자 이내).');
    await expect(h.service.save(99, { path: h.folder('z') })).rejects.toThrow('작업 공간을 찾을 수 없습니다: #99');
    await expect(h.service.save(null, { path: h.home })).rejects.toThrow('사용자 홈 폴더 전체는 등록할 수 없습니다');

    const saved = await h.service.save(w.id, { name: '논문', path: dir, mode: 'ASK' });
    expect([saved.id, saved.name, saved.mode]).toEqual([w.id, '논문', ASK]);
  });

  test('MCP·스킬: 지금 등록된 이름만 남긴다. 목록이 아직 없으면(옮기기 전) 기존 선택을 그대로 둔다', async () => {
    h = workspaceHarness({
      catalog: {
        mcpServers: () => [{ name: 'db', description: null, enabled: true }],
        mcpNames: () => ['db'],
        skills: () => [{ name: 'regression-test', description: '회귀 테스트', auto: false }],
      },
    });
    const w = await h.register('paper', { mcp: 'db,gone, db', skills: 'gone,regression-test' });
    expect([w.mcpServers, w.opsMcp, w.skills]).toEqual(['db', true, 'regression-test']);
    const ov = h.service.overview();
    expect(on(ov).mcpServers).toEqual([{ name: 'db', description: null, enabled: true }]);
    expect(on(ov).workspaces[0]).toMatchObject({ mcp: ['db'], skills: ['regression-test'] });
    h.close();

    // 옮기기 전: 화면이 빈 값을 보내도 Java 에서 옮겨 온 선택은 지우지 않는다
    h = workspaceHarness();
    const legacy = await h.register('legacy');
    h.store.updateWorkspace(legacy.id, {
      name: 'legacy',
      path: legacy.path,
      mode: 'bypass',
      opsMcp: true,
      mcpServers: 'db',
      skills: 'a,b',
    });
    const kept = await h.service.save(legacy.id, { name: '새 이름', path: legacy.path, mcp: '', skills: '' });
    expect([kept.name, kept.mcpServers, kept.opsMcp, kept.skills]).toEqual(['새 이름', 'db', true, 'a,b']);
    expect(h.service.overview()).toMatchObject({ mcpServers: [], skills: [] });

    // 고른 목록이 없는 옛 행(NULL + ops_mcp = 「등록된 서버 전부」)은 NULL 그대로 — 빈 목록('')은 「싣지 않음」이라 뜻이 바뀐다
    h.store.updateWorkspace(legacy.id, {
      name: '새 이름',
      path: legacy.path,
      mode: 'bypass',
      opsMcp: true,
      mcpServers: null,
      skills: null,
    });
    const all = await h.service.save(legacy.id, { name: '또 새 이름', path: legacy.path, mcp: '', skills: '' });
    expect([all.name, all.mcpServers, all.opsMcp, all.skills]).toEqual(['또 새 이름', null, true, null]);
  });

  test('요청을 처리하는 중에는 폴더·권한을 바꿀 수 없다(이름은 된다)', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    const run = held();
    h.agent.script.push(run.step);
    h.service.submit(w.id, '고쳐 줘', null, null);
    await run.started;
    await expect(h.service.save(w.id, { path: w.path, mode: ASK })).rejects.toThrow(
      '요청을 처리하는 중에는 폴더·권한·MCP 를 바꿀 수 없습니다',
    );
    await expect(h.service.save(w.id, { path: h.folder('other') })).rejects.toThrow('요청을 처리하는 중에는');
    expect((await h.service.save(w.id, { name: '새 이름', path: w.path })).name).toBe('새 이름');
    await expect(h.service.delete(w.id)).rejects.toThrow('요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 지우세요.');
    run.finish(result('끝'));
    await h.settle();
  });

  test('폴더를 바꾸면 옛 폴더의 되돌리기 지점을 버린다(같은 폴더면 둔다)', async () => {
    h = workspaceHarness();
    const w = await h.register('a');
    const ckpt = join(h.root, 'work', 'workspace-ckpt', String(w.id), 't10', 'before');
    mkdirSync(ckpt, { recursive: true });
    await h.service.save(w.id, { name: 'a', path: w.path });
    expect(existsSync(ckpt)).toBe(true);
    await h.service.save(w.id, { name: 'a', path: h.folder('b') });
    expect(existsSync(join(h.root, 'work', 'workspace-ckpt', String(w.id)))).toBe(false);
  });

  test('등록 해제: 대화 기록·활동 로그·되돌리기 지점을 지우고 폴더는 둔다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    writeFileSync(join(w.path, 'keep.md'), 'x');
    h.agent.script.push(result('끝'));
    const t = h.service.submit(w.id, '봐 줘', null, null);
    await h.settle();
    expect(h.log(t.id).length).toBeGreaterThan(0);
    expect(await h.service.delete(w.id)).toBe('「paper」 등록을 해제했습니다. 폴더와 파일은 그대로 있습니다.');
    expect(h.store.find(t.id)).toBeNull();
    expect(h.log(t.id)).toEqual([]);
    expect(existsSync(join(h.root, 'work', 'workspace-ckpt', String(w.id)))).toBe(false);
    expect(existsSync(join(w.path, 'keep.md'))).toBe(true);
  });

  test('꺼져 있으면 받지 않는다', async () => {
    h = workspaceHarness({ env: { WORKSPACE_ENABLED: 'false' } });
    await expect(h.service.save(null, { path: h.folder('x') })).rejects.toThrow('작업 공간이 꺼져 있습니다(WORKSPACE_ENABLED=false).');
    expect(h.service.overview()).toEqual({ enabled: false, reason: '꺼져 있습니다(WORKSPACE_ENABLED=false).' });
    expect(h.service.messengerCommand('목록', false)).toBe('작업 공간이 꺼져 있습니다.');
  });
});

describe('접수', () => {
  test('받을 수 없는 요청', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    expect(() => h.service.submit(99, '봐 줘', null, null)).toThrow('작업 공간을 찾을 수 없습니다: #99');
    expect(() => h.service.submit(w.id, '  ', null, null)).toThrow('요청을 입력하세요.');
    expect(() => h.service.submit(w.id, 'x'.repeat(24_001), null, null)).toThrow('요청이 너무 깁니다(24000자 이내).');
    expect(() => h.service.submit(w.id, '봐 줘', null, 'gpt')).toThrow('모델은 [fable, opus, sonnet, haiku] 중 하나여야 합니다: gpt');
    expect(() => h.service.submit(w.id, '봐 줘', 12345, null)).toThrow('이어갈 대화를 찾을 수 없습니다: #12345');
    h.usage.limited = true;
    expect(() => h.service.submit(w.id, '봐 줘', null, null)).toThrow('Claude 사용량 한도에 걸려 있습니다. 리셋(14:20) 뒤에 보내 주세요.');
    h.usage.limited = false;
    rmSync(w.path, { recursive: true });
    expect(() => h.service.submit(w.id, '봐 줘', null, null)).toThrow(
      `폴더가 없습니다: ${w.path} — 옮겼다면 작업 공간 설정에서 경로를 고치세요.`,
    );
  });

  test('같은 작업 공간은 한 번에 한 요청, 다른 작업 공간은 함께 돈다', async () => {
    h = workspaceHarness();
    const a = await h.register('a');
    const b = await h.register('b');
    const runA = held();
    const runB = held();
    h.agent.script.push(runA.step, runB.step);
    h.service.submit(a.id, '하나', null, null);
    expect(() => h.service.submit(a.id, '둘', null, null)).toThrow('이 작업 공간에서 앞선 요청을 처리하는 중입니다');
    h.service.submit(b.id, '다른 곳', null, null);
    await runA.started;
    await runB.started; // 동시 2건(기본)
    expect(h.service.busy()).toBe(2);
    runA.finish(result('a 끝'));
    runB.finish(result('b 끝'));
    await h.settle();
    expect(h.service.busy()).toBe(0);
  });

  test('동시 실행 수를 넘으면 줄을 선다', async () => {
    h = workspaceHarness({ env: { WORKSPACE_CONCURRENCY: '1' } });
    const a = await h.register('a');
    const b = await h.register('b');
    const runA = held();
    h.agent.script.push(runA.step, result('b 끝'));
    h.service.submit(a.id, '하나', null, null);
    const tb = h.service.submit(b.id, '둘', null, null);
    await runA.started;
    expect(h.agent.requests).toHaveLength(1);
    expect(h.turn(tb.id).state).toBe(NEW);
    expect(h.service.busy()).toBe(2); // 줄 선 것도 센다(재시작을 막는다)
    runA.finish(result('a 끝'));
    await h.settle();
    expect(h.turn(tb.id).state).toBe(DONE);
  });
});

describe('실행', () => {
  test('첫 요청: 그 폴더에서 새 세션(개발 단계·바로 실행), 바뀐 파일과 되돌리기 지점을 남긴다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    writeFileSync(join(w.path, 'a.md'), 'old');
    h.agent.script.push((req) => {
      writeFileSync(join(req.cwd, 'a.md'), 'new text');
      writeFileSync(join(req.cwd, 'b.md'), 'added');
      return Promise.resolve(result('  a.md 를 고치고 b.md 를 만들었습니다.  '));
    });
    const t = h.service.submit(w.id, '고쳐 줘', null, 'OPUS');
    expect([t.state, t.threadId, t.model, t.origin]).toEqual([NEW, t.id, 'opus', null]);
    await h.settle();

    const req = h.agent.requests[0]!;
    expect([req.cwd, req.sessionId, req.resume, req.stage, req.prompt]).toEqual([w.path, 'sid-1', false, 'FIX', '고쳐 줘']);
    expect(req.allowedTools).toEqual(READ_TOOLS);
    expect(req.overrides).toMatchObject({ model: 'opus', effort: null, timeoutMs: 7_200_000, maxTurns: 300, source: 'workspace' });
    expect(req.overrides!.access).toEqual({ permission: { mode: 'bypass' }, mcpServers: [], skills: [] });
    expect(req.systemAppend).toContain(`작업 공간 이름: paper / 작업 디렉터리: ${w.path.replaceAll('\\', '/')}`);
    const done = h.turn(t.id);
    expect([done.state, done.answerMd, done.lastError, done.claudeSessionId, done.turns, done.inputTokens, done.outputTokens]).toEqual([
      DONE,
      'a.md 를 고치고 b.md 를 만들었습니다.',
      null,
      'sid-1',
      3,
      100,
      20,
    ]);
    expect(done.changed).toBe('M a.md\nA b.md');
    expect(h.checkpoints.has(w.id, t.id)).toBe(true);
    expect(h.log(t.id)).toEqual([
      'STATE 작업 공간 요청 접수 → NEW',
      'STATE NEW → RUNNING',
      'CLAUDE ▶ 작업 공간 「paper」 세션 시작 (상한 120분/300턴)',
      'CLAUDE ■ 완료 · 3턴 · 토큰 in=100 out=20 · 12s',
      'STATE → DONE',
    ]);
    const n = h.notifications.recent()[0]!;
    expect([n.kind, n.level, n.title, n.link]).toEqual(['workspace', 'ok', 'paper 완료: 고쳐 줘', `/workspace#w=${w.id}&t=${t.id}`]);
    expect(h.sent).toEqual([]); // 화면에서 시킨 일은 메신저로 알리지 않는다
  });

  test('이어지는 요청은 같은 세션을 잇는다(실행되지 않은 앞 차례의 세션은 쓰지 않는다)', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    h.agent.script.push(result('하나'), result('둘'));
    const first = h.service.submit(w.id, '하나', null, null);
    await h.settle();
    const second = h.service.submit(w.id, '둘', first.id, 'haiku');
    expect(second.threadId).toBe(first.id);
    await h.settle();
    expect([h.agent.requests[1]!.sessionId, h.agent.requests[1]!.resume]).toEqual(['sid-1', true]);
    expect(h.log(second.id)).toContain('CLAUDE ▶ 작업 공간 「paper」 세션 이어서 시작 (상한 120분/300턴)');
    expect(h.store.lastThread(w.id)).toBe(first.id);
  });

  test('이어 쓸 세션이 없으면 새 세션으로 한 번 더', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    h.agent.script.push(
      result('하나'),
      new AgentError('claude(agent) 실패 (exit=1): No conversation found with session ID: sid-1'),
      result('새로'),
    );
    const first = h.service.submit(w.id, '하나', null, null);
    await h.settle();
    const second = h.service.submit(w.id, '둘', first.id, null);
    await h.settle();
    expect(h.agent.requests.slice(1).map((r) => [r.sessionId, r.resume])).toEqual([
      ['sid-1', true],
      ['sid-2', false],
    ]);
    expect(h.log(second.id)).toContain('INFO 이전 대화 세션을 찾지 못해 새 세션으로 시작합니다(앞선 대화 맥락 없음)');
    expect([h.turn(second.id).state, h.turn(second.id).claudeSessionId]).toEqual([DONE, 'sid-2']);
  });

  test('오류로 끝난 결과·사용량 한도·시간 초과·그 밖의 실패는 FAILED(작업은 폴더에 남는다는 안내)', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    h.agent.script.push(
      result('여기까지 했습니다', { error: true }),
      new UsageLimitError("You've hit your limit", new Date(), 3),
      new AgentTimeoutError(false, 7_200_000, 40, 7_200_000),
      new AgentError('claude(agent) 실패 (exit=1): 끊김'),
    );
    const errors: (string | null)[] = [];
    const answers: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      const t = h.service.submit(w.id, `요청 ${i}`, null, null);
      await h.settle();
      expect(h.turn(t.id).state).toBe(FAILED);
      errors.push(h.turn(t.id).lastError);
      answers.push(h.turn(t.id).answerMd);
    }
    expect(errors).toEqual([
      'Claude 가 오류로 끝났습니다(턴 상한일 수 있음). 「이어서 진행해 줘」로 계속할 수 있습니다.',
      'Claude 사용량 한도에 걸렸습니다(리셋 14:20). 그때까지 고친 내용은 폴더에 남아 있으니 리셋 뒤 「이어서 진행해 줘」라고 보내세요.',
      'claude(agent) 타임아웃 (120분 상한, 도구 호출 40회 후) — 그때까지 고친 내용은 폴더에 남아 있습니다. 「이어서 진행해 줘」로 계속할 수 있습니다.',
      'claude(agent) 실패 (exit=1): 끊김',
    ]);
    expect(answers[0]).toBe('여기까지 했습니다'); // 오류로 끝나도 답은 남긴다
    expect(h.notifications.recent()[0]!.level).toBe('err');
  });

  test('답이 길면 상한에서 자른다', async () => {
    h = workspaceHarness({ env: { WORKSPACE_MAX_ANSWER_CHARS: '10' } });
    const w = await h.register('paper');
    h.agent.script.push(result('0123456789abc'));
    const t = h.service.submit(w.id, '봐 줘', null, null);
    await h.settle();
    expect(h.turn(t.id).answerMd).toBe('0123456789\n\n…(답변이 길어 10자에서 잘랐습니다)');

    // 중단한 차례의 답도 같은 상한으로
    const run = held();
    h.agent.script.push(run.step);
    const stopped = h.service.submit(w.id, '길게 써 줘', null, null);
    await run.started;
    h.service.abort(stopped.id);
    run.finish(result('0123456789abc'));
    await h.settle();
    expect([h.turn(stopped.id).state, h.turn(stopped.id).answerMd]).toEqual([ABORTED, '0123456789\n\n…(답변이 길어 10자에서 잘랐습니다)']);
  });

  test('실행 전에 폴더가 사라졌거나 작업 공간을 지웠으면 FAILED', async () => {
    h = workspaceHarness({ env: { WORKSPACE_CONCURRENCY: '1' } });
    const a = await h.register('a');
    const b = await h.register('b');
    const run = held();
    h.agent.script.push(run.step);
    h.service.submit(a.id, '하나', null, null);
    const queued = h.service.submit(b.id, '둘', null, null);
    await run.started;
    rmSync(b.path, { recursive: true });
    run.finish(result('끝'));
    await h.settle();
    expect([h.turn(queued.id).state, h.turn(queued.id).lastError]).toEqual([FAILED, `폴더가 없습니다: ${b.path}`]);
  });
});

describe('확인 후 실행', () => {
  test('읽기 밖의 도구는 화면의 답을 기다린다: 대기는 대화 상세에, 알림함에는 요청마다 한 번', async () => {
    h = workspaceHarness();
    const w = await h.register('paper', { mode: ASK });
    const answers: AskDecision[] = [];
    h.agent.script.push(async (req) => {
      answers.push(await ask(req, 'Bash', { command: 'npm   test', description: 'run' }));
      answers.push(await ask(req, 'Edit', { file_path: join(req.cwd, 'docs', 'a.md'), old_string: 'a', new_string: 'b' }));
      return result('끝');
    });
    const t = h.service.submit(w.id, '테스트 돌려 줘', null, null);
    await until(() => h.service.thread(t.id, 0)!.pending.length === 1, '첫 확인');
    const detail = h.service.thread(t.id, 0)!;
    expect(detail.pending[0]).toMatchObject({ turnId: t.id, tool: 'Bash', summary: 'npm test', detail: 'npm   test\n\n# run' });
    expect(on(h.service.overview()).workspaces[0]).toMatchObject({ waiting: 1, runningThread: t.id });
    expect(h.service.decide(detail.pending[0]!.id, true, false, null)).toBe(true);

    await until(
      () => h.service.thread(t.id, 0)!.pending.length === 1 && h.service.thread(t.id, 0)!.pending[0]!.tool === 'Edit',
      '두 번째 확인',
    );
    const second = h.service.thread(t.id, 0)!.pending[0]!;
    expect(second.summary).toBe('docs/a.md'); // 작업 공간 안의 경로는 상대 경로로
    h.service.decide(second.id, false, false, '그 파일은 두세요');
    await h.settle();

    expect(answers).toEqual([
      { allow: true, message: null },
      { allow: false, message: '그 파일은 두세요' },
    ]);
    const req = h.agent.requests[0]!;
    expect(req.allowedTools).toEqual(READ_TOOLS);
    expect(req.systemAppend).toContain('사용자가 화면에서 확인(허용/거부)합니다');
    expect(h.log(t.id)).toEqual(
      expect.arrayContaining([
        'INFO 확인 대기 — Bash: npm test',
        'REPLY 허용 — Bash',
        'INFO 확인 대기 — Edit: docs/a.md',
        'REPLY 거부 — Edit (그 파일은 두세요)',
      ]),
    );
    const asks = h.notifications.recent().filter((n) => n.title.includes('확인 필요'));
    expect(asks.map((n) => [n.level, n.title])).toEqual([['warn', 'paper 확인 필요: Bash npm test']]);
    expect(h.turn(t.id).state).toBe(DONE);
  });

  test('차례가 끝나면 남은 확인은 거부로 풀리고, 끝난 차례에는 물을 수 없다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper', { mode: ASK });
    let late: Promise<AskDecision> | null = null;
    let saved: RunRequest | null = null;
    h.agent.script.push((req) => {
      saved = req;
      late = ask(req, 'Write', { file_path: 'x.md', content: 'x' }); // 답을 기다리지 않고 끝난다
      return Promise.resolve(result('끝'));
    });
    h.service.submit(w.id, '써 줘', null, null);
    await h.settle();
    expect(await late!).toEqual({ allow: false, message: '요청이 끝났습니다.' });
    expect(await ask(saved!, 'Write', { file_path: 'y.md' })).toEqual({ allow: false, message: '확인 창구가 닫혔습니다.' });
  });
});

describe('중단', () => {
  test('대기 중인 요청은 세션을 띄우지 않고 닫는다', async () => {
    h = workspaceHarness({ env: { WORKSPACE_CONCURRENCY: '1' } });
    const a = await h.register('a');
    const b = await h.register('b');
    const run = held();
    h.agent.script.push(run.step);
    h.service.submit(a.id, '하나', null, null);
    const queued = h.service.submit(b.id, '둘', null, null);
    await run.started;
    expect(h.service.abort(queued.id)).toBe('중단했습니다.');
    // 빈자리가 나기 전에 바로 닫혀, 그 작업 공간에 새 요청을 보낼 수 있다
    expect([h.turn(queued.id).state, h.turn(queued.id).lastError]).toEqual([ABORTED, '사용자 중단(시작 전)']);
    h.agent.script.push(result('셋 끝'));
    const next = h.service.submit(b.id, '셋', null, null);
    run.finish(result('끝'));
    await h.settle();
    expect([h.turn(queued.id).state, h.turn(queued.id).lastError]).toEqual([ABORTED, '사용자 중단(시작 전)']);
    expect(h.turn(next.id).state).toBe(DONE);
    expect(h.agent.requests.map((r) => r.prompt)).toEqual(['하나', '셋']);
    expect(h.service.abort(queued.id)).toBe('이미 끝난 요청입니다 (ABORTED).');
    expect(h.service.abort(999)).toBe('요청을 찾을 수 없습니다: #999');
  });

  test('실행 중: 세션을 끊고 ABORTED(돌아온 답은 남기고, 확인 대기는 거부로 푼다)', async () => {
    h = workspaceHarness();
    const w = await h.register('paper', { mode: ASK });
    h.agent.killable.add('sid-1');
    let finish!: (r: RunResult) => void;
    let asked: Promise<AskDecision> | null = null;
    h.agent.script.push((req) => {
      asked = ask(req, 'Bash', { command: 'make' });
      return new Promise<RunResult>((r) => (finish = r));
    });
    const t = h.service.submit(w.id, '빌드해 줘', null, null);
    await until(() => h.service.thread(t.id, 0)!.pending.length === 1, '확인 대기');
    expect(h.service.abort(t.id)).toBe('중단을 요청했습니다. 그때까지 고친 내용은 폴더에 남습니다.');
    expect(await asked!).toEqual({ allow: false, message: '요청이 끝났습니다.' });
    expect(h.agent.killed).toEqual(['sid-1']);
    finish(result('make 를 돌리려다 멈췄습니다'));
    await h.settle();
    const done = h.turn(t.id);
    expect([done.state, done.answerMd, done.lastError]).toEqual([ABORTED, 'make 를 돌리려다 멈췄습니다', '사용자 중단']);
    expect(h.log(t.id)).toContain('INFO 중단 요청 — 실행 중인 Claude 프로세스 종료');
    expect(h.notifications.recent()[0]!.level).toBe('warn');
  });

  test('실행이 끊기며 예외로 끝나도 ABORTED', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    const run = held();
    h.agent.script.push(run.step);
    const t = h.service.submit(w.id, '하나', null, null);
    await run.started;
    h.service.abort(t.id);
    run.fail(new UsageLimitError('limit', new Date(), 0)); // 중단과 엇갈린 다른 실패여도 중단이 먼저다
    await h.settle();
    expect([h.turn(t.id).state, h.turn(t.id).lastError]).toEqual([ABORTED, '사용자 중단 — 그때까지 고친 내용은 폴더에 남아 있습니다.']);
  });

  test('이 프로세스가 돌리지 않는 진행 중 차례는 중단하면 바로 닫힌다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    const stuck = h.store.insert({ workspaceId: w.id, threadId: 0, question: '멈춘 요청', model: null, origin: null });
    stuck.state = RUNNING;
    h.store.update(stuck);
    expect(h.service.abort(stuck.id)).toBe('중단했습니다.');
    expect([h.turn(stuck.id).state, h.turn(stuck.id).lastError]).toEqual([ABORTED, '사용자 중단']);
    // 이제 새 요청을 받는다
    h.agent.script.push(result('끝'));
    h.service.submit(w.id, '새 요청', null, null);
    await h.settle();
  });
});

describe('기동 정리', () => {
  test('진행 중이던 차례는 실패로 닫는다(꺼져 있어도)', async () => {
    const envs: Record<string, string>[] = [{}, { WORKSPACE_ENABLED: 'false' }];
    for (const env of envs) {
      h = workspaceHarness({ env });
      const w = h.store.insertWorkspace({
        name: 'paper',
        path: h.folder('paper'),
        mode: 'bypass',
        opsMcp: false,
        mcpServers: '',
        skills: '',
      });
      const running = h.store.insert({ workspaceId: w.id, threadId: 0, question: '하던 일', model: null, origin: null });
      running.state = RUNNING;
      h.store.update(running);
      const waiting = h.store.insert({ workspaceId: w.id, threadId: 0, question: '기다리던 일', model: null, origin: null });
      h.service.start();
      expect([h.turn(running.id).state, h.turn(running.id).lastError]).toEqual([
        FAILED,
        '플랫폼 재시작으로 중단되었습니다. 그때까지 고친 내용은 폴더에 남아 있으니 「이어서 진행해 줘」라고 보내면 같은 세션으로 계속합니다.',
      ]);
      expect([h.turn(waiting.id).state, h.turn(waiting.id).lastError]).toEqual([
        FAILED,
        '플랫폼 재시작으로 시작하지 못했습니다. 다시 보내 주세요.',
      ]);
      expect(h.log(running.id)).toEqual(['ERROR 플랫폼 재시작으로 중단됨']);
      h.close();
    }
    h = workspaceHarness();
  });
});

describe('되돌리기', () => {
  test('그 차례의 변경을 되돌리고, 다음 요청에 되돌렸다는 참고를 붙인다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    writeFileSync(join(w.path, 'a.md'), 'old');
    h.agent.script.push((req) => {
      writeFileSync(join(req.cwd, 'a.md'), 'new text');
      writeFileSync(join(req.cwd, 'b.md'), 'added');
      return Promise.resolve(result('고쳤습니다'));
    });
    const t = h.service.submit(w.id, '고쳐 줘', null, null);
    await h.settle();

    const diff = await h.service.turnDiff(t.id, 'a.md');
    expect(diff).toMatchObject({ path: 'a.md', turn: t.id, kind: 'M' });
    expect((await h.service.turnDiff(t.id, 'b.md')).kind).toBe('A');
    await expect(h.service.turnDiff(t.id, 'nope.md')).rejects.toThrow();

    expect(await h.service.revert(t.id)).toBe('파일 2개를 요청 전 상태로 되돌렸습니다.');
    expect(readFileSync(join(w.path, 'a.md'), 'utf8')).toBe('old');
    expect(existsSync(join(w.path, 'b.md'))).toBe(false);
    expect(h.turn(t.id).revertedAt).not.toBeNull();
    expect(h.log(t.id)).toContain('INFO 되돌리기 — 2개 되돌림, 0개 건너뜀');
    expect(h.service.thread(t.id, 0)!.turns[0]).toMatchObject({ checkpoint: true });

    h.agent.script.push(result('다시 봤습니다'));
    h.service.submit(w.id, '이어서', t.id, null);
    await h.settle();
    expect(h.agent.requests[1]!.prompt).toBe(
      '(참고: 사용자가 화면에서 앞선 요청의 파일 변경을 요청 전 상태로 되돌렸습니다 — 「고쳐 줘」. 기억하고 있는 파일 내용이 지금과 다를 수 있으니 필요한 파일은 다시 읽고 진행하세요.)\n\n이어서',
    );
  });

  test('폴더를 바꿔 지점을 지우는 동안에는 그 일을 알린다(되돌리는 중이라고 하지 않는다)', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.checkpoints.drop = async () => {
      await gate;
    };
    const saving = h.service.save(w.id, { name: 'paper', path: h.folder('moved') });
    expect(() => h.service.submit(w.id, '다음', null, null)).toThrow(
      '이 작업 공간의 되돌리기 지점을 지우는 중입니다. 끝난 뒤 보내 주세요.',
    );
    await expect(h.service.delete(w.id)).rejects.toThrow('되돌리기 지점을 지우는 중입니다. 끝난 뒤 지우세요.');
    release();
    expect((await saving).path).toBe(h.folder('moved'));
  });

  test('세션에 닿지 못한 차례가 사이에 끼어도 되돌렸다는 참고를 붙인다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    writeFileSync(join(w.path, 'a.md'), 'old');
    h.agent.script.push((req) => {
      writeFileSync(join(req.cwd, 'a.md'), 'new text'); // 길이를 다르게: 같은 밀리초의 같은 길이 변경은 스냅샷이 못 본다
      return Promise.resolve(result('고쳤습니다'));
    });
    const t = h.service.submit(w.id, '고쳐 줘', null, null);
    await h.settle();
    await h.service.revert(t.id);
    // 되돌린 뒤 시작 전에 끝난 차례(중단·폴더 없음): 세션은 이 차례를 보지 못했다
    const skipped = h.store.insert({ workspaceId: w.id, threadId: t.threadId, question: '멈춘 것', model: null, origin: null });
    skipped.state = ABORTED;
    skipped.lastError = '사용자 중단(시작 전)';
    skipped.finishedAt = new Date(Date.UTC(2030, 0, 1));
    h.store.update(skipped);

    h.agent.script.push(result('다시 봤습니다'));
    h.service.submit(w.id, '이어서', t.threadId, null);
    await h.settle();
    expect(h.agent.requests[1]!.prompt).toStartWith(
      '(참고: 사용자가 화면에서 앞선 요청의 파일 변경을 요청 전 상태로 되돌렸습니다 — 「고쳐 줘」',
    );
  });

  test('되돌리는 동안에는 새 요청·다른 되돌리기를 받지 않고, 요청을 처리하는 중에는 되돌리지 않는다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    h.agent.script.push((req) => {
      writeFileSync(join(req.cwd, 'a.md'), 'x');
      return Promise.resolve(result('끝'));
    });
    const t = h.service.submit(w.id, '써 줘', null, null);
    await h.settle();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = h.checkpoints.revert.bind(h.checkpoints);
    h.checkpoints.revert = async (...args) => {
      await gate;
      return real(...args);
    };
    const reverting = h.service.revert(t.id);
    expect(() => h.service.submit(w.id, '다음', null, null)).toThrow('이 작업 공간의 파일을 되돌리는 중입니다. 끝난 뒤 보내 주세요.');
    await expect(h.service.revert(t.id)).rejects.toThrow('이 작업 공간의 파일을 되돌리는 중입니다. 끝난 뒤 되돌리세요.');
    await expect(h.service.delete(w.id)).rejects.toThrow('파일을 되돌리는 중입니다. 끝난 뒤 지우세요.');
    release();
    expect(await reverting).toBe('파일 1개를 요청 전 상태로 되돌렸습니다.');

    const run = held();
    h.agent.script.push(run.step);
    const next = h.service.submit(w.id, '다음', null, null);
    await run.started;
    await expect(h.service.revert(t.id)).rejects.toThrow('이 작업 공간에서 요청을 처리하는 중입니다');
    run.finish(result('끝'));
    await h.settle();
    expect(h.turn(next.id).state).toBe(DONE);
  });
});

describe('조회', () => {
  test('목록·대화·최근 대화', async () => {
    h = workspaceHarness();
    const paper = await h.register('paper');
    const infra = await h.register('infra');
    h.agent.running.set('sid-2', { model: 'opus', effort: 'high', stage: 'FIX', startedAt: 1234 });
    const run = held();
    h.agent.script.push(result('하나'), result('둘'), run.step);
    const first = h.service.submit(paper.id, '첫 요청', null, null);
    await h.settle();
    h.service.submit(paper.id, '두 번째', first.id, null);
    await h.settle();
    const live = h.service.submit(infra.id, '디스크 확인', null, null);
    await run.started;

    expect(h.service.threads(paper.id, 100)).toEqual([
      { workspaceId: paper.id, workspace: null, id: first.id, turns: 2, title: '첫 요청', state: DONE, updatedAt: expect.any(String) },
    ]);
    expect(h.service.recent(6).map((r) => [r.workspace, r.title, r.state])).toEqual([
      ['infra', '디스크 확인', RUNNING],
      ['paper', '첫 요청', DONE],
    ]);
    const ov = h.service.overview();
    expect(ov).toMatchObject({
      enabled: true,
      models: ['fable', 'opus', 'sonnet', 'haiku'],
      defaultModel: 'sonnet',
      limited: false,
      limitUntil: null,
    });
    expect(on(ov).workspaces.map((w) => [w.name, w.runningThread, w.exists])).toEqual([
      ['infra', live.id, true],
      ['paper', null, true],
    ]);

    const d = h.service.thread(live.id, 0)!;
    expect([d.threadId, d.workspaceId, d.liveId, d.turns.length]).toEqual([live.id, infra.id, live.id, 1]);
    expect(d.running).toEqual({ model: 'opus', effort: 'high', startedAt: 1234 });
    expect(d.turns[0]).toMatchObject({ id: live.id, question: '디스크 확인', state: RUNNING, active: true, checkpoint: false });
    const lastEvent = d.events.at(-1)!.id;
    expect(h.service.thread(live.id, lastEvent)!.events).toEqual([]);
    expect(h.service.thread(9999, 0)).toBeNull();
    run.finish(result('끝'));
    await h.settle();
  });

  test('폴더 찾아보기: 바로 가기와 고를 수 있는지', async () => {
    h = workspaceHarness();
    mkdirSync(join(h.home, 'Documents'));
    const w = await h.register('paper');
    const out = h.service.browse(w.path);
    expect(out).toMatchObject({ dir: w.path, selectable: false, reason: '이미 등록된 폴더입니다: paper' });
    expect(out.shortcuts).toEqual([
      { name: '홈', path: h.home },
      { name: '문서', path: join(h.home, 'Documents') },
      { name: 'folders', path: join(h.root, 'folders') },
    ]);
    expect(h.service.browse(join(h.root, 'folders'))).toMatchObject({ selectable: true });
    expect(h.service.browse(h.home)).toMatchObject({
      selectable: false,
      reason: '사용자 홈 폴더 전체는 등록할 수 없습니다. 그 안의 작업 폴더를 지정하세요.',
    });
  });
});

describe('메신저 명령', () => {
  test('아무것도 묻지 않으면 목록과 사용법', async () => {
    h = workspaceHarness();
    await h.register('paper');
    await h.register('infra');
    const r = h.service.messengerCommand('', false);
    expect(r).toStartWith('작업 공간: infra, paper\n사용법');
    expect(r).toContain('작업 <작업 공간>: <요청>');
    expect(h.service.messengerCommand('상태', false)).toBe('진행 중인 요청이 없습니다.');
    expect(h.service.messengerCommand('허용', false)).toBe('기다리는 실행 전 확인이 없습니다.');
    expect(h.service.messengerCommand('중단', false)).toBe('진행 중인 요청이 없습니다.');
  });

  test('이름을 적은 요청은 그 작업 공간의 마지막 대화에 이어서, 「새작업」은 새 대화로', async () => {
    h = workspaceHarness();
    const paper = await h.register('paper');
    const infra = await h.register('infra');
    h.agent.script.push(result('하나'), result('둘'), result('셋'));
    const first = h.service.submit(paper.id, '첫 요청', null, null);
    await h.settle();

    const r = h.service.messengerCommand('paper: 3장 표를 최신 로그로 채워 줘', false);
    expect(r).toStartWith('「paper」 접수 (이어서 · 바로 실행). 끝나면 알려 드립니다.\n진행: http://localhost:8777/workspace#w=');
    await h.settle();
    const turn = h.store.findThread(first.id).at(-1)!;
    expect([turn.workspaceId, turn.threadId, turn.question, turn.origin]).toEqual([
      paper.id,
      first.id,
      '3장 표를 최신 로그로 채워 줘',
      ORIGIN_MESSENGER,
    ]);

    expect(h.service.messengerCommand('inf: 디스크 사용량 확인', true)).toContain('「infra」 접수 (새 대화');
    await h.settle();
    expect(h.store.lastThread(infra.id)).not.toBeNull();
    expect(h.service.messengerCommand('없는곳: 뭐든', false)).toStartWith('작업 공간을 찾을 수 없습니다: 없는곳\n작업 공간: infra, paper');
    // 작업 공간이 둘인데 이름이 없으면 고르지 않는다(엉뚱한 폴더에서 일하지 않게)
    expect(h.service.messengerCommand('테스트 돌려 줘', false)).toStartWith('어느 작업 공간인지 적어 주세요');
  });

  test('작업 공간이 하나면 이름 없이, 요청 안의 콜론은 이름으로 읽지 않는다', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    h.agent.script.push(result('하나'), result('둘'));
    expect(h.service.messengerCommand('테스트 돌려 줘', false)).toContain('「paper」 접수 (새 대화');
    await h.settle();
    h.service.messengerCommand('시간: 3시까지 끝내 줘', false);
    await h.settle();
    expect(h.store.findThread(h.store.lastThread(w.id)!).at(-1)!.question).toBe('시간: 3시까지 끝내 줘');
    // 진행 중이면 접수의 거부 글을 그대로
    const run = held();
    h.agent.script.push(run.step, result('x'));
    h.service.messengerCommand('하나 더', false);
    await run.started;
    expect(h.service.messengerCommand('또', false)).toStartWith('이 작업 공간에서 앞선 요청을 처리하는 중입니다');
    expect(h.service.messengerCommand('상태', false)).toBe('· paper — 작업 중: 하나 더');
    expect(h.service.messengerCommand('중단', false)).toBe('중단을 요청했습니다. 그때까지 고친 내용은 폴더에 남습니다.');
    run.finish(result('끝'));
    await h.settle();
  });

  test('「허용」은 메신저로 시킨 차례의 확인에만 답한다(화면에서 시작한 요청의 확인이 더 오래됐어도)', async () => {
    h = workspaceHarness();
    const screenWs = await h.register('screen', { mode: ASK });
    const chatWs = await h.register('chat', { mode: ASK });
    const answers: Record<string, AskDecision> = {};
    h.agent.script.push(
      async (req) => {
        answers.screen = await ask(req, 'Bash', { command: 'rm -rf build/' });
        return result('화면 끝');
      },
      async (req) => {
        answers.chat = await ask(req, 'Edit', { file_path: 'notes.md' });
        return result('메신저 끝');
      },
    );
    const screen = h.service.submit(screenWs.id, '정리해 줘', null, null);
    await until(() => h.approvals.pending(screen.id).length === 1, '화면 확인');
    h.service.messengerCommand('chat: 메모 고쳐 줘', false);
    await until(
      () =>
        h.approvals.oldestIn(new Set(h.store.findActive().map((t) => t.id))) !== null &&
        h.store.findActive().length === 2 &&
        h.approvals.waitingTurns().size === 2,
      '메신저 확인',
    );
    // 메신저로 시킨 일은 확인도 메신저로 묻는다
    expect(h.sent).toEqual(['[작업] chat 실행 전 확인: Edit\nnotes.md\n→ 작업 허용  /  작업 거부 <이유>  (40분 안에 답이 없으면 거부)']);
    expect(h.service.messengerCommand('상태', false)).toContain('   확인 대기 Edit: notes.md');

    expect(h.service.messengerCommand('허용', false)).toBe('허용했습니다 — Edit: notes.md');
    await until(() => answers.chat !== undefined, '메신저 답');
    expect(answers.chat).toEqual({ allow: true, message: null });
    expect(h.approvals.pending(screen.id)).toHaveLength(1); // 화면에서 시작한 요청의 확인은 그대로 기다린다
    expect(h.service.messengerCommand('거부', false)).toBe(
      '기다리는 실행 전 확인이 없습니다.\n화면에서 시작한 요청의 확인은 화면(작업 공간 탭)에서 답해 주세요.',
    );
    h.service.decide(h.approvals.pending(screen.id)[0]!.id, false, false, null);
    await h.settle();
    expect(answers.screen!.allow).toBe(false);
    // 끝나면 결과도 메신저로
    expect(h.sent.at(-1)).toStartWith('[작업] chat 완료 · 1분');
  });

  test('「거부 <이유>」는 이유를 세션에 전한다', async () => {
    h = workspaceHarness();
    const w = await h.register('chat', { mode: ASK });
    let answer: AskDecision | null = null;
    h.agent.script.push(async (req) => {
      answer = await ask(req, 'Bash', { command: 'git push' });
      return result('끝');
    });
    h.service.messengerCommand('chat: 올려 줘', false);
    await until(() => h.approvals.oldest() !== null, '확인');
    expect(h.service.messengerCommand('거부 아직 올리지 마', false)).toBe('거부했습니다 — Bash: git push');
    await h.settle();
    expect(answer as AskDecision | null).toEqual({ allow: false, message: '아직 올리지 마' });
    expect(h.turn(h.store.lastThread(w.id)!).state).toBe(DONE);
  });

  test('「중단 …」의 이름을 못 찾으면 요청을 보내는 방법을 알린다', async () => {
    h = workspaceHarness();
    await h.register('paper');
    await h.register('infra');
    const r = h.service.messengerCommand('중단 버튼이 안 눌리는 버그 고쳐 줘', false);
    expect(r).toContain('작업 공간을 찾을 수 없습니다: 버튼이 안 눌리는 버그 고쳐 줘');
    expect(r).toContain('「작업 <작업 공간>: <요청>」');
  });

  test('결과 글: 상태 한 줄 + 답 앞부분 + 화면 주소', async () => {
    h = workspaceHarness();
    const w = await h.register('paper');
    const t = h.store.insert({ workspaceId: w.id, threadId: 5, question: 'q', model: null, origin: ORIGIN_MESSENGER });
    t.state = DONE;
    t.elapsedMs = 125_000;
    t.answerMd = '표를 다시 채웠습니다. '.repeat(300);
    const m = h.service.messengerResult(t, w, 2);
    expect(m).toStartWith('[작업] paper 완료 · 2분 · 바뀐 파일 2\n\n표를 다시 채웠습니다.');
    expect(m).toEndWith(`\n\n전체: http://localhost:8777/workspace#w=${w.id}&t=5`);
    expect(m.length).toBeLessThan(2100); // 길면 앞부분만
    t.state = FAILED;
    t.elapsedMs = 0;
    t.answerMd = null;
    t.lastError = '끊김';
    expect(h.service.messengerResult(t, null, 0)).toBe(
      `[작업] 작업 공간 실패\n끊김\n\n전체: http://localhost:8777/workspace#w=${w.id}&t=5`,
    );
  });

  test('메신저 알림을 껐으면 결과를 보내지 않는다(알림함에는 남는다)', async () => {
    h = workspaceHarness({ channelOn: false });
    await h.register('paper');
    h.agent.script.push(result('끝'));
    h.service.messengerCommand('paper: 봐 줘', false);
    await h.settle();
    expect(h.sent).toEqual([]);
    expect(h.notifications.recent()[0]!.title).toBe('paper 완료: 봐 줘');
  });
});
