import { resolve } from 'node:path';

import { describe, expect, test } from 'bun:test';

import type { Issue, Project } from '../src/issue/github-client.ts';
import { IssuePrompts } from '../src/issue/prompts.ts';
import { IssueReferences, isTarget } from '../src/issue/references.ts';

const project = (path: string, defaultBranch = 'main'): Project => ({
  id: 1,
  path,
  defaultBranch,
  httpUrl: `https://github.com/${path}.git`,
  webUrl: `https://github.com/${path}`,
  ownerType: 'User',
});

const issue = (description: string): Issue => ({
  iid: 12,
  title: '로그인 오류',
  description,
  webUrl: 'https://github.com/own/repo/issues/12',
  labels: ['ai-fix', 'bug'],
  author: 'inbeom',
  authorAssociation: 'OWNER',
  createdAt: '2026-11-16T00:00:00Z',
  state: 'open',
});

interface Emitted {
  kind: string;
  message: string;
  detail: string | null;
}

function setup(options: { targets?: string[]; missing?: string[]; changes?: Record<string, string>; prepareFails?: string[] } = {}) {
  const events: Emitted[] = [];
  const prepared: string[] = [];
  const reset: string[] = [];
  const fetched: number[] = [];
  const refs = new IssueReferences({
    github: {
      issue: async (_repo, number) => {
        fetched.push(number);
        return issue('## 참고 저장소\n- `own/lib`');
      },
    },
    git: {
      prepareReference: async (path, _url, branch) => {
        if (options.prepareFails?.includes(path)) {
          throw new Error('clone 실패');
        }
        prepared.push(`${path}@${branch}`);
        return `/work/${path.replace('/', '__')}__ref/${branch.replaceAll('/', '_')}`;
      },
      referenceChanges: async (dir) => options.changes?.[dir] ?? '',
      resetReference: async (dir) => {
        reset.push(dir);
      },
    },
    events: {
      emit: (sessionId, kind, message, detail = null) => {
        events.push({ kind, message: message ?? '', detail });
        return { id: 0, sessionId, kind, message, detail, hasDetail: false, createdAt: '' };
      },
    },
    projects: {
      projects: () => options.targets ?? ['own/repo', 'own/lib', 'Own/Other'],
      project: async (path) => {
        if (options.missing?.includes(path)) {
          throw new Error('404');
        }
        // GitHub 이 정규 경로(대소문자)를 돌려준다
        return project(path === 'own/other' ? 'Own/Other' : path, path === 'own/lib' ? 'develop' : 'main');
      },
    },
  });
  return { refs, events, prepared, reset, fetched };
}

const session = { id: 5, projectPath: 'own/repo', issueNumber: 12 };

describe('참고 저장소', () => {
  test('대상 프로젝트 목록에 있어야 한다(대소문자 무시)', () => {
    const targets = ['own/repo', 'Own/Other'];
    expect(isTarget(targets, 'own/other')).toBe(true);
    expect(isTarget(targets, 'own/repo')).toBe(true);
    expect(isTarget(targets, 'evil/repo')).toBe(false);
    expect(isTarget([], 'own/repo')).toBe(false);
    expect(isTarget(null, 'own/repo')).toBe(false);
    expect(isTarget(targets, null)).toBe(false);
  });

  test('본문의 참고 저장소를 준비하고 안내문을 만든다', async () => {
    const { refs, events, prepared } = setup();
    await refs.ensureReferences(session, '## 참고 저장소\n- `own/lib`\n- own/other@release/1.2\n\n## 요구 사항\n- other/thing');
    expect(prepared).toEqual(['own/lib@develop', 'Own/Other@release/1.2']);
    expect(events.map((e) => e.kind)).toEqual(['GIT', 'GIT']);
    expect(events[0]!.message).toBe('참고 저장소 준비(읽기 전용): own/lib @develop → /work/own__lib__ref/develop');

    const note = refs.referenceNote(5);
    expect(note.startsWith('\n\n참고 저장소(읽기 전용) — ')).toBe(true);
    expect(note).toContain(`\n- own/lib (develop 브랜치): ${resolve('/work/own__lib__ref/develop').replaceAll('\\', '/')}`);
    expect(note).toContain('\n- Own/Other (release/1.2 브랜치): ');
    expect(refs.referenceNote(6)).toBe('');
    // 세션이 작업 디렉터리 밖에서 읽을 수 있는 곳은 이 폴더들뿐이다(3.8.2 — 엔진이 읽기 도구로만 연다)
    expect(refs.referenceDirs(5)).toEqual([resolve('/work/own__lib__ref/develop'), resolve('/work/Own__Other__ref/release_1.2')]);
    expect(refs.referenceDirs(6)).toEqual([]);
  });

  test('자기 저장소·대상이 아닌 저장소·GitHub 에 없는 것은 받아 오지 않는다', async () => {
    const { refs, events, prepared } = setup({ missing: ['own/lib'] });
    await refs.ensureReferences(session, '## 참고 저장소\n- Own/Repo\n- evil/repo\n- own/lib\n- config/job');
    expect(prepared).toEqual([]);
    expect(events).toEqual([
      { kind: 'INFO', message: '참고 저장소 후보가 대상 프로젝트가 아니라 무시했습니다: evil/repo, config/job', detail: null },
    ]);
    expect(refs.referenceNote(5)).toBe('');
  });

  test('준비에 실패하면 이벤트만 남기고 진행한다', async () => {
    const { refs, events } = setup({ prepareFails: ['own/lib'] });
    await refs.ensureReferences(session, '## 참고 저장소\n- own/lib\n- own/other');
    expect(events.map((e) => e.kind)).toEqual(['ERROR', 'GIT']);
    expect(events[0]!.message).toBe('참고 저장소 준비 실패(무시하고 진행): own/lib — clone 실패');
    expect(refs.referenceNote(5)).toContain('Own/Other');
    expect(refs.referenceNote(5)).not.toContain('own/lib');
  });

  test('본문을 주지 않으면 이슈를 다시 조회한다. 다시 준비하면 앞의 것을 바꾼다', async () => {
    const { refs, fetched, prepared } = setup();
    await refs.ensureReferences(session, null);
    expect(fetched).toEqual([12]);
    expect(prepared).toEqual(['own/lib@develop']);
    await refs.ensureReferences(session, '참고 저장소 없음');
    expect(refs.referenceNote(5)).toBe('');
  });

  test('실행 뒤 참고 저장소에 변경이 생겼으면 되돌리고 알린다', async () => {
    const dir = '/work/own__lib__ref/develop';
    const { refs, events, reset } = setup({ changes: { [dir]: ' M src/a.ts\n' } });
    await refs.guardReferences(5); // 준비한 것이 없으면 아무 일도 없다
    await refs.ensureReferences(session, '## 참고 저장소\n- own/lib\n- own/other');
    events.length = 0;
    await refs.guardReferences(5);
    expect(reset).toEqual([dir]);
    expect(events).toEqual([
      { kind: 'ERROR', message: '⚠ 참고 저장소 own/lib 에 변경이 생겨 되돌렸습니다(읽기 전용)', detail: ' M src/a.ts\n' },
    ]);
  });
});

describe('프롬프트', () => {
  const prompts = new IssuePrompts({ testHint: 'npm test 를 실행' }, (id) => (id === 5 ? '\n\n참고 저장소(읽기 전용) — …' : ''));

  test('시스템 프롬프트: 기준 브랜치와 참고 저장소 안내', () => {
    const s = { id: 5, projectPath: 'own/repo', baseBranch: 'develop', defaultBranch: 'main' };
    const text = prompts.systemPrompt(s);
    expect(
      text.startsWith(
        "당신은 GitHub 저장소 'own/repo' 의 이슈를 처리하는 시니어 개발자입니다. 현재 작업 디렉터리는 이 저장소의 origin/develop 기준 작업트리입니다. ",
      ),
    ).toBe(true);
    expect(text.endsWith('이슈 범위를 벗어난 리팩터링은 하지 마세요.\n\n참고 저장소(읽기 전용) — …')).toBe(true);
    // 기준 브랜치가 아직 없으면 기본 브랜치
    expect(prompts.systemPrompt({ ...s, id: 6, baseBranch: null })).toContain('origin/main 기준 작업트리');
  });

  test('분석 프롬프트: 이슈·코멘트·출력 틀', () => {
    const text = prompts.analyzePrompt(issue('로그인하면 500'), ['첫 코멘트', 'x'.repeat(900)]);
    expect(text).toContain(
      '--- 이슈 #12 ---\n제목: 로그인 오류\n작성자: inbeom  라벨: [ai-fix, bug]\nURL: https://github.com/own/repo/issues/12\n본문:\n로그인하면 500\n',
    );
    expect(text).toContain(`\n--- 이슈 코멘트 ---\n- 첫 코멘트\n- ${'x'.repeat(800)}…\n`);
    expect(text).toContain(
      '\n\n--- 출력 형식 (이 형식 그대로, 전체 2000자 이내) ---\n## 작업 유형\n(feature | fix | refactor | doc | hotfix 중 하나만 첫 단어로',
    );
    expect(text).toContain(
      '{유형}/{이슈번호},\n 보통 작업은 프로젝트의 개발 브랜치에서 분기해 개발 브랜치로 PR, hotfix 만 배포 브랜치에서',
    );
    expect(text.endsWith('## 확인 필요\n(불명확해 사용자에게 물어볼 점. 없으면 "없음")\n')).toBe(true);
    for (const title of ['## 원인', '## 수정 설계', '## 영향/위험', '## 검증 방법']) {
      expect(text).toContain(`\n${title}\n`);
    }
    // 본문·코멘트가 없을 때
    const empty = prompts.analyzePrompt(issue('  '), []);
    expect(empty).toContain('본문:\n(없음)\n\n--- 출력 형식');
    expect(empty).not.toContain('이슈 코멘트');
  });

  test('수정 프롬프트: 검증 안내와 커밋 유형', () => {
    const text = prompts.fixPrompt({ workType: 'feature', issueNumber: 12 });
    expect(text).toContain('- 검증: npm test 를 실행 (허용된 명령만 실행됩니다.');
    expect(text).toContain("이 작업은 feat 권장), 빈 줄, 본문 2~5줄. 마지막 줄에 'Resolves #12')");
    expect(text).toContain('## 변경 요약\n(파일별 한 줄)\n## 검증 결과\n');
    const noHint = new IssuePrompts({ testHint: ' ' }, () => '').fixPrompt({ workType: null, issueNumber: 3 });
    expect(noHint).toContain('- 검증: 가능한 범위에서 빌드/테스트를 실행하세요 (허용된');
    expect(noHint).toContain('이 작업은 fix 권장)');
  });
});
