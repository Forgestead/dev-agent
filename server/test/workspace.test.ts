import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';

import { realPath } from '@forgestead/agent-core/platform/real-path.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { AgentError, isSessionMissing } from '../src/agent/coding-agent.ts';
import { MAX_PENDING_PER_TURN, WorkspaceApprovals } from '../src/workspace/approvals.ts';
import { bashLimitMinutes, systemPrompt } from '../src/workspace/prompts.ts';
import { READ_TOOLS } from '../src/workspace/service.ts';
import {
  ASK,
  BYPASS,
  checkPath,
  detail,
  indexOfColon,
  match,
  mcpList,
  MODES,
  shortenPath,
  skillList,
  summarize,
  type Workspace,
} from '../src/workspace/workspace.ts';

/** Java `WorkspaceServiceTest` 를 옮긴 것(순수 함수·확인 대기열·프롬프트). */

let dir: string;

beforeEach(() => {
  // checkPath 와 같은 함수로 실제 경로를 구한다(Bun 의 것은 Windows 의 짧은 이름을 펴지 않는다)
  dir = realPath(mkdtempSync(join(tmpdir(), 'workspace-test-')));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('권한', () => {
  test('확인 후 실행에서 묻지 않는 것은 읽기 도구뿐이다', () => {
    expect(READ_TOOLS).toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob']));
    // 파일 수정·명령 실행은 허용 목록에 없어야 확인으로 간다
    for (const t of ['Edit', 'Write', 'Bash', 'WebFetch']) {
      expect(READ_TOOLS).not.toContain(t);
    }
    expect(MODES).toEqual([BYPASS, ASK]);
  });

  test('확인 창의 요약은 명령이나 파일, 상세는 바꾸려는 내용', () => {
    expect(summarize({ command: 'npm   test', description: 'run' })).toBe('npm test');
    expect(summarize({ file_path: 'C:/p/a.md', old_string: 'a', new_string: 'b' })).toBe('C:/p/a.md');
    expect(summarize({ other: 1 })).toBe('{"other":1}');
    expect(summarize(null)).toBe('');
    const d = detail({ file_path: 'a.md', old_string: 'old', new_string: 'new' });
    expect(d).toBe('[이전]\nold\n\n[이후]\nnew');
    expect(detail({ file_path: 'a.md', content: 'hello' })).toBe('hello');
    expect(detail({ command: 'ls', description: '목록' })).toBe('ls\n\n# 목록');
    expect(detail({ command: 'x'.repeat(7000) })).toEndWith('\n…(이하 생략)');
  });

  test('작업 공간 안의 경로는 상대 경로로 줄인다', () => {
    expect(shortenPath('/w/paper/a/b.md', '/w/paper')).toBe('a/b.md');
    // 대소문자: 가리지 않는 파일 시스템(Windows·macOS)에서만 같은 폴더로 본다
    expect(shortenPath('C:\\w\\Paper\\a.md', 'C:\\w\\paper', true)).toBe('a.md');
    expect(shortenPath('/home/u/App/config.yml', '/home/u/app', false)).toBe('/home/u/App/config.yml');
    expect(shortenPath('/home/u/app/config.yml', '/home/u/app', false)).toBe('config.yml');
    expect(shortenPath('/w/paper2/a.md', '/w/paper')).toBe('/w/paper2/a.md');
    expect(shortenPath('npm test', '/w/paper')).toBe('npm test');
  });
});

describe('확인 대기열', () => {
  test('답을 기다리고, 「계속 허용」은 그 차례의 같은 도구에만', async () => {
    const ap = new WorkspaceApprovals();
    // 열지 않은 차례는 거부
    expect((await ap.wait(7, 'Bash', 'x', 'x', 100)).allow).toBe(false);
    ap.open(7);
    // 답이 없으면 시간 초과 = 거부
    expect(await ap.wait(7, 'Bash', 'ls', 'ls', 20)).toEqual({ allow: false, message: '사용자가 답하지 않아 실행하지 않았습니다.' });
    // 허용 + 기억: 같은 도구는 다시 묻지 않는다(이미 줄 선 같은 도구도 함께 풀린다)
    const f = ap.wait(7, 'Edit', 'a.md', '…', 5000);
    const f2 = ap.wait(7, 'Edit', 'b.md', '…', 5000);
    expect(ap.pending(7).map((p) => [p.tool, p.summary])).toEqual([
      ['Edit', 'a.md'],
      ['Edit', 'b.md'],
    ]);
    expect(ap.waitingTurns()).toEqual(new Map([[7, 2]]));
    expect(ap.decide(ap.pending(7)[0]!.id, true, true, null)).toBe(true);
    expect((await f).allow).toBe(true);
    expect((await f2).allow).toBe(true);
    expect((await ap.wait(7, 'Edit', 'c.md', '…', 20)).allow).toBe(true); // 기억됨: 기다리지 않는다
    expect((await ap.wait(7, 'Bash', 'rm', 'rm', 20)).allow).toBe(false); // 다른 도구는 여전히 묻는다
    // 거부 + 사유
    const g = ap.wait(7, 'Bash', 'rm -rf x', '…', 5000);
    const id = ap.pending(7)[0]!.id;
    ap.decide(id, false, false, '  지우지 마 ');
    expect(await g).toEqual({ allow: false, message: '지우지 마' });
    expect(ap.decide(id, true, false, null)).toBe(false); // 이미 끝난 확인
    // 차례가 끝나면 기다리던 것은 거부로 풀리고 창구가 닫힌다
    const h = ap.wait(7, 'Write', 'd.md', '…', 5000);
    ap.close(7);
    expect(await h).toEqual({ allow: false, message: '요청이 끝났습니다.' });
    expect((await ap.wait(7, 'Edit', 'e.md', '…', 20)).allow).toBe(false); // 기억도 사라졌다
    expect(ap.oldest()).toBeNull();
  });

  test('실행이 끝나거나 중단되면(signal) 거부로 풀린다', async () => {
    const ap = new WorkspaceApprovals();
    ap.open(1);
    const ac = new AbortController();
    const w = ap.wait(1, 'Bash', 'ls', 'ls', 5000, ac.signal);
    ac.abort();
    expect(await w).toEqual({ allow: false, message: '확인을 기다리다 중단되었습니다.' });
    expect(ap.pending(1)).toEqual([]);
    expect((await ap.wait(1, 'Bash', 'ls', 'ls', 5000, ac.signal)).allow).toBe(false); // 이미 켜진 signal
  });

  test('한 차례에 동시에 기다리는 확인은 묶는다', async () => {
    const ap = new WorkspaceApprovals();
    ap.open(1);
    const waits = Array.from({ length: MAX_PENDING_PER_TURN }, (_, i) => ap.wait(1, 'Bash', `c${i}`, '', 5000));
    expect(await ap.wait(1, 'Bash', 'more', '', 5000)).toEqual({
      allow: false,
      message: '확인을 기다리는 실행이 너무 많습니다. 하나씩 차례로 실행하세요.',
    });
    // 다른 차례는 따로 센다
    ap.open(2);
    const other = ap.wait(2, 'Bash', 'x', '', 5000);
    expect(ap.pending(2)).toHaveLength(1);
    ap.close(1);
    ap.close(2);
    expect((await Promise.all([...waits, other])).every((d) => !d.allow)).toBe(true);
  });

  test('id 는 추측할 수 없는 큰 수이고, 메신저용 고르기는 주어진 차례만 본다', async () => {
    let t = 0;
    const ap = new WorkspaceApprovals(() => ++t);
    ap.open(11);
    ap.open(12);
    const a = ap.wait(12, 'Bash', 'rm', '', 5000);
    const b = ap.wait(11, 'Edit', 'notes.md', '', 5000);
    const [p12] = ap.pending(12);
    expect(p12!.id).toBeGreaterThan(0);
    expect(p12!.id).toBeLessThan(2 ** 52);
    expect(ap.oldest()!.turnId).toBe(12);
    expect(ap.oldestIn(new Set([11]))!.tool).toBe('Edit');
    expect(ap.oldestIn(new Set([99]))).toBeNull();
    ap.close(11);
    ap.close(12);
    await Promise.all([a, b]);
  });
});

describe('작업 공간 값', () => {
  const ws = (over: Partial<Workspace>): Workspace => ({
    id: 1,
    name: 'w',
    path: '/w',
    mode: BYPASS,
    opsMcp: false,
    mcpServers: null,
    skills: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  });

  test('스킬 목록은 다듬고 겹침을 뺀다', () => {
    expect(skillList(ws({ skills: ' a, b ,,a ' }))).toEqual(['a', 'b']);
    expect(skillList(ws({ skills: null }))).toEqual([]);
  });

  test('MCP: 고른 목록이 있으면 그것, 없는 옛 행은 opsMcp 일 때 등록된 전부', () => {
    expect(mcpList(ws({ mcpServers: 'db, ,db,search' }), ['x'])).toEqual(['db', 'search']);
    expect(mcpList(ws({ mcpServers: '' }), ['x'])).toEqual([]);
    expect(mcpList(ws({ mcpServers: null, opsMcp: true }), ['x', 'y'])).toEqual(['x', 'y']);
    expect(mcpList(ws({ mcpServers: null, opsMcp: false }), ['x'])).toEqual([]);
  });
});

describe('폴더 경로 확인', () => {
  test('있는 폴더를 받고 따옴표를 벗긴다(탐색기 「경로로 복사」)', () => {
    const sub = join(dir, 'paper');
    mkdirSync(sub);
    expect(checkPath(sub, null)).toBe(realPath(sub));
    expect(checkPath(`  "${sub}"  `, null)).toBe(realPath(sub));
  });

  test('빈 값·상대 경로·없는 경로·파일은 받지 않는다', () => {
    expect(() => checkPath('  ', null)).toThrow('폴더 경로를 입력하세요.');
    expect(() => checkPath(null, null)).toThrow('폴더 경로를 입력하세요.');
    expect(() => checkPath('some/relative', null)).toThrow('전체 경로(절대 경로)로 입력하세요: some/relative');
    expect(() => checkPath(join(dir, 'nope'), null)).toThrow('폴더가 없습니다');
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'x');
    expect(() => checkPath(file, null)).toThrow('폴더가 없습니다');
  });

  test('드라이브 루트와 사용자 홈 자체는 받지 않는다(그 안의 폴더는 된다)', () => {
    expect(() => checkPath(parse(dir).root, null)).toThrow('드라이브 전체(루트)는 등록할 수 없습니다');
    expect(() => checkPath(dir, dir)).toThrow('사용자 홈 폴더 전체는 등록할 수 없습니다');
    const inside = join(dir, 'work');
    mkdirSync(inside);
    expect(checkPath(inside, dir)).toBe(realPath(inside));
  });
});

describe('세션·프롬프트', () => {
  test('이어 쓸 세션이 없다는 엔진 오류를 알아본다', () => {
    expect(isSessionMissing(new AgentError('claude(agent) 실패 (exit=1): No conversation found with session ID abc'))).toBe(true);
    expect(isSessionMissing(new AgentError('claude(agent) 타임아웃'))).toBe(false);
    expect(isSessionMissing(new Error('No conversation found'))).toBe(false); // 엔진 오류가 아니다
    expect(isSessionMissing(null)).toBe(false);
  });

  test('프롬프트가 권한 범위를 말한다', () => {
    expect(systemPrompt({ name: '논문', mode: ASK }, 'C:\\w\\x', 50)).toContain('사용자가 화면에서 확인');
    const p = systemPrompt({ name: '논문', mode: BYPASS }, 'C:\\w\\x', 50);
    expect(p).toContain('확인 없이 바로');
    expect(p).toContain('작업 공간 이름: 논문 / 작업 디렉터리: C:/w/x');
    expect(p).toContain('명령 하나는 최대 50분까지');
  });

  test('Bash 상한은 실행 상한에서 1분을 뺀 값, 10~50분', () => {
    expect(bashLimitMinutes(2 * 60 * 60_000)).toBe(50);
    expect(bashLimitMinutes(31 * 60_000)).toBe(30);
    expect(bashLimitMinutes(5 * 60_000)).toBe(10);
  });
});

describe('메신저 글 해석', () => {
  test('작업 공간 이름과 요청을 가르는 콜론', () => {
    expect(indexOfColon('paper: 3장 표를 다시 채워 줘')).toBe(5);
    expect(indexOfColon('논문： 서론 다듬어 줘')).toBe(2); // 전각 콜론
    expect(indexOfColon('서버 상태 확인해 줘')).toBe(-1);
    expect(indexOfColon('https://example.com 문서 읽고 정리해 줘')).toBe(-1); // 주소의 콜론은 이름 구분이 아니다
    expect(indexOfColon('C:\\work\\a.md: 고쳐 줘')).toBe(12); // 드라이브 문자도
  });

  test('이름 찾기: 정확히 → 유일한 앞부분 → 유일한 포함. 둘에 걸리면 고르지 않는다', () => {
    const paper = { name: 'paper-2026' };
    const infra = { name: 'infra' };
    const old = { name: 'paper-2025' };
    const all = [paper, infra, old];
    expect(match(all, 'INFRA')).toBe(infra);
    expect(match(all, 'inf')).toBe(infra);
    expect(match(all, '2026')).toBe(paper);
    expect(match(all, 'paper')).toBeNull(); // 엉뚱한 폴더에서 일하지 않게
    expect(match(all, '')).toBeNull();
  });
});
