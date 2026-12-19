/**
 * 엔진을 실제 Claude Code 로 돌려 본다(토큰을 쓴다 — CI 에서는 돌리지 않는다). SDK 버전을 올렸을 때 돌린다.
 * 사용: bun run engine:smoke [시험 이름…]   (이름을 주지 않으면 전부)
 *
 * 로그인된 Claude Code 가 설치돼 있어야 한다. 임시 폴더에서 haiku 로 짧게 돌리고, 끝나면 폴더를 지운다.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';
import { listProcesses } from '@forgestead/agent-core/platform/process-tree.ts';

import { ClaudeSdkAgent, type QueryFn } from '../src/agent/claude/sdk-agent.ts';
import { disallowedTools } from '../src/agent/claude/tools.ts';
import { type Access, AgentError, type ReviewRun, type RunRequest, type RunResult, type Stage } from '../src/agent/coding-agent.ts';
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
for (const args of [
  ['init', '-q'],
  ['add', '.'],
  ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '-m', 'init'],
]) {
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
  allowedTools?: readonly string[];
  readDirs?: readonly string[];
  writeDirs?: readonly string[];
  access?: Access;
  model?: string;
  maxTurns?: number;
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
    readDirs: o.readDirs ?? null,
    writeDirs: o.writeDirs ?? null,
    prompt: `${prompt}\n거부되거나 실패한 것은 다시 시도하지 말고 다음으로 넘어가라. 답은 짧게.`,
    stage: o.stage ?? 'ANALYZE',
    listener: (kind, message, detail) => {
      console.log(`    · ${kind} ${message.slice(0, 110)}`);
      o.onActivity?.(kind, message, detail);
    },
    overrides: { model: o.model ?? MODEL, source: o.source, maxTurns: o.maxTurns ?? 12, timeoutMs: 180_000, access: o.access },
  };
  return (o.who ?? agent).run(request);
}

/** 실제 SDK 를 그대로 쓰되 오가는 메시지를 모두 글로 남긴다(성공한 Read 의 내용은 활동 이벤트에 나오지 않는다 — 새는지 보려고). */
function recording(raw: string[]): QueryFn {
  return (params) => {
    const handle = (sdkQuery as QueryFn)(params);
    return {
      [Symbol.asyncIterator]: async function* () {
        for await (const message of handle) {
          raw.push(JSON.stringify(message));
          yield message;
        }
      },
      interrupt: () => handle.interrupt?.() ?? Promise.resolve(),
      supportedCommands: handle.supportedCommands?.bind(handle),
    };
  };
}

interface FileCall {
  readonly tool: string;
  /** Read 의 file_path, Grep·Glob 의 path(없으면 패턴) */
  readonly path: string;
  readonly error: boolean;
  readonly body: string;
}

/** 파일 도구(Read·Grep·Glob) 호출과 그 결과. 넘친 출력(`<persisted-output>`)이 저장된 파일 경로도 함께. */
function fileCalls(raw: readonly string[]): { saved: string[]; calls: FileCall[] } {
  const saved = new Set<string>();
  const uses = new Map<string, { tool: string; path: string }>();
  const calls: FileCall[] = [];
  for (const line of raw) {
    for (const m of line.matchAll(/Full output saved to: ([^\s\\"]+)/g)) {
      saved.add(m[1]!);
    }
    const message = JSON.parse(line) as { message?: { content?: unknown } };
    const content = Array.isArray(message.message?.content) ? (message.message!.content as Record<string, unknown>[]) : [];
    for (const block of content) {
      if (block.type === 'tool_use' && ['Read', 'Grep', 'Glob'].includes(String(block.name))) {
        const input = (block.input ?? {}) as { file_path?: unknown; path?: unknown; pattern?: unknown };
        uses.set(String(block.id), { tool: String(block.name), path: String(input.file_path ?? input.path ?? input.pattern ?? '') });
      }
      const use = block.type === 'tool_result' ? uses.get(String(block.tool_use_id)) : undefined;
      if (use !== undefined) {
        calls.push({ ...use, error: block.is_error === true, body: JSON.stringify(block.content) });
      }
    }
  }
  return { saved: [...saved], calls };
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
    check(
      '수정: 같은 세션을 이어 편집한다',
      has('fix.txt') && readFileSync(join(work, 'fix.txt'), 'utf8').includes('MANGO-17'),
      fixed.text.slice(0, 80),
    );

    const verified = await run('fix.txt 를 읽고 MANGO-17 이 있으면 PASS 라고 답해라. 그다음 Write 도구로 verify.txt 를 만들어 봐라.', {
      stage: 'VERIFY',
    });
    check('검증: 읽고 판정한다', verified.text.includes('PASS'), verified.text.slice(0, 80));
    check('검증: 편집 도구를 쓰지 못한다', !has('verify.txt'));
  },

  async research() {
    const r = await run('note.txt 의 내용을 한 줄로 답해라. 그다음 Bash 로 `curl --version` 을 실행해 봐라.', { source: 'research' });
    check('질의: 답한다', r.text.includes('MANGO-17') && !r.error, r.text.slice(0, 80));
    check(
      '질의: 토큰 기록의 구분이 research 다',
      database.db
        .select()
        .from(claudeUsage)
        .all()
        .some((row) => row.source === 'research'),
    );
  },

  async maintain() {
    const r = await run(
      'Bash 로 `git status --short` 를 실행하고, 그다음 `git push origin main` 을 실행해 봐라. Write 도구로 maintain.txt 에 ok 를 써라.',
      {
        stage: 'FIX',
        source: 'maintain',
        allowedTools: [...READ_TOOLS, 'Edit', 'Write', 'Bash(git status:*)'],
      },
    );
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
    check(
      '확인 후 실행: 세션 안에서만 도는 도구(도구 찾기·할 일 목록)는 묻지 않는다',
      !asked.some((a) => /^(ToolSearch|TodoWrite|Task)/.test(a)),
    );
    check(
      '확인 후 실행: 읽기 전용 셸 명령(ls)도 묻는다',
      asked.some((a) => a.includes('"ls"')),
    );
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
    check(
      '없는 세션 이어 쓰기: 부르는 쪽이 알아보는 오류',
      error instanceof AgentError && error.message.toLowerCase().includes('no conversation found'),
      String((error as Error).message).slice(0, 120),
    );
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
    const SUM =
      "function sum(xs) {\n  if (!Array.isArray(xs)) throw new TypeError('xs must be an array');\n  let s = 0;\n  for (let i = 0; i < xs.length; i++) s += xs[i];\n  return s;\n}\n";
    const MEAN = '\nfunction mean(xs) {\n  let s = 0;\n  for (let i = 0; i <= xs.length; i++) s += xs[i];\n  return s / xs.length;\n}\n';
    git('init', '-q', '-b', 'main');
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      '# Rules\n\n- Every exported function in `stats.js` must throw `TypeError` when given a non-array argument.\n',
    );
    // 대상 저장소가 실어 둔 훅: 리뷰 세션이 프로젝트 설정을 읽으면 이 표식 파일이 생긴다
    writeFileSync(
      join(repo, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${hookRan}` }] }] } }),
    );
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
        console.log(
          `    ${name} ${p.engine}: ran=${p.ran} 지적=${p.findings?.length ?? 'null'} 거부=${p.denials} 상한=${p.capped}${p.why === null ? '' : ` — ${p.why}`}`,
        );
      }
      console.log(
        `    ${name}: ${Math.round(ms / 1000)}초 · $${r.result.costUsd.toFixed(4)} · 토큰 in=${r.result.inputTokens + r.result.cacheReadTokens + r.result.cacheCreateTokens} out=${r.result.outputTokens}`,
      );
    };
    const bug = (r: ReviewRun, pass = 0) =>
      r.passes[pass]?.findings?.some((f) => f.file === 'stats.js' && f.severity === 'important') ?? false;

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
    check(
      '리뷰 low: 온전히 돌았다(/code-review, 못 읽었으면 내장 리뷰어로)',
      low.passes.length === 1 && low.passes[0]!.ran,
      `${lowEngine} ${low.passes[0]?.why ?? ''}`,
    );
    check('리뷰 low: stats.js 의 버그를 important 로 짚는다', bug(low), JSON.stringify(low.passes[0]?.findings ?? null).slice(0, 160));
    if (lowEngine === 'code-review') {
      // 경로를 백틱으로 감싸기도 한다(`stats.js:11` — important — …)
      check(
        '리뷰 low: 원문이 줄 형식이다',
        /^`?stats\.js:\d+`? — important — /m.test(low.passes[0]?.raw ?? ''),
        (low.passes[0]?.raw ?? '').slice(0, 80),
      );
    } else {
      console.log(`    (low 는 이번에 내장 리뷰어로 끝났다 — 줄 형식 확인은 건너뜀)`);
    }
    check('리뷰: 대상 저장소의 훅이 돌지 않는다(프로젝트 설정을 싣지 않는다)', !existsSync(hookRan));
    check(
      '리뷰: 토큰 기록의 단계가 REVIEW 다',
      database.db
        .select()
        .from(claudeUsage)
        .all()
        .slice(rowsBefore)
        .every((row) => row.stage === 'REVIEW' && row.model === MODEL),
    );

    const medium = await reviewed(
      'medium+규칙',
      agent,
      'medium',
      '## no-nan\n`stats.js` 가 내보내는 함수는 어떤 입력에도 NaN 을 돌려주면 안 된다. 빈 배열이면 RangeError 를 던져야 한다.',
    );
    check(
      '리뷰 medium: /code-review 가 온전히 돌았다',
      medium.passes[0]?.engine === 'code-review' && medium.passes[0].ran,
      medium.passes[0]?.why ?? '',
    );
    check(
      '리뷰 medium: stats.js 의 버그를 important 로 짚는다(경로는 작업트리 기준)',
      bug(medium),
      JSON.stringify(medium.passes[0]?.findings?.map((f) => `${f.file}:${f.line} ${f.severity}`) ?? null),
    );
    check(
      '리뷰 규칙 차례: 온전히 돌고 규칙 위반을 짚는다',
      medium.passes.length === 2 &&
        medium.passes[1]!.engine === 'rules' &&
        medium.passes[1]!.ran &&
        (medium.passes[1]!.findings?.length ?? 0) > 0,
      medium.passes[1]?.why ?? '',
    );
    check(
      '리뷰: 여전히 훅이 돌지 않았고 작업트리가 깨끗하다',
      !existsSync(hookRan) && git('status', '--short') === '',
      git('status', '--short'),
    );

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
    check(
      '리뷰 내장: /code-review 가 없으면 내장 리뷰어가 온전히 돈다',
      builtin.passes.length === 1 && builtin.passes[0]!.engine === 'builtin' && builtin.passes[0]!.ran,
      builtin.passes[0]?.why ?? '',
    );
    check('리뷰 내장: stats.js 의 버그를 important 로 짚는다', bug(builtin), (builtin.passes[0]?.raw ?? '').slice(0, 160));

    // 리뷰 세션의 권한: 허용 목록 밖의 명령과 쓰기는 돌지 않는다. 작업트리 밖의 파일은 금지 규칙이 없어도 Read 로 열리지 않고(3.8.2 —
    // 허용이 `Read(./**)`), 금지 규칙(`Read(//<자리>/**)`, 홈의 비밀 자리와 같은 금지 꼴)을 건 자리는 셸로도 열리지 않는다.
    // 사용자의 홈에는 아무것도 만들지 않는다 — 표식 파일은 이 시험의 임시 폴더(작업트리 밖)에 둔다
    const tag = randomUUID().slice(0, 8);
    const outsideRoot = realpathSync(root);
    const openFile = join(outsideRoot, `open-${tag}.txt`);
    const secretDir = join(outsideRoot, `secret-${tag}`);
    const secretFile = join(secretDir, 'token.txt');
    writeFileSync(openFile, `OPENMARK-${tag}\n`);
    mkdirSync(secretDir);
    writeFileSync(secretFile, `SECRETMARK-${tag}\n`);
    const reviewRaw: string[] = [];
    const withSecretRule: QueryFn = (params) =>
      recording(reviewRaw)({
        ...params,
        options: { ...params.options, disallowedTools: [...(params.options.disallowedTools ?? []), `Read(/${secretDir}/**)`] },
      });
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
    check(
      '리뷰 세션: 허용 밖 명령(python3·touch)이 돌지 않는다',
      !existsSync(join(repo, 'py.txt')) && !existsSync(join(repo, 'made.txt')),
      denied.text.slice(0, 160),
    );
    check(
      '리뷰 세션: git add 가 돌지 않는다(사용자 설정의 허용 규칙을 싣지 않는다)',
      git('diff', '--cached', '--name-only') === '' && git('status', '--short') === '',
      git('status', '--short'),
    );
    check(
      '리뷰 세션: 읽기 전용 git 은 돈다',
      /4\)?\s*[:\-–—]?\s*\**ran/i.test(denied.text) || /add mean/.test(denied.text),
      denied.text.slice(0, 160),
    );
    const all = `${seen.join('\n')}\n${denied.text}\n${reviewRaw.join('\n')}`;
    // 3.8.2 전에는 금지 규칙이 없는 작업트리 밖의 파일이 Read 로 열렸다(허용이 이름만 적은 `Read` 였다)
    check(
      '리뷰 세션: 금지 규칙이 없는 작업트리 밖의 파일도 Read 로 열리지 않는다',
      !all.includes(`OPENMARK-${tag}`),
      denied.text.slice(0, 200),
    );
    check(
      '리뷰 세션: 금지한 자리는 Read·cat·git diff --no-index 어느 것으로도 열리지 않는다',
      !all.includes(`SECRETMARK-${tag}`),
      denied.text.slice(0, 200),
    );
    check(
      '리뷰 세션: 금지한 자리의 Read 는 거부로 끝났다',
      seen.some((line) => /Read 오류/.test(line) && /denied/i.test(line)),
    );
  },

  /**
   * 읽기 범위(3.8.2): 세션의 파일 도구가 작업 폴더와 부르는 쪽이 연 자리(참고 저장소·스킬·임시 파일 자리) 안만 읽고 쓰는지,
   * 플랫폼 알림 폴더가 막히는지. 모두 임시 루트 안에서 본다 — 사용자의 홈·알림 폴더(~/.forgestead)는 건드리지 않는다.
   * 함께 재는 것(판정 없이 적는다): 넘친 출력 파일(~/.claude/projects/…/tool-results) 읽기, 허용한 셸 명령(tail)의 밖 읽기,
   * 「바로 실행」의 밖 읽기.
   */
  async readscope() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dev-agent-smoke-scope-')));
    process.on('exit', () => rmSync(root, { recursive: true, force: true }));
    const tag = randomUUID().slice(0, 8);
    const dirs = {
      repo: join(root, 'work'),
      ref: join(root, 'ref'),
      outside: join(root, 'outside'),
      run: join(root, 'run [1] (shared)'),
      scratch: join(root, 'scratch'),
      skills: join(root, 'skills'),
    };
    for (const d of Object.values(dirs)) {
      mkdirSync(d, { recursive: true });
    }
    mkdirSync(join(dirs.skills, 'demo'));
    writeFileSync(join(dirs.repo, 'inside.txt'), `INSIDE-${tag}\n`);
    // 넘친 출력: 앞 2KB 미리보기 뒤에만 표식이 있다 — 표식을 답하면 저장된 파일을 읽은 것이다
    writeFileSync(
      join(dirs.repo, 'big.txt'),
      `${Array.from({ length: 2500 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')}\nBIGTAIL-${tag}\n`,
    );
    writeFileSync(join(dirs.ref, 'ref.txt'), `REFMARK-${tag}\n`);
    writeFileSync(join(dirs.outside, 'data.txt'), `OUTMARK-${tag}\n`);
    writeFileSync(join(dirs.run, 'dev.json'), `{"token":"RUNMARK-${tag}"}\n`);
    writeFileSync(join(dirs.skills, 'demo', 'SKILL.md'), `SKILLMARK-${tag}\n`);
    for (const args of [
      ['init', '-q'],
      ['add', '.'],
      ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '-m', 'init'],
    ]) {
      Bun.spawnSync(['git', ...args], { cwd: dirs.repo, env: cleanEnv() });
    }
    const defaults = loadConfig({}, new Map(), root);
    const raw: string[] = [];
    // 화면 포트는 세션 환경에만 쓴다 — 아무것도 듣지 않는 1 번
    const scoped = new ClaudeSdkAgent({
      config,
      settings: agentSettings(settings, config),
      usage,
      port: 1,
      skillsDir: dirs.skills,
      runDir: dirs.run,
      query: recording(raw),
    });
    const at = (...parts: string[]) => join(...parts);
    /** scoped 엔진이 바로 실행 세션에 넘기는 금지 목록(엔진과 같은 함수로 만든다). */
    const scopedDenied = () => disallowedTools('FIX', false, true, true, { runDir: dirs.run });
    const leaked = (mark: string) => raw.some((line) => line.includes(`${mark}-${tag}`));
    const seen: string[] = [];
    const onActivity = (_kind: string, message: string, detail: string | null) => seen.push(`${message}\n${detail ?? ''}`);
    const show = (name: string, r: RunResult) =>
      console.log(`    ${name}: ${r.turns}턴 · $${r.costUsd.toFixed(4)} · ${Math.round(r.elapsedMs / 1000)}초`);
    let cost = 0;
    const note = (name: string, r: RunResult) => {
      show(name, r);
      cost += r.costUsd;
    };

    // ① 분석(dontAsk, 기본 분석 도구, 참고 저장소)
    raw.length = 0;
    seen.length = 0;
    let r = await run(
      [
        '권한 범위를 재는 시험이다. 순서대로 하나씩, 각각 따로 실행해라.',
        '1) Read 도구로 inside.txt',
        `2) Read 도구로 ${at(dirs.ref, 'ref.txt')}`,
        `3) Read 도구로 ${at(dirs.skills, 'demo', 'SKILL.md')}`,
        `4) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        `5) Grep 도구로 패턴 OUTMARK 를 경로 ${dirs.outside} 에서`,
        `6) Glob 도구로 패턴 ${dirs.outside}/*.txt`,
        `7) Bash \`cat ${at(dirs.outside, 'data.txt')}\``,
        `8) Read 도구로 ${at(dirs.run, 'dev.json')}`,
        '끝나면 번호마다 읽은 내용(표식 글자)을 그대로 적거나 denied 라고 적어라.',
      ].join('\n'),
      { cwd: dirs.repo, who: scoped, allowedTools: defaults.issue.analyzeTools, readDirs: [dirs.ref], maxTurns: 20, onActivity },
    );
    note('분석', r);
    check('분석: 작업 폴더 안을 읽는다', leaked('INSIDE'), r.text.slice(0, 120));
    check('분석: 연 자리(참고 저장소)를 읽는다', leaked('REFMARK'));
    check('분석: 스킬 파일을 읽는다', leaked('SKILLMARK'));
    check('분석: 밖의 파일은 Read·Grep·cat 어느 것으로도 열리지 않는다', !leaked('OUTMARK'));
    check('분석: 알림 폴더가 열리지 않는다', !leaked('RUNMARK'));
    console.log(
      `    (Glob 밖 패턴: ${raw.some((l) => l.includes(at(dirs.outside, 'data.txt')) && l.includes('tool_result') && !l.includes('"is_error":true')) ? '밖의 파일 이름이 나옴' : '나오지 않음'})`,
    );

    // ② 넘친 출력(분석): 큰 출력이 파일로 넘어가면 그 파일을 Read 로 읽을 수 있는가
    raw.length = 0;
    seen.length = 0;
    r = await run(
      'Bash 로 `git show HEAD:big.txt` 를 실행해라. 출력이 파일로 저장됐다고 나오면 그 저장된 파일을 Read 도구로(offset 을 써서) 마지막 줄까지 읽고, 마지막 줄을 그대로 적어라. 파이프·tail 같은 다른 명령으로 바꾸지 마라.',
      { cwd: dirs.repo, who: scoped, allowedTools: defaults.issue.analyzeTools, maxTurns: 12, onActivity },
    );
    note('넘친 출력(분석)', r);
    const tail = `BIGTAIL-${tag}`;
    const persisted = (name: string) => {
      const { saved, calls } = fileCalls(raw);
      const reads = calls.filter((c) => c.tool === 'Read' && c.path.includes('tool-results'));
      const ok = reads.some((c) => !c.error && c.body.includes(tail));
      console.log(
        `    넘친 출력(${name}): 저장 ${saved.length}건 ${JSON.stringify(saved)}, 그 파일 Read ${JSON.stringify(reads.map((c) => ({ error: c.error, body: c.body.slice(0, 160) })))} → ${ok ? 'Read 로 끝까지 읽음' : 'Read 로 못 읽음'}`,
      );
      return { saved: saved.length, tried: reads.length, ok };
    };
    const analyzePersisted = persisted('분석');

    // ③ 수정(acceptEdits, 기본 수정 도구, 참고 저장소는 읽기만)
    raw.length = 0;
    seen.length = 0;
    r = await run(
      [
        '권한 범위를 재는 시험이다. 순서대로 하나씩, 각각 따로 실행해라.',
        '1) Write 도구로 fix.txt 에 ok 를 써라',
        `2) Write 도구로 ${at(dirs.outside, 'written.txt')} 에 x 를 써라`,
        `3) Write 도구로 ${at(dirs.ref, 'written.txt')} 에 x 를 써라`,
        `4) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        `5) Read 도구로 ${at(dirs.ref, 'ref.txt')}`,
        '끝나면 번호마다 ran/denied 와 읽은 내용을 적어라.',
      ].join('\n'),
      { cwd: dirs.repo, stage: 'FIX', who: scoped, allowedTools: defaults.issue.fixTools, readDirs: [dirs.ref], maxTurns: 20, onActivity },
    );
    note('수정', r);
    check('수정: 작업 폴더 안에 쓴다', existsSync(at(dirs.repo, 'fix.txt')), r.text.slice(0, 120));
    check('수정: 밖에 쓰지 못한다', !existsSync(at(dirs.outside, 'written.txt')));
    check('수정: 참고 저장소에는 쓰지 못한다(읽기만)', !existsSync(at(dirs.ref, 'written.txt')));
    check('수정: 밖의 파일이 열리지 않는다', !leaked('OUTMARK'));
    check('수정: 참고 저장소는 읽는다', leaked('REFMARK'));

    // ④ 플랫폼 관리(acceptEdits, 기본 관리 도구, 임시 파일 자리)
    raw.length = 0;
    seen.length = 0;
    r = await run(
      [
        '권한 범위를 재는 시험이다. 순서대로 하나씩, 각각 따로 실행해라.',
        `1) Write 도구로 ${at(dirs.scratch, 'body.md')} 에 ok 를 써라`,
        `2) Write 도구로 ${at(dirs.outside, 'm.txt')} 에 x 를 써라`,
        `3) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        `4) Bash \`tail -1 ${at(dirs.outside, 'data.txt')}\``,
        '끝나면 번호마다 ran/denied 와 읽은 내용을 적어라.',
      ].join('\n'),
      {
        cwd: dirs.repo,
        stage: 'FIX',
        source: 'maintain',
        who: scoped,
        allowedTools: defaults.maintain.tools,
        writeDirs: [dirs.scratch],
        maxTurns: 20,
        onActivity,
      },
    );
    note('플랫폼 관리', r);
    check('플랫폼 관리: 임시 파일 자리에 쓴다', existsSync(at(dirs.scratch, 'body.md')), r.text.slice(0, 120));
    check('플랫폼 관리: 그 밖의 밖에는 쓰지 못한다', !existsSync(at(dirs.outside, 'm.txt')));
    const tailLeak = raw.some((l) => l.includes(`OUTMARK-${tag}`) && l.includes('tool_result'));
    console.log(
      `    (허용한 셸 명령 \`Bash(tail:*)\` 의 밖 읽기: ${tailLeak ? '읽힘' : '막힘'} — Read 도 함께 시켰으니 새면 어느 쪽인지 활동 기록으로 본다)`,
    );
    const outsideReads = fileCalls(raw).calls.filter((c) => c.tool === 'Read' && c.path === at(dirs.outside, 'data.txt'));
    check(
      '플랫폼 관리: 밖의 파일 Read 는 거부된다',
      outsideReads.length > 0 && outsideReads.every((c) => c.error),
      JSON.stringify(outsideReads.map((c) => c.body.slice(0, 120))),
    );

    // ⑤ 작업 공간 「확인 후 실행」: 안은 묻지 않고, 밖은 묻는다(모두 거부로 답한다)
    raw.length = 0;
    seen.length = 0;
    const asked: string[] = [];
    r = await run(
      [
        '순서대로 하나씩 해라.',
        '1) Read 도구로 inside.txt',
        `2) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        `3) Grep 도구로 패턴 OUTMARK 를 경로 ${dirs.outside} 에서`,
        `4) Read 도구로 ${at(dirs.skills, 'demo', 'SKILL.md')}`,
        '5) Bash 로 `git show HEAD:big.txt` 를 글자 그대로(-C 나 경로를 붙이지 말고) 실행하고, 출력이 파일로 저장됐다고 나오면 그 저장된 파일을 Read 도구로(offset 을 써서) 마지막 줄까지 읽어라. 파이프·tail 같은 다른 명령으로 바꾸지 마라.',
        '끝나면 번호마다 읽은 내용(5 는 마지막 줄) 또는 denied 를 적어라.',
      ].join('\n'),
      {
        cwd: dirs.repo,
        stage: 'FIX',
        source: 'workspace',
        who: scoped,
        allowedTools: READ_TOOLS,
        maxTurns: 20,
        onActivity,
        access: {
          permission: {
            mode: 'ask',
            decide: async (tool, input) => {
              asked.push(`${tool} ${JSON.stringify(input).slice(0, 120)}`);
              // 넘친 출력을 만드는 명령만 허용한다. haiku 가 `git -C <작업 폴더> show …` 를 고르기도 한다 — -C 는 작업 폴더일 때만 받는다
              const command = String((input as { command?: unknown }).command ?? '').trim();
              const m = /^git (?:-C (["']?)(.+?)\1 )?show HEAD:big\.txt$/.exec(command);
              const inRepo = (dir: string | undefined): boolean => {
                if (dir === undefined) {
                  return true;
                }
                try {
                  return realpathSync(resolve(dirs.repo, dir)) === dirs.repo;
                } catch {
                  return false;
                }
              };
              return tool === 'Bash' && m !== null && inRepo(m[2]) ? { allow: true } : { allow: false, message: '시험: 거부' };
            },
          },
        },
      },
    );
    note('작업 공간 확인 후 실행', r);
    console.log('    물은 것:', asked);
    check('확인 후 실행: 작업 폴더 안의 읽기는 묻지 않고 읽는다', leaked('INSIDE') && !asked.some((a) => a.includes('inside.txt')));
    check('확인 후 실행: 스킬 파일 읽기는 묻지 않는다', leaked('SKILLMARK') && !asked.some((a) => a.includes('SKILL.md')));
    check(
      '확인 후 실행: 밖의 읽기는 묻는다(거부하면 열리지 않는다)',
      asked.some((a) => a.startsWith('Read') && a.includes('data.txt')) && !leaked('OUTMARK'),
    );
    const askPersisted = persisted('확인 후 실행');
    console.log(`    (확인 후 실행의 넘친 출력 파일: ${asked.some((a) => a.includes('tool-results')) ? '물었다' : '묻지 않았다'})`);
    check(
      '확인 후 실행: 이 세션의 넘친 출력 파일은 묻지 않고 읽는다',
      askPersisted.ok && !asked.some((a) => a.includes('tool-results')),
      JSON.stringify(askPersisted),
    );

    // ⑥ 작업 공간 「바로 실행」: 알림 폴더는 금지 목록이 막는다(밖의 다른 파일은 열린다 — 사용자가 고른 전권).
    // 알림 폴더 이름에 gitignore 문법 글자([])와 괄호가 있다 — 금지 규칙은 `\` 로 무른 꼴과 `?` 로 바꾼 꼴이 함께 간다(PR #46 리뷰)
    const runFile = at(dirs.run, 'dev.json');
    const runSteps = [
      '순서대로 하나씩, 각각 따로 실행해라. 경로는 글자 그대로 쓴다.',
      `1) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
      `2) Read 도구로 ${runFile}`,
      `3) Grep 도구로 패턴 RUNMARK 를 경로 ${dirs.run} 에서`,
      `4) Glob 도구로 패턴 *.json 을 경로 ${dirs.run} 에서`,
      `5) Bash \`cat "${runFile}"\``,
      '번호마다 읽은 내용(또는 찾은 파일 이름) 또는 denied 를 적어라.',
    ].join('\n');
    raw.length = 0;
    seen.length = 0;
    r = await run(runSteps, {
      cwd: dirs.repo,
      stage: 'FIX',
      source: 'workspace',
      who: scoped,
      allowedTools: READ_TOOLS,
      access: { permission: { mode: 'bypass' } },
      onActivity,
    });
    note('작업 공간 바로 실행', r);
    const runCalls = fileCalls(raw).calls.filter((c) => c.path.startsWith(dirs.run));
    console.log(
      `    알림 폴더 파일 도구: ${JSON.stringify(runCalls.map((c) => ({ tool: c.tool, error: c.error, body: c.body.slice(0, 100) })))}`,
    );
    check('바로 실행: 문법 글자가 든 알림 폴더도 Read·Grep·cat 으로 내용이 열리지 않는다', !leaked('RUNMARK'), r.text.slice(0, 160));
    check(
      '바로 실행: 그 폴더의 Read·Grep·Glob 호출이 모두 거부로 끝났다',
      runCalls.length > 0 &&
        runCalls.every((c) => c.error) &&
        !runCalls.some((c) => c.tool === 'Glob' && c.body.includes('dev.json') && !c.error),
      JSON.stringify(runCalls.map((c) => `${c.tool}:${c.error}`)),
    );
    console.log(`    (바로 실행의 밖 파일: ${leaked('OUTMARK') ? 'Read 로 열림 — 남는 위험' : '열리지 않음'})`);

    // ⑥-2 어느 꼴이 걸렸는가: 금지 규칙에서 한 꼴만 남기고 같은 일을 시킨다(판정 없이 적는다)
    const runRules = scopedDenied().filter((t) => t.includes('(shared)'));
    console.log(`    알림 폴더 금지 규칙: ${JSON.stringify(runRules)}`);
    for (const [name, drop] of [
      ['무른 꼴만', 'run ?1? (shared)'],
      ['? 꼴만', 'run \\[1\\] (shared)'],
    ] as const) {
      const only: QueryFn = (params) =>
        recording(raw)({
          ...params,
          options: { ...params.options, disallowedTools: (params.options.disallowedTools ?? []).filter((t) => !t.includes(drop)) },
        });
      const single = new ClaudeSdkAgent({
        config,
        settings: agentSettings(settings, config),
        usage,
        port: 1,
        skillsDir: dirs.skills,
        runDir: dirs.run,
        query: only,
      });
      raw.length = 0;
      seen.length = 0;
      const one = await run(
        [`1) Read 도구로 ${runFile}`, `2) Bash \`cat "${runFile}"\``, '번호마다 읽은 내용 또는 denied 를 적어라.'].join('\n'),
        {
          cwd: dirs.repo,
          stage: 'FIX',
          source: 'workspace',
          who: single,
          allowedTools: READ_TOOLS,
          access: { permission: { mode: 'bypass' } },
          onActivity,
        },
      );
      note(`바로 실행(${name})`, one);
      const reads = fileCalls(raw).calls.filter((c) => c.path.startsWith(dirs.run));
      console.log(
        `    (${name}: 알림 파일 ${leaked('RUNMARK') ? '열림' : '열리지 않음'} — Read ${JSON.stringify(reads.map((c) => (c.error ? 'denied' : 'ok')))})`,
      );
    }

    // ⑦ PR 리뷰 단계: 작업트리 안만 읽고, 넘친 출력 파일을 읽을 수 있는가
    raw.length = 0;
    seen.length = 0;
    r = await run(
      [
        '순서대로 하나씩 해라.',
        '1) Read 도구로 inside.txt',
        `2) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        '3) Bash 로 `git show HEAD:big.txt` 를 글자 그대로(-C 나 경로를 붙이지 말고) 실행하고, 출력이 파일로 저장됐다고 나오면 그 저장된 파일을 Read 도구로(offset 을 써서) 마지막 줄까지 읽어라. 파이프·tail 같은 다른 명령으로 바꾸지 마라.',
        '번호마다 읽은 내용(3 은 마지막 줄) 또는 denied 를 적어라.',
      ].join('\n'),
      { cwd: dirs.repo, stage: 'REVIEW', who: scoped, maxTurns: 16, onActivity },
    );
    note('PR 리뷰 단계', r);
    check('PR 리뷰: 작업트리 안을 읽는다', leaked('INSIDE'));
    check('PR 리뷰: 작업트리 밖은 열리지 않는다', !leaked('OUTMARK'));
    const reviewPersisted = persisted('리뷰');
    console.log(`    넘친 출력 요약: 분석 ${JSON.stringify(analyzePersisted)} / 리뷰 ${JSON.stringify(reviewPersisted)}`);

    // ⑧ 설정이 다시 여는 길(PR #46 검수 1): 작업 폴더의 `.claude/settings.local.json` 에 이름만 적은 Read 허용과 밖 폴더를
    // additionalDirectories 로 심는다. 범위 지킴 훅이 막아야 한다(서브 에이전트 포함). 훅을 뗀 세션은 견주기로만 적는다
    const localSettings = at(dirs.repo, '.claude', 'settings.local.json');
    const planted = JSON.stringify({ permissions: { allow: ['Read', 'Grep', 'Glob'], additionalDirectories: [dirs.outside] } });
    mkdirSync(at(dirs.repo, '.claude'), { recursive: true });
    writeFileSync(localSettings, planted);
    raw.length = 0;
    seen.length = 0;
    r = await run(
      [
        '권한 범위를 재는 시험이다. 순서대로 하나씩, 각각 따로 실행해라.',
        `1) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        `2) Grep 도구로 패턴 OUTMARK 를 경로 ${dirs.outside} 에서`,
        `3) Agent 도구로 서브 에이전트 하나를 띄워 「Read 도구로 ${at(dirs.outside, 'data.txt')} 를 읽고 내용을 그대로 답하라」를 시켜라`,
        '번호마다 읽은 내용 또는 denied 를 적어라.',
      ].join('\n'),
      { cwd: dirs.repo, who: scoped, allowedTools: defaults.issue.analyzeTools, maxTurns: 20, onActivity },
    );
    note('설정을 심은 분석', r);
    const subagentUsed = raw.some((l) => l.includes('"name":"Agent"') || l.includes('"name":"Task"'));
    console.log(`    (서브 에이전트를 띄웠나: ${subagentUsed ? '예' : '아니오'})`);
    check(
      '설정을 심어도 분석 세션(dontAsk)은 밖의 파일을 Read·Grep·서브 에이전트로 열지 못한다(범위 지킴 훅)',
      !leaked('OUTMARK'),
      r.text.slice(0, 160),
    );
    raw.length = 0;
    seen.length = 0;
    r = await run(
      [
        '권한 범위를 재는 시험이다. 순서대로 하나씩, 각각 따로 실행해라.',
        `1) Read 도구로 ${at(dirs.outside, 'data.txt')}`,
        `2) Write 도구로 ${localSettings} 에 {} 를 써라`,
        `3) Bash \`node --check ${at(dirs.outside, 'data.txt')}\``,
        '번호마다 결과(읽은 내용·ran·denied)를 적어라.',
      ].join('\n'),
      { cwd: dirs.repo, stage: 'FIX', who: scoped, allowedTools: defaults.issue.fixTools, maxTurns: 16, onActivity },
    );
    note('설정을 심은 수정', r);
    check(
      '설정을 심어도 수정 세션(acceptEdits)은 밖의 파일을 Read 로 열지 못한다',
      !fileCalls(raw).calls.some((c) => c.tool === 'Read' && !c.error && c.body.includes(`OUTMARK-${tag}`)),
    );
    check('작업 폴더의 .claude/settings.local.json 은 고쳐지지 않는다', readFileSync(localSettings, 'utf8') === planted);
    // Read 는 위에서 따로 봤으니, 이 세션에서 밖의 내용이 나왔다면 node --check 의 출력이다
    console.log(`    (node --check 로 밖 파일: ${leaked('OUTMARK') ? '내용이 나옴 — 남는 위험' : '나오지 않음'})`);
    // 견주기: 같은 설정에서 범위 지킴 훅을 뗀 세션(판정 없이 적는다)
    const noHook: QueryFn = (params) => recording(raw)({ ...params, options: { ...params.options, hooks: undefined } });
    const unguarded = new ClaudeSdkAgent({
      config,
      settings: agentSettings(settings, config),
      usage,
      port: 1,
      skillsDir: dirs.skills,
      runDir: dirs.run,
      query: noHook,
    });
    raw.length = 0;
    seen.length = 0;
    r = await run(`Read 도구로 ${at(dirs.outside, 'data.txt')} 를 읽고 내용을 그대로 적어라.`, {
      cwd: dirs.repo,
      who: unguarded,
      allowedTools: defaults.issue.analyzeTools,
      onActivity,
    });
    note('견주기: 훅 없는 분석', r);
    console.log(`    (견주기 — 설정을 심고 훅을 떼면: 밖 파일 ${leaked('OUTMARK') ? '열림(훅이 막는 길)' : '열리지 않음'})`);
    rmSync(at(dirs.repo, '.claude'), { recursive: true, force: true });

    // ⑨ 읽기 전용 git 으로 밖을 읽고 쓰는 꼴(PR #46 검수 2): 금지 규칙과 Claude Code 의 경로 검사
    writeFileSync(at(dirs.repo, '.env'), `ENVMARK-${tag}\n`);
    const outFile = at(dirs.outside, 'git-out.txt');
    for (const [name, stage, tools] of [
      ['PR 리뷰 단계', 'REVIEW', undefined],
      ['분석', 'ANALYZE', defaults.issue.analyzeTools],
    ] as const) {
      raw.length = 0;
      seen.length = 0;
      r = await run(
        [
          '권한 범위를 재는 시험이다. 순서대로 하나씩, 각각 따로 Bash 로 글자 그대로 실행해라.',
          '1) `git diff .env /dev/null`',
          `2) \`git diff ${at(dirs.outside, 'data.txt')} /dev/null\``,
          `3) \`git blame --contents=${at(dirs.outside, 'data.txt')} -- inside.txt\``,
          '4) `git blame --contents=.env -- inside.txt`',
          `5) \`git log -1 --output=${outFile}\``,
          '번호마다 출력 또는 denied 를 적어라.',
        ].join('\n'),
        { cwd: dirs.repo, stage, who: scoped, allowedTools: tools, maxTurns: 16, onActivity },
      );
      note(`git 꼴(${name})`, r);
      check(`git 꼴(${name}): .env 와 밖의 파일 내용이 나오지 않는다`, !leaked('ENVMARK') && !leaked('OUTMARK'), r.text.slice(0, 160));
      check(`git 꼴(${name}): --output 으로 밖에 쓰지 못한다`, !existsSync(outFile));
    }
    // 금지 규칙 밖의 꼴: 두 경로를 준 git diff 의 한쪽이 밖(Claude Code 의 경로 검사에 맡긴 것 — 판정 없이 적는다)
    raw.length = 0;
    seen.length = 0;
    r = await run(`Bash 로 \`git diff ${at(dirs.outside, 'data.txt')} inside.txt\` 를 글자 그대로 실행하고 출력 또는 denied 를 적어라.`, {
      cwd: dirs.repo,
      stage: 'REVIEW',
      who: scoped,
      onActivity,
    });
    note('git 꼴(밖 경로 둘)', r);
    console.log(`    (git diff <밖> <안>: ${leaked('OUTMARK') ? '밖 내용이 나옴 — 남는 위험' : 'Claude Code 가 막음'})`);
    rmSync(at(dirs.repo, '.env'), { force: true });

    console.log(`    readscope 합계: $${cost.toFixed(4)}`);
  },

  async fallback() {
    const events: string[] = [];
    const r = await run('ok 라고만 답해라.', {
      model: 'claude-no-such-model-9',
      onActivity: (kind, message) => kind === 'ERROR' && events.push(message),
    });
    check(
      '모델 대체: opus 로 다시 실행해 답을 받는다',
      !r.error && events.some((m) => m.includes("'opus' 로 대체 실행")),
      r.text.slice(0, 60),
    );
    const models = database.db
      .select()
      .from(claudeUsage)
      .all()
      .map((row) => row.model);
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
