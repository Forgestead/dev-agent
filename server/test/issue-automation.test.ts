import { afterEach, describe, expect, test } from 'bun:test';

import { type RunRequest, UsageLimitError } from '../src/agent/coding-agent.ts';
import { openMemoryDatabase } from '../src/db/open.ts';
import { issueAutomation, KEY_AUTO_DESIGN, KEY_AUTO_REVIEW } from '../src/issue/automation.ts';
import { Settings } from '../src/setting/settings.ts';
import { DESIGN, type Harness, harness, type HarnessOptions, issue, result, SUMMARY } from './support/issue-harness.ts';

/** PR 전 두 확인의 자동 통과(설계서 1-1): 설정과 상태 기계에서의 동작. */
const PASS = result('## 판정\nPASS\n## 근거\n- 요구 사항을 충족한다');
const FAIL = result('## 판정\nFAIL\n## 근거\n- 널 처리가 빠졌다\n## 수정 요청\n- A.java 의 널 확인');
const ASK = DESIGN.replace('## 확인 필요\n없음', '## 확인 필요\n- 기존 API 를 바꿔도 되는지');
const HOTFIX = DESIGN.replace('fix 로그인 오류 수정', 'hotfix 운영 장애');

let open: Harness[] = [];
afterEach(() => {
  for (const h of open) {
    h.close();
  }
  open = [];
});

function setup(options: HarnessOptions = {}, issues = [issue(1)]): Harness {
  const h = harness(options);
  h.github.add('acme/shop', issues);
  open.push(h);
  return h;
}

function states(h: Harness, sessionId = 1): string[] {
  return h
    .eventsOf(sessionId)
    .filter((e) => e.kind === 'STATE')
    .map((e) => e.message ?? '');
}

async function scanAndSettle(h: Harness): Promise<void> {
  await h.service.scan();
  await h.settle();
}

async function reply(h: Harness, text: string): Promise<void> {
  expect(h.service.deliverReply(text)).toBe('DELIVERED');
  await h.settle();
}

describe('이슈 자동화 설정', () => {
  test('기본은 둘 다 꺼짐, "true" 로 저장한 것만 켜짐', () => {
    const database = openMemoryDatabase();
    try {
      const settings = new Settings(database.db);
      const a = issueAutomation(settings);
      expect([a.autoDesign(), a.autoReview()]).toEqual([false, false]);
      a.setAutoDesign(true);
      expect([a.autoDesign(), a.autoReview()]).toEqual([true, false]);
      expect(settings.get(KEY_AUTO_DESIGN)).toBe('true');
      // 다른 글은 꺼짐
      settings.set(KEY_AUTO_REVIEW, 'yes');
      expect(a.autoReview()).toBe(false);
      a.setAutoDesign(false);
      expect(a.autoDesign()).toBe(false);
    } finally {
      database.close();
    }
  });
});

describe('설계 확인 자동', () => {
  test('끄면(기본) 지금처럼 설계 확인을 기다린다', async () => {
    const h = setup();
    h.agent.script.push(result(DESIGN));
    await scanAndSettle(h);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.sent.at(-1)!.text).toStartWith('[이슈] 설계안 acme/shop#1 — 이슈 1');
  });

  test('켜면 확인할 점이 없는 설계안은 묻지 않고 수정·검증까지 간다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.agent.script.push(result(DESIGN), result(SUMMARY), PASS);
    await scanAndSettle(h);

    // 리뷰 확인 자동은 꺼져 있다
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(states(h)).toEqual(['NEW → ANALYZING', 'ANALYZING → FIXING', 'FIXING → VERIFYING', 'VERIFYING → REVIEW_WAIT']);
    const design = h.sent.find((m) => m.text.startsWith('[이슈] 설계안(자동 진행) acme/shop#1 — 이슈 1'))!;
    // 답변 버튼 없음 — 기다리지 않는다
    expect(design.wait).toBeNull();
    expect(design.text).toContain('## 브랜치 계획\nfix/1 ← develop 기준, PR → develop');
    expect(design.text).not.toContain("'작업 유형: refactor'");
    expect(design.text).toContain(
      '확인할 점이 없어 바로 수정을 시작합니다(설정 → 이슈 자동화). 멈추려면 http://localhost:8777/agent#s=1 에서 「중단」.',
    );
    expect(h.sent.some((m) => m.text === '[이슈] 설계 확인 자동 — 코드 수정을 시작합니다. (수 분 소요)')).toBe(true);
    expect(h.log(1)).toContain('REPLY 자동 진행: 설계 확인 — 확인 필요 없음(설정 → 이슈 자동화)');
    expect(h.notifications.recent().find((n) => n.title.startsWith('설계안(자동 진행)'))!.level).toBe('info');
  });

  test('확인할 점이 있으면 켜도 묻는다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.agent.script.push(result(ASK));
    await scanAndSettle(h);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.sent.at(-1)!.text).toStartWith('[이슈] 설계안 acme/shop#1');
  });

  test('hotfix 는 켜도 묻는다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.agent.script.push(result(HOTFIX));
    await scanAndSettle(h);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
  });

  test('피드백으로 고친 설계는 확인할 점이 없어도 다시 보여 준다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.agent.script.push(result(ASK), result(DESIGN));
    await scanAndSettle(h);
    await reply(h, '피드백: API 는 그대로 두세요');
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.sent.at(-1)!.text).toStartWith('[이슈] 설계안(수정 1) acme/shop#1');
  });

  test('선분석한 설계안도 자리가 나면 묻지 않고 수정한다', async () => {
    const h = setup({ env: { ISSUE_PREFETCH: 'true' } }, [issue(1), issue(2)]);
    h.automation.setAutoDesign(true);
    const byIssue = (request: RunRequest) => result(request.prompt.includes('--- 이슈 #2 ---') ? DESIGN : ASK);
    h.agent.script.push(byIssue, byIssue);
    await scanAndSettle(h);
    // 확인할 점이 있어 기다린다
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(h.session(2).state).toBe('READY');

    h.agent.script.push(result(SUMMARY), PASS);
    // 1번이 끝나 자리가 난다
    await reply(h, '중단');

    expect(states(h, 2)).toEqual([
      'NEW → PREPARING',
      'PREPARING → READY',
      'READY → FIXING',
      'FIXING → VERIFYING',
      'VERIFYING → REVIEW_WAIT',
    ]);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 설계안(자동 진행) acme/shop#2'))).toBe(true);
    expect(h.log(2)).toContain('INFO 선분석 결과 — 확인할 점이 없어 바로 수정합니다');
  });

  test('분석이 끝난 뒤 자동 진행 전에 온 중단은 수정을 띄우지 않는다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.agent.script.push(async () => {
      // 분석 중(ANALYZING)에 누른 중단
      await h.service.abortSession(1);
      return result(DESIGN);
    });
    await scanAndSettle(h);
    expect(h.session(1).state).toBe('ABORTED');
    expect(h.agent.requests).toHaveLength(1);
  });

  test('분석 중에 중단한 세션은 「설계안(자동 진행)… 바로 수정을 시작합니다」를 받지 않는다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.agent.script.push(async () => {
      await h.service.abortSession(1);
      return result(DESIGN);
    });
    await scanAndSettle(h);

    expect(h.session(1).state).toBe('ABORTED');
    expect(states(h)).toEqual(['NEW → ANALYZING', 'ANALYZING → ABORTED']);
    expect(h.sent.some((m) => m.text.includes('설계안(자동 진행)') || m.text.includes('바로 수정을 시작합니다'))).toBe(false);
    expect(h.sent.some((m) => m.text.includes('설계 확인 자동 — 코드 수정을 시작합니다'))).toBe(false);
    expect(h.sent.at(-1)!.text).toStartWith('[이슈] 중단됨 acme/shop#1 (사용자 요청)');
    expect(h.log(1)).not.toContain('REPLY 자동 진행: 설계 확인 — 확인 필요 없음(설정 → 이슈 자동화)');
  });

  test('자동으로 시작한 수정이 한도로 아무것도 못 고치면 설계 확인 대기로 돌아가고, 「진행」은 그 새 대기에 적용된다', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.git.stat = '';
    h.agent.script.push(result(DESIGN), new UsageLimitError("You've hit your session limit", new Date(Date.UTC(2026, 10, 16, 5)), 0));
    await scanAndSettle(h);
    expect(h.session(1).state).toBe('DESIGN_WAIT');
    expect(states(h)).toEqual(['NEW → ANALYZING', 'ANALYZING → FIXING', 'FIXING → DESIGN_WAIT']);
    // 기다리는 알림에는 답변 버튼(대기 대상)이 붙는다
    expect(h.sent.at(-1)!.wait).toMatchObject({ sessionId: 1, state: 'DESIGN_WAIT' });

    h.git.stat = ' A.java | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)';
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.sent.some((m) => m.text === '[이슈] 설계 승인 — 코드 수정을 시작합니다. (수 분 소요)')).toBe(true);
  });
});

async function toDesignWait(h: Harness): Promise<void> {
  h.agent.script.push(result(DESIGN));
  await scanAndSettle(h);
  expect(h.session(1).state).toBe('DESIGN_WAIT');
}

describe('리뷰 확인 자동', () => {
  test('켜면 봇 검사 통과 + 리뷰어 PASS 일 때 묻지 않고 커밋·푸시·Draft PR', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');

    expect(h.session(1).state).toBe('DONE');
    expect(states(h).slice(-3)).toEqual(['FIXING → VERIFYING', 'VERIFYING → PUSHING', 'PUSHING → DONE']);
    expect(h.github.pulls).toHaveLength(1);
    const msg = h.sent.find((m) => m.text.startsWith('[이슈] 수정 완료(자동 진행) acme/shop#1'))!;
    expect(msg.wait).toBeNull();
    expect(msg.text).toContain('## 검증\n✅ 검증 통과 (1회차)');
    expect(msg.text).toContain('## git diff --stat\nA.java | 2 +-');
    expect(h.log(1)).toContain('REPLY 자동 진행: 리뷰 확인 — 봇 검사 통과 · 리뷰어 PASS(설정 → 이슈 자동화)');
    expect(h.notifications.recent().find((n) => n.title.startsWith('수정 완료(자동 진행)'))!.level).toBe('info');
  });

  test('리뷰어 판정을 읽지 못하면(UNKNOWN) 켜도 묻는다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), result('판정을 내리지 못했습니다'));
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.github.pulls).toHaveLength(0);
  });

  test('독립 리뷰어를 끈 설치에서는 PASS 가 없어 켜도 묻는다', async () => {
    const h = setup({ env: { ISSUE_VERIFY_REVIEWER: 'false' } });
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY));
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });

  test('검증이 꺼져 판정 없이 리뷰 확인으로 가면 켜도 묻는다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    h.verifier.on = false;
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY));
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
  });

  test('봇 검사가 실패하면 PASS 여도 자동으로 올리지 않는다(자동 재수정 상한 뒤 리뷰 확인)', async () => {
    const h = setup({ env: { ISSUE_VERIFY_MAX_RETRIES: '0' } });
    h.automation.setAutoReview(true);
    h.verifier.checks = [{ name: '빌드', ok: false, skipped: false, output: 'BUILD FAILED', elapsedMs: 900 }];
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.github.pulls).toHaveLength(0);
  });

  test('봇 검사가 모두 건너뜀(빌드 명령 없음·실행 불가)이면 PASS 여도 묻는다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    h.verifier.checks = [
      {
        name: 'JSP 컴파일 1개',
        ok: true,
        skipped: true,
        output: 'JSP 컴파일 검사는 제공하지 않아 건너뜀 — 리뷰어가 코드로 확인',
        elapsedMs: 0,
      },
      { name: '빌드: mvn compile', ok: true, skipped: true, output: '실행 불가(ENOENT) — 건너뜀', elapsedMs: 0 },
    ];
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');

    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(states(h).slice(-2)).toEqual(['FIXING → VERIFYING', 'VERIFYING → REVIEW_WAIT']);
    expect(h.github.pulls).toHaveLength(0);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 수정 완료(자동 진행)'))).toBe(false);
    const last = h.sent.at(-1)!;
    expect(last.text).toContain('## 검증\n✅ 검증 통과 (1회차) — 봇 검사가 돌지 않아 자동으로 올리지 않았습니다');
    expect(last.wait).toMatchObject({ sessionId: 1, state: 'REVIEW_WAIT' });
    expect(h.log(1)).toContain('INFO 리뷰 확인 자동 건너뜀 — 봇 검사가 돌지 않음');
  });

  test('봇 검사가 하나도 없어도(검사 목록이 빔) 묻는다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    h.verifier.checks = [];
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.github.pulls).toHaveLength(0);
    expect(h.log(1)).toContain('INFO 리뷰 확인 자동 건너뜀 — 봇 검사가 돌지 않음');
  });

  test('건너뛴 검사가 섞여 있어도 하나가 실제로 돌아 통과했으면 올린다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    h.verifier.checks = [
      { name: 'JSP 컴파일 1개', ok: true, skipped: true, output: '건너뜀', elapsedMs: 0 },
      { name: '빌드: mvn compile', ok: true, skipped: false, output: '(출력 없음, exit 0)', elapsedMs: 1_200 },
    ];
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('DONE');
    expect(h.github.pulls).toHaveLength(1);
  });

  test('리뷰 확인의 「진행」+ 코멘트: 고친 뒤 통과·PASS 면 다시 묻지 않고 올린다고 알린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');

    h.automation.setAutoReview(true);
    h.agent.script.push(result(SUMMARY), PASS);
    h.service.injectReply('진행', 1, '주석도 고쳐 줘');
    await h.settle();
    expect(h.log(1)).toContain(
      'INFO 진행과 함께 온 코멘트 — 푸시 전에 반영합니다(수정·검증 뒤 통과·리뷰어 PASS 면 리뷰 확인 자동으로 바로 올림)',
    );
    expect(h.session(1).state).toBe('DONE');
    expect(h.github.pulls).toHaveLength(1);
  });

  test('검증 실패 → 자동 재수정 → 통과면 그때 자동으로 올린다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), FAIL, result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('DONE');
    expect(h.session(1).verifyRounds).toBe(2);
  });

  test('둘 다 켜면 이슈 하나가 사람 확인 없이 Draft PR 까지', async () => {
    const h = setup();
    h.automation.setAutoDesign(true);
    h.automation.setAutoReview(true);
    h.agent.script.push(result(DESIGN), result(SUMMARY), PASS);
    await scanAndSettle(h);
    expect(states(h)).toEqual(['NEW → ANALYZING', 'ANALYZING → FIXING', 'FIXING → VERIFYING', 'VERIFYING → PUSHING', 'PUSHING → DONE']);
    expect(h.github.pulls[0]).toMatchObject({ head: 'fix/1', base: 'develop' });
  });

  test('독립 리뷰 중에 온 중단은 리뷰어가 PASS 를 내도 올리지 않는다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), async () => {
      // 독립 리뷰 중(VERIFYING)에 누른 중단 — 가짜 리뷰어는 끝나지 않고 PASS 를 낸다
      await h.service.abortSession(1);
      return PASS;
    });
    await reply(h, '진행');

    expect(h.session(1).state).toBe('ABORTED');
    expect(states(h).slice(-2)).toEqual(['FIXING → VERIFYING', 'VERIFYING → ABORTED']);
    expect(h.github.pulls).toHaveLength(0);
    expect(h.git.calls.some((c) => c.startsWith('commitAndPush'))).toBe(false);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 수정 완료(자동 진행)'))).toBe(false);
  });

  test('자동 푸시 직전(변경 통계를 읽는 사이)에 온 중단도 올리지 않는다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    let reads = 0;
    h.git.before.set('diffStat', async () => {
      reads += 1;
      if (reads === 2) {
        // 첫 번째는 수정 뒤(#afterFix), 두 번째가 자동 푸시의 요약
        await h.service.abortSession(1);
      }
    });
    await reply(h, '진행');

    expect(h.session(1).state).toBe('ABORTED');
    expect(h.github.pulls).toHaveLength(0);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 수정 완료(자동 진행)'))).toBe(false);
  });

  test('리뷰 확인 대기에서 시킨 「검증」도 통과·PASS 면 자동으로 올린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');

    h.automation.setAutoReview(true);
    h.agent.script.push(PASS);
    await reply(h, '검증');
    expect(h.session(1).state).toBe('DONE');
    expect(states(h).slice(-3)).toEqual(['REVIEW_WAIT → VERIFYING', 'VERIFYING → PUSHING', 'PUSHING → DONE']);
    expect(h.github.pulls).toHaveLength(1);
  });

  test('「검증」이 통과·PASS 여도 올릴 변경이 없으면 「바로 커밋·푸시」를 알리지 않고 리뷰 확인을 기다린다', async () => {
    const h = setup();
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');

    // 그 사이 작업트리의 변경이 사라졌다
    h.git.stat = '';
    h.automation.setAutoReview(true);
    h.agent.script.push(PASS);
    await reply(h, '검증');

    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(states(h).slice(-2)).toEqual(['REVIEW_WAIT → VERIFYING', 'VERIFYING → REVIEW_WAIT']);
    expect(h.sent.some((m) => m.text.startsWith('[이슈] 수정 완료(자동 진행)'))).toBe(false);
    const last = h.sent.at(-1)!;
    expect(last.text).toStartWith('[이슈] 수정 완료 acme/shop#1');
    expect(last.text).toContain('## 검증\n✅ 검증 통과 (2회차) — 올릴 변경이 없어 자동으로 올리지 않았습니다');
    expect(last.wait).toMatchObject({ sessionId: 1, state: 'REVIEW_WAIT' });
    expect(h.log(1)).toContain('INFO 리뷰 확인 자동 건너뜀 — 올릴 변경이 없음');
    expect(h.git.calls.some((c) => c.startsWith('commitAndPush'))).toBe(false);
    expect(h.github.pulls).toHaveLength(0);
  });

  test('리뷰어가 한도로 생략되면 묻고, 한도가 풀려 자동으로 다시 돈 검증이 PASS 면 그때 올린다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.agent.script.push(result(SUMMARY), new UsageLimitError("You've hit your session limit", new Date(Date.UTC(2026, 10, 16, 5)), 0));
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    expect(h.github.pulls).toHaveLength(0);

    h.agent.script.push(PASS);
    // 주기 스캔이 한도가 풀린 것을 보고 검증을 다시 돌린다
    await scanAndSettle(h);
    expect(h.session(1).state).toBe('DONE');
    expect(h.session(1).verifyRounds).toBe(2);
    expect(h.github.pulls).toHaveLength(1);
  });

  test('자동으로 올리다 푸시가 실패하면 리뷰 확인 대기로 돌아가고 「진행」으로 다시 시도한다', async () => {
    const h = setup();
    h.automation.setAutoReview(true);
    await toDesignWait(h);
    h.git.failing.set('commitAndPush', new Error('네트워크 오류'));
    h.agent.script.push(result(SUMMARY), PASS);
    await reply(h, '진행');
    expect(h.session(1).state).toBe('REVIEW_WAIT');
    // 다시 시도할 수 있게 답변 버튼이 붙는다
    expect(h.sent.at(-1)!.text).toStartWith('[이슈] ⚠️ 푸시 실패 acme/shop#1');
    expect(h.sent.at(-1)!.wait).toMatchObject({ sessionId: 1, state: 'REVIEW_WAIT' });

    h.git.failing.delete('commitAndPush');
    await reply(h, '진행');
    expect(h.session(1).state).toBe('DONE');
    expect(h.github.pulls).toHaveLength(1);
  });
});
