/**
 * 질의(리서치)·루틴을 실제로 돌려 본다(토큰을 쓴다 — CI 에서는 돌리지 않는다).
 * 사용: bun run research:smoke [--serve]   (--serve: 끝난 뒤 서버를 띄워 둔다 — 결과를 리서치 화면으로 본다)
 *
 * 진짜인 것: 기동 조립(`createServices`)·HTTP API·질의 서비스·git(clone·읽기 전용 worktree)·Claude Code(haiku).
 * 가짜인 것: GitHub API(이 스크립트가 띄우는 작은 서버)와 원격 저장소(임시 폴더의 bare 저장소).
 *
 * 로그인된 Claude Code 가 설치돼 있어야 한다. 임시 폴더에서 돌리고, 끝나면 폴더를 지운다.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen } from '@forgestead/agent-core/http/listen.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';

import { createServices } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';

const REPO = 'acme/batch';
const MODEL = 'haiku';
const STEP_TIMEOUT_MS = 10 * 60_000;

const root = mkdtempSync(join(tmpdir(), 'dev-agent-research-smoke-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', ...args], { cwd, env: cleanEnv() });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} 실패: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

// ── 원격 저장소(bare): 배치 잡 셋(main), develop 에는 하나 더
const seed = join(root, 'seed');
const origin = join(root, 'origin.git');
mkdirSync(join(seed, 'jobs'), { recursive: true });
const job = (name: string, cron: string) => `// ${name} 배치 잡\nmodule.exports = { name: '${name}', cron: '${cron}', run: () => {} };\n`;
writeFileSync(join(seed, 'jobs', 'cleanup.js'), job('cleanup', '0 3 * * *'));
writeFileSync(join(seed, 'jobs', 'report.js'), job('report', '0 9 * * MON'));
writeFileSync(join(seed, 'jobs', 'sync.js'), job('sync', '*/10 * * * *'));
writeFileSync(join(seed, 'README.md'), '# batch\n\n`jobs/` 아래 파일 하나가 배치 잡 하나다.\n');
git(seed, 'init', '-q', '-b', 'main');
git(seed, 'add', '.');
git(seed, 'commit', '-q', '-m', 'init');
git(seed, 'checkout', '-q', '-b', 'develop');
writeFileSync(join(seed, 'jobs', 'archive.js'), job('archive', '0 4 1 * *'));
git(seed, 'add', '.');
git(seed, 'commit', '-q', '-m', 'archive 잡 추가');
git(root, 'clone', '-q', '--bare', seed, origin);

// ── 가짜 GitHub API(저장소·브랜치만)
const github = listen(0);
github.serve(async (req) => {
  const path = new URL(req.url).pathname;
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  switch (path) {
    case `/repos/${REPO}`:
      return reply({
        id: 1,
        full_name: REPO,
        default_branch: 'main',
        clone_url: origin,
        html_url: `https://github.example/${REPO}`,
        owner: { type: 'User' },
      });
    case `/repos/${REPO}/branches`:
      return reply([{ name: 'main' }, { name: 'develop' }]);
    case `/repos/${REPO}/branches/main`:
    case `/repos/${REPO}/branches/develop`:
      return reply({ name: path.slice(path.lastIndexOf('/') + 1) });
    default:
      return reply({ message: 'Not Found' }, 404);
  }
});

// ── 앱(임시 홈)
const home = join(root, 'home');
mkdirSync(home);
const env = {
  ...cleanEnv(),
  // 시험 인스턴스: 다른 플랫폼(research·video)에 알리지도 찾지도 않는다
  FORGESTEAD_PEERS: 'off',
  ISSUE_ENABLED: 'true',
  ISSUE_PROJECTS: REPO,
  ISSUE_LABEL: '',
  ISSUE_AGENT_MODEL: MODEL,
  ISSUE_AGENT_EFFORT: 'low',
  ISSUE_VERIFY_MODEL: MODEL,
  ISSUE_VERIFY_EFFORT: 'low',
  RESEARCH_MODEL: MODEL,
  RESEARCH_EFFORT: 'low',
  RESEARCH_VERIFY: 'true',
  GITHUB_TOKEN: 'smoke-token',
  GITHUB_API_URL: `http://127.0.0.1:${github.port}`,
};
const database = openDatabase(home);
const listener = listen(0);
const config = { ...loadConfig(env, new Map(), home), port: listener.port };
const services = createServices(config, database);
await services.start();
listener.serve(createHandler(config, { status: services.status, routes: services.routes }));
const BASE = `http://127.0.0.1:${config.port}`;

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? '확인' : '실패'}  ${name}${detail === '' ? '' : ` — ${detail}`}`);
  if (!ok) {
    failures.push(name);
  }
}

async function api(method: string, path: string, form?: Record<string, string>): Promise<any> {
  const res = await fetch(BASE + path, { method, body: form === undefined ? undefined : new URLSearchParams(form) });
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}`);
  }
  return res.json();
}

interface JobJson {
  id: number;
  state: string;
  resultMd: string | null;
  verifyState: string | null;
  verifyMd: string | null;
  lastError: string | null;
  claudeSessionId: string | null;
  turns: number;
}

/** 질의가 끝날 때까지 기다린다(DONE·FAILED·ABORTED). */
async function waitDone(id: number): Promise<JobJson> {
  const until = Date.now() + STEP_TIMEOUT_MS;
  let last = '';
  for (;;) {
    const t = await api('GET', `/api/research/${id}?limit=1`);
    const j = (t.items as JobJson[]).find((x) => x.id === id)!;
    if (j.state !== last) {
      last = j.state;
      console.log(`    … #${id} ${j.state}`);
    }
    if (['DONE', 'FAILED', 'ABORTED'].includes(j.state)) {
      return j;
    }
    if (Date.now() > until) {
      throw new Error(`#${id} 가 끝나기를 기다리다 시간 초과(지금 ${last})`);
    }
    await Bun.sleep(1500);
  }
}

const refDir = (branch: string) => join(home, 'work', 'acme__batch__ref', branch);

try {
  console.log('1) 선택지·브랜치');
  const options = await api('GET', '/api/research/options');
  check('질의가 켜져 있다', options.enabled === true && options.projects.includes(REPO));
  const branches = await api('GET', `/api/research/branches?project=${encodeURIComponent('batch')}`);
  check(
    '브랜치 목록(기본 브랜치 먼저)',
    JSON.stringify(branches.branches) === JSON.stringify(['main', 'develop']),
    JSON.stringify(branches),
  );

  console.log('2) 첫 질문(2차 검증 켬)');
  const asked = await api('POST', '/api/research', {
    question: 'jobs/ 폴더의 배치 잡을 이름·cron 표현식으로 표에 정리해 주세요. 잡이 모두 몇 개인지도 적어 주세요.',
    projects: 'batch',
  });
  check('접수', asked.ok === true && asked.id === 1, asked.result);
  const first = await waitDone(1);
  check('완료', first.state === 'DONE', first.lastError ?? '');
  const doc = first.resultMd ?? '';
  check('문서 틀(## 요약)', doc.includes('## 요약'));
  check(
    '잡 셋을 모두 찾았다',
    ['cleanup', 'report', 'sync'].every((n) => doc.includes(n)),
  );
  check('develop 의 잡은 없다(main 을 봤다)', !doc.includes('archive'));
  check('2차 검증을 돌렸다', ['PASS', 'FIXED', 'FAIL', 'SKIPPED'].includes(first.verifyState ?? ''), `${first.verifyState}`);
  check('참고 저장소는 그대로다', git(refDir('main'), 'status', '--porcelain').trim() === '');

  console.log('3) 후속 질문(같은 세션)');
  const follow = await api('POST', '/api/research', {
    question: '그 가운데 매일 도는 잡만 다시 적어 주세요.',
    parentId: '1',
    verify: 'false',
  });
  check('후속 접수', follow.ok === true && follow.rootId === 1, follow.result);
  const second = await waitDone(follow.id);
  check('후속 완료', second.state === 'DONE', second.lastError ?? '');
  check('같은 세션을 이어 썼다', second.claudeSessionId === first.claudeSessionId);
  check('매일 도는 잡(cleanup)', (second.resultMd ?? '').includes('cleanup'));

  console.log('4) 다른 브랜치·내려받기·스레드');
  const dev = await api('POST', '/api/research', {
    question: 'jobs/ 폴더의 파일 이름만 목록으로 적어 주세요.',
    projects: 'batch@develop',
    verify: 'false',
  });
  const third = await waitDone(dev.id);
  check('develop 브랜치 질의', third.state === 'DONE' && (third.resultMd ?? '').includes('archive'), third.lastError ?? '');
  const download = await fetch(`${BASE}/api/research/1/download`);
  check(
    '.md 내려받기',
    download.headers.get('content-disposition') === 'attachment; filename="research-1.md"' &&
      (await download.text()).includes('\n---\n질문: '),
  );
  const thread = await api('GET', '/api/research/2?afterId=0&limit=3000');
  check(
    '스레드: 두 항목과 이벤트',
    thread.rootId === 1 && thread.items.length === 2 && thread.events.length > 10,
    `이벤트 ${thread.events.length}건`,
  );

  console.log('5) 루틴 → 지금 실행');
  const saved = await api('POST', '/api/routines', {
    name: '매주 잡 정리',
    question: 'jobs/ 폴더의 잡 개수만 한 줄로 답해 주세요.',
    projects: 'batch',
    runAt: '09:00',
    days: 'MON',
    verify: 'false',
  });
  check('루틴 저장', saved.ok === true, saved.result);
  const run = await api('POST', '/api/routines/run', { id: '1' });
  check('루틴 실행 접수', run.ok === true, run.result);
  const routineJob = await waitDone(run.jobId);
  check('루틴 질의 완료', routineJob.state === 'DONE', routineJob.lastError ?? '');
  const routines = await api('GET', '/api/routines');
  check('루틴에 마지막 실행이 남았다', routines.routines[0].lastJobId === run.jobId && routines.routines[0].nextRunAt !== null);

  const overview = await api('GET', '/api/research');
  check('현황: 스레드 셋, 실행 중 없음', overview.threads.length === 3 && overview.runningId === null);
  const status = await api('GET', '/api/system/status');
  check('끝난 뒤에는 바쁘지 않다', status.busy === 0);
} catch (e) {
  check('끝까지 돈다', false, (e as Error).message);
}

if (process.argv.includes('--serve')) {
  console.log(`\n화면: ${BASE}/research#r=1  (Ctrl+C 로 끝낸다)`);
  await new Promise<void>((done) => {
    process.on('SIGINT', done);
    process.on('SIGTERM', done);
  });
}

await services.stop();
await listener.server.stop(true);
await github.server.stop(true);
database.close();
console.log(failures.length === 0 ? '\n모두 확인했습니다.' : `\n실패 ${failures.length}건: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
