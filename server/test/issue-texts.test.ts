import { describe, expect, test } from 'bun:test';

import { DESIGN_WAIT, FIXING, isActive, isPending, isWaiting, NEW, REVIEW_WAIT, sessionRef } from '../src/issue/session.ts';
import {
  abbreviate,
  abortChooseText,
  abortStateLabel,
  ciLine,
  ciTurnedFailedNote,
  closesIssue,
  codeSpan,
  COMMENT_SUMMARY_MAX,
  commentPath,
  commentSafe,
  commitTypeFor,
  conventionalTitle,
  designNeedsNoConfirm,
  feedbackTypeLine,
  firstLine,
  hasFeedbackPrefix,
  hasRealSummary,
  hasScanLabel,
  isApproveOrVerify,
  isCancelledReason,
  isCiReason,
  isPassedReason,
  isReviewConfigPath,
  isTestPath,
  isTriedFailedReason,
  isVerifyOnly,
  lastLine,
  looksLikeSentence,
  maskSecrets,
  MERGE,
  mergeWaitText,
  norm,
  normalizeMergeReply,
  parseReferenceRepos,
  parseSelfReply,
  parseWorkType,
  REASON_AUTO_MERGE_HEAD,
  REASON_AUTO_MERGE_UNKNOWN,
  REASON_AUTO_TRIED_PASSED,
  REASON_CI_PASSED,
  REASON_CI_RUNNING,
  REASON_DIRTY,
  REASON_LOCAL_AUTO_TRIED_PASSED,
  REASON_LOCAL_OBSERVE_WOULD_MERGE,
  REASON_LOCAL_REVIEW_OFF,
  REASON_LOCAL_REVIEW_PASSED,
  REASON_LOCAL_TRIED_PASSED,
  REASON_MERGE_UNKNOWN,
  REASON_NO_RUN,
  REASON_OBSERVE_WOULD_MERGE,
  REASON_REVIEW_EMPTY,
  REASON_REVIEW_OFF,
  REASON_REVIEW_PASSED,
  REASON_REVIEW_REPEAT,
  REASON_TRIED_PASSED,
  reasonAutoMergeError,
  reasonAutoMergeFailed,
  reasonBotHeadMoved,
  reasonCancelled,
  reasonCheckError,
  reasonChecksUnreadable,
  reasonCiChanged,
  reasonFixFailed,
  reasonFixMax,
  reasonForeign,
  reasonGateHeld,
  reasonHeadBehind,
  reasonMergeError,
  reasonMergeFailed,
  reasonObserveHold,
  reasonPushFailed,
  reasonReadFailed,
  reasonRebuttal,
  reasonRestart,
  reasonReviewBroken,
  reasonReviewConfig,
  reasonReviewed,
  reasonReviewedBroken,
  reasonReviewFixMax,
  reasonReviewRebuttal,
  reasonReviewTooBig,
  reasonReviewTree,
  reasonSyncFailed,
  reasonTimeout,
  reasonTriedFailed,
  reasonWorktree,
  rebuttalOf,
  section,
  shortSha,
  splitSessionRef,
  uniqueBranch,
} from '../src/issue/texts.ts';
import { issueLevel } from '../src/notify/notifications.ts';

const ALLOWED = ['feature', 'fix', 'refactor', 'doc', 'hotfix'];

describe('세션 상태', () => {
  test('확인 대기·활성·선분석 구분', () => {
    expect(isWaiting({ state: DESIGN_WAIT })).toBe(true);
    expect(isWaiting({ state: REVIEW_WAIT })).toBe(true);
    expect(isWaiting({ state: FIXING })).toBe(false);
    expect(isActive({ state: NEW })).toBe(true);
    expect(isActive({ state: 'DONE' })).toBe(false);
    expect(isActive({ state: 'ABORTED' })).toBe(false);
    expect(isActive({ state: 'FAILED' })).toBe(false);
    expect(isPending({ state: 'PREPARING' })).toBe(true);
    expect(isPending({ state: 'READY' })).toBe(true);
    expect(isPending({ state: NEW })).toBe(false);
    expect(sessionRef({ projectPath: 'acme/shop', issueNumber: 7 })).toBe('acme/shop#7');
  });
});

describe('보고서 절', () => {
  test('제목 아래 본문을 뽑고, 절이 없으면 글 전체', () => {
    const t = '## 변경 요약\nA.java 수정\nB.java 추가\n## 검증 결과\nok\n## 커밋 메시지\nfix: x\n\nResolves #3';
    expect(section(t, '변경 요약')).toBe('A.java 수정\nB.java 추가');
    expect(section(t, '커밋 메시지')).toBe('fix: x\n\nResolves #3');
    expect(section(t, '없는 절')).toBe(t.trim());
    expect(section(null, '변경 요약')).toBe('');
    // 제목의 특수 문자는 글자 그대로 본다
    expect(section('## 영향/위험\n없음\n## 끝\nx', '영향/위험')).toBe('없음');
    expect(section('## a.b\n1\n## axb\n2', 'a.b')).toBe('1');
  });

  test('진짜 변경 요약인지', () => {
    expect(hasRealSummary('## 변경 요약\nA.java 수정\n## 검증 결과\nok')).toBe(true);
    expect(hasRealSummary('## 변경 요약\n⏱ 실행 상한에 걸려 중단됐습니다')).toBe(false);
    expect(hasRealSummary('## 변경 요약\n\n## 검증 결과\nok')).toBe(false);
    expect(hasRealSummary('요약 절이 없는 글')).toBe(false);
    expect(hasRealSummary(' ')).toBe(false);
    expect(hasRealSummary(null)).toBe(false);
  });
});

describe('작업 유형과 커밋 제목', () => {
  test('작업 유형 절의 첫 낱말', () => {
    expect(parseWorkType('## 작업 유형\nfix — 표시 버그\n## 원인\n…', ALLOWED)).toBe('fix');
    expect(parseWorkType('## 작업 유형\n**hotfix** (운영 장애)\n## 원인\n…', ALLOWED)).toBe('hotfix');
    expect(parseWorkType('## 작업 유형\n기능 추가입니다\n', ALLOWED)).toBe('feature');
    expect(parseWorkType('## 작업 유형\ndocs\n', ALLOWED)).toBe('doc');
    expect(parseWorkType('## 작업 유형\n\n  리팩토링\n', ALLOWED)).toBe('refactor');
    expect(parseWorkType('## 작업 유형\nhotfix\n', ['fix'])).toBeNull();
    expect(parseWorkType('## 작업 유형\nconstructor\n', ALLOWED)).toBeNull();
    expect(parseWorkType('## 원인\n절이 없음', ALLOWED)).toBeNull();
    expect(parseWorkType(null, ALLOWED)).toBeNull();
  });

  test('피드백의 유형 지정', () => {
    expect(feedbackTypeLine('설계는 좋은데 작업 유형: hotfix 로 가자')).toBe('hotfix');
    expect(feedbackTypeLine('유형：문서')).toBe('문서');
    expect(feedbackTypeLine('그냥 진행')).toBe('');
    expect(feedbackTypeLine(null)).toBe('');
  });

  test('커밋 제목을 컨벤션으로', () => {
    expect(conventionalTitle('fix: 기준정보 표시', 'fix')).toBe('fix: 기준정보 표시');
    expect(conventionalTitle('feat(api): 추가', 'feature')).toBe('feat(api): 추가');
    expect(conventionalTitle('행위 상세 사용자지표 기준정보 사용자명 표시', 'fix')).toBe(
      'fix: 행위 상세 사용자지표 기준정보 사용자명 표시',
    );
    expect(conventionalTitle('지표 추가', 'feature')).toBe('feat: 지표 추가');
    expect(conventionalTitle('Docs : 가이드', 'doc')).toBe('docs: 가이드'); // 공백이 섞인 타입은 정규화
    expect(conventionalTitle('긴급', 'hotfix')).toBe('fix: 긴급');
    expect(conventionalTitle('  refactor: 정리 ', 'refactor')).toBe('refactor: 정리');
    expect(conventionalTitle(null, null)).toBe('fix: ');
    expect(commitTypeFor('hotfix')).toBe('fix');
    expect(commitTypeFor('doc')).toBe('docs');
  });

  test('이슈를 닫는 낱말은 그 번호일 때만', () => {
    expect(closesIssue('fix: 제목\n\nResolves #1', 1)).toBe(true);
    expect(closesIssue('fix: 제목\n본문\nCloses #7', 7)).toBe(true);
    expect(closesIssue('fixes: #3', 3)).toBe(true);
    expect(closesIssue('fix: 제목 (#1)\n\nRefs #1', 1)).toBe(false); // 언급만 — 닫지 않는다
    expect(closesIssue('fix: 제목\n\nResolves #12', 1)).toBe(false); // 다른 번호
    expect(closesIssue(null, 1)).toBe(false);
  });

  test('브랜치 이름이 원격에 있으면 -ai, 또 있으면 -ai-r<MMddHHmm>', async () => {
    const at = new Date(2026, 10, 25, 10, 30);
    expect(await uniqueBranch('fix/12', () => false, at)).toBe('fix/12');
    expect(await uniqueBranch('fix/12', (b) => b === 'fix/12', at)).toBe('fix/12-ai');
    expect(await uniqueBranch('fix/12', async () => true, at)).toBe('fix/12-ai-r11251030');
    expect(await uniqueBranch('fix/12', () => true, new Date(2026, 0, 5, 9, 7))).toBe('fix/12-ai-r01050907');
  });
});

describe('자기 대화 답변', () => {
  test('명령 낱말과 접두어가 붙은 피드백만 받는다', () => {
    expect(parseSelfReply('진행')).toBe('진행');
    expect(parseSelfReply('승인해줘')).toBe('승인해줘');
    expect(parseSelfReply(' 중단 ')).toBe('중단');
    expect(parseSelfReply('DIFF')).toBe('DIFF'); // 원문 그대로(정규화는 답변 처리에서 다시 한다)
    expect(parseSelfReply('이슈 상태')).toBe('이슈 상태');
    expect(parseSelfReply('이슈')).toBe('이슈');
    expect(parseSelfReply('피드백: null 체크를 빼고 기본값으로')).toBe('null 체크를 빼고 기본값으로');
    expect(parseSelfReply('FB: 두 줄\n피드백')).toBe('두 줄\n피드백');
    expect(parseSelfReply('피드백:')).toBeNull();
    expect(parseSelfReply('(충격_우람)')).toBeNull();
    expect(parseSelfReply('ㅋㅋㅋ')).toBeNull();
    expect(parseSelfReply('오늘 점심 뭐 먹지')).toBeNull();
    expect(parseSelfReply('이 설계 괜찮아 보이는데 진행하자')).toBeNull(); // 문장 속 낱말은 받지 않는다
    expect(parseSelfReply('이슈가 많네')).toBeNull();
    expect(parseSelfReply('')).toBeNull();
    expect(parseSelfReply(null)).toBeNull();
  });

  test('검증만 다시: 짧고 수정을 뜻하는 말이 없을 때', () => {
    for (const text of ['검증', '재검증', '검증만 한번 더', '중요한 작업이니 검증만 한번 더 부탁해', '다시 검증 돌려줘', 'verify again']) {
      expect(isVerifyOnly(text)).toBe(true);
    }
    for (const text of [
      '검증 통과하게 테스트 수정해줘',
      '로그 레벨을 debug 로 바꾸고 검증',
      '진행',
      '',
      '검증 결과를 보니 null 처리가 빠졌다 그 부분 추가하고 StatService 도 같이 봐줘 길게 쓰는 문장은 피드백이다',
    ]) {
      expect(isVerifyOnly(text)).toBe(false);
    }
    expect(parseSelfReply('검증만 한번 더')).toBe('검증만 한번 더');
    expect(parseSelfReply('재검증')).toBe('재검증');
  });

  test('검증을 말해도 잘못을 짚는 글·「피드백:」 을 붙인 글은 검증 재실행이 아니다', () => {
    for (const text of [
      '검증 로직이 틀렸어요',
      '입력값 검증이 빠졌어요',
      '검증에서 왜 이게 통과했지',
      '검증 단계에 버그가 있어 보여요',
      'verify step is broken',
    ]) {
      expect(isVerifyOnly(text)).toBe(false);
    }
    for (const text of ['피드백: 검증만 다시', 'fb: 재검증', '피드백 검증']) {
      expect(hasFeedbackPrefix(text)).toBe(true);
      expect(isVerifyOnly(text)).toBe(false);
    }
    expect(hasFeedbackPrefix('검증만 다시')).toBe(false);
    expect(hasFeedbackPrefix(null)).toBe(false);
    // 접두어를 붙인 글은 접두어를 뗀 본문이 피드백으로 간다
    expect(parseSelfReply('피드백: 검증 로직이 틀렸어요')).toBe('검증 로직이 틀렸어요');
  });

  test('스티커와 짧은 추임새는 문장으로 보지 않는다', () => {
    expect(looksLikeSentence('(충격_우람)')).toBe(false);
    expect(looksLikeSentence('ㅋㅋㅋ')).toBe(false);
    expect(looksLikeSentence('ok')).toBe(false);
    expect(looksLikeSentence('!!!!!!!!!!')).toBe(false);
    expect(looksLikeSentence('이 설계 괜찮아 보이는데 진행하자')).toBe(true);
    expect(looksLikeSentence('please change the default value')).toBe(true);
  });

  test('뜻 비교용 정규화', () => {
    expect(norm(' 진행해 줘!! ')).toBe('진행해줘');
    expect(norm('「OK」.')).toBe('ok');
    expect(norm(null)).toBe('');
  });

  test('글 앞의 세션 참조를 떼어 낸다', () => {
    const waiting = [
      { id: 1, projectPath: 'acme/shop', issueNumber: 1 },
      { id: 2, projectPath: 'acme/shop', issueNumber: 7 },
      { id: 3, projectPath: 'Acme/Board', issueNumber: 7 },
    ];
    expect(splitSessionRef('#1 진행', waiting)).toEqual({ sessionId: 1, rest: '진행' });
    expect(splitSessionRef('shop#7 피드백: 두 줄\n입니다', waiting)).toEqual({ sessionId: 2, rest: '피드백: 두 줄\n입니다' });
    expect(splitSessionRef('acme/board#7: 중단', waiting)).toEqual({ sessionId: 3, rest: '중단' });
    expect(splitSessionRef('#7 진행', waiting)).toBeNull(); // 두 프로젝트에 같은 번호 — 프로젝트까지 써야 한다
    expect(splitSessionRef('#9 진행', waiting)).toBeNull();
    expect(splitSessionRef('op#1 진행', waiting)).toBeNull(); // 이름의 일부만 맞는 것은 받지 않는다
    expect(splitSessionRef('진행', waiting)).toBeNull();
    expect(splitSessionRef(null, waiting)).toBeNull();
  });

  test('중단 대상 안내', () => {
    expect(abortStateLabel('NEW')).toBe('대기열');
    expect(abortStateLabel('REVIEW_WAIT')).toBe('리뷰 확인 대기');
    expect(abortStateLabel('ETC')).toBe('ETC');
    expect(abortStateLabel(null)).toBe('');
    expect(
      abortChooseText([
        { projectPath: 'acme/shop', issueNumber: 1, state: 'FIXING' },
        { projectPath: 'acme/shop', issueNumber: 2, state: 'PREPARING' },
      ]),
    ).toBe('중단할 대상을 지정하세요(예: 이슈 중단 acme/shop#1) — 대상 2건: acme/shop#1 (수정 중), acme/shop#2 (선분석 중)');
  });
});

describe('참고 저장소 표기', () => {
  test('저장소와 브랜치 표기 세 가지', () => {
    const description = [
      '## 배경',
      '설명 acme/shop/board 는 여기선 무시.',
      '## 참고 저장소 (읽기 전용, 수정 금지)',
      '- `acme/shop/batch` **main** 브랜치. 원본 위치 `src/main/java/com/acme/batch/application/`:',
      '  - `controller/` — `@Call(name, title)` 메서드',
      '- group/other@release/1.2',
      '- group/third develop 브랜치',
      '- 이 저장소: `docs/03-job-contract.md`, `jobs/java/sample`',
      '## 해야 할 일',
      '- group/ignored 는 다른 절',
    ].join('\n');
    expect(parseReferenceRepos(description)).toEqual([
      { path: 'acme/shop/batch', branch: 'main' },
      { path: 'group/other', branch: 'release/1.2' },
      { path: 'group/third', branch: 'develop' },
    ]);
  });

  test('브랜치가 없으면 null, 같은 저장소는 한 번만', () => {
    expect(parseReferenceRepos('# 참고저장소\n- grp/repo\n- grp/repo@main\n')).toEqual([{ path: 'grp/repo', branch: null }]);
    expect(parseReferenceRepos('### Reference Repos\r\n- grp/repo@dev\r\n')).toEqual([{ path: 'grp/repo', branch: 'dev' }]);
  });

  test('절이 없으면 아무것도 없다', () => {
    expect(parseReferenceRepos('본문에 grp/repo 가 있어도 절이 없으면 무시')).toEqual([]);
    expect(parseReferenceRepos(null)).toEqual([]);
  });

  test('파일 경로·생략 표기는 저장소가 아니다', () => {
    const description = '## 참고 저장소\n- src/main/App.java, conf/app.yml, docs/guide, jobs/java/sample, resources/.../dsl, a/b.';
    expect(parseReferenceRepos(description)).toEqual([]);
  });
});

describe('글 도우미', () => {
  test('스캔 라벨이 비면 처리하지 않는다', () => {
    expect(hasScanLabel(null)).toBe(false);
    expect(hasScanLabel('  ')).toBe(false);
    expect(hasScanLabel('ai-fix')).toBe(true);
  });

  test('첫 줄·마지막 줄·줄임', () => {
    expect(firstLine('  첫 줄 \n둘째')).toBe('첫 줄');
    expect(firstLine('한 줄')).toBe('한 줄');
    expect(lastLine('a\n 3 files changed \n')).toBe('3 files changed');
    expect(lastLine(' ')).toBe('(변경 없음)');
    expect(lastLine(null)).toBe('(변경 없음)');
    expect(abbreviate('abcdef', 3)).toBe('abc…');
    expect(abbreviate('abc', 3)).toBe('abc');
    expect(abbreviate(null, 3)).toBe('');
  });

  test('설계 확인을 넘겨도 되는지: 「## 확인 필요」가 있고 비었거나 「없음」뿐', () => {
    const d = (body: string) => `## 작업 유형\nfix\n## 원인\nA.java:10\n## 확인 필요\n${body}`;
    for (const ok of ['없음', ' 없음. ', '- 없음', '-  없음.', '', '\n\n']) {
      expect(designNeedsNoConfirm(d(ok)), JSON.stringify(ok)).toBe(true);
    }
    for (const ask of ['- 기존 API 를 바꿔도 되는지', '없음 — 다만 배포 시각 확인', '없음\n- 그런데 DB 는?', '"없음"', '**없음**']) {
      expect(designNeedsNoConfirm(d(ask)), ask).toBe(false);
    }
    // 절이 없으면 넘기지 않는다(section() 은 글 전체를 준다)
    expect(designNeedsNoConfirm('## 작업 유형\nfix\n## 원인\nA')).toBe(false);
    // 다음 절 앞에서 끝난다
    expect(designNeedsNoConfirm('## 확인 필요\n없음\n## 답변\n네')).toBe(true);
    expect(designNeedsNoConfirm(null)).toBe(false);
  });
});

describe('PR 뒤 답변·까닭', () => {
  test('병합 낱말은 셋, 진행·네는 병합이 아니다', () => {
    expect(['병합', '머지', 'merge', 'Merge', ' 병합 '].every((w) => MERGE.has(norm(w)))).toBe(true);
    expect(['진행', '네', 'ok', '확인', '푸시'].some((w) => MERGE.has(norm(w)))).toBe(false);
    expect(parseSelfReply('병합')).toBe('병합');
    expect(parseSelfReply('머지')).toBe('머지');
    expect(parseSelfReply('Merge')).toBe('Merge');
    expect(parseSelfReply('병합해 주세요')).toBeNull(); // 낱말 하나만 받는다
  });

  test('「병합 shop#1」 을 대상 앞 꼴로 바꾼다', () => {
    expect(normalizeMergeReply('병합 shop#1')).toBe('shop#1 병합');
    expect(normalizeMergeReply('merge acme/shop#12')).toBe('acme/shop#12 merge');
    expect(normalizeMergeReply('  머지   #3 ')).toBe('#3 머지');
    expect(normalizeMergeReply('shop#1 병합')).toBe('shop#1 병합');
    expect(normalizeMergeReply('병합')).toBe('병합');
    expect(normalizeMergeReply('진행 shop#1')).toBe('진행 shop#1'); // 병합 낱말만
    expect(normalizeMergeReply('병합해 주세요 shop#1 은')).toBe('병합해 주세요 shop#1 은'); // 낱말 하나 + 참조 하나일 때만
  });

  test('반박 절', () => {
    expect(rebuttalOf('## 변경 요약\n없음\n## 반박\n테스트가 시간에 따라 흔들립니다(코드와 무관)')).toBe(
      '테스트가 시간에 따라 흔들립니다(코드와 무관)',
    );
    expect(rebuttalOf('## 반박\n첫 줄\n둘째 줄\n## 다음\nx')).toBe('첫 줄\n둘째 줄');
    expect(rebuttalOf('## 반박\n없음')).toBeNull();
    expect(rebuttalOf('## 반박\n- 없음.')).toBeNull();
    expect(rebuttalOf('## 반박\n')).toBeNull();
    expect(rebuttalOf('반박 절이 없는 글')).toBeNull(); // section() 은 제목이 없으면 글 전체 — 그것으로 판정하지 않는다
    expect(rebuttalOf(null)).toBeNull();
  });

  test('짧은 SHA·까닭 글', () => {
    expect(shortSha('abcdef1234567890')).toBe('abcdef1');
    expect(shortSha(null)).toBe('');
    expect(shortSha(undefined)).toBe('');
    expect(reasonTimeout(60)).toBe('CI 시간 초과(60분)');
    expect(reasonFixMax(2)).toBe('CI 실패 — 자동 수정 2회를 다 씀');
    expect(reasonForeign('b'.repeat(40))).toBe('다른 커밋이 들어옴(bbbbbbb) — 받아들일지 정해 주세요');
    expect(reasonRebuttal('흔들리는 테스트')).toBe('수정 세션이 고치지 않음(반박): 흔들리는 테스트');
    expect(reasonRebuttal('x'.repeat(400))).toBe(`수정 세션이 고치지 않음(반박): ${'x'.repeat(300)}…`);
    expect(reasonRestart([])).toBe('재시작으로 수정이 끊김');
    expect(reasonRestart(['a.ts', 'b.ts'])).toBe('재시작으로 수정이 끊김 — 안 올린 변경: a.ts, b.ts');
    expect(reasonRestart(['1', '2', '3', '4', '5', '6', '7'])).toBe('재시작으로 수정이 끊김 — 안 올린 변경: 1, 2, 3, 4, 5 외 2개');
    expect(reasonFixFailed('boom')).toBe('수정 세션 실패: boom — 변경은 작업트리에 남김');
    expect(reasonPushFailed('rejected')).toBe('푸시 실패: rejected — 커밋을 풀어 변경을 작업트리에 남김');
    expect(reasonWorktree('no branch')).toBe('작업트리를 다시 만들지 못함: no branch');
    expect(reasonCancelled(['test', 'lint'])).toBe('체크가 취소되었습니다 — 다시 돌려 주세요: test, lint');
    expect(reasonCiChanged(['test'])).toBe('CI 결과가 바뀌었습니다 — 실패: test');
    expect(reasonReadFailed('GitHub 401')).toBe('GitHub 에서 PR 상태를 읽지 못했습니다: GitHub 401');
    expect(reasonChecksUnreadable('FORBIDDEN')).toBe('CI 결과를 읽지 못했습니다(토큰 권한을 확인하세요): FORBIDDEN');
    // 405 는 병합 방식만이 아니라 브랜치 보호·승인 조건으로도 난다 — GitHub 의 문구와 함께(N3)
    expect(reasonMergeFailed(405, 'GitHub 405 오류: Pull Request is not mergeable')).toBe(
      '병합 실패(405): GitHub 405 오류: Pull Request is not mergeable — 병합 방식(설정 → 대상 프로젝트)·브랜치 보호·승인 조건을 확인하세요',
    );
    expect(reasonMergeFailed(405, '')).toBe('병합 실패(405) — 병합 방식(설정 → 대상 프로젝트)·브랜치 보호·승인 조건을 확인하세요');
    expect(reasonMergeFailed(422, 'Required status check is expected')).toBe('병합 실패(422): Required status check is expected');
    expect(reasonMergeError('boom')).toBe('병합 처리 중 오류: boom — 병합됐는지 다음 확인이 봅니다');
    expect(reasonSyncFailed(['a.ts', '(올리지 않은 커밋)'])).toBe(
      '원격과 맞추지 못함(안 올린 변경: a.ts, (올리지 않은 커밋)) — 「피드백」으로 다시 시키거나 중단하세요',
    );
    expect(reasonSyncFailed([])).toBe('원격과 맞추지 못함 — 「피드백」으로 다시 시키거나 중단하세요');
    expect(REASON_MERGE_UNKNOWN).toBe('재시작으로 병합 결과를 모름 — 다음 확인이 병합 여부를 봅니다');
    // 앞 head 에 머묾(I1)·확인 중 오류(I4)
    expect(reasonHeadBehind('a'.repeat(40))).toBe(
      'PR head 가 봇의 앞 커밋(aaaaaaa)에 머묾 — 새 푸시가 반영되지 않았거나 되돌려졌는지 GitHub 에서 확인하세요',
    );
    expect(reasonHeadBehind('')).toBe('PR head 를 읽지 못함 — GitHub 에서 PR 을 확인하세요');
    expect(reasonCheckError('disk full')).toBe('확인 중 오류: disk full — 사람이 확인해 주세요');
    expect(reasonCheckError('x'.repeat(300))).toBe(`확인 중 오류: ${'x'.repeat(200)}… — 사람이 확인해 주세요`);
  });

  test('CI 에서 나온 까닭만 병합 대기 중에 고쳐 쓴다(isCiReason), 병합 대기의 「진행」·「검증」(isApproveOrVerify)', () => {
    for (const r of [
      REASON_REVIEW_OFF,
      REASON_NO_RUN,
      REASON_CI_RUNNING,
      reasonTimeout(60),
      reasonCancelled(['test']),
      reasonCiChanged(['test']),
      reasonReadFailed('GitHub 401'),
      reasonChecksUnreadable('FORBIDDEN'),
    ]) {
      expect(isCiReason(r)).toBe(true);
    }
    for (const r of [
      REASON_DIRTY,
      REASON_MERGE_UNKNOWN,
      reasonFixMax(2),
      reasonForeign('b'.repeat(40)),
      reasonRebuttal('x'),
      reasonMergeFailed(405, ''),
      '',
      null,
    ]) {
      expect(isCiReason(r)).toBe(false);
    }
    expect(isCancelledReason(reasonCancelled(['test']))).toBe(true);
    expect(isCancelledReason(reasonCiChanged(['test']))).toBe(false);
    expect(['진행', '승인', 'ok', '검증', '검증만 다시'].map((t) => isApproveOrVerify(t))).toEqual([true, true, true, true, true]);
    expect(['병합', '중단', '피드백: 검증만 다시', '검증 로직이 틀렸어요', '로그를 한국어로'].map((t) => isApproveOrVerify(t))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test('병합 대기 알림: 첫 줄은 까닭, BLOCKED 면 GitHub 에서 직접', () => {
    const base = {
      ref: 'acme/shop#1',
      title: '이슈 1',
      reason: REASON_REVIEW_OFF,
      prUrl: 'https://github.com/acme/shop/pull/3',
      headSha: 'c'.repeat(40),
      base: 'develop',
      mergeState: 'CLEAN',
      port: 8777,
      sessionId: 1,
    };
    const t = mergeWaitText(base);
    expect(t.split('\n')[0]).toBe('병합 대기 acme/shop#1: CI 통과 — 리뷰 꺼짐, 사람 확인');
    expect(t).toContain('제목: 이슈 1');
    expect(t).toContain('PR: https://github.com/acme/shop/pull/3 (head ccccccc → develop)');
    expect(t).toContain('답변: 「병합 acme/shop#1」 / 「acme/shop#1 피드백: …」 / 「acme/shop#1 중단」');
    expect(t).toContain('http://localhost:8777/agent#s=1');
    expect(t).not.toContain('GitHub 규칙');
    const blocked = mergeWaitText({ ...base, mergeState: 'BLOCKED' });
    expect(blocked).toContain('GitHub 규칙이 병합을 막고 있습니다(승인 필요 등) — GitHub 에서 직접 병합하세요');
    expect(mergeWaitText({ ...base, mergeState: 'DIRTY', reason: REASON_DIRTY })).toContain('봇이 기준 브랜치를 합쳐 주지 않습니다');
    const bare = mergeWaitText({ ...base, title: null, prUrl: null, headSha: null, base: null, mergeState: null });
    expect(bare.split('\n')).toHaveLength(2); // 첫 줄 + 답변
    // CI 줄(I2): 보여 주는 head 의 체크만 센다
    const withCi = mergeWaitText({ ...base, ci: 'CI: 통과 2 · 실패 1' });
    expect(withCi.split('\n')[3]).toBe('CI: 통과 2 · 실패 1');
    // 덧붙임: 까닭은 그대로인데 다시 알리는 이유(늦은 CI 실패) — 첫 줄 바로 아래. 알림함 수준은 첫 줄이 정한다(wait)
    expect(ciTurnedFailedNote(['test', 'e2e'])).toBe(
      '⚠️ 앞 알림 뒤 CI 가 실패로 바뀌었습니다: test, e2e — 앞 알림의 병합 버튼은 더 받지 않습니다.',
    );
    expect(ciTurnedFailedNote(['test'], true)).toBe(
      '⚠️ 앞 알림 뒤 CI 가 취소로 바뀌었습니다: test — 앞 알림의 병합 버튼은 더 받지 않습니다.',
    );
    const noted = mergeWaitText({ ...base, reason: reasonRebuttal('의도된 동작'), note: ciTurnedFailedNote(['test']) }).split('\n');
    expect(noted.slice(0, 3)).toEqual([
      '병합 대기 acme/shop#1: 수정 세션이 고치지 않음(반박): 의도된 동작',
      ciTurnedFailedNote(['test']),
      '제목: 이슈 1',
    ]);
    expect(issueLevel(noted[0]!)).toBe('wait');
    expect(mergeWaitText({ ...base, note: null })).toBe(t);
    expect(mergeWaitText({ ...base, note: '' })).toBe(t);
  });

  test('병합 대기 알림의 CI 줄: 그 head 의 체크만 세고, 다른 head 의 결과면 「아직 없음」(I2)', () => {
    const head = 'c'.repeat(40);
    const view = (name: string, outcome: 'pass' | 'pending' | 'fail') => ({ name, outcome, status: '', required: false, url: null });
    const detail = { headSha: head, checks: [view('a', 'pass'), view('b', 'pass'), view('c', 'pending'), view('d', 'fail')], local: null };
    expect(ciLine(detail, head)).toBe('CI: 통과 2 · 진행 중 1 · 실패 1');
    expect(ciLine(detail, 'e'.repeat(40))).toBe('CI: 이 커밋(eeeeeee)의 결과 아직 없음');
    expect(ciLine(null, head)).toBe('CI: 이 커밋(ccccccc)의 결과 아직 없음');
    expect(ciLine({ headSha: head, checks: [], local: null }, head)).toBe('CI: 체크 없음');
    expect(ciLine({ headSha: head, checks: [], local: { command: 'npm test', ok: false, output: '', elapsedMs: 1 } }, head)).toBe(
      'CI 없음 — 검사 명령 실패: npm test',
    );
  });
});

describe('PR 리뷰의 글(3.6.0)', () => {
  test('시험 경로(isTestPath): 폴더 조각과 파일 이름 꼴 — low 수준이 읽지 않는 경로', () => {
    for (const p of [
      'test/stats.test.js',
      'tests/unit/a.py',
      'src/__tests__/a.tsx',
      'pkg/spec/a_spec.rb',
      'internal/testdata/big.json',
      'web/fixtures/user.json',
      'pkg/stats_test.go',
      'src/a.test.ts',
      'src/a.spec.tsx',
      'src\\Test\\A.java',
      './test/a.js',
      'src/__mocks__/fs.ts',
      'src/__snapshots__/a.tsx.snap',
      'ui/Button.snap',
      'src/__fixtures__/a.json',
    ]) {
      expect([p, isTestPath(p)]).toEqual([p, true]);
    }
    for (const p of [
      'src/stats.js',
      'src/testing.js',
      'latest/a.js',
      'contest/a.js',
      'src/test.js',
      'src/spec.ts',
      'docs/test',
      'src/attest.go',
      'fixtures',
      '',
    ]) {
      expect([p, isTestPath(p)]).toEqual([p, false]);
    }
  });

  test('리뷰 설정 파일(isReviewConfigPath): 어느 깊이든, 대소문자 무시', () => {
    for (const p of [
      'CLAUDE.md',
      'claude.md',
      'docs/Claude.MD',
      'CLAUDE.local.md',
      'pkg/AGENTS.md',
      'REVIEW.md',
      '.gitattributes',
      'sub/.gitattributes',
      '.claude/settings.json',
      '.claude/skills/code-review/SKILL.md',
      'pkg/.Claude/commands/x.md',
      '.claude',
      '.\\.claude\\settings.local.json',
    ]) {
      expect([p, isReviewConfigPath(p)]).toEqual([p, true]);
    }
    for (const p of [
      'docs/old.md',
      'src/claude.ts',
      'README.md',
      '.gitignore',
      'claude/settings.json',
      'src/CLAUDE.md.bak',
      'my.claude/x',
      '.github/workflows/ci.yml',
      '',
    ]) {
      expect([p, isReviewConfigPath(p)]).toEqual([p, false]);
    }
  });

  test('PR 코멘트에 싣는 글(commentSafe): 첫 문장·길이·멘션·참조·그림·링크·표·HTML·경로', () => {
    expect(commentSafe('널 확인이 빠졌다. 고치는 법은 이렇다.')).toBe('널 확인이 빠졌다.');
    expect(commentSafe('stats.js 의 mean 이 틀렸다! 둘째 문장')).toBe('stats.js 의 mean 이 틀렸다!');
    // 너무 앞에서 끊기는 마침 부호(약어·번호)는 넘기고 다음 자리에서 끊는다. 마침 부호가 없으면 글 전체
    expect(commentSafe('e.g. 짧다. 그리고 계속')).toBe('e.g. 짧다.');
    expect(commentSafe('1. 널 확인이 없다. 둘째')).toBe('1. 널 확인이 없다.');
    expect(commentSafe('마침 부호 없이 끝나는 글')).toBe('마침 부호 없이 끝나는 글');
    expect(commentSafe('가'.repeat(200))).toBe(`${'가'.repeat(COMMENT_SUMMARY_MAX)}…`);
    expect(commentSafe('첫 줄\n둘째\t줄\r\n셋째')).toBe('첫 줄 둘째 줄 셋째');
    expect(commentSafe('@octocat 과 @team/dev 에게')).toBe('@\u200boctocat 과 @\u200bteam/dev 에게');
    expect(commentSafe('이슈 #12 와 acme/shop#7, GH-3 참고')).toBe('이슈 #\u200b12 와 acme/shop#\u200b7, GH-\u200b3 참고');
    expect(commentSafe('색 #fff 는 그대로')).toBe('색 #fff 는 그대로');
    expect(commentSafe('![a](https://evil.example/x?q=1) 와 [b](http://x.example)')).toBe(
      '!\\[a]\\(`https://evil.example/x?q=1`) 와 [b]\\(`http://x.example`)',
    );
    expect(commentSafe('a | b || c')).toBe('a \\| b \\|\\| c');
    expect(commentSafe('이미 무른 \\| 와 끝의 \\')).toBe('이미 무른 \\\\\\| 와 끝의 \\\\');
    expect(commentSafe('<script>alert(1)</script> & <b>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;');
    expect(commentSafe('`code` 와 ``두 겹``')).toBe("'code' 와 ''두 겹''");
    expect(commentSafe(null)).toBe('');
    expect(commentSafe('   ')).toBe('');
  });

  test('PR 코멘트에 싣는 글: 이 PC 의 절대 경로를 지운다(준 뿌리·사용자 홈 꼴)', () => {
    const roots = ['/var/folders/x/T/work/acme__shop__wt/issue-1', '/private/var/folders/x/T/work/acme__shop__wt/issue-1', '/Users/me'];
    expect(commentSafe('/private/var/folders/x/T/work/acme__shop__wt/issue-1/src/a.js 의 버그', roots)).toBe('…/src/a.js 의 버그');
    expect(commentSafe('/var/folders/x/T/work/acme__shop__wt/issue-1/src/a.js 의 버그', roots)).toBe('…/src/a.js 의 버그');
    expect(commentSafe('~/.claude 가 아니라 /Users/me/.claude/CLAUDE.md 의 규칙', roots)).toBe(
      '~/.claude 가 아니라 …/.claude/CLAUDE.md 의 규칙',
    );
    // 뿌리를 주지 않아도 사용자 홈 꼴은 지운다
    expect(commentSafe('/Users/alice/secret 과 /home/bob/x 와 C:\\Users\\carol\\y')).toBe('…/secret 과 …/x 와 …\\\\y');
    expect(commentPath('/Users/me/work/src/a.js', 3, roots)).toBe('`…/work/src/a.js:3`');
    expect(commentPath('src\\a`b|c.js', null)).toBe('`src/ab\\|c.js`');
    expect(codeSpan('  ')).toBe('');
  });

  test('PR 코멘트에 싣는 글: 비밀 꼴을 가린다(토큰·키·긴 16진/base64 덩어리) — 보통 글·경로는 그대로', () => {
    // 시험 글의 토큰 꼴은 이어 붙여 만든다(저장소의 비밀 검사가 이 파일을 막지 않게)
    const mixed = 'a1B2c3D4e5'.repeat(4);
    const ghp = `gh${'p_'}${mixed}`;
    expect(commentSafe(`토큰 ${ghp} 이 설정에 남아 있다.`)).toBe('토큰 [가림] 이 설정에 남아 있다.');
    expect(maskSecrets(`A ${ghp} B`)).toBe('A [가림] B');
    const shaped = [
      `gh${'o_'}${mixed}`,
      `gh${'u_'}${mixed}`,
      `gh${'s_'}${mixed}`,
      `gh${'r_'}${mixed}`,
      `github${'_pat_'}11ABCDEFG0abcdefghij_${'xYz9'.repeat(10)}`,
      `sk${'-ant-'}api03-${'aB3_-'.repeat(12)}`,
      `sk${'-'}${'proj1234'.repeat(5)}`,
      `xox${'b-'}1234567890-abcdefghij`,
      `xox${'p-'}1234567890-abcdefghij`,
      `AK${'IA'}IOSFODNN7EXAMPLE`,
    ];
    for (const secret of shaped) {
      expect([secret, maskSecrets(`값은 ${secret} 이다`)]).toEqual([secret, '값은 [가림] 이다']);
      expect([secret, maskSecrets(`KEY=${secret}`)]).toEqual([secret, 'KEY=[가림]']);
    }
    // 긴 16진 덩어리(40자 git SHA 포함)·base32·base64 — 앞에 이름이 붙어 있어도
    const hex32 = 'd41d8cd98f00b204e9800998ecf8427e';
    const sha40 = '3f2a9c8e7b6d5a4f3e2d1c0b9a8f7e6d5c4b3a29';
    const base64 = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYzX9q+Lm2Tk';
    const base64url = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    expect(maskSecrets(`해시 ${hex32} 와 ${sha40}`)).toBe('해시 [가림] 와 [가림]');
    expect(maskSecrets(`token_${sha40}`)).toBe('[가림]');
    expect(maskSecrets(`비밀 키 ${base64} 가 보인다`)).toBe('비밀 키 [가림] 가 보인다');
    expect(maskSecrets(`${'QUJD'.repeat(3)}${base64}==`)).toBe('[가림]');
    expect(maskSecrets(`JWT ${base64url}.${base64url}x.sig`)).toBe('JWT [가림].[가림].sig');
    expect(maskSecrets(`MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43UOV3HO6DZPI`)).toBe('[가림]');
    // 개인 키 블록은 끝 표시까지, 끝 표시가 없으면 글 끝까지
    const pem = `-----BEGIN OPENSSH ${'PRIVATE KEY'}----- b3BlbnNzaC1r ZXktdjE= -----END OPENSSH ${'PRIVATE KEY'}-----`;
    expect(maskSecrets(`키: ${pem} 뒤`)).toBe('키: [가림] 뒤');
    expect(maskSecrets(`키: -----BEGIN RSA ${'PRIVATE KEY'}----- MIIEow IBAAK`)).toBe('키: [가림]');
    // 자르기 전에 가린다 — 잘린 토큰의 앞부분이 남지 않는다. 주소 안의 토큰도
    expect(commentSafe(`${'가'.repeat(150)} ${ghp}`)).toBe(`${'가'.repeat(150)} [가림]`);
    expect(commentSafe(`https://x-access-token:${ghp}@github.com/acme/shop.git 에서 받는다`)).not.toContain(mixed.slice(0, 12));
    // 경로 칸도 가린다(범위 밖 지적의 경로는 모델이 쓴 그대로다)
    expect(commentPath(ghp, null)).toBe('`[가림]`');
    expect(commentPath(`conf/${sha40}.pem`, 3)).toBe('`[가림].pem:3`');
    // 보통 글·식별자·경로·짧은 SHA 는 그대로
    for (const plain of [
      '널 확인이 빠져 로그인 요청이 500 으로 끝난다',
      'src/test/java/com/acme/shop/order/OAuth2LoginControllerIntegrationTest.java 의 단정이 틀렸다',
      'server/src/agent/claude/review-parse-helpers-for-range-detection.ts',
      'handleUserAuthenticationTokenRefreshAndRetryWithBackoff2 가 두 번 불린다',
      'convert_snake_case_identifier_to_camel_case_and_back_again 은 느리다',
      'task-force-management-committee-report 와 risk-assessment-of-everything-else',
      '커밋 abc1234 와 0123456789ab 에서 바뀌었다',
      'AKIA 로 시작하는 낱말 AKIABC 는 그대로',
    ]) {
      expect(maskSecrets(plain)).toBe(plain);
    }
  });

  test('비밀 꼴 가리기는 긴 줄에서도 금방 끝난다(되짚기가 길이에 비례)', () => {
    const started = performance.now();
    for (const long of [
      'a'.repeat(200_000),
      `${'a1'.repeat(100_000)}!`,
      `${'-----BEGIN PRIVATE KEY----'.repeat(8_000)}`,
      `${'sk-'.repeat(60_000)}`,
      `${'gh'.repeat(100_000)}p_`,
      `${'aB3/'.repeat(50_000)}`,
      `${'= '.repeat(100_000)}`,
    ]) {
      maskSecrets(long);
      commentSafe(long);
    }
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test('리뷰에서 나온 병합 대기 까닭', () => {
    expect(REASON_REVIEW_OFF).toBe('CI 통과 — 리뷰 꺼짐, 사람 확인');
    expect(REASON_LOCAL_REVIEW_OFF).toBe('검사 명령 통과(CI 없음) — 리뷰 꺼짐, 사람 확인');
    expect(REASON_REVIEW_PASSED).toBe('CI·리뷰 통과 — 자동 병합 꺼짐, 사람 확인');
    expect(REASON_LOCAL_REVIEW_PASSED).toBe('검사 명령·리뷰 통과(CI 없음) — 자동 병합 꺼짐, 사람 확인');
    expect(REASON_CI_PASSED).toBe('CI 통과(늦게 끝남) — 리뷰 안 함, 사람 확인');
    expect(REASON_REVIEW_EMPTY).toBe('리뷰할 변경이 없음');
    expect(REASON_REVIEW_REPEAT).toBe('같은 리뷰 지적에 앞서 반박함 — 사람 판단');
    expect(reasonReviewed(2)).toBe('리뷰 지적 2건 — 이미 리뷰한 커밋, 사람 확인');
    expect(reasonReviewedBroken('Skill 도구가 없습니다')).toBe(
      '리뷰가 온전하지 않았던 커밋 — 다시 리뷰하지 않음, 사람 확인: Skill 도구가 없습니다',
    );
    expect(reasonReviewedBroken(null)).toBe('리뷰가 온전하지 않았던 커밋 — 다시 리뷰하지 않음, 사람 확인');
    expect(reasonReviewBroken('리뷰가 이 PR 범위의 diff 를 읽지 않았습니다')).toBe(
      '리뷰가 온전히 돌지 않음: 리뷰가 이 PR 범위의 diff 를 읽지 않았습니다 — 사람 확인',
    );
    expect(reasonReviewBroken('  ')).toBe('리뷰가 온전히 돌지 않음 — 사람 확인');
    expect(reasonReviewTree(null)).toStartWith('리뷰하지 않음 — 작업트리가 PR head 와 다름');
    expect(reasonReviewTree(['a.js', 'b.js'])).toBe('리뷰하지 않음 — 작업트리에 안 올린 변경이 남음: a.js, b.js');
    expect(reasonReviewConfig(['CLAUDE.md', '.claude/settings.json'])).toBe(
      '리뷰 설정 파일이 바뀜(CLAUDE.md, .claude/settings.json) — 자동 리뷰를 건너뜀, 사람 확인',
    );
    expect(reasonReviewTooBig(13141, 8000)).toBe('변경이 커서 리뷰하지 않음(13141줄, 상한 8000줄) — 사람 확인');
    expect(reasonReviewFixMax(2)).toBe('리뷰 지적 — 자동 수정 2회를 다 씀');
    expect(reasonReviewRebuttal('의도된 동작')).toBe('리뷰 지적에 반박 — 사람 판단: 의도된 동작');
    expect(abortStateLabel('PR_REVIEWING')).toBe('PR 리뷰 중');
  });

  test('통과로 알린 까닭은 CI 까닭이다(늦은 실패에 다시 알린다) — 리뷰 지적에서 나온 까닭은 아니다(P5)', () => {
    for (const r of [
      REASON_REVIEW_OFF,
      REASON_LOCAL_REVIEW_OFF,
      REASON_REVIEW_PASSED,
      REASON_LOCAL_REVIEW_PASSED,
      REASON_CI_PASSED,
      REASON_TRIED_PASSED,
      REASON_LOCAL_TRIED_PASSED,
    ]) {
      expect([r, isCiReason(r), isPassedReason(r)]).toEqual([r, true, true]);
    }
    // 통과가 아닌 CI 까닭(실패·도는 중·시간 초과·읽지 못함)은 병합 대기에서 통과로 읽히면 고쳐 쓴다 — 통과로 알린 까닭이 아니다
    for (const r of [
      REASON_NO_RUN,
      REASON_CI_RUNNING,
      reasonTimeout(60),
      reasonCancelled(['test']),
      reasonCiChanged(['test']),
      reasonReadFailed('GitHub 401'),
      reasonChecksUnreadable('FORBIDDEN'),
      reasonTriedFailed(['test']),
    ]) {
      expect([r, isCiReason(r), isPassedReason(r)]).toEqual([r, true, false]);
    }
    expect([reasonReviewed(1), reasonFixMax(2), '', null].map((r) => isPassedReason(r))).toEqual([false, false, false, false]);
    for (const r of [
      reasonReviewed(1),
      reasonReviewedBroken('x'),
      reasonReviewBroken('x'),
      reasonReviewTree(null),
      reasonReviewConfig(['CLAUDE.md']),
      reasonReviewTooBig(9000, 8000),
      reasonReviewFixMax(2),
      reasonReviewRebuttal('x'),
      REASON_REVIEW_EMPTY,
      REASON_REVIEW_REPEAT,
    ]) {
      expect([r, isCiReason(r)]).toEqual([r, false]);
    }
  });

  test('병합을 시도한 커밋의 까닭: 통과·실패 모두 CI 까닭이다 — 병합 대기 중에 CI 결과가 바뀌면 고쳐 쓴다', () => {
    expect(REASON_TRIED_PASSED).toBe('CI 통과 — 병합을 시도한 커밋이라 자동 리뷰 안 함, 사람 확인');
    expect(REASON_LOCAL_TRIED_PASSED).toBe('검사 명령 통과(CI 없음) — 병합을 시도한 커밋이라 자동 리뷰 안 함, 사람 확인');
    expect(reasonTriedFailed(['test', 'lint'])).toBe('CI 실패(test, lint) — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인');
    expect(reasonTriedFailed([])).toBe('CI 실패 — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인');
    expect(reasonTriedFailed(['a', 'b', 'c', 'd', 'e', 'f'])).toBe(
      'CI 실패(a, b, c, d, e 외 1개) — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인',
    );
    expect(reasonTriedFailed([], true)).toBe('검사 명령 실패(CI 없음) — 병합을 시도한 커밋이라 자동 수정 안 함, 사람 확인');
    for (const r of [REASON_TRIED_PASSED, REASON_LOCAL_TRIED_PASSED, reasonTriedFailed(['test']), reasonTriedFailed([], true)]) {
      expect([r, isCiReason(r)]).toEqual([r, true]);
    }
    expect(
      [reasonTriedFailed(['test']), reasonTriedFailed([], true), REASON_TRIED_PASSED, reasonFixMax(2), null].map((r) =>
        isTriedFailedReason(r),
      ),
    ).toEqual([true, true, false, false, false]);
    // 병합 대기 알림은 까닭에 「실패」가 들어도 wait
    expect(issueLevel(`병합 대기 acme/shop#1: ${reasonTriedFailed(['test'])}`)).toBe('wait');
  });

  test('자동 병합 관문의 까닭(3.7.0): 글과 분류', () => {
    expect(REASON_OBSERVE_WOULD_MERGE).toBe('CI·리뷰 통과 — 관찰 모드: 자동이었다면 병합, 사람 확인');
    expect(REASON_LOCAL_OBSERVE_WOULD_MERGE).toBe('검사 명령·리뷰 통과(CI 없음) — 관찰 모드: 자동이었다면 병합, 사람 확인');
    expect(reasonObserveHold(['위험 규칙', '브레이크'])).toBe(
      'CI·리뷰 통과 — 관찰 모드: 자동이었다면 보류(위험 규칙, 브레이크), 사람 확인',
    );
    expect(reasonObserveHold(['위험 규칙'], true)).toBe(
      '검사 명령·리뷰 통과(CI 없음) — 관찰 모드: 자동이었다면 보류(위험 규칙), 사람 확인',
    );
    expect(reasonGateHeld(['관문 평가 오류'])).toBe('CI·리뷰 통과 — 자동 병합 보류(관문 평가 오류), 사람 확인');
    expect(reasonGateHeld(['a', 'b', 'c', 'd', 'e', 'f'], true)).toBe(
      '검사 명령·리뷰 통과(CI 없음) — 자동 병합 보류(a, b, c, d, e 외 1개), 사람 확인',
    );
    expect(REASON_AUTO_TRIED_PASSED).toBe('CI 통과 — 자동 병합을 시도한 커밋이라 다시 하지 않음, 사람 확인');
    expect(REASON_LOCAL_AUTO_TRIED_PASSED).toBe('검사 명령 통과(CI 없음) — 자동 병합을 시도한 커밋이라 다시 하지 않음, 사람 확인');
    expect(REASON_AUTO_MERGE_UNKNOWN).toBe('자동 병합의 결과를 모름 — 사람 확인');
    expect(REASON_AUTO_MERGE_HEAD).toBe('자동 병합 직전에 PR 이 바뀜 — 사람 확인');
    expect(reasonAutoMergeFailed(422, 'Base branch was modified')).toBe(
      '자동 병합을 GitHub 이 거부함(422: Base branch was modified) — 사람 확인',
    );
    expect(reasonAutoMergeFailed(405, '')).toBe('자동 병합을 GitHub 이 거부함(405) — 사람 확인(병합 방식·브랜치 보호·승인 조건)');
    expect(reasonAutoMergeError('boom')).toBe('자동 병합 처리 중 오류: boom — 사람 확인(병합됐는지는 다음 확인이 봅니다)');
    expect(reasonBotHeadMoved('a'.repeat(40))).toBe('봇의 커밋(aaaaaaa)이 올라가 있음 — CI 를 다시 봅니다');
    // 관문의 통과 계열은 「통과로 알린 까닭」이고 CI 까닭이다(늦은 실패는 다시 알리고, 여전히 통과면 그대로 둔다)
    for (const r of [
      REASON_OBSERVE_WOULD_MERGE,
      REASON_LOCAL_OBSERVE_WOULD_MERGE,
      reasonObserveHold(['위험 규칙']),
      reasonObserveHold(['위험 규칙'], true),
      reasonGateHeld(['브레이크']),
      reasonGateHeld(['브레이크'], true),
      REASON_AUTO_TRIED_PASSED,
      REASON_LOCAL_AUTO_TRIED_PASSED,
    ]) {
      expect([r, isPassedReason(r), isCiReason(r)]).toEqual([r, true, true]);
    }
    // 봇의 커밋을 따라간 까닭은 CI 까닭이지만 통과는 아니다(새 커밋의 CI 결과가 나오면 고쳐 쓴다)
    expect([isPassedReason(reasonBotHeadMoved('b'.repeat(40))), isCiReason(reasonBotHeadMoved('b'.repeat(40)))]).toEqual([false, true]);
    // 자동 병합의 실패 까닭은 CI 까닭이 아니다(CI 가 바뀌어도 글을 그대로 둔다)
    for (const r of [REASON_AUTO_MERGE_UNKNOWN, REASON_AUTO_MERGE_HEAD, reasonAutoMergeFailed(405, 'x'), reasonAutoMergeError('x')]) {
      expect([r, isPassedReason(r), isCiReason(r)]).toEqual([r, false, false]);
    }
    // 병합 대기 알림은 관문 까닭에도 wait
    for (const r of [
      reasonObserveHold(['CI 통과']),
      reasonGateHeld(['관문 평가 오류']),
      REASON_AUTO_MERGE_UNKNOWN,
      reasonAutoMergeFailed(422, '실패'),
    ]) {
      expect(issueLevel(`병합 대기 acme/shop#1: ${r}`)).toBe('wait');
    }
  });

  test('병합 대기 알림의 관문 줄은 덧붙임 다음, 제목 앞에 싣는다(첫 줄에는 넣지 않는다)', () => {
    const info = {
      ref: 'acme/shop#1',
      title: '주문 오류',
      reason: reasonObserveHold(['위험 규칙']),
      prUrl: 'https://github.com/acme/shop/pull/101',
      headSha: 'a'.repeat(40),
      base: 'develop',
      mergeState: 'CLEAN',
      port: 8777,
      sessionId: 1,
    };
    const lines = mergeWaitText({
      ...info,
      note: '덧붙임',
      gate: ['자동 병합 관문(관찰): 자동이었다면 보류', '· 위험 규칙 — 위험 경로: Makefile', ''],
    }).split('\n');
    expect(lines.slice(0, 5)).toEqual([
      '병합 대기 acme/shop#1: CI·리뷰 통과 — 관찰 모드: 자동이었다면 보류(위험 규칙), 사람 확인',
      '덧붙임',
      '자동 병합 관문(관찰): 자동이었다면 보류',
      '· 위험 규칙 — 위험 경로: Makefile',
      '제목: 주문 오류',
    ]);
    expect(mergeWaitText({ ...info, gate: null })).toBe(mergeWaitText(info));
    expect(mergeWaitText({ ...info, gate: [] })).toBe(mergeWaitText(info));
  });

  test('리뷰의 알림 첫 줄이 알림함 수준을 흐리지 않는다', () => {
    // 병합 대기 알림은 까닭에 「실패」·「중단」이 들어도 wait
    expect(issueLevel(`병합 대기 acme/shop#1: ${reasonReviewBroken('claude(agent) 실패 (exit=1)')}`)).toBe('wait');
    expect(issueLevel(`병합 대기 acme/shop#1: ${REASON_REVIEW_PASSED}`)).toBe('wait');
    // 리뷰 지적 수정의 시작·푸시 알림은 info
    expect(issueLevel('리뷰 지적 반영 시작 acme/shop#1 (1/2회차)')).toBe('info');
    expect(issueLevel('리뷰 지적 반영 푸시 acme/shop#1 (1회차) — head abc1234')).toBe('info');
  });
});
