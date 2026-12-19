import { describe, expect, test } from 'bun:test';

import type { ReviewFinding, ReviewPass } from '../src/agent/coding-agent.ts';
import type { PrReviewFindingView } from '../src/api/agent.ts';
import {
  COMMENT_MAX,
  judgeReview,
  markDisposition,
  repeatsRebutted,
  reviewCommentBody,
  sameFinding,
  summaryOverlap,
} from '../src/issue/review.ts';

/** PR 리뷰의 순수 함수: 판정(`judgeReview`) · 같은 지적 판별(`sameFinding`) · PR 코멘트 글. */

const finding = (over: Partial<ReviewFinding> = {}): ReviewFinding => ({
  file: 'src/stats.js',
  line: 10,
  severity: 'important',
  summary: 'mean 이 배열 끝을 하나 넘겨 읽는다',
  scenario: 'mean([1,2,3]) 이 NaN',
  ...over,
});

const pass = (over: Partial<ReviewPass> = {}): ReviewPass => ({
  engine: 'code-review',
  ran: true,
  why: null,
  raw: 'src/stats.js:10 — important — mean 이 배열 끝을 하나 넘겨 읽는다',
  findings: [finding()],
  capped: false,
  denials: 0,
  toolErrors: 0,
  ...over,
});

const RANGE = ['src/stats.js', 'src/util.js'];

describe('리뷰 판정(judgeReview)', () => {
  test('범위 안 important 가 있으면 fail, 없으면 pass — nit·pre_existing 은 세지 않는다', () => {
    const fail = judgeReview([pass()], RANGE);
    expect(fail).toMatchObject({ verdict: 'fail', engine: 'code-review', ranOk: true, why: null, important: 1 });
    expect(fail.findings).toEqual([
      {
        source: 'code-review',
        file: 'src/stats.js',
        line: 10,
        severity: 'important',
        summary: 'mean 이 배열 끝을 하나 넘겨 읽는다',
        scenario: 'mean([1,2,3]) 이 NaN',
        inRange: true,
        disposition: null,
      },
    ]);
    const ok = judgeReview(
      [pass({ findings: [finding({ severity: 'nit' }), finding({ severity: 'pre_existing', file: 'src/util.js' })] })],
      RANGE,
    );
    expect(ok).toMatchObject({ verdict: 'pass', important: 0, why: null });
    expect(judgeReview([pass({ findings: [], raw: '(none)' })], RANGE)).toMatchObject({ verdict: 'pass', findings: [], raw: '(none)' });
  });

  test('범위 밖 파일의 지적은 세지 않는다 — 덧붙임에 건수를 남긴다', () => {
    const j = judgeReview(
      [pass({ findings: [finding({ file: 'src/median.js' }), finding({ file: '/Users/me/.claude/CLAUDE.md', severity: 'nit' })] })],
      RANGE,
    );
    expect(j).toMatchObject({ verdict: 'pass', important: 0, why: '범위 밖 지적 2건(세지 않음)' });
    expect(j.findings.map((f) => f.inRange)).toEqual([false, false]);
    // 범위 안 important 가 함께 있으면 그것만 센다
    expect(judgeReview([pass({ findings: [finding(), finding({ file: 'src/median.js' })] })], RANGE)).toMatchObject({
      verdict: 'fail',
      important: 1,
    });
  });

  test('경로는 `./`·`\\` 를 맞춰 견준다', () => {
    const j = judgeReview([pass({ findings: [finding({ file: './src/stats.js' }), finding({ file: 'src\\util.js' })] })], RANGE);
    expect(j.findings.map((f) => [f.file, f.inRange])).toEqual([
      ['src/stats.js', true],
      ['src/util.js', true],
    ]);
    expect(j.important).toBe(2);
  });

  test('diff 머리의 `a/`·`b/` 나 앞의 `/` 가 붙은 경로도 범위 파일과 맞으면 그 파일의 지적으로 센다 — 범위 밖으로 빠져 통과가 되지 않는다', () => {
    const range = ['stats.js', 'src/util.js'];
    for (const file of ['b/stats.js', 'a/stats.js', '/stats.js', '/b/stats.js', './b/stats.js', 'b/src/util.js', '/src/util.js']) {
      const j = judgeReview([pass({ findings: [finding({ file })] })], range);
      expect([file, j.verdict, j.important, j.why]).toEqual([file, 'fail', 1, null]);
      expect(j.findings[0]).toMatchObject({ file: file.includes('util') ? 'src/util.js' : 'stats.js', inRange: true });
    }
    // 그대로 맞는 것이 먼저다 — `b/` 폴더의 파일이 범위에 있으면 그 파일
    expect(judgeReview([pass({ findings: [finding({ file: 'b/stats.js' })] })], ['stats.js', 'b/stats.js']).findings[0]).toMatchObject({
      file: 'b/stats.js',
      inRange: true,
    });
    // 벗겨도 범위에 없으면 범위 밖 그대로(경로도 그대로 적는다)
    const out = judgeReview(
      [pass({ findings: [finding({ file: 'b/median.js' }), finding({ file: '/etc/hosts' }), finding({ file: 'c/stats.js' })] })],
      range,
    );
    expect(out).toMatchObject({ verdict: 'pass', important: 0, why: '범위 밖 지적 3건(세지 않음)' });
    expect(out.findings.map((f) => f.file)).toEqual(['b/median.js', '/etc/hosts', 'c/stats.js']);
  });

  test('주 차례가 온전하지 않으면 판정 없음 — 까닭을 그대로 싣는다', () => {
    expect(judgeReview([pass({ ran: false, why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다', findings: null })], RANGE)).toMatchObject({
      verdict: 'none',
      ranOk: false,
      why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다',
    });
    // 돌기는 했는데 원문을 읽지 못함
    expect(judgeReview([pass({ findings: null, raw: '횡설수설' })], RANGE)).toMatchObject({
      verdict: 'none',
      ranOk: false,
      why: '리뷰 결과를 읽지 못했습니다',
      raw: '횡설수설',
    });
    // ran=false 인데 지적이 실려 와도 통과·실패로 읽지 않는다
    expect(judgeReview([pass({ ran: false, why: null, findings: [] })], RANGE)).toMatchObject({ verdict: 'none', ranOk: false });
    expect(judgeReview([], RANGE)).toMatchObject({
      verdict: 'none',
      ranOk: false,
      why: '리뷰 결과가 없습니다',
      engine: 'code-review',
      raw: null,
    });
  });

  test('규칙 차례: 지적을 함께 세고, 온전하지 않거나 빠졌으면 판정 없음', () => {
    const rules = pass({ engine: 'rules', raw: '[]', findings: [finding({ file: 'src/util.js', summary: '규칙 위반: 로그에 토큰' })] });
    const j = judgeReview([pass({ engine: 'builtin', findings: [] }), rules], RANGE, { rulesExpected: true });
    expect(j).toMatchObject({ verdict: 'fail', engine: 'builtin', important: 1 });
    expect(j.findings[0]).toMatchObject({ source: 'rules', file: 'src/util.js' });
    expect(j.raw).toBe('src/stats.js:10 — important — mean 이 배열 끝을 하나 넘겨 읽는다\n\n--- rules ---\n[]');
    expect(
      judgeReview([pass({ findings: [] }), pass({ engine: 'rules', ran: false, why: '시간 초과', findings: null })], RANGE),
    ).toMatchObject({
      verdict: 'none',
      ranOk: false,
      why: '규칙 검토가 온전하지 않음: 시간 초과',
    });
    // 규칙을 줬는데 규칙 차례가 돌아오지 않았다
    expect(judgeReview([pass({ findings: [] })], RANGE, { rulesExpected: true })).toMatchObject({
      verdict: 'none',
      why: '규칙 검토가 온전하지 않음',
    });
    // 규칙이 없으면 주 차례만으로 판정한다
    expect(judgeReview([pass({ findings: [] })], RANGE, { rulesExpected: false })).toMatchObject({ verdict: 'pass' });
  });

  test('범위 밖 지적이 출력 상한을 채웠으면 판정 없음 — 범위 안 지적이 밀려났을 수 있다(P15)', () => {
    const outside = [1, 2, 3, 4].map((n) => finding({ file: `lib/other${n}.js` }));
    expect(judgeReview([pass({ findings: outside, capped: true })], RANGE)).toMatchObject({
      verdict: 'none',
      ranOk: true,
      why: '범위 밖 지적 4건이 출력 상한을 채움 — 범위 안 지적이 밀려났을 수 있음',
    });
    // 상한에 닿았어도 모두 범위 안이면 그대로 판정한다
    expect(
      judgeReview(
        [pass({ findings: [finding(), finding({ line: 30 }), finding({ line: 50 }), finding({ line: 70 })], capped: true })],
        RANGE,
      ),
    ).toMatchObject({ verdict: 'fail', important: 4 });
    // 범위 밖이 있어도 상한에 닿지 않았으면 세지 않을 뿐이다
    expect(judgeReview([pass({ findings: outside.slice(0, 2) })], RANGE)).toMatchObject({ verdict: 'pass' });
    // 규칙 차례가 상한에 닿았을 때는 그 차례의 범위 밖 지적만 본다
    const rules = pass({ engine: 'rules', findings: [finding({ file: 'src/util.js', severity: 'nit' })], capped: true });
    expect(judgeReview([pass({ findings: outside.slice(0, 1) }), rules], RANGE, { rulesExpected: true })).toMatchObject({
      verdict: 'pass',
    });
  });

  test('터무니없이 많거나 긴 결과는 잘라 받는다(기록·세션 상세가 커지지 않게)', () => {
    const many = Array.from({ length: 80 }, (_, n) => finding({ line: n, summary: 's'.repeat(5000), scenario: 'c'.repeat(5000) }));
    const j = judgeReview([pass({ findings: many, raw: 'r'.repeat(300_000) })], RANGE);
    expect(j.findings).toHaveLength(50);
    expect(j.important).toBe(50);
    expect(j.findings[0]!.summary).toHaveLength(4001);
    expect(j.findings[0]!.scenario).toHaveLength(4001);
    expect(j.raw).toHaveLength(200_001);
  });

  test('권한 거부·도구 오류는 판정을 무르지 않고 덧붙임에만 남는다(둘을 따로 적는다)', () => {
    expect(judgeReview([pass({ findings: [], denials: 1 })], RANGE)).toMatchObject({ verdict: 'pass', ranOk: true, why: '권한 거부 1건' });
    expect(judgeReview([pass({ findings: [], toolErrors: 1 })], RANGE)).toMatchObject({
      verdict: 'pass',
      ranOk: true,
      why: '도구 오류 1건',
    });
    expect(judgeReview([pass({ findings: [finding({ file: 'x.js' })], denials: 2, toolErrors: 1 })], RANGE).why).toBe(
      '범위 밖 지적 1건(세지 않음) · 권한 거부 2건 · 도구 오류 1건',
    );
  });
});

// 실측(0절): 같은 버그(`mean` 의 `i <= xs.length`)를 서로 다른 실행이 적은 요약
const LOW_A =
  '`mean` loops with `i <= xs.length`, so it reads one past the end (`xs[xs.length]` is `undefined`). `s += undefined` turns the sum into `NaN`, so `mean` returns `NaN` for every input, including non-empty arrays. Fix: change the condition to `i < xs.length`. Also check that the existing `sum` in the same file uses `<`, and add a non-empty-array case to the tests.';
const LOW_B =
  '`mean` loops with `i <= xs.length`, so it reads `xs[xs.length]` (undefined) and adds it to `s`, making the sum NaN. Every call returns NaN, including for an empty array. Fix: change the condition to `i < xs.length`.';
const MEDIUM =
  'mean() returns NaN for every non-empty array because the loop bound is `i <= xs.length`, so it reads `xs[xs.length]` (undefined) on the last pass and adds NaN to the sum. It is the only place in the diff where this happens, and it only shows up once `mean` is called. Fix: change the condition to `i < xs.length`, or write `return sum(xs) / xs.length` after the guard.';
const OTHER =
  'mean() has no argument check, which breaks the repo rule in CLAUDE.md: "Every exported function in `stats.js` must throw `TypeError` when given a non-array argument. Never return `NaN` or `undefined` for bad input."';

describe('같은 지적 판별(sameFinding)', () => {
  test('같은 파일 + 가까운 줄이면 요약이 달라도 같다', () => {
    expect(sameFinding({ file: 'stats.js', line: 17, summary: LOW_A }, { file: 'stats.js', line: 19, summary: '전혀 다른 글' })).toBe(true);
    expect(sameFinding({ file: 'stats.js', line: 10, summary: 'a' }, { file: 'stats.js', line: 15, summary: 'b' })).toBe(true);
    expect(sameFinding({ file: 'stats.js', line: 10, summary: 'a' }, { file: 'stats.js', line: 16, summary: 'b' })).toBe(false);
  });

  test('줄이 멀거나 없어도 요약이 겹치면 같다 — 실측 요약 쌍', () => {
    expect(summaryOverlap(LOW_A, LOW_B)).toBeGreaterThanOrEqual(0.4);
    expect(sameFinding({ file: 'stats.js', line: 17, summary: LOW_A }, { file: 'stats.js', line: 60, summary: LOW_B })).toBe(true);
    expect(sameFinding({ file: 'stats.js', line: null, summary: LOW_A }, { file: 'stats.js', line: 19, summary: LOW_B })).toBe(true);
    // 같은 파일의 다른 지적(인자 확인 누락)은 줄이 멀면 다른 지적이다
    expect(summaryOverlap(LOW_A, OTHER)).toBeLessThan(0.4);
    expect(sameFinding({ file: 'stats.js', line: 60, summary: LOW_A }, { file: 'stats.js', line: 8, summary: OTHER })).toBe(false);
  });

  test('low 와 medium 이 적은 같은 버그: 요약만으로는 문턱에 못 미칠 수 있다 — 줄이 가까우면 같다고 본다', () => {
    const overlap = summaryOverlap(LOW_B, MEDIUM);
    expect(overlap).toBeGreaterThan(0.2);
    expect(sameFinding({ file: 'stats.js', line: 12, summary: LOW_B }, { file: 'stats.js', line: 10, summary: MEDIUM })).toBe(true);
  });

  test('다른 파일이면 요약이 같아도 다르다, 경로 표기는 맞춰 본다', () => {
    expect(sameFinding({ file: 'stats.js', line: 10, summary: LOW_A }, { file: 'median.js', line: 10, summary: LOW_A })).toBe(false);
    expect(sameFinding({ file: './src/a.js', line: 3, summary: 'x' }, { file: 'src\\a.js', line: 4, summary: 'y' })).toBe(true);
    expect(summaryOverlap('', 'abc def')).toBe(0);
    expect(summaryOverlap('널 확인 추가', '널 확인 추가')).toBe(1);
  });
});

const view = (over: Partial<PrReviewFindingView> = {}): PrReviewFindingView => ({
  source: 'code-review',
  file: 'src/stats.js',
  line: 10,
  severity: 'important',
  summary: 'mean 이 배열 끝을 하나 넘겨 읽는다',
  scenario: null,
  inRange: true,
  disposition: null,
  ...over,
});

describe('반박한 지적의 반복 · 처리 적기', () => {
  test('앞에서 반박한 지적과 같은 범위 안 important 가 있을 때만 반복이다', () => {
    const rebutted = [view({ disposition: 'rebutted' })];
    expect(repeatsRebutted([view({ line: 12 })], rebutted)).toBe(true);
    // 고쳐서 넘긴 지적(fix)이 또 나온 것은 반복으로 보지 않는다(상한이 끊는다)
    expect(repeatsRebutted([view()], [view({ disposition: 'fix' })])).toBe(false);
    expect(repeatsRebutted([view()], [view()])).toBe(false);
    // 이번 것이 nit 이거나 범위 밖이면 수정으로 가지 않으니 견주지 않는다
    expect(repeatsRebutted([view({ severity: 'nit' })], rebutted)).toBe(false);
    expect(repeatsRebutted([view({ inRange: false })], rebutted)).toBe(false);
    expect(repeatsRebutted([view({ file: 'src/other.js' })], rebutted)).toBe(false);
  });

  test('처리는 범위 안 important 에만 적는다', () => {
    const marked = markDisposition([view(), view({ severity: 'nit' }), view({ inRange: false })], 'rebutted');
    expect(marked.map((f) => f.disposition)).toEqual(['rebutted', null, null]);
    expect(markDisposition([view({ disposition: 'rebutted' })], 'fix')[0]!.disposition).toBe('fix');
  });
});

describe('PR 리뷰 코멘트', () => {
  const base = {
    round: 2,
    headSha: 'abc1234'.padEnd(40, '0'),
    engine: 'code-review' as const,
    level: 'low',
    agentName: 'dev-agent',
    roots: ['/Users/me', '/Users/me/work/acme__shop__wt/issue-1'],
  };

  test('머리·판정·표 — 요약은 첫 문장만, 시나리오·원문은 싣지 않는다', () => {
    const body = reviewCommentBody({
      ...base,
      verdict: 'fail',
      why: null,
      findings: [
        view({
          summary: 'mean 이 배열 끝을 하나 넘겨 읽는다. 조건을 i < xs.length 로 바꾸세요.',
          scenario: 'mean([1,2,3]) 이 NaN — 비밀 시나리오',
        }),
        view({ severity: 'nit', file: 'src/util.js', line: null, summary: '이름이 모호하다' }),
      ],
    });
    expect(body.split('\n')[0]).toBe('🤖 **Dev Agent 리뷰 2회차** · `abc1234` · code-review/low');
    expect(body).toContain('**판정: 지적 1건**');
    expect(body).toContain('| 파일:줄 | 심각도 | 지적 |\n|---|---|---|');
    expect(body).toContain('| `src/stats.js:10` | important | mean 이 배열 끝을 하나 넘겨 읽는다. |');
    expect(body).toContain('| `src/util.js` | nit | 이름이 모호하다 |');
    expect(body).not.toContain('조건을 i');
    expect(body).not.toContain('비밀 시나리오');
    expect(body).toEndWith('_지적의 전체 내용은 Dev Agent 화면의 PR 탭에 있습니다 · dev-agent 이슈 에이전트_');
  });

  test('통과·판정 없음, 덧붙임, 규칙 차례 표시, 범위 밖은 요약 없이', () => {
    const passed = reviewCommentBody({
      ...base,
      verdict: 'pass',
      why: '범위 밖 지적 1건(세지 않음)',
      findings: [
        view({ inRange: false, file: 'lib/median.js', summary: '범위 밖의 긴 설명 @someone' }),
        view({ source: 'rules', severity: 'nit' }),
      ],
    });
    expect(passed).toContain('**판정: 통과**');
    expect(passed).toContain('_범위 밖 지적 1건(세지 않음)_');
    expect(passed).toContain('| `src/stats.js:10` | nit (규칙) | mean 이 배열 끝을 하나 넘겨 읽는다 |');
    expect(passed).toContain('| `lib/median.js:10` | important | 범위 밖 — 세지 않음 |');
    expect(passed).not.toContain('someone');
    // 범위 안이 범위 밖보다 먼저 온다
    expect(passed.indexOf('src/stats.js')).toBeLessThan(passed.indexOf('lib/median.js'));
    const none = reviewCommentBody({ ...base, verdict: 'none', why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다', findings: [] });
    expect(none).toContain('**판정 없음** — 리뷰가 이 PR 범위의 diff 를 읽지 않았습니다. 사람이 확인해 주세요.');
    expect(none).not.toContain('| 파일:줄');
    expect(reviewCommentBody({ ...base, verdict: 'none', why: null, findings: [] })).toContain(
      '**판정 없음** — 리뷰가 온전히 돌지 않았습니다.',
    );
  });

  test('모델이 쓴 글을 무른다: 멘션·이슈 참조·그림·링크·표 구분·HTML·절대 경로', () => {
    const body = reviewCommentBody({
      ...base,
      verdict: 'fail',
      why: null,
      findings: [
        view({ summary: '@octocat 이 만든 #123 의 버그 ![x](https://evil.example/leak?q=secret) | 표를 깬다 <img src=x onerror=1>' }),
        view({
          file: '/Users/me/work/acme__shop__wt/issue-1/src/a|b.js',
          line: 3,
          summary: '경로 /Users/me/.ssh/id_rsa 를 읽는다\n둘째 줄 [링크](http://x.example/a)',
        }),
      ],
    });
    expect(body).not.toContain('@octocat');
    expect(body).toContain('@​octocat');
    expect(body).toContain('#​123');
    expect(body).not.toContain('![x](');
    expect(body).not.toContain('](http');
    expect(body).toContain('`https://evil.example/leak?q=secret`');
    expect(body).toContain('\\| 표를 깬다');
    expect(body).not.toContain('<img');
    expect(body).toContain('&lt;img src=x onerror=1&gt;');
    expect(body).not.toContain('/Users/me');
    expect(body).toContain('| `…/src/a\\|b.js:3` |');
    expect(body).toContain('경로 …/.ssh/id_rsa 를 읽는다 둘째 줄');
    // 표의 줄 수 = 머리 2 + 지적 2(줄바꿈이 줄을 늘리지 않는다)
    expect(body.split('\n').filter((l) => l.startsWith('|'))).toHaveLength(4);
  });

  test('비밀 꼴은 요약·경로·덧붙임 어디에 있어도 코멘트에 싣지 않는다 — 사람 확인 없이 공개되는 글이다', () => {
    // 토큰 꼴은 이어 붙여 만든다(저장소의 비밀 검사가 이 파일을 막지 않게)
    const token = `gh${'p_'}${'a1B2c3D4e5'.repeat(4)}`;
    const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYzX9q+Lm2Tk';
    const body = reviewCommentBody({
      ...base,
      verdict: 'fail',
      why: `규칙 검토 메모 ${token}`,
      findings: [
        view({ summary: `설정에 토큰 ${token} 이 남아 있다. 둘째 문장` }),
        view({ line: 20, summary: `${'가'.repeat(150)} ${token}` }), // 자르는 자리에 걸친 토큰
        view({ inRange: false, file: `conf/${token}`, line: null, summary: '범위 밖' }),
        view({ line: 30, severity: 'nit', summary: `키 ${key} 를 로그에 찍는다` }),
      ],
    });
    expect(body).not.toContain('a1B2c3D4e5');
    expect(body).not.toContain(key);
    expect(body).not.toContain('K7MDENG');
    expect(body).toContain('| `src/stats.js:10` | important | 설정에 토큰 [가림] 이 남아 있다. |');
    expect(body).toContain('| `conf/[가림]` | important | 범위 밖 — 세지 않음 |');
    expect(body).toContain('| `src/stats.js:30` | nit | 키 [가림] 를 로그에 찍는다 |');
    expect(body).toContain('_규칙 검토 메모 [가림]_');
  });

  test('길면 뒤의 줄을 빼고 줄였다고 적는다', () => {
    const many = Array.from({ length: 800 }, (_, n) => view({ file: `src/${'d'.repeat(60)}/file${n}.js`, summary: '가'.repeat(150) }));
    const body = reviewCommentBody({ ...base, verdict: 'fail', why: null, findings: many });
    expect(body.length).toBeLessThanOrEqual(COMMENT_MAX);
    expect(body).toMatch(/…외 \d+건\(길어서 줄임\)/);
    expect(body).toEndWith('이슈 에이전트_');
  });
});
