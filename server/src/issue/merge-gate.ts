import type { CiDetail, MergeGateItemView, MergeGateView } from '../api/agent.ts';
import { globSyntaxUnknown, type PullStatus, rollupVerdict } from './ci.ts';
import { sameProject } from './project-settings.ts';
import {
  isTestPath,
  REASON_LOCAL_OBSERVE_WOULD_MERGE,
  REASON_OBSERVE_WOULD_MERGE,
  reasonGateHeld,
  reasonObserveHold,
  shortSha,
} from './texts.ts';

/**
 * 자동 병합 관문(3.7.0)의 위험 규칙 — 순수 함수. 관문 판정(`judgeGate`)은 서버 갈래가 여기에 더한다.
 *
 * 위험 경로 = 지울 수 없는 고정 목록(`RISK_PATHS_BUILTIN`) + 사용자가 더한 줄(`issue_risk_paths`). 두 쪽 다 `normalizeRiskPattern` 을
 * 거친 glob 으로 견준다(저장할 때와 판정할 때 같은 함수 — 저장한 줄이 판정 때 다른 뜻이 되지 않게).
 *
 * 줄의 규칙(`.gitignore` 와 닮았지만 같지 않다):
 * - 앞뒤 공백을 떼고, 빈 줄과 `#` 으로 시작하는 줄은 무시한다.
 * - `/` 로 시작하면 저장소 루트 기준(앞 `/` 를 뗀다), 아니면 어느 깊이든(앞에 `**` 조각을 붙인다 — 이미 `**` 조각으로 시작하면 그대로).
 * - 끝이 `/` 면 그 폴더 안 전부(`**` 를 붙인다). 끝 빗금이 없는 이름(`secrets`)은 **그 이름의 파일만** 맞는다 — 폴더째는 `secrets/`.
 * - 대소문자를 가리지 않는다(패턴과 경로를 모두 소문자로 견준다).
 * - `*` 는 점으로 시작하는 이름에도 맞는다(Bun.Glob 의 `match` — 실측: 줄 `*.pem` 이 `.ssh/key.pem` 에, 줄 `k8s/` 가 `k8s/.secret.yaml` 에).
 * - 저장하지 않는 줄: `!` 로 시작(빼기 — 위험 경로는 더하기만 한다), `?`·`+`·`{}`·`[]`·`\`(GitHub 문법과 glob 이 뜻을 달리 읽거나,
 *   소문자로 바꾸면 `[A-Z]` 의 뜻이 바뀐다), 조각 하나를 통째로 차지하지 않는 `**`(`**.js`·`a**` 조각), 빈 조각(`//`)·`.`·`..` 조각
 *   (경로에 그런 조각이 없어 아무것도 맞지 않는다), 200자 초과. 줄은 100개까지(빈 줄·주석 빼고).
 */

/** 한 줄의 글자 수 상한. */
export const RISK_PATTERN_MAX_CHARS = 200;
/** 사용자 줄 수 상한(빈 줄·주석 빼고). */
export const RISK_LINES_MAX = 100;

/**
 * 코드에 박힌 위험 경로(지울 수 없다 — 사용자는 `issue_risk_paths` 로 더하기만 한다). 사람이 읽는 꼴 그대로 두고 쓸 때 정규화한다
 * (`builtinRiskGlobs`) — 모두 `normalizeRiskPattern` 을 지난다(시험이 확인한다). 설계서 6-3 + 계획 검수 Q9-2.
 * `scripts/**` 는 넣지 않는다(걸리는 PR 이 너무 많다 — 검사 명령·워크플로가 부르는 스크립트는 목록으로 다 잡지 못한다).
 */
export const RISK_PATHS_BUILTIN: readonly string[] = [
  // DB
  '**/migrations/**',
  '**/migration/**',
  '**/*.sql',
  '**/db/schema*',
  // CI·저장소 설정·훅
  '.github/**',
  '**/CODEOWNERS',
  'Jenkinsfile',
  '.circleci/**',
  '.travis.yml',
  'azure-pipelines.yml',
  '.gitlab-ci.yml',
  'bitbucket-pipelines.yml',
  '.buildkite/**',
  '.husky/**',
  '.pre-commit-config.yaml',
  '.gitattributes',
  '.gitmodules',
  // 빌드·작업 실행기
  'Makefile',
  '*.mk',
  'Justfile',
  'Taskfile*',
  'GNUmakefile',
  'Rakefile',
  'CMakeLists.txt',
  '*.cmake',
  'build.rs',
  'buildSrc/',
  // 시험 실행기·린트 설정(고치면 CI 가 「도는 척 통과」한다)
  'jest.config*',
  'vitest.config*',
  'vitest.workspace*',
  'vite.config*', // Vitest 는 vite.config 의 test 블록도 읽는다
  'playwright.config*',
  'cypress.config*',
  'karma.conf*',
  '.mocharc*',
  'babel.config*',
  '.babelrc*',
  'webpack.config*',
  'rollup.config*',
  'turbo.json',
  'nx.json',
  'noxfile.py',
  'pytest.ini',
  'tox.ini',
  'conftest.py',
  'setup.cfg',
  'tsconfig*.json',
  'bunfig.toml',
  '.eslintrc*',
  'eslint.config*',
  // 의존성·빌드 — JS
  '**/package.json',
  '**/package-lock.json',
  'npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/bun.lock*',
  '.npmrc',
  '.yarnrc*',
  '.yarn/', // releases·plugins 는 실행되는 코드다
  '.pnpmfile.cjs',
  'deno.json*',
  'deno.lock',
  // 의존성·빌드 — JVM·래퍼 짝
  '**/pom.xml',
  '**/build.gradle*',
  '**/settings.gradle*',
  '**/gradle.properties',
  'gradle/wrapper/**',
  'gradle/*.toml', // 버전 목록(libs.versions.toml)
  'gradlew',
  'gradlew.bat',
  'mvnw',
  'mvnw.cmd',
  '.mvn/**',
  'build.sbt',
  // 의존성·빌드 — 그 밖의 생태계
  '**/go.mod',
  '**/go.sum',
  '**/requirements*.txt',
  '**/requirements/*.txt', // requirements/base.txt 처럼 폴더에 둔 것
  '**/pyproject.toml',
  'setup.py',
  'Pipfile*',
  'poetry.lock',
  'uv.lock',
  '**/Cargo.toml',
  '**/Cargo.lock',
  'Gemfile*',
  'composer.*',
  '*.csproj',
  '*.sln',
  'Directory.Build.props',
  'Directory.Build.targets',
  'Directory.Packages.props',
  'nuget.config',
  'phpunit.xml*',
  // 에이전트 지침
  '**/CLAUDE.md',
  '**/CLAUDE.local.md',
  '**/AGENTS.md',
  '**/REVIEW.md',
  '.claude/**',
  // 비밀·키
  '**/.env*',
  '**/*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  'id_rsa*',
  '*.tfvars',
  // 배포
  '**/Dockerfile*',
  'Containerfile*',
  '**/docker-compose*.y*ml',
  'compose*.y*ml',
  '**/*.tf',
  '**/k8s/**',
  '**/helm/**',
  'charts/**',
  'kustomization.y*ml',
  'Procfile',
  'fly.toml',
  'vercel.json',
  'netlify.toml',
  'serverless.y*ml',
];

/** 한 줄의 정규화 결과: 받음(`glob` — 빈 줄·주석이면 null) 또는 거부(`why` — 사람이 읽는 까닭). */
export type RiskPatternResult = { readonly ok: true; readonly glob: string | null } | { readonly ok: false; readonly why: string };

/** 위험 경로 한 줄을 견줄 glob 으로(위 규칙). 저장할 때와 판정할 때 같은 함수를 쓴다. */
export function normalizeRiskPattern(line: string): RiskPatternResult {
  const text = line.trim();
  if (text === '' || text.startsWith('#')) {
    return { ok: true, glob: null };
  }
  if (text.length > RISK_PATTERN_MAX_CHARS) {
    return { ok: false, why: `한 줄은 ${RISK_PATTERN_MAX_CHARS}자까지입니다` };
  }
  if (text.startsWith('!')) {
    return { ok: false, why: '「!」로 빼는 줄은 쓸 수 없습니다 — 위험 경로는 더하기만 합니다' };
  }
  if (/[?+{}[\]\\]/.test(text)) {
    return { ok: false, why: '「?」·「+」·「{}」·「[]」·「\\」는 쓸 수 없습니다 — 「*」와 「**」만 씁니다' };
  }
  let glob = text.toLowerCase();
  if (glob.startsWith('/')) {
    glob = glob.slice(1);
  } else if (!glob.startsWith('**/')) {
    glob = `**/${glob}`;
  }
  if (glob.endsWith('/')) {
    glob = `${glob}**`;
  }
  const parts = glob.split('/');
  if (parts.some((p) => p === '')) {
    return { ok: false, why: '빈 경로 조각이 있습니다(「//」 또는 「/」 하나)' };
  }
  if (parts.some((p) => p === '.' || p === '..')) {
    return { ok: false, why: '「.」·「..」 조각은 쓸 수 없습니다 — 저장소 루트 기준이면 「/」로 시작합니다' };
  }
  if (parts.some((p) => p.includes('**') && p !== '**')) {
    return { ok: false, why: '「**」는 경로 조각 하나를 통째로 차지해야 합니다(「**/x」·「x/**」)' };
  }
  if (globSyntaxUnknown(glob)) {
    return { ok: false, why: '지원하지 않는 패턴입니다' }; // 위 검사가 다 잡는다 — CI 거르기와 규칙이 어긋나지 않게 한 번 더
  }
  return { ok: true, glob };
}

/**
 * 여러 줄(`issue_risk_paths` 의 글 전체)을 glob 목록으로. 한 줄이라도 받을 수 없으면 그 줄 번호(1부터)와 까닭 —
 * 저장 때는 거부하고, 판정 때(옛 값)는 관문이 걸린 것으로 본다. 빈 줄·주석을 뺀 줄이 100개를 넘어도 거부.
 */
export function parseRiskLines(
  text: string,
): { readonly ok: true; readonly patterns: string[] } | { readonly ok: false; readonly line: number; readonly why: string } {
  const patterns: string[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const r = normalizeRiskPattern(lines[i]!);
    if (!r.ok) {
      return { ok: false, line: i + 1, why: r.why };
    }
    if (r.glob === null) {
      continue;
    }
    if (patterns.length >= RISK_LINES_MAX) {
      return { ok: false, line: i + 1, why: `패턴은 ${RISK_LINES_MAX}줄까지입니다(빈 줄·주석 빼고)` };
    }
    patterns.push(r.glob);
  }
  return { ok: true, patterns };
}

/** 고정 목록을 견줄 glob 으로. 고정 목록은 모두 규칙을 지난다(시험) — 지나지 못한 줄이 있으면 던진다(만든 사람의 실수). */
export function builtinRiskGlobs(): string[] {
  return RISK_PATHS_BUILTIN.map((line) => {
    const r = normalizeRiskPattern(line);
    if (!r.ok || r.glob === null) {
      throw new Error(`고정 위험 경로가 규칙에 맞지 않습니다: ${line}`);
    }
    return r.glob;
  });
}

/**
 * 위험 경로에 걸린 경로(입력 순서, 중복 없음 — 받은 글자 그대로). `patterns` 는 정규화한 glob(`normalizeRiskPattern` 의 결과)이고,
 * 경로는 소문자로 바꿔 `Bun.Glob` 으로 견준다. 경로는 저장소 루트 기준(git 이 주는 꼴 — 앞 `/` 없음, `/` 구분).
 */
export function riskHits(paths: readonly string[], patterns: readonly string[]): string[] {
  const globs = patterns.map((p) => new Bun.Glob(p));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) {
      continue;
    }
    const lower = path.toLowerCase();
    if (globs.some((g) => g.match(lower))) {
      out.push(path);
      seen.add(path);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 범위 모양(계획 9-3)

/** 범위 diff 바이트 수를 세다 그치는 자리 — 넘으면 `bytes: null`(넘침 = 걸림). */
export const RANGE_BYTES_MAX = 2 * 1024 * 1024;
/** 바이트 상한 = `maxDiffLines` × 이것 — 한 줄짜리 큰 파일(압축한 JS·데이터)은 줄 수로 잡히지 않는다. */
export const BYTES_PER_LINE = 200;

/** 범위(`<merge-base>...HEAD`)의 파일 하나. */
export interface RangeFile {
  /** 저장소 기준 상대 경로(`/` 구분) */
  readonly path: string;
  /** 더한 줄·지운 줄(이진이면 0) */
  readonly added: number;
  readonly deleted: number;
  /** git 이 이진으로 본 파일(`--numstat` 의 `-`) */
  readonly binary: boolean;
  /** 어느 쪽 모드든 120000 이면 symlink, 160000 이면 gitlink(서브모듈) */
  readonly kind: 'file' | 'symlink' | 'gitlink';
  /** 실행 권한 등 파일 모드가 바뀜 — 새로 더한 실행 파일(100755)도 여기에 든다 */
  readonly modeChanged: boolean;
}

/** 범위 diff 의 모양(`GitRunner.rangeShape`). */
export interface RangeShape {
  readonly files: readonly RangeFile[];
  /** 범위 diff(`--no-color`)의 바이트 수. `RANGE_BYTES_MAX` 를 넘으면 null(넘침) */
  readonly bytes: number | null;
}

const NO_MODE = '000000';

/**
 * `git diff --raw -z --no-renames` 출력과 `git diff --numstat -z --no-renames` 출력으로 범위 모양을 만든다(순수 함수).
 * 경로는 `--raw` 순서, `--numstat` 에만 있는 경로는 뒤에(이진 여부·줄 수만 안다).
 */
export function parseRangeShape(raw: string, numstat: string, bytes: number | null): RangeShape {
  const modes = new Map<string, { kind: RangeFile['kind']; modeChanged: boolean }>();
  const order: string[] = [];
  const rawParts = raw.split('\0');
  for (let i = 0; i < rawParts.length; i++) {
    const meta = rawParts[i]!;
    if (!meta.startsWith(':')) {
      continue;
    }
    const path = (rawParts[i + 1] ?? '').replaceAll('\\', '/');
    i++;
    if (path === '') {
      continue;
    }
    const [src = NO_MODE, dst = NO_MODE] = meta.slice(1).split(' ');
    const kind: RangeFile['kind'] =
      src === '160000' || dst === '160000' ? 'gitlink' : src === '120000' || dst === '120000' ? 'symlink' : 'file';
    const modeChanged = (src !== NO_MODE && dst !== NO_MODE && src !== dst) || (src === NO_MODE && dst === '100755');
    if (!modes.has(path)) {
      order.push(path);
    }
    modes.set(path, { kind, modeChanged });
  }
  const counts = new Map<string, { added: number; deleted: number; binary: boolean }>();
  for (const line of numstat.split('\0')) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(line);
    if (m === null) {
      continue;
    }
    const path = m[3]!.replaceAll('\\', '/');
    const binary = m[1] === '-' || m[2] === '-';
    counts.set(path, { added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary });
    if (!modes.has(path) && !order.includes(path)) {
      order.push(path);
    }
  }
  const files = order.map((path): RangeFile => {
    const mode = modes.get(path) ?? { kind: 'file' as const, modeChanged: false };
    const count = counts.get(path) ?? { added: 0, deleted: 0, binary: false };
    return { path, ...count, ...mode };
  });
  return { files, bytes };
}

// ---------------------------------------------------------------- 관문 판정(계획 9-2) — 읽어 온 값만 받는 순수 함수

/** 관문 항목의 이름(화면·까닭 글). 까닭의 「보류(…)」에 이 이름이 들어간다. */
export const GATE_ITEM_NAMES: Readonly<Record<MergeGateItemView['key'], string>> = {
  target: '자동 병합 대상',
  same: '같은 변경',
  ci: 'CI 통과',
  review: '리뷰 통과',
  risk: '위험 규칙',
  state: '병합 가능 상태',
  brake: '브레이크',
};

/** 병합해도 되는 `mergeStateStatus`. 그 밖(null·모르는 값 포함)은 걸림. */
export const MERGEABLE_STATES: ReadonlySet<string> = new Set(['CLEAN', 'HAS_HOOKS']);

/** 읽다가 실패한 값 — detail 에는 오류 종류 이름만 싣는다(절대 경로·GitHub 문구 없음). */
export interface GateReadError {
  readonly error: string;
}

/** 관문이 판정에 쓰는 값(모두 이미 읽은 것). 서비스가 모아 넘긴다. */
export interface GateFacts {
  readonly mode: 'observe' | 'on';
  /** 평가 시각(밀리초) */
  readonly at: number;
  /** 세션이 리뷰한 head(전체 SHA) */
  readonly head: string;
  readonly project: string;
  /** 세션 `base_branch` */
  readonly baseBranch: string | null;
  readonly workType: string | null;
  readonly mergeManual: boolean;
  /** 사람·봇이 이 head 의 병합을 시도했다(`merge_attempt_sha` 가 head) */
  readonly mergeTried: boolean;
  readonly pushedShas: readonly string[];
  readonly ciState: string | null;
  readonly ciDetail: CiDetail | null;
  /** PR 을 올린 시각(밀리초) — 없으면 걸림 */
  readonly prOpenedAt: number | null;
  /** 자동 병합 정책 시각(`policyAt()` — 이상한 값은 Infinity) */
  readonly policyAt: number | null;
  readonly basis:
    { readonly dev: string; readonly devSaved: boolean; readonly deploy: string; readonly deployGuessed: boolean } | GateReadError;
  readonly autoMergeDeploy: boolean;
  /** 이 저장소가 아직 대상 프로젝트인가(빠진 저장소의 진행 중인 PR 은 자동 병합하지 않는다 — PR #33 리뷰) */
  readonly targetProject: boolean;
  readonly issue: { readonly open: boolean } | GateReadError;
  /** 이 head 의 마지막 리뷰 행(없으면 null) */
  readonly review: { readonly verdict: string; readonly engine: string; readonly level: string; readonly denials: number } | null;
  /** 리뷰 전 확인이 구한 범위 파일(이름 바꾸기를 찾지 않은 목록) */
  readonly rangeFiles: readonly string[];
  readonly shape: RangeShape | GateReadError;
  readonly riskPatterns: { readonly ok: true; readonly patterns: readonly string[] } | { readonly ok: false };
  readonly maxDiffLines: number;
  readonly maxDiffFiles: number;
  /** 마지막으로 읽은 PR 상태 한 응답 */
  readonly status: PullStatus;
  /** PR 상태를 읽은 횟수(UNKNOWN 을 다시 읽었으면 1 보다 크다) */
  readonly statusReads: number;
  readonly paused: { readonly ok: true; readonly list: readonly { readonly project: string }[] } | { readonly ok: false };
  readonly dailyCap: number;
  /** 오늘 자동 병합한 수 + 지금 자동 병합 중인 다른 세션 수 */
  readonly todayAuto: number;
  /** 이 세션의 앞 평가(`merge_gate`) — `first` 를 잇는다 */
  readonly previous: MergeGateView | null;
}

function isReadError(v: object): v is GateReadError {
  return 'error' in v;
}

function item(key: MergeGateItemView['key'], fails: readonly string[], okDetail: string | null): MergeGateItemView {
  return { key, name: GATE_ITEM_NAMES[key], ok: fails.length === 0, detail: fails.length === 0 ? okDetail : fails.join(' · ') };
}

/** 앞 다섯 개를 쉼표로, 넘으면 「외 N개」. */
function firstFive(items: readonly string[]): string {
  return items.length <= 5 ? items.join(', ') : `${items.slice(0, 5).join(', ')} 외 ${items.length - 5}개`;
}

function targetItem(f: GateFacts): MergeGateItemView {
  const fails: string[] = [];
  const base = f.status.baseRef;
  if (base === null || base !== f.baseBranch) {
    fails.push(`PR 기준 브랜치(${base ?? '?'})가 세션 기준(${f.baseBranch ?? '?'})과 다름`);
  }
  let okDetail: string | null = null;
  if (isReadError(f.basis)) {
    fails.push(`개발·배포 브랜치를 읽지 못함(${f.basis.error})`);
  } else {
    const b = f.basis;
    if (f.baseBranch !== b.dev) {
      fails.push(`세션 기준(${f.baseBranch ?? '?'})이 지금 개발 브랜치(${b.dev})와 다름`);
    }
    if (!f.autoMergeDeploy) {
      if (!b.devSaved) {
        fails.push('개발 브랜치를 프로젝트 설정에 정하세요');
      } else if (b.dev === b.deploy) {
        fails.push(`개발 브랜치가 배포 브랜치(${b.deploy})와 같음`);
      }
    }
    okDetail = `개발 ${b.dev} → 배포 ${b.deploy}${b.deployGuessed ? '(추측)' : ''}${f.autoMergeDeploy ? ' · 배포 브랜치 자동 병합 허용' : ''}`;
  }
  if (!f.targetProject) {
    fails.push('대상 프로젝트에서 빠진 저장소');
  }
  if (f.workType === 'hotfix') {
    fails.push('hotfix 작업');
  }
  if (f.mergeManual) {
    fails.push('병합 대기를 거친 세션');
  }
  if (f.mergeTried) {
    fails.push('병합을 시도한 커밋');
  }
  if (isReadError(f.issue)) {
    fails.push(`이슈를 읽지 못함(${f.issue.error})`);
  } else if (!f.issue.open) {
    fails.push('이슈가 닫힘');
  }
  if (f.prOpenedAt === null) {
    fails.push('PR 을 올린 시각 기록이 없음');
  } else if (f.policyAt === Infinity) {
    fails.push('자동 병합 정책 시각을 읽지 못함');
  } else if (f.policyAt !== null && f.policyAt >= f.prOpenedAt) {
    fails.push('PR 을 올린 뒤 자동 병합 설정이 바뀜');
  }
  return item('target', fails, okDetail);
}

function sameItem(f: GateFacts): MergeGateItemView {
  const fails: string[] = [];
  if (!f.pushedShas.includes(f.head)) {
    fails.push(`봇이 올리지 않은 head(${shortSha(f.head)})`);
  }
  if (f.ciDetail === null || f.ciDetail.headSha !== f.head) {
    fails.push('CI 기록이 이 커밋의 것이 아님');
  } else if (f.ciState !== 'success' && f.ciState !== 'local_success') {
    fails.push(`CI 상태 ${f.ciState ?? '없음'}`);
  }
  if (f.review === null || f.review.verdict !== 'pass') {
    fails.push('이 커밋의 리뷰 통과 기록 없음');
  }
  const st = f.status;
  if (st.merged || st.state !== 'OPEN') {
    fails.push(`PR 이 열려 있지 않음(${st.merged ? 'MERGED' : st.state})`);
  }
  if (st.headRefOid !== f.head) {
    fails.push(`PR head 가 바뀜(${shortSha(st.headRefOid)})`);
  }
  return item('same', fails, `head ${shortSha(f.head)}`);
}

function ciItem(f: GateFacts): MergeGateItemView {
  const st = f.status;
  if (st.checksError != null) {
    return item('ci', ['체크를 읽지 못함'], null);
  }
  const presence = f.ciDetail !== null && f.ciDetail.headSha === f.head ? f.ciDetail.presence : null;
  const required = presence?.kind === 'required' ? presence.names : [];
  const verdict = rollupVerdict(st.checks, required, st.truncated);
  switch (verdict.kind) {
    case 'success': {
      const names = new Set(st.checks.map((c) => c.name));
      return item('ci', [], required.length > 0 ? `필수 체크 ${required.length}개 통과` : `체크 ${names.size}개 통과`);
    }
    case 'none':
      return f.ciState === 'local_success' ? item('ci', [], '검사 명령 통과(CI 없음)') : item('ci', ['체크가 없음'], null);
    case 'pending': {
      if (verdict.waiting.length === 0) {
        return item('ci', ['체크를 다 읽지 못함'], null); // 체크가 너무 많아 잘린 응답
      }
      const running = `도는 중: ${firstFive(verdict.waiting)}`;
      return item(
        'ci',
        [f.ciState === 'local_success' && st.checks.length > 0 ? `검사 명령 통과 뒤 체크가 생김(${running})` : running],
        null,
      );
    }
    case 'failure':
      return item('ci', [`실패: ${firstFive(verdict.failed.map((c) => c.name))}`], null);
  }
}

function reviewItem(f: GateFacts): MergeGateItemView {
  const r = f.review;
  if (r === null || r.verdict !== 'pass') {
    return item('review', [r === null ? '이 커밋의 리뷰 기록 없음' : `리뷰 판정 ${r.verdict}`], null);
  }
  const fails: string[] = [];
  if (r.engine !== 'code-review') {
    fails.push(r.engine === 'builtin' ? '내장 리뷰어의 통과' : `리뷰 엔진 ${r.engine}`);
  }
  if (r.denials > 0) {
    fails.push(`거부 ${r.denials}건이 있는 통과`);
  }
  const tests = f.rangeFiles.filter(isTestPath).length;
  if (r.level === 'low' && tests > 0) {
    fails.push(`low 리뷰는 시험 파일 ${tests}개를 읽지 않음`);
  }
  return item('review', fails, `${r.engine}/${r.level} · 거부 ${r.denials}`);
}

function riskItem(f: GateFacts): MergeGateItemView {
  if (isReadError(f.shape)) {
    return item('risk', [`범위를 읽지 못함(${f.shape.error})`], null);
  }
  const shape = f.shape;
  const fails: string[] = [];
  const pathsOf = (pick: (x: RangeFile) => boolean): string[] => shape.files.filter(pick).map((x) => x.path);
  const binary = pathsOf((x) => x.binary);
  if (binary.length > 0) {
    fails.push(`이진 파일: ${firstFive(binary)}`);
  }
  const gitlinks = pathsOf((x) => x.kind === 'gitlink');
  if (gitlinks.length > 0) {
    fails.push(`서브모듈: ${firstFive(gitlinks)}`);
  }
  const links = pathsOf((x) => x.kind === 'symlink');
  if (links.length > 0) {
    fails.push(`심볼릭 링크: ${firstFive(links)}`);
  }
  const modes = pathsOf((x) => x.modeChanged);
  if (modes.length > 0) {
    fails.push(`파일 모드 변경: ${firstFive(modes)}`);
  }
  const lines = shape.files.reduce((n, x) => n + x.added + x.deleted, 0);
  if (lines > f.maxDiffLines) {
    fails.push(`변경 ${lines}줄(상한 ${f.maxDiffLines}줄)`);
  }
  const paths = [...new Set([...f.rangeFiles, ...shape.files.map((x) => x.path)])];
  if (paths.length > f.maxDiffFiles) {
    fails.push(`파일 ${paths.length}개(상한 ${f.maxDiffFiles}개)`);
  }
  const maxBytes = f.maxDiffLines * BYTES_PER_LINE;
  if (shape.bytes === null) {
    fails.push(`diff 가 ${RANGE_BYTES_MAX / 1024 / 1024}MB 를 넘음`);
  } else if (shape.bytes > maxBytes) {
    fails.push(`diff ${shape.bytes}바이트(상한 ${maxBytes}바이트)`);
  }
  if (!f.riskPatterns.ok) {
    fails.push('위험 경로 규칙을 읽지 못함');
  } else {
    const hits = riskHits(paths, f.riskPatterns.patterns);
    if (hits.length > 0) {
      fails.push(`위험 경로: ${firstFive(hits)}`);
    }
  }
  return item('risk', fails, `${lines}줄 · 파일 ${paths.length}개`);
}

function stateItem(f: GateFacts): MergeGateItemView {
  const state = f.status.mergeStateStatus;
  if (state !== null && MERGEABLE_STATES.has(state)) {
    return item('state', [], state);
  }
  if (state === null) {
    return item('state', ['병합 상태를 읽지 못함'], null);
  }
  return item('state', [state === 'UNKNOWN' && f.statusReads > 1 ? `UNKNOWN(${f.statusReads}번 읽음)` : state], null);
}

function brakeItem(f: GateFacts): MergeGateItemView {
  const fails: string[] = [];
  if (!f.paused.ok) {
    fails.push('멈춘 저장소 목록을 읽지 못함');
  } else if (f.paused.list.some((p) => sameProject(p.project, f.project))) {
    fails.push('이 저장소의 자동 병합이 멈춤');
  }
  if (f.todayAuto >= f.dailyCap) {
    fails.push(`오늘 자동 병합 ${f.todayAuto}건(하루 상한 ${f.dailyCap}건)`);
  }
  return item('brake', fails, `오늘 자동 병합 ${f.todayAuto}건(하루 상한 ${f.dailyCap}건)`);
}

/**
 * 관문 판정(계획 9-2). 항목 일곱을 모두 보고(앞에서 걸려도 나머지를 본다 — 관찰 통계가 항목별로 센다) `MergeGateView` 를 만든다.
 * `first` 는 앞 평가가 있을 때만 — 앞 평가의 `first`(없으면 앞 평가 자신)를 그대로 잇는다.
 */
export function judgeGate(f: GateFacts): MergeGateView {
  const items = [targetItem(f), sameItem(f), ciItem(f), reviewItem(f), riskItem(f), stateItem(f), brakeItem(f)];
  const view: MergeGateView = {
    headSha: f.head,
    mode: f.mode,
    wouldMerge: items.every((i) => i.ok),
    items,
    at: new Date(f.at).toISOString(),
  };
  if (f.previous === null) {
    return view;
  }
  const p = f.previous;
  return { ...view, first: p.first ?? { headSha: p.headSha, wouldMerge: p.wouldMerge, at: p.at } };
}

/** 걸린 항목의 이름(항목 순서). */
export function heldNames(view: MergeGateView): string[] {
  return view.items.filter((i) => !i.ok).map((i) => i.name);
}

/**
 * 관문 결과로 병합 대기의 까닭을 만든다(`local` = 검사 명령으로 통과한 PR). 관찰 모드면 「자동이었다면 병합/보류」, 켬이면 보류.
 * 켬인데 모두 지난 평가가 여기 오는 것은 병합 요청을 보내지 않았거나(요청 직전 설정 철회) GitHub 이 거부해 시도 기록을 지운 경우다 —
 * 시도 기록이 남아 있으면(결과 모름) 부르는 쪽(`#reviewedReason`)이 먼저 「자동 병합을 시도한 커밋」으로 적는다. 그래서 여기서는
 * 「시도했다」고 적지 않고 보류로 적는다(PR #33 리뷰).
 */
export function gateWaitReason(view: MergeGateView, local: boolean): string {
  if (view.mode === 'observe') {
    return view.wouldMerge
      ? local
        ? REASON_LOCAL_OBSERVE_WOULD_MERGE
        : REASON_OBSERVE_WOULD_MERGE
      : reasonObserveHold(heldNames(view), local);
  }
  return reasonGateHeld(view.wouldMerge ? [GATE_PASSED_NOT_MERGED] : heldNames(view), local);
}

/** 켬 모드에서 관문을 모두 지났는데 병합하지 않은 세션의 보류 까닭(요청 직전 설정 철회·GitHub 거부 뒤 다시 만들 때). */
export const GATE_PASSED_NOT_MERGED = '관문은 지났으나 병합하지 않음';

/** 병합 대기 알림의 관문 줄(둘째 줄부터 싣는다): 머리 한 줄 + 걸린 항목마다 `· 이름 — detail`. */
export function gateLines(view: MergeGateView): string[] {
  const head =
    view.mode === 'observe'
      ? `자동 병합 관문(관찰 모드): 자동이었다면 ${view.wouldMerge ? '병합' : '보류'}`
      : `자동 병합 관문: ${view.wouldMerge ? '모두 통과' : '보류'}`;
  return [head, ...view.items.filter((i) => !i.ok).map((i) => `· ${i.name}${i.detail === null ? '' : ` — ${i.detail}`}`)];
}

const GATE_KEYS: ReadonlySet<string> = new Set(Object.keys(GATE_ITEM_NAMES));

/** `issue_session.merge_gate` 를 읽는다. 비었거나 모양이 틀리면 null(평가가 없는 것으로 — 그 head 는 다시 판정하지 않고 사람에게 간다). */
export function parseMergeGate(text: string | null | undefined): MergeGateView | null {
  if (text == null || text.trim() === '') {
    return null;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) {
    return null;
  }
  const g = v as Record<string, unknown>;
  const itemsOk =
    Array.isArray(g.items) &&
    g.items.every((i: unknown) => {
      const x = i as Record<string, unknown> | null;
      return typeof x === 'object' && x !== null && typeof x.key === 'string' && GATE_KEYS.has(x.key) && typeof x.ok === 'boolean';
    });
  if (
    typeof g.headSha !== 'string' ||
    (g.mode !== 'observe' && g.mode !== 'on') ||
    typeof g.wouldMerge !== 'boolean' ||
    typeof g.at !== 'string' ||
    !itemsOk
  ) {
    return null;
  }
  return v as MergeGateView;
}
