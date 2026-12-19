import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SECRET_READS as CORE_SECRET_READS } from '@forgestead/agent-core/claude/denied-tools.ts';
import { describeTool, firstLines, parseResult, resultText } from '@forgestead/agent-core/claude/stream.ts';
import { describe, expect, test } from 'bun:test';

import {
  allowList,
  askFreeFileTools,
  askFreeNames,
  denyDirRules,
  dirRules,
  disallowedTools,
  EDIT_TOOLS,
  explicitRuleRoots,
  fileCallInScope,
  fileToolPaths,
  FORGESTEAD_HOME_READ,
  forgesteadReads,
  HOME_SECRET_READS,
  insideDirs,
  ownToolResult,
  permissionMode,
  READ_FILE_TOOLS,
  REVIEW_TOOLS,
  scopeFileTools,
  scopeGuardDecision,
  skillStageKey,
  stageNote,
  WRITE_FILE_TOOLS,
} from '../src/agent/claude/tools.ts';
import type { Stage } from '../src/agent/coding-agent.ts';

const STAGES: readonly Stage[] = ['ANALYZE', 'FIX', 'VERIFY', 'REVIEW'];
const deny = (stage: Stage, maintain: boolean) => disallowedTools(stage, maintain, true, true);
const decide = async () => ({ allow: true });

/** 금지 패턴(`Bash(curl *api/x*)`)의 가운데 글. 이 글이 든 명령이 막힌다. */
function needle(pattern: string): string {
  return pattern.slice(pattern.indexOf('*api/') + 1, pattern.lastIndexOf('*'));
}

describe('단계 안내', () => {
  test('검증 단계에는 읽기 전용 리뷰어 안내가 붙는다', () => {
    expect(stageNote('VERIFY')).toContain('독립 리뷰어');
    expect(stageNote('VERIFY')).toContain('파일을 수정하지 말고');
  });

  test('다른 단계에는 붙지 않는다', () => {
    expect(stageNote('FIX')).toBe('');
    expect(stageNote('ANALYZE')).toBe('');
  });

  test('스킬 단계 키: 출처가 정해져 있으면 출처, 아니면 단계', () => {
    expect(skillStageKey('FIX', 'maintain')).toBe('maintain');
    expect(skillStageKey('FIX', 'workspace')).toBe('workspace');
    // 질의의 2차 검증자도 질의 키를 쓴다(단계는 ANALYZE 로 온다)
    expect(skillStageKey('ANALYZE', 'research')).toBe('research');
    expect(skillStageKey('ANALYZE', 'agent')).toBe('analyze');
    expect(skillStageKey('VERIFY', 'agent')).toBe('verify');
  });
});

describe('도구 호출 요약', () => {
  const cwd = resolve('/work/repo');

  test('작업 디렉터리 아래의 절대 경로는 상대 경로로 보인다', () => {
    expect(describeTool('Read', { file_path: join(cwd, 'src', 'main', 'A.java') }, cwd)).toBe('Read src/main/A.java');
    expect(describeTool('Edit', { file_path: 'other/B.java' }, cwd)).toBe('Edit other/B.java');
    // 밖의 경로와 이름만 비슷한 옆 폴더는 그대로
    expect(describeTool('Read', { file_path: resolve('/work/repo-other/C.java') }, cwd)).toContain('repo-other/C.java');
  });

  test('작업 디렉터리를 여러 표기로 줄 수 있다(링크를 푼 실제 경로)', () => {
    const real = resolve('/private/work/repo');
    expect(describeTool('Write', { file_path: join(real, 'a.txt') }, [cwd, real])).toBe('Write a.txt');
    expect(describeTool('Write', { file_path: join(cwd, 'a.txt') }, [cwd, real])).toBe('Write a.txt');
  });

  test('명령·검색은 인자를 요약한다', () => {
    expect(describeTool('Bash', { command: 'gradlew test --tests Foo' }, cwd)).toBe('Bash gradlew test --tests Foo');
    expect(describeTool('Grep', { pattern: 'userMetric', path: 'src' }, cwd)).toBe('Grep /userMetric/ in src');
    expect(describeTool('Glob', { pattern: '**/*.java' }, cwd)).toBe('Glob **/*.java');
    expect(describeTool('WebFetch', { url: 'https://example.com' }, cwd)).toBe('WebFetch https://example.com');
    expect(describeTool('Agent', { description: '테스트 찾기', prompt: '길다' }, cwd)).toBe('Agent 테스트 찾기');
    expect(describeTool('TodoWrite', { todos: [] }, cwd)).toBe('TodoWrite (할 일 목록 갱신)');
    expect(describeTool('Other', {}, cwd)).toBe('Other');
    expect(describeTool('mcp__db__query', { sql: 'select 1' }, cwd)).toBe('mcp__db__query {"sql":"select 1"}');
  });

  test('긴 명령은 자른다', () => {
    const d = describeTool('Bash', { command: `echo ${'x'.repeat(500)}` }, cwd);
    expect(d.length).toBeLessThan(240);
    expect(d.endsWith('…')).toBe(true);
  });

  test('여러 줄 명령은 한 줄로', () => {
    expect(describeTool('Bash', { command: 'a\nb' }, cwd)).toBe('Bash a b');
  });

  test('도구 결과의 글과 앞 줄', () => {
    expect(resultText('그대로')).toBe('그대로');
    expect(resultText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }])).toBe('a\nb\n');
    expect(resultText(null)).toBe('');
    expect(firstLines('  a \n b\nc\n', 2)).toBe('a | b');
  });
});

describe('result 읽기', () => {
  test('성공한 result 의 글과 토큰', () => {
    const r = parseResult(
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '  끝  ',
        session_id: 's1',
        num_turns: 3,
        total_cost_usd: 0.5,
        usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
      },
      7,
      1234,
    );
    expect(r).toEqual({
      text: '끝',
      sessionId: 's1',
      error: false,
      costUsd: 0.5,
      turns: 3,
      toolCalls: 7,
      elapsedMs: 1234,
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheCreateTokens: 4,
    });
  });

  test('오류로 끝난 result 는 errors 를 글로 만든다', () => {
    const r = parseResult({ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['턴 상한', '둘째'], num_turns: 80 }, 0, 0);
    expect(r.error).toBe(true);
    expect(r.text).toBe('(오류) error_max_turns 턴 상한 / 둘째');
  });

  test('subtype 이 success 여도 is_error 면 오류다(모델 오류가 이렇게 온다)', () => {
    const r = parseResult(
      { type: 'result', subtype: 'success', is_error: true, result: "There's an issue with the selected model (x)." },
      0,
      0,
    );
    expect(r.error).toBe(true);
    expect(r.text).toContain('issue with the selected model');
  });

  test('빠진 값은 0·null 로', () => {
    const r = parseResult({ type: 'result' }, 0, 0);
    expect(r).toMatchObject({ text: '', sessionId: null, error: false, turns: 0, inputTokens: 0 });
  });
});

describe('권한 방식', () => {
  test('읽기 전용 단계는 허용 목록 밖을 모두 거부하고, 수정 세션은 편집까지 허용한다', () => {
    expect(permissionMode(null, 'ANALYZE', false)).toBe('dontAsk');
    expect(permissionMode(null, 'VERIFY', false)).toBe('dontAsk');
    expect(permissionMode(null, 'FIX', false)).toBe('acceptEdits');
    expect(permissionMode(undefined, 'FIX', true)).toBe('acceptEdits');
  });

  test('작업 공간의 두 방식', () => {
    expect(permissionMode({ mode: 'bypass' }, 'FIX', false)).toBe('bypassPermissions');
    // 확인 후 실행은 acceptEdits 가 아니다 — 그 방식에서는 편집이 묻지 않고 돈다
    expect(permissionMode({ mode: 'ask', decide }, 'FIX', false)).toBe('default');
  });

  test('확인 후 실행이면 고른 MCP 도구도 허용 목록에 넣지 않는다', () => {
    const base = ['Read', 'Grep', 'Glob', 'LS'];
    const mcp = ['mcp__postgres', 'mcp__k8s'];
    expect(allowList(base, mcp, true)).toEqual(base);
    expect(allowList(base, mcp, false)).toEqual([...base, ...mcp]);
    expect(allowList(null, mcp, false)).toEqual(mcp);
    expect(allowList(null, null, false)).toEqual([]);
  });

  test('확인 후 실행에서 묻지 않는 것은 이름만 적은 도구뿐이고, 파일 도구는 경로를 보고 정한다', () => {
    expect([...askFreeNames(['Read', 'Grep', 'Bash(git log:*)', 'Bash', 'TodoWrite'])]).toEqual(['Bash', 'TodoWrite']);
    expect([...askFreeFileTools(['Read', 'Grep', 'Read(./src/**)', 'Bash', 'Write'])]).toEqual(['Read', 'Grep', 'Write']);
    expect(askFreeNames(null).size).toBe(0);
    expect(askFreeFileTools(null).size).toBe(0);
  });
});

describe('금지 목록', () => {
  test('바로 실행이어도 공통 금지는 그대로이고, 수정 단계라 편집은 허용', () => {
    const d = deny('FIX', false);
    expect(d).toContain('Bash(curl:*)');
    expect(d).toContain('Read(**/.env)');
    expect(EDIT_TOOLS.filter((t) => d.includes(t))).toEqual([]);
  });

  test('검증·분석 단계는 편집 도구를 금지한다', () => {
    expect(deny('VERIFY', false)).toEqual(expect.arrayContaining([...EDIT_TOOLS]));
    expect(deny('ANALYZE', false)).toEqual(expect.arrayContaining([...EDIT_TOOLS]));
  });

  test('수정 단계와 플랫폼 관리 세션은 편집 도구를 쓴다', () => {
    for (const tool of EDIT_TOOLS) {
      expect(deny('FIX', false)).not.toContain(tool);
      expect(deny('FIX', true)).not.toContain(tool);
      // 플랫폼 관리는 단계와 무관하다
      expect(deny('ANALYZE', true)).not.toContain(tool);
    }
  });

  test('플랫폼 관리는 권한을 넓히는 API 만 막는다', () => {
    const d = deny('FIX', true);
    for (const api of [
      'api/mcp-servers',
      'api/agent-subagents',
      'api/agent-teams',
      'api/agent-models',
      'api/issues-projects',
      'api/issues-repos',
    ]) {
      expect(d).toContain(`Bash(curl *${api}*)`);
    }
    expect(d.filter((p) => p.includes('api/skills') || p.includes('api/system/status'))).toEqual([]);
    // 구성 묶음 가져오기는 위의 것들을 한꺼번에 바꾼다(MCP 서버 등록·서브/팀 에이전트·모델·대상 프로젝트)
    expect('curl -s -X POST http://127.0.0.1:8777/api/bundle/import --data @b.json').toContain(
      needle(d.find((p) => p.includes('api/bundle'))!),
    );
  });

  test('플랫폼 관리는 프로젝트 설정·이슈 자동화도 바꾸지 못한다(3.4.0)', () => {
    const d = deny('FIX', true);
    expect(d).toContain('Bash(curl *api/project-settings*)');
    expect(d).toContain('Bash(curl *api/issue-automation*)');
    // 사람 확인으로만 하는 병합(3.5.0)
    expect(d).toContain('Bash(curl *api/issues-merge*)');
    expect('curl -s -X POST "http://127.0.0.1:8777/api/issue-automation?which=review&on=true"').toContain(
      needle(d.find((p) => p.includes('api/issue-automation'))!),
    );
  });

  test('플랫폼 관리는 자동 병합 설정·통계·배포 브랜치 자동 병합도 부르지 못한다(3.7.0 — 하위 경로 포함)', () => {
    const d = deny('FIX', true);
    const automation = needle(d.find((p) => p.includes('api/issue-automation'))!);
    const projectSettings = needle(d.find((p) => p.includes('api/project-settings'))!);
    for (const cmd of [
      'curl -s -X POST http://127.0.0.1:8777/api/issue-automation -d which=autoMerge -d value=on',
      'curl -s -X POST http://127.0.0.1:8777/api/issue-automation -H "Origin: http://127.0.0.1:8777" -d which=mergeResume -d project=a/b',
      'curl -s "http://127.0.0.1:8777/api/issue-automation/stats?days=30"',
    ]) {
      expect(cmd).toContain(automation);
    }
    expect('curl -s -X POST http://127.0.0.1:8777/api/project-settings -d path=a/b -d autoMergeDeploy=true').toContain(projectSettings);
  });

  test('금지 패턴은 부분 문자열이라 하위 경로도 덮는다', () => {
    const d = deny('FIX', true);
    const projects = d.find((p) => p.includes('api/issues-projects'))!;
    expect('curl -s -X POST http://localhost:8777/api/issues-projects/set -d path=a/b').toContain(needle(projects));
    for (const api of ['api/issues-start', 'api/issues-list']) {
      expect(`curl -s -X POST http://localhost:8777/${api} -d project=a/b`).toContain(needle(d.find((p) => p.includes(api))!));
    }
  });

  test('플랫폼 관리는 작업 공간 API 를 통째로 못 부른다', () => {
    const pattern = deny('FIX', true).find((p) => p.includes('api/workspaces'))!;
    for (const command of [
      'curl -s -X POST http://127.0.0.1:8777/api/workspaces -d id=2 -d mode=bypass',
      'curl -s -X POST http://127.0.0.1:8777/api/workspaces/2/delete',
      'curl -s -X POST http://127.0.0.1:8777/api/workspaces/approvals/7 -d allow=true',
      'curl -s -X POST http://127.0.0.1:8777/api/workspaces/turns/3/revert',
    ]) {
      expect(command).toContain(needle(pattern));
    }
    // 플랫폼 관리가 아닌 세션은 curl 자체가 막혀 있다
    expect(deny('FIX', false)).not.toContain(pattern);
  });

  test('플랫폼 관리가 아닌 세션은 curl·wget 을 못 쓴다', () => {
    for (const stage of STAGES) {
      expect(deny(stage, false)).toContain('Bash(curl:*)');
      expect(deny(stage, false)).toContain('Bash(wget:*)');
    }
  });

  test('플랫폼 관리는 curl 전체가 아니라 상태를 바꾸는 API 를 막는다', () => {
    const d = deny('FIX', true);
    expect(d).not.toContain('Bash(curl:*)');
    expect(d).not.toContain('Bash(wget:*)');
    for (const api of [
      'api/maintain',
      'api/system/restart',
      'api/system/shutdown',
      'api/system/import',
      'api/issues-reply',
      'api/issues-create',
      'api/issues-command',
    ]) {
      expect(d).toContain(`Bash(curl *${api}*)`);
    }
  });

  test('모든 세션이 .env 를 못 읽고, 예시 파일은 막지 않는다', () => {
    for (const stage of STAGES) {
      for (const maintain of [false, true]) {
        const d = deny(stage, maintain);
        for (const pattern of ['Read(./.env)', 'Read(**/.env)', 'Read(//**/.env)', 'Bash(cat *.env)', 'Bash(grep *.env *)']) {
          expect(d).toContain(pattern);
        }
        expect(d.filter((p) => p.includes('example') || p.includes('template'))).toEqual([]);
      }
    }
  });

  test('PowerShell·푸시·서브 에이전트·팀 도구', () => {
    const d = deny('FIX', true);
    expect(d).toContain('PowerShell');
    expect(d).toContain('Bash(git push:*)');
    expect(deny('FIX', false)).not.toContain('Bash(git push:*)');
    expect(d).not.toContain('Agent');
    expect(d).not.toContain('SendMessage');
    const off = disallowedTools('FIX', false, false, false);
    // Workflow 도 에이전트를 띄우므로 서브 에이전트와 함께 끈다
    expect(off).toEqual(expect.arrayContaining(['Agent', 'Task', 'Workflow', 'SendMessage', 'TeamCreate', 'TeamDelete']));
    expect(disallowedTools('FIX', false, false, true)).not.toContain('SendMessage');
    expect(disallowedTools('FIX', false, true, false)).not.toContain('Agent');
  });

  test('세션 밖에 남거나 밖으로 내보내는 도구는 어떤 세션도 못 쓴다', () => {
    for (const stage of STAGES) {
      for (const maintain of [false, true]) {
        expect(deny(stage, maintain)).toEqual(
          expect.arrayContaining([
            'CronCreate',
            'RemoteTrigger',
            'ScheduleWakeup',
            'PushNotification',
            'PublishPlugin',
            'EnterWorktree',
            'AskUserQuestion',
          ]),
        );
      }
    }
    // 긴 빌드를 기다리는 도구는 남긴다
    expect(deny('FIX', false)).not.toContain('Monitor');
  });
});

describe('PR 리뷰(REVIEW) 단계', () => {
  test('읽기 전용이다: 허용 목록 밖은 모두 거부', () => {
    expect(permissionMode(null, 'REVIEW', false)).toBe('dontAsk');
    expect(stageNote('REVIEW')).toBe('');
    expect(skillStageKey('REVIEW', 'agent')).toBe('review');
  });

  test('금지: 편집·밖으로 나가는 길(웹·gh·원격 git·curl)과 공통 금지', () => {
    const d = deny('REVIEW', false);
    expect(d).toEqual(expect.arrayContaining([...EDIT_TOOLS]));
    expect(d).toEqual(
      expect.arrayContaining([
        'WebFetch',
        'WebSearch',
        'Bash(gh:*)',
        'Bash(git push:*)',
        'Bash(git fetch:*)',
        'Bash(git pull:*)',
        'Bash(curl:*)',
        'Bash(wget:*)',
      ]),
    );
    expect(d).toEqual(
      expect.arrayContaining(['PowerShell', 'Read(**/.env)', 'Bash(cat *.env)', 'CronCreate', 'EnterWorktree', 'AskUserQuestion']),
    );
    // 다른 읽기 전용 단계에는 리뷰만의 금지가 붙지 않는다
    expect(deny('VERIFY', false)).not.toContain('WebFetch');
    expect(deny('ANALYZE', false)).not.toContain('Bash(git fetch:*)');
  });

  test('금지: 작업트리 밖을 읽는 길 — `git diff --no-index` 와 홈의 흔한 비밀 자리(3.8.2 부터 모든 세션 공통)', () => {
    const d = deny('REVIEW', false);
    // 허용한 `git diff` 로 저장소와 무관한 파일을 읽지 못하게(옵션이 앞에 끼어도)
    expect(d).toEqual(expect.arrayContaining(['Bash(git diff --no-index:*)', 'Bash(git diff * --no-index*)']));
    expect(d).toEqual(expect.arrayContaining([...HOME_SECRET_READS]));
  });

  test('서브·팀 에이전트는 설정 토글과 무관하게 금지', () => {
    // 둘 다 허용으로 둔 설치에서도
    const d = disallowedTools('REVIEW', false, true, true);
    expect(d).toEqual(expect.arrayContaining(['Agent', 'Task', 'Workflow', 'SendMessage', 'TeamCreate', 'TeamDelete']));
    // 다른 단계는 토글을 따른다
    expect(disallowedTools('VERIFY', false, true, true)).not.toContain('Agent');
  });

  test('허용 목록은 작업트리 안의 읽기 도구와 읽기 전용 git 뿐이다', () => {
    expect([...REVIEW_TOOLS]).toEqual([
      'Read(./**)',
      'Grep(./**)',
      'Glob(./**)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
      'Bash(git show:*)',
      'Bash(git merge-base:*)',
      'Bash(git rev-parse:*)',
      'Bash(git blame:*)',
      'Bash(git status:*)',
    ]);
    // 넓히면 쓰기가 열리는 것(`sort -o`·`git branch -m`)은 넣지 않는다
    expect(REVIEW_TOOLS.filter((t) => /sort|uniq|git branch|git add|git checkout/.test(t))).toEqual([]);
    // 이름만 적은 파일 도구가 다시 들어오면 작업트리 밖도 읽힌다
    expect(REVIEW_TOOLS.filter((t) => READ_FILE_TOOLS.includes(t) || WRITE_FILE_TOOLS.includes(t))).toEqual([]);
    // 금지 목록과 겹치지 않는다(겹치면 금지가 이긴다)
    expect(REVIEW_TOOLS.filter((t) => deny('REVIEW', false).includes(t))).toEqual([]);
  });
});

describe('모든 세션의 읽기 금지(3.8.2)', () => {
  test('core 기본 금지의 홈 비밀 자리(SECRET_READS)를 dev 도 모두 막는다(dev 엔진은 core 실행기를 쓰지 않는다)', () => {
    // core 에 자리가 더해지면 이 시험이 실패한다. dev 의 HOME_SECRET_READS(또는 알림 폴더 금지)에 같은 자리를 더한다
    expect([...HOME_SECRET_READS, FORGESTEAD_HOME_READ]).toEqual(expect.arrayContaining([...CORE_SECRET_READS]));
    expect(CORE_SECRET_READS).toHaveLength(12);
  });

  test('홈의 비밀 자리·플랫폼 알림 폴더·`git diff --no-index` 는 어느 세션이든 막는다', () => {
    expect([...HOME_SECRET_READS]).toEqual([
      'Read(~/.ssh/**)',
      'Read(~/.config/gh/**)',
      'Read(~/.git-credentials)',
      'Read(~/.netrc)',
      'Read(~/.aws/**)',
      'Read(~/.claude/.credentials.json)',
      'Read(~/.npmrc)',
      'Read(~/.docker/config.json)',
      'Read(~/.gnupg/**)',
      'Read(~/.pypirc)',
      'Read(~/.config/git/credentials)',
    ]);
    expect(FORGESTEAD_HOME_READ).toBe('Read(~/.forgestead/**)');
    for (const stage of STAGES) {
      for (const maintain of [false, true]) {
        const d = deny(stage, maintain);
        expect(d).toEqual(
          expect.arrayContaining([
            ...HOME_SECRET_READS,
            FORGESTEAD_HOME_READ,
            'Bash(git diff --no-index:*)',
            'Bash(git diff * --no-index*)',
          ]),
        );
      }
    }
  });

  test('허용한 읽기 전용 git 으로 밖의 파일을 읽거나 쓰는 꼴을 막는다(PR #46 검수)', () => {
    // Claude Code 의 Bash 규칙: `Bash(접두:*)` 는 접두, 그 밖의 `*` 는 아무 글자열(공백 포함)
    const rx = (rule: string) => {
      const body = rule.slice(5, -1);
      const src = body.endsWith(':*')
        ? `${body.slice(0, -2).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*`
        : body
            .split('*')
            .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
            .join('.*');
      return new RegExp(`^${src}$`);
    };
    const bash = deny('REVIEW', false).filter((t) => t.startsWith('Bash(git '));
    const blocked = (command: string) => bash.some((rule) => rx(rule).test(command));
    for (const command of [
      'git diff --no-index /dev/null .env',
      'git diff --stat --no-index a b',
      'git diff .env /dev/null',
      'git diff -- /dev/null /etc/hosts',
      'git blame --contents=.env -- a.txt',
      'git blame -w --contents /etc/hosts a.txt',
      'git diff --output=/tmp/x HEAD',
      'git log -p --output=/tmp/x',
      'git show HEAD --output /tmp/x',
    ]) {
      expect(blocked(command), command).toBe(true);
    }
    for (const command of [
      'git diff HEAD~1',
      'git diff abc...HEAD -- src',
      'git blame a.txt',
      'git log --oneline -5',
      'git show HEAD:a.txt',
    ]) {
      expect(blocked(command), command).toBe(false);
    }
    // 모든 세션에 같은 금지
    for (const stage of STAGES) {
      expect(deny(stage, true)).toEqual(expect.arrayContaining(bash.filter((t) => !/git (push|fetch|pull)/.test(t))));
    }
  });

  test('작업 폴더 안의 `.claude/settings.local.json` 은 어느 세션도 쓰지 못한다(PR #46 검수)', () => {
    for (const stage of STAGES) {
      for (const maintain of [false, true]) {
        expect(deny(stage, maintain)).toEqual(
          expect.arrayContaining(['Edit(**/.claude/settings.local.json)', 'Write(**/.claude/settings.local.json)']),
        );
      }
    }
    // 올라가는 settings.json 은 막지 않는다(PR diff 에 보이고 리뷰 설정 파일 가드가 사람에게 넘긴다)
    expect(deny('FIX', false).filter((t) => t.includes('.claude/settings.json'))).toEqual([]);
  });

  test('설정한 알림 폴더(FORGESTEAD_RUN_DIR)는 절대 경로 규칙으로도 막는다', () => {
    const runDir = resolve('/opt/fs-run');
    const d = disallowedTools('FIX', false, true, true, { runDir });
    expect(d).toContain(FORGESTEAD_HOME_READ);
    // 이 OS 의 절대 경로 꼴(Windows 는 //c/…)
    expect(d).toContain(`Read(${denyDirRules(runDir)[0]})`);
    // 비우면 홈 아래만
    expect(
      disallowedTools('FIX', false, true, true, { runDir: null }).filter((t) => t.startsWith('Read(//') && !t.includes('.env')),
    ).toEqual([]);
  });

  test('알림 폴더 경로에 문법 글자가 있어도 금지가 빠지지 않는다(PR #46 리뷰)', () => {
    for (const runDir of [resolve('/opt/forgestead (shared)/run'), resolve('/opt/fs [1]/run'), resolve('/opt/fs*/run')]) {
      const reads = forgesteadReads(runDir);
      // 홈 아래 금지 + 그 폴더의 절대 경로 금지가 적어도 하나
      expect(reads[0]).toBe(FORGESTEAD_HOME_READ);
      expect(reads.length, runDir).toBeGreaterThan(1);
      expect(
        reads.slice(1).every((r) => r.startsWith('Read(//') && r.endsWith('/**)')),
        runDir,
      ).toBe(true);
      for (const stage of STAGES) {
        expect(disallowedTools(stage, false, true, true, { runDir })).toEqual(expect.arrayContaining(reads));
      }
    }
  });
});

describe('파일 도구를 작업 폴더 안으로 묶기(3.8.2)', () => {
  test('이름만 적은 파일 도구는 `./**` 로 바뀌고, 다른 도구와 이미 규칙이 붙은 것은 그대로다', () => {
    expect(scopeFileTools(['Read', 'Grep', 'Glob', 'LS', 'Bash(git log:*)', 'Read(./src/**)', 'mcp__db', 'WebFetch'])).toEqual([
      'Read(./**)',
      'Grep(./**)',
      'Glob(./**)',
      'LS(./**)',
      'Bash(git log:*)',
      'Read(./src/**)',
      'mcp__db',
      'WebFetch',
    ]);
    expect(scopeFileTools(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])).toEqual([
      'Edit(./**)',
      'Write(./**)',
      'MultiEdit(./**)',
      'NotebookEdit(./**)',
    ]);
    expect(scopeFileTools(null)).toEqual([]);
  });

  test('밖의 읽을 자리는 읽기 도구에만, 쓰는 자리는 읽기·쓰기 도구에 절대 경로 규칙으로', () => {
    const ref = resolve('/work/shop__ref/main');
    const tmp = resolve('/work/maintain-tmp');
    const [r, t] = [dirRules(ref)[0]!, dirRules(tmp)[0]!];
    const out = scopeFileTools(['Read', 'Grep', 'Write', 'Bash(git log:*)'], { readDirs: [ref], writeDirs: [tmp] });
    expect(out).toEqual([
      'Read(./**)',
      `Read(${r})`,
      `Read(${t})`,
      'Grep(./**)',
      `Grep(${r})`,
      `Grep(${t})`,
      'Write(./**)',
      `Write(${t})`,
      'Bash(git log:*)',
    ]);
    // 참고 저장소에는 쓰지 못한다
    expect(out).not.toContain(`Write(${r})`);
  });

  test('이름만 적은 파일 도구가 결과에 남지 않는다(어떤 설정이 와도)', () => {
    const configured = ['Read', 'Grep', 'Glob', 'LS', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash(npm test:*)'];
    const out = scopeFileTools(configured, { readDirs: [resolve('/r')], writeDirs: [resolve('/w')] });
    expect(out.filter((t) => READ_FILE_TOOLS.includes(t) || WRITE_FILE_TOOLS.includes(t))).toEqual([]);
  });

  test('경로 규칙: POSIX 는 `//<절대 경로>/**`, Windows 는 드라이브를 `//c/…` 로, 쓸 수 없는 경로는 빈 목록', () => {
    // 없는 최상위 폴더를 쓴다(macOS 의 /home 은 자동 마운트라 실제 경로를 구하는 데 몇 초가 걸릴 수 있다)
    expect(dirRules('/dev-agent-none/u/work/ref', false)).toEqual(['//dev-agent-none/u/work/ref/**']);
    expect(dirRules('/dev-agent-none/u/work/ref/', false)).toEqual(['//dev-agent-none/u/work/ref/**']);
    expect(dirRules('C:\\Users\\u\\work\\ref', true)).toEqual(['//c/Users/u/work/ref/**']);
    expect(dirRules('relative/dir', false)).toEqual([]);
    expect(dirRules('\\\\server\\share\\x', true)).toEqual([]);
    // gitignore 문법 글자가 든 폴더는 허용 규칙을 만들지 않는다(더 넓게 열리지 않게 — 빠지는 쪽이 안전하다)
    for (const odd of ['/w/a*b', '/w/a?b', '/w/[x]', '/w/a\\b', '/']) {
      expect(dirRules(odd, false)).toEqual([]);
    }
    // 괄호·중괄호·가운데의 `!` 는 gitignore 에서 보통 글자다(Claude Code 문서: `Edit(./Finance (2024)/**)` 는 이름 그대로 맞는다)
    expect(dirRules('/w/Finance (2024)', false)).toEqual(['//w/Finance (2024)/**']);
    expect(dirRules('/w/{a,b}/x!y', false)).toEqual(['//w/{a,b}/x!y/**']);
  });

  test('금지 규칙은 빠지지 않는다: 문법 글자는 `\\` 로 무른 꼴과 `?` 로 바꾼 꼴을 함께 만든다', () => {
    expect(denyDirRules('/x/run', false)).toEqual(['//x/run/**']);
    // 괄호는 보통 글자라 그대로(PR #46 리뷰의 예)
    expect(denyDirRules('/Users/kim/forgestead (shared)/run', false)).toEqual(['//Users/kim/forgestead (shared)/run/**']);
    expect(denyDirRules('/x/run [1]', false)).toEqual(['//x/run \\[1\\]/**', '//x/run ?1?/**']);
    expect(denyDirRules('/x/a*b?c', false)).toEqual(['//x/a\\*b\\?c/**', '//x/a?b?c/**']);
    // POSIX 이름 안의 역슬래시
    expect(denyDirRules('/x/a\\b', false)).toEqual(['//x/a\\\\b/**', '//x/a?b/**']);
    expect(denyDirRules('C:\\Users\\kim\\fs [shared]\\run', true)).toEqual([
      '//c/Users/kim/fs \\[shared\\]/run/**',
      '//c/Users/kim/fs ?shared?/run/**',
    ]);
    // 어떤 꼴로도 비지 않는다 — 만들 수 없는 것은 절대 경로가 아닌 것과 네트워크 경로뿐(경고를 남긴다)
    for (const dir of ['/x/(a)', '/x/{b}', '/x/!c', '/x/*', '/x/[', '/x/]', '/x/?']) {
      expect(denyDirRules(dir, false).length, dir).toBeGreaterThan(0);
    }
    expect(denyDirRules('relative/run', false)).toEqual([]);
    expect(denyDirRules('\\\\server\\share\\run', true)).toEqual([]);
  });

  test('경로 규칙: 링크를 푼 실제 경로가 다르면 둘 다(macOS /var → /private/var)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dev-agent-rules-'));
    try {
      const real = realpathSync.native(tmp);
      const rules = dirRules(tmp);
      expect(rules[0]).toStartWith('//');
      expect(rules[0]).toEndWith('/**');
      expect(rules).toContain(dirRules(real)[0]!);
      expect(rules.length).toBe(real === tmp ? 1 : 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('「확인 후 실행」의 파일 도구 경로 판정(3.8.2)', () => {
  test('도구마다 닿는 경로', () => {
    expect(fileToolPaths('Read', { file_path: 'a.txt' })).toEqual(['a.txt']);
    expect(fileToolPaths('Write', { file_path: '/x/a.txt', content: '' })).toEqual(['/x/a.txt']);
    expect(fileToolPaths('NotebookEdit', { notebook_path: 'n.ipynb' })).toEqual(['n.ipynb']);
    // 경로 없는 검색은 작업 폴더
    expect(fileToolPaths('Grep', { pattern: 'x' })).toEqual(['.']);
    expect(fileToolPaths('Glob', { pattern: '**/*.ts', path: 'src' })).toEqual(['src']);
    // 알 수 없으면 null(묻는다)
    expect(fileToolPaths('Read', {})).toBeNull();
    expect(fileToolPaths('Read', null)).toBeNull();
    expect(fileToolPaths('Bash', { command: 'ls' })).toBeNull();
    // Glob 은 패턴의 고정된 앞부분이 가리키는 자리를 본다(절대·`~` 패턴은 그 자리, 아니면 path 아래)
    expect(fileToolPaths('Glob', { pattern: '/etc/**' })).toEqual(['/etc']);
    expect(fileToolPaths('Glob', { pattern: '/work/repo/src/**/*.ts', path: 'ignored' })).toEqual(['/work/repo/src']);
    expect(fileToolPaths('Glob', { pattern: '~/.ssh/*' })).toEqual(['~/.ssh']);
    expect(fileToolPaths('Glob', { pattern: '../other/**' })).toEqual([join('.', '../other')]);
    expect(fileToolPaths('Glob', { pattern: 'lib/*.js', path: 'pkg' })).toEqual([join('pkg', 'lib')]);
    expect(fileToolPaths('Glob', { pattern: '/**/*.pem' })).toEqual(['/']);
    // 글롭 조각 뒤의 `..`, 다른 OS 의 절대 경로는 알 수 없어 null(밖으로 본다)
    expect(fileToolPaths('Glob', { pattern: 'src/**/../../x' })).toBeNull();
    if (process.platform !== 'win32') {
      expect(fileToolPaths('Glob', { pattern: 'C:\\Users\\*' })).toBeNull();
    }
  });

  test('Glob 의 판정: 작업 폴더 안을 가리키는 절대 패턴은 안, 밖을 가리키면 밖', () => {
    const cwd = resolve('/dev-agent-none/work/repo');
    for (const pattern of [`${cwd}/src/**/*.ts`, '**/*.md', 'src/*.ts']) {
      expect(fileCallInScope('Glob', { pattern }, cwd), pattern).toBe(true);
    }
    for (const pattern of ['/etc/**', '~/.ssh/*', '../other/**', 'src/../../x', 'src/**/../../x', '/**/*.pem']) {
      expect(fileCallInScope('Glob', { pattern }, cwd), pattern).toBe(false);
    }
  });

  test('안·밖: 상대 경로·`..`·홈·링크', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dev-agent-inside-')));
    try {
      const cwd = join(root, 'work');
      const outside = join(root, 'outside');
      mkdirSync(join(cwd, 'src'), { recursive: true });
      mkdirSync(outside);
      writeFileSync(join(outside, 'secret.txt'), 'x');
      expect(insideDirs('src/a.ts', cwd, [cwd])).toBe(true);
      expect(insideDirs(join(cwd, 'new', 'file.txt'), cwd, [cwd])).toBe(true); // 아직 없는 파일
      expect(insideDirs('.', cwd, [cwd])).toBe(true);
      expect(insideDirs('../outside/secret.txt', cwd, [cwd])).toBe(false);
      expect(insideDirs(join(outside, 'secret.txt'), cwd, [cwd])).toBe(false);
      expect(insideDirs(join(outside, 'secret.txt'), cwd, [cwd, outside])).toBe(true);
      expect(insideDirs('~/.zsh_history', cwd, [cwd])).toBe(false);
      // 이름만 비슷한 옆 폴더
      mkdirSync(`${cwd}-other`);
      expect(insideDirs(`${cwd}-other/a.txt`, cwd, [cwd])).toBe(false);
      // 작업 폴더 안의 링크가 밖을 가리키면 밖이다(Windows 는 링크를 만들 권한이 없을 수 있어 건너뛴다)
      if (process.platform !== 'win32') {
        symlinkSync(outside, join(cwd, 'link'));
        expect(insideDirs('link/secret.txt', cwd, [cwd])).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('읽는 도구는 읽는 자리까지, 쓰는 도구는 쓰는 자리만', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dev-agent-scope-')));
    try {
      const cwd = join(root, 'work');
      const ref = join(root, 'ref');
      const tmp = join(root, 'tmp');
      for (const d of [cwd, ref, tmp]) {
        mkdirSync(d);
      }
      const scope = { readDirs: [ref], writeDirs: [tmp] };
      expect(fileCallInScope('Read', { file_path: join(ref, 'a') }, cwd, scope)).toBe(true);
      expect(fileCallInScope('Grep', { pattern: 'x', path: tmp }, cwd, scope)).toBe(true);
      expect(fileCallInScope('Write', { file_path: join(tmp, 'a') }, cwd, scope)).toBe(true);
      expect(fileCallInScope('Write', { file_path: join(ref, 'a') }, cwd, scope)).toBe(false);
      expect(fileCallInScope('Read', { file_path: join(root, 'b') }, cwd, scope)).toBe(false);
      expect(fileCallInScope('Glob', { pattern: `${root}/**` }, cwd, scope)).toBe(false);
      expect(fileCallInScope('Read', {}, cwd, scope)).toBe(false);
      expect(fileCallInScope('Glob', { pattern: '**/*.md' }, cwd, {})).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('범위 지킴 훅의 판단(3.8.2, PR #46 검수)', () => {
  const cwd = resolve('/dev-agent-none/work/repo');
  const config = resolve('/dev-agent-none/u/.claude');
  const sid = '11111111-2222-4333-8444-555555555555';
  const ctx = { cwd, scope: { readDirs: [resolve('/dev-agent-none/work/ref')], writeDirs: [] }, sessionIds: [sid], configDir: config };

  test('파일 도구만 본다: 안·연 자리·같은 세션의 넘친 출력은 두고, 그 밖은 거부', () => {
    expect(scopeGuardDecision('Bash', { command: 'cat /etc/hosts' }, ctx)).toBeNull();
    expect(scopeGuardDecision('mcp__fs__read', { path: '/etc/hosts' }, ctx)).toBeNull();
    expect(scopeGuardDecision('Read', { file_path: 'src/a.ts' }, ctx)).toBe('allow');
    expect(scopeGuardDecision('Grep', { pattern: 'x' }, ctx)).toBe('allow');
    expect(scopeGuardDecision('Read', { file_path: resolve('/dev-agent-none/work/ref/a.ts') }, ctx)).toBe('allow');
    expect(scopeGuardDecision('Read', { file_path: `${config}/projects/-x/${sid}/tool-results/b.txt` }, ctx)).toBe('allow');
    for (const [tool, input] of [
      ['Read', { file_path: '/etc/hosts' }],
      ['Read', { file_path: '~/.zsh_history' }],
      ['Read', { file_path: '../other/.env.local' }],
      ['Read', {}],
      ['Grep', { pattern: 'token', path: '/dev-agent-none' }],
      ['Glob', { pattern: '/dev-agent-none/**/*.pem' }],
      ['Write', { file_path: resolve('/dev-agent-none/work/ref/a.ts'), content: '' }],
      ['Edit', { file_path: '/tmp/x', old_string: 'a', new_string: 'b' }],
      ['Read', { file_path: `${config}/projects/-x/99999999-2222-4333-8444-555555555555/tool-results/b.txt` }],
    ] as const) {
      expect(scopeGuardDecision(tool, input, ctx), `${tool} ${JSON.stringify(input)}`).toBe('deny');
    }
  });

  test('훅 입력의 session_id(포크)도 넘친 출력의 주인으로 본다', () => {
    const fork = '22222222-2222-4333-8444-555555555555';
    const file = { file_path: `${config}/projects/-x/${fork}/tool-results/b.txt` };
    expect(scopeGuardDecision('Read', file, ctx)).toBe('deny');
    expect(scopeGuardDecision('Read', file, { ...ctx, sessionIds: [sid, fork] })).toBe('allow');
  });

  test('설정에 일부러 적은 경로 규칙의 자리(고정된 앞부분)', () => {
    expect(
      explicitRuleRoots(
        ['Read(//opt/docs/**)', 'Write(//tmp/out/**)', 'Read(./src/**)', 'Read(/src/**)', 'Read', 'Bash(git log:*)', 'Read(!x)', 'mcp__a'],
        false,
      ),
    ).toEqual({ readDirs: ['/opt/docs'], writeDirs: ['/tmp/out'] });
    // `~/` 는 이 PC 의 홈 아래(이 OS 의 경로 꼴)
    expect(explicitRuleRoots(['Grep(~/notes/*.md)']).readDirs).toEqual([join(homedir(), 'notes')]);
    expect(explicitRuleRoots(['Read(//opt/a.txt)'], false).readDirs).toEqual(['/opt/a.txt']);
    expect(explicitRuleRoots(['Read(//c/docs/**)'], true).readDirs).toEqual(['C:\\docs']);
    expect(explicitRuleRoots(null)).toEqual({ readDirs: [], writeDirs: [] });
  });
});

describe('「확인 후 실행」의 넘친 출력 파일(3.8.2)', () => {
  test('이 세션의 tool-results 아래를 읽는 Read 만 묻지 않는다', () => {
    const config = resolve('/dev-agent-none/u/.claude');
    const sid = '11111111-2222-4333-8444-555555555555';
    const own = (file_path: string, tool = 'Read', session = sid) => ownToolResult(tool, { file_path }, '/work/repo', session, config);
    expect(own(`${config}/projects/-work-repo/${sid}/tool-results/b47sqxywg.txt`)).toBe(true);
    // 다른 세션·다른 폴더·위로 빠져나가는 경로·Read 아닌 도구는 아니다
    expect(own(`${config}/projects/-work-repo/99999999-2222-4333-8444-555555555555/tool-results/x.txt`)).toBe(false);
    expect(own(`${config}/projects/-work-repo/${sid}/memory/x.md`)).toBe(false);
    expect(own(`${config}/projects/-work-repo/${sid}/tool-results/../../../../.credentials.json`)).toBe(false);
    expect(own(`${config}/.credentials.json`)).toBe(false);
    expect(own(`${config}/projects/-work-repo/${sid}/tool-results/b.txt`, 'Write')).toBe(false);
    expect(own(`${config}/projects/-work-repo/${sid}/tool-results/b.txt`, 'Read', '')).toBe(false);
    expect(ownToolResult('Read', {}, '/work/repo', sid, config)).toBe(false);
  });

  test('비슷한 이름·다른 깊이·위로 빠져나가는 경로는 열지 않는다', () => {
    const config = resolve('/dev-agent-none/u/.claude');
    const sid = '11111111-2222-4333-8444-555555555555';
    const own = (file_path: string) => ownToolResult('Read', { file_path }, '/work/repo', sid, config);
    for (const path of [
      // 세션 id 가 앞만 같거나 덧붙은 것
      `${config}/projects/-work-repo/${sid}x/tool-results/a.txt`,
      `${config}/projects/-work-repo/${sid.slice(0, 8)}/tool-results/a.txt`,
      // 폴더 이름이 비슷한 것
      `${config}/projects/-work-repo/${sid}/tool-results-x/a.txt`,
      `${config}/projects/-work-repo/${sid}/tool-resultsx/a.txt`,
      `${config}/projects/-work-repo/${sid}/subagents/tool-results/a.txt`,
      // 깊이가 다른 것(slug 자리가 둘)
      `${config}/projects/a/b/${sid}/tool-results/a.txt`,
      `${config}/projects/${sid}/tool-results/a.txt`,
      // 폴더 자체(파일 아님)와 projects 밖
      `${config}/projects/-work-repo/${sid}/tool-results`,
      `${config}-other/projects/-work-repo/${sid}/tool-results/a.txt`,
      resolve(`/tmp/projects/-work-repo/${sid}/tool-results/a.txt`),
      // `..` 로 다른 세션·설정 폴더로
      `${config}/projects/-work-repo/${sid}/tool-results/../../99999999-2222-4333-8444-555555555555/tool-results/a.txt`,
      `${config}/projects/-work-repo/${sid}/tool-results/../../../../settings.json`,
      // 상대 경로는 작업 폴더 기준이다
      `projects/-work-repo/${sid}/tool-results/a.txt`,
    ]) {
      expect(own(path), path).toBe(false);
    }
  });

  test('링크를 푼 실제 경로로 본다: tool-results 안의 링크가 밖을 가리키면 열지 않는다', () => {
    if (process.platform === 'win32') {
      return; // Windows 는 링크를 만들 권한이 없을 수 있다
    }
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dev-agent-own-')));
    try {
      const sid = '11111111-2222-4333-8444-555555555555';
      const config = join(root, '.claude');
      const results = join(config, 'projects', '-work-repo', sid, 'tool-results');
      const secret = join(root, 'secret');
      mkdirSync(results, { recursive: true });
      mkdirSync(secret);
      writeFileSync(join(results, 'a.txt'), 'x');
      writeFileSync(join(secret, 'token.txt'), 'x');
      symlinkSync(secret, join(results, 'link'));
      symlinkSync(join(secret, 'token.txt'), join(results, 'file-link.txt'));
      const own = (file_path: string) => ownToolResult('Read', { file_path }, join(root, 'work'), sid, config);
      expect(own(join(results, 'a.txt'))).toBe(true);
      expect(own(join(results, 'link', 'token.txt'))).toBe(false);
      expect(own(join(results, 'file-link.txt'))).toBe(false);
      // 다른 세션의 tool-results 를 가리키는 링크도
      const other = join(config, 'projects', '-work-repo', '99999999-2222-4333-8444-555555555555', 'tool-results');
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, 'b.txt'), 'x');
      symlinkSync(join(other, 'b.txt'), join(results, 'other.txt'));
      expect(own(join(results, 'other.txt'))).toBe(false);
      // 설정 폴더가 링크여도(실제 경로 기준) 같은 세션 자리는 연다
      symlinkSync(config, join(root, 'config-link'));
      expect(ownToolResult('Read', { file_path: join(results, 'a.txt') }, root, sid, join(root, 'config-link'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
