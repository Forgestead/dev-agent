import { describe, expect, test } from 'bun:test';

import type { PrReviewFindingView } from '../src/api/agent.ts';
import { IssuePrompts } from '../src/issue/prompts.ts';

const prompts = new IssuePrompts({ testHint: '' }, () => '');
const pr = { issueNumber: 12, issueTitle: '로그인 오류', prNumber: 34, branchName: 'fix/12', baseBranch: 'develop', defaultBranch: 'main' };

describe('PR 수정 프롬프트', () => {
  test('CI 실패: 회차·실패 내역·반박 안내·출력 틀, 커밋·푸시는 봇이', () => {
    const p = prompts.ciFixPrompt(pr, '## 실패한 CI 체크\n- test (FAILURE)', 1, 2);
    expect(p).toStartWith('PR #34(fix/12 → develop)의 CI 가 실패했습니다. 자동 수정 1/2회차입니다.');
    expect(p).toContain('## 실패한 CI 체크\n- test (FAILURE)');
    expect(p).toContain('`## 반박` 절에 근거를 적으세요');
    // 바꾼 파일에만 거는 검사(린트·머리글)는 「원래 어기던 것」이라며 반박하지 않게(issue:smoke 의 haiku 가 그렇게 반박했다)
    expect(p).toContain('이 PR 이 바꾼 파일에 걸린 검사');
    expect(p).toContain('테스트를 지우거나 건너뛰게 해서 통과시키지 마세요');
    expect(p).toContain('git 으로 커밋/브랜치/푸시를 하지 마세요');
    expect(p).toContain('## 변경 요약\n');
    expect(p).toContain('## 반박\n');
    expect(prompts.ciFixPrompt(pr, '  ', 1, 2)).toContain('(실패 내역을 읽지 못했습니다');
    // 기준 브랜치가 없으면 기본 브랜치
    expect(prompts.ciFixPrompt({ ...pr, baseBranch: null }, 'x', 2, 2)).toStartWith(
      'PR #34(fix/12 → main)의 CI 가 실패했습니다. 자동 수정 2/2회차입니다.',
    );
  });

  test('사람 피드백·새 세션 맥락·봇 검사 반영', () => {
    const feedback = prompts.prFeedbackPrompt(pr, '로그를 한국어로');
    expect(feedback).toContain('사용자 피드백:\n로그를 한국어로');
    expect(feedback).toContain('## 반박\n');
    const fresh = prompts.prFreshPrompt(pr, 'diff --git a/A b/A');
    expect(fresh).toContain('이슈 #12「로그인 오류」을 고친 PR #34(fix/12 → develop)');
    expect(fresh).toContain('--- PR 변경(기준 브랜치와의 차이) ---\ndiff --git a/A b/A\n--- 끝 ---');
    const checks = prompts.prChecksPrompt('## 봇 검사\n[FAIL] 빌드');
    expect(checks).toContain('[FAIL] 빌드');
    expect(checks).toContain('git 으로 커밋/브랜치/푸시를 하지 마세요');
  });
});

describe('리뷰 지적 수정 프롬프트(3.6.0)', () => {
  const finding = (over: Partial<PrReviewFindingView> = {}): PrReviewFindingView => ({
    source: 'code-review',
    file: 'src/stats.js',
    line: 10,
    severity: 'important',
    summary: 'mean 이 배열 끝을 하나 넘겨 읽는다',
    scenario: 'mean([1,2,3]) 이 NaN',
    inRange: true,
    disposition: null,
    ...over,
  });

  test('범위 안 important 만 「고칠 지적」, nit·pre_existing 은 참고, 범위 밖은 싣지 않는다', () => {
    const p = prompts.reviewFixPrompt(
      pr,
      [
        finding(),
        finding({ source: 'rules', file: 'src/log.js', line: null, summary: '토큰을 로그에 쓴다', scenario: null }),
        finding({ severity: 'nit', line: 3, summary: '이름이 모호하다', scenario: '' }),
        finding({ severity: 'pre_existing', line: 40, summary: '원래 있던 버그' }),
        finding({ inRange: false, file: 'median.js', summary: '범위 밖의 지적' }),
      ],
      1,
      2,
    );
    expect(p).toStartWith('PR #34(fix/12 → develop)을 리뷰한 결과 고쳐야 할 지적이 있습니다. 자동 수정 1/2회차입니다.');
    expect(p).toContain(
      '--- 고칠 지적(2건) ---\n- src/stats.js:10 — mean 이 배열 끝을 하나 넘겨 읽는다 — 실패하는 경우: mean([1,2,3]) 이 NaN\n- src/log.js — 토큰을 로그에 쓴다\n',
    );
    expect(p).toContain(
      '--- 참고(고치지 않아도 됩니다) ---\n- src/stats.js:3 — 이름이 모호하다\n- src/stats.js:40 — 원래 있던 버그 — 실패하는 경우: mean([1,2,3]) 이 NaN\n',
    );
    expect(p).not.toContain('범위 밖의 지적');
    expect(p).toContain('지적이 틀렸거나 의도된 동작이면 코드를 바꾸지 말고 `## 반박` 절에');
    expect(p).toContain('테스트를 지우거나 건너뛰게 하지 마세요');
    expect(p).toContain('git 으로 커밋/브랜치/푸시를 하지 마세요');
    expect(p).toEndWith('## 반박\n(코드를 바꾸지 않은 까닭·질문의 답. 바꿨으면 「없음」)');
  });

  test('규칙 차례의 지적이 고칠 지적에 있으면 그 규칙 본문을 함께 싣는다(저장소에 없는 규칙이라 지적만으로는 반박당한다)', () => {
    const RULES = '## no-nan\n내보내는 함수는 NaN 을 돌려주지 않는다.';
    const mixed = [finding(), finding({ source: 'rules', file: 'src/log.js', line: 7, summary: '규칙 no-nan 위반', scenario: null })];
    const p = prompts.reviewFixPrompt(pr, mixed, 1, 2, RULES);
    expect(p).toContain(`--- 이 프로젝트의 PR 리뷰 규칙 ---\n${RULES}\n\n--- 고칠 지적(2건) ---`);
    expect(p).toContain('- [리뷰 규칙] src/log.js:7 — 규칙 no-nan 위반');
    expect(p).toContain('- src/stats.js:10 — mean 이'); // 주 차례의 지적에는 표시가 없다
    expect(p).toContain('저장소에서 찾을 수 없다는 것은 반박 근거가 아닙니다');
    // 규칙이 없거나, 규칙 지적이 고칠 지적에 없으면(참고뿐이면) 싣지 않는다
    for (const q of [
      prompts.reviewFixPrompt(pr, mixed, 1, 2),
      prompts.reviewFixPrompt(pr, mixed, 1, 2, '  '),
      prompts.reviewFixPrompt(pr, [finding(), finding({ source: 'rules', severity: 'nit', summary: '사소한 규칙' })], 1, 2, RULES),
    ]) {
      expect(q).not.toContain('PR 리뷰 규칙 ---');
      expect(q).not.toContain('[리뷰 규칙]');
    }
  });

  test('참고가 없으면 그 절을 싣지 않고, 여러 줄·긴 글은 한 줄로 줄인다', () => {
    const p = prompts.reviewFixPrompt(
      { ...pr, baseBranch: null },
      [finding({ summary: `첫 줄\n  둘째 줄 ${'가'.repeat(700)}`, scenario: `한\n줄 ${'나'.repeat(500)}` })],
      2,
      2,
    );
    expect(p).toStartWith('PR #34(fix/12 → main)을 리뷰한 결과 고쳐야 할 지적이 있습니다. 자동 수정 2/2회차입니다.');
    expect(p).not.toContain('--- 참고');
    const line = p.split('\n').find((l) => l.startsWith('- src/stats.js:10'))!;
    expect(line).toStartWith('- src/stats.js:10 — 첫 줄 둘째 줄 가가');
    expect(line).toContain('… — 실패하는 경우: 한 줄 나나');
    expect(line.length).toBeLessThan(1100);
  });
});
