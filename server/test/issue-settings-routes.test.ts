import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { issueSettingsRoutes } from '../src/http/issue-settings-routes.ts';
import { issueAutomation, mergePolicyLog } from '../src/issue/automation.ts';
import { RISK_PATHS_BUILTIN } from '../src/issue/merge-gate.ts';
import { IssueProjects } from '../src/issue/projects.ts';
import { IssueSessionStore } from '../src/issue/session-store.ts';
import { automationStats } from '../src/issue/stats.ts';
import { VerifyService } from '../src/issue/verify.ts';
import { Settings } from '../src/setting/settings.ts';
import { FakeGitHub } from './support/issue-harness.ts';

/** 설정 → 대상 프로젝트의 프로젝트 설정 칸과 「이슈 자동화」 구획이 부르는 API. GitHub 는 가짜. */
const config = loadConfig({ ISSUE_VERIFY_COMMANDS: 'acme/shop=npm run lint' }, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;
let database: AppDatabase;
afterEach(() => database?.close());

/** 화면에서 온 요청(Origin 이 이 서버) */
const PAGE = { Origin: BASE };
const NOW = new Date(Date.UTC(2026, 11, 7, 3, 0, 0));

function setup(opts: { createPr?: boolean; enabled?: boolean } = {}) {
  database = openMemoryDatabase();
  const settings = new Settings(database.db);
  const github = new FakeGitHub();
  github.add('acme/shop', [], { defaultBranch: 'main' });
  github.branchNames.set('acme/shop', ['main', 'develop', 'release']);
  const projects = new IssueProjects({ projects: ['acme/shop'], label: 'ai-fix' }, github, settings, new IssueSessionStore(database.db));
  const automation = issueAutomation(settings);
  const verify = new VerifyService(config.issue.verify, { projectCommand: (p) => projects.verifyCommand(p) });
  const notices: { kind: string; level: string; title: string; body: string | null | undefined; link: string | null | undefined }[] = [];
  const sent: string[] = [];
  const policy = mergePolicyLog({
    automation,
    notifications: { add: (kind, level, title, body, link) => notices.push({ kind, level, title, body, link }) },
    sendSelf: (t) => sent.push(t),
    now: () => NOW,
  });
  projects.setOnPolicyChange((c, via) => policy.projectsChanged(c, via));
  const db = database.db;
  const routes = issueSettingsRoutes({
    projects,
    automation,
    verify,
    enabled: opts.enabled ?? true,
    createPr: opts.createPr ?? true,
    policy,
    stats: (days) => automationStats(db, days, NOW),
  });
  const handler = createHandler(config, { routes: [routes] });
  const call = async (method: string, path: string, form?: Record<string, string>, headers: Record<string, string> = {}) => {
    const init: RequestInit = { method, headers: { ...headers } };
    if (form !== undefined) {
      init.body = new URLSearchParams(form).toString();
      init.headers = { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' };
    }
    const res = await handler(new Request(BASE + path, init));
    return { status: res.status, body: (await res.json()) as any };
  };
  /** 화면에서 보낸 것처럼(Origin) */
  const page = (path: string, form: Record<string, string>) => call('POST', path, form, PAGE);
  return { settings, projects, automation, call, page, notices, sent };
}

describe('프로젝트 설정 API', () => {
  test('조회: 저장값·지금 쓰는 값·제안·.env 의 검사 명령, 대상이 아니면 error', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/project-settings?path=acme/shop')).body).toEqual({
      path: 'acme/shop',
      saved: {},
      defaultBranch: 'main',
      devBranch: 'main',
      deployBranch: 'main',
      suggestDev: 'develop',
      envVerifyCommand: 'npm run lint',
      error: null,
      mergeMethod: null,
      autoMergeDeploy: false,
      devBranchSaved: false,
      deployGuessed: true, // 배포 브랜치를 저장하지 않았다 — 찾아낸 값
    });
    expect((await call('GET', '/api/project-settings?path=other/x')).body.error).toBe('대상 프로젝트가 아닙니다.');
    expect((await call('GET', '/api/project-settings')).status).toBe(400);
  });

  test('저장: 있는 브랜치만, 보내지 않은 값은 그대로, 빈 값은 지움', async () => {
    const { call, projects } = setup();
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', devBranch: 'nope' })).body).toEqual({
      ok: false,
      result: "acme/shop 에 'nope' 브랜치가 없습니다.",
    });
    const saved = await call('POST', '/api/project-settings', {
      path: 'acme/shop',
      devBranch: 'develop',
      deployBranch: 'release',
      verifyCommand: './gradlew test',
    });
    expect(saved.body.ok).toBe(true);
    expect((await call('GET', '/api/project-settings?path=acme/shop')).body).toMatchObject({
      saved: { devBranch: 'develop', deployBranch: 'release', verifyCommand: './gradlew test' },
      devBranch: 'develop',
      deployBranch: 'release',
      suggestDev: null,
    });
    await call('POST', '/api/project-settings', { path: 'acme/shop', deployBranch: '' });
    expect(await projects.deployBranch('acme/shop')).toBe('main');
    expect(projects.verifyCommand('acme/shop')).toBe('./gradlew test');
  });
});

describe('이슈 자동화 API', () => {
  test('조회·켜고 끄기, 모르는 대상·빠진 값은 400', async () => {
    const { call, automation } = setup();
    expect((await call('GET', '/api/issue-automation')).body).toEqual({
      autoDesign: false,
      autoReview: false,
      verifyEnabled: true,
      reviewerEnabled: true,
      prAutomation: false,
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
      riskPathsBuiltin: [...RISK_PATHS_BUILTIN],
      mergePaused: [],
      autoMergeNote: 'PR 뒤 자동화가 꺼져 있습니다 — 자동 병합 관문이 돌지 않습니다', // 기본은 관찰 + PR 뒤 자동화 꺼짐
    });
    expect((await call('POST', '/api/issue-automation', { which: 'design', on: 'true' })).body.result).toStartWith('설계 확인 자동 켬');
    expect(automation.autoDesign()).toBe(true);
    expect((await call('POST', '/api/issue-automation', { which: 'review', on: 'true' })).body.result).toStartWith('리뷰 확인 자동 켬');
    expect(automation.autoReview()).toBe(true);
    expect((await call('POST', '/api/issue-automation', { which: 'review', on: 'false' })).body.result).toStartWith('리뷰 확인 자동 끔');
    expect(automation.autoReview()).toBe(false);
    expect((await call('POST', '/api/issue-automation', { which: 'merge', on: 'true' })).status).toBe(400);
    expect((await call('POST', '/api/issue-automation', { which: 'design' })).status).toBe(400);
  });

  test('PR 뒤 자동화·CI 항목·브랜치 지우기(§6-3)', async () => {
    const { call, automation } = setup();
    const pr = await call('POST', '/api/issue-automation', { which: 'pr', on: 'true' });
    expect(pr.body.ok).toBe(true);
    expect(pr.body.result).toStartWith('PR 뒤 자동화 켬 — 다음에 PR 을 올리는 세션부터');
    expect(automation.prAutomation()).toBe(true);
    expect((await call('POST', '/api/issue-automation', { which: 'pr', on: 'false' })).body.result).toStartWith('PR 뒤 자동화 끔');
    await call('POST', '/api/issue-automation', { which: 'pr', on: 'true' });
    expect((await call('POST', '/api/issue-automation', { which: 'deleteBranch', on: 'false' })).body.result).toStartWith(
      '병합 뒤 브랜치 지우기 끔',
    );
    expect((await call('POST', '/api/issue-automation', { which: 'ciTimeoutMin', value: '90' })).body).toEqual({
      ok: true,
      result: 'CI 대기 상한 90분',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'ciFixMax', value: '0' })).body).toEqual({
      ok: true,
      result: 'CI 수정 반복 상한 0회(CI 가 실패하면 늘 사람에게)',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'ciFixMax', value: '3' })).body).toEqual({
      ok: true,
      result: 'CI 수정 반복 상한 3회',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'ciFixMax', value: '0' })).body.ok).toBe(true);
    expect((await call('POST', '/api/issue-automation', { which: 'ciFixMax', value: '11' })).body).toEqual({
      ok: false,
      result: 'CI 수정 반복 상한은 0~10회입니다.',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'ciTimeoutMin', value: '4' })).body).toEqual({
      ok: false,
      result: 'CI 대기 상한은 5~1440분입니다.',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'ciTimeoutMin', value: 'x' })).status).toBe(400);
    expect((await call('POST', '/api/issue-automation', { which: 'ciTimeoutMin' })).status).toBe(400);
    expect((await call('POST', '/api/issue-automation', { which: 'deleteBranch' })).status).toBe(400);
    // 켜고 끄기 응답에도 ok 가 붙는다
    expect((await call('POST', '/api/issue-automation', { which: 'design', on: 'true' })).body.ok).toBe(true);
    const after = (await call('GET', '/api/issue-automation')).body;
    expect([after.prAutomation, after.deleteBranch, after.ciTimeoutMin, after.ciFixMax]).toEqual([true, false, 90, 0]);
  });

  test('PR 리뷰 수준·리뷰 지적 수정 반복 상한(3.6.0)', async () => {
    const { call, automation } = setup();
    expect((await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'medium' })).body).toEqual({
      ok: true,
      result: 'PR 리뷰 수준 medium — CI 가 통과하면 버그와 CLAUDE.md 규칙을 봅니다(더 오래 걸림, 다음 리뷰부터)',
    });
    expect(automation.reviewLevel()).toBe('medium');
    expect((await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'off' })).body.result).toStartWith('PR 리뷰 끔');
    expect((await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'low' })).body.result).toStartWith(
      'PR 리뷰 수준 low',
    );
    // 내지 않는 수준(high)·모르는 글·빠진 값은 400 — 저장하지 않는다
    expect((await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'high' })).status).toBe(400);
    expect((await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'true' })).status).toBe(400);
    expect((await call('POST', '/api/issue-automation', { which: 'reviewLevel' })).status).toBe(400);
    expect(automation.reviewLevel()).toBe('low');
    expect((await call('POST', '/api/issue-automation', { which: 'reviewFixMax', value: '5' })).body).toEqual({
      ok: true,
      result: '리뷰 수정 반복 상한 5회',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'reviewFixMax', value: '0' })).body).toEqual({
      ok: true,
      result: '리뷰 수정 반복 상한 0회(리뷰가 지적하면 늘 사람에게)',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'reviewFixMax', value: '6' })).body).toEqual({
      ok: false,
      result: '리뷰 수정 반복 상한은 0~5회입니다.',
    });
    expect((await call('POST', '/api/issue-automation', { which: 'reviewFixMax', value: '-1' })).body.ok).toBe(false);
    expect((await call('POST', '/api/issue-automation', { which: 'reviewFixMax', value: 'x' })).status).toBe(400);
    expect((await call('POST', '/api/issue-automation', { which: 'reviewFixMax' })).status).toBe(400);
    const after = (await call('GET', '/api/issue-automation')).body;
    expect([after.reviewLevel, after.reviewFixMax]).toEqual(['low', 0]);
  });

  test('ISSUE_CREATE_PR=false 면 켜도 적용되지 않는다고 알린다', async () => {
    const { call } = setup({ createPr: false });
    const post = await call('POST', '/api/issue-automation', { which: 'pr', on: 'true' });
    expect(post.body.result).toBe('PR 뒤 자동화 켬 — 단, ISSUE_CREATE_PR=false 라 PR 을 만들지 않아 적용되지 않습니다');
    const view = (await call('GET', '/api/issue-automation')).body;
    expect([view.prAutomation, view.createPr]).toEqual([true, false]);
    expect(view.autoMergeNote).toBe('PR 을 만들지 않는 설치입니다(ISSUE_CREATE_PR=false) — 자동 병합 관문이 돌지 않습니다');
  });
});

describe('프로젝트 설정 API — 병합 방식(§6-4)', () => {
  test('저장·비우기(auto)·틀린 값 거부, 다른 칸은 그대로', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', mergeMethod: 'squash' })).body.ok).toBe(true);
    const saved = (await call('GET', '/api/project-settings?path=acme/shop')).body;
    expect([saved.mergeMethod, saved.saved.mergeMethod]).toEqual(['squash', 'squash']);
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', mergeMethod: 'fast-forward' })).body).toEqual({
      ok: false,
      result: '병합 방식은 auto·merge·squash·rebase 중 하나입니다.',
    });
    expect((await call('GET', '/api/project-settings?path=acme/shop')).body.mergeMethod).toBe('squash');
    // 화면은 칸을 모두 보낸다 — 대소문자·공백은 고쳐 읽는다
    expect(
      (
        await call('POST', '/api/project-settings', {
          path: 'acme/shop',
          devBranch: 'develop',
          verifyCommand: 'make',
          mergeMethod: ' Rebase ',
        })
      ).body.ok,
    ).toBe(true);
    expect((await call('GET', '/api/project-settings?path=acme/shop')).body).toMatchObject({
      saved: { devBranch: 'develop', verifyCommand: 'make', mergeMethod: 'rebase' },
      mergeMethod: 'rebase',
    });
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', mergeMethod: 'auto' })).body.ok).toBe(true);
    const auto = (await call('GET', '/api/project-settings?path=acme/shop')).body;
    expect(auto.mergeMethod).toBeNull();
    expect(auto.saved).toEqual({ devBranch: 'develop', verifyCommand: 'make' });
    await call('POST', '/api/project-settings', { path: 'acme/shop', mergeMethod: 'merge' });
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', mergeMethod: '' })).body.ok).toBe(true);
    expect((await call('GET', '/api/project-settings?path=acme/shop')).body.mergeMethod).toBeNull();
    expect((await call('GET', '/api/project-settings?path=other/x')).body.mergeMethod).toBeNull();
  });
});

const PAGE_ONLY = { ok: false, result: '자동 병합 설정은 화면에서만 바꿉니다.' };
const TOUCHED = ' — 이 시각 전에 PR 을 올린 세션은 자동 병합하지 않고 사람에게 넘깁니다';

describe('자동 병합 설정 API(3.7.0)', () => {
  test('화면에서 온 요청만 받는다 — Origin 없는 호출은 200 ok:false, 아무것도 바꾸지 않는다', async () => {
    const { call, automation, notices } = setup();
    for (const form of [
      { which: 'autoMerge', value: 'on' },
      { which: 'mergeDailyCap', value: '50' },
      { which: 'maxDiffLines', value: '9000' },
      { which: 'maxDiffFiles', value: '400' },
      { which: 'riskPaths', value: '' },
      { which: 'mergeResume', project: 'acme/shop' },
    ] as Record<string, string>[]) {
      const res = await call('POST', '/api/issue-automation', form);
      expect([res.status, res.body]).toEqual([200, PAGE_ONLY]);
    }
    expect([automation.autoMerge(), automation.mergeDailyCap(), automation.maxDiffLines(), automation.maxDiffFiles()]).toEqual([
      'observe',
      10,
      500,
      30,
    ]);
    expect([automation.policyAt(), notices.length]).toEqual([null, 0]);
    // 있던 항목은 지금처럼 Origin 없이도 받는다
    expect((await call('POST', '/api/issue-automation', { which: 'design', on: 'true' })).body.ok).toBe(true);
  });

  test('형이 틀린 입력은 Origin 과 무관하게 400(모르는 모드·정수가 아님·빠진 값)', async () => {
    const { call } = setup();
    for (const headers of [{}, PAGE]) {
      for (const form of [
        { which: 'autoMerge', value: 'auto' },
        { which: 'autoMerge' },
        { which: 'mergeDailyCap', value: '1.5' },
        { which: 'maxDiffLines', value: 'x' },
        { which: 'maxDiffFiles' },
        { which: 'riskPaths' },
        { which: 'mergeResume' },
      ] as Record<string, string>[]) {
        expect((await call('POST', '/api/issue-automation', form, headers)).status).toBe(400);
      }
    }
  });

  test('모드: 켬으로 바꿀 때만 정책 시각을 올리고 알린다(관찰·끔·켬 → 켬은 그대로)', async () => {
    const { page, automation, notices, sent } = setup();
    await page('/api/issue-automation', { which: 'pr', on: 'true' });
    expect((await page('/api/issue-automation', { which: 'autoMerge', value: 'off' })).body).toEqual({
      ok: true,
      result: '자동 병합 끔 — 관문을 평가하지 않습니다(리뷰를 통과한 PR 은 지금처럼 병합 대기로 사람에게 넘깁니다)',
    });
    expect((await page('/api/issue-automation', { which: 'autoMerge', value: ' OBSERVE ' })).body).toEqual({
      ok: true,
      result: '자동 병합 관찰 — 리뷰를 통과한 PR 마다 관문을 평가해 「자동이었다면 병합했을까」만 기록합니다(병합은 사람이 합니다)',
    });
    expect(notices).toHaveLength(0);
    const on = await page('/api/issue-automation', { which: 'autoMerge', value: 'on' });
    expect(on.body).toEqual({ ok: true, result: `자동 병합 켬 — 관문을 모두 통과한 PR 은 봇이 병합합니다(하루 10건까지)${TOUCHED}` });
    expect(automation.autoMerge()).toBe('on');
    expect(automation.policyAt()).toBe(NOW.getTime());
    expect(notices).toEqual([
      {
        kind: 'system',
        level: 'warn',
        title: '자동 병합 설정이 바뀜: 자동 병합 모드 관찰 → 켬',
        body: '이 시각 전에 PR 을 올린 세션은 자동 병합하지 않고 사람에게 넘깁니다.',
        link: '/settings#s=automation',
      },
    ]);
    expect(sent).toEqual([
      '[봇] 자동 병합 설정이 바뀜: 자동 병합 모드 관찰 → 켬\n이 시각 전에 PR 을 올린 세션은 자동 병합하지 않고 사람에게 넘깁니다.',
    ]);
    // 이미 켬이면 다시 알리지 않는다
    expect((await page('/api/issue-automation', { which: 'autoMerge', value: 'on' })).body.result).toBe(
      '자동 병합 켬 — 관문을 모두 통과한 PR 은 봇이 병합합니다(하루 10건까지)',
    );
    await page('/api/issue-automation', { which: 'autoMerge', value: 'off' });
    await page('/api/issue-automation', { which: 'autoMerge', value: 'on' });
    expect(notices.map((n) => n.title)).toEqual([
      '자동 병합 설정이 바뀜: 자동 병합 모드 관찰 → 켬',
      '자동 병합 설정이 바뀜: 자동 병합 모드 끔 → 켬',
    ]);
  });

  test('모드 켬의 답: 멈춘 저장소와 돌지 않는 까닭을 함께 알린다', async () => {
    const { page, automation } = setup();
    automation.pauseMerge('acme/shop', '예상하지 못한 병합', NOW);
    const on = await page('/api/issue-automation', { which: 'autoMerge', value: 'on' });
    expect(on.body.result).toBe(
      `자동 병합 켬 — 관문을 모두 통과한 PR 은 봇이 병합합니다(하루 10건까지)${TOUCHED} · 자동 병합을 멈춘 저장소 1곳(acme/shop)은 재개해야 병합합니다 · 단, PR 뒤 자동화가 꺼져 있습니다 — 자동 병합 관문이 돌지 않습니다`,
    );
    expect((await page('/api/issue-automation', { which: 'autoMerge', value: 'observe' })).body.result).toEndWith(
      ' · 단, PR 뒤 자동화가 꺼져 있습니다 — 자동 병합 관문이 돌지 않습니다',
    );
  });

  test('숫자 셋: 범위 밖은 ok:false·그대로, 올렸을 때만 정책 시각·알림', async () => {
    const { page, automation, notices } = setup();
    expect((await page('/api/issue-automation', { which: 'mergeDailyCap', value: '101' })).body).toEqual({
      ok: false,
      result: '하루 자동 병합 상한은 0~100건입니다.',
    });
    expect((await page('/api/issue-automation', { which: 'maxDiffLines', value: '0' })).body).toEqual({
      ok: false,
      result: '자동 병합 변경 줄 수 상한은 1~20000줄입니다.',
    });
    expect((await page('/api/issue-automation', { which: 'maxDiffFiles', value: '501' })).body).toEqual({
      ok: false,
      result: '자동 병합 변경 파일 수 상한은 1~500개입니다.',
    });
    expect([automation.mergeDailyCap(), automation.maxDiffLines(), automation.maxDiffFiles()]).toEqual([10, 500, 30]);
    expect(notices).toHaveLength(0);

    // 낮추기·같은 값은 약하게 하지 않는다
    expect((await page('/api/issue-automation', { which: 'mergeDailyCap', value: '0' })).body).toEqual({
      ok: true,
      result: '하루 자동 병합 상한 0건(관문은 평가하지만 병합하지 않습니다)',
    });
    expect((await page('/api/issue-automation', { which: 'maxDiffLines', value: '500' })).body).toEqual({
      ok: true,
      result: '자동 병합 변경 줄 수 상한 500줄',
    });
    expect((await page('/api/issue-automation', { which: 'maxDiffFiles', value: '10' })).body).toEqual({
      ok: true,
      result: '자동 병합 변경 파일 수 상한 10개',
    });
    expect([automation.policyAt(), notices.length]).toEqual([null, 0]);

    expect((await page('/api/issue-automation', { which: 'mergeDailyCap', value: '20' })).body).toEqual({
      ok: true,
      result: `하루 자동 병합 상한 20건${TOUCHED}`,
    });
    expect((await page('/api/issue-automation', { which: 'maxDiffLines', value: '+800' })).body).toEqual({
      ok: true,
      result: `자동 병합 변경 줄 수 상한 800줄${TOUCHED}`,
    });
    expect((await page('/api/issue-automation', { which: 'maxDiffFiles', value: '11' })).body.ok).toBe(true);
    expect(automation.policyAt()).toBe(NOW.getTime());
    expect(notices.map((n) => n.title)).toEqual([
      '자동 병합 설정이 바뀜: 하루 자동 병합 상한 0건 → 20건',
      '자동 병합 설정이 바뀜: 자동 병합 변경 줄 수 상한 500줄 → 800줄',
      '자동 병합 설정이 바뀜: 자동 병합 변경 파일 수 상한 10개 → 11개',
    ]);
  });

  test('리뷰 수준: medium → low 와 off → low·medium 이 관문을 약하게 한다(정책 시각·알림), off 로 내리거나 low → medium 은 아니다', async () => {
    const { call, automation, notices } = setup();
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'medium' }); // low → medium: 강해짐
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'off' }); // 관문이 돌지 않음
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'off' });
    expect([automation.policyAt(), notices.length]).toEqual([null, 0]);
    // medium → off → low 로 나눠 바꿔도 오른다(PR #33 리뷰)
    const low = await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'low' });
    expect(low.body.result).toStartWith('PR 리뷰 수준 low');
    expect(low.body.result).toEndWith(TOUCHED);
    expect(automation.policyAt()).toBe(NOW.getTime());
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'low' }); // 그대로
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'medium' });
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'low' });
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'off' });
    await call('POST', '/api/issue-automation', { which: 'reviewLevel', value: 'medium' });
    expect(notices.map((n) => n.title)).toEqual([
      '자동 병합 설정이 바뀜: PR 리뷰 수준 off → low',
      '자동 병합 설정이 바뀜: PR 리뷰 수준 medium → low',
      '자동 병합 설정이 바뀜: PR 리뷰 수준 off → medium',
    ]);
  });

  test('위험 경로: 받을 수 없는 줄은 줄 번호와 함께 거부, 줄을 빼면 정책 시각·알림, 빈 글 = 사용자 줄 없음', async () => {
    const { page, automation, notices } = setup();
    expect((await page('/api/issue-automation', { which: 'riskPaths', value: 'deploy/\r\n!docs/**' })).body).toEqual({
      ok: false,
      result: '위험 경로를 저장하지 않았습니다(2번째 줄): 「!」로 빼는 줄은 쓸 수 없습니다 — 위험 경로는 더하기만 합니다',
    });
    expect(automation.riskPaths()).toBe('');

    // 더하기만 하면 약하게 하지 않는다
    expect((await page('/api/issue-automation', { which: 'riskPaths', value: '# 배포\ndeploy/\nsecrets' })).body).toEqual({
      ok: true,
      result:
        '위험 경로 저장 — 사용자 줄 2개(고정 목록과 함께 봅니다) · 끝에 「/」가 없는 줄 1개는 그 이름의 파일에만 맞습니다 — 폴더라면 「이름/」으로 적으세요',
    });
    expect(automation.riskPaths()).toBe('# 배포\ndeploy/\nsecrets');
    expect(notices).toHaveLength(0);

    expect((await page('/api/issue-automation', { which: 'riskPaths', value: 'deploy/' })).body).toEqual({
      ok: true,
      result: `위험 경로 저장 — 사용자 줄 1개(고정 목록과 함께 봅니다)${TOUCHED}`,
    });
    expect((await page('/api/issue-automation', { which: 'riskPaths', value: '' })).body.result).toBe(
      `위험 경로 저장 — 사용자 줄 0개(고정 목록과 함께 봅니다)${TOUCHED}`,
    );
    expect(automation.riskPaths()).toBe('');
    expect(notices.map((n) => n.title)).toEqual([
      '자동 병합 설정이 바뀜: 사용자 위험 경로 2줄 → 1줄(1줄 빠짐)',
      '자동 병합 설정이 바뀜: 사용자 위험 경로 1줄 → 0줄(1줄 빠짐)',
    ]);
    expect(automation.policyAt()).toBe(NOW.getTime());
  });

  test('위험 경로: 손상된 저장값을 받을 수 있는 값으로 바꾸는 것도 알린다(관문의 「모두 보류」가 풀린다)', async () => {
    const { page, settings, notices } = setup();
    settings.set('issue_risk_paths', '!docs/**');
    expect((await page('/api/issue-automation', { which: 'riskPaths', value: 'deploy/' })).body.ok).toBe(true);
    expect(notices.map((n) => n.title)).toEqual(['자동 병합 설정이 바뀜: 사용자 위험 경로 받을 수 없는 값 → 1줄']);
  });

  test('재개: 멈춘 저장소만, 저장된 이름으로 알리고 정책 시각을 올린다, 목록이 손상됐으면 고치지 않는다', async () => {
    const { page, automation, settings, notices } = setup();
    expect((await page('/api/issue-automation', { which: 'mergeResume', project: 'acme/shop' })).body).toEqual({
      ok: false,
      result: '자동 병합을 멈춘 저장소가 아닙니다.',
    });
    automation.pauseMerge('acme/shop', '예상하지 못한 병합', NOW);
    expect((await page('/api/issue-automation', { which: 'mergeResume', project: 'other/x' })).body.ok).toBe(false);
    expect((await page('/api/issue-automation', { which: 'mergeResume', project: ' ACME/Shop/ ' })).body).toEqual({
      ok: true,
      result: `acme/shop 자동 병합을 다시 엽니다${TOUCHED}`,
    });
    expect(automation.mergePaused()).toEqual([]);
    expect(automation.policyAt()).toBe(NOW.getTime());
    expect(notices.map((n) => n.title)).toEqual(['자동 병합 설정이 바뀜: acme/shop 자동 병합 멈춤 → 재개']);
    expect((await page('/api/issue-automation', { which: 'mergeResume', project: 'acme/shop' })).body.ok).toBe(false);

    settings.set('issue_auto_merge_paused', '{깨짐');
    expect((await page('/api/issue-automation', { which: 'mergeResume', project: 'acme/shop' })).body).toEqual({
      ok: false,
      result: '멈춘 저장소 목록(issue_auto_merge_paused)이 손상돼 고치지 않았습니다 — 관문은 그동안 모든 PR 을 보류합니다.',
    });
    expect(settings.get('issue_auto_merge_paused')).toBe('{깨짐');
    expect(notices).toHaveLength(1);
  });

  test('PR 뒤 자동화·리뷰 수준의 답이 자동 병합 모드를 따른다', async () => {
    const { page } = setup();
    expect((await page('/api/issue-automation', { which: 'pr', on: 'true' })).body.result).toBe(
      'PR 뒤 자동화 켬 — 다음에 PR 을 올리는 세션부터 일반 PR 로 올리고 CI 를 지켜봅니다(자동 병합은 관찰 — 관문을 평가해 기록만 하고 병합은 사람이 합니다)',
    );
    expect((await page('/api/issue-automation', { which: 'reviewLevel', value: 'off' })).body.result).toBe(
      'PR 리뷰 끔 — CI 가 통과하면 리뷰 없이 병합 대기로 알립니다 — 자동 병합 관문도 돌지 않습니다',
    );
    expect((await page('/api/issue-automation', { which: 'pr', on: 'false' })).body.result).toEndWith(
      '사람에게 넘깁니다) — 자동 병합 관문도 돌지 않습니다',
    );
    await page('/api/issue-automation', { which: 'autoMerge', value: 'on' });
    expect((await page('/api/issue-automation', { which: 'pr', on: 'true' })).body.result).toEndWith(
      '(자동 병합 켬 — 관문을 모두 통과한 PR 은 봇이 병합합니다)',
    );
    await page('/api/issue-automation', { which: 'autoMerge', value: 'off' });
    expect((await page('/api/issue-automation', { which: 'pr', on: 'true' })).body.result).toEndWith('(병합은 사람이 합니다)');
    expect((await page('/api/issue-automation', { which: 'reviewLevel', value: 'off' })).body.result).toBe(
      'PR 리뷰 끔 — CI 가 통과하면 리뷰 없이 병합 대기로 알립니다',
    );
  });

  test('조회의 autoMergeNote: 모드 끔이면 null, 돌 수 있으면 null, 아니면 까닭', async () => {
    const off = setup({ enabled: false });
    expect((await off.call('GET', '/api/issue-automation')).body.autoMergeNote).toStartWith('이슈 에이전트가 꺼져 있습니다(ISSUE_ENABLED)');
    database.close();
    const { call, page } = setup();
    await page('/api/issue-automation', { which: 'pr', on: 'true' });
    expect((await call('GET', '/api/issue-automation')).body.autoMergeNote).toBeNull();
    await page('/api/issue-automation', { which: 'reviewLevel', value: 'off' });
    expect((await call('GET', '/api/issue-automation')).body.autoMergeNote).toStartWith('PR 리뷰가 꺼져 있습니다');
    await page('/api/issue-automation', { which: 'autoMerge', value: 'off' });
    expect((await call('GET', '/api/issue-automation')).body.autoMergeNote).toBeNull();
  });

  test('모르는 which 는 400', async () => {
    const { page } = setup();
    const res = await page('/api/issue-automation', { which: 'autoMergeX', value: 'on', on: 'true' });
    expect(res.status).toBe(400);
  });
});

describe('프로젝트 설정 API — 배포 브랜치로도 자동 병합(3.7.0)', () => {
  test('autoMergeDeploy 는 화면에서만 — Origin 없으면 요청 전체를 받지 않는다, 틀린 값은 400', async () => {
    const { call, projects } = setup();
    expect(
      (await call('POST', '/api/project-settings', { path: 'acme/shop', autoMergeDeploy: 'true', devBranch: 'develop' })).body,
    ).toEqual(PAGE_ONLY);
    expect(projects.autoMergeDeploy('acme/shop')).toBe(false);
    expect((await call('GET', '/api/project-settings?path=acme/shop')).body.saved).toEqual({});
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', autoMergeDeploy: 'maybe' })).status).toBe(400);
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', autoMergeDeploy: 'maybe' }, PAGE)).status).toBe(400);
    // 빈 값은 보내지 않은 것 — 다른 칸은 지금처럼 Origin 없이도 저장한다
    expect((await call('POST', '/api/project-settings', { path: 'acme/shop', autoMergeDeploy: '', mergeMethod: 'squash' })).body.ok).toBe(
      true,
    );
  });

  test('켜면 정책 시각·알림, 브랜치만 저장해도 남고, 끄는 것은 알리지 않는다, 대상이 아니면 거부', async () => {
    const { page, projects, automation, notices } = setup();
    expect((await page('/api/project-settings', { path: 'other/x', autoMergeDeploy: 'true' })).body).toEqual({
      ok: false,
      result: "'other/x' 는 대상 프로젝트가 아닙니다.",
    });
    expect((await page('/api/project-settings', { path: 'acme/shop', autoMergeDeploy: 'true' })).body.ok).toBe(true);
    expect(projects.autoMergeDeploy('acme/shop')).toBe(true);
    expect(automation.policyAt()).toBe(NOW.getTime());
    expect(notices).toEqual([
      {
        kind: 'system',
        level: 'warn',
        title: '자동 병합 설정이 바뀜: acme/shop 배포 브랜치로도 자동 병합 꺼짐 → 켬',
        body: '이 시각 전에 PR 을 올린 세션은 자동 병합하지 않고 사람에게 넘깁니다.',
        link: '/settings#s=projects&p=acme%2Fshop',
      },
    ]);
    const view = (await page('/api/project-settings', { path: 'acme/shop', devBranch: 'develop' })).body;
    expect(view.ok).toBe(true);
    expect(projects.autoMergeDeploy('acme/shop')).toBe(true);
    expect((await page('/api/project-settings', { path: 'acme/shop', autoMergeDeploy: 'false' })).body.ok).toBe(true);
    expect(projects.autoMergeDeploy('acme/shop')).toBe(false);
    expect(notices.map((n) => n.title)).toEqual([
      '자동 병합 설정이 바뀜: acme/shop 배포 브랜치로도 자동 병합 꺼짐 → 켬',
      '자동 병합 설정이 바뀜: acme/shop 개발 브랜치 (기본 브랜치) → develop',
    ]);
  });

  test('브랜치·검사 명령을 바꾸면 어디서 오든(Origin 없음 포함) 정책 시각·알림 — 명령의 글은 싣지 않는다', async () => {
    const { call, automation, notices, sent } = setup();
    expect(
      (await call('POST', '/api/project-settings', { path: 'acme/shop', deployBranch: 'release', verifyCommand: 'TOKEN=abc ./check.sh' }))
        .body.ok,
    ).toBe(true);
    expect(automation.policyAt()).toBe(NOW.getTime());
    expect(notices.map((n) => n.title)).toEqual(['자동 병합 설정이 바뀜: acme/shop 배포 브랜치 (자동) → release · 검사 명령 정함']);
    expect(sent.join('\n')).not.toContain('abc');
    // 같은 값을 다시 보내면 알리지 않는다
    await call('POST', '/api/project-settings', { path: 'acme/shop', deployBranch: 'release', verifyCommand: 'TOKEN=abc ./check.sh' });
    expect(notices).toHaveLength(1);
  });
});

describe('이슈 자동화 통계 API', () => {
  test('days 를 1~365 로 맞추고(숫자가 아니면 30) IssueAutomationStats 모양으로 답한다', async () => {
    const { call } = setup();
    const empty = {
      prs: 0,
      merged: { auto: 0, humanButton: 0, humanGithub: 0, unexpected: 0 },
      waiting: [],
      reviews: { rounds: 0, important: 0, other: 0, fixed: 0, rebutted: 0 },
      observe: { wouldMerge: 0, humanMerged: 0, wouldHold: 0, held: [] },
    };
    expect((await call('GET', '/api/issue-automation/stats?days=7')).body).toEqual({ days: 7, ...empty });
    expect((await call('GET', '/api/issue-automation/stats')).body.days).toBe(30);
    expect((await call('GET', '/api/issue-automation/stats?days=abc')).body.days).toBe(30);
    expect((await call('GET', '/api/issue-automation/stats?days=0')).body.days).toBe(1);
    expect((await call('GET', '/api/issue-automation/stats?days=9999')).body.days).toBe(365);
  });
});
