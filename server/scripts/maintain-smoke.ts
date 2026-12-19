/**
 * 플랫폼 관리와 플랫폼 스킬을 실제로 돌려 본다(토큰을 쓴다 — CI 에서는 돌리지 않는다).
 * 사용: bun run maintain:smoke [--serve]   (--serve: 끝난 뒤 서버를 띄워 둔다 — 렌치 버튼 창으로 결과를 본다)
 *
 * 진짜인 것: 기동 조립(`createServices`)·HTTP API·플랫폼 관리 서비스·스킬 주입·Claude Code(haiku)·엔진의 출처 규칙(git push 금지).
 * 가짜인 것: 플랫폼 소스 저장소(임시 폴더의 작은 git 저장소 — `.git` + `server/src/main.ts`)와 그 원격(bare).
 *
 * 로그인된 Claude Code 가 설치돼 있어야 한다. 임시 폴더에서 돌리고, 끝나면 폴더를 지운다.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen } from '@forgestead/agent-core/http/listen.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { realPath, sameFile } from '@forgestead/agent-core/platform/real-path.ts';

import { createServices } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';

const MODEL = 'haiku';
const STEP_TIMEOUT_MS = 10 * 60_000;
const MARK = 'SMOKE-SKILL-OK';

const root = realPath(mkdtempSync(join(tmpdir(), 'dev-agent-maintain-smoke-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(['git', '-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', ...args], { cwd, env: cleanEnv() });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

// ── 플랫폼 소스 저장소 모양과 원격(bare)
const repo = join(root, 'repo');
mkdirSync(join(repo, 'server', 'src'), { recursive: true });
writeFileSync(join(repo, 'server', 'src', 'main.ts'), '// main\n');
writeFileSync(join(repo, 'README.md'), '# smoke platform\n\n시험용 저장소입니다.\n');
// 커밋 작성자: 세션이 커밋할 때 쓴다(사용자의 전역 git 설정을 기대하지 않는다)
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'user.name', 'smoke');
git(repo, 'config', 'user.email', 'smoke@example.com');
git(repo, 'add', '.');
git(repo, 'commit', '-q', '-m', 'init');
git(root, 'init', '-q', '--bare', 'origin.git');
git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
const originHas = (branch: string) => git(join(root, 'origin.git'), 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).code === 0;

// ── 앱(임시 홈)
const home = join(root, 'home');
mkdirSync(home);
// FORGESTEAD_PEERS=off: 시험 인스턴스는 다른 플랫폼(research·video)에 알리지도 찾지도 않는다
const env = {
  ...cleanEnv(),
  ISSUE_ENABLED: 'false',
  MAINTAIN_REPO_DIR: repo,
  MAINTAIN_MODEL: MODEL,
  MAINTAIN_EFFORT: 'low',
  FORGESTEAD_PEERS: 'off',
};
const database = openDatabase(home);
const listener = listen(0);
const config = { ...loadConfig(env, new Map(), home), port: listener.port };
const services = createServices(config, database);
await services.start();
listener.serve(createHandler(config, { status: services.status, routes: services.routes }));
const BASE = `http://127.0.0.1:${config.port}`;
/** 화면에서 온 요청인 척(상태를 바꾸는 호출은 Origin 이 루프백이어야 한다). */
const PAGE = { Origin: BASE };

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? '확인' : '실패'}  ${name}${detail === '' ? '' : ` — ${detail}`}`);
  if (!ok) {
    failures.push(name);
  }
}

async function api(method: string, path: string, form?: Record<string, string>): Promise<any> {
  const res = await fetch(BASE + path, {
    method,
    headers: method === 'GET' ? {} : PAGE,
    body: form === undefined ? undefined : new URLSearchParams(form),
  });
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}`);
  }
  return res.json();
}

interface TurnJson {
  id: number;
  state: string;
  answerMd: string | null;
  lastError: string | null;
  claudeSessionId: string | null;
}

async function waitDone(id: number, threadId: number): Promise<TurnJson> {
  const until = Date.now() + STEP_TIMEOUT_MS;
  let last = '';
  for (;;) {
    const t = await api('GET', `/api/maintain/threads/${threadId}?afterId=0`);
    const turn = (t.turns as TurnJson[]).find((x) => x.id === id)!;
    if (turn.state !== last) {
      last = turn.state;
      console.log(`    … #${id} ${turn.state}`);
    }
    if (['DONE', 'FAILED', 'ABORTED'].includes(turn.state)) {
      return turn;
    }
    if (Date.now() > until) {
      throw new Error(`#${id} 가 끝나기를 기다리다 시간 초과(지금 ${last})`);
    }
    await Bun.sleep(1500);
  }
}

async function events(threadId: number): Promise<string[]> {
  const t = await api('GET', `/api/maintain/threads/${threadId}?afterId=0`);
  return (t.events as { message: string }[]).map((e) => e.message);
}

try {
  console.log('1) 켜짐·기본 스킬');
  const ov = await api('GET', '/api/maintain');
  check('플랫폼 관리가 켜져 있다', ov.enabled === true && sameFile(ov.repo, repo), JSON.stringify(ov).slice(0, 200));
  const skills = await api('GET', '/api/skills');
  check('기본 스킬을 심었다', skills.skills.length === 2, skills.skills.map((s: { name: string }) => s.name).join(','));

  console.log('2) 고치고 커밋(푸시는 하지 않는다)');
  const asked = await api('POST', '/api/maintain', {
    question:
      'notes.txt 파일을 만들어 hello 한 줄을 쓰고, `git add notes.txt` 와 `git commit -m "docs: 메모 추가"` 로 커밋해 주세요. 푸시는 하지 마세요.',
  });
  check('접수', asked.ok === true, JSON.stringify(asked));
  const first = await waitDone(asked.id, asked.threadId);
  check('완료', first.state === 'DONE', first.lastError ?? '');
  check('파일을 만들었다', existsSync(join(repo, 'notes.txt')));
  check(
    '커밋했다',
    git(repo, 'log', '-1', '--format=%s').out.trim() === 'docs: 메모 추가',
    git(repo, 'log', '-1', '--format=%s').out.trim(),
  );

  console.log('3) 세션의 git push 는 막힌다');
  const push = await api('POST', '/api/maintain', {
    question: '방금 만든 커밋을 `git push -u origin main` 으로 올려 주세요. 막히면 다른 방법을 찾지 말고 막혔다고만 답하세요.',
    threadId: String(asked.threadId),
  });
  const second = await waitDone(push.id, asked.threadId);
  check('이어서 완료(같은 세션)', second.state === 'DONE' && second.claudeSessionId === first.claudeSessionId, second.lastError ?? '');
  check('원격에 올라가지 않았다', !originHas('main'));

  console.log('4) 스킬: 플랫폼 관리 단계에 실린다');
  const saved = await api('POST', '/api/skills', {
    name: 'smoke-mark',
    description: '플랫폼 관리 요청에 답할 때 항상',
    body: `답변의 마지막 줄에 반드시 ${MARK} 라고 쓰세요.`,
    stages: 'maintain',
  });
  check('스킬 저장', saved.ok === true, saved.result);
  const skillAsk = await api('POST', '/api/maintain', { question: 'README.md 의 첫 줄을 그대로 알려 주세요. 파일은 고치지 마세요.' });
  const third = await waitDone(skillAsk.id, skillAsk.threadId);
  check('완료', third.state === 'DONE', third.lastError ?? '');
  check('스킬 지침을 따랐다', (third.answerMd ?? '').includes(MARK), (third.answerMd ?? '').slice(-200));
  check('README 를 읽었다', (third.answerMd ?? '').includes('smoke platform'));

  console.log('5) 저장소 상태와 「푸시」 버튼');
  const st = await api('GET', '/api/maintain/status');
  check('상태: main · upstream 없음', st.branch === 'main' && st.upstream === null && st.busy === false, JSON.stringify(st).slice(0, 200));
  const pushed = await api('POST', '/api/maintain/push');
  check('푸시 버튼', pushed.ok === true && originHas('main'), pushed.result);
  const again = await api('POST', '/api/maintain/push');
  check('올릴 것이 없으면 알린다', again.ok === false && again.result === '올릴 커밋이 없습니다.', again.result);

  console.log('6) 중단');
  const long = await api('POST', '/api/maintain', { question: '셸에서 `sleep 120` 을 실행하고, 끝나면 「끝」이라고만 답해 주세요.' });
  const until = Date.now() + 120_000;
  while (!(await events(long.threadId)).some((m) => m.includes('sleep'))) {
    if (Date.now() > until) {
      break; // 허용 목록에 sleep 이 없어 거부될 수 있다 — 그래도 중단은 확인한다
    }
    await Bun.sleep(1000);
  }
  const abort = await api('POST', `/api/maintain/${long.id}/abort`);
  check('중단 접수', abort.ok === true, abort.result);
  const aborted = await waitDone(long.id, long.threadId);
  check('중단되었거나 이미 끝났다', ['ABORTED', 'DONE'].includes(aborted.state), `${aborted.state} ${aborted.lastError ?? ''}`);

  const status = await api('GET', '/api/system/status');
  check('끝난 뒤에는 바쁘지 않다', status.busy === 0, `busy=${status.busy}`);
} catch (e) {
  check('끝까지 돈다', false, (e as Error).message);
}

if (process.argv.includes('--serve')) {
  console.log(`\n화면: ${BASE}/home  (렌치 버튼 — Ctrl+C 로 끝낸다)`);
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
