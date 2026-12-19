import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isWindows, shellLine } from '@forgestead/agent-core/platform/os.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { VerifyConfig } from '../src/config/issue.ts';
import {
  allOk,
  anyCheckPassed,
  type Check,
  checkStatus,
  parseVerdict,
  report,
  VerifyService,
  type VerifyServiceOptions,
} from '../src/issue/verify.ts';

/**
 * 검증 단계의 판정 해석·빌드 명령 선택·보고서 글·리뷰어 프롬프트, 그리고 검사 명령 실행(성공·실패·상한·중단).
 * 명령은 임시 폴더에서 이 시험을 돌리는 bun 으로 작은 스크립트를 돌린다(세 OS 공통). `node --check` 는 node 가 있을 때만 실제로 돌린다.
 */

let wt: string;

beforeEach(() => {
  wt = realpathSync(mkdtempSync(join(tmpdir(), 'dev-agent-verify-')));
});
afterEach(() => {
  // Windows 에서는 죽인 명령(프로세스 트리)이 폴더를 놓기까지 몇 초 걸린다(CI 실측: 2초 재시도로는 EBUSY) — 10초까지 기다린다
  rmSync(wt, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
});

function svc(commands: string, verify: Partial<VerifyConfig> = {}, options: VerifyServiceOptions = {}): VerifyService {
  return new VerifyService(
    { enabled: true, maxRetries: 2, reviewer: true, commandTimeoutMs: 60_000, commands, tools: ['Read'], ...verify },
    options,
  );
}

/** 셸 한 줄에 넣을 bun. 따옴표를 쓰지 않는다(cmd 와 sh 의 따옴표 규칙이 다르다) — 경로에 공백이 있으면 PATH 의 bun. */
const BUN = /\s/.test(process.execPath) ? 'bun' : process.execPath;

/** 임시 폴더에 스크립트를 쓰고, 그것을 돌리는 명령 한 줄을 돌려준다. */
function script(name: string, body: string): string {
  writeFileSync(join(wt, name), body);
  return `${BUN} --no-env-file ${name}`;
}

/** 그 명령을 `grp/repo` 의 빌드 명령으로 삼아 검사를 돌린다(바뀐 파일 없음 → 빌드 검사 하나). */
async function build(
  line: string,
  verify: Partial<VerifyConfig> = {},
  options: VerifyServiceOptions = {},
  aborted: () => boolean = () => false,
): Promise<Check> {
  const checks = await svc(`grp/repo=${line}`, verify, options).runChecks(wt, 'grp/repo', [], aborted);
  expect(checks.length).toBe(1);
  return checks[0]!;
}

/** 50ms 마다 `tick.txt` 에 한 글자씩 쓰며 끝나지 않는 스크립트. */
const TICKING = 'const fs = require("fs"); setInterval(() => fs.appendFileSync("tick.txt", "."), 50);';

function ticks(): number {
  const file = join(wt, 'tick.txt');
  return existsSync(file) ? statSync(file).size : 0;
}

/** `tick.txt` 가 더 자라지 않는지(스크립트가 죽었는지). */
async function ticksStopped(): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    const before = ticks();
    await Bun.sleep(300);
    if (ticks() === before) {
      return true;
    }
  }
  return false;
}

describe('판정 해석', () => {
  test('## 판정 절의 첫 단어, 절이 없으면 PASS·FAIL 로 시작하는 줄', () => {
    expect(parseVerdict('## 판정\nPASS\n## 근거\n좋음\n## 수정 요청\n없음')).toBe('PASS');
    expect(parseVerdict('## 판정\n**FAIL** — 널 체크 누락\n## 근거\n…')).toBe('FAIL');
    expect(parseVerdict('## 판정\n판정: pass\n')).toBe('PASS');
    expect(parseVerdict('결론만 말하면\nFAIL\n이유: …')).toBe('FAIL'); // 절 없이 단독 줄
    expect(parseVerdict('## 판정\n보류\n## 근거\n확인 불가')).toBe('UNKNOWN');
    expect(parseVerdict('')).toBe('UNKNOWN');
    expect(parseVerdict('검토했는데 문제를 발견하지 못했습니다.')).toBe('UNKNOWN'); // 단어 없음
  });

  test('판정 절에 단어가 없으면 다른 절의 PASS·FAIL 을 판정으로 읽지 않는다', () => {
    expect(parseVerdict('## 판정\n보류\n## 근거\nFAIL 로 볼 근거는 없음')).toBe('UNKNOWN');
    expect(parseVerdict('## 판정\n\n## 근거\nPASS')).toBe('PASS'); // 판정 절이 비면 전체에서 찾는다
    expect(parseVerdict('## 판정\r\nFAIL\r\n## 근거\r\n…')).toBe('FAIL');
    expect(parseVerdict(null)).toBe('UNKNOWN');
    expect(parseVerdict(undefined)).toBe('UNKNOWN');
    expect(parseVerdict('  \n ')).toBe('UNKNOWN');
  });
});

describe('빌드 명령 선택', () => {
  test('빌드 도구를 보고 정하고, 설정한 명령이 먼저다', () => {
    const v = svc('');
    expect(v.buildCommand(wt, 'grp/repo')).toBeNull();
    writeFileSync(join(wt, 'pom.xml'), '<project/>');
    const mvn = v.buildCommand(wt, 'grp/repo')!;
    expect(mvn.some((x) => x.endsWith('mvn') || x.endsWith('mvn.cmd'))).toBe(true); // Windows 는 cmd /c 가 앞에 붙는다
    expect(mvn.includes('-o') && mvn.includes('compile')).toBe(true);

    const c = svc('grp/other=echo x; repo=gradlew.bat test ;grp/repo=npm run lint');
    expect(c.configuredCommand('grp/repo')).toBe('npm run lint'); // 정확 일치가 끝부분 일치(repo=)보다 우선
    expect(c.buildCommand(wt, 'GRP/REPO')).toEqual(shellLine('npm run lint')); // Windows: cmd /c, 그 외: sh -c
    expect(svc('repo=gradlew.bat test').configuredCommand('grp/repo')).toBe('gradlew.bat test'); // 끝부분 일치
    expect(svc('x/y=cmd').configuredCommand('grp/repo')).toBeNull();
  });

  test('gradle 은 래퍼가 먼저고, 없으면 PATH 의 gradle', () => {
    const v = svc('');
    writeFileSync(join(wt, 'build.gradle.kts'), '');
    const args = ['--no-daemon', '-q', 'compileJava'];
    expect(v.buildCommand(wt, 'grp/repo')).toEqual(isWindows() ? ['cmd', '/c', 'gradle', ...args] : ['gradle', ...args]);
    // 다른 OS 의 래퍼는 쓰지 않는다
    writeFileSync(join(wt, isWindows() ? 'gradlew' : 'gradlew.bat'), '');
    expect(v.buildCommand(wt, 'grp/repo')).toEqual(isWindows() ? ['cmd', '/c', 'gradle', ...args] : ['gradle', ...args]);
    writeFileSync(join(wt, isWindows() ? 'gradlew.bat' : 'gradlew'), '');
    expect(v.buildCommand(wt, 'grp/repo')).toEqual(isWindows() ? ['cmd', '/c', 'gradlew.bat', ...args] : ['sh', 'gradlew', ...args]);
    // pom.xml 이 gradle 보다 먼저다
    writeFileSync(join(wt, 'pom.xml'), '<project/>');
    expect(v.buildCommand(wt, 'grp/repo')).toContain('mvn');
  });

  test('명령이 없는 항목·빈 설정·프로젝트 없음은 건너뛴다', () => {
    expect(svc('grp/repo= ;=x;잘못된 항목').configuredCommand('grp/repo')).toBeNull();
    expect(svc('  ').configuredCommand('grp/repo')).toBeNull();
    expect(svc('repo=make').configuredCommand(null)).toBeNull();
    expect(svc('repo=make;other/repo=cmake').configuredCommand('grp/repo')).toBe('make'); // 끝부분 일치는 먼저 나온 것
    expect(svc('repo=a=b').configuredCommand('grp/repo')).toBe('a=b'); // 첫 = 에서만 나눈다
  });

  test('프로젝트 설정의 검사 명령이 .env 보다 먼저다(빈 값이면 .env)', () => {
    const own = new Map([['grp/repo', 'npm test']]);
    const v = svc('grp/repo=npm run lint', {}, { projectCommand: (p) => own.get(p) ?? null });
    expect(v.configuredCommand('grp/repo')).toBe('npm test');
    expect(v.envCommand('grp/repo')).toBe('npm run lint');
    expect(v.buildCommand(wt, 'grp/repo')).toEqual(shellLine('npm test'));
    own.set('grp/repo', '  ');
    expect(v.configuredCommand('grp/repo')).toBe('npm run lint');
    expect(v.configuredCommand('grp/other')).toBeNull();
    expect(v.configuredCommand(null)).toBeNull();
  });

  test('설정 접근자', () => {
    const v = svc('', { enabled: false, maxRetries: 0 });
    expect(v.enabled()).toBe(false);
    expect(v.cfg().maxRetries).toBe(0);
    expect(svc('').enabled()).toBe(true);
  });
});

describe('보고서 글', () => {
  const checks: Check[] = [
    { name: 'JS 문법(node --check) 2개', ok: false, skipped: false, output: 'OK   a.js\nFAIL b.js\n    SyntaxError', elapsedMs: 2_999 },
    {
      name: 'JSP 컴파일 1개',
      ok: true,
      skipped: true,
      output: 'JSP 컴파일 검사는 제공하지 않아 건너뜀 — 리뷰어가 코드로 확인',
      elapsedMs: 0,
    },
    { name: '빌드: mvn -o', ok: true, skipped: false, output: 'done', elapsedMs: 61_000 },
  ];

  test('상태 표기와 걸린 시간, 실패·건너뜀만 출력을 들여써 붙인다', () => {
    expect(report(checks)).toBe(
      [
        '- [FAIL] JS 문법(node --check) 2개 (2s)',
        '    OK   a.js',
        '    FAIL b.js',
        '        SyntaxError',
        '- [SKIP] JSP 컴파일 1개',
        '    JSP 컴파일 검사는 제공하지 않아 건너뜀 — 리뷰어가 코드로 확인',
        '- [OK] 빌드: mvn -o (61s)',
      ].join('\n'),
    );
    expect(report([])).toBe('');
    // 출력이 빈 실패는 빈 줄이 남는다
    expect(
      report([
        { name: 'x', ok: false, skipped: false, output: ' ', elapsedMs: 10 },
        { name: 'y', ok: true, skipped: false, output: '', elapsedMs: 10 },
      ]),
    ).toBe('- [FAIL] x (0s)\n\n- [OK] y (0s)');
    // 출력의 줄바꿈이 \r\n 이어도 줄마다 들여쓴다
    expect(report([{ name: 'x', ok: false, skipped: false, output: 'a\r\nb\r\n', elapsedMs: 0 }])).toBe('- [FAIL] x (0s)\n    a\n    b');
  });

  test('건너뜀은 통과로 치고, 실패가 하나라도 있으면 통과가 아니다', () => {
    expect(checks.map(checkStatus)).toEqual(['FAIL', 'SKIP', 'OK']);
    expect(allOk(checks)).toBe(false);
    expect(allOk(checks.slice(1))).toBe(true);
    expect(allOk([])).toBe(true);
  });
});

describe('리뷰어 프롬프트', () => {
  const session = {
    projectPath: 'grp/repo',
    issueNumber: 12,
    issueTitle: '로그인 오류',
    designText: '## 원인\n널 체크 누락',
    changeSummary: '## 변경 요약\n널 체크 추가',
  };
  const tailText = [
    '',
    '검증 방법:',
    '1) diff 를 이슈·설계와 대조해 (a) 이슈의 원인이 실제로 제거됐는지 (b) 설계와 다른 변경이 섞였는지 (c) 널/예외/기존 동작 회귀 가능성을 확인.',
    '2) 필요한 파일은 Read/Grep 으로 직접 열어 보세요.',
    '3) 화면 동작은 코드로 판단하고 한계를 근거에 적으세요.',
    '4) 봇 검사에 FAIL 이 있으면 반드시 FAIL 입니다.',
    '',
    '출력은 다음 형식만(1200자 이내):',
    '## 판정',
    'PASS 또는 FAIL (한 단어)',
    '## 근거',
    '(확인한 것과 결과 3~6줄)',
    '## 수정 요청',
    "(FAIL 일 때만: 수정 세션이 바로 고칠 수 있게 파일·위치·무엇을 어떻게. PASS 면 '없음')",
  ].join('\n');

  test('이슈·설계·수정 보고·검사 결과·diff 를 차례로 싣는다', () => {
    const checks: Check[] = [
      {
        name: '빌드',
        ok: true,
        skipped: true,
        output: '빌드 명령을 정하지 못해 건너뜀(.env 의 ISSUE_VERIFY_COMMANDS 에 지정 가능)',
        elapsedMs: 0,
      },
    ];
    expect(svc('').reviewerPrompt(session, '로그인하면 500', 'diff --git a/x b/x', checks, 2)).toBe(
      [
        '다음 이슈를 고친 변경이 이슈를 실제로 해결하는지, 회귀 위험은 없는지 독립적으로 검증하세요(검증 2회차).',
        '',
        '## 이슈 grp/repo#12',
        '로그인 오류',
        '로그인하면 500',
        '',
        '## 승인된 설계안',
        '## 원인',
        '널 체크 누락',
        '',
        '## 수정 세션의 보고(검증 대상 — 그대로 믿지 말 것)',
        '## 변경 요약',
        '널 체크 추가',
        '',
        '## 봇이 직접 돌린 검사',
        '- [SKIP] 빌드',
        '    빌드 명령을 정하지 못해 건너뜀(.env 의 ISSUE_VERIFY_COMMANDS 에 지정 가능)',
        '',
        '## git diff',
        'diff --git a/x b/x',
        tailText,
      ].join('\n'),
    );
  });

  test('빈 것은 절을 빼거나 없다고 적고, 긴 글은 자른다', () => {
    const bare = { ...session, designText: ' ', changeSummary: null };
    expect(svc('').reviewerPrompt(bare, null, '  ', [], 1)).toBe(
      [
        '다음 이슈를 고친 변경이 이슈를 실제로 해결하는지, 회귀 위험은 없는지 독립적으로 검증하세요(검증 1회차).',
        '',
        '## 이슈 grp/repo#12',
        '로그인 오류',
        '',
        '## 봇이 직접 돌린 검사',
        '(없음)',
        '',
        '## git diff',
        '(변경 없음)',
        tailText,
      ].join('\n'),
    );

    const long = { ...session, designText: 'd'.repeat(4_001), changeSummary: 's'.repeat(3_001) };
    const prompt = svc('').reviewerPrompt(long, 'i'.repeat(4_001), 'x'.repeat(30_000), [], 1);
    expect(prompt).toContain(`로그인 오류\n${'i'.repeat(4_000)}\n… (생략)\n`);
    expect(prompt).toContain(`## 승인된 설계안\n${'d'.repeat(4_000)}\n… (생략)\n`);
    expect(prompt).toContain(`믿지 말 것)\n${'s'.repeat(3_000)}\n… (생략)\n`);
    expect(prompt).toContain(`## git diff\n${'x'.repeat(30_000)}\n`); // diff 는 부르는 쪽이 자른다
    // 상한에 딱 맞으면 자르지 않는다
    expect(svc('').reviewerPrompt({ ...session, designText: 'd'.repeat(4_000) }, null, null, [], 1)).not.toContain('… (생략)');
  });
});

describe('바뀐 파일에 따른 검사', () => {
  test('JSP 는 건너뜀으로 적고, 지워진 파일·라이브러리·min 파일은 보지 않는다', async () => {
    mkdirSync(join(wt, 'web/lib'), { recursive: true });
    writeFileSync(join(wt, 'web/a.jsp'), '<% %>');
    writeFileSync(join(wt, 'web/B.JSP'), '<% %>');
    writeFileSync(join(wt, 'web/lib/jquery.js'), 'garbage(((');
    writeFileSync(join(wt, 'web/vendor.min.js'), 'garbage(((');
    writeFileSync(join(wt, 'readme.md'), '# x');
    const changed = ['web/a.jsp', 'web/B.JSP', 'web/lib/jquery.js', 'web/vendor.min.js', 'gone.js', 'gone.jsp', 'readme.md', 'web'];
    const checks = await svc('').runChecks(wt, 'grp/repo', changed, () => false);
    expect(checks).toEqual([
      {
        name: 'JSP 컴파일 2개',
        ok: true,
        skipped: true,
        output: 'JSP 컴파일 검사는 제공하지 않아 건너뜀 — 리뷰어가 코드로 확인',
        elapsedMs: 0,
      },
      {
        name: '빌드',
        ok: true,
        skipped: true,
        output: '빌드 명령을 정하지 못해 건너뜀(설정 → 대상 프로젝트의 검사 명령 또는 .env 의 ISSUE_VERIFY_COMMANDS 에 지정 가능)',
        elapsedMs: 0,
      },
    ]);
    expect(allOk(checks)).toBe(true);
    expect(report(checks)).toBe(
      '- [SKIP] JSP 컴파일 2개\n    JSP 컴파일 검사는 제공하지 않아 건너뜀 — 리뷰어가 코드로 확인\n- [SKIP] 빌드\n    빌드 명령을 정하지 못해 건너뜀(설정 → 대상 프로젝트의 검사 명령 또는 .env 의 ISSUE_VERIFY_COMMANDS 에 지정 가능)',
    );
  });

  // node 가 없는 환경에서는 돌리지 않는다
  test.skipIf(Bun.which('node') === null)(
    '깨진 JS 를 잡고, 빌드 도구가 없으면 빌드를 건너뛴다',
    async () => {
      const dir = 'src/main/webapp/resources/js';
      mkdirSync(join(wt, dir), { recursive: true });
      writeFileSync(join(wt, dir, 'ok.js'), 'const a = 1;\n');
      writeFileSync(join(wt, dir, 'bad.js'), 'const a = ;\n');
      writeFileSync(join(wt, dir, 'vendor.min.js'), 'garbage((( '); // min 은 제외
      const checks = await svc('').runChecks(
        wt,
        'grp/repo',
        [`${dir}/ok.js`, `${dir}/bad.js`, `${dir}/vendor.min.js`, 'deleted.js'],
        () => false,
      );
      expect(checks.length).toBe(2);
      const js = checks[0]!;
      expect(js.name).toBe('JS 문법(node --check) 2개');
      expect(js.skipped).toBe(false);
      expect(js.ok).toBe(false);
      expect(js.output).toContain(`FAIL ${dir}/bad.js\n    `); // 실패한 파일 아래에 node 의 출력을 들여써 붙인다
      expect(js.output).toContain('SyntaxError');
      expect(js.output.startsWith(`OK   ${dir}/ok.js\n`)).toBe(true);
      expect(js.output).not.toContain('vendor.min.js');
      expect(checks[1]!.skipped).toBe(true); // 빌드 도구 없음 → SKIP
      expect(allOk(checks)).toBe(false);
      expect(report(checks)).toContain('[FAIL]');

      // 전부 멀쩡하면 통과
      const fine = await svc('').runChecks(wt, 'grp/repo', [`${dir}/ok.js`], () => false);
      expect(fine[0]).toMatchObject({ name: 'JS 문법(node --check) 1개', ok: true, skipped: false, output: `OK   ${dir}/ok.js` });
      expect(allOk(fine)).toBe(true);
    },
    60_000,
  );

  // PATH 를 비워 node 를 못 찾게 한다. Windows 는 환경변수 이름(Path)의 대소문자가 섞여 PATH 를 바꿔도 그대로 찾을 수 있어 뺀다
  test.skipIf(isWindows())('node 를 실행할 수 없으면 JS 검사를 통과가 아니라 건너뜀으로 적는다', async () => {
    writeFileSync(join(wt, 'a.js'), 'const a = 1;\n');
    const saved = process.env.PATH;
    process.env.PATH = wt;
    try {
      const checks = await svc('').runChecks(wt, 'grp/repo', ['a.js'], () => false);
      expect(checks[0]).toMatchObject({ name: 'JS 문법(node --check) 1개', ok: true, skipped: true });
      expect(checks[0]!.output).toStartWith('SKIP a.js\n    실행 불가(');
      expect(anyCheckPassed(checks)).toBe(false);
    } finally {
      restoreEnv('PATH', saved);
    }
  });

  test('실제로 돌아 통과한 검사가 있는지(건너뜀·실패는 세지 않는다)', () => {
    const check = (ok: boolean, skipped: boolean): Check => ({ name: 'x', ok, skipped, output: '', elapsedMs: 0 });
    expect(anyCheckPassed([])).toBe(false);
    expect(anyCheckPassed([check(true, true), check(true, true)])).toBe(false);
    expect(anyCheckPassed([check(false, false)])).toBe(false);
    expect(anyCheckPassed([check(true, true), check(true, false)])).toBe(true);
  });

  test('중단이 요청돼 있으면 아무 검사도 돌리지 않는다', async () => {
    writeFileSync(join(wt, 'pom.xml'), '<project/>');
    writeFileSync(join(wt, 'a.jsp'), '');
    writeFileSync(join(wt, 'a.js'), 'const a = ;');
    expect(await svc('').runChecks(wt, 'grp/repo', ['a.js', 'a.jsp'], () => true)).toEqual([]);
  });
});

describe('검사 명령 실행', () => {
  test('종료 코드 0 이면 통과, 표준 출력과 표준 오류를 함께 남긴다', async () => {
    const line = script('ok.js', 'console.log("out-line"); console.error("err-line");');
    let clock = 1_000;
    const c = await build(line, {}, { now: () => (clock += 1_500) });
    expect(c.name).toBe(`빌드: ${isWindows() ? line : `sh -c ${line}`}`); // Windows 의 cmd /c 는 이름에서 뺀다
    expect(c.ok).toBe(true);
    expect(c.skipped).toBe(false);
    expect(c.output.split('\n').sort()).toEqual(['err-line', 'out-line']);
    expect(c.elapsedMs).toBe(1_500);
    expect(report([c])).toBe(`- [OK] ${c.name} (1s)`);
  }, 30_000);

  test('종료 코드가 0 이 아니면 실패', async () => {
    const c = await build(script('fail.js', 'console.log("컴파일 오류: 가.java"); process.exit(3);'));
    expect(c).toMatchObject({ ok: false, skipped: false, output: '컴파일 오류: 가.java' });
    expect(allOk([c])).toBe(false);
    expect(report([c])).toContain(`- [FAIL] ${c.name} (`);
    expect(report([c]).endsWith('\n    컴파일 오류: 가.java')).toBe(true);
  }, 30_000);

  test('명시한 검사 명령만 돌린다(§2-3) — 없으면 null, 자동 감지는 치지 않는다', async () => {
    writeFileSync(join(wt, 'pom.xml'), '<project/>'); // 자동 감지 대상이 있어도
    expect(await svc('').runCommand(wt, 'grp/repo', () => false)).toBeNull();
    expect(await svc('grp/repo=x').runCommand(wt, null, () => false)).toBeNull();
    const line = script('check-fail.js', 'console.log("테스트 1건 실패"); process.exit(3);');
    const own = svc('', {}, { projectCommand: () => line });
    const c = (await own.runCommand(wt, 'grp/repo', () => false))!;
    expect(c).toMatchObject({ name: `검사 명령: ${line}`, ok: false, skipped: false, output: '테스트 1건 실패' });
    // .env 의 ISSUE_VERIFY_COMMANDS 도 명시한 명령이다
    const ok = (await svc(`grp/repo=${script('check-ok.js', '')}`).runCommand(wt, 'grp/repo', () => false))!;
    expect(ok).toMatchObject({ ok: true, skipped: false });
  }, 30_000);

  test('출력이 없으면 종료 코드를 적는다', async () => {
    expect((await build(script('quiet-fail.js', 'process.exit(3);'))).output).toBe('(출력 없음, exit 3)');
    expect(await build(script('quiet-ok.js', ''))).toMatchObject({ ok: true, output: '(출력 없음, exit 0)' });
  }, 30_000);

  test('출력은 마지막 60줄만 남기고 생략한 줄 수를 적는다', async () => {
    const c = await build(script('long.js', 'for (let i = 1; i <= 70; i++) console.log("line-" + i); process.exit(1);'));
    const lines = c.output.split('\n');
    expect(lines.length).toBe(61);
    expect(lines[0]).toBe('… (10줄 생략)');
    expect(lines[1]).toBe('line-11');
    expect(lines[60]).toBe('line-70');
    // 60줄이면 그대로
    const exact = await build(script('sixty.js', 'for (let i = 1; i <= 60; i++) console.log("line-" + i);'));
    expect(exact.output.split('\n').length).toBe(60);
    expect(exact.output.startsWith('line-1\n')).toBe(true);
  }, 30_000);

  test('자식에게 앱의 비밀 변수를 주지 않고 Gradle 데몬을 끈다', async () => {
    const saved = { token: process.env.GITHUB_TOKEN, gradle: process.env.GRADLE_OPTS };
    process.env.GITHUB_TOKEN = 'verify-test-fake-token'; // 시험용 가짜 값
    process.env.GRADLE_OPTS = '-Xmx64m';
    try {
      const c = await build(script('env.js', 'console.log(String(process.env.GRADLE_OPTS) + "|" + String(process.env.GITHUB_TOKEN));'));
      expect(c.output).toBe('-Xmx64m -Dorg.gradle.daemon=false|undefined');
      delete process.env.GRADLE_OPTS;
      expect((await build(script('env.js', 'console.log(String(process.env.GRADLE_OPTS));'))).output).toBe('-Dorg.gradle.daemon=false');
    } finally {
      restoreEnv('GITHUB_TOKEN', saved.token);
      restoreEnv('GRADLE_OPTS', saved.gradle);
    }
  }, 30_000);

  test('상한을 넘기면 명령을 죽이고 실패로 적는다', async () => {
    const started = Date.now();
    const c = await build(script('slow.js', TICKING), { commandTimeoutMs: 1_500 });
    expect(c).toMatchObject({ ok: false, skipped: false, output: '타임아웃(1s)' });
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(await ticksStopped()).toBe(true);
  }, 60_000);

  test('도는 동안 중단이 요청되면 명령을 죽이고 남은 검사를 돌리지 않는다', async () => {
    // 스크립트가 돌기 시작한 것(tick.txt)을 본 뒤에 중단을 알린다
    const started = Date.now();
    const c = await build(script('slow.js', TICKING), {}, { abortPollMs: 50 }, () => ticks() > 0);
    expect(c).toMatchObject({ ok: false, skipped: false, output: '인터럽트' });
    expect(Date.now() - started).toBeLessThan(40_000); // 명령의 상한(60초)을 기다리지 않는다
    expect(await ticksStopped()).toBe(true);
  }, 60_000);

  test('명령이 띄워 둔 프로세스가 출력 통로를 잡고 있어도 끝난다', async () => {
    writeFileSync(join(wt, 'hold.js'), 'require("fs").writeFileSync("hold.pid", String(process.pid)); setTimeout(() => {}, 20000);');
    const line = script(
      'spawner.js',
      'Bun.spawn([process.execPath, "--no-env-file", "hold.js"], { stdio: ["ignore", "inherit", "inherit"] }).unref(); console.log("started");',
    );
    try {
      const started = Date.now();
      const c = await build(line);
      expect(c).toMatchObject({ ok: true, output: 'started' });
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      // 남은 프로세스가 임시 폴더를 잡고 있지 않게(Windows)
      const pidFile = join(wt, 'hold.pid');
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
        } catch {
          // 이미 끝났다
        }
      }
    }
  }, 30_000);

  // Windows 는 cmd 를 거치므로 도구가 없으면 cmd 가 실패(종료 코드 1)로 알린다
  test.skipIf(isWindows())(
    '명령을 찾지 못하면 건너뜀으로 적는다',
    async () => {
      writeFileSync(join(wt, 'pom.xml'), '<project/>');
      const saved = process.env.PATH;
      process.env.PATH = join(wt, 'no-tools');
      try {
        const checks = await svc('').runChecks(wt, 'grp/repo', [], () => false);
        expect(checks.length).toBe(1);
        const c = checks[0]!;
        expect(c.name).toBe('빌드: mvn -o -q -B -DskipTests -Dmaven.test.skip=true compile');
        expect(c.ok).toBe(true);
        expect(c.skipped).toBe(true);
        expect(c.output.startsWith('실행 불가(')).toBe(true);
        expect(c.output.endsWith(') — 건너뜀')).toBe(true);
        expect(report(checks)).toBe(`- [SKIP] ${c.name}\n    ${c.output}`);
      } finally {
        restoreEnv('PATH', saved);
      }
    },
    30_000,
  );
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}
