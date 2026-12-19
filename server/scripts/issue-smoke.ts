/**
 * 이슈 에이전트를 처음부터 Draft PR 까지(기본), 그리고 PR 뒤 자동화를 켠 두 번째 이슈를 CI 수정·PR 리뷰·병합까지 실제로 돌려 본다
 * (토큰을 쓴다 — CI 에서는 돌리지 않는다).
 * 사용: bun run issue:smoke [--no-review] [--rule] [--auto] [--serve]
 *   --no-review: PR 리뷰 수준을 off 로 두고 돈다(CI 통과가 곧 병합 대기 — 3.5.x 와 같은 흐름).
 *   --rule: PR 리뷰 규칙 스킬(단계 review)을 하나 등록하고 돈다 — 둘째 이슈의 변경이 어기기 쉬운 규칙이라 규칙 차례가 지적하고,
 *     「리뷰 지적 반영 → CI → 리뷰」 경로가 실제로 돈다(평소 실행은 리뷰가 처음부터 통과해 이 경로를 보지 못한다).
 *   --auto: 자동 병합 모드 on(3.7.0) — 둘째 이슈가 리뷰를 통과하면 관문을 지나 사람 없이 병합까지 간다. 가짜 저장소에는 개발 브랜치가
 *     없으므로 프로젝트 설정에 「배포 브랜치 자동 병합 허용」을 켠다. 기본 실행은 관찰 모드(observe — 설정의 기본값)라 관문 기록만
 *     남기고 화면의 「병합」으로 병합한다.
 *   --serve: 끝난 뒤 서버를 띄워 둔다 — 결과를 에이전트 화면으로 본다.
 *
 * 진짜인 것: 기동 조립(`createServices`)·HTTP API·상태 기계·git(clone·worktree·커밋·푸시)·Claude Code(haiku)·PR 확인 주기(1분).
 * 가짜인 것: GitHub API(이 스크립트가 띄우는 작은 서버 — REST·GraphQL·CI 결과·작업 로그)와 원격 저장소(임시 폴더의 bare 저장소).
 * 실제 GitHub 저장소에서의 확인은 토큰과 시험 저장소가 있어야 하므로 사람이 한다.
 *
 * 가짜 CI: 워크플로 `ci.yml` 의 `policy` 작업(바깥 액션 `acme/source-policy` — 저장소에는 규칙이 적혀 있지 않다)을 PR head 의
 * 실제 내용으로 판정한다 — PR 이 바꾼 `.js` 파일의 첫 줄이 이번 실행에서 만든 머리글(`HEADER`, 무작위 꼬리)이어야 한다.
 * 머리글은 실패 로그에만 나오므로 처음 head 는 반드시 실패하고, 수정 세션이 로그를 보고 첫 줄에 넣으면 통과한다.
 * (저장소에서 읽을 수 있는 규칙은 haiku 가 미리 지켜 처음 head 가 통과했다 — CHANGELOG 항목 검사도, 워크플로에 적힌
 * eslint `prefer-template` 도. 그러면 CI 수정 경로를 볼 수 없다.)
 * PR 확인 주기는 실제 값(첫 확인 20초 뒤, 그 뒤 60초마다)이라 4) 에 몇 분이 걸린다. 재시작은 같은 프로세스에서 조립을 다시 한다.
 *
 * PR 리뷰(기본 — 수준 low): CI 가 통과하면 실제 리뷰 세션(Claude Code 의 `/code-review`, haiku)이 PR 을 리뷰한다. 리뷰가 통과하든
 * (→ 병합 대기) 지적하든(→ 리뷰 지적 반영 → CI → 리뷰 → 병합 대기) 받는다 — haiku 의 판정은 실행마다 다르다. 확인하는 것:
 * 리뷰 기록(`pr_review`)이 온전히 돈 `/code-review` 의 것인지, PR 코멘트가 회차마다 하나이고 원문·시나리오가 없는지,
 * 같은 head 를 두 번 리뷰하지 않는지.
 *
 * 로그인된 Claude Code 가 설치돼 있어야 한다. 임시 폴더에서 돌리고, 끝나면 폴더를 지운다.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listen } from '@forgestead/agent-core/http/listen.ts';
import { cleanEnv } from '@forgestead/agent-core/platform/child-env.ts';

import type { MergeGateView } from '../src/api/agent.ts';
import { createServices } from '../src/boot/services.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { parseMergeGate } from '../src/issue/merge-gate.ts';

const REPO = 'acme/demo';
const MODEL = 'haiku';
const STEP_TIMEOUT_MS = 8 * 60_000;
const startedAt = Date.now();
/** PR 리뷰를 돌리는가(`--no-review` 면 리뷰 수준 off). */
const REVIEW = !process.argv.includes('--no-review');
/** PR 리뷰 규칙 스킬을 심는가(`--rule`) — 리뷰가 지적하는 경로를 실제로 돌려 보려는 것. */
const RULE = REVIEW && process.argv.includes('--rule');
/** 자동 병합 모드 on(`--auto`) — 관문은 리뷰가 통과한 뒤에만 도니 리뷰를 끄면 뜻이 없다. */
const AUTO = REVIEW && process.argv.includes('--auto');
for (const flag of ['--rule', '--auto']) {
  if (!REVIEW && process.argv.includes(flag)) {
    // 조용히 무시하면 「--auto 로 돌렸다」고 잘못 믿는다
    console.error(`${flag} 는 리뷰가 돌아야 뜻이 있습니다 — --no-review 와 함께 쓸 수 없습니다.`);
    process.exit(2);
  }
}
/** 관문 항목 중 모델의 선택에 따라 걸릴 수 있는 것(리뷰의 거부·내장 리뷰어로 대신함, 모델이 더한 위험 경로 파일). 그 밖의 걸림은 실패로 본다. */
const MODEL_DEPENDENT_ITEMS: readonly string[] = ['review', 'risk'];
const RULE_BODY =
  '`greet.js` 가 내보내는 모든 함수는 인자 `name` 이 문자열이 아니면 `TypeError` 를 던져야 한다. 이 변경이 더하거나 고친 함수가 그 확인 없이 `name` 을 쓰면 important 로 짚는다.';
/** 가짜 GitHub 의 PR 번호는 여기서부터 — 실제 GitHub 처럼 이슈 번호(1·2)와 겹치지 않게(둘 다 `/issues/<번호>/comments` 로 코멘트를 받는다). */
const FIRST_PR = 101;

const root = mkdtempSync(join(tmpdir(), 'dev-agent-issue-smoke-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', ...args], { cwd, env: cleanEnv() });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} 실패: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

/** git 이 0 으로 끝나는가(출력은 보지 않는다). */
function gitOk(cwd: string, ...args: string[]): boolean {
  return Bun.spawnSync(['git', ...args], { cwd, env: cleanEnv() }).exitCode === 0;
}

// ── 원격 저장소(bare): 오타가 든 파일 하나 + 바깥 액션으로 검사하는 워크플로(자동화를 끈 1~3 은 CI 를 읽지 않는다)
const seed = join(root, 'seed');
const origin = join(root, 'origin.git');
mkdirSync(seed);
writeFileSync(join(seed, 'greet.js'), "function greet(name) {\n  return 'Helo, ' + name + '!';\n}\n\nmodule.exports = { greet };\n");
writeFileSync(join(seed, 'README.md'), '# demo\n\n인사말을 만드는 작은 모듈.\n');
mkdirSync(join(seed, '.github', 'workflows'), { recursive: true });
writeFileSync(
  join(seed, '.github', 'workflows', 'ci.yml'),
  'name: ci\non: pull_request\njobs:\n  policy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n' +
    '      - uses: acme/source-policy@v3\n',
);
git(seed, 'init', '-q', '-b', 'main');
git(seed, 'add', '.');
git(seed, 'commit', '-q', '-m', 'init');
git(root, 'clone', '-q', '--bare', seed, origin);

// ── 가짜 GitHub API
const ISSUE = {
  number: 1,
  title: '인사말 오타',
  body: "`greet.js` 의 인사말이 'Helo' 로 잘못 적혀 있습니다. 'Hello' 로 고쳐 주세요. 다른 것은 바꾸지 않습니다.",
  html_url: `https://github.example/${REPO}/issues/1`,
  labels: [{ name: 'ai-fix' }],
  user: { login: 'smoke' },
  author_association: 'OWNER',
  created_at: '2026-11-16T00:00:00Z',
  state: 'open',
};
const ISSUE2 = {
  ...ISSUE,
  number: 2,
  title: '작별 인사 함수',
  body: "`greet.js` 에 `farewell(name)` 을 더해 'Bye, <이름>!' 을 돌려주고 `module.exports` 에 넣어 주세요.",
  html_url: `https://github.example/${REPO}/issues/2`,
};
/** 열린 이슈 목록(스캔이 읽는다). 4) 에서 두 번째 이슈를 넣고, 봇이 닫으면 뺀다. */
const issues: (typeof ISSUE)[] = [ISSUE];
const CHECK = 'policy';
/** PR 이 바꾼 `.js` 파일의 첫 줄이어야 하는 머리글. 실행마다 꼬리가 달라 모델이 미리 맞출 수 없다(실패 로그에만 나온다). */
const HEADER = `// SPDX-License-Identifier: LicenseRef-Acme-${crypto.randomUUID().slice(0, 6)}`;
const LOG_JOB = 7;

interface FakePull {
  number: number;
  head: string;
  base: string;
  draft: boolean;
  /** 처음 올린 head(봇의 첫 푸시) */
  firstHead: string;
  lastHead: string;
  merged: boolean;
  mergeSha: string | null;
}
const pulls: FakePull[] = [];
const merges: { number: number; sha: string; method: string }[] = [];
/** GET 이 아닌 요청(본문은 JSON, 없으면 null) */
const requests: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
/** GraphQL 요청마다 토큰을 실었는가 */
const graphqlAuth: boolean[] = [];
/** 넘겨받은 로그 주소를 받을 때 실린 Authorization(없어야 한다) */
const logFetches: (string | null)[] = [];
/** 가짜가 모르는 GET 경로(404) — 진단용 */
const unknownPaths = new Set<string>();

/** 원격(bare)의 브랜치 head. 지워졌으면 마지막으로 본 값. */
function headOf(pr: FakePull): string {
  try {
    pr.lastHead = git(origin, 'rev-parse', `refs/heads/${pr.head}`).trim();
  } catch {
    // 병합 뒤 지운 브랜치
  }
  return pr.lastHead;
}

/** PR(기준 main)이 바꾼 `.js` 파일 중 첫 줄이 정해진 머리글이 아닌 것 — 워크플로의 `acme/source-policy` 흉내. */
function policyErrors(oid: string): string[] {
  const out: string[] = [];
  for (const file of git(origin, 'diff', '--name-only', '--no-color', `main...${oid}`, '--', '*.js').split('\n')) {
    if (file === '') {
      continue;
    }
    let text: string;
    try {
      text = git(origin, 'show', `${oid}:${file}`);
    } catch {
      continue; // PR 이 지운 파일
    }
    if ((text.split('\n')[0] ?? '').trimEnd() !== HEADER) {
      out.push(file);
    }
  }
  return out;
}

/** Actions 작업 로그(끝부분)의 모양. 머리글은 여기에만 적혀 있다. */
function policyLog(errors: readonly string[]): string {
  const at = (s: string) => `2026-12-05T01:00:03.0000000Z ${s}`;
  return [
    '2026-12-05T01:00:00.0000000Z ##[group]Run acme/source-policy@v3',
    at('source-policy: checking changed *.js files against origin/main'),
    ...errors.flatMap((f) => [at(`##[error]${f}:1 missing license header`), at(`  expected first line: ${HEADER}`)]),
    at(''),
    at(`✖ ${errors.length} file${errors.length === 1 ? '' : 's'} failed the source policy`),
    at('##[error]Process completed with exit code 1.'),
  ].join('\n');
}

/** GraphQL `pullRequest`(`issue/ci.ts` 의 질의가 읽는 모양). CI 판정은 그 head 의 내용(바꾼 파일의 첫 줄)으로 한다. */
function pullNode(pr: FakePull): unknown {
  const oid = headOf(pr);
  const passing = policyErrors(oid).length === 0;
  const check = {
    __typename: 'CheckRun',
    name: CHECK,
    status: 'COMPLETED',
    conclusion: passing ? 'SUCCESS' : 'FAILURE',
    isRequired: false,
    detailsUrl: `https://github.example/${REPO}/actions/runs/1/job/${LOG_JOB}`,
    databaseId: LOG_JOB,
  };
  return {
    state: pr.merged ? 'MERGED' : 'OPEN',
    merged: pr.merged,
    headRefOid: oid,
    baseRefName: pr.base,
    mergeStateStatus: pr.merged ? 'UNKNOWN' : passing ? 'CLEAN' : 'UNSTABLE',
    mergeCommit: pr.mergeSha === null ? null : { oid: pr.mergeSha },
    commits: {
      nodes: [
        {
          commit: {
            oid,
            statusCheckRollup: {
              state: passing ? 'SUCCESS' : 'FAILURE',
              contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [check] },
            },
          },
        },
      ],
    },
  };
}

// 가짜 서버도 `listen` 으로 띄운다(Bun 의 기본 유휴 제한 10초가 단계 사이에 조용한 연결을 끊지 않게)
const github = listen(0);
github.serve(async (req) => {
  const path = new URL(req.url).pathname;
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  const body = req.method === 'GET' || req.method === 'DELETE' ? null : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
  if (req.method !== 'GET') {
    requests.push({ method: req.method, path, body });
  }
  if (req.method === 'POST' && path === `/repos/${REPO}/pulls`) {
    const pr: FakePull = {
      number: FIRST_PR + pulls.length,
      head: String(body?.head ?? ''),
      base: String(body?.base ?? ''),
      draft: body?.draft === true,
      firstHead: '',
      lastHead: '',
      merged: false,
      mergeSha: null,
    };
    pr.firstHead = headOf(pr);
    pulls.push(pr);
    return reply({ html_url: `https://github.example/${REPO}/pull/${pr.number}`, number: pr.number }, 201);
  }
  if (req.method === 'POST' && path === '/graphql') {
    graphqlAuth.push(req.headers.get('authorization') === 'Bearer smoke-token');
    const number = Number((body?.variables as { number?: unknown } | undefined)?.number);
    const pr = pulls.find((p) => p.number === number);
    return pr === undefined
      ? reply({ errors: [{ message: 'Could not resolve to a PullRequest' }] })
      : reply({ data: { repository: { pullRequest: pullNode(pr) } } });
  }
  const merge = new RegExp(`^/repos/${REPO}/pulls/(\\d+)/merge$`).exec(path);
  if (req.method === 'PUT' && merge !== null) {
    const pr = pulls.find((p) => p.number === Number(merge[1]));
    if (pr === undefined) {
      return reply({ message: 'Not Found' }, 404);
    }
    if (body?.sha !== headOf(pr)) {
      return reply({ message: 'Head branch was modified. Review and try the merge again.' }, 409);
    }
    pr.merged = true;
    pr.mergeSha = 'e'.repeat(40);
    merges.push({ number: pr.number, sha: String(body?.sha), method: String(body?.merge_method) });
    return reply({ sha: pr.mergeSha, merged: true, message: 'Pull Request successfully merged' });
  }
  if (req.method === 'DELETE' && path.startsWith(`/repos/${REPO}/git/refs/heads/`)) {
    const branch = path.slice(`/repos/${REPO}/git/refs/heads/`.length);
    if (!gitOk(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)) {
      return reply({ message: 'Reference does not exist' }, 422);
    }
    git(origin, 'update-ref', '-d', `refs/heads/${branch}`);
    return new Response(null, { status: 204 });
  }
  const issuePatch = new RegExp(`^/repos/${REPO}/issues/(\\d+)$`).exec(path);
  if (req.method === 'PATCH' && issuePatch !== null) {
    const is = [ISSUE, ISSUE2].find((i) => i.number === Number(issuePatch[1]));
    if (is !== undefined && body?.state === 'closed') {
      is.state = 'closed';
      issues.splice(0, issues.length, ...issues.filter((i) => i.number !== is.number));
    }
    return reply(is ?? {});
  }
  if (req.method === 'POST') {
    return reply({}, 201); // 이슈·PR 코멘트(`requests` 에 남는다)
  }
  if (req.method !== 'GET') {
    return reply({ message: 'Not Found' }, 404);
  }
  if (path === `/repos/${REPO}/actions/jobs/${LOG_JOB}/logs`) {
    // 실제 GitHub 처럼 서명된 임시 주소로 넘긴다(받는 쪽은 토큰 없이 받아야 한다)
    return new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${github.port}/blob/${LOG_JOB}.txt` } });
  }
  if (path === `/blob/${LOG_JOB}.txt`) {
    logFetches.push(req.headers.get('authorization'));
    const pr = pulls[pulls.length - 1];
    return new Response(policyLog(pr === undefined ? [] : policyErrors(headOf(pr))));
  }
  if (path.startsWith(`/repos/${REPO}/rules/branches/`)) {
    return reply([]); // 규칙 집합 없음
  }
  if (path.startsWith(`/repos/${REPO}/branches/`)) {
    const branch = path.slice(`/repos/${REPO}/branches/`.length);
    if (!gitOk(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)) {
      return reply({ message: 'Branch not found' }, 404);
    }
    return reply({ name: branch, protected: false, commit: { sha: git(origin, 'rev-parse', `refs/heads/${branch}`).trim() } });
  }
  switch (path) {
    case `/repos/${REPO}`:
      return reply({
        id: 1,
        full_name: REPO,
        default_branch: 'main',
        clone_url: origin,
        html_url: `https://github.example/${REPO}`,
        owner: { type: 'User' },
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
        delete_branch_on_merge: false,
      });
    case `/repos/${REPO}/actions/workflows`:
      return reply({ total_count: 1, workflows: [{ id: 1, name: 'ci', path: '.github/workflows/ci.yml', state: 'active' }] });
    case `/repos/${REPO}/issues`:
      return reply(issues);
    case `/repos/${REPO}/issues/1`:
      return reply(ISSUE);
    case `/repos/${REPO}/issues/2`:
      return reply(ISSUE2);
    case `/repos/${REPO}/issues/1/comments`:
    case `/repos/${REPO}/issues/2/comments`:
      return reply([]);
    default:
      unknownPaths.add(path);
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
  ISSUE_PREFETCH: 'false',
  ISSUE_AGENT_MODEL: MODEL,
  ISSUE_AGENT_EFFORT: 'low',
  ISSUE_VERIFY_MODEL: MODEL,
  ISSUE_VERIFY_EFFORT: 'low',
  ISSUE_VERIFY_MAX_RETRIES: '1',
  GITHUB_TOKEN: 'smoke-token',
  GITHUB_API_URL: `http://127.0.0.1:${github.port}`,
};
const database = openDatabase(home);
const listener = listen(0);
const config = { ...loadConfig(env, new Map(), home), port: listener.port };
let services = createServices(config, database);
await services.start();
listener.serve(createHandler(config, { status: services.status, routes: services.routes }));
const BASE = `http://127.0.0.1:${config.port}`;

/**
 * 봇 재기동: 주기 작업을 멈추고 같은 DB 로 조립을 다시 한 뒤 기동 정리(`start`)를 돈다 — 실행 파일을 다시 띄운 것과 같은 길.
 * 화면 주소(포트)는 그대로 두고 요청 처리기만 바꾼다.
 */
async function restart(): Promise<void> {
  await services.stop();
  services = createServices(config, database);
  await services.start();
  listener.serve(createHandler(config, { status: services.status, routes: services.routes }));
}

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

interface SessionJson {
  id: number;
  issueNumber: number;
  state: string;
  claudeSessionId: string | null;
  designText: string | null;
  changeSummary: string | null;
  verifyResult: string | null;
  branchName: string | null;
  commitSha: string | null;
  prUrl: string | null;
  lastError: string | null;
  workType: string | null;
  prNumber: number | null;
  headSha: string | null;
  pushedShas: string;
  prAutomation: boolean;
  ciState: string | null;
  ciDetail: string | null;
  ciFixRounds: number;
  reviewFixRounds: number;
  waitReason: string | null;
  mergeKind: string | null;
  mergeSha: string | null;
  mergeGate: string | null;
  mergeAttemptKind: string | null;
}

/** 세션 상세의 PR 리뷰 한 회차(`api/agent.ts` 의 `PrReviewView` 중 보는 것만). */
interface ReviewJson {
  round: number;
  headSha: string;
  engine: string;
  level: string;
  ranOk: boolean;
  why: string | null;
  verdict: string;
  findings: { file: string; severity: string; summary: string; scenario: string | null; inRange: boolean; disposition: string | null }[];
  raw: string | null;
}

interface EventJson {
  id: number;
  kind: string;
  message: string | null;
}

/** 지금 보고 있는 세션(실패 때 상태를 찍는다). */
let watching = 1;

async function session(id = 1): Promise<SessionJson | null> {
  return (await api('GET', `/api/agent/sessions/${id}?limit=1`)).session;
}

async function reviewsOf(id: number): Promise<ReviewJson[]> {
  return (await api('GET', `/api/agent/sessions/${id}?limit=1`)).reviews;
}

/** 가짜 GitHub 가 받은 PR 코멘트 중 리뷰 코멘트의 본문. */
function reviewComments(prNumber: number): string[] {
  return requests
    .filter((r) => r.method === 'POST' && r.path === `/repos/${REPO}/issues/${prNumber}/comments`)
    .map((r) => String(r.body?.body ?? ''))
    .filter((b) => b.includes('Dev Agent 리뷰'));
}

async function events(id: number): Promise<EventJson[]> {
  return (await api('GET', `/api/agent/sessions/${id}?limit=2000`)).events;
}

/** 세션이 `states` 중 하나가 될 때까지 기다린다. 실패·중단으로 끝나면 바로 돌려준다. */
async function waitFor(states: string[], id = 1, timeoutMs = STEP_TIMEOUT_MS): Promise<SessionJson> {
  watching = id;
  const until = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    const s = await session(id);
    if (s !== null && s.state !== last) {
      last = s.state;
      console.log(
        `    … ${s.state}${s.waitReason === null ? '' : ` (${s.waitReason})`}  [${Math.round((Date.now() - startedAt) / 1000)}s]`,
      );
    }
    if (s !== null && (states.includes(s.state) || s.state === 'FAILED' || s.state === 'ABORTED' || s.state === 'DONE')) {
      return s;
    }
    if (Date.now() > until) {
      throw new Error(`${states.join('·')} 을(를) 기다리다 시간 초과(지금 ${last})`);
    }
    await Bun.sleep(1000);
  }
}

// 실시간 이벤트가 오는지도 함께 본다(재시작 전의 이벤트 버스에 붙어 있다 — 1)~3) 의 것으로 충분하다)
let streamed = 0;
const stream = new AbortController();
void (async () => {
  try {
    const res = await fetch(`${BASE}/api/agent/stream`, { signal: stream.signal });
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      streamed += decoder.decode(chunk).split('event: event').length - 1;
    }
  } catch {
    // 끝낼 때 끊는다
  }
})();

try {
  if (AUTO) {
    // 화면 API 로 켠다(설정 쓰기 라우트·화면 요청만 받기도 함께 본다): 자동 병합 on + 이 저장소의 배포 브랜치 자동 병합 허용 —
    // 가짜 저장소에는 main 하나뿐이라 개발 브랜치를 따로 둘 수 없다(관문의 대상 항목이 「개발 브랜치를 정하세요」로 걸린다).
    // 둘 다 정책 시각을 올리지만 PR 을 올리기 전이라 관문을 막지 않는다.
    console.log('0) 자동 병합 켜기(화면 API)');
    const outside = await api('POST', '/api/issue-automation', { which: 'autoMerge', value: 'on' });
    check('화면 밖(Origin 없음) 자동 병합 설정은 받지 않는다', outside.ok === false, outside.result);
    const on = await api('POST', '/api/issue-automation', { which: 'autoMerge', value: 'on' }, { Origin: BASE });
    check('자동 병합 켬', on.ok === true, on.result);
    const deploy = await api('POST', '/api/project-settings', { path: REPO, autoMergeDeploy: 'true' }, { Origin: BASE });
    check('배포 브랜치로도 자동 병합 켬', deploy.ok === true, deploy.result);
  }
  console.log('1) 스캔 → 분석 → 설계 확인');
  const scan = await api('POST', `/api/issues-command?cmd=${encodeURIComponent('스캔')}`);
  check('스캔이 이슈를 큐에 넣는다', scan.result === '이슈 스캔 완료 — 1건 큐 추가.', scan.result);
  let s = await waitFor(['DESIGN_WAIT']);
  check('설계 확인 대기', s.state === 'DESIGN_WAIT', s.lastError ?? '');
  check('설계안이 있다', (s.designText ?? '').trim().length > 50);
  const overview = await api('GET', '/api/agent/overview');
  check('현황: 활성 세션', overview.activeRef === `${REPO}#1` && overview.activeState === 'DESIGN_WAIT');

  if (s.state === 'DESIGN_WAIT') {
    console.log('2) 진행 → 수정 → 검증 → 리뷰 확인');
    const reply = await api('POST', '/api/issues-reply', { text: '진행', sessionId: '1' });
    check('답변 접수', String(reply.result).startsWith(`${REPO}#1 에 답변을 전달했습니다`), reply.result);
    s = await waitFor(['REVIEW_WAIT']);
    check('리뷰 확인 대기', s.state === 'REVIEW_WAIT', s.lastError ?? '');
    check('변경 요약이 있다', (s.changeSummary ?? '').includes('## 변경 요약'));
    check('검증을 돌렸다', /^(✅ 검증 통과|❌ 검증 실패)/.test(s.verifyResult ?? ''), (s.verifyResult ?? '').split('\n')[0]);
    const diff = await api('GET', '/api/agent/sessions/1/diff');
    check('작업트리 diff 에 수정이 있다', diff.available === true && String(diff.diff).includes('Hello'));
  }

  if (s.state === 'REVIEW_WAIT') {
    console.log('3) 진행 → 푸시 → Draft PR (PR 뒤 자동화 꺼짐 — 기본값)');
    await api('POST', '/api/issues-reply', { text: '진행', sessionId: '1' });
    s = await waitFor(['DONE']);
    check('완료', s.state === 'DONE', s.lastError ?? '');
    const branch = s.branchName ?? '';
    check('컨벤션 브랜치', /^(feature|fix|refactor|doc|hotfix)\/1$/.test(branch), branch);
    if (branch !== '' && s.state === 'DONE') {
      check('원격 브랜치에 수정이 올라갔다', git(origin, 'show', `${branch}:greet.js`).includes("'Hello, '"));
      const message = git(origin, 'log', '-1', '--format=%B', branch);
      check(
        '커밋 메시지: 컨벤션 제목 + Resolves',
        /^(feat|fix|docs|style|refactor|test|chore)(\(.+\))?: /.test(message) && message.includes('Resolves #1'),
        message.split('\n')[0],
      );
      check('기본 브랜치는 그대로다', git(origin, 'show', 'main:greet.js').includes("'Helo, '"));
    }
    const pull = requests.find((p) => p.method === 'POST' && p.path === `/repos/${REPO}/pulls`);
    check(
      'Draft PR 을 만들었다',
      pull !== undefined && pull.body?.draft === true && pull.body.base === 'main' && pull.body.head === branch,
    );
    check('PR 제목은 Draft: 로 시작한다', String(pull?.body?.title ?? '').startsWith('Draft: '), String(pull?.body?.title ?? ''));
    check(
      '이슈에 코멘트를 남겼다',
      requests.some((p) => p.method === 'POST' && p.path === `/repos/${REPO}/issues/1/comments`),
    );
    check('세션에 PR 주소가 남았다', s.prUrl === `https://github.example/${REPO}/pull/${FIRST_PR}`);
    check('자동화를 끈 세션은 CI 를 지켜보지 않는다', s.prAutomation === false && s.headSha === null && s.ciState === null);
    check('작업트리를 치웠다', !existsSync(join(home, 'work', 'acme__demo__wt', 'issue-1')));
    const committed = await api('GET', '/api/agent/sessions/1/diff');
    check('푸시 뒤에는 커밋 diff 를 보여 준다', committed.available === true && String(committed.diff).includes('Hello'));
  }

  const tail = AUTO ? 'PR 리뷰 → 관문 → 자동 병합' : `${REVIEW ? 'PR 리뷰 → 관문(관찰 모드) → ' : ''}병합 대기 → 재시작 → 병합`;
  console.log(`4) PR 뒤 자동화: 일반 PR → CI 실패 → 같은 세션이 고침 → CI 통과 → ${tail}`);
  const on = await api('POST', '/api/issue-automation', { which: 'pr', on: 'true' });
  check('PR 뒤 자동화를 켠다', on.ok === true && String(on.result).startsWith('PR 뒤 자동화 켬'), on.result);
  const level = await api('POST', '/api/issue-automation', { which: 'reviewLevel', value: REVIEW ? 'low' : 'off' });
  check(
    `PR 리뷰 수준을 ${REVIEW ? 'low' : 'off'} 로 둔다`,
    level.ok === true && (await api('GET', '/api/issue-automation')).reviewLevel === (REVIEW ? 'low' : 'off'),
    level.result,
  );
  if (RULE) {
    const saved = await api('POST', '/api/skills', {
      name: 'smoke-review-rule',
      description: 'smoke: PR 리뷰 규칙',
      body: RULE_BODY,
      stages: 'review',
      enabled: 'true',
    });
    check('PR 리뷰 규칙 스킬을 등록한다(단계 review)', saved.ok === true, saved.result);
  }
  issues.push(ISSUE2);
  const scan2 = await api('POST', `/api/issues-command?cmd=${encodeURIComponent('스캔')}`);
  // 주기 스캔(2분)이 먼저 집었을 수도 있다 — 그때는 0건이고 세션은 이미 있다
  const ov2 = await api('GET', '/api/agent/overview');
  const id2: number = (ov2.sessions as SessionJson[]).find((x) => x.issueNumber === 2)?.id ?? 2;
  check(
    '두 번째 이슈를 큐에 넣는다',
    scan2.result === '이슈 스캔 완료 — 1건 큐 추가.' || (ov2.sessions as SessionJson[]).some((x) => x.issueNumber === 2),
    scan2.result,
  );
  const PR_STAGE = ['CI_WAIT', 'PR_REVIEWING', 'PR_FIXING', 'MERGE_WAIT'];
  let t = await waitFor(['DESIGN_WAIT', 'REVIEW_WAIT', ...PR_STAGE], id2);
  if (t.state === 'DESIGN_WAIT') {
    await api('POST', '/api/issues-reply', { text: '진행', sessionId: String(id2) });
    t = await waitFor(['REVIEW_WAIT', ...PR_STAGE], id2);
  }
  if (t.state === 'REVIEW_WAIT') {
    await api('POST', '/api/issues-reply', { text: '진행', sessionId: String(id2) });
    // PR 확인은 1분마다라, 푸시 직후 확인이 돌면 CI_WAIT 를 1초 안에 지나칠 수 있다
    t = await waitFor(PR_STAGE, id2);
  }
  check('PR 을 올리고 CI 를 지켜본다(PR 단계)', PR_STAGE.includes(t.state) && t.prAutomation, `${t.state} ${t.lastError ?? ''}`);
  const pr2 = pulls.find((p) => p.number === t.prNumber);
  const firstHead = pr2?.firstHead ?? '';
  check(
    'Draft 가 아닌 PR',
    pr2 !== undefined && !pr2.draft && pr2.base === 'main',
    pr2 === undefined ? '' : `#${pr2.number} ${pr2.head} → ${pr2.base}`,
  );
  check(
    'PR 제목에 Draft: 가 없다',
    !String(requests.filter((r) => r.path === `/repos/${REPO}/pulls`).at(-1)?.body?.title ?? '').startsWith('Draft: '),
  );
  check(
    '세션에 PR 번호·전체 SHA 를 남겼다',
    /^[0-9a-f]{40}$/.test(firstHead) && (t.state === 'MERGE_WAIT' || t.headSha === firstHead),
    `${t.prNumber ?? '-'} ${t.headSha ?? ''}`,
  );
  check('작업트리를 남겼다', existsSync(join(home, 'work', 'acme__demo__wt', 'issue-2')));
  if (t.state === 'CI_WAIT') {
    const ovCi = await api('GET', '/api/agent/overview');
    check('CI 확인 중에는 칸을 쥐지 않는다', ovCi.prAutomation === true && ovCi.prIds.includes(id2) && !ovCi.slotIds.includes(id2));
  }
  const fixSession = t.claudeSessionId;
  // 머리글은 실패 로그에만 나오므로 처음 head 에는 있을 수 없다(가짜 CI 가 반드시 실패한다)
  check(
    '처음 head 는 CI 검사에 걸린다',
    firstHead !== '' && policyErrors(firstHead).includes('greet.js'),
    firstHead === '' ? '' : policyErrors(firstHead).join(', '),
  );

  if (t.state === 'CI_WAIT') {
    // 1분 확인이 검사 실패를 보고 같은 수정 세션이 고친다
    t = await waitFor(['PR_FIXING', 'MERGE_WAIT'], id2, 4 * 60_000);
  }
  check('CI 실패를 보고 PR 수정을 시작한다(PR_FIXING)', t.state === 'PR_FIXING', `${t.state} ${t.waitReason ?? t.lastError ?? ''}`);
  if (t.state === 'PR_FIXING') {
    const detail = JSON.parse(t.ciDetail ?? 'null') as {
      headSha: string;
      presence: { kind: string; names: string[] } | null;
      failure: { names: string[]; logs: { name: string; tail: string | null }[] } | null;
    } | null;
    check('CI 판정: 실패(1회차를 셌다)', t.ciState === 'failure' && t.ciFixRounds === 1, `${t.ciState} ${t.ciFixRounds}회`);
    check(
      'CI 유무: 워크플로로 판정',
      detail?.presence?.kind === 'workflow' && detail.presence.names.includes('.github/workflows/ci.yml'),
      JSON.stringify(detail?.presence ?? null),
    );
    check('실패 로그 끝을 받았다', (detail?.failure?.logs[0]?.tail ?? '').includes(HEADER), detail?.failure?.names.join(', ') ?? '');
    check(
      '넘겨받은 로그 주소에는 토큰을 보내지 않는다',
      logFetches.length >= 1 && logFetches.every((a) => a === null),
      `${logFetches.length}회`,
    );
    t = await waitFor(['CI_WAIT', 'MERGE_WAIT'], id2, 8 * 60_000);
    if (t.state === 'CI_WAIT' && pr2 !== undefined) {
      // 새 head 로 CI 를 다시 기다리는 동안 재시작해도 PR 확인을 이어 간다
      check('수정 커밋의 head 로 CI 를 다시 기다린다', t.headSha !== firstHead && t.headSha === headOf(pr2), t.headSha ?? '');
      await restart();
      const r = await session(id2);
      check(
        'CI_WAIT 에서 재시작해도 세션이 남는다',
        r !== null && ['CI_WAIT', 'PR_REVIEWING', 'MERGE_WAIT'].includes(r.state) && r.headSha === t.headSha,
        r?.state ?? '없음',
      );
    } else {
      console.log('    (CI_WAIT 를 1초 안에 지나쳐 이번에는 CI_WAIT 재시작을 건너뜀)');
    }
  }
  // 리뷰가 지적하면 리뷰 지적 반영 → CI → 리뷰를 한 바퀴(상한까지 두 바퀴) 더 돈다(바퀴마다 확인 주기 1분 × 2 + 세션들).
  // 리뷰 지적 반영 커밋이 가짜 CI 의 머리글 검사에 다시 걸리면 CI 수정도 한 번 더 돈다
  // 자동 병합(--auto)이 관문을 모두 지나면 병합 대기 없이 DONE 으로 끝난다(waitFor 는 DONE 에서도 돌아온다)
  t = await waitFor(['MERGE_WAIT'], id2, REVIEW ? 20 * 60_000 : 4 * 60_000);
  const gate: MergeGateView | null = parseMergeGate(t.mergeGate);
  const autoMerged = AUTO && t.state === 'DONE' && t.mergeKind === 'auto';
  // haiku 의 리뷰 판정은 흔들린다: 처음부터 통과하기도, 지적 → 수정 → 통과하기도, 끝까지 지적해(상한·반박) 사람에게 넘어가기도 한다.
  // 셋 다 흐름은 온전히 돈 것이다 — 리뷰가 지적한 적이 있으면 「리뷰 지적으로 사람에게」도 받는다.
  // 리뷰가 통과하면 관문이 평가한다(3.7.0): 관찰 모드면 「자동이었다면 병합/보류」, on 이면 자동 병합하거나 보류(병합 대기)
  const gateReason = AUTO ? 'CI·리뷰 통과 — 자동 병합 보류(' : 'CI·리뷰 통과 — 관찰 모드: 자동이었다면 ';
  const reviewPassed = autoMerged || (t.state === 'MERGE_WAIT' && (t.waitReason ?? '').startsWith(gateReason));
  const reviewHandedOver =
    REVIEW &&
    !reviewPassed &&
    [/^리뷰 지적 — 자동 수정 \d+회를 다 씀$/, /^리뷰 지적에 반박 — 사람 판단: /, /^같은 리뷰 지적에 앞서 반박함 — 사람 판단$/].some((re) =>
      re.test(t.waitReason ?? ''),
    );
  /** 리뷰가 지적한 회차가 있었다 — 그러면 리뷰 지적 반영 커밋이 CI 에 다시 걸려 CI 수정이 한 번 더 돌았을 수 있다 */
  let reviewFailedRounds = 0;
  if (REVIEW) {
    check(
      `CI 통과 → PR 리뷰 → ${AUTO ? '자동 병합(또는 관문 보류로 병합 대기)' : '병합 대기'}(리뷰 통과, 또는 리뷰 지적으로 사람에게)`,
      (t.state === 'MERGE_WAIT' || autoMerged) && (reviewPassed || reviewHandedOver),
      `${t.state} ${t.waitReason ?? t.lastError ?? ''}`,
    );
    if (reviewHandedOver) {
      console.log(`    (리뷰가 끝까지 지적해 사람에게 넘어감 — ${t.waitReason ?? ''})`);
    }
  } else {
    check(
      'CI 통과 → 병합 대기(리뷰 꺼짐)',
      t.state === 'MERGE_WAIT' && t.waitReason === 'CI 통과 — 리뷰 꺼짐, 사람 확인',
      t.waitReason ?? t.lastError ?? '',
    );
  }
  if (reviewPassed) {
    const held = (gate?.items ?? []).filter((i) => !i.ok);
    console.log(
      `    관문(${gate?.mode ?? '-'}): ${gate === null ? '기록 없음' : gate.wouldMerge ? '모두 통과' : held.map((i) => `${i.name} — ${i.detail ?? ''}`).join(' / ')}`,
    );
    check(
      '관문 기록(merge_gate)이 이 head 의 것이다(항목 일곱)',
      gate !== null && gate.headSha === t.headSha && gate.items.length === 7 && gate.mode === (AUTO ? 'on' : 'observe'),
      `${gate?.mode ?? '-'} ${gate?.headSha.slice(0, 7) ?? ''}`,
    );
    if (AUTO) {
      // 리뷰의 거부·내장 리뷰어로 대신함·모델이 더한 위험 경로 파일은 실행마다 다르다 — 그런 항목에만 걸렸으면 사람 병합으로 이어 간다
      check(
        '자동 병합: 관문을 모두 지나 병합했거나, 모델에 따라 걸리는 항목(리뷰·위험 규칙)에만 걸렸다',
        autoMerged ? gate?.wouldMerge === true : held.length > 0 && held.every((i) => MODEL_DEPENDENT_ITEMS.includes(i.key)),
        held.map((i) => i.key).join(', '),
      );
    } else {
      check('관찰 모드는 병합하지 않는다', merges.length === 0 && t.mergeAttemptKind === null, `${merges.length}건`);
      // 가짜 저장소에는 main 하나뿐이라 개발 브랜치를 정할 수 없다 — 대상 항목이 그것으로 걸려야 관문이 실제 값을 읽은 것이다
      const target = gate?.items.find((i) => i.key === 'target');
      check(
        '관찰 모드: 개발 브랜치를 정하지 않아 대상 항목이 걸린다',
        target?.ok === false && (target.detail ?? '').includes('개발 브랜치를 프로젝트 설정에 정하세요'),
        target?.detail ?? '',
      );
    }
  }

  if ((t.state === 'MERGE_WAIT' || autoMerged) && pr2 !== undefined) {
    const reviews = await reviewsOf(id2);
    const comments = reviewComments(pr2.number);
    if (!REVIEW) {
      check(
        '리뷰를 껐으면 리뷰 기록·리뷰 코멘트가 없다',
        reviews.length === 0 && comments.length === 0,
        `기록 ${reviews.length} · 코멘트 ${comments.length}`,
      );
    } else {
      const evs = await events(id2);
      const last = reviews[0];
      console.log(
        `    리뷰 ${reviews.length}회차: ${[...reviews]
          .reverse()
          .map((r) => `${r.round}회차 ${r.engine}/${r.level} ${r.verdict}(지적 ${r.findings.length})`)
          .join(' → ')}`,
      );
      check('리뷰 기록이 있다(pr_review)', reviews.length >= 1, `${reviews.length}행`);
      // /code-review 가 범위 diff 를 읽지 못하고 끝나면 엔진이 내장 리뷰어로 대신한다 — 그것도 온전한 리뷰다
      check(
        '리뷰가 온전히 돌았다(/code-review 또는 내장 리뷰어)',
        reviews.every(
          (r) => (r.engine === 'code-review' || r.engine === 'builtin') && r.ranOk && (r.verdict === 'pass' || r.verdict === 'fail'),
        ),
        reviews.map((r) => `${r.engine} ${r.ranOk} ${r.verdict} ${r.why ?? ''}`).join(' / '),
      );
      // 마지막 리뷰는 지금 head 의 것이다: 통과로 끝났으면 통과, 리뷰 지적으로 사람에게 넘어갔으면 그 지적
      check(
        reviewHandedOver ? '마지막 리뷰는 지금 head 의 지적이다(사람에게 넘어감)' : '마지막 리뷰는 지금 head 를 통과시켰다',
        last !== undefined && last.verdict === (reviewHandedOver ? 'fail' : 'pass') && last.headSha === t.headSha,
        `${last?.verdict ?? '-'} ${last?.headSha.slice(0, 7) ?? ''}`,
      );
      check(
        '같은 head 를 두 번 리뷰하지 않았다',
        new Set(reviews.map((r) => r.headSha)).size === reviews.length,
        reviews.map((r) => r.headSha.slice(0, 7)).join(', '),
      );
      check(
        '회차 번호가 1부터 이어진다',
        reviews.map((r) => r.round).join(',') === reviews.map((_, i) => reviews.length - i).join(','),
        reviews.map((r) => r.round).join(','),
      );
      check(
        '활동 로그: PR 리뷰 1회차',
        evs.some((e) => (e.message ?? '').startsWith('▶ PR 리뷰 1회차 시작')) &&
          evs.some((e) => (e.message ?? '').startsWith('■ PR 리뷰 1회차 완료')),
      );
      check(
        'PR 코멘트가 회차마다 하나',
        comments.length === reviews.length && comments.every((b) => b.startsWith('🤖 **Dev Agent 리뷰 ')),
        `코멘트 ${comments.length} · 회차 ${reviews.length}`,
      );
      // 원문·실패 시나리오는 화면에만 있다 — PR 코멘트에는 요약의 첫 문장만 나간다
      const leaked = reviews.flatMap((r) => [
        ...(r.raw !== null && r.raw.trim().length > 60 ? [r.raw.trim()] : []),
        ...r.findings.flatMap((f) => (f.scenario !== null && f.scenario.trim().length > 30 ? [f.scenario.trim()] : [])),
      ]);
      check(
        'PR 코멘트에 원문·시나리오가 없다',
        leaked.every((text) => comments.every((b) => !b.includes(text.slice(0, 80)))),
        `견준 글 ${leaked.length}개`,
      );
      check(
        'PR 코멘트에 이 PC 의 경로가 없다',
        comments.every((b) => !b.includes(root) && !b.includes(home)),
      );
      const failed = reviews.filter((r) => r.verdict === 'fail');
      reviewFailedRounds = failed.length;
      if (failed.length === 0) {
        console.log('    (리뷰가 처음부터 통과 — 이번에는 리뷰 지적 반영 경로를 보지 못함)');
        check('리뷰 지적 수정 회차 0', t.reviewFixRounds === 0, String(t.reviewFixRounds));
      } else {
        const subjects = git(origin, 'log', '--format=%s', `main..${headOf(pr2)}`).split('\n'); // 자동 병합 뒤에는 브랜치가 지워져 있다 — SHA 로
        // 수정으로 넘긴 리뷰 행에는 처리(고침·반박)가 적힌다. 상한에 닿아 사람에게 넘어간 마지막 지적은 수정으로 넘기지 않았으니 처리가 없다
        const handled = failed.filter((r) => r.findings.some((f) => f.disposition === 'fix' || f.disposition === 'rebutted'));
        const fixedRows = failed.filter((r) => r.findings.some((f) => f.disposition === 'fix'));
        const dispositions = failed.map((r) => r.findings.map((f) => f.disposition ?? '-').join(',')).join(' / ');
        check(
          '리뷰 지적을 같은 수정 세션에 넘겼다(회차 = 처리를 적은 리뷰 행)',
          t.reviewFixRounds >= 1 && t.reviewFixRounds <= failed.length && handled.length === t.reviewFixRounds,
          `${t.reviewFixRounds}회 · 지적한 리뷰 ${failed.length}회 · 처리 ${dispositions}`,
        );
        if (fixedRows.length > 0) {
          check('고친 지적은 커밋을 더했다', subjects.includes('fix: 리뷰 지적 반영 (#2, 1회차)'), subjects.join(' | '));
        } else {
          console.log('    (수정 세션이 지적에 반박만 함 — 이번에는 리뷰 지적 반영 커밋이 없음)');
        }
        check(
          '활동 로그: 리뷰 지적 반영 1회차(세션 이어서)',
          evs.some((e) => (e.message ?? '').startsWith('▶ 리뷰 지적 반영 1회차 시작') && (e.message ?? '').includes('세션 이어서')),
        );
      }
    }
  }

  if ((t.state === 'MERGE_WAIT' || autoMerged) && pr2 !== undefined) {
    // 리뷰 지적 반영 커밋이 가짜 CI 의 머리글 검사에 다시 걸리면 CI 수정이 한 번 더 돈다 — 지적 경로가 돌았으면 1회 이상을 받는다
    check(
      reviewFailedRounds > 0 ? 'CI 수정 1회 이상(리뷰 지적 반영 뒤 다시 걸렸을 수 있다)' : 'CI 수정 1회',
      (reviewFailedRounds > 0 ? t.ciFixRounds >= 1 : t.ciFixRounds === 1) && t.ciState === 'success',
      `${t.ciFixRounds}회 ${t.ciState}`,
    );
    // 자동 병합 뒤에는 PR 브랜치가 지워져 있다 — 브랜치 이름 대신 마지막으로 본 head(SHA)로 견준다
    const prHead = headOf(pr2);
    check('세션의 head 가 원격 PR 브랜치 head 다', t.headSha === prHead, t.headSha ?? '');
    const count = Number(git(origin, 'rev-list', '--count', `main..${prHead}`).trim());
    check(
      '같은 브랜치에 커밋을 더했다(강제 푸시 없이)',
      count >= 2 && gitOk(origin, 'merge-base', '--is-ancestor', firstHead, prHead),
      `커밋 ${count}개`,
    );
    const subjects = git(origin, 'log', '--format=%s', `main..${prHead}`).trim().split('\n');
    check('CI 수정 커밋 메시지', subjects.includes('fix: CI 실패 수정 (#2, 1회차)'), subjects.join(' | '));
    check(
      '수정 세션이 로그에 적힌 머리글을 넣었다',
      policyErrors(headOf(pr2)).length === 0,
      git(origin, 'show', `${headOf(pr2)}:greet.js`).split('\n')[0] ?? '',
    );
    check('같은 수정 세션을 이어 썼다', fixSession !== null && t.claudeSessionId === fixSession);
    const evs = await events(id2);
    const run = evs.find((e) => (e.message ?? '').startsWith('▶ CI 수정 1회차 시작'));
    check('활동 로그: CI 수정 1회차(세션 이어서)', run !== undefined && (run.message ?? '').includes('세션 이어서'), run?.message ?? '');
    if (run !== undefined) {
      const full = await api('GET', `/api/agent/events/${run.id}`);
      check('CI 수정 프롬프트에 실패 로그가 실렸다', String(full?.detail ?? '').includes(HEADER));
    }
    check('PR 확인은 GraphQL 에 토큰을 싣는다', graphqlAuth.length >= 2 && graphqlAuth.every(Boolean), `${graphqlAuth.length}회`);
  }

  if (autoMerged && pr2 !== undefined) {
    // 사람의 병합 요청 없이(화면·메신저 버튼 없음) 관문이 본 head 로 병합했다
    check(
      '자동 병합: 관문이 본 head 로 병합했다(저장소 허용 방식 merge)',
      merges.length === 1 && merges[0]!.sha === t.headSha && merges[0]!.method === 'merge',
      JSON.stringify(merges),
    );
    check('자동 병합: 시도 기록의 종류가 auto', t.mergeAttemptKind === 'auto', t.mergeAttemptKind ?? '');
    check(
      '자동 병합은 병합 대기를 거치지 않았다',
      !(await events(id2)).some((e) => e.kind === 'STATE' && (e.message ?? '').endsWith('→ MERGE_WAIT')),
    );
  }

  if (t.state === 'MERGE_WAIT' && pr2 !== undefined) {
    const ov = await api('GET', '/api/agent/overview');
    check('병합 대기는 칸을 쥐지 않는다', ov.prIds.includes(id2) && !ov.slotIds.includes(id2));

    // 병합 대기에서 재시작: 그대로 기다리고, 새 조립의 첫 PR 확인(20초 뒤)도 병합 대기를 건드리지 않는다
    const before = graphqlAuth.length;
    await restart();
    await Bun.sleep(25_000);
    const kept = await session(id2);
    check(
      'MERGE_WAIT 에서 재시작해도 병합 대기가 남는다',
      kept?.state === 'MERGE_WAIT' && kept.headSha === t.headSha && kept.waitReason === t.waitReason,
      kept?.state ?? '없음',
    );
    if (REVIEW) {
      // 재시작 뒤의 확인이 같은 head 를 다시 리뷰하지 않는다
      const after = await reviewsOf(id2);
      check(
        '재시작 뒤에도 리뷰를 다시 돌리지 않는다',
        after.length === reviewComments(pr2.number).length && new Set(after.map((r) => r.headSha)).size === after.length,
        `${after.length}행`,
      );
    }
    check('재시작 뒤 새 조립이 PR 을 다시 확인했다', graphqlAuth.length > before, `${graphqlAuth.length - before}회`);
    check(
      '활동 로그: 재기동 뒤 이어 감',
      (await events(id2)).some((e) => (e.message ?? '').startsWith('봇 재기동 — PR 확인·병합 대기를 이어 갑니다')),
    );

    const head = t.headSha ?? '';
    const refused = await api('POST', '/api/issues-merge', { sessionId: String(id2), sha: head });
    check('화면 밖(Origin 없음) 병합 요청은 받지 않는다', refused.ok === false && merges.length === 0, refused.result);
    const wrong = head === firstHead ? 'f'.repeat(40) : firstHead;
    const stale = await api('POST', '/api/issues-merge', { sessionId: String(id2), sha: wrong }, { Origin: BASE });
    check(
      '보여 준 것과 다른 SHA 의 병합 요청은 받지 않는다',
      stale.ok === false && String(stale.result).includes('PR head 가 바뀌었습니다') && merges.length === 0,
      stale.result,
    );
    const viaReply = await api('POST', '/api/issues-reply', { text: '병합', sessionId: String(id2) });
    await Bun.sleep(1500);
    check('입력칸의 「병합」은 병합하지 않는다', merges.length === 0 && (await session(id2))?.state === 'MERGE_WAIT', viaReply.result);
    const accepted = await api('POST', '/api/issues-merge', { sessionId: String(id2), sha: head }, { Origin: BASE });
    check('병합 버튼 요청을 받는다', accepted.ok === true, accepted.result);
    t = await waitFor(['DONE'], id2, 2 * 60_000);
    check(
      '병합 뒤 완료(human_button)',
      t.state === 'DONE' && t.mergeKind === 'human_button',
      `${t.state} ${t.mergeKind ?? ''} ${t.lastError ?? ''}`,
    );
    check(
      '보여 준 head 로 병합했다(저장소 허용 방식 merge)',
      merges.length === 1 && merges[0]!.sha === head && merges[0]!.method === 'merge',
      JSON.stringify(merges),
    );
  }

  if (t.state === 'DONE' && pr2 !== undefined) {
    check(
      '이슈에 병합 코멘트를 남겼다',
      requests.some(
        (r) =>
          r.method === 'POST' && r.path === `/repos/${REPO}/issues/2/comments` && String(r.body?.body ?? '').includes('`main` 에 병합됨'),
      ),
    );
    check(
      '이슈를 닫았다',
      requests.some((r) => r.method === 'PATCH' && r.path === `/repos/${REPO}/issues/2` && r.body?.state === 'closed'),
    );
    check('브랜치를 지웠다', git(origin, 'branch', '--list', pr2.head).trim() === '');
    check('작업트리를 치웠다', !existsSync(join(home, 'work', 'acme__demo__wt', 'issue-2')));
  }

  check('실시간 이벤트를 받았다', streamed > 10, `${streamed}건`);
  const status = await api('GET', '/api/system/status');
  check('끝난 뒤에는 바쁘지 않다', status.busy === 0, String(status.busy));
} catch (e) {
  check('끝까지 돈다', false, (e as Error).message);
  const s = await session(watching).catch(() => null);
  if (s !== null) {
    console.log(`    세션 ${watching} 상태 ${s.state}, 까닭: ${s.waitReason ?? '(없음)'}, 오류: ${s.lastError ?? '(없음)'}`);
  }
}

if (unknownPaths.size > 0) {
  console.log(`\n(가짜 GitHub 가 404 로 답한 경로: ${[...unknownPaths].join(', ')})`);
}
console.log(`걸린 시간: ${Math.round((Date.now() - startedAt) / 1000)}초`);

if (process.argv.includes('--serve')) {
  // 돌린 결과를 화면으로 본다(스테퍼·PR 탭·활동 로그·검증·Diff). Ctrl+C 로 끝낸다
  console.log(`\n화면: ${BASE}/agent#s=2  (Ctrl+C 로 끝낸다)`);
  await new Promise<void>((done) => {
    process.on('SIGINT', done);
    process.on('SIGTERM', done);
  });
}

stream.abort();
await services.stop();
await listener.server.stop(true);
await github.server.stop(true);
database.close();
console.log(failures.length === 0 ? '\n모두 확인했습니다.' : `\n실패 ${failures.length}건: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
