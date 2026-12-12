import { locateClaude } from '@forgestead/agent-core/claude/locator.ts';
import { describeTool, firstLines, parseResult, resultText } from '@forgestead/agent-core/claude/stream.ts';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Stage } from '../src/agent/coding-agent.ts';
import { allowList, askFreeNames, disallowedTools, EDIT_TOOLS, permissionMode, REVIEW_SECRET_READS, REVIEW_TOOLS, skillStageKey, stageNote } from '../src/agent/claude/tools.ts';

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
    const r = parseResult({ type: 'result', subtype: 'success', is_error: true, result: "There's an issue with the selected model (x)." }, 0, 0);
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

  test('확인 후 실행에서 묻지 않는 것은 이름만 적은 도구뿐이다', () => {
    expect([...askFreeNames(['Read', 'Grep', 'Bash(git log:*)', 'Bash'])]).toEqual(['Read', 'Grep', 'Bash']);
    expect(askFreeNames(null).size).toBe(0);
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
    for (const api of ['api/mcp-servers', 'api/agent-subagents', 'api/agent-teams', 'api/agent-models', 'api/issues-projects', 'api/issues-repos']) {
      expect(d).toContain(`Bash(curl *${api}*)`);
    }
    expect(d.filter((p) => p.includes('api/skills') || p.includes('api/system/status'))).toEqual([]);
    // 구성 묶음 가져오기는 위의 것들을 한꺼번에 바꾼다(MCP 서버 등록·서브/팀 에이전트·모델·대상 프로젝트)
    expect('curl -s -X POST http://127.0.0.1:8777/api/bundle/import --data @b.json').toContain(needle(d.find((p) => p.includes('api/bundle'))!));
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
    for (const api of ['api/maintain', 'api/system/restart', 'api/system/shutdown', 'api/system/import', 'api/issues-reply', 'api/issues-create', 'api/issues-command']) {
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
          expect.arrayContaining(['CronCreate', 'RemoteTrigger', 'ScheduleWakeup', 'PushNotification', 'PublishPlugin', 'EnterWorktree', 'AskUserQuestion']),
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
      expect.arrayContaining(['WebFetch', 'WebSearch', 'Bash(gh:*)', 'Bash(git push:*)', 'Bash(git fetch:*)', 'Bash(git pull:*)', 'Bash(curl:*)', 'Bash(wget:*)']),
    );
    expect(d).toEqual(expect.arrayContaining(['PowerShell', 'Read(**/.env)', 'Bash(cat *.env)', 'CronCreate', 'EnterWorktree', 'AskUserQuestion']));
    // 다른 읽기 전용 단계에는 리뷰만의 금지가 붙지 않는다
    expect(deny('VERIFY', false)).not.toContain('WebFetch');
    expect(deny('ANALYZE', false)).not.toContain('Bash(git fetch:*)');
  });

  test('금지: 작업트리 밖을 읽는 길 — `git diff --no-index` 와 홈의 흔한 비밀 자리', () => {
    const d = deny('REVIEW', false);
    // 허용한 `git diff` 로 저장소와 무관한 파일을 읽지 못하게(옵션이 앞에 끼어도)
    expect(d).toEqual(expect.arrayContaining(['Bash(git diff --no-index:*)', 'Bash(git diff * --no-index*)']));
    // `~/` 는 Claude Code 권한 규칙의 홈 기준 표기다(engine smoke 가 같은 꼴의 규칙이 실제로 막는지 본다)
    expect([...REVIEW_SECRET_READS]).toEqual([
      'Read(~/.ssh/**)',
      'Read(~/.config/gh/**)',
      'Read(~/.git-credentials)',
      'Read(~/.netrc)',
      'Read(~/.aws/**)',
      'Read(~/.claude/.credentials.json)',
      'Read(~/.npmrc)',
      'Read(~/.docker/config.json)',
    ]);
    expect(d).toEqual(expect.arrayContaining([...REVIEW_SECRET_READS]));
    // 리뷰만의 금지다 — 다른 단계(사용자의 도구를 쓰는 작업 공간·플랫폼 관리 포함)에는 붙지 않는다
    for (const other of [deny('ANALYZE', false), deny('VERIFY', false), deny('FIX', false), deny('FIX', true)]) {
      expect(other.filter((t) => t.includes('--no-index') || t.startsWith('Read(~/'))).toEqual([]);
    }
  });

  test('서브·팀 에이전트는 설정 토글과 무관하게 금지', () => {
    // 둘 다 허용으로 둔 설치에서도
    const d = disallowedTools('REVIEW', false, true, true);
    expect(d).toEqual(expect.arrayContaining(['Agent', 'Task', 'Workflow', 'SendMessage', 'TeamCreate', 'TeamDelete']));
    // 다른 단계는 토글을 따른다
    expect(disallowedTools('VERIFY', false, true, true)).not.toContain('Agent');
  });

  test('허용 목록은 읽기 도구와 읽기 전용 git 뿐이다', () => {
    expect([...REVIEW_TOOLS]).toEqual([
      'Read',
      'Grep',
      'Glob',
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
    // 금지 목록과 겹치지 않는다(겹치면 금지가 이긴다)
    expect(REVIEW_TOOLS.filter((t) => deny('REVIEW', false).includes(t))).toEqual([]);
  });
});

describe('Claude Code 실행 파일 찾기', () => {
  /** 파일 목록으로 흉내 낸 디스크. */
  const disk = (...files: string[]) => (file: string) => files.includes(file);

  test('Windows: PATH → npm 전역 → ~/.local/bin', () => {
    const home = 'C:\\Users\\me';
    const appData = 'C:\\Users\\me\\AppData\\Roaming';
    const path = 'C:\\nothing;C:\\bin';
    const local = 'C:\\Users\\me\\.local\\bin\\claude.exe';
    const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const onPath = 'C:\\bin\\claude.exe';

    expect(locateClaude('win32', home, path, appData, disk())).toBeNull();
    expect(locateClaude('win32', home, path, appData, disk(local))).toBe(local);
    expect(locateClaude('win32', home, path, appData, disk(local, npm))).toBe(npm);
    expect(locateClaude('win32', home, path, appData, disk(local, npm, onPath))).toBe(onPath);
    // APPDATA 가 없어도 홈 아래의 npm 위치를 본다
    expect(locateClaude('win32', home, path, null, disk(npm))).toBe(npm);
    // .cmd 래퍼는 찾지 않는다
    expect(locateClaude('win32', home, path, appData, disk('C:\\bin\\claude.cmd', 'C:\\bin\\claude'))).toBeNull();
  });

  test('유닉스: PATH → Homebrew → /usr/local/bin → ~/.claude/local → ~/.local/bin', () => {
    const home = '/home/me';
    expect(locateClaude('linux', home, '', null, disk('/home/me/.local/bin/claude.exe'))).toBeNull();
    expect(locateClaude('linux', home, '', null, disk('/home/me/.local/bin/claude'))).toBe('/home/me/.local/bin/claude');
    expect(locateClaude('darwin', home, '/a:/b', null, disk('/home/me/.local/bin/claude', '/opt/homebrew/bin/claude'))).toBe('/opt/homebrew/bin/claude');
    expect(locateClaude('darwin', home, '/a: :/b', undefined, disk('/opt/homebrew/bin/claude', '/b/claude'))).toBe('/b/claude');
  });

  test('실제 디스크에서 일반 파일만 찾는다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dev-agent-locate-'));
    try {
      const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
      // 같은 이름의 폴더는 실행 파일이 아니다
      mkdirSync(join(dir, 'a', name), { recursive: true });
      mkdirSync(join(dir, 'b'));
      writeFileSync(join(dir, 'b', name), '');
      const path = [join(dir, 'missing'), join(dir, 'a'), join(dir, 'b')].join(process.platform === 'win32' ? ';' : ':');
      expect(locateClaude(process.platform, join(dir, 'home'), path, null)).toBe(join(dir, 'b', name));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
