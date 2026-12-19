import { describe, expect, test } from 'bun:test';

import { FEEDBACK_USAGE, helpText, menu, TABLE, translate, UNKNOWN_REPLY } from '../src/messenger/telegram/commands.ts';

/** Java `TelegramCommandsTest`(TC-034): / 명령 → 한글 명령 변환(순수 함수). */

const BOT = 'dev_bot';

function fwd(text: string): string {
  const r = translate(text, BOT);
  expect(r?.forward).toBeString();
  return r!.forward!;
}

function reply(text: string): string {
  const r = translate(text, BOT);
  expect(r?.reply).toBeString();
  return r!.reply!;
}

describe('TC-034 / 명령 변환', () => {
  test('인자 없는 명령과 인자를 받는 명령', () => {
    expect(fwd('/scan')).toBe('이슈 스캔');
    expect(fwd('/status')).toBe('이슈 상태');
    expect(fwd('/list')).toBe('이슈 목록');
    expect(fwd('/projects')).toBe('이슈 프로젝트');
    expect(fwd('/ask batch: 질문')).toBe('질문 batch: 질문');
    expect(fwd('/ask')).toBe('질문');
    expect(fwd('/issue')).toBe('이슈');
    expect(fwd('/issue repo#3')).toBe('이슈 repo#3');
    expect(fwd('/project_add owner/repo')).toBe('이슈 프로젝트 추가 owner/repo');
    expect(fwd('/project_remove  owner/repo  ')).toBe('이슈 프로젝트 삭제 owner/repo');
    expect(fwd('/work_new 논문: 표 고쳐 줘')).toBe('새작업 논문: 표 고쳐 줘');
  });

  test('확인 대기 답(앞에 repo#n 가능)과 중단', () => {
    expect(fwd('/go')).toBe('진행');
    expect(fwd('/go shop#1')).toBe('shop#1 진행');
    expect(fwd('/diff #7')).toBe('#7 diff');
    expect(fwd('/verify owner/shop#1')).toBe('owner/shop#1 검증');
    expect(fwd('/verify')).toBe('검증');
    expect(fwd('/stop')).toBe('이슈 중단');
    expect(fwd('/stop shop#1')).toBe('이슈 중단 shop#1');
  });

  test('확인 대기 답에 repo#n 이 아닌 인자는 사용법 답', () => {
    expect(reply('/go 지금')).toBe('사용법: /go [repo#n]');
    expect(reply('/stop shop').startsWith('사용법: /stop')).toBe(true);
  });

  test('피드백은 줄바꿈을 지킨다', () => {
    expect(fwd('/feedback shop#1 첫 줄\n둘째 줄')).toBe('shop#1 피드백: 첫 줄\n둘째 줄');
    expect(fwd('/feedback 글 하나')).toBe('피드백: 글 하나');
    expect(fwd('/feedback\n여러\n줄')).toBe('피드백: 여러\n줄');
    expect(reply('/feedback')).toBe(FEEDBACK_USAGE);
    expect(reply('/feedback shop#1')).toBe(FEEDBACK_USAGE);
  });

  test('이름의 대소문자와 봇 이름 접미', () => {
    expect(fwd('/SCAN')).toBe('이슈 스캔');
    expect(fwd('/scan@Dev_Bot')).toBe('이슈 스캔');
    expect(reply('/scan@other_bot')).toBe(UNKNOWN_REPLY);
    expect(translate('/scan@dev_bot', null)?.reply).toBe(UNKNOWN_REPLY);
  });

  test('모르는 명령·도움말·시작·형식이 틀린 명령', () => {
    expect(reply('/nope')).toBe(UNKNOWN_REPLY);
    expect(reply('/')).toBe(UNKNOWN_REPLY);
    expect(reply('/한글')).toBe(UNKNOWN_REPLY);
    expect(reply('/help')).toBe(helpText());
    expect(reply('/start')).toBe(helpText());
  });

  test('/ 로 시작하지 않는 글은 건드리지 않는다', () => {
    expect(translate('이슈 스캔', BOT)).toBeNull();
    expect(translate('hello /scan', BOT)).toBeNull();
    expect(translate(null, BOT)).toBeNull();
  });

  test('명령 표 하나가 메뉴와 도움말의 원천이다', () => {
    const names = new Set(menu().map((m) => m.command));
    expect(names.size).toBe(TABLE.length);
    const help = helpText();
    for (const n of names) {
      expect(help).toContain(`/${n}`);
    }
  });
});
