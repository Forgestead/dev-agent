import { describe, expect, test } from 'bun:test';

import { isCapped, parseFindings, relativeFile } from '../src/agent/claude/review-parse.ts';

/**
 * 리뷰 원문 풀기. 예시 글은 Claude Code 2.1.337 의 `/code-review` 가 실제로 낸 것이다(임시 폴더 경로만 바꿨다).
 */

const CWD = '/tmp/review-fixture/work';
/** macOS: 작업트리를 `/var/…` 로 줬는데 Claude Code 는 링크를 푼 `/private/var/…` 로 적는다. */
const ROOTS = ['/var/folders/x/T/probe/work', '/private/var/folders/x/T/probe/work'];

const LOW =
  'stats.js:17 — important — `mean` loops with `i <= xs.length`, so it reads one past the end (`xs[xs.length]` is `undefined`). `s += undefined` turns the sum into `NaN`, so `mean` returns `NaN` for every input, including non-empty arrays. Fix: change the condition to `i < xs.length`. Also check that the existing `sum` in the same file uses `<`, and add a non-empty-array case to the tests.';

const MEDIUM = [
  '```json',
  '[',
  '  {',
  '    "file": "/private/var/folders/x/T/probe/work/stats.js",',
  '    "line": 10,',
  '    "summary": "mean() returns NaN for every non-empty array because the loop bound is `i <= xs.length`. Fix: change the condition to `i < xs.length`.",',
  '    "failure_scenario": "mean([1, 2, 3]) → s becomes 1+2+3+NaN = NaN, then NaN / 3 → NaN (expected 2).",',
  '    "severity": "important"',
  '  },',
  '  {',
  '    "file": "/private/var/folders/x/T/probe/work/stats.js",',
  '    "line": 8,',
  '    "summary": "mean() has no argument check, which breaks the repo rule in CLAUDE.md: \\"Every exported function in `stats.js` must throw `TypeError`.\\"",',
  '    "failure_scenario": "mean(5) → NaN instead of a TypeError.",',
  '    "severity": "nit"',
  '  }',
  ']',
  '```',
].join('\n');

describe('low: 줄 형식', () => {
  test('`경로:줄 — 심각도 — 설명` 한 줄이 지적 하나다', () => {
    expect(parseFindings(LOW, CWD)).toEqual([
      { file: 'stats.js', line: 17, severity: 'important', summary: LOW.slice(LOW.indexOf('`mean`')), scenario: null },
    ]);
  });

  test('여러 줄·세 심각도·설명 안의 줄표', () => {
    const raw = [
      'src/a.ts:3 — important — 조건이 뒤집혔다 — `a < b` 여야 한다. Fix: 부등호를 바꾼다',
      'src/dir-name/b.ts:120 — pre_existing — 원래 있던 누락',
      'c.go:7 — nit — 아무도 다치지 않는 버그',
    ].join('\n');
    expect(parseFindings(raw, CWD)).toEqual([
      {
        file: 'src/a.ts',
        line: 3,
        severity: 'important',
        summary: '조건이 뒤집혔다 — `a < b` 여야 한다. Fix: 부등호를 바꾼다',
        scenario: null,
      },
      { file: 'src/dir-name/b.ts', line: 120, severity: 'pre_existing', summary: '원래 있던 누락', scenario: null },
      { file: 'c.go', line: 7, severity: 'nit', summary: '아무도 다치지 않는 버그', scenario: null },
    ]);
  });

  test('지적이 없으면 `(none)` → 빈 목록', () => {
    expect(parseFindings('(none)', CWD)).toEqual([]);
    expect(parseFindings('  (none)\n', CWD)).toEqual([]);
    expect(parseFindings('`(none)`', CWD)).toEqual([]);
  });

  test('글머리·백틱·줄 범위·짧은 줄표도 읽는다', () => {
    expect(parseFindings('- `src/a.ts:10-14` - important - 범위로 적은 줄', CWD)).toEqual([
      { file: 'src/a.ts', line: 10, severity: 'important', summary: '범위로 적은 줄', scenario: null },
    ]);
    expect(parseFindings('1. src/a.ts:10:3 – nit – 줄:열', CWD)?.[0]).toMatchObject({ file: 'src/a.ts', line: 10, severity: 'nit' });
    // 줄 번호가 없는 지적
    expect(parseFindings('README.md — nit — 줄 번호 없음', CWD)).toEqual([
      { file: 'README.md', line: null, severity: 'nit', summary: '줄 번호 없음', scenario: null },
    ]);
  });

  test('앞뒤 산문은 버리고 지적 줄만 읽는다', () => {
    const raw = `Here is the review.\n\n${LOW}\n\nThat is all.`;
    expect(parseFindings(raw, CWD)).toHaveLength(1);
  });

  test('지적으로 보이는 줄을 하나라도 풀지 못하면 전체를 못 읽은 것이다(조용히 버리지 않는다)', () => {
    const raw = `${LOW}\nsrc/b.ts:9 — critical — 모르는 심각도`;
    expect(parseFindings(raw, CWD)).toBeNull();
    expect(parseFindings('src/b.ts:9 important 구분 기호 없음', CWD)).toBeNull();
  });

  test('모르는 형식·빈 글은 null', () => {
    expect(parseFindings('', CWD)).toBeNull();
    expect(parseFindings('   \n ', CWD)).toBeNull();
    expect(parseFindings(null, CWD)).toBeNull();
    expect(parseFindings('The code-review skill did not run: the Skill tool is disabled for this session.', CWD)).toBeNull();
    // CLI 가 사람용으로 바꾼 목록(슬래시 명령으로 불렀을 때의 모양)은 받지 않는다
    expect(
      parseFindings('2 findings (1 🟣 Pre-existing, 1 🟡 Nit):\n\n1. 🟣 Pre-existing `stats.js:4`: sum() returns NaN', CWD),
    ).toBeNull();
  });
});

describe('medium·내장·규칙: JSON 배열', () => {
  test('```json 블록, 절대 경로는 작업트리 기준 상대 경로로', () => {
    expect(parseFindings(MEDIUM, ROOTS)).toEqual([
      {
        file: 'stats.js',
        line: 10,
        severity: 'important',
        summary:
          'mean() returns NaN for every non-empty array because the loop bound is `i <= xs.length`. Fix: change the condition to `i < xs.length`.',
        scenario: 'mean([1, 2, 3]) → s becomes 1+2+3+NaN = NaN, then NaN / 3 → NaN (expected 2).',
      },
      {
        file: 'stats.js',
        line: 8,
        severity: 'nit',
        summary:
          'mean() has no argument check, which breaks the repo rule in CLAUDE.md: "Every exported function in `stats.js` must throw `TypeError`."',
        scenario: 'mean(5) → NaN instead of a TypeError.',
      },
    ]);
  });

  test('JSON 앞의 산문 한 단락은 버린다(산문 안의 대괄호·경로에 걸리지 않는다)', () => {
    const raw = `I could not run the required \`git diff origin/HEAD...HEAD\` [denied]. The rules are in \`/private/var/folders/x/T/probe/work/CLAUDE.md\`.\n\n${MEDIUM}`;
    expect(parseFindings(raw, ROOTS)).toHaveLength(2);
  });

  test('지적이 없으면 `[]` → 빈 목록', () => {
    expect(parseFindings('[]', CWD)).toEqual([]);
    expect(parseFindings('```json\n[]\n```', CWD)).toEqual([]);
    expect(parseFindings('변경을 살펴봤지만 문제를 찾지 못했습니다.\n\n[]\n', CWD)).toEqual([]);
  });

  test('산문 안의 빈 배열은 답이 아니다', () => {
    expect(parseFindings('`xs = []` 로 두면 mean 이 NaN 을 돌려줍니다.', CWD)).toBeNull();
    expect(parseFindings('mean([1, 2, 3]) 이 NaN 입니다.', CWD)).toBeNull();
  });

  test('울타리 없는 맨 배열·언어 이름 없는 울타리', () => {
    const bare = '[{"file":"a.ts","line":"12","summary":"s","severity":"NIT","scenario":"x"}]';
    expect(parseFindings(bare, CWD)).toEqual([{ file: 'a.ts', line: 12, severity: 'nit', summary: 's', scenario: 'x' }]);
    expect(parseFindings(`결과:\n\`\`\`\n${bare}\n\`\`\`\n끝`, CWD)).toHaveLength(1);
    expect(parseFindings(`결과: ${bare} 입니다`, CWD)).toHaveLength(1);
  });

  test('줄·시나리오가 없거나 이상하면 null 로 둔다', () => {
    const raw = JSON.stringify([
      { file: 'a.ts', line: null, summary: 's1', severity: 'important' },
      { file: 'b.ts', line: 0, summary: 's2', severity: 'pre-existing', failure_scenario: '  ' },
      { file: 'c.ts', line: 3.5, summary: 's3', severity: 'nit', failure_scenario: 42 },
    ]);
    expect(parseFindings(raw, CWD)).toEqual([
      { file: 'a.ts', line: null, severity: 'important', summary: 's1', scenario: null },
      { file: 'b.ts', line: null, severity: 'pre_existing', summary: 's2', scenario: null },
      { file: 'c.ts', line: null, severity: 'nit', summary: 's3', scenario: null },
    ]);
  });

  test('`file` 칸에 줄까지 적은 것은 경로와 줄로 나눠 담는다(그대로 두면 부르는 쪽이 범위 밖 파일로 읽는다)', () => {
    const item = (file: string, line: unknown = null): string => JSON.stringify([{ file, line, summary: 's', severity: 'important' }]);
    const found = (file: string, line: number | null) => [{ file, line, severity: 'important' as const, summary: 's', scenario: null }];
    expect(parseFindings(item('stats.js:10'), CWD)).toEqual(found('stats.js', 10));
    expect(parseFindings(item('src/a.ts:10-14'), CWD)).toEqual(found('src/a.ts', 10));
    expect(parseFindings(item('`./src/a.ts:7`'), CWD)).toEqual(found('src/a.ts', 7));
    // 절대 경로에 붙은 줄도 떼고 작업트리 기준으로
    expect(parseFindings(item('/private/var/folders/x/T/probe/work/stats.js:10'), ROOTS)).toEqual(found('stats.js', 10));
    expect(parseFindings(item('C:\\work\\repo\\src\\a.ts:3'), ['C:\\work\\repo'])).toEqual(found('src/a.ts', 3));
    // `line` 칸이 있으면 그 값이 먼저다(경로에 붙은 줄은 떼기만 한다)
    expect(parseFindings(item('stats.js:10', 12), CWD)).toEqual(found('stats.js', 12));
    // 줄만 있고 경로가 없으면 못 읽은 것
    expect(parseFindings(item(':10'), CWD)).toBeNull();
    // diff 머리의 `a/`·`b/`, 저장소 기준의 `/` 는 여기서 떼지 않는다(범위 목록과 맞추는 것은 부르는 쪽)
    expect(parseFindings(item('b/stats.js', 3), CWD)).toEqual(found('b/stats.js', 3));
    expect(parseFindings(item('/stats.js', 3), CWD)).toEqual(found('/stats.js', 3));
  });

  test('항목 하나라도 읽지 못하면 전체가 null(파일·요약·심각도는 꼭 있어야 한다)', () => {
    const good = { file: 'a.ts', line: 1, summary: 's', severity: 'important' };
    for (const bad of [
      { ...good, severity: 'critical' },
      { ...good, severity: undefined },
      { ...good, file: '' },
      { ...good, file: 3 },
      { ...good, summary: ' ' },
      'not an object',
      null,
    ]) {
      expect(parseFindings(JSON.stringify([good, bad]), CWD)).toBeNull();
    }
    expect(parseFindings('```json\n[{"file": "a.ts", "line": 1,\n```', CWD)).toBeNull();
    expect(parseFindings('```json\n{"file": "a.ts"}\n```', CWD)).toBeNull();
  });

  test('아주 긴 글은 읽지 않는다', () => {
    expect(parseFindings(`[]\n${'x'.repeat(400_001)}`, CWD)).toBeNull();
  });

  test('대괄호가 많은 긴 산문도 금방 끝난다', () => {
    const started = Date.now();
    expect(parseFindings('[ '.repeat(50_000), CWD)).toBeNull();
    expect(parseFindings('a[b] '.repeat(50_000), CWD)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('경로', () => {
  test('작업트리의 두 표기 어느 쪽으로 와도 상대 경로가 된다', () => {
    expect(relativeFile('/private/var/folders/x/T/probe/work/src/a.ts', ROOTS)).toBe('src/a.ts');
    expect(relativeFile('/var/folders/x/T/probe/work/src/a.ts', ROOTS)).toBe('src/a.ts');
  });

  test('작업트리 밖의 절대 경로는 받은 그대로(부르는 쪽이 범위 밖으로 친다)', () => {
    expect(relativeFile('/etc/passwd', ROOTS)).toBe('/etc/passwd');
    // 이름만 비슷한 옆 폴더
    expect(relativeFile('/var/folders/x/T/probe/work-other/a.ts', ROOTS)).toBe('/var/folders/x/T/probe/work-other/a.ts');
    // 작업트리 자신·위로 올라가는 경로
    expect(relativeFile('/var/folders/x/T/probe/work', ROOTS)).toBe('/var/folders/x/T/probe/work');
    expect(relativeFile('/var/folders/x/T/probe/work/../secret.txt', ROOTS)).toBe('/var/folders/x/T/probe/work/../secret.txt');
  });

  test('상대 경로는 `/` 구분으로, 앞의 `./` 를 뗀다', () => {
    expect(relativeFile('./src/a.ts', ROOTS)).toBe('src/a.ts');
    expect(relativeFile('src\\dir\\a.ts', ROOTS)).toBe('src/dir/a.ts');
    expect(relativeFile(' `src/a.ts` ', ROOTS)).toBe('src/a.ts');
  });

  test('Windows 경로: 역슬래시·드라이브 글자의 대소문자', () => {
    const roots = ['C:\\work\\repo__wt\\issue-1'];
    expect(relativeFile('C:\\work\\repo__wt\\issue-1\\src\\A.ts', roots)).toBe('src/A.ts');
    expect(relativeFile('c:/work/repo__wt/issue-1/src/A.ts', roots)).toBe('src/A.ts');
    expect(relativeFile('D:\\other\\a.ts', roots)).toBe('D:\\other\\a.ts');
  });
});

describe('출력 상한', () => {
  test('/code-review 는 low 4건·medium 10건, 내장·규칙 차례는 10건', () => {
    expect(isCapped(3, 'code-review', 'low')).toBe(false);
    expect(isCapped(4, 'code-review', 'low')).toBe(true);
    expect(isCapped(9, 'code-review', 'medium')).toBe(false);
    expect(isCapped(10, 'code-review', 'medium')).toBe(true);
    expect(isCapped(4, 'builtin', 'low')).toBe(false);
    expect(isCapped(10, 'builtin', 'low')).toBe(true);
    expect(isCapped(10, 'rules', 'medium')).toBe(true);
    expect(isCapped(0, 'rules', 'low')).toBe(false);
  });
});
