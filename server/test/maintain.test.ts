import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { realPath, sameFile } from '@forgestead/agent-core/platform/real-path.ts';
import { fileId, newestMtime, type RunningProgram, SOURCE_EXTENSIONS } from '@forgestead/agent-core/platform/running-build.ts';
import { afterEach, describe, expect, test } from 'bun:test';

import { AgentError, type RunRequest, type RunResult } from '../src/agent/coding-agent.ts';
import { createServices } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { type MaintainConfig, maintainConfig } from '../src/config/maintain.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { maintainRoutes } from '../src/http/maintain-routes.ts';
import { IssueEventBus } from '../src/issue/event-bus.ts';
import { ABORTED, DONE, eventId, FAILED, isSourceRepo, NEW, parseStatus, RUNNING } from '../src/maintain/maintain.ts';
import { sourceDirs } from '../src/maintain/program.ts';
import { systemPrompt } from '../src/maintain/prompts.ts';
import { type GitFn, locateRepo, MaintainService, runCommand, runGit } from '../src/maintain/service.ts';
import { MaintainStore } from '../src/maintain/store.ts';
import { Notifications } from '../src/notify/notifications.ts';
import { FakeAgent, result } from './support/issue-harness.ts';

/** 켜진 설치의 응답으로 좁힌다(꺼져 있으면 시험 실패). */
function on<T extends { readonly enabled: boolean }>(x: T): Extract<T, { enabled: true }> {
  expect(x.enabled).toBe(true);
  return x as Extract<T, { enabled: true }>;
}

/** Java `MaintainServiceTest` 를 옮긴 것 + 저장소 찾기·접수·실행·중단·푸시·화면 API. */

/** 마지막으로 만든 임시 폴더(harness 의 홈). 한 시험에서 여럿 만들면 `roots` 로 모두 지운다. */
let root: string;
const roots: string[] = [];
let database: AppDatabase | null = null;

afterEach(() => {
  database?.close();
  database = null;
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tmp(): string {
  root = realPath(mkdtempSync(join(tmpdir(), 'dev-agent-maintain-')));
  roots.push(root);
  return root;
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, env: cleanEnv() });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

/** 플랫폼 소스 저장소 모양(git + server/src/main.ts)과 그 원격(bare). */
function sourceRepo(base: string): string {
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'server', 'src'), { recursive: true });
  writeFileSync(join(repo, 'server', 'src', 'main.ts'), '// main\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(base, 'init', '-q', '--bare', 'origin.git');
  git(repo, 'remote', 'add', 'origin', join(base, 'origin.git'));
  return repo;
}

/** 밖에서 풀어 주는 에이전트 단계. */
function held(): { step: (r: RunRequest) => Promise<RunResult>; started: Promise<RunRequest>; finish(r: RunResult): void } {
  let finish!: (r: RunResult) => void;
  let begun!: (r: RunRequest) => void;
  const started = new Promise<RunRequest>((r) => (begun = r));
  const done = new Promise<RunResult>((r) => (finish = r));
  return {
    step: (request) => {
      begun(request);
      return done;
    },
    started,
    finish,
  };
}

interface Harness {
  service: MaintainService;
  agent: FakeAgent;
  store: MaintainStore;
  events: IssueEventBus;
  notifications: Notifications;
  repo: string;
  /** 세션이 저장소 밖에서 쓸 임시 파일 자리 */
  scratch: string;
  usage: { limited: boolean };
  log(turnId: number): string[];
  /** 시계를 앞으로(상태는 3초 기억한다) */
  advance(ms: number): void;
}

/** `program`: 미리 만든 프로그램(main.ts 가 프로세스 시작 때 만들어 넘기는 것). 없으면 서비스가 만든다. */
function harness(env: Record<string, string> = {}, repoDir?: string, gitFn?: GitFn, program?: RunningProgram, supervised = true): Harness {
  const base = tmp();
  const repo = repoDir ?? sourceRepo(base);
  database = openMemoryDatabase();
  let clock = Date.UTC(2026, 10, 23, 0, 0, 0);
  const now = () => (clock += 1000);
  const store = new MaintainStore(database.db, now);
  const events = new IssueEventBus(database.db, now);
  const notifications = new Notifications(database.db, now);
  const agent = new FakeAgent();
  const usage = { limited: false };
  let ids = 0;
  const config: MaintainConfig = maintainConfig((k) => ({ MAINTAIN_REPO_DIR: repo, ...env })[k]);
  const service = new MaintainService({
    config,
    home: base,
    port: 8777,
    store,
    agent,
    events,
    notifications,
    models: () => ({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'haiku',
      reviewEffort: 'low',
    }),
    usage: { isLimited: () => usage.limited, limitUntilText: () => '14:20' },
    newId: () => `sid-${++ids}`,
    now,
    ...(gitFn === undefined ? {} : { git: gitFn }),
    ...(program === undefined ? {} : { program }),
    supervised,
    scratchDir: join(base, 'work', 'maintain-tmp'),
  });
  return {
    service,
    agent,
    store,
    events,
    notifications,
    repo,
    scratch: join(base, 'work', 'maintain-tmp'),
    usage,
    log: (turnId) => events.events(eventId(turnId), 0, 1000).map((e) => `${e.kind} ${e.message}`),
    advance: (ms) => {
      clock += ms;
    },
  };
}

describe('플랫폼 관리: 순수 함수', () => {
  test('브랜치·upstream·앞뒤 커밋 수·변경 파일을 읽는다', () => {
    expect(parseStatus('## main...origin/main [ahead 2, behind 1]\n M src/A.java\n?? docs/new file.md\nA  b.txt\n')).toEqual({
      branch: 'main',
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      gone: false,
      files: ['src/A.java', 'docs/new file.md', 'b.txt'],
    });
  });

  test('깨끗한 브랜치, upstream 없는 브랜치, 앞선 것만', () => {
    expect(parseStatus('## main...origin/main\n')).toEqual({
      branch: 'main',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      gone: false,
      files: [],
    });
    // 병합 뒤 원격 브랜치를 지웠다: upstream 은 남고 ahead 는 0 으로 나온다
    expect(parseStatus('## feat/1...origin/feat/1 [gone]\n')).toMatchObject({
      branch: 'feat/1',
      upstream: 'origin/feat/1',
      ahead: 0,
      gone: true,
    });
    expect(parseStatus('## feature/1234\n')).toMatchObject({ branch: 'feature/1234', upstream: null });
    expect(parseStatus('## fix/7...origin/fix/7 [ahead 3]')).toMatchObject({
      branch: 'fix/7',
      upstream: 'origin/fix/7',
      ahead: 3,
      behind: 0,
    });
    expect(parseStatus('## No commits yet on main\n')).toMatchObject({ branch: 'main' });
  });

  test('detached HEAD 를 알아본다', () => {
    expect(parseStatus('## HEAD (no branch)\n').branch).toStartWith('HEAD');
  });

  test('소스 저장소: git 과 TypeScript 백엔드 소스가 있어야 한다', () => {
    const dir = tmp();
    expect(isSourceRepo(dir)).toBe(false);
    mkdirSync(join(dir, '.git'));
    expect(isSourceRepo(dir)).toBe(false); // 실행 파일만 받은 설치처럼 소스가 없는 곳
    mkdirSync(join(dir, 'server', 'src'), { recursive: true });
    writeFileSync(join(dir, 'server', 'src', 'main.ts'), '');
    expect(isSourceRepo(dir)).toBe(true);
    expect(isSourceRepo(null)).toBe(false);
  });

  test('저장소 찾기: 꺼짐, 지정한 경로, 홈이나 그 위 폴더(bun run dev 는 server/ 에서 돈다)', () => {
    const base = tmp();
    const repo = sourceRepo(base);
    const off = { enabled: false, repoDir: null };
    expect(locateRepo(off, repo)).toEqual({ repo: null, reason: '꺼져 있습니다(MAINTAIN_ENABLED=false).' });
    expect(locateRepo({ enabled: true, repoDir: repo }, base)).toEqual({ repo, reason: null });
    expect(locateRepo({ enabled: true, repoDir: base }, base).reason).toBe(
      `MAINTAIN_REPO_DIR(${base}) 가 플랫폼 소스 저장소가 아닙니다(.git · server/src/main.ts 필요).`,
    );
    expect(locateRepo({ enabled: true, repoDir: null }, repo)).toEqual({ repo, reason: null });
    expect(locateRepo({ enabled: true, repoDir: null }, join(repo, 'server'))).toEqual({ repo, reason: null });
    expect(locateRepo({ enabled: true, repoDir: null }, base).reason).toStartWith('실행 위치에 플랫폼 소스 저장소가 없습니다.');
  });

  test('시스템 프롬프트: 푸시·재시작·비밀값을 멀리하고, 작업 중인지는 system/status 로 본다', () => {
    const sys = systemPrompt('repo', 8777, '/work/maintain-tmp', false);
    expect(sys).toContain('http://127.0.0.1:8777/api/skills');
    expect(sys).toContain('git push 는 하지 않습니다');
    expect(sys).toContain('/api/system/restart·shutdown 을 호출하거나');
    expect(sys).toContain('.env 는 읽지도');
    expect(sys).toContain('`bun test --no-env-file --cwd server`');
    // Java 판을 지웠다 — 이 저장소에는 Gradle 이 없다
    expect(sys).not.toContain('gradlew');
    // 화면은 화면 앱(web/) — 확인과 다시 빌드를 안내한다(server/static 에는 스크립트가 없다)
    expect(sys).toContain('`bun run --no-env-file --cwd web build`');
    expect(sys).not.toContain('node --check');
    // 작업 공간 API 는 이 세션에서 막혀 있으므로 안내하지 않는다
    expect(sys).not.toContain('/api/workspaces');
    expect(sys).toContain('`/api/system/status` 의 `busy`');
    // 저장소 밖에서 쓸 수 있는 곳은 임시 파일 자리뿐이다(3.8.2 — 세션의 파일 도구가 저장소와 그 자리 안으로 묶인다)
    expect(sys).toContain('임시 파일은 /work/maintain-tmp 에 두세요');
    expect(sys).not.toContain('사용자 임시 폴더');
    expect(systemPrompt('repo', 8777, 'C:\\dev\\work\\maintain-tmp', true)).toContain('임시 파일은 C:/dev/work/maintain-tmp 에 두세요');
    expect(systemPrompt('repo', 8777, null, false)).toContain('임시 파일은 작업 디렉터리 안에 쓰고 끝나면 지우세요');
    expect(systemPrompt('C:\\src\\repo', 8777, null, true)).toContain('작업 디렉터리(C:/src/repo)');
    expect(systemPrompt('repo', 8777, null, true)).toContain('PowerShell 도구는 없습니다');
  });
});

describe('플랫폼 관리: 접수·실행', () => {
  test('요청: 저장소에서 개발 단계 세션(출처 maintain), 이어지는 요청은 같은 세션', async () => {
    const h = harness({ MAINTAIN_EFFORT: 'high' });
    h.agent.script.push(result('고쳤습니다'), result('이어서 했습니다'));
    const t = h.service.submit('  버그 고쳐 줘  ', null, 'OPUS');
    expect([t.state, t.threadId, t.model]).toEqual([NEW, t.id, 'opus']);
    expect(h.service.busy()).toBe(true);
    await h.service.idle();
    expect(h.service.busy()).toBe(false);
    const done = h.store.find(t.id)!;
    expect([done.state, done.answerMd, done.claudeSessionId, done.turns, done.inputTokens]).toEqual([DONE, '고쳤습니다', 'sid-1', 3, 100]);
    const req = h.agent.requests[0]!;
    expect([req.cwd, req.sessionId, req.resume, req.stage, req.prompt]).toEqual([h.repo, 'sid-1', false, 'FIX', '버그 고쳐 줘']);
    expect(req.overrides).toEqual({ model: 'opus', effort: 'high', timeoutMs: 7_200_000, maxTurns: 300, source: 'maintain' });
    expect(req.allowedTools).toContain('Bash(bun test --no-env-file --cwd server:*)');
    expect(req.systemAppend).toContain(`작업 디렉터리(${h.repo.replaceAll('\\', '/')})`); // 프롬프트는 / 로 적는다(Windows)
    // 저장소 밖에서 쓸 수 있는 곳은 임시 파일 자리뿐이다(3.8.2): 만들어 두고, 엔진에 열어 달라고 넘기고, 프롬프트로 알린다
    expect(req.writeDirs).toEqual([h.scratch]);
    expect(existsSync(h.scratch)).toBe(true);
    expect(req.systemAppend).toContain(`임시 파일은 ${h.scratch.replaceAll('\\', '/')} 에 두세요`);
    expect(h.log(t.id)).toEqual(
      expect.arrayContaining([
        'STATE 플랫폼 관리 요청 접수 → NEW',
        'STATE NEW → RUNNING',
        'CLAUDE ▶ 플랫폼 관리 세션 시작 (상한 120분/300턴)',
        'STATE → DONE',
      ]),
    );
    expect(h.notifications.recent().map((n) => [n.kind, n.level, n.title, n.link])).toEqual([
      ['maintain', 'ok', '플랫폼 관리 완료: 버그 고쳐 줘', '#maintain'],
    ]);

    const next = h.service.submit('이어서', t.id, null);
    await h.service.idle();
    expect([next.threadId, h.agent.requests[1]!.sessionId, h.agent.requests[1]!.resume, h.agent.requests[1]!.overrides?.model]).toEqual([
      t.id,
      'sid-1',
      true,
      null,
    ]);
    const thread = h.service.thread(t.id, 0)!;
    expect(thread.turns.map((x) => x.answerMd)).toEqual(['고쳤습니다', '이어서 했습니다']);
    expect(thread.liveId).toBe(next.id);
    expect(h.service.thread(999, 0)).toBeNull();
  });

  test('받을 수 없는 요청', async () => {
    const h = harness();
    expect(() => h.service.submit(' ', null, null)).toThrow('요청을 입력하세요.');
    expect(() => h.service.submit('x'.repeat(8001), null, null)).toThrow('요청이 너무 깁니다(8000자 이내).');
    expect(() => h.service.submit('a', null, 'gpt')).toThrow('모델은 [fable, opus, sonnet, haiku] 중 하나여야 합니다: gpt');
    expect(() => h.service.submit('a', 99, null)).toThrow('이어갈 대화를 찾을 수 없습니다: #99');
    h.usage.limited = true;
    expect(() => h.service.submit('a', null, null)).toThrow('Claude 사용량 한도에 걸려 있습니다. 리셋(14:20) 뒤에 보내 주세요.');
    h.usage.limited = false;
    const run = held();
    h.agent.script.push(run.step);
    h.service.submit('하나', null, null);
    // 저장소를 직접 고치므로 한 번에 하나
    expect(() => h.service.submit('둘', null, null)).toThrow('앞선 요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 보내 주세요.');
    await run.started;
    run.finish(result('끝'));
    await h.service.idle();
  });

  test('설정의 기본 모델도 고를 수 있는 모델로만(대문자는 소문자로, 모르는 값은 개발 모델)', () => {
    expect(harness({ MAINTAIN_MODEL: 'Opus' }).service.normalizeModel(null)).toBe('opus');
    database?.close();
    const h = harness({ MAINTAIN_MODEL: 'gpt-4' });
    expect(h.service.normalizeModel(' ')).toBeNull();
    expect(on(h.service.overview(5)).defaultModel).toBe('sonnet');
  });

  test('꺼져 있거나 저장소가 아니면 받지 않고 이유를 알린다', () => {
    const h = harness({ MAINTAIN_ENABLED: 'false' });
    expect(h.service.enabled).toBe(false);
    expect(h.service.overview(30)).toEqual({ enabled: false, reason: '꺼져 있습니다(MAINTAIN_ENABLED=false).' });
    expect(() => h.service.submit('a', null, null)).toThrow('플랫폼 관리를 쓸 수 없습니다: 꺼져 있습니다(MAINTAIN_ENABLED=false).');
  });

  test('이어 쓸 세션이 없으면 새 세션으로 한 번 더', async () => {
    const h = harness();
    h.agent.script.push(
      result('처음'),
      new AgentError('claude(agent) 실패 (exit=1): No conversation found with session ID: sid-1'),
      result('새로'),
    );
    const t = h.service.submit('처음', null, null);
    await h.service.idle();
    const next = h.service.submit('이어서', t.id, null);
    await h.service.idle();
    expect(h.agent.requests.map((r) => [r.sessionId, r.resume])).toEqual([
      ['sid-1', false],
      ['sid-1', true],
      ['sid-2', false],
    ]);
    expect([h.store.find(next.id)!.state, h.store.find(next.id)!.claudeSessionId]).toEqual([DONE, 'sid-2']);
    expect(h.log(next.id)).toContain('INFO 이전 대화 세션을 찾지 못해 새 세션으로 시작합니다(앞선 대화 맥락 없음)');
  });

  test('오류 결과·실패는 FAILED, 답은 상한에서 자른다', async () => {
    const h = harness({ MAINTAIN_MAX_ANSWER_CHARS: '5' });
    h.agent.script.push(result('0123456789', { error: true }), new Error('엔진 고장'));
    const a = h.service.submit('a', null, null);
    await h.service.idle();
    expect([h.store.find(a.id)!.state, h.store.find(a.id)!.answerMd]).toEqual([FAILED, '01234\n\n…(답변이 길어 5자에서 잘랐습니다)']);
    const b = h.service.submit('b', null, null);
    await h.service.idle();
    expect([h.store.find(b.id)!.state, h.store.find(b.id)!.lastError]).toEqual([FAILED, '엔진 고장']);
  });
});

describe('플랫폼 관리: 중단·기동 정리', () => {
  test('실행 중이면 세션을 끊고 ABORTED, 시작 전이면 세션을 띄우지 않고 바로 닫는다', async () => {
    const h = harness();
    const run = held();
    h.agent.script.push(run.step);
    const t = h.service.submit('길게', null, null);
    await run.started;
    h.agent.killable.add('sid-1');
    expect(h.service.abort(t.id)).toBe('중단을 요청했습니다. 그때까지 고친 내용은 저장소에 남습니다.');
    expect(h.agent.killed).toEqual(['sid-1']);
    run.finish(result('여기까지'));
    await h.service.idle();
    expect([h.store.find(t.id)!.state, h.store.find(t.id)!.answerMd, h.store.find(t.id)!.lastError]).toEqual([
      ABORTED,
      '여기까지',
      '사용자 중단',
    ]);
    expect(h.service.abort(t.id)).toBe('이미 끝난 요청입니다 (ABORTED).');

    // 시작 전(접수 직후): 바로 닫혀 다음 요청을 받는다
    const queued = h.service.submit('곧 취소', null, null);
    expect(h.service.abort(queued.id)).toBe('중단했습니다.');
    expect([h.store.find(queued.id)!.state, h.store.find(queued.id)!.lastError]).toEqual([ABORTED, '사용자 중단(시작 전)']);
    await h.service.idle();
    expect(h.agent.requests).toHaveLength(1);
    expect(h.service.abort(999)).toBe('요청을 찾을 수 없습니다: #999');
  });

  test('기동 때 진행 중이던 요청은 실패로 닫고(꺼져 있어도), 그런 요청은 중단하면 바로 닫힌다', () => {
    const h = harness({ MAINTAIN_ENABLED: 'false' });
    const running = h.store.insert('하던 일', 0, null);
    running.state = RUNNING;
    running.startedAt = new Date();
    h.store.update(running);
    const waiting = h.store.insert('기다리던 일', 0, null);
    const stale = h.store.insert('남은 일', 0, null);
    stale.state = RUNNING;
    h.store.update(stale);
    // 이 프로세스가 돌리지 않는 진행 중 차례: 중단하면 바로 닫는다
    expect(h.service.abort(stale.id)).toBe('중단했습니다.');
    h.service.start();
    expect([h.store.find(running.id)!.state, h.store.find(running.id)!.lastError]).toEqual([
      FAILED,
      '플랫폼 재시작으로 중단되었습니다. 고치던 내용은 저장소에 남아 있으니 「이어서 진행해 줘」라고 보내면 같은 세션으로 계속합니다.',
    ]);
    expect(h.store.find(waiting.id)!.lastError).toBe('플랫폼 재시작으로 시작하지 못했습니다. 다시 보내 주세요.');
    expect(h.store.find(stale.id)!.state).toBe(ABORTED);
  });
});

describe('플랫폼 관리: 현황·저장소 상태·푸시', () => {
  test('현황: 대화 목록·모델·실행 중인 요청', async () => {
    const h = harness();
    h.agent.running.set('sid-2', { model: 'opus', effort: 'high', stage: 'FIX', startedAt: 99 });
    const run = held();
    h.agent.script.push(result('끝'), run.step);
    const first = h.service.submit('첫 요청', null, null);
    await h.service.idle();
    const live = h.service.submit('둘째 대화', null, null);
    await run.started;
    const ov = on(h.service.overview(30));
    expect(ov).toMatchObject({
      enabled: true,
      runningId: live.id,
      runningThread: live.id,
      models: ['fable', 'opus', 'sonnet', 'haiku'],
      defaultModel: 'sonnet',
      repo: h.repo,
      limited: false,
      limitUntil: null,
    });
    expect(ov.threads.map((r) => [r.id, r.title, r.state, r.turns])).toEqual([
      [live.id, '둘째 대화', RUNNING, 1],
      [first.id, '첫 요청', DONE, 1],
    ]);
    expect(h.service.thread(live.id, 0)!.running).toEqual({ model: 'opus', effort: 'high', startedAt: 99 });
    run.finish(result('끝'));
    await h.service.idle();
  });

  test('저장소 상태와 푸시(강제 없음): 올릴 커밋이 없으면 알리고, 요청 처리 중에는 올리지 않는다', async () => {
    const h = harness();
    // upstream 없는 새 브랜치: 푸시하면 -u 로 연결된다
    let st = on(await h.service.status());
    expect(st).toMatchObject({ enabled: true, branch: 'main', upstream: null, ahead: 0, dirty: 0, busy: false });
    expect(st.head).toEndWith(' init');
    expect(await h.service.push()).toEqual({ ok: true, result: 'main 브랜치를 origin 에 올렸습니다.' });
    expect(await h.service.push()).toEqual({ ok: false, result: '올릴 커밋이 없습니다.' });

    writeFileSync(join(h.repo, 'a.txt'), 'a');
    git(h.repo, 'add', 'a.txt');
    git(h.repo, 'commit', '-q', '-m', '두 번째');
    writeFileSync(join(h.repo, 'dirty.txt'), 'x');
    st = on(await h.service.status()); // 푸시한 뒤에는 기억해 둔 상태를 버린다
    expect(st).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 1, dirty: 1, files: ['dirty.txt'] });
    expect(st.unpushed![0]).toEndWith(' 두 번째');
    expect(await h.service.push()).toEqual({ ok: true, result: 'main 브랜치를 origin 에 올렸습니다 (커밋 1건).' });

    const run = held();
    h.agent.script.push(run.step);
    h.service.submit('작업', null, null);
    expect(await h.service.push()).toEqual({ ok: false, result: '요청을 처리하는 중입니다. 끝난 뒤 올리세요.' });
    await run.started;
    run.finish(result('끝'));
    await h.service.idle();

    git(h.repo, 'checkout', '-q', '--detach');
    expect(await h.service.push()).toEqual({ ok: false, result: '브랜치에 있지 않습니다(detached HEAD). 터미널에서 확인하세요.' });
  });

  test('「재시작 적용」: 감시자가 있고 띄운 뒤 프로그램이 바뀌었으면 restartNeeded', async () => {
    const program = {
      startedAt: 1_000,
      built: 900 as number | null,
      moved: false,
      builtAt: () => program.built,
      changed: () => program.moved,
    };
    const h = harness({}, undefined, undefined, program);
    expect(await h.service.status()).toMatchObject({ builtAt: 900, restartNeeded: false });
    program.moved = true; // 플랫폼 관리 세션이 새 실행 파일을 만들어 넣었다(옛 시각으로 넣어도 바뀐 것은 안다)
    h.advance(10_000); // 상태는 3초 기억한다
    expect(await h.service.status()).toMatchObject({ builtAt: 900, restartNeeded: true });
    program.built = null; // 알 수 없으면 버튼을 띄우지 않는다
    h.advance(10_000);
    const st = on(await h.service.status());
    expect(st.restartNeeded).toBeUndefined();
    expect(st.builtAt).toBeUndefined();
  });

  test('「재시작 적용」: 실행 파일을 바꿔 넣으면(cp+mv) 미리 만든 program 으로 알아본다 — 기동 사이에 바꿔도', async () => {
    // core thisProgram 의 실행 파일 방식처럼: 만들 때 파일 id 를 잡고, 부를 때마다 지금 id 와 비교한다
    const dir = tmp();
    const exe = join(dir, 'dev-agent');
    writeFileSync(exe, 'v1');
    const capture = (): RunningProgram => {
      const first = fileId(exe);
      return { startedAt: 1_000, builtAt: () => statSync(exe).mtimeMs, changed: () => fileId(exe) !== first };
    };
    // 새 실행 파일을 옆에 만들어 mv 로 넣는다(파일 번호가 바뀐다)
    const swap = (content: string) => {
      writeFileSync(join(dir, 'dev-agent.new'), content);
      renameSync(join(dir, 'dev-agent.new'), exe);
    };
    const program = capture(); // 프로세스 시작 때(main.ts 맨 앞)
    swap('v2'); // DB 열기·마이그레이션 사이에 업데이터가 넣었다
    // 서비스를 만들 때 잡았다면 새 파일이 기준이 되어 끝까지 모른다(이 PR 첫 고침의 빈틈)
    expect(capture().changed()).toBe(false);
    const h = harness({}, undefined, undefined, program);
    expect(on(await h.service.status()).restartNeeded).toBe(true);
    swap('v3'); // 띄운 뒤에 또 넣어도 그대로 안다(부를 때마다 새로 만들지 않는다 — 3.7.1 까지의 결함)
    h.advance(10_000); // 상태는 3초 기억한다
    expect(on(await h.service.status()).restartNeeded).toBe(true);
  });

  test('「재시작 적용」: 프로그램을 주지 않으면(소스 실행) dev server/src 와 core src 중 늦은 시각을 본다', async () => {
    // core 의 소스 파일 하나를 dev 의 어느 파일보다 늦은 시각으로 둔다(내용은 그대로, 끝나면 시각을 되돌린다).
    // core 폴더는 program.ts 를 거치지 않고 따로 찾는다 — 그래야 기본 폴더 목록을 잘못 바꿔도 시험이 깨진다
    const coreFile = realPath(Bun.resolveSync('@forgestead/agent-core/log.ts', import.meta.dir));
    const devDir = join(import.meta.dir, '..', 'src');
    const saved = statSync(coreFile);
    const sec = Math.ceil(Date.now() / 1000) + 2;
    expect(newestMtime(devDir, SOURCE_EXTENSIONS)!).toBeLessThan(sec * 1000);
    utimesSync(coreFile, sec, sec);
    try {
      const h = harness();
      const st = on(await h.service.status());
      expect(st.builtAt).toBe(sec * 1000);
      const newest = Math.max(...sourceDirs().map((d) => newestMtime(d, SOURCE_EXTENSIONS) ?? 0));
      expect(st.builtAt).toBe(Math.round(newest));
      expect(sameFile(dirname(coreFile), sourceDirs()[1]!)).toBe(true);
    } finally {
      utimesSync(coreFile, saved.atime, saved.mtime);
    }
  });

  test('「재시작 적용」: 감시자 없이 띄웠으면(bun run dev) 바뀌어도 띄우지 않는다 — 「재시작」이 거부된다', async () => {
    const program = { startedAt: 1_000, builtAt: () => 2_000, changed: () => true };
    const h = harness({}, undefined, undefined, program, false);
    expect(await h.service.status()).toMatchObject({ builtAt: 2_000, restartNeeded: false });
  });

  test('원격 브랜치를 지웠으면([gone]) 올릴 커밋이 있으니 다시 올린다', async () => {
    const h = harness();
    git(h.repo, 'checkout', '-q', '-b', 'feat/1');
    writeFileSync(join(h.repo, 'f.txt'), '1');
    git(h.repo, 'add', '.');
    git(h.repo, 'commit', '-q', '-m', 'f1');
    expect((await h.service.push()).ok).toBe(true);
    // PR 을 병합하고 원격 브랜치를 지웠다(delete_branch_on_merge) → fetch --prune
    git(h.repo, 'push', '-q', 'origin', '--delete', 'feat/1');
    git(h.repo, 'fetch', '-q', '--prune');
    writeFileSync(join(h.repo, 'f.txt'), '2');
    git(h.repo, 'commit', '-q', '-am', 'f2');
    expect(await h.service.status()).toMatchObject({ branch: 'feat/1', upstream: 'origin/feat/1', ahead: 0 });
    expect(await h.service.push()).toEqual({ ok: true, result: 'feat/1 브랜치를 origin 에 올렸습니다.' });
    expect(git(join(root, 'origin.git'), 'log', '-1', '--format=%s', 'feat/1').trim()).toBe('f2');
  });

  test('올리는 동안에는 새 요청을 받지 않는다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowGit: GitFn = async (repo, timeoutMs, args) => {
      if (args[0] === 'push') {
        await gate;
      }
      return runGit(repo, timeoutMs, args);
    };
    const h = harness({}, undefined, slowGit);
    const pushing = h.service.push();
    await Bun.sleep(200); // 상태 조회를 지나 push 에서 기다린다
    expect(() => h.service.submit('작업', null, null)).toThrow('저장소를 올리는 중입니다. 끝난 뒤 보내 주세요.');
    expect(await h.service.push()).toEqual({ ok: false, result: '올리는 중입니다.' });
    release();
    expect((await pushing).ok).toBe(true);
  });

  test('명령이 상한을 넘기면 자손까지 죽이고, 자손이 출력을 붙잡고 있어도 기다리지 않고 끝낸다', async () => {
    // 자손(손자)이 부모의 출력 파이프를 물려받아 붙잡는다 — git 이 띄운 ssh 가 그런다
    const script =
      "Bun.spawn([process.execPath, '--no-env-file', '-e', 'setTimeout(() => {}, 20000)'], { stdout: 'inherit', stderr: 'inherit' }); setTimeout(() => {}, 20000);";
    const started = Date.now();
    await expect(runCommand([process.execPath, '--no-env-file', '-e', script], tmp(), cleanEnv(), 500, '시험 명령')).rejects.toThrow(
      '시험 명령 타임아웃(0초)',
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  test('git 의 실패는 종료 코드와 오류 글로 돌려준다', async () => {
    const r = await runGit(tmp(), 20_000, ['status']);
    expect(r.exit).not.toBe(0);
    expect(r.err.toLowerCase()).toContain('not a git repository');
  });
});

describe('플랫폼 관리 화면 API', () => {
  test('현황·접수·대화·중단·푸시(Java 와 같은 응답)', async () => {
    const h = harness();
    const config = loadConfig({}, new Map(), tmpdir());
    const handler = createHandler(config, { routes: [maintainRoutes(h.service)] });
    const BASE = `http://127.0.0.1:${config.port}`;
    const call = async (method: string, path: string, form?: Record<string, string>) => {
      const init: RequestInit = { method };
      if (form !== undefined) {
        init.body = new URLSearchParams(form).toString();
        init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      }
      const res = await handler(new Request(BASE + path, init));
      return { status: res.status, body: (res.status === 404 ? null : await res.json()) as any };
    };
    h.agent.script.push(result('끝'));
    expect((await call('POST', '/api/maintain', { question: '고쳐 줘', model: 'haiku' })).body).toEqual({ ok: true, id: 1, threadId: 1 });
    await h.service.idle();
    expect((await call('POST', '/api/maintain', { question: ' ' })).body).toEqual({ ok: false, result: '요청을 입력하세요.' });
    expect((await call('POST', '/api/maintain', {})).status).toBe(400);
    expect((await call('GET', '/api/maintain?limit=5')).body).toMatchObject({
      enabled: true,
      runningId: null,
      threads: [{ id: 1, title: '고쳐 줘', state: DONE }],
    });
    expect((await call('GET', '/api/maintain/threads/1?afterId=0')).body.turns[0]).toMatchObject({
      id: 1,
      answerMd: '끝',
      model: 'haiku',
      active: false,
    });
    expect((await call('GET', '/api/maintain/threads/9')).status).toBe(404);
    expect((await call('POST', '/api/maintain/1/abort')).body).toEqual({ ok: true, result: '이미 끝난 요청입니다 (DONE).' });
    expect((await call('GET', '/api/maintain/status')).body).toMatchObject({ enabled: true, branch: 'main' });
    expect((await call('POST', '/api/maintain/push')).body).toEqual({ ok: true, result: 'main 브랜치를 origin 에 올렸습니다.' });
  });
});

describe('플랫폼 관리: 기동 배선(「재시작 적용」 기준은 프로세스 시작 때)', () => {
  test('기동(createServices)은 넘겨받은 program 을 그대로 플랫폼 관리에 쓴다', async () => {
    const base = tmp();
    const repo = sourceRepo(base);
    // 이 프로세스와 다른 값을 돌려주는 가짜 — 기동이 새로 만들면 builtAt 이 실제 소스 시각이 되어 깨진다
    const program: RunningProgram = { startedAt: 1_000, builtAt: () => 2_000, changed: () => true };
    const env = { DEV_AGENT_RUN_MODE: 'systemd', MAINTAIN_REPO_DIR: repo, ISSUE_ENABLED: 'false', FORGESTEAD_PEERS: 'off' };
    const config = { ...loadConfig(env, new Map(), base), port: 18_779 };
    database = openMemoryDatabase();
    const services = createServices(config, database, { program });
    try {
      const handler = createHandler(config, { routes: services.routes });
      const res = await handler(new Request(`http://127.0.0.1:${config.port}/api/maintain/status`));
      expect(await res.json()).toMatchObject({ enabled: true, builtAt: 2_000, restartNeeded: true });
    } finally {
      await services.stop();
    }
  });

  test('main.ts 는 다른 초기화보다 먼저 program 을 만들어 기동에 넘긴다', () => {
    // 윈도우 체크아웃은 줄 끝이 CRLF 다 — 맞춰 놓고 본다
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'main.ts'), 'utf8').replace(/\r\n/g, '\n');
    // main() 의 첫 문장(주석은 건너뛴다)이 program 만들기다 — 홈·로그·.env·포트·DB 보다 먼저
    expect(src).toMatch(/async function main\(\): Promise<void> \{\n(?:[ \t]*\/\/[^\n]*\n)*[ \t]*const program = devProgram\(\);\n/);
    expect(src).toContain('createServices(live, database, { program })');
  });
});
