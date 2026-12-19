import type { AgentModelsInfo, IssueAutomationStats, IssueAutomationView } from '@api/settings.ts';
import { describe, expect, test } from 'bun:test';

import { kindOf } from '../src/lib/changes.ts';
import { modelsHint, modelsToSave } from '../src/screens/settings/AgentCard.tsx';
import {
  AUTO_MERGE_MODES,
  AUTO_MERGE_RANGES,
  autoMergeDeployNotes,
  autoMergeModeNote,
  autoMergeOnConfirm,
  pausedList,
  pausedRow,
  resumeConfirm,
  RISK_GUIDE,
  statsView,
} from '../src/screens/settings/auto-merge.ts';
import { prAutomationNote, rangeValue, REVIEW_LEVELS, reviewLevelNote, reviewNote } from '../src/screens/settings/AutomationCard.tsx';
import { detailValue } from '../src/screens/settings/PortsCard.tsx';
import { projectHash, projectOf, sectionHash, sectionOf, SECTIONS } from '../src/screens/settings/sections.ts';
import { formStages, generalStages, STAGE_NAMES, stageBadges } from '../src/screens/settings/SkillsCard.tsx';
import { upFmt } from '../src/screens/settings/SystemCard.tsx';

describe('설정 화면의 글 만들기', () => {
  test('연동 부가 정보: 시각은 「전」, 걸린 시간은 ms·s, CLI 는 파일 이름만, 참거짓은 예/아니오', () => {
    expect(detailValue('lastElapsedMs', 420)).toBe('420ms');
    expect(detailValue('lastElapsedMs', 1530)).toBe('1.5s');
    expect(detailValue('cli', '/usr/local/bin/claude')).toBe('claude');
    expect(detailValue('cli', 'C:\\tools\\claude.exe')).toBe('claude.exe');
    expect(detailValue('running', true)).toBe('예');
    expect(detailValue('running', false)).toBe('아니오');
    expect(detailValue('lastOkAt', new Date(Date.now() - 5 * 60_000).toISOString())).toBe('5분 전');
    expect(detailValue('model', 'opus')).toBe('opus');
  });

  test('리뷰 확인 자동이 돌지 않는 설치의 안내: 검증 꺼짐 > 리뷰어 꺼짐, 둘 다 켜져 있으면 없음', () => {
    const on = {
      autoDesign: false,
      autoReview: true,
      verifyEnabled: true,
      reviewerEnabled: true,
      prAutomation: false,
      createPr: true,
      ciTimeoutMin: 60,
      ciFixMax: 2,
      deleteBranch: true,
      reviewLevel: 'low' as const,
      reviewFixMax: 2,
      autoMerge: 'observe' as const,
      mergeDailyCap: 10,
      maxDiffLines: 500,
      maxDiffFiles: 30,
      riskPaths: '',
      riskPathsBuiltin: [],
      mergePaused: [],
      autoMergeNote: null,
    };
    expect(reviewNote(on)).toBeNull();
    expect(reviewNote({ ...on, reviewerEnabled: false })).toContain('ISSUE_VERIFY_REVIEWER');
    const off = reviewNote({ ...on, verifyEnabled: false, reviewerEnabled: false });
    expect(off).toContain('ISSUE_VERIFY_ENABLED');
    expect(off).not.toContain('ISSUE_VERIFY_REVIEWER');
  });

  test('가동 시간', () => {
    expect([upFmt(59), upFmt(3599), upFmt(3600), upFmt(86_399), upFmt(86_400 * 3)]).toEqual(['0분', '59분', '1시간', '23시간', '3일']);
  });

  test('변경 신호의 종류 읽기(kind:시각:난수)', () => {
    expect(kindOf('projects:1700000000000:abc')).toBe('projects');
    expect(kindOf('')).toBeNull();
    expect(kindOf(null)).toBeNull();
  });
});

describe('설정 구획', () => {
  test('주소의 #s= 로 구획을 고르고, 없거나 모르면 시스템', () => {
    expect(SECTIONS.map((s) => s.id)).toEqual(['system', 'agent', 'projects', 'automation', 'skills', 'mcp']);
    expect(sectionOf('')).toBe('system');
    expect(sectionOf('#s=mcp')).toBe('mcp');
    expect(sectionOf('#s=projects&p=a%2Fb')).toBe('projects');
    expect(sectionOf('#s=nope')).toBe('system');
    expect(sectionOf('#r=12')).toBe('system');
    expect(sectionHash('skills')).toBe('#s=skills');
  });

  test('프로젝트 설정 주소: #s=projects&p=<경로>', () => {
    expect(projectHash('me/app')).toBe('#s=projects&p=me%2Fapp');
    expect(projectOf(projectHash('me/app'))).toBe('me/app');
    expect(sectionOf(projectHash('me/app'))).toBe('projects');
    expect(projectOf('#s=projects')).toBeNull();
    expect(projectOf('#s=projects&p=')).toBeNull();
    expect(sectionOf('#s=automation')).toBe('automation');
  });
});

describe('이슈 자동화: PR 뒤', () => {
  const info = (over: Partial<IssueAutomationView> = {}): IssueAutomationView => ({
    autoDesign: false,
    autoReview: false,
    verifyEnabled: true,
    reviewerEnabled: true,
    prAutomation: true,
    createPr: true,
    ciTimeoutMin: 60,
    ciFixMax: 2,
    deleteBranch: true,
    reviewLevel: 'low',
    reviewFixMax: 2,
    autoMerge: 'observe',
    mergeDailyCap: 10,
    maxDiffLines: 500,
    maxDiffFiles: 30,
    riskPaths: '',
    riskPathsBuiltin: [],
    mergePaused: [],
    autoMergeNote: null,
    ...over,
  });

  test('PR 을 만들지 않는 설치면 적용되지 않는다고 알린다', () => {
    expect(prAutomationNote(info())).toBeNull();
    expect(prAutomationNote(info({ createPr: false }))).toBe(
      'ISSUE_CREATE_PR=false 라 PR 을 만들지 않아 PR 뒤 자동화가 적용되지 않습니다.',
    );
    expect(prAutomationNote(info({ createPr: false, prAutomation: false }))).toBeNull();
  });

  test('숫자 칸: 정수이고 범위 안일 때만', () => {
    expect(rangeValue('90', 5, 1440)).toBe(90);
    expect(rangeValue(' 0 ', 0, 10)).toBe(0);
    expect(rangeValue('11', 0, 10)).toBeNull();
    expect(rangeValue('4', 5, 1440)).toBeNull();
    expect(rangeValue('2.5', 0, 10)).toBeNull();
    expect(rangeValue('-1', 0, 10)).toBeNull();
    expect(rangeValue('', 0, 10)).toBeNull();
    // 리뷰 수정 반복 상한(3.6.0): 0~5
    expect(rangeValue('5', 0, 5)).toBe(5);
    expect(rangeValue('6', 0, 5)).toBeNull();
  });

  test('리뷰 수준(3.6.0): 끔·low·medium 과 고른 수준의 안내', () => {
    expect(REVIEW_LEVELS.map((x) => x.value)).toEqual(['off', 'low', 'medium']);
    expect(REVIEW_LEVELS[0]?.label).toBe('끔');
    expect(reviewLevelNote('off')).toContain('리뷰 없이 병합 대기');
    expect(reviewLevelNote('low')).toContain('바뀐 줄의 버그만');
    expect(reviewLevelNote('low')).toContain('시험 파일과 CLAUDE.md 는 보지 않습니다');
    expect(reviewLevelNote('medium')).toContain('CLAUDE.md 규칙');
    expect(reviewLevelNote('medium')).toContain('오래 걸리고');
    expect(reviewLevelNote('high')).toBe(reviewLevelNote('low')); // 모르는 값(더 새 서버)은 기본 수준의 글
  });
});

describe('에이전트 설정: 리뷰 모델(3.6.0)', () => {
  test('한 줄 요약에 리뷰 모델·노력도 싣는다', () => {
    const info: AgentModelsInfo = {
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'sonnet',
      verifyEffort: 'high',
      reviewModel: 'haiku',
      reviewEffort: 'low',
      models: ['fable', 'opus', 'sonnet', 'haiku'],
      efforts: ['low', 'medium', 'high'],
      fallback: '',
      subagents: true,
      teams: true,
    };
    expect(modelsHint(info)).toBe('기획 opus/high · 개발 sonnet/medium · 테스트 sonnet/high · 리뷰 haiku/low · 사용 불가 시 opus 대체');
  });
});

describe('에이전트 모델 저장: 리뷰 칸은 바꿨을 때만 보낸다', () => {
  const loaded = {
    designModel: 'opus',
    designEffort: 'high',
    devModel: 'sonnet',
    devEffort: 'medium',
    verifyModel: 'sonnet',
    verifyEffort: 'medium',
    reviewModel: 'sonnet',
    reviewEffort: 'medium',
  };

  test('리뷰 줄을 건드리지 않았으면 리뷰 칸을 빼고 보낸다 — 서버가 준 값(테스트 모델을 따라간 값)으로 굳히지 않게', () => {
    // 테스트 모델만 haiku 로 바꾸고 저장: 리뷰는 보내지 않는다 → 저장 뒤 리뷰도 haiku 를 따라간다
    const sent = modelsToSave({ ...loaded, verifyModel: 'haiku' }, loaded);
    expect(sent).toEqual({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'haiku',
      verifyEffort: 'medium',
    });
    expect('reviewModel' in sent || 'reviewEffort' in sent).toBe(false);
  });

  test('바꾼 칸만 싣는다', () => {
    expect(modelsToSave({ ...loaded, reviewModel: 'haiku' }, loaded)).toMatchObject({ reviewModel: 'haiku' });
    expect('reviewEffort' in modelsToSave({ ...loaded, reviewModel: 'haiku' }, loaded)).toBe(false);
    expect(modelsToSave({ ...loaded, reviewModel: 'haiku', reviewEffort: 'low' }, loaded)).toMatchObject({
      reviewModel: 'haiku',
      reviewEffort: 'low',
    });
  });
});

describe('스킬 단계: PR 리뷰 규칙은 고른 스킬만(3.6.0)', () => {
  const ALL = ['analyze', 'fix', 'verify', 'research', 'maintain', 'workspace', 'review'];
  const GENERAL = ALL.slice(0, 6);

  test('전 단계는 리뷰를 뺀 나머지 — 리뷰는 따로 단 이름표', () => {
    expect(STAGE_NAMES.review).toBe('PR 리뷰 규칙');
    expect(generalStages(ALL)).toEqual(GENERAL);
    // 단계를 모두 끄고 저장한 스킬: 서버가 리뷰를 뺀 여섯으로 푼다 → 「전 단계」(이름표 일곱 개가 아니다)
    expect(stageBadges(GENERAL, ALL)).toEqual({ everywhere: true, keys: [] });
    expect(stageBadges(ALL, ALL)).toEqual({ everywhere: true, keys: ['review'] });
    expect(stageBadges(['review'], ALL)).toEqual({ everywhere: false, keys: ['review'] });
    expect(stageBadges(['fix', 'review'], ALL)).toEqual({ everywhere: false, keys: ['fix', 'review'] });
    // 리뷰 단계를 모르는 서버(옛 판)에서는 지금까지와 같다
    expect(stageBadges(GENERAL, GENERAL)).toEqual({ everywhere: true, keys: [] });
    expect(stageBadges(['fix'], GENERAL)).toEqual({ everywhere: false, keys: ['fix'] });
    expect(stageBadges([], [])).toEqual({ everywhere: false, keys: [] });
  });

  test('고치기 폼: 가진 단계를 그대로 켠다 — 전 단계 스킬에 리뷰 규칙 칸을 켜면 일곱이 된다(리뷰만 남지 않게)', () => {
    expect(formStages(GENERAL)).toEqual(GENERAL);
    // 전 단계 스킬을 열어 「PR 리뷰 규칙」 한 칸을 더 켜고 저장하면 일반 단계가 그대로 남는다
    expect([...formStages(GENERAL), 'review']).toEqual(ALL);
    expect(formStages(ALL)).toEqual(ALL);
    expect(formStages(['review'])).toEqual(['review']);
    expect(formStages(['fix', 'verify'])).toEqual(['fix', 'verify']);
  });
});

describe('이슈 자동화의 자동 병합 절(3.7.0)', () => {
  const PAUSED = [{ project: 'acme/shop', at: '2026-12-07T01:00:00Z', reason: '예상하지 못한 병합 (#101, abc1234)' }];

  test('켬으로 바꿀 때의 확인 글: 사람 확인 없이 병합한다고 알리고, 멈춘 저장소가 있으면 그 목록과 까닭', () => {
    const t = autoMergeOnConfirm([]);
    expect(t).toContain('조건을 모두 통과한 PR 을 봇이 사람 확인 없이 병합합니다');
    expect(t).not.toContain('멈춘 저장소');
    const p = autoMergeOnConfirm(PAUSED);
    expect(p).toContain('자동 병합을 멈춘 저장소 1개');
    expect(p).toContain('- acme/shop: 예상하지 못한 병합 (#101, abc1234)');
  });

  test('다시 켜기의 확인 글에 저장소와 멈춘 까닭이 실린다', () => {
    const t = resumeConfirm(PAUSED[0]!);
    expect(t.startsWith('acme/shop 의 자동 병합을 다시 켤까요?')).toBe(true);
    expect(t).toContain('멈춘 까닭: 예상하지 못한 병합 (#101, abc1234)');
  });

  test('멈춘 저장소 목록: 모양이 다른 값은 빼고, 목록이 아니면 빈 목록', () => {
    expect(pausedList(null)).toEqual([]);
    expect(pausedList({ mergePaused: undefined as unknown as IssueAutomationView['mergePaused'] })).toEqual([]);
    expect(pausedList({ mergePaused: 'x' as unknown as IssueAutomationView['mergePaused'] })).toEqual([]);
    const odd = [null, 3, { at: 'x' }, ...PAUSED] as unknown as IssueAutomationView['mergePaused'];
    expect(pausedList({ mergePaused: odd })).toEqual(PAUSED);
    const row = pausedRow({ project: 'a/b', at: 'not-a-date', reason: undefined as unknown as string });
    expect(row).toEqual({ project: 'a/b', at: 'not-a-date', reason: '' });
  });

  test('모드 안내: 끔·관찰·켬, 모르는 값은 관찰', () => {
    expect(AUTO_MERGE_MODES.map((m) => m.value)).toEqual(['off', 'observe', 'on']);
    expect(autoMergeModeNote('off').startsWith('끔')).toBe(true);
    expect(autoMergeModeNote('on')).toContain('사람 확인 없이 병합');
    expect(autoMergeModeNote('observe').startsWith('관찰')).toBe(true);
    expect(autoMergeModeNote('???')).toBe(autoMergeModeNote('observe'));
  });

  test('숫자 칸의 범위: 하루 상한 0~100 · 줄 수 1~20000 · 파일 수 1~500', () => {
    const ok = (k: keyof typeof AUTO_MERGE_RANGES, raw: string) => rangeValue(raw, AUTO_MERGE_RANGES[k].min, AUTO_MERGE_RANGES[k].max);
    expect(ok('mergeDailyCap', '0')).toBe(0);
    expect(ok('mergeDailyCap', '101')).toBeNull();
    expect(ok('maxDiffLines', '0')).toBeNull();
    expect(ok('maxDiffLines', '20000')).toBe(20000);
    expect(ok('maxDiffFiles', '501')).toBeNull();
    expect(ok('maxDiffFiles', '30')).toBe(30);
  });

  test('위험 경로 안내는 서버 규칙(루트 기준·폴더째·쓸 수 없는 글자)을 모두 말한다', () => {
    expect(RISK_GUIDE).toContain('한 줄에 하나');
    expect(RISK_GUIDE).toContain('/ 로 시작하면 저장소 루트 기준');
    expect(RISK_GUIDE).toContain('폴더째는 끝에 /');
    expect(RISK_GUIDE).toContain('?·+·[]·{}·\\ 는 쓸 수 없음');
  });

  const STATS: IssueAutomationStats = {
    days: 30,
    prs: 12,
    merged: { auto: 3, humanButton: 2, humanGithub: 1, unexpected: 1 },
    waiting: [
      { reason: 'CI 실패 — 사람 확인', count: 2 },
      { reason: '<img src=x onerror=alert(1)>', count: 1 },
    ],
    reviews: { rounds: 9, important: 4, other: 7, fixed: 3, rebutted: 1 },
    observe: {
      wouldMerge: 5,
      humanMerged: 4,
      wouldHold: 6,
      held: [
        { key: 'risk', count: 1 },
        { key: 'ci', count: 4 },
        { key: 'mystery', count: 2 },
      ],
    },
  };

  test('통계 표: PR 수·병합 종류별·관찰·보류 까닭(많은 순, 항목 이름)·리뷰', () => {
    const v = statsView(STATS);
    expect(v.title).toBe('최근 30일 · PR 12개');
    const row = (k: string) => v.rows.find((r) => r.key === k)?.value;
    expect(row('merged')).toBe('자동 3 · 사람(병합 버튼) 2 · 사람(GitHub) 1 · 예상하지 못한 병합 1');
    expect(row('observe')).toBe('자동이었다면 병합 5(그중 사람이 병합 4) · 자동이었다면 보류 6');
    expect(v.held).toEqual([
      { name: 'CI 통과', count: 4 },
      { name: 'mystery', count: 2 },
      { name: '위험 규칙', count: 1 },
    ]);
    expect(row('held')).toBe('CI 통과 4 · mystery 2 · 위험 규칙 1');
    expect(row('reviews')).toBe('9회차 · 병합을 막는 지적 4 · 그 밖의 지적 7 · 고침 3 · 반박 1');
    // 까닭은 서버의 글 그대로(화면이 글 노드로 그린다)
    expect(v.waiting).toEqual(STATS.waiting);
  });

  test('통계 표: 빠졌거나 모양이 다른 칸은 0·빈 목록으로 읽는다', () => {
    const v = statsView({ days: 7 } as unknown as IssueAutomationStats);
    expect(v.title).toBe('최근 7일 · PR 0개');
    expect(v.held).toEqual([]);
    expect(v.waiting).toEqual([]);
    expect(v.rows.find((r) => r.key === 'held')?.value).toBe('없음');
    const odd = statsView({
      ...STATS,
      prs: 'x',
      waiting: 'x',
      observe: { ...STATS.observe, held: [null, { key: 'ci' }] },
    } as unknown as IssueAutomationStats);
    expect(odd.title).toBe('최근 30일 · PR 0개');
    expect(odd.waiting).toEqual([]);
    expect(odd.held).toEqual([{ name: 'CI 통과', count: 0 }]);
  });

  test('프로젝트 설정의 「배포 브랜치로도 자동 병합」 안내', () => {
    const base = { devBranchSaved: true, deployGuessed: false, devBranch: 'develop', deployBranch: 'main' };
    expect(autoMergeDeployNotes(base, false)).toEqual([]);
    // 개발 브랜치를 정하지 않음 — 켜지 않았으면 정하라고, 켰으면 기본 브랜치로 올린 PR 도 병합한다고
    const unsaved = { ...base, devBranchSaved: false, devBranch: 'main' };
    expect(autoMergeDeployNotes(unsaved, false)[0]).toContain('자동 병합하려면 개발 브랜치를 정하세요');
    expect(autoMergeDeployNotes(unsaved, true)[0]).toContain('기본 브랜치(main)로 올린 PR 도 자동 병합합니다');
    // 개발 = 배포
    const same = { ...base, devBranch: 'main' };
    expect(autoMergeDeployNotes(same, false)).toEqual([
      '개발 브랜치와 배포 브랜치가 같습니다(main) — 이 체크 상자를 켜야 자동 병합합니다.',
    ]);
    expect(autoMergeDeployNotes(same, true)[0]).toContain('배포 브랜치에 바로 자동 병합합니다');
    // 배포 브랜치가 추측
    const guessed = autoMergeDeployNotes({ ...base, deployGuessed: true }, false);
    expect(guessed).toEqual(['배포 브랜치는 추측한 값입니다(main) — 다르면 위의 「배포 브랜치」 칸에 정해 두세요.']);
  });
});
