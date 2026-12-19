import { describe, expect, test } from 'bun:test';

import type { MergeGateView } from '../src/api/agent.ts';
import type { PullStatus, RollupCheck } from '../src/issue/ci.ts';
import {
  builtinRiskGlobs,
  type GateFacts,
  gateLines,
  gateWaitReason,
  heldNames,
  judgeGate,
  normalizeRiskPattern,
  parseMergeGate,
  parseRangeShape,
  parseRiskLines,
  RANGE_BYTES_MAX,
  type RangeShape,
  RISK_LINES_MAX,
  RISK_PATHS_BUILTIN,
  RISK_PATTERN_MAX_CHARS,
  riskHits,
} from '../src/issue/merge-gate.ts';
import { REASON_AUTO_TRIED_PASSED, REASON_LOCAL_OBSERVE_WOULD_MERGE, REASON_OBSERVE_WOULD_MERGE } from '../src/issue/texts.ts';

/** 한 줄을 정규화해 그 glob 하나로 경로들을 견준다 — 걸린 경로만. */
function hits(line: string, paths: readonly string[]): string[] {
  const r = normalizeRiskPattern(line);
  if (!r.ok || r.glob === null) {
    throw new Error(`받지 않는 줄: ${line}`);
  }
  return riskHits(paths, [r.glob]);
}

describe('위험 경로 한 줄의 정규화(9-3)', () => {
  test('빈 줄·공백 줄·주석 줄은 받되 glob 이 없다', () => {
    for (const line of ['', '   ', '# 주석', '  # 들여쓴 주석']) {
      expect(normalizeRiskPattern(line)).toEqual({ ok: true, glob: null });
    }
  });

  test('「/」로 시작하면 루트 기준, 아니면 어느 깊이든 — 이미 「**/」로 시작하면 겹쳐 붙이지 않는다', () => {
    expect(normalizeRiskPattern('/Makefile')).toEqual({ ok: true, glob: 'makefile' });
    expect(normalizeRiskPattern('Makefile')).toEqual({ ok: true, glob: '**/makefile' });
    expect(normalizeRiskPattern('**/migrations/**')).toEqual({ ok: true, glob: '**/migrations/**' });
    expect(normalizeRiskPattern('/**/x')).toEqual({ ok: true, glob: '**/x' });
    expect(normalizeRiskPattern('**')).toEqual({ ok: true, glob: '**/**' });
    expect(normalizeRiskPattern('  deploy/prod.yml  ')).toEqual({ ok: true, glob: '**/deploy/prod.yml' });
  });

  test('끝 빗금은 그 폴더 안 전부, 소문자로', () => {
    expect(normalizeRiskPattern('Secrets/')).toEqual({ ok: true, glob: '**/secrets/**' });
    expect(normalizeRiskPattern('/Infra/')).toEqual({ ok: true, glob: 'infra/**' });
    expect(normalizeRiskPattern('**/')).toEqual({ ok: true, glob: '**/**' });
  });

  test('받지 않는 꼴: 빼기·뜻이 갈리는 문법·조각을 다 차지하지 않는 **·빈/점 조각·200자 초과', () => {
    const bad = [
      '!docs/**',
      'a?.js',
      'v1+',
      '*.{js,ts}',
      '[A-Z]*.md',
      'a\\b',
      '**.js',
      'a**/b',
      'a/**b',
      '***',
      'x//y',
      '/',
      '//x',
      './x',
      'a/../b',
      'x'.repeat(RISK_PATTERN_MAX_CHARS + 1),
    ];
    for (const line of bad) {
      const r = normalizeRiskPattern(line);
      expect({ line, ok: r.ok }).toEqual({ line, ok: false });
    }
    // 200자까지는 받는다
    expect(normalizeRiskPattern('x'.repeat(RISK_PATTERN_MAX_CHARS)).ok).toBe(true);
  });
});

describe('견주기(riskHits)', () => {
  test('루트 기준 줄은 루트에만, 어느 깊이든 줄은 루트에도 깊은 곳에도', () => {
    const paths = ['Makefile', 'tools/Makefile', 'tools/Makefile.inc'];
    expect(hits('/Makefile', paths)).toEqual(['Makefile']);
    expect(hits('Makefile', paths)).toEqual(['Makefile', 'tools/Makefile']);
  });

  test('「**/」 로 시작하는 줄도 루트의 것에 맞는다(겹쳐 붙이지 않음)', () => {
    expect(hits('**/migrations/**', ['migrations/1.sql', 'db/migrations/001.sql', 'src/migrate.ts'])).toEqual([
      'migrations/1.sql',
      'db/migrations/001.sql',
    ]);
  });

  test('「*」 는 점으로 시작하는 이름·폴더에도 맞는다(Bun.Glob 실측 — 따로 옵션을 주지 않는다)', () => {
    expect(hits('k8s/', ['k8s/.secret.yaml', 'deploy/k8s/a/.b/c.yaml', 'k8s.md'])).toEqual(['k8s/.secret.yaml', 'deploy/k8s/a/.b/c.yaml']);
    expect(hits('*.pem', ['.ssh/key.pem', 'key.pem', 'pem.txt'])).toEqual(['.ssh/key.pem', 'key.pem']);
    expect(hits('.env*', ['.env', 'a/b/.env.local', 'env.ts'])).toEqual(['.env', 'a/b/.env.local']);
  });

  test('대소문자를 가리지 않는다 — 받은 경로 글자 그대로 돌려준다', () => {
    expect(hits('CODEOWNERS', ['codeowners', '.github/CODEOWNERS', 'docs/CodeOwners'])).toEqual([
      'codeowners',
      '.github/CODEOWNERS',
      'docs/CodeOwners',
    ]);
    expect(hits('dockerfile', ['Dockerfile'])).toEqual(['Dockerfile']);
  });

  test('폴더 이름만 적은 줄은 그 이름의 파일만 — 폴더째는 끝 빗금', () => {
    const paths = ['secrets', 'x/secrets', 'secrets/a.txt', 'x/secrets/a/b'];
    expect(hits('secrets', paths)).toEqual(['secrets', 'x/secrets']);
    expect(hits('secrets/', paths)).toEqual(['secrets/a.txt', 'x/secrets/a/b']);
  });

  test('입력 순서를 지키고 같은 경로는 한 번만, 여러 줄에 걸려도 한 번만', () => {
    const globs = [normalizeRiskPattern('*.sql'), normalizeRiskPattern('db/')].map((r) => (r.ok ? r.glob! : ''));
    expect(riskHits(['db/a.sql', 'src/x.ts', 'db/a.sql', 'b.sql'], globs)).toEqual(['db/a.sql', 'b.sql']);
    expect(riskHits(['a.ts'], [])).toEqual([]);
  });
});

describe('여러 줄(parseRiskLines)', () => {
  test('줄마다 정규화하고 빈 줄·주석은 뺀다(\\r\\n 도)', () => {
    expect(parseRiskLines('# 배포\r\ndeploy/\n\n  /Makefile  \n')).toEqual({ ok: true, patterns: ['**/deploy/**', 'makefile'] });
    expect(parseRiskLines('')).toEqual({ ok: true, patterns: [] });
  });

  test('받지 않는 줄이 있으면 그 줄 번호(1부터)와 까닭', () => {
    const r = parseRiskLines('deploy/\n# 주석\n!docs/**\n');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.line).toBe(3);
      expect(r.why).toContain('「!」');
    }
  });

  test('빈 줄·주석을 뺀 줄이 100개를 넘으면 거부 — 주석은 세지 않는다', () => {
    const ok = Array.from({ length: RISK_LINES_MAX }, (_, i) => `p${i}.txt`);
    expect(parseRiskLines(['# 머리', ...ok, '', '# 끝'].join('\n')).ok).toBe(true);
    const over = parseRiskLines(['# 머리', ...ok, 'one-more.txt'].join('\n'));
    expect(over).toEqual({ ok: false, line: RISK_LINES_MAX + 2, why: `패턴은 ${RISK_LINES_MAX}줄까지입니다(빈 줄·주석 빼고)` });
  });
});

describe('고정 목록(RISK_PATHS_BUILTIN)', () => {
  test('모든 줄이 규칙을 지나고 겹치지 않는다', () => {
    for (const line of RISK_PATHS_BUILTIN) {
      const r = normalizeRiskPattern(line);
      expect({ line, ok: r.ok, glob: r.ok ? r.glob !== null : false }).toEqual({ line, ok: true, glob: true });
    }
    const globs = builtinRiskGlobs();
    expect(globs).toHaveLength(RISK_PATHS_BUILTIN.length);
    expect(new Set(globs).size).toBe(globs.length);
    expect(RISK_PATHS_BUILTIN.some((l) => l.startsWith('scripts'))).toBe(false); // scripts/** 는 넣지 않는다
  });

  test('대표 경로가 걸린다(설계서 6-3 + 검수 Q9-2)', () => {
    const risky = [
      '.github/workflows/ci.yml',
      'pkg/.github/x',
      'Dockerfile',
      'svc/Dockerfile.prod',
      'db/migrations/001.sql',
      'schema.sql',
      'package-lock.json',
      'web/package.json',
      'bun.lock',
      'gradle/wrapper/gradle-wrapper.properties',
      'gradlew.bat',
      'CLAUDE.md',
      'docs/AGENTS.md',
      '.claude/settings.json',
      '.env',
      'config/.env.production',
      'certs/server.pem',
      'deploy/k8s/app.yaml',
      'infra/main.tf',
      'docker-compose.yaml',
      'Makefile',
      'build/rules.mk',
      'Taskfile.yml',
      'vitest.config.ts',
      'web/vite.config.mts', // Vitest 가 test 블록을 읽는다 — 고치면 시험을 끈 채 CI 가 통과한다(PR #33 리뷰)
      'babel.config.js',
      '.mocharc.yml',
      'karma.conf.js',
      'webpack.config.js',
      'turbo.json',
      // 안전 리뷰가 실측으로 빠진 것을 찾음(PR #33 리뷰)
      'requirements/base.txt',
      'gradle/libs.versions.toml',
      'buildSrc/src/main/kotlin/Deps.kt',
      'build.rs',
      '.yarn/releases/yarn-4.1.0.cjs',
      '.pnpmfile.cjs',
      'deno.json',
      'deno.lock',
      'native/CMakeLists.txt',
      'GNUmakefile',
      'Rakefile',
      'Directory.Build.props',
      'nuget.config',
      'phpunit.xml.dist',
      'tsconfig.json',
      '.eslintrc.json',
      'Gemfile.lock',
      '.gitlab-ci.yml',
      '.husky/pre-commit',
      '.gitmodules',
      'charts/app/values.yaml',
    ];
    expect(riskHits(risky, builtinRiskGlobs())).toEqual(risky);
  });

  test('평범한 소스·문서·스크립트는 걸리지 않는다', () => {
    const plain = [
      'src/app.ts',
      'src/components/Button.tsx',
      'README.md',
      'docs/guide.md',
      'scripts/deploy.sh',
      'test/app.test.ts',
      'src/key.ts',
      'lib/stats.js',
    ];
    expect(riskHits(plain, builtinRiskGlobs())).toEqual([]);
  });
});

describe('범위 모양(parseRangeShape)', () => {
  const Z = '\0';
  test('모드로 종류·모드 변경을, numstat 으로 줄 수·이진을 읽는다', () => {
    const raw = [
      ':100644 100644 aaa bbb M',
      'src/a.ts',
      ':000000 100644 000 ccc A',
      'src/new.ts',
      ':100644 100755 aaa bbb M',
      'bin/run.sh',
      ':000000 100755 000 ddd A',
      'bin/tool',
      ':160000 160000 aaa bbb M',
      'vendor/lib',
      ':000000 120000 000 eee A',
      'link',
      ':100644 000000 aaa 000 D',
      'old.txt',
      ':000000 100644 000 fff A',
      'img/logo.png',
      '',
    ].join(Z);
    const numstat = [
      '3\t1\tsrc/a.ts',
      '10\t0\tsrc/new.ts',
      '0\t0\tbin/run.sh',
      '2\t0\tbin/tool',
      '1\t1\tvendor/lib',
      '1\t0\tlink',
      '0\t5\told.txt',
      '-\t-\timg/logo.png',
      '',
    ].join(Z);
    const shape = parseRangeShape(raw, numstat, 1234);
    expect(shape.bytes).toBe(1234);
    expect(shape.files).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1, binary: false, kind: 'file', modeChanged: false },
      { path: 'src/new.ts', added: 10, deleted: 0, binary: false, kind: 'file', modeChanged: false },
      { path: 'bin/run.sh', added: 0, deleted: 0, binary: false, kind: 'file', modeChanged: true },
      { path: 'bin/tool', added: 2, deleted: 0, binary: false, kind: 'file', modeChanged: true },
      { path: 'vendor/lib', added: 1, deleted: 1, binary: false, kind: 'gitlink', modeChanged: false },
      { path: 'link', added: 1, deleted: 0, binary: false, kind: 'symlink', modeChanged: false },
      { path: 'old.txt', added: 0, deleted: 5, binary: false, kind: 'file', modeChanged: false },
      { path: 'img/logo.png', added: 0, deleted: 0, binary: true, kind: 'file', modeChanged: false },
    ]);
  });

  test('공백·탭이 든 경로도 그대로, numstat 에만 있는 경로는 뒤에, 빈 출력은 빈 모양', () => {
    const shape = parseRangeShape(
      [':100644 100644 a b M', 'a b\tc.txt', ''].join(Z),
      ['1\t2\ta b\tc.txt', '4\t0\tonly.txt', ''].join(Z),
      null,
    );
    expect(shape.files.map((f) => [f.path, f.added, f.deleted])).toEqual([
      ['a b\tc.txt', 1, 2],
      ['only.txt', 4, 0],
    ]);
    expect(shape.bytes).toBeNull();
    expect(parseRangeShape('', '', 0)).toEqual({ files: [], bytes: 0 });
  });
});

// ---------------------------------------------------------------- 관문 판정

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const AT = Date.UTC(2026, 11, 7, 3, 0, 0);

function check(name: string, conclusion: string, o: Partial<RollupCheck> = {}): RollupCheck {
  return { kind: 'run', name, status: 'COMPLETED', conclusion, required: false, url: null, runId: null, ...o };
}

function status(o: Partial<PullStatus> = {}): PullStatus {
  return {
    state: 'OPEN',
    merged: false,
    headRefOid: HEAD,
    baseRef: 'develop',
    mergeStateStatus: 'CLEAN',
    mergeCommitSha: null,
    checks: [check('test', 'SUCCESS')],
    truncated: false,
    checksError: null,
    ...o,
  };
}

function shape(o: Partial<RangeShape> = {}): RangeShape {
  return { files: [{ path: 'src/app.ts', added: 10, deleted: 2, binary: false, kind: 'file', modeChanged: false }], bytes: 800, ...o };
}

function facts(o: Partial<GateFacts> = {}): GateFacts {
  return {
    mode: 'on',
    at: AT,
    head: HEAD,
    project: 'acme/shop',
    baseBranch: 'develop',
    workType: 'fix',
    mergeManual: false,
    mergeTried: false,
    pushedShas: [HEAD],
    ciState: 'success',
    ciDetail: {
      headSha: HEAD,
      mergeState: 'CLEAN',
      presence: { kind: 'workflow', names: ['ci.yml'] },
      checks: [],
      local: null,
      failure: null,
    },
    prOpenedAt: AT - 60_000,
    policyAt: null,
    basis: { dev: 'develop', devSaved: true, deploy: 'main', deployGuessed: false },
    autoMergeDeploy: false,
    targetProject: true,
    issue: { open: true },
    review: { verdict: 'pass', engine: 'code-review', level: 'low', denials: 0 },
    rangeFiles: ['src/app.ts'],
    shape: shape(),
    riskPatterns: { ok: true, patterns: builtinRiskGlobs() },
    maxDiffLines: 500,
    maxDiffFiles: 30,
    status: status(),
    statusReads: 1,
    paused: { ok: true, list: [] },
    dailyCap: 10,
    todayAuto: 0,
    previous: null,
    ...o,
  };
}

function held(o: Partial<GateFacts>): Record<string, string | null> {
  const view = judgeGate(facts(o));
  return Object.fromEntries(view.items.filter((i) => !i.ok).map((i) => [i.key, i.detail]));
}

describe('관문 판정(judgeGate)', () => {
  test('모두 지나면 wouldMerge — 일곱 항목이 순서대로, 통과 근거를 detail 에', () => {
    const view = judgeGate(facts());
    expect(view).toEqual({
      headSha: HEAD,
      mode: 'on',
      wouldMerge: true,
      at: '2026-12-07T03:00:00.000Z',
      items: [
        { key: 'target', name: '자동 병합 대상', ok: true, detail: '개발 develop → 배포 main' },
        { key: 'same', name: '같은 변경', ok: true, detail: 'head aaaaaaa' },
        { key: 'ci', name: 'CI 통과', ok: true, detail: '체크 1개 통과' },
        { key: 'review', name: '리뷰 통과', ok: true, detail: 'code-review/low · 거부 0' },
        { key: 'risk', name: '위험 규칙', ok: true, detail: '12줄 · 파일 1개' },
        { key: 'state', name: '병합 가능 상태', ok: true, detail: 'CLEAN' },
        { key: 'brake', name: '브레이크', ok: true, detail: '오늘 자동 병합 0건(하루 상한 10건)' },
      ],
    });
    expect(view.first).toBeUndefined();
  });

  test('target: PR base·세션 기준·개발 브랜치·hotfix·병합 대기를 거침·시도한 커밋·이슈·정책 시각', () => {
    expect(held({ status: status({ baseRef: 'main' }) })).toEqual({ target: 'PR 기준 브랜치(main)가 세션 기준(develop)과 다름' });
    expect(held({ status: status({ baseRef: null }) })).toEqual({ target: 'PR 기준 브랜치(?)가 세션 기준(develop)과 다름' });
    expect(held({ basis: { dev: 'dev', devSaved: true, deploy: 'main', deployGuessed: false } })).toEqual({
      target: '세션 기준(develop)이 지금 개발 브랜치(dev)와 다름',
    });
    expect(held({ basis: { error: 'GitHubError' } })).toEqual({ target: '개발·배포 브랜치를 읽지 못함(GitHubError)' });
    expect(held({ workType: 'hotfix' })).toEqual({ target: 'hotfix 작업' });
    expect(held({ mergeManual: true })).toEqual({ target: '병합 대기를 거친 세션' });
    expect(held({ mergeTried: true })).toEqual({ target: '병합을 시도한 커밋' });
    expect(held({ issue: { open: false } })).toEqual({ target: '이슈가 닫힘' });
    expect(held({ issue: { error: 'GitHubError' } })).toEqual({ target: '이슈를 읽지 못함(GitHubError)' });
    expect(held({ prOpenedAt: null })).toEqual({ target: 'PR 을 올린 시각 기록이 없음' });
    expect(held({ policyAt: Infinity })).toEqual({ target: '자동 병합 정책 시각을 읽지 못함' });
    expect(held({ policyAt: AT - 60_000 })).toEqual({ target: 'PR 을 올린 뒤 자동 병합 설정이 바뀜' });
    expect(held({ policyAt: AT - 60_001 })).toEqual({});
    // 여러 까닭이면 모두
    expect(held({ workType: 'hotfix', mergeManual: true })).toEqual({ target: 'hotfix 작업 · 병합 대기를 거친 세션' });
    // 대상 프로젝트에서 뺀 저장소의 진행 중인 PR(PR #33 리뷰)
    expect(held({ targetProject: false })).toEqual({ target: '대상 프로젝트에서 빠진 저장소' });
  });

  test('target: 개발 브랜치를 저장하지 않았거나 배포 브랜치와 같으면 걸림 — autoMergeDeploy 면 지난다(추측한 배포 브랜치는 detail 에)', () => {
    const unsaved = { dev: 'main', devSaved: false, deploy: 'main', deployGuessed: true };
    expect(held({ baseBranch: 'main', status: status({ baseRef: 'main' }), basis: unsaved })).toEqual({
      target: '개발 브랜치를 프로젝트 설정에 정하세요',
    });
    const same = { dev: 'main', devSaved: true, deploy: 'main', deployGuessed: false };
    expect(held({ baseBranch: 'main', status: status({ baseRef: 'main' }), basis: same })).toEqual({
      target: '개발 브랜치가 배포 브랜치(main)와 같음',
    });
    const allowed = judgeGate(facts({ baseBranch: 'main', status: status({ baseRef: 'main' }), basis: unsaved, autoMergeDeploy: true }));
    expect(allowed.items[0]).toEqual({
      key: 'target',
      name: '자동 병합 대상',
      ok: true,
      detail: '개발 main → 배포 main(추측) · 배포 브랜치 자동 병합 허용',
    });
    // 개발 브랜치를 저장했고 배포 브랜치가 추측이어도 다르면 지난다
    expect(judgeGate(facts({ basis: { dev: 'develop', devSaved: true, deploy: 'master', deployGuessed: true } })).items[0]!.detail).toBe(
      '개발 develop → 배포 master(추측)',
    );
  });

  test('same: 봇이 올린 head·이 커밋의 CI 기록과 통과·리뷰 통과·PR 열림·head 그대로', () => {
    expect(held({ pushedShas: [OTHER] })).toEqual({ same: '봇이 올리지 않은 head(aaaaaaa)' });
    expect(held({ ciDetail: { headSha: OTHER, mergeState: null, presence: null, checks: [], local: null, failure: null } })).toEqual({
      same: 'CI 기록이 이 커밋의 것이 아님',
    });
    expect(held({ ciState: 'pending' })).toEqual({ same: 'CI 상태 pending' });
    expect(held({ review: null })).toEqual({ same: '이 커밋의 리뷰 통과 기록 없음', review: '이 커밋의 리뷰 기록 없음' });
    expect(held({ status: status({ state: 'CLOSED' }) })).toEqual({ same: 'PR 이 열려 있지 않음(CLOSED)' });
    expect(held({ status: status({ merged: true, state: 'MERGED' }) })).toEqual({ same: 'PR 이 열려 있지 않음(MERGED)' });
    expect(held({ status: status({ headRefOid: OTHER }) })).toEqual({ same: 'PR head 가 바뀜(bbbbbbb)' });
  });

  test('ci: 마지막 응답의 rollup — 필수 체크는 이 커밋의 CI 기록에서, 체크가 없을 때만 검사 명령 통과를 인정', () => {
    expect(held({ status: status({ checks: [check('test', 'FAILURE')] }) })).toEqual({ ci: '실패: test' });
    expect(held({ status: status({ checks: [check('test', '', { status: 'IN_PROGRESS' })] }) })).toEqual({ ci: '도는 중: test' });
    expect(held({ status: status({ checksError: 'FORBIDDEN' }) })).toEqual({ ci: '체크를 읽지 못함' });
    expect(held({ status: status({ checks: [] }) })).toEqual({ ci: '체크가 없음' });
    // 필수 체크가 아직 없으면 도는 중
    const required = {
      headSha: HEAD,
      mergeState: 'CLEAN',
      presence: { kind: 'required' as const, names: ['build'] },
      checks: [],
      local: null,
      failure: null,
    };
    expect(held({ ciDetail: required })).toEqual({ ci: '도는 중: build' });
    expect(
      judgeGate(facts({ ciDetail: required, status: status({ checks: [check('build', 'SUCCESS'), check('lint', 'FAILURE')] }) })).items[2],
    ).toMatchObject({ ok: true, detail: '필수 체크 1개 통과' });
    // 검사 명령으로 통과한 PR: 체크가 없으면 지나고, 그 뒤 체크가 생겨 돌면 걸린다
    const local = { ciState: 'local_success' };
    expect(judgeGate(facts({ ...local, status: status({ checks: [] }) })).items[2]).toMatchObject({
      ok: true,
      detail: '검사 명령 통과(CI 없음)',
    });
    expect(held({ ...local, status: status({ checks: [check('ci', '', { status: 'QUEUED' })] }) })).toEqual({
      ci: '검사 명령 통과 뒤 체크가 생김(도는 중: ci)',
    });
    // 다 읽지 못한 응답(체크 없음 + truncated)은 도는 중
    expect(held({ ...local, status: status({ checks: [], truncated: true }) })).toEqual({ ci: '체크를 다 읽지 못함' });
  });

  test('review: code-review 의 통과·거부 0·low 면 범위에 시험 파일이 없을 때만', () => {
    expect(held({ review: { verdict: 'pass', engine: 'builtin', level: 'medium', denials: 0 } })).toEqual({ review: '내장 리뷰어의 통과' });
    expect(held({ review: { verdict: 'pass', engine: 'code-review', level: 'medium', denials: 2 } })).toEqual({
      review: '거부 2건이 있는 통과',
    });
    expect(held({ rangeFiles: ['src/app.ts', 'test/app.test.ts', 'src/b.spec.ts'] })).toEqual({
      review: 'low 리뷰는 시험 파일 2개를 읽지 않음',
    });
    // medium 이면 시험 파일이 있어도 지난다
    expect(
      judgeGate(
        facts({ rangeFiles: ['test/app.test.ts'], review: { verdict: 'pass', engine: 'code-review', level: 'medium', denials: 0 } }),
      ).items[3],
    ).toMatchObject({ ok: true, detail: 'code-review/medium · 거부 0' });
    expect(held({ review: { verdict: 'fail', engine: 'code-review', level: 'low', denials: 0 } })).toEqual({
      same: '이 커밋의 리뷰 통과 기록 없음',
      review: '리뷰 판정 fail',
    });
  });

  test('risk: 이진·서브모듈·링크·모드·줄 수·파일 수·바이트·넘침·위험 경로·규칙을 읽지 못함', () => {
    const f = (o: Partial<RangeShape['files'][number]>) => ({
      path: 'src/x',
      added: 1,
      deleted: 0,
      binary: false,
      kind: 'file' as const,
      modeChanged: false,
      ...o,
    });
    expect(held({ shape: shape({ files: [f({ path: 'a.png', binary: true })] }) })).toEqual({ risk: '이진 파일: a.png' });
    expect(held({ shape: shape({ files: [f({ path: 'vendor/lib', kind: 'gitlink' })] }) })).toEqual({ risk: '서브모듈: vendor/lib' });
    expect(held({ shape: shape({ files: [f({ path: 'link', kind: 'symlink' })] }) })).toEqual({ risk: '심볼릭 링크: link' });
    expect(held({ shape: shape({ files: [f({ path: 'run.sh', modeChanged: true })] }) })).toEqual({ risk: '파일 모드 변경: run.sh' });
    expect(held({ shape: shape({ files: [f({ added: 400, deleted: 101 })] }) })).toEqual({ risk: '변경 501줄(상한 500줄)' });
    expect(held({ maxDiffFiles: 1, rangeFiles: ['src/app.ts', 'src/b.ts'] })).toEqual({ risk: '파일 2개(상한 1개)' });
    // 한 줄짜리 큰 파일: 줄 수는 적어도 바이트가 상한(줄 상한 × 200)을 넘는다
    expect(held({ shape: shape({ bytes: 100_001 }) })).toEqual({ risk: 'diff 100001바이트(상한 100000바이트)' });
    expect(held({ shape: shape({ bytes: 100_000 }) })).toEqual({});
    expect(held({ shape: shape({ bytes: null }) })).toEqual({ risk: `diff 가 ${RANGE_BYTES_MAX / 1024 / 1024}MB 를 넘음` });
    expect(held({ rangeFiles: ['src/app.ts', 'db/migrations/001.sql', 'Makefile'] })).toEqual({
      risk: '위험 경로: db/migrations/001.sql, Makefile',
    });
    expect(held({ riskPatterns: { ok: false } })).toEqual({ risk: '위험 경로 규칙을 읽지 못함' });
    expect(held({ shape: { error: 'Error' } })).toEqual({ risk: '범위를 읽지 못함(Error)' });
    // 범위 모양에만 있는 경로도 위험 경로로 본다
    expect(held({ shape: shape({ files: [f({ path: '.github/workflows/ci.yml' })] }) })).toEqual({
      risk: '위험 경로: .github/workflows/ci.yml',
    });
  });

  test('state: CLEAN·HAS_HOOKS 만 — UNKNOWN 을 다시 읽었으면 읽은 횟수를 적는다', () => {
    expect(judgeGate(facts({ status: status({ mergeStateStatus: 'HAS_HOOKS' }) })).wouldMerge).toBe(true);
    for (const s of ['BEHIND', 'BLOCKED', 'DIRTY', 'UNSTABLE', 'DRAFT', 'UNKNOWN', 'SOMETHING']) {
      expect(held({ status: status({ mergeStateStatus: s }) })).toEqual({ state: s });
    }
    expect(held({ status: status({ mergeStateStatus: 'UNKNOWN' }), statusReads: 3 })).toEqual({ state: 'UNKNOWN(3번 읽음)' });
    expect(held({ status: status({ mergeStateStatus: null }) })).toEqual({ state: '병합 상태를 읽지 못함' });
  });

  test('brake: 멈춘 저장소(같은 저장소는 대소문자·빗금 무시)·목록을 읽지 못함·하루 상한', () => {
    expect(held({ paused: { ok: true, list: [{ project: 'ACME/shop/' }] } })).toEqual({ brake: '이 저장소의 자동 병합이 멈춤' });
    expect(held({ paused: { ok: true, list: [{ project: 'acme/other' }] } })).toEqual({});
    expect(held({ paused: { ok: false } })).toEqual({ brake: '멈춘 저장소 목록을 읽지 못함' });
    expect(held({ todayAuto: 10 })).toEqual({ brake: '오늘 자동 병합 10건(하루 상한 10건)' });
    expect(held({ todayAuto: 9 })).toEqual({});
    expect(held({ dailyCap: 0 })).toEqual({ brake: '오늘 자동 병합 0건(하루 상한 0건)' });
  });

  test('앞에서 걸려도 나머지 항목을 모두 본다', () => {
    expect(Object.keys(held({ workType: 'hotfix', status: status({ mergeStateStatus: 'BLOCKED' }), todayAuto: 99 }))).toEqual([
      'target',
      'state',
      'brake',
    ]);
  });

  test('first: 처음 평가에는 없고, 다시 평가하면 앞 평가의 first(없으면 앞 평가 자신)를 잇는다', () => {
    const one = judgeGate(facts({ mode: 'observe' }));
    expect(one.first).toBeUndefined();
    const two = judgeGate(facts({ mode: 'observe', head: OTHER, mergeManual: true, at: AT + 1000, previous: one }));
    expect(two.first).toEqual({ headSha: HEAD, wouldMerge: true, at: one.at });
    expect(two.wouldMerge).toBe(false);
    const three = judgeGate(facts({ at: AT + 2000, previous: two }));
    expect(three.first).toEqual(two.first);
  });
});

describe('관문 결과의 글', () => {
  const observe = judgeGate(facts({ mode: 'observe' }));
  const observeHeld = judgeGate(facts({ mode: 'observe', rangeFiles: ['Makefile'], status: status({ mergeStateStatus: 'BLOCKED' }) }));
  const onHeld = judgeGate(facts({ todayAuto: 10 }));
  const onPass = judgeGate(facts());

  test('까닭(gateWaitReason): 관찰 모드는 「자동이었다면 병합/보류」, 켬은 보류 — 모두 지났어도 「시도했다」고 적지 않는다', () => {
    expect(gateWaitReason(observe, false)).toBe(REASON_OBSERVE_WOULD_MERGE);
    expect(gateWaitReason(observe, true)).toBe(REASON_LOCAL_OBSERVE_WOULD_MERGE);
    expect(heldNames(observeHeld)).toEqual(['위험 규칙', '병합 가능 상태']);
    expect(gateWaitReason(observeHeld, false)).toBe('CI·리뷰 통과 — 관찰 모드: 자동이었다면 보류(위험 규칙, 병합 가능 상태), 사람 확인');
    expect(gateWaitReason(onHeld, true)).toBe('검사 명령·리뷰 통과(CI 없음) — 자동 병합 보류(브레이크), 사람 확인');
    expect(gateWaitReason(onPass, false)).toBe('CI·리뷰 통과 — 자동 병합 보류(관문은 지났으나 병합하지 않음), 사람 확인');
  });

  test('알림 줄(gateLines): 머리 + 걸린 항목만', () => {
    expect(gateLines(observe)).toEqual(['자동 병합 관문(관찰 모드): 자동이었다면 병합']);
    expect(gateLines(observeHeld)).toEqual([
      '자동 병합 관문(관찰 모드): 자동이었다면 보류',
      '· 위험 규칙 — 위험 경로: Makefile',
      '· 병합 가능 상태 — BLOCKED',
    ]);
    expect(gateLines(onHeld)).toEqual(['자동 병합 관문: 보류', '· 브레이크 — 오늘 자동 병합 10건(하루 상한 10건)']);
    // 알림 첫 줄의 수준을 바꾸는 낱말이 관문 줄 머리에 없다
    for (const v of [observe, observeHeld, onHeld, onPass]) {
      expect(gateLines(v)[0]).not.toMatch(/실패|중단|한도|⚠/);
    }
  });

  test('parseMergeGate: 쓴 것을 그대로 읽고, 깨졌거나 모양이 틀리면 null', () => {
    const again = judgeGate(facts({ previous: observeHeld }));
    expect(parseMergeGate(JSON.stringify(again))).toEqual(again);
    for (const bad of [
      null,
      '',
      '   ',
      '{',
      '[]',
      '"x"',
      JSON.stringify({ ...again, mode: 'off' }),
      JSON.stringify({ ...again, items: [{ key: 'nope', ok: true }] }),
      JSON.stringify({ ...again, wouldMerge: 'yes' }),
    ]) {
      expect(parseMergeGate(bad)).toBeNull();
    }
  });

  test('평가 결과(MergeGateView)는 JSON 으로 오가도 같다(화면·통계가 읽는 꼴)', () => {
    const v: MergeGateView = JSON.parse(JSON.stringify(onHeld));
    expect(v).toEqual(onHeld);
  });
});
