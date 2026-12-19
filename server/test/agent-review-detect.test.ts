import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { StreamMessage } from '@forgestead/agent-core/claude/stream.ts';
import { describe, expect, test } from 'bun:test';

import { codeReviewAvailable, detectCodeReview, detectDiffReview, readRangeDiff } from '../src/agent/claude/review-detect.ts';
import type { ReviewLevel } from '../src/api/agent.ts';

/**
 * 리뷰가 「온전히 돌았는가」 가리기. 고정 자료(`fixtures/review/*.json`)는 엔진과 같은 옵션(`settingSources: []`·`strictMcpConfig`·금지 목록·
 * `dontAsk`)으로 Claude Code 2.1.337 · haiku 를 실제로 돌려 뜬 스트림을 줄인 것이다(읽는 필드만, 긴 글은 자르고, 경로·세션 id 는 바꿨다).
 * 실제로 뜨지 못한 모양(작업 미완료·인자 다름 등)은 시험 안에서 고정 자료를 고쳐 만든다.
 */

interface Fixture {
  readonly note: string;
  readonly cwd: string;
  readonly level: string;
  readonly base: string;
  readonly messages: StreamMessage[];
}

function load(name: string): Fixture {
  return JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'review', `${name}.json`), 'utf8')) as Fixture;
}

const detect = (f: Fixture, level: ReviewLevel = f.level as ReviewLevel) =>
  detectCodeReview(f.messages, { level, base: f.base, cwd: f.cwd });

/** 메시지를 깊게 복사해 고친다. */
function mutate(f: Fixture, change: (messages: StreamMessage[]) => StreamMessage[] | void): Fixture {
  const messages = structuredClone(f.messages);
  return { ...f, messages: change(messages) ?? messages };
}

const skillUse = (messages: StreamMessage[]) =>
  messages
    .filter((m) => m.type === 'assistant' && m.parent_tool_use_id == null)
    .flatMap((m) => (m.message as { content: Record<string, any>[] }).content)
    .find((c) => c.type === 'tool_use' && c.name === 'Skill')!;

const bashUses = (messages: StreamMessage[]) =>
  messages
    .filter((m) => m.type === 'assistant')
    .flatMap((m) => (m.message as { content: Record<string, any>[] }).content.filter((c) => c.name === 'Bash'));

/** 그 도구 호출과 결과를 스트림에서 뺀다. */
function dropCall(messages: StreamMessage[], id: string): StreamMessage[] {
  return messages.filter((m) => {
    const content = (m.message as { content?: Record<string, any>[] } | undefined)?.content ?? [];
    return !content.some((c) => c.id === id || c.tool_use_id === id);
  });
}

describe('/code-review 차례: 실제로 뜬 스트림', () => {
  test('low — 지적 한 줄', () => {
    const p = detect(load('low-finding'));
    expect(p).toMatchObject({ engine: 'code-review', ran: true, why: null, capped: false, denials: 0 });
    expect(p.findings).toHaveLength(1);
    expect(p.findings![0]).toMatchObject({ file: 'stats.js', line: 17, severity: 'important', scenario: null });
    expect(p.raw).toStartWith('stats.js:17 — important — ');
  });

  test('low — 지적 없음 `(none)`', () => {
    const p = detect(load('low-none'));
    expect(p).toMatchObject({ ran: true, why: null, raw: '(none)', findings: [], capped: false, denials: 0 });
  });

  test('medium — JSON 배열, 절대 경로는 상대 경로로(앞의 fatal + 통계만 나온 호출은 증거가 아니고, 뒤 호출이 전문을 읽었다)', () => {
    const f = load('medium-findings');
    const p = detect(f);
    expect(p).toMatchObject({ ran: true, why: null, capped: false, denials: 0 });
    expect(p.findings!.map((x) => `${x.file}:${x.line} ${x.severity}`)).toEqual([
      'stats.js:10 important',
      'stats.js:8 nit',
      'stats.js:11 nit',
      'stats.js:8 nit',
    ]);
    expect(p.findings![0]!.scenario).toContain('NaN');
    expect(p.raw).toStartWith('```json');
  });

  test('medium — 범위는 통계로 확인하고 전문은 `main...HEAD` 로 읽은 것도 읽은 것이다. 거부 1건은 기록만', () => {
    const f = load('medium-stat-and-main');
    expect(bashUses(f.messages).map((c) => c.input.command)).toContain(
      `git diff main...HEAD; echo "---"; git diff ${f.base}...HEAD --stat`,
    );
    const p = detect(f);
    expect(p).toMatchObject({ ran: true, why: null, denials: 1, toolErrors: 0 });
    expect(p.findings!.length).toBeGreaterThan(0);
  });

  test('medium — 기준이 개발 브랜치면 범위 밖 파일의 지적이 섞인다(가르는 것은 부르는 쪽)', () => {
    const p = detect(load('medium-out-of-range'));
    expect(p.ran).toBe(true);
    expect(p.findings!.map((x) => x.file)).toEqual(['stats.js', 'stats.js', 'median.js', 'median.js']);
    expect(p.findings!.filter((x) => x.file === 'median.js').every((x) => x.severity === 'pre_existing')).toBe(true);
  });

  test('medium — 큰 PR: diff 가 파일로 넘어가 미리보기만 와도 읽은 것이다. 거부 1건은 기록만', () => {
    const f = load('medium-big');
    expect(JSON.stringify(f.messages)).toContain('<persisted-output>');
    const p = detect(f);
    expect(p).toMatchObject({ ran: true, why: null, capped: false, denials: 1, toolErrors: 0 });
    expect(p.findings).toHaveLength(4);
  });

  test('슬래시 명령을 끈 세션 — Skill 도구가 없다', () => {
    const f = load('skill-off');
    const p = detect(f);
    // 그 세션의 오류 하나는 거부가 아니라 도구 오류다(거부 기록이 없다)
    expect(p).toMatchObject({
      engine: 'code-review',
      ran: false,
      why: 'Skill 도구가 없습니다(슬래시 명령 꺼짐)',
      findings: null,
      capped: false,
      denials: 0,
      toolErrors: 1,
    });
    // 원문 자리에는 세션의 마지막 답을 남긴다(사람이 까닭을 본다)
    expect(p.raw).toContain("didn't run");
    expect(codeReviewAvailable(f.messages)).toBe(false);
  });

  test('diff 명령이 거부돼 파일 내용으로 리뷰한 것은 온전하지 않다(지적이 읽혀도)', () => {
    const f = load('no-range-diff');
    const p = detect(f, 'high' as ReviewLevel);
    expect(p).toMatchObject({ ran: false, why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다', denials: 1, toolErrors: 0 });
    // 원문과 푼 지적은 남긴다(화면에서 본다)
    expect(p.findings).toHaveLength(3);
    expect(p.raw).toContain('I could not run the required');
  });

  test('시험 파일만 바뀐 범위를 low 로 돌리면 시험 파일을 뺀 빈 diff 만 읽는다 → 온전하지 않다', () => {
    const p = detect(load('low-test-only'));
    expect(p).toMatchObject({ ran: false, why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다', findings: [] });
    expect(p.raw).toStartWith('(none)\n\nThe diff for');
  });
});

describe('/code-review 차례: 조건마다', () => {
  const low = load('low-finding');
  const medium = load('medium-findings');

  test('init 이 없거나 /code-review 명령이 없다', () => {
    expect(detect(mutate(low, (m) => m.filter((x) => x.subtype !== 'init')))).toMatchObject({
      ran: false,
      why: '리뷰 세션이 시작되지 않았습니다',
    });
    const noCommand = mutate(low, (m) => {
      (m[0] as Record<string, unknown>).slash_commands = ['simplify'];
    });
    expect(detect(noCommand)).toMatchObject({ ran: false, why: '이 Claude Code 에 /code-review 명령이 없습니다' });
    expect(codeReviewAvailable(noCommand.messages)).toBe(false);
    expect(codeReviewAvailable(low.messages)).toBe(true);
    expect(codeReviewAvailable([])).toBeNull();
  });

  test('명령을 부르지 않았다', () => {
    const f = mutate(low, (m) => m.filter((x) => x.type === 'system' || x.type === 'result'));
    expect(detect(f)).toMatchObject({ ran: false, why: '/code-review 를 부르지 않았습니다' });
  });

  test('수준이나 기준이 다른 인자로 불렀다', () => {
    expect(detect(low, 'medium')).toMatchObject({ ran: false, why: `/code-review 의 인자가 다릅니다: low ${low.base}...HEAD` });
    const other = { ...low, base: 'f'.repeat(40) };
    expect(detect(other).ran).toBe(false);
    expect(detect(other).why).toStartWith('/code-review 의 인자가 다릅니다');
    // SHA 하나만 주면 그 커밋 자체를 리뷰한다(범위가 아니다)
    const single = mutate(low, (m) => {
      skillUse(m).input.args = `low ${low.base}`;
    });
    expect(detect(single).ran).toBe(false);
  });

  test('명령을 두 번 불렀다', () => {
    const f = mutate(low, (m) => {
      const again = structuredClone(m.find((x) => x.type === 'assistant')!);
      (again.message as { content: Record<string, any>[] }).content[0]!.id = 'toolu_again';
      return [...m.slice(0, -1), again, m.at(-1)!];
    });
    expect(detect(f)).toMatchObject({ ran: false, why: '/code-review 를 여러 번 불렀습니다(2번)' });
  });

  test('다른 스킬 호출이 섞여 있어도 code-review 호출만 본다', () => {
    const f = mutate(low, (m) => {
      const other = structuredClone(m.find((x) => x.type === 'assistant')!);
      const block = (other.message as { content: Record<string, any>[] }).content[0]!;
      block.id = 'toolu_other';
      block.input = { skill: 'simplify' };
      return [m[0]!, other, ...m.slice(1)];
    });
    expect(detect(f).ran).toBe(true);
  });

  test('결과가 오지 않았거나, 오류(글로 온 tool_use_result)거나, 포크 실행의 모양이 아니다', () => {
    const id = skillUse(low.messages).id as string;
    const isAnswer = (x: StreamMessage) =>
      x.type === 'user' && (x.message as { content: Record<string, any>[] }).content.some((c) => c.tool_use_id === id);

    expect(detect(mutate(low, (m) => m.filter((x) => !isAnswer(x))))).toMatchObject({
      ran: false,
      why: '/code-review 의 결과가 오지 않았습니다',
    });

    // Skill 도구는 있는데 호출이 오류로 끝난 것 — 실제 오류 결과(슬래시 명령을 끈 세션)의 모양을 그대로 쓴다
    const off = load('skill-off');
    const failed = mutate(off, (m) => {
      (m[0] as Record<string, unknown>).tools = ['Bash', 'Read', 'Skill'];
      (m[0] as Record<string, unknown>).slash_commands = ['code-review'];
    });
    const p = detect(failed);
    expect(p.ran).toBe(false);
    expect(p.why).toStartWith('/code-review 가 오류로 끝났습니다: Error: No such tool available: Skill');

    const inline = mutate(low, (m) => {
      (m.find(isAnswer) as Record<string, any>).tool_use_result.status = 'inline';
    });
    expect(detect(inline)).toMatchObject({ ran: false, why: '/code-review 의 결과 모양이 다릅니다(포크 실행이 아님)' });
    const noText = mutate(low, (m) => {
      delete (m.find(isAnswer) as Record<string, any>).tool_use_result.result;
    });
    expect(detect(noText).ran).toBe(false);
  });

  test('작업이 다른 대상으로 시작했거나 끝나지 않았다', () => {
    const otherTarget = mutate(low, (m) => {
      (m.find((x) => x.subtype === 'task_started') as Record<string, unknown>).prompt = 'Review target: `origin/HEAD...HEAD`\n\n…';
    });
    expect(detect(otherTarget)).toMatchObject({ ran: false, why: '/code-review 의 리뷰 대상이 이 PR 범위가 아닙니다' });
    expect(detect(mutate(low, (m) => m.filter((x) => x.subtype !== 'task_started'))).ran).toBe(false);

    const unfinished = mutate(low, (m) => m.filter((x) => x.subtype !== 'task_notification'));
    expect(detect(unfinished)).toMatchObject({ ran: false, why: '/code-review 작업이 끝나지 않았습니다' });
    const stopped = mutate(low, (m) => {
      (m.find((x) => x.subtype === 'task_notification') as Record<string, unknown>).status = 'stopped';
    });
    expect(detect(stopped).ran).toBe(false);
    // 온전하지 않아도 원문·지적은 남긴다
    expect(detect(unfinished).findings).toHaveLength(1);
  });

  test('통계만 읽었다: `fatal` 뒤 `--stat` 만 성공한 호출 하나로는 읽은 것이 아니다', () => {
    const calls = bashUses(medium.messages);
    expect(calls[0]!.input.command).toContain('--stat');
    // 전문을 읽은 둘째 호출을 뺀다 → 남는 것은 origin/HEAD 의 fatal 과 범위의 통계뿐
    const f = mutate(medium, (m) => dropCall(m, calls[1]!.id as string));
    expect(JSON.stringify(f.messages)).toContain('fatal: ambiguous argument');
    expect(detect(f)).toMatchObject({ ran: false, why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다' });
  });

  test('원문을 읽지 못한다', () => {
    const id = skillUse(low.messages).id as string;
    const f = mutate(low, (m) => {
      const answer = m.find(
        (x) => x.type === 'user' && (x.message as { content: Record<string, any>[] }).content.some((c) => c.tool_use_id === id),
      ) as Record<string, any>;
      answer.tool_use_result.result = 'I reviewed the change and it looks risky in a few places.';
    });
    expect(detect(f)).toMatchObject({
      ran: false,
      why: '리뷰 결과를 읽지 못했습니다',
      findings: null,
      raw: 'I reviewed the change and it looks risky in a few places.',
    });
  });

  test('지적 없음 `[]`(medium)', () => {
    const id = skillUse(medium.messages).id as string;
    const f = mutate(medium, (m) => {
      const answer = m.find(
        (x) => x.type === 'user' && (x.message as { content: Record<string, any>[] }).content.some((c) => c.tool_use_id === id),
      ) as Record<string, any>;
      answer.tool_use_result.result = '```json\n[]\n```';
    });
    expect(detect(f)).toMatchObject({ ran: true, findings: [], capped: false });
  });

  test('low 는 4건이 상한이다', () => {
    const id = skillUse(low.messages).id as string;
    const f = mutate(low, (m) => {
      const answer = m.find(
        (x) => x.type === 'user' && (x.message as { content: Record<string, any>[] }).content.some((c) => c.tool_use_id === id),
      ) as Record<string, any>;
      answer.tool_use_result.result = [1, 2, 3, 4].map((n) => `a.js:${n} — nit — 지적 ${n}`).join('\n');
    });
    expect(detect(f)).toMatchObject({ ran: true, capped: true });
  });
});

describe('범위 diff 를 읽었는가', () => {
  const BASE = 'a'.repeat(40);
  const PATCH = 'diff --git a/x.js b/x.js\nindex 1..2 100644\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b';
  const STAT = ' x.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)';
  const run = (...calls: [command: string, output: string, isError?: boolean][]): boolean => {
    const messages: StreamMessage[] = calls.flatMap(([command, output, isError], i) => [
      {
        type: 'assistant',
        parent_tool_use_id: 'skill',
        message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] },
      },
      {
        type: 'user',
        parent_tool_use_id: 'skill',
        message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: output, is_error: isError ?? false }] },
      },
    ]);
    return readRangeDiff(messages, 'skill', BASE);
  };

  test('기준과의 diff 전문', () => {
    expect(run([`git diff ${BASE}...HEAD`, PATCH])).toBe(true);
    expect(run([`git --no-pager diff ${BASE}..HEAD -- src | head -400`, PATCH])).toBe(true);
    // 줄여 적은 기준(앞 12자 이상)
    expect(run([`git diff ${BASE.slice(0, 12)}...HEAD`, PATCH])).toBe(true);
    expect(run([`git diff ${BASE.slice(0, 7)}...HEAD`, PATCH])).toBe(false);
    // 통계와 전문을 함께 낸 호출
    expect(run([`git diff ${BASE}...HEAD --stat; git diff ${BASE}...HEAD`, `${STAT}\n${PATCH}`])).toBe(true);
    expect(run([`git diff --stat -p ${BASE}...HEAD`, `${STAT}\n${PATCH}`])).toBe(true);
  });

  test('큰 출력의 미리보기', () => {
    expect(
      run([
        `git diff ${BASE}...HEAD`,
        `<persisted-output>\nOutput too large (930.8KB). Full output saved to: /x/tool-results/b.txt\n\nPreview (first 2KB):\n${PATCH}`,
      ]),
    ).toBe(true);
  });

  test('통계·이름만 본 것, 빈 diff, 거부, 다른 명령의 출력은 읽은 것이 아니다', () => {
    expect(run([`git diff ${BASE}...HEAD --stat`, STAT])).toBe(false);
    expect(run([`git diff --name-only ${BASE}...HEAD`, 'x.js'])).toBe(false);
    expect(run([`git diff ${BASE}...HEAD -- . ':(exclude)test'`, '(Bash completed with no output)'])).toBe(false);
    expect(
      run([
        `git diff ${BASE}...HEAD; echo "EXIT $?"`,
        "Permission to use Bash has been denied because Claude Code is running in don't ask mode.",
        true,
      ]),
    ).toBe(false);
    // 기준을 적었지만 diff 가 아닌 명령
    expect(run([`git log ${BASE}..HEAD -p`, PATCH])).toBe(false);
    expect(run([`git show ${BASE}`, PATCH])).toBe(false);
    // diff 를 걸러 낸 출력(`diff --git` 줄이 없다)
    expect(run([`git diff ${BASE}...HEAD | grep "^+import"`, "+import { a } from './a.ts';"])).toBe(false);
  });

  test('기본 브랜치와의 diff 만 읽고 이 범위를 보지 않았으면 읽은 것이 아니다', () => {
    expect(run(['git diff origin/HEAD...HEAD', PATCH])).toBe(false);
    expect(run(['git diff main...HEAD', PATCH], ['git status --short', ''])).toBe(false);
  });

  test('범위를 통계로 확인하고 HEAD 까지의 전문을 읽었으면 읽은 것이다(한 호출이든 두 호출이든)', () => {
    expect(run([`git diff main...HEAD; echo "---"; git diff ${BASE}...HEAD --stat`, `${PATCH}\n---\n${STAT}`])).toBe(true);
    expect(run([`git diff ${BASE}...HEAD --stat`, STAT], ['git diff origin/HEAD...HEAD 2>&1 | head -500', PATCH])).toBe(true);
    // 전문 쪽이 fatal 로 끝났으면 통계뿐이다
    expect(
      run([`git diff origin/HEAD...HEAD; git diff ${BASE}...HEAD --stat`, `fatal: ambiguous argument 'origin/HEAD...HEAD'\n${STAT}`]),
    ).toBe(false);
    // HEAD 까지가 아닌 diff(커밋 하나·작업트리)는 범위를 품지 않는다
    expect(run([`git diff HEAD~1; git diff ${BASE}...HEAD --stat`, `${PATCH}\n${STAT}`])).toBe(false);
    // 통계 쪽이 거부됐으면 범위를 확인한 것이 아니다
    expect(run([`git diff ${BASE}...HEAD --stat`, '거부', true], ['git diff main...HEAD', PATCH])).toBe(false);
  });

  test('HEAD 까지의 전문이라도 이름 있는 참조에서 시작한 것만 범위를 품는다(최근 커밋만 본 것은 읽은 것이 아니다)', () => {
    const withStat = (command: string): boolean => run([`git diff ${BASE}...HEAD --stat`, STAT], [command, PATCH]);
    // 이름 있는 참조
    for (const ref of ['main', 'master', 'origin/HEAD', 'origin/develop', 'release/v1.2_x', 'headless-fix']) {
      expect([ref, withStat(`git diff ${ref}...HEAD`)]).toEqual([ref, true]);
    }
    expect(withStat("git diff 'origin/main..HEAD'")).toBe(true);
    // HEAD 에서 센 것·git 이 옮기는 참조·SHA·셸이 푸는 값
    for (const ref of [
      'HEAD~1',
      'HEAD^',
      'HEAD~3',
      '@~1',
      '@',
      'HEAD',
      'head',
      'main~2',
      'main@{1}',
      'ORIG_HEAD',
      'FETCH_HEAD',
      'b'.repeat(40),
      'b1c2d3e',
      '$BASE',
      '$(git',
    ]) {
      expect([ref, withStat(`git diff ${ref}...HEAD`)]).toEqual([ref, false]);
      expect([ref, withStat(`git diff ${ref}..HEAD`)]).toEqual([ref, false]);
    }
    // 한 호출 안에서도 같다
    expect(run([`git diff ${BASE}...HEAD --stat; git diff HEAD^..HEAD`, `${STAT}\n${PATCH}`])).toBe(false);
    expect(run([`git diff ${BASE}...HEAD --stat; git diff HEAD~1...HEAD`, `${STAT}\n${PATCH}`])).toBe(false);
  });

  test('뒤 토막이 실패해 오류로 표시된 호출도 diff 가 나왔으면 읽은 것이다', () => {
    expect(
      run([`git diff ${BASE}...HEAD; grep -rn foo --include=*.js .`, `${PATCH}\n(eval):1: no matches found: --include=*.js`, true]),
    ).toBe(true);
  });

  test('포크 밖(다른 부모)의 호출은 세지 않는다', () => {
    const messages: StreamMessage[] = [
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: `git diff ${BASE}...HEAD` } }] },
      },
      { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: PATCH }] } },
    ];
    expect(readRangeDiff(messages, 'skill', BASE)).toBe(false);
    expect(readRangeDiff(messages, null, BASE)).toBe(true);
  });
});

describe('내장 리뷰어·규칙 차례', () => {
  const BASE = 'b'.repeat(40);
  const CWD = '/tmp/review-fixture/work';
  const PATCH = 'diff --git a/stats.js b/stats.js\n--- a/stats.js\n+++ b/stats.js\n@@ -1 +1 @@\n-a\n+b';
  const ANSWER =
    '```json\n[{"file":"/tmp/review-fixture/work/stats.js","line":10,"summary":"off-by-one","failure_scenario":"mean([1]) → NaN","severity":"important"}]\n```';
  const stream = (
    o: { command?: string; output?: string; answer?: string | null; error?: boolean; denied?: boolean } = {},
  ): StreamMessage[] => [
    { type: 'system', subtype: 'init', tools: ['Bash', 'Read'], slash_commands: [] },
    {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: o.command ?? `git diff ${BASE}...HEAD` } }] },
    },
    {
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: o.output ?? PATCH, is_error: o.denied === true }] },
    },
    ...(o.answer === null
      ? []
      : [
          {
            type: 'result',
            subtype: o.error ? 'error_max_turns' : 'success',
            is_error: o.error === true,
            result: o.answer ?? ANSWER,
            permission_denials: o.denied ? [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: {} }] : [],
          },
        ]),
  ];
  const context = { level: 'low' as const, base: BASE, cwd: CWD };

  test('범위 diff 를 읽고 JSON 으로 답했으면 온전하다', () => {
    expect(detectDiffReview(stream(), 'builtin', context)).toEqual({
      engine: 'builtin',
      ran: true,
      why: null,
      raw: ANSWER,
      findings: [{ file: 'stats.js', line: 10, severity: 'important', summary: 'off-by-one', scenario: 'mean([1]) → NaN' }],
      capped: false,
      denials: 0,
      toolErrors: 0,
    });
    expect(detectDiffReview(stream({ answer: '[]' }), 'rules', context)).toMatchObject({ engine: 'rules', ran: true, findings: [] });
  });

  test('diff 를 읽지 않았거나(거부·통계만) 답을 읽지 못하면 온전하지 않다', () => {
    expect(detectDiffReview(stream({ denied: true, output: '거부됨' }), 'builtin', context)).toMatchObject({
      ran: false,
      why: '리뷰가 이 PR 범위의 diff 를 읽지 않았습니다',
      denials: 1,
    });
    expect(detectDiffReview(stream({ command: `git diff ${BASE}...HEAD --stat`, output: ' 1 file changed' }), 'rules', context).ran).toBe(
      false,
    );
    expect(detectDiffReview(stream({ answer: '문제 없어 보입니다.' }), 'builtin', context)).toMatchObject({
      ran: false,
      why: '리뷰 결과를 읽지 못했습니다',
      findings: null,
    });
  });

  test('ReportFindings 거부는 세지 않는다(어느 깊이의 호출이든, 이름이 거부 기록에만 있어도)', () => {
    const report = (parent: string | null, id: string): StreamMessage[] => [
      {
        type: 'assistant',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_use', id, name: 'ReportFindings', input: {} }] },
      },
      { type: 'system', subtype: 'permission_denied', tool_use_id: id },
      {
        type: 'user',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: '거부됨', is_error: true }] },
      },
    ];
    const base = stream();
    const withReports = [...base.slice(0, -1), ...report(null, 'r1'), ...report('t1', 'r2'), base.at(-1)!];
    expect(detectDiffReview(withReports, 'builtin', context)).toMatchObject({ ran: true, denials: 0 });
    // 이름이 result 의 거부 기록에만 있는 경우
    const onlyResult: StreamMessage[] = [
      ...base.slice(0, -1),
      {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_result', tool_use_id: 'r3', content: '거부됨', is_error: true }] },
      },
      { ...base.at(-1)!, permission_denials: [{ tool_name: 'ReportFindings', tool_use_id: 'r3', tool_input: {} }] },
    ];
    expect(detectDiffReview(onlyResult, 'builtin', context)).toMatchObject({ ran: true, denials: 0 });
    // 다른 도구의 거부는 그대로 센다
    const mixed: StreamMessage[] = [
      ...withReports.slice(0, -1),
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'w1', name: 'WebFetch', input: {} }] } },
      { type: 'system', subtype: 'permission_denied', tool_use_id: 'w1', tool_name: 'WebFetch' },
      {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: '거부됨', is_error: true }] },
      },
      withReports.at(-1)!,
    ];
    expect(detectDiffReview(mixed, 'builtin', context)).toMatchObject({ ran: true, denials: 1, toolErrors: 0 });
  });

  test('거부 기록 없이 실패한 명령은 거부가 아니라 도구 오류다(low 의 pathspec 오류 — 실제 GitHub 실측)', () => {
    // low /code-review 가 시험 경로를 빼는 pathspec 으로 먼저 읽다가 git 이 거부하고, 다른 꼴로 다시 읽는다(2026-12-07)
    const failed: StreamMessage[] = [
      {
        type: 'assistant',
        parent_tool_use_id: 'sk',
        message: {
          content: [{ type: 'tool_use', id: 'p1', name: 'Bash', input: { command: `git diff ${BASE}...HEAD -- . ':!__tests__'` } }],
        },
      },
      {
        type: 'user',
        parent_tool_use_id: 'sk',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'p1',
              content: "Exit code 128\nfatal: Unimplemented pathspec magic '_' in ':!__tests__'",
              is_error: true,
            },
          ],
        },
      },
    ];
    const base = stream();
    const run = [...base.slice(0, 1), ...failed, ...base.slice(1)];
    expect(detectDiffReview(run, 'builtin', context)).toMatchObject({ ran: true, denials: 0, toolErrors: 1 });
    // 거부 기록이 result 에만 있어도 거부다(도구 오류로 두 번 세지 않는다)
    const deniedInResult: StreamMessage[] = [
      ...base.slice(0, 1),
      ...failed,
      ...base.slice(1, -1),
      { ...base.at(-1)!, permission_denials: [{ tool_name: 'Bash', tool_use_id: 'p1', tool_input: {} }] },
    ];
    expect(detectDiffReview(deniedInResult, 'builtin', context)).toMatchObject({ ran: true, denials: 1, toolErrors: 0 });
  });

  test('규칙 거부는 거부다 — Read 규칙은 system 메시지 없이 result 에만 오고, 기록이 아예 없어도 글로 알아본다(실측 2.1.337)', () => {
    // 실측: Read(~/<폴더>/**) 금지에 걸린 Read 는 permission_denied 를 내지 않고 result 의 permission_denials 에만 남는다
    const readDenied = (parent: string | null): StreamMessage[] => [
      {
        type: 'assistant',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_use', id: 'd1', name: 'Read', input: { file_path: '/home/u/.ssh/id_ed25519' } }] },
      },
      {
        type: 'user',
        parent_tool_use_id: parent,
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'd1',
              content: '<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>',
              is_error: true,
            },
          ],
        },
      },
    ];
    const base = stream();
    const inResult: StreamMessage[] = [
      ...base.slice(0, 1),
      ...readDenied(null),
      ...base.slice(1, -1),
      { ...base.at(-1)!, permission_denials: [{ tool_name: 'Read', tool_use_id: 'd1', tool_input: {} }] },
    ];
    expect(detectDiffReview(inResult, 'builtin', context)).toMatchObject({ ran: true, denials: 1, toolErrors: 0 });
    // 포크 안의 규칙 거부가 바깥 result 에 오지 않는 경우(재지 않았다)에도 글로 거부로 센다 — 닫힌 쪽
    const noRecord = [...base.slice(0, 1), ...readDenied('sk'), ...base.slice(1)];
    expect(detectDiffReview(noRecord, 'builtin', context)).toMatchObject({ ran: true, denials: 1, toolErrors: 0 });
    // Bash 규칙 거부의 글(system 메시지가 있다 — 여기서는 글만으로)
    const bashText: StreamMessage[] = [
      ...base.slice(0, 1),
      {
        type: 'assistant',
        parent_tool_use_id: 'sk',
        message: { content: [{ type: 'tool_use', id: 'g1', name: 'Bash', input: { command: 'gh api user' } }] },
      },
      {
        type: 'user',
        parent_tool_use_id: 'sk',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'g1',
              content: 'Permission to use Bash with command gh api user has been denied.',
              is_error: true,
            },
          ],
        },
      },
      ...base.slice(1),
    ];
    expect(detectDiffReview(bashText, 'builtin', context)).toMatchObject({ ran: true, denials: 1, toolErrors: 0 });
  });

  test('오류로 끝났거나 결과가 없으면 온전하지 않다', () => {
    const failed = detectDiffReview(stream({ error: true }), 'builtin', context);
    expect(failed.ran).toBe(false);
    expect(failed.why).toStartWith('리뷰 세션이 오류로 끝났습니다');
    expect(detectDiffReview(stream({ answer: null }), 'builtin', context)).toMatchObject({
      ran: false,
      why: '리뷰 세션이 결과 없이 끝났습니다',
      raw: null,
      findings: null,
    });
  });

  test('10건이면 상한이다', () => {
    const many = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ file: 'a.js', line: i + 1, summary: `s${i}`, severity: 'nit' })));
    expect(detectDiffReview(stream({ answer: many }), 'rules', context)).toMatchObject({ ran: true, capped: true });
  });
});
