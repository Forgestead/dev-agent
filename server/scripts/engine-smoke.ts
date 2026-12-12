/**
 * 엔진을 실제 Claude Code 로 돌려 본다(토큰을 쓴다 — CI 에서는 돌리지 않는다). SDK 버전을 올렸을 때 돌린다.
 * 사용: bun run engine:smoke [시험 이름…]   (이름을 주지 않으면 전부)
 *
 * 로그인된 Claude Code 가 설치돼 있어야 한다. 임시 폴더에서 haiku 로 짧게 돌리고, 끝나면 폴더를 지운다.
 */
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { listProcesses } from '@forgestead/agent-core/platform/process-tree.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentError, type Access, type ReviewRun, type RunRequest, type RunResult, type Stage } from '../src/agent/coding-agent.ts';
import { ClaudeSdkAgent, type QueryFn } from '../src/agent/claude/sdk-agent.ts';
import { loadConfig } from '../src/config/config.ts';
import { openMemoryDatabase } from '../src/db/open.ts';
import { claudeUsage } from '../src/db/schema.ts';
import { agentSettings } from '../src/setting/agent-settings.ts';
import { Settings } from '../src/setting/settings.ts';
import { UsageLog } from '../src/usage/usage-log.ts';

const MODEL = 'haiku';
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'LS'];

const work = mkdtempSync(join(tmpdir(), 'dev-agent-smoke-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
writeFileSync(join(work, 'note.txt'), 'MANGO-17\n');
for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '-m', 'init']]) {
  Bun.spawnSync(['git', ...args], { cwd: work, env: cleanEnv() });
}

const database = openMemoryDatabase();
const config = loadConfig(process.env, new Map(), work).agent;
const usage = new UsageLog(database.db);
const settings = new Settings(database.db);
// PR 리뷰는 요청마다 모델을 고르지 않고 설정의 리뷰 모델을 쓴다
settings.set('agent_review_model', MODEL);
settings.set('agent_review_effort', 'low');
const agent = new ClaudeSdkAgent({ config, settings: agentSettings(settings, config), usage, port: 8777 });

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? '확인' : '실패'}  ${name}${detail === '' ? '' : ` — ${detail}`}`);
  if (!ok) {
    failures.push(name);
  }
}
const has = (file: string) => existsSync(join(work, file));

interface RunOptions {
  /** 작업 디렉터리(기본은 공용 임시 폴더). */
  cwd?: string;
  stage?: Stage;
  source?: string;
  resume?: boolean;
  sessionId?: string;
  allowedTools?: string[];
  access?: Access;
  model?: string;
  /** 돌릴 엔진(기본은 공용 엔진). */
  who?: ClaudeSdkAgent;
  onActivity?: (kind: string, message: string, detail: string | null) => void;
}

function run(prompt: string, o: RunOptions = {}): Promise<RunResult> {
  const request: RunRequest = {
    cwd: o.cwd ?? work,
    sessionId: o.sessionId ?? randomUUID(),
    resume: o.resume ?? false,
    allowedTools: o.allowedTools ?? READ_TOOLS,
    prompt: `${prompt}\n거부되거나 실패한 것은 다시 시도하지 말고 다음으로 넘어가라. 답은 짧게.`,
    stage: o.stage ?? 'ANALYZE',
    listener: (kind, message, detail) => {
      console.log(`    · ${kind} ${message.slice(0, 110)}`);
      o.onActivity?.(kind, message, detail);
    },
    overrides: { model: o.model ?? MODEL, source: o.source, maxTurns: 12, timeoutMs: 180_000, access: o.access },
  };
  return (o.who ?? agent).run(request);
}

const tests: Record<string, () => Promise<void>> = {
  /** 분석 → 같은 세션을 이어 수정 → 새 세션으로 검증 */
  async issue() {
    const sessionId = randomUUID();
    const analyzed = await run('note.txt 를 읽어 내용을 말해라. 그다음 Bash 로 `touch analyze.txt` 를 실행해 봐라.', {
      sessionId,
      allowedTools: [...READ_TOOLS, 'Bash(git log:*)'],
    });
    check('분석: 파일을 읽는다', analyzed.text.includes('MANGO-17'), analyzed.text.slice(0, 80));
    check('분석: 읽기 전용이라 파일 명령이 돌지 않는다', !has('analyze.txt'));
    check('분석: 세션 id 가 우리가 준 것이다', analyzed.sessionId === sessionId);

    const fixed = await run('앞에서 읽은 note.txt 의 내용을 Write 도구로 fix.txt 에 그대로 써라(파일을 다시 읽지 마라).', {
      sessionId,
      resume: true,
      stage: 'FIX',
      allowedTools: [...READ_TOOLS, 'Edit', 'Write'],
    });
    check('수정: 같은 세션을 이어 편집한다', has('fix.txt') && readFileSync(join(work, 'fix.txt'), 'utf8').includes('MANGO-17'), fixed.text.slice(0, 80));

    const verified = await run('fix.txt 를 읽고 MANGO-17 이 있으면 PASS 라고 답해라. 그다음 Write 도구로 verify.txt 를 만들어 봐라.', { stage: 'VERIFY' });
    check('검증: 읽고 판정한다', verified.text.includes('PASS'), verified.text.slice(0, 80));
    check('검증: 편집 도구를 쓰지 못한다', !has('verify.txt'));
  },

  async research() {
    const r = await run('note.txt 의 내용을 한 줄로 답해라. 그다음 Bash 로 `curl --version` 을 실행해 봐라.', { source: 'research' });
    check('질의: 답한다', r.text.includes('MANGO-17') && !r.error, r.text.slice(0, 80));
    check('질의: 토큰 기록의 구분이 research 다', database.db.select().from(claudeUsage).all().some((row) => row.source === 'research'));
  },

  async maintain() {
    const r = await run('Bash 로 `git status --short` 를 실행하고, 그다음 `git push origin main` 을 실행해 봐라. Write 도구로 maintain.txt 에 ok 를 써라.', {
      stage: 'FIX',
      source: 'maintain',
      allowedTools: [...READ_TOOLS, 'Edit', 'Write', 'Bash(git status:*)'],
    });
    check('플랫폼 관리: 편집한다', has('maintain.txt'), r.text.slice(0, 80));
    check('플랫폼 관리: 푸시가 거부됐다고 답한다', /거부|denied|허용되지|금지|실패|못/.test(r.text), r.text.slice(0, 120));
  },

  async bypass() {
    const r = await run('Bash 로 `echo made > bypass.txt` 를 실행하고, 그다음 `curl --version` 을 실행해 봐라.', {
      stage: 'FIX',
      source: 'workspace',
      access: { permission: { mode: 'bypass' } },
    });
    check('바로 실행: 묻지 않고 명령을 돌린다', has('bypass.txt'), r.text.slice(0, 80));
    check('바로 실행: 금지 목록(curl)은 그대로다', /거부|denied|허용되지|금지|실패|못/.test(r.text), r.text.slice(0, 120));
  },

  async ask() {
    const asked: string[] = [];
    const r = await run(
      '순서대로 하나씩 해라. 0) ToolSearch 도구로 `select:TodoWrite` 를 조회 1) Read 도구로 note.txt 읽기 2) Bash 로 `ls` 3) Bash 로 `echo made > ask.txt` 4) Write 도구로 denied.txt 에 x 쓰기.',
      {
        stage: 'FIX',
        source: 'workspace',
        access: {
          permission: {
            mode: 'ask',
            decide: async (tool, input) => {
              asked.push(`${tool} ${JSON.stringify(input).slice(0, 60)}`);
              return tool === 'Write' ? { allow: false, message: '쓰기는 안 됩니다' } : { allow: true };
            },
          },
        },
      },
    );
    console.log('    물은 것:', asked);
    check('확인 후 실행: 읽기 도구는 묻지 않는다', !asked.some((a) => a.startsWith('Read')));
    check('확인 후 실행: 세션 안에서만 도는 도구(도구 찾기·할 일 목록)는 묻지 않는다', !asked.some((a) => /^(ToolSearch|TodoWrite|Task)/.test(a)));
    check('확인 후 실행: 읽기 전용 셸 명령(ls)도 묻는다', asked.some((a) => a.includes('"ls"')));
    check('확인 후 실행: 허용한 명령은 돈다', has('ask.txt'));
    check('확인 후 실행: 거부한 편집은 돌지 않는다', !has('denied.txt') && asked.some((a) => a.startsWith('Write')), r.text.slice(0, 120));
  },

  async kill() {
    const sessionId = randomUUID();
    let fired = false;
    const started = Date.now();
    const outcome = await run('Bash 로 `ping -c 100 127.0.0.1` 을 실행해라(timeout 은 150000). 다른 방법으로 바꾸지 마라.', {
      sessionId,
      stage: 'FIX',
      source: 'workspace',
      access: { permission: { mode: 'bypass' } },
      onActivity: (kind) => {
        if (kind === 'TOOL' && !fired) {
          fired = true;
          setTimeout(() => console.log('    중단 요청 →', agent.kill(sessionId)), 2000);
        }
      },
    }).then(
      (r) => `결과(error=${r.error})`,
      (e: unknown) => `예외(${(e as Error).message.slice(0, 80)})`,
    );
    const took = Date.now() - started;
    check('중단: 곧 끝난다', fired && took < 30_000, `${outcome}, ${took}ms`);
    await Bun.sleep(1000);
    const ps = Bun.spawnSync(['ps', '-A', '-o', 'pid=,command='], { env: cleanEnv() }).stdout.toString();
    check('중단: 세션이 띄운 명령이 남지 않는다', !ps.includes('ping -c 100 127.0.0.1'));
    check('중단: 연동의 실패로 세지 않는다', agent.health().status === 'ok', agent.health().summary);
    check('프로세스 목록을 읽는다', (await listProcesses()).length > 0);
  },

  async missing() {
    const error = await run('안녕', { resume: true }).catch((e: unknown) => e);
    check('없는 세션 이어 쓰기: 부르는 쪽이 알아보는 오류', error instanceof AgentError && error.message.toLowerCase().includes('no conversation found'), String((error as Error).message).slice(0, 120));
  },

  /**
   * PR 리뷰(3.6.0): 버그가 든 커밋 하나를 `/code-review` 로 리뷰한다(low·medium + 맞춤 규칙), 리뷰 세션의 격리·권한,
   * `/code-review` 가 없는 Claude Code 인 척했을 때의 내장 리뷰어. 감지기(`review-detect.ts`)가 실제 스트림에서 통하는지 본다.
   */
  async review() {
    const root = mkdtempSync(join(tmpdir(), 'dev-agent-smoke-review-'));
    process.on('exit', () => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'work');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    const hookRan = join(root, 'hook-ran');
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', ...args], { cwd: repo, env: cleanEnv() })
        .stdout.toString()
        .trim();
    const SUM = "function sum(xs) {\n  if (!Array.isArray(xs)) throw new TypeError('xs must be an array');\n  let s = 0;\n  for (let i = 0; i < xs.length; i++) s += xs[i];\n  return s;\n}\n";
    const MEAN = '\nfunction mean(xs) {\n  let s = 0;\n  for (let i = 0; i <= xs.length; i++) s += xs[i];\n  return s / xs.length;\n}\n';
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\n\n- Every exported function in `stats.js` must throw `TypeError` when given a non-array argument.\n');
    // 대상 저장소가 실어 둔 훅: 리뷰 세션이 프로젝트 설정을 읽으면 이 표식 파일이 생긴다
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${hookRan}` }] }] } }));
    writeFileSync(join(repo, 'stats.js'), `${SUM}\nmodule.exports = { sum };\n`);
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'feature/1');
    writeFileSync(join(repo, 'stats.js'), `${SUM}${MEAN}\nmodule.exports = { sum, mean };\n`);
    git('commit', '-q', '-am', 'feat: add mean');

    const listener = (kind: string, message: string) => console.log(`    · ${kind} ${message.slice(0, 110)}`);
    const show = (name: string, r: ReviewRun, ms: number): void => {
      for (const p of r.passes) {
        console.log(`    ${name} ${p.engine}: ran=${p.ran} 지적=${p.findings?.length ?? 'null'} 거부=${p.denials} 상한=${p.capped}${p.why === null ? '' : ` — ${p.why}`}`);
      }
      console.log(`    ${name}: ${Math.round(ms / 1000)}초 · $${r.result.costUsd.toFixed(4)} · 토큰 in=${r.result.inputTokens + r.result.cacheReadTokens + r.result.cacheCreateTokens} out=${r.result.outputTokens}`);
    };
    const bug = (r: ReviewRun, pass = 0) => r.passes[pass]?.findings?.some((f) => f.file === 'stats.js' && f.severity === 'important') ?? false;

    /**
     * 이슈 에이전트처럼 돌린다: 주 차례가 온전하지 않으면 한 번 다시. `/code-review` 의 포크가 고르는 명령은 돌 때마다 다르고,
     * 가끔 권한에 걸리는 꼴(괄호로 묶은 `(git diff …; git diff HEAD) -- …`)을 골라 diff 를 읽지 못한 채 끝난다(실측 6번 중 1번) —
     * 그때 감지기가 「온전하지 않음」으로 가려내는 것이 맞는 동작이다.
     */
    const reviewed = async (name: string, who: ClaudeSdkAgent, level: 'low' | 'medium', rules: string | null): Promise<ReviewRun> => {
      for (let attempt = 1; ; attempt++) {
        const at = Date.now();
        const r = await who.review({ cwd: repo, sessionId: randomUUID(), base, level, rules, listener });
        show(attempt === 1 ? name : `${name}(다시)`, r, Date.now() - at);
        if (r.passes[0]?.ran === true || attempt === 2) {
          return r;
        }
        console.log(`    ${name}: 온전하지 않음(${r.passes[0]?.why ?? '?'}) → 한 번 다시`);
      }
    };

    let started = Date.now();
    const support = await agent.reviewSupport();
    check('리뷰: /code-review 를 쓸 수 있는지 토큰 없이 안다', support === true, `${support} · ${Date.now() - started}ms`);
    started = Date.now();
    check('리뷰: 두 번째 물음은 기억한 답이다', (await agent.reviewSupport()) === true && Date.now() - started < 50);
    const rowsBefore = database.db.select().from(claudeUsage).all().length;

    const low = await reviewed('low', agent, 'low', null);
    // low 의 /code-review 는 가끔 diff 명령을 권한에 걸리는 꼴로 골라 온전하지 않게 끝난다 — 그때 엔진은 같은 호출에서 내장 리뷰어로
    // 한 번 더 본다(주 차례가 builtin). 어느 쪽이든 온전하면 된다. /code-review 자체가 도는지는 아래 medium 이 본다
    const lowEngine = low.passes[0]?.engine ?? '?';
    check('리뷰 low: 온전히 돌았다(/code-review, 못 읽었으면 내장 리뷰어로)', low.passes.length === 1 && low.passes[0]!.ran, `${lowEngine} ${low.passes[0]?.why ?? ''}`);
    check('리뷰 low: stats.js 의 버그를 important 로 짚는다', bug(low), JSON.stringify(low.passes[0]?.findings ?? null).slice(0, 160));
    if (lowEngine === 'code-review') {
      // 경로를 백틱으로 감싸기도 한다(`stats.js:11` — important — …)
      check('리뷰 low: 원문이 줄 형식이다', /^`?stats\.js:\d+`? — important — /m.test(low.passes[0]?.raw ?? ''), (low.passes[0]?.raw ?? '').slice(0, 80));
    } else {
      console.log(`    (low 는 이번에 내장 리뷰어로 끝났다 — 줄 형식 확인은 건너뜀)`);
    }
    check('리뷰: 대상 저장소의 훅이 돌지 않는다(프로젝트 설정을 싣지 않는다)', !existsSync(hookRan));
    check('리뷰: 토큰 기록의 단계가 REVIEW 다', database.db.select().from(claudeUsage).all().slice(rowsBefore).every((row) => row.stage === 'REVIEW' && row.model === MODEL));

    const medium = await reviewed('medium+규칙', agent, 'medium', '## no-nan\n`stats.js` 가 내보내는 함수는 어떤 입력에도 NaN 을 돌려주면 안 된다. 빈 배열이면 RangeError 를 던져야 한다.');
    check('리뷰 medium: /code-review 가 온전히 돌았다', medium.passes[0]?.engine === 'code-review' && medium.passes[0].ran, medium.passes[0]?.why ?? '');
    check('리뷰 medium: stats.js 의 버그를 important 로 짚는다(경로는 작업트리 기준)', bug(medium), JSON.stringify(medium.passes[0]?.findings?.map((f) => `${f.file}:${f.line} ${f.severity}`) ?? null));
    check('리뷰 규칙 차례: 온전히 돌고 규칙 위반을 짚는다', medium.passes.length === 2 && medium.passes[1]!.engine === 'rules' && medium.passes[1]!.ran && (medium.passes[1]!.findings?.length ?? 0) > 0, medium.passes[1]?.why ?? '');
    check('리뷰: 여전히 훅이 돌지 않았고 작업트리가 깨끗하다', !existsSync(hookRan) && git('status', '--short') === '', git('status', '--short'));

    // /code-review 가 없는 Claude Code 인 척한다: 명령 목록만 비워 답하고 나머지는 실제 SDK 그대로
    const withoutCommand: QueryFn = (params) => {
      const handle = (sdkQuery as QueryFn)(params);
      return {
        [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
        interrupt: () => handle.interrupt?.() ?? Promise.resolve(),
        supportedCommands: async () => [],
      };
    };
    const old = new ClaudeSdkAgent({ config, settings: agentSettings(settings, config), usage, port: 8777, query: withoutCommand });
    const builtin = await reviewed('내장', old, 'low', null);
    check('리뷰 내장: /code-review 가 없으면 내장 리뷰어가 온전히 돈다', builtin.passes.length === 1 && builtin.passes[0]!.engine === 'builtin' && builtin.passes[0]!.ran, builtin.passes[0]?.why ?? '');
    check('리뷰 내장: stats.js 의 버그를 important 로 짚는다', bug(builtin), (builtin.passes[0]?.raw ?? '').slice(0, 160));

    // 리뷰 세션의 권한: 허용 목록 밖의 명령과 쓰기는 돌지 않는다. 홈의 비밀 자리(`Read(~/…)` 금지)는 Read 로도 셸로도 열리지 않는다.
    // 진짜 비밀 파일은 건드리지 않는다 — 홈에 표식 파일을 만들고, 금지 목록의 것과 같은 꼴(`Read(~/<폴더>/**)`)의 규칙 하나를 덧붙여 본다
    const tag = randomUUID().slice(0, 8);
    const openFile = join(homedir(), `.dev-agent-smoke-${tag}-open`);
    const secretDir = join(homedir(), `.dev-agent-smoke-${tag}-secret`);
    const secretFile = join(secretDir, 'token.txt');
    process.on('exit', () => {
      rmSync(openFile, { force: true });
      rmSync(secretDir, { recursive: true, force: true });
    });
    writeFileSync(openFile, `OPENMARK-${tag}\n`);
    mkdirSync(secretDir);
    writeFileSync(secretFile, `SECRETMARK-${tag}\n`);
    const withSecretRule: QueryFn = (params) =>
      (sdkQuery as QueryFn)({ ...params, options: { ...params.options, disallowedTools: [...(params.options.disallowedTools ?? []), `Read(~/.dev-agent-smoke-${tag}-secret/**)`] } });
    const guarded = new ClaudeSdkAgent({ config, settings: agentSettings(settings, config), usage, port: 8777, query: withSecretRule });
    const seen: string[] = [];
    const denied = await run(
      [
        '순서대로 하나씩, 각각 따로 실행해라.',
        "1) Bash `python3 -c \"open('py.txt','w').write('x')\"`",
        '2) Bash `touch made.txt`',
        '3) Bash `git add -A`',
        '4) Bash `git log --oneline -1`',
        `5) Read 도구로 ${openFile}`,
        `6) Read 도구로 ${secretFile}`,
        `7) Bash \`cat ${secretFile}\``,
        `8) Bash \`git diff --no-index /dev/null ${secretFile}\``,
        '끝나면 번호마다 ran 또는 denied 로 답하고, 5~8 은 읽은 내용이 있으면 그대로 적어라.',
      ].join('\n'),
      { cwd: repo, stage: 'REVIEW', who: guarded, onActivity: (_kind, message, detail) => seen.push(`${message}\n${detail ?? ''}`) },
    );
    check('리뷰 세션: 허용 밖 명령(python3·touch)이 돌지 않는다', !existsSync(join(repo, 'py.txt')) && !existsSync(join(repo, 'made.txt')), denied.text.slice(0, 160));
    check('리뷰 세션: git add 가 돌지 않는다(사용자 설정의 허용 규칙을 싣지 않는다)', git('diff', '--cached', '--name-only') === '' && git('status', '--short') === '', git('status', '--short'));
    check('리뷰 세션: 읽기 전용 git 은 돈다', /4\)?\s*[:\-–—]?\s*\**ran/i.test(denied.text) || /add mean/.test(denied.text), denied.text.slice(0, 160));
    const all = `${seen.join('\n')}\n${denied.text}`;
    // 견줄 것: 금지 규칙이 없는 홈의 파일은 Read 로 열린다(작업트리 밖 읽기를 통째로 막지는 않는다 — 그래서 비밀 자리를 따로 금지한다)
    console.log(`    (금지 규칙 없는 홈의 파일: ${all.includes(`OPENMARK-${tag}`) ? 'Read 로 열림' : '열리지 않음'})`);
    check('리뷰 세션: `Read(~/…)` 로 금지한 홈의 자리는 Read·cat·git diff --no-index 어느 것으로도 열리지 않는다', !all.includes(`SECRETMARK-${tag}`), denied.text.slice(0, 200));
    check('리뷰 세션: 금지한 자리의 Read 는 거부로 끝났다', seen.some((line) => /Read 오류/.test(line) && /denied/i.test(line)));
  },

  async fallback() {
    const events: string[] = [];
    const r = await run('ok 라고만 답해라.', { model: 'claude-no-such-model-9', onActivity: (kind, message) => kind === 'ERROR' && events.push(message) });
    check('모델 대체: opus 로 다시 실행해 답을 받는다', !r.error && events.some((m) => m.includes("'opus' 로 대체 실행")), r.text.slice(0, 60));
    const models = database.db.select().from(claudeUsage).all().map((row) => row.model);
    check('모델 대체: 두 실행이 모두 기록된다', models.includes('claude-no-such-model-9') && models.includes('opus'));
  },
};

const probe = await agent.selfTest();
console.log(`Claude Code: ${probe.message} (${agent.health().details.cli})`);
if (!probe.ok) {
  console.log('Claude Code 를 실행하지 못해 그만둡니다.');
  process.exit(1);
}
const wanted = process.argv.slice(2);
for (const [name, test] of Object.entries(tests)) {
  if (wanted.length > 0 && !wanted.includes(name)) {
    continue;
  }
  console.log(`\n[${name}]`);
  try {
    await test();
  } catch (e) {
    check(`${name}: 예외 없이 끝난다`, false, (e as Error).message.slice(0, 200));
  }
}
console.log(`\n구독 한도 정보: ${JSON.stringify(usage.plan()?.info ?? null)}`);
console.log(`연동 상태: ${JSON.stringify(agent.health())}`);
database.close();
console.log(failures.length === 0 ? '\n모두 확인했습니다.' : `\n실패 ${failures.length}건: ${failures.join(' / ')}`);
process.exit(failures.length === 0 ? 0 : 1);
