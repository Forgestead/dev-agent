import { describe, expect, test } from 'bun:test';

import {
  firstPrompt,
  followupPrompt,
  issueDraftPrompt,
  refsNote,
  reviseIssuePrompt,
  revisePrompt,
  systemPrompt,
  verifierPrompt,
  verifierSystem,
} from '../src/research/prompts.ts';
import { abbreviate, parseMessengerCommand, plain, section, splitEntry } from '../src/research/texts.ts';

/** Java `ResearchServiceTest` 의 순수 함수 부분을 옮긴 것 + 프롬프트 틀. */
describe('메신저 명령 읽기', () => {
  test('프로젝트 접두어와 질문을 나눈다', () => {
    const allowed = ['acme/shop/batch', 'acme/scheduler'];
    expect(parseMessengerCommand('batch: 스케줄 job 목록 정리해줘', allowed)).toEqual({
      projects: ['batch'],
      question: '스케줄 job 목록 정리해줘',
    });
    expect(parseMessengerCommand('acme/shop/batch, scheduler : 두 프로젝트의 job 계약 비교', allowed)).toEqual({
      projects: ['acme/shop/batch', 'scheduler'],
      question: '두 프로젝트의 job 계약 비교',
    });
    // 전각 콜론도 받는다
    expect(parseMessengerCommand('batch：목록', allowed)).toEqual({ projects: ['batch'], question: '목록' });
  });

  test('@브랜치 는 그대로 실려 가고, 항목은 첫 @ 에서 나뉜다', () => {
    const p = parseMessengerCommand('batch@feature/123458, scheduler@develop: 브랜치 차이 정리', ['acme/shop/batch', 'acme/scheduler']);
    expect(p).toEqual({ projects: ['batch@feature/123458', 'scheduler@develop'], question: '브랜치 차이 정리' });

    expect(splitEntry('acme/shop/batch@feature/123458')).toEqual({ path: 'acme/shop/batch', branch: 'feature/123458' });
    expect(splitEntry(' batch ')).toEqual({ path: 'batch', branch: null });
    expect(splitEntry('batch@')).toEqual({ path: 'batch', branch: null }); // 빈 브랜치는 기본 브랜치
    expect(splitEntry('a/b@release@2')).toEqual({ path: 'a/b', branch: 'release@2' });
    expect(splitEntry(null)).toEqual({ path: '', branch: null });
  });

  test('대상 프로젝트가 하나면 접두어를 생략할 수 있다', () => {
    expect(parseMessengerCommand('Batch job 목록 정리해줘', ['acme/shop/batch'])).toEqual({
      projects: ['acme/shop/batch'],
      question: 'Batch job 목록 정리해줘',
    });
    // 프로젝트가 여럿인데 접두어가 없으면 사용법 안내(null)
    expect(parseMessengerCommand('Batch job 목록 정리해줘', ['a/b', 'c/d'])).toBeNull();
    expect(parseMessengerCommand('', ['a/b'])).toBeNull();
    expect(parseMessengerCommand(null, ['a/b'])).toBeNull();
  });

  test('콜론 앞이 프로젝트처럼 생기지 않았으면 프로젝트 지정이 아니다', () => {
    // 공백이 든 말은 프로젝트가 아니다 → 대상이 하나면 글 전체가 질문
    expect(parseMessengerCommand('다음 내용 정리: 배치 목록', ['a/b'])).toEqual({
      projects: ['a/b'],
      question: '다음 내용 정리: 배치 목록',
    });
    expect(parseMessengerCommand('다음 내용 정리: 배치 목록', ['a/b', 'c/d'])).toBeNull();
  });

  test('여러 줄 질문도 통째로 받는다', () => {
    expect(parseMessengerCommand('batch: 첫 줄\n둘째 줄', ['a/batch', 'a/api'])).toEqual({
      projects: ['batch'],
      question: '첫 줄\n둘째 줄',
    });
  });
});

describe('결과 문서 읽기', () => {
  const md = '# 제목\n## 요약\n- **총 55개** job\n- `stat` 계열 20개\n## 내용\n| a | b |\n|---|---|\n| 1 | 2 |\n';

  test('절 본문을 뽑는다. 없으면 빈 글', () => {
    expect(section(md, '요약')).toBe('- **총 55개** job\n- `stat` 계열 20개');
    expect(section(md, '내용')).toBe('| a | b |\n|---|---|\n| 1 | 2 |');
    expect(section(md, '근거')).toBe('');
    expect(section(null, '요약')).toBe('');
    // 절 제목의 특수 문자는 글자 그대로 본다
    expect(section('## 미확인·주의\n없음\n# 다음 문서', '미확인·주의')).toBe('없음');
    expect(section('## a.b\nx', 'aXb')).toBe('');
  });

  test('평문으로: 제목 표시·굵게·코드 표시·표 구분선을 뗀다', () => {
    const text = plain(section(md, '요약'));
    expect(text).toContain('총 55개 job');
    expect(text).toContain('stat 계열');
    expect(plain('|---|---|')).toBe('');
    expect(plain('## 요약\n**결론**')).toBe('요약\n결론');
  });

  test('줄이기: 앞뒤 공백을 떼고 자른다', () => {
    expect(abbreviate('  가나다  ', 10)).toBe('가나다');
    expect(abbreviate('가나다라마', 3)).toBe('가나다…');
    expect(abbreviate(null, 3)).toBe('');
  });
});

describe('질의 프롬프트', () => {
  const one = [{ path: 'acme/batch', branch: 'main', dir: 'C:\\work\\acme__batch__ref\\main' }];
  const two = [...one, { path: 'acme/api', branch: 'develop', dir: '/work/acme__api__ref/develop' }];

  test('시스템 프롬프트: 읽기 전용 안내와 문서 틀, 프로젝트가 여럿이면 경로 목록', () => {
    const single = systemPrompt(one);
    expect(single).toContain("'acme/batch' 의 main 브랜치 읽기 전용 작업트리");
    expect(single).not.toContain('함께 볼 프로젝트');
    for (const heading of ['## 요약', '## 내용', '## 근거', '## 미확인·주의']) {
      expect(single).toContain(heading);
    }
    const multi = systemPrompt(two);
    expect(multi).toContain('함께 볼 프로젝트(읽기 전용, 절대 경로로 Read/Grep/Glob):');
    expect(multi).toContain('\n- acme/batch (main): C:/work/acme__batch__ref/main'); // 경로는 / 로
    expect(multi).toContain('\n- acme/api (develop): /work/acme__api__ref/develop');
  });

  test('첫 질문·후속 질문', () => {
    expect(firstPrompt('목록 정리')).toBe('다음 질문에 대해 프로젝트 소스를 조사해 문서로 정리해 주세요.\n\n--- 질문 ---\n목록 정리');
    expect(followupPrompt('더 자세히')).toEndWith('\n\n--- 추가 질문 ---\n더 자세히');
  });

  test('검증자: 독립 세션 안내, 대상 저장소, 판정 틀', () => {
    expect(verifierSystem()).toContain('독립 세션');
    expect(refsNote(two)).toBe(
      '\n대상 저장소(읽기 전용, 절대 경로로 Read/Grep/Glob):\n- acme/batch (main): C:/work/acme__batch__ref/main\n- acme/api (develop): /work/acme__api__ref/develop',
    );
    const p = verifierPrompt('질문 글', '# 문서');
    expect(p).toContain('## 판정\nPASS 또는 FAIL');
    expect(p).toContain('## 문제\n');
    expect(p).toEndWith('--- 질문 ---\n질문 글\n\n--- 검증할 문서 ---\n# 문서');
  });

  test('이슈 초안: 새 요청과 이어지는 요청의 머리말이 다르고, 이슈 틀을 쓴다', () => {
    const fresh = issueDraftPrompt('로그인 오류', false);
    expect(fresh).toStartWith('다음 요청에 대해 프로젝트 소스를 조사한 뒤, 결과를 GitHub 이슈 초안으로');
    expect(issueDraftPrompt('로그인 오류', true)).toStartWith('앞선 조사에 이어지는 요청입니다.');
    for (const heading of ['## 배경', '## 현재 동작', '## 요구 사항', '## 수정 방향', '## 확인 방법', '## 참고']) {
      expect(fresh).toContain(heading);
    }
    expect(fresh).toEndWith('--- 요청 ---\n로그인 오류');
  });

  test('지적 반영: 문서는 「검증 반영」 줄을 남기고, 이슈 초안은 검증 언급을 넣지 않는다', () => {
    expect(revisePrompt('- 개수가 틀림')).toContain("'검증 반영:' 으로 시작하는 줄");
    expect(revisePrompt('- 개수가 틀림')).toEndWith('--- 검증자 지적 ---\n- 개수가 틀림');
    expect(reviseIssuePrompt('- 경로가 틀림')).toContain('검증 과정에 대한 언급이나 앞뒤 설명 문장은 넣지 마세요.');
    expect(reviseIssuePrompt('- 경로가 틀림')).not.toContain('검증 반영:');
  });
});
