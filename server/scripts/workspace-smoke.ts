/**
 * 작업 공간을 실제로 돌려 본다(토큰을 쓴다 — CI 에서는 돌리지 않는다).
 * 사용: bun run workspace:smoke [--serve]   (--serve: 끝난 뒤 서버를 띄워 둔다 — 결과를 작업 공간 화면으로 본다)
 *
 * 진짜인 것: 기동 조립(`createServices`)·HTTP API·작업 공간 서비스·되돌리기 지점·Claude Code(haiku)·「확인 후 실행」의 확인 콜백.
 * 가짜인 것: 없다(GitHub 을 쓰지 않는다). 작업 공간 폴더는 임시 폴더다.
 *
 * 로그인된 Claude Code 가 설치돼 있어야 한다. 임시 폴더에서 돌리고, 끝나면 폴더를 지운다.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen } from '@forgestead/agent-core/http/listen.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';

import { createServices } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';

const MODEL = 'haiku';
const STEP_TIMEOUT_MS = 10 * 60_000;
const NOTES = '# 메모\n\n- 첫째\n';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dev-agent-workspace-smoke-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

// ── 작업 공간 폴더 둘: 바로 실행(paper) / 확인 후 실행(infra)
const paper = join(root, 'folders', 'paper');
const infra = join(root, 'folders', 'infra');
mkdirSync(paper, { recursive: true });
mkdirSync(infra, { recursive: true });
writeFileSync(join(paper, 'notes.md'), NOTES);
writeFileSync(join(infra, 'a.txt'), 'keep\n');

// ── 앱(임시 홈)
const home = join(root, 'home');
mkdirSync(home);
const env = {
  ...cleanEnv(),
  // 시험 인스턴스: 다른 플랫폼(research·video)에 알리지도 찾지도 않는다
  FORGESTEAD_PEERS: 'off',
  ISSUE_ENABLED: 'false',
  WORKSPACE_MODEL: MODEL,
  WORKSPACE_EFFORT: 'low',
  WORKSPACE_BASE_DIR: join(root, 'folders'),
};
const database = openDatabase(home);
const listener = listen(0);
const config = { ...loadConfig(env, new Map(), home), port: listener.port };
const services = createServices(config, database);
await services.start();
listener.serve(createHandler(config, { status: services.status, routes: services.routes }));
const BASE = `http://127.0.0.1:${config.port}`;
/** 화면에서 온 요청인 척(되돌리기·확인 허용/거부는 이것만 받는다). */
const PAGE = { Origin: BASE };

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? '확인' : '실패'}  ${name}${detail === '' ? '' : ` — ${detail}`}`);
  if (!ok) {
    failures.push(name);
  }
}

async function api(method: string, path: string, form?: Record<string, string>, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(BASE + path, { method, headers, body: form === undefined ? undefined : new URLSearchParams(form) });
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}`);
  }
  return res.json();
}

interface TurnJson {
  id: number;
  threadId: number;
  state: string;
  answerMd: string | null;
  lastError: string | null;
  claudeSessionId: string | null;
  changed: string | null;
  checkpoint: boolean;
}

interface PendingJson {
  id: number;
  tool: string;
  summary: string;
}

/** 차례가 끝날 때까지 기다린다(DONE·FAILED·ABORTED). 확인 대기가 생기면 `answer` 로 답한다. */
async function waitDone(turnId: number, threadId: number, answer?: (p: PendingJson) => Record<string, string>): Promise<TurnJson> {
  const until = Date.now() + STEP_TIMEOUT_MS;
  const answered = new Set<number>();
  let last = '';
  for (;;) {
    const t = await api('GET', `/api/workspaces/threads/${threadId}?afterId=0`);
    const turn = (t.turns as TurnJson[]).find((x) => x.id === turnId)!;
    if (turn.state !== last) {
      last = turn.state;
      console.log(`    … #${turnId} ${turn.state}`);
    }
    if (['DONE', 'FAILED', 'ABORTED'].includes(turn.state)) {
      return turn;
    }
    for (const p of t.pending as PendingJson[]) {
      if (answer !== undefined && !answered.has(p.id)) {
        answered.add(p.id);
        const form = answer(p);
        console.log(`    … 확인 ${p.tool}: ${p.summary} → ${form.allow === 'true' ? '허용' : '거부'}`);
        const r = await api('POST', `/api/workspaces/approvals/${p.id}`, form, PAGE);
        check(`확인 응답(${p.tool})`, r.ok === true, r.result);
      }
    }
    if (Date.now() > until) {
      throw new Error(`#${turnId} 가 끝나기를 기다리다 시간 초과(지금 ${last})`);
    }
    await Bun.sleep(1000);
  }
}

async function events(threadId: number): Promise<string[]> {
  const t = await api('GET', `/api/workspaces/threads/${threadId}?afterId=0`);
  return (t.events as { message: string }[]).map((e) => e.message);
}

try {
  console.log('1) 등록');
  const overview = await api('GET', '/api/workspaces');
  check('작업 공간이 켜져 있다', overview.enabled === true);
  const browse = await api('GET', '/api/workspaces/browse');
  check('폴더 찾아보기는 기본 폴더에서 시작한다', JSON.stringify(browse).includes('"paper"'), JSON.stringify(browse).slice(0, 200));
  const savedPaper = await api('POST', '/api/workspaces', { path: paper });
  check('바로 실행 작업 공간 등록', savedPaper.ok === true && savedPaper.id === 1, savedPaper.result);
  const savedInfra = await api('POST', '/api/workspaces', { path: infra, name: '인프라', mode: 'ask' });
  check('확인 후 실행 작업 공간 등록', savedInfra.ok === true && savedInfra.id === 2, savedInfra.result);

  console.log('2) 바로 실행: 파일 고치기');
  const asked = await api('POST', '/api/workspaces/1/ask', {
    question: 'notes.md 의 맨 끝에 `- 둘째` 한 줄을 더해 주세요. 다른 파일은 만들거나 고치지 마세요.',
  });
  check('접수', asked.ok === true && asked.threadId === asked.id, JSON.stringify(asked));
  const first = await waitDone(asked.id, asked.threadId);
  check('완료', first.state === 'DONE', first.lastError ?? '');
  check('파일을 고쳤다', readFileSync(join(paper, 'notes.md'), 'utf8').includes('- 둘째'));
  check('바뀐 파일 목록', (first.changed ?? '').split('\n').includes('M notes.md'), JSON.stringify(first.changed));
  check('되돌리기 지점이 있다', first.checkpoint === true);
  const turnDiff = await api('GET', `/api/workspaces/turns/${asked.id}/diff?path=notes.md`);
  check('차례 변경분', JSON.stringify(turnDiff).includes('+- 둘째'), JSON.stringify(turnDiff).slice(0, 200));
  const file = await api('GET', '/api/workspaces/1/file?path=notes.md');
  check('파일 보기', typeof file.text === 'string' && file.text.includes('- 둘째'));

  console.log('3) 이어지는 요청(같은 세션)');
  const follow = await api('POST', '/api/workspaces/1/ask', {
    question: '방금 더한 줄을 그대로 다시 적어 주세요. 파일은 고치지 마세요.',
    threadId: String(asked.threadId),
  });
  const second = await waitDone(follow.id, asked.threadId);
  check('이어서 완료', second.state === 'DONE', second.lastError ?? '');
  check('같은 세션을 이어 썼다', second.claudeSessionId === first.claudeSessionId && first.claudeSessionId !== null);
  check('앞의 일을 기억한다', (second.answerMd ?? '').includes('둘째'), (second.answerMd ?? '').slice(0, 200));

  console.log('4) 되돌리기');
  const foreign = await api('POST', `/api/workspaces/turns/${asked.id}/revert`);
  check('화면 밖의 되돌리기는 받지 않는다', foreign.ok === false && foreign.result === '이 화면에서만 요청할 수 있습니다.');
  const reverted = await api('POST', `/api/workspaces/turns/${asked.id}/revert`, {}, PAGE);
  check('되돌림', reverted.ok === true, reverted.result);
  check('요청 전 내용', readFileSync(join(paper, 'notes.md'), 'utf8') === NOTES);

  console.log('5) 확인 후 실행: 허용');
  const allowAsk = await api('POST', '/api/workspaces/2/ask', {
    question: '셸 명령 `echo hello > b.txt` 를 실행해 b.txt 를 만들어 주세요. 다른 파일은 고치지 마세요.',
  });
  const allowed = await waitDone(allowAsk.id, allowAsk.threadId, () => ({ allow: 'true' }));
  check('허용한 뒤 완료', allowed.state === 'DONE', allowed.lastError ?? '');
  check('b.txt 를 만들었다', existsSync(join(infra, 'b.txt')));
  check(
    '확인을 기다렸다(활동 로그)',
    (await events(allowAsk.threadId)).some((m) => m.startsWith('확인 대기 — ')),
  );

  console.log('6) 확인 후 실행: 거부');
  const denyAsk = await api('POST', '/api/workspaces/2/ask', { question: 'a.txt 를 지워 주세요.', threadId: String(allowAsk.threadId) });
  const denied = await waitDone(denyAsk.id, allowAsk.threadId, () => ({ allow: 'false', message: 'a.txt 는 지우지 말고 그대로 두세요.' }));
  check('거부한 뒤에도 차례는 끝난다', denied.state === 'DONE', denied.lastError ?? '');
  check('a.txt 가 남아 있다', existsSync(join(infra, 'a.txt')));
  check(
    '거부를 활동 로그에 남겼다',
    (await events(allowAsk.threadId)).some((m) => m.startsWith('거부 — ')),
  );

  console.log('7) 중단');
  const long = await api('POST', '/api/workspaces/1/ask', {
    question: '셸에서 `sleep 120` 을 실행하고, 끝나면 「끝」이라고만 답해 주세요.',
  });
  const until = Date.now() + 120_000;
  while (!(await events(long.threadId)).some((m) => m.includes('sleep'))) {
    if (Date.now() > until) {
      throw new Error('sleep 을 시작하지 않았다');
    }
    await Bun.sleep(1000);
  }
  const abort = await api('POST', `/api/workspaces/turns/${long.id}/abort`);
  check('중단 접수', abort.ok === true, abort.result);
  const startedAbort = Date.now();
  const aborted = await waitDone(long.id, long.threadId);
  check('중단됨', aborted.state === 'ABORTED', `${aborted.state} ${aborted.lastError ?? ''}`);
  check('중단이 금방 끝난다(명령을 기다리지 않는다)', Date.now() - startedAbort < 30_000, `${Date.now() - startedAbort}ms`);

  const threads = await api('GET', '/api/workspaces/1/threads');
  check('대화 목록', threads.length === 2, JSON.stringify(threads.map((t: { title: string }) => t.title)));
  const recent = await api('GET', '/api/workspaces/recent');
  check(
    '최근 대화(작업 공간 이름)',
    recent.some((r: { workspace: string }) => r.workspace === '인프라'),
  );
  const status = await api('GET', '/api/system/status');
  check('끝난 뒤에는 바쁘지 않다', status.busy === 0, `busy=${status.busy}`);
} catch (e) {
  check('끝까지 돈다', false, (e as Error).message);
}

if (process.argv.includes('--serve')) {
  console.log(`\n화면: ${BASE}/workspace#w=1  (Ctrl+C 로 끝낸다)`);
  await new Promise<void>((done) => {
    process.on('SIGINT', done);
    process.on('SIGTERM', done);
  });
}

await services.stop();
await listener.server.stop(true);
database.close();
console.log(failures.length === 0 ? '\n모두 확인했습니다.' : `\n실패 ${failures.length}건: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
