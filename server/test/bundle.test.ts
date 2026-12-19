import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { type BundleDeps, bundleFileName, type BundleMcpServer, exportBundle, FORMAT, importBundle } from '../src/bundle/bundle.ts';
import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { bundleRoutes } from '../src/http/bundle-routes.ts';
import { issueAutomation, mergePolicyLog } from '../src/issue/automation.ts';
import { writeProjectSettings } from '../src/issue/project-settings.ts';
import { IssueProjects } from '../src/issue/projects.ts';
import { IssueSessionStore } from '../src/issue/session-store.ts';
import { Notifications } from '../src/notify/notifications.ts';
import { RoutineService } from '../src/routine/routine-service.ts';
import { RoutineStore } from '../src/routine/routine-store.ts';
import { agentSettings } from '../src/setting/agent-settings.ts';
import { Settings } from '../src/setting/settings.ts';
import { SEEDED_KEY, SkillService } from '../src/skill/skill-service.ts';
import { SkillStore } from '../src/skill/skill-store.ts';
import { FakeGitHub } from './support/issue-harness.ts';

/** Java `BundleProjectsTest` 를 옮긴 것 + 내보내기·가져오기 왕복·항목별 거부·화면 API. */

const config = loadConfig({ ISSUE_AGENT_MODEL: 'sonnet', ISSUE_AGENT_EFFORT: 'medium' }, new Map(), tmpdir());
let database: AppDatabase;
let tmp: string;

afterEach(() => {
  database?.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** MCP 가짜: 저장소처럼 이름으로 덮어쓰고, 비밀 헤더는 거부한다(실제 검증은 MCP 서비스의 시험이 본다). */
class FakeMcp {
  readonly servers = new Map<string, BundleMcpServer>();
  list(): BundleMcpServer[] {
    return [...this.servers.values()];
  }
  save(s: BundleMcpServer): void {
    if ((s.headers ?? '').includes('Bearer ')) {
      throw new Error('인증 헤더에는 ${ENV} 자리표시자만 쓸 수 있습니다.');
    }
    this.servers.set(s.name!, s);
  }
}

function setup(projects: string[] = []) {
  database = openMemoryDatabase();
  tmp = mkdtempSync(join(tmpdir(), 'dev-agent-bundle-'));
  const settings = new Settings(database.db);
  settings.set(SEEDED_KEY, '1');
  const skills = new SkillService(new SkillStore(database.db), settings, join(tmp, 'skills'));
  skills.start();
  const routines = new RoutineService(
    new RoutineStore(database.db),
    { enabled: false, submit: () => Promise.reject(new Error('없음')) } as never,
    new Notifications(database.db),
  );
  const agent = agentSettings(settings, config.agent);
  const mcp = new FakeMcp();
  const merged: string[][] = [];
  const branches: Record<string, { devBranch?: string; deployBranch?: string; mergeMethod?: 'merge' | 'squash' | 'rebase' }> = {};
  const mergedBranches: unknown[] = [];
  const deps: BundleDeps = {
    skills,
    mcp,
    routines,
    agent,
    projects: {
      projects: () => projects,
      mergeProjects: async (incoming) => {
        merged.push([...incoming]);
        return `대상 프로젝트 추가 ${incoming.length}`;
      },
      branchSettings: () => branches,
      mergeBranchSettings: async (incoming) => {
        mergedBranches.push(incoming);
        return `프로젝트 설정 ${Object.keys(incoming as object).length} · 거부 0`;
      },
    },
    now: () => new Date(2026, 11, 4, 9, 30),
  };
  return { deps, skills, routines, agent, mcp, merged, branches, mergedBranches };
}

describe('구성 묶음', () => {
  test('내보내기 → 다른 설치에 가져오기 왕복(비밀값 없음, 같은 이름은 덮어쓰고 없는 것은 그대로)', async () => {
    const a = setup(['me/a']);
    a.skills.save({ name: 'commit-convention', description: '커밋할 때', body: '지침', stages: 'fix' });
    a.mcp.save({
      name: 'db',
      type: 'http',
      url: 'http://localhost:9/mcp',
      command: null,
      args: null,
      headers: 'Authorization: Bearer ${DB_TOKEN}'.replace('Bearer ', 'Token '),
      tools: null,
      description: 'DB',
      enabled: true,
    });
    a.routines.save(null, {
      name: '아침 정리',
      question: '어제 바뀐 것',
      projects: 'me/a',
      runAt: '09:00',
      days: 'MON,TUE',
      verify: false,
      notify: true,
    });
    a.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'low',
      verifyModel: 'haiku',
      verifyEffort: 'low',
    });
    a.agent.setTeams(false);
    const bundle = exportBundle(a.deps);
    expect(bundle).toMatchObject({
      format: FORMAT,
      version: 1,
      exportedAt: new Date(2026, 11, 4, 9, 30).toISOString(),
      skills: [{ name: 'commit-convention', description: '커밋할 때', body: '지침', stages: 'fix', enabled: true }],
      mcpServers: [{ name: 'db', type: 'http', headers: 'Authorization: Token ${DB_TOKEN}' }],
      routines: [
        { name: '아침 정리', question: '어제 바뀐 것', projects: 'me/a', verify: false, runAt: '09:00', notify: true, enabled: true },
      ],
      settings: {
        designModel: 'opus',
        devModel: 'sonnet',
        devEffort: 'low',
        verifyModel: 'haiku',
        subagents: true,
        teams: false,
        projects: ['me/a'],
      },
    });
    const json = JSON.parse(JSON.stringify(bundle)); // 파일로 오가는 모양
    database.close();
    rmSync(tmp, { recursive: true, force: true });

    const b = setup();
    b.skills.save({ name: 'local-only', description: '이 PC 에만', body: 'x' });
    b.routines.save(null, { name: '아침 정리', question: '옛 질문', projects: 'me/a', runAt: '08:00' });
    const r = await importBundle(b.deps, json);
    expect(r).toEqual({
      ok: true,
      result: '가져오기 완료 — 스킬 1 · MCP 서버 1 · 루틴 1 · 에이전트 설정 · 대상 프로젝트 추가 1',
      errors: [],
    });
    expect(b.skills.list().map((s) => s.name)).toEqual(['commit-convention', 'local-only']); // 지우지 않는다
    expect(b.routines.list().map((x) => [x.name, x.question, x.runAt])).toEqual([['아침 정리', '어제 바뀐 것', '09:00']]); // 같은 이름은 덮어쓴다
    expect(b.mcp.list().map((s) => s.name)).toEqual(['db']);
    expect([b.agent.models().designModel, b.agent.models().verifyModel, b.agent.teams()]).toEqual(['opus', 'haiku', false]);
    expect(b.merged).toEqual([['me/a']]);
  });

  test('항목별로 거부하고 나머지는 적용한다', async () => {
    const h = setup();
    const r = await importBundle(h.deps, {
      format: FORMAT,
      skills: [{ name: 'Bad Name', description: 'd', body: 'b' }, { name: 'good-one', description: 'd', body: 'b' }, 'not-an-object'],
      mcpServers: [{ name: 'leak', type: 'http', url: 'http://x', headers: 'Authorization: Bearer abc' }],
      routines: [{ name: '시각 없음', question: 'q', projects: 'me/a' }],
      settings: { devModel: 'gpt', subagents: false },
    });
    expect(r.ok).toBe(false);
    expect(r.result).toBe('가져오기 완료 — 스킬 1 · MCP 서버 0 · 루틴 0 (거부 4건)');
    expect(r.errors[0]).toBe('스킬 Bad Name: 이름은 영소문자·숫자·하이픈 2~47자여야 합니다(예: commit-convention).');
    expect(r.errors[1]).toBe('MCP 서버 leak: 인증 헤더에는 ${ENV} 자리표시자만 쓸 수 있습니다.');
    expect(r.errors[2]).toStartWith('루틴 시각 없음: ');
    expect(r.errors[3]).toBe('설정: 모델 값이 올바르지 않습니다: gpt');
    // 설정은 하나라도 틀리면 아무것도 바꾸지 않는다
    expect([h.agent.models().devModel, h.agent.subagents()]).toEqual(['sonnet', true]);
    expect(h.skills.list().map((s) => s.name)).toEqual(['good-one']);
  });

  test('에이전트 설정 여덟 칸: 리뷰 모델·노력도 싣고 가져온다', async () => {
    const a = setup();
    a.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'low',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'fable',
      reviewEffort: 'medium',
    });
    const json = JSON.parse(JSON.stringify(exportBundle(a.deps)));
    expect(json.settings).toMatchObject({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'low',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'fable',
      reviewEffort: 'medium',
    });
    database.close();
    rmSync(tmp, { recursive: true, force: true });

    const b = setup();
    expect((await importBundle(b.deps, json)).ok).toBe(true);
    expect(b.agent.models()).toEqual({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'sonnet',
      devEffort: 'low',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'fable',
      reviewEffort: 'medium',
    });
  });

  test('리뷰를 정하지 않은 설치에서 내보낸 묶음에는 리뷰 칸이 없다(가져온 쪽에서 리뷰 값이 굳지 않는다)', async () => {
    const a = setup();
    a.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'haiku',
      verifyEffort: 'low',
    });
    // 실효값은 테스트 값이지만 정한 것이 아니다
    expect(a.agent.models()).toMatchObject({ reviewModel: 'haiku', reviewEffort: 'low' });
    expect(a.agent.reviewOverride()).toEqual({});
    const json = JSON.parse(JSON.stringify(exportBundle(a.deps)));
    expect('reviewModel' in json.settings).toBe(false);
    expect('reviewEffort' in json.settings).toBe(false);
    database.close();
    rmSync(tmp, { recursive: true, force: true });

    // 가져온 설치: 리뷰는 여전히 「정하지 않음」이라 테스트 모델을 바꾸면 따라간다
    const b = setup();
    expect((await importBundle(b.deps, json)).ok).toBe(true);
    expect(b.agent.reviewOverride()).toEqual({});
    expect(b.agent.models()).toMatchObject({ verifyModel: 'haiku', reviewModel: 'haiku', reviewEffort: 'low' });
    b.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'sonnet',
      verifyEffort: 'medium',
    });
    expect(b.agent.models()).toMatchObject({ reviewModel: 'sonnet', reviewEffort: 'medium' });
  });

  test('리뷰 모델·노력 중 정한 것만 싣는다', async () => {
    const a = setup();
    a.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'fable',
    });
    expect(a.agent.reviewOverride()).toEqual({ reviewModel: 'fable' });
    const settings = exportBundle(a.deps).settings as Record<string, unknown>;
    expect(settings.reviewModel).toBe('fable');
    expect('reviewEffort' in settings).toBe(false);
    // 둘 다 정했으면 둘 다
    a.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewEffort: 'high',
    });
    expect(a.agent.reviewOverride()).toEqual({ reviewModel: 'fable', reviewEffort: 'high' });
    expect(exportBundle(a.deps).settings).toMatchObject({ reviewModel: 'fable', reviewEffort: 'high' });
  });

  test('옛 묶음(여섯 칸 — 리뷰 칸 없음)을 가져오면 리뷰 값은 그대로다', async () => {
    const h = setup();
    h.agent.setModels({
      designModel: 'sonnet',
      designEffort: 'medium',
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'sonnet',
      verifyEffort: 'medium',
      reviewModel: 'fable',
      reviewEffort: 'high',
    });
    const old = {
      format: FORMAT,
      settings: {
        designModel: 'opus',
        designEffort: 'high',
        devModel: 'opus',
        devEffort: 'high',
        verifyModel: 'haiku',
        verifyEffort: 'low',
      },
    };
    expect(await importBundle(h.deps, old)).toEqual({
      ok: true,
      result: '가져오기 완료 — 스킬 0 · MCP 서버 0 · 루틴 0 · 에이전트 설정',
      errors: [],
    });
    expect(h.agent.models()).toEqual({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'fable',
      reviewEffort: 'high',
    });

    // 리뷰를 정한 적 없는 설치면 가져온 테스트 값을 계속 따른다(리뷰 값을 굳혀 저장하지 않는다)
    database.close();
    rmSync(tmp, { recursive: true, force: true });
    const fresh = setup();
    await importBundle(fresh.deps, old);
    expect(fresh.agent.models()).toMatchObject({ verifyModel: 'haiku', verifyEffort: 'low', reviewModel: 'haiku', reviewEffort: 'low' });
    fresh.agent.setModels({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'sonnet',
      verifyEffort: 'medium',
    });
    expect(fresh.agent.models()).toMatchObject({ reviewModel: 'sonnet', reviewEffort: 'medium' });
  });

  test('리뷰 값이 틀린 묶음은 설정을 하나도 바꾸지 않는다', async () => {
    const h = setup();
    const before = h.agent.models();
    for (const settings of [
      { devModel: 'opus', reviewModel: 'gpt' },
      { devModel: 'opus', reviewModel: 'haiku', reviewEffort: 'max' },
    ]) {
      const r = await importBundle(h.deps, { format: FORMAT, settings: { ...settings, subagents: false } });
      expect(r.ok).toBe(false);
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toStartWith('설정: ');
      expect(h.agent.models()).toEqual(before);
      expect(h.agent.subagents()).toBe(true);
    }
  });

  test('묶음 안에 같은 이름의 루틴이 둘이면 뒤의 것이 앞의 것을 덮어쓴다', async () => {
    const h = setup();
    const r = await importBundle(h.deps, {
      format: FORMAT,
      routines: [
        { name: '아침', question: '첫째', projects: 'me/a', runAt: '08:00' },
        { name: '아침', question: '둘째', projects: 'me/a', runAt: '09:00' },
      ],
    });
    expect(r.ok).toBe(true);
    expect(h.routines.list().map((x) => [x.name, x.question, x.runAt])).toEqual([['아침', '둘째', '09:00']]);
  });

  test('묶음 파일이 아니면 받지 않는다', async () => {
    const h = setup();
    for (const body of [null, [], { format: 'other' }, 'text']) {
      expect(await importBundle(h.deps, body)).toEqual({
        ok: false,
        result: 'Dev Agent 구성 묶음 파일이 아닙니다(format 이 dev-agent-bundle 여야 합니다).',
        errors: [],
      });
    }
  });

  /** Java TC-026 R1: 대상 프로젝트는 합치기(IssueProjects.mergeProjects)를 거친다 — 목록을 직접 덮어쓰지 않는다. */
  test('대상 프로젝트는 합치기를 거치고 그 결과를 알린다', async () => {
    const h = setup(['me/old']);
    h.deps = {
      ...h.deps,
      projects: {
        ...h.deps.projects,
        projects: () => ['me/old'],
        mergeProjects: async (p) => (h.merged.push([...p]), '대상 프로젝트 추가 1 · 거부 1 — 조직 저장소는 대상으로 할 수 없습니다.'),
      },
    };
    const r = await importBundle(h.deps, { format: FORMAT, settings: { projects: [' me/a ', 'org/o', 3] } });
    expect(h.merged).toEqual([['me/a', 'org/o', '']]);
    expect(r.result).toContain('대상 프로젝트 추가 1 · 거부 1');
  });

  test('프로젝트 설정은 개발·배포 브랜치·병합 방식만 싣고, 가져올 때 대상 프로젝트를 합친 뒤에 합친다', async () => {
    const a = setup(['me/a']);
    a.branches['me/a'] = { devBranch: 'develop', deployBranch: 'main', mergeMethod: 'squash' };
    const bundle = exportBundle(a.deps) as { settings: Record<string, unknown> };
    expect(bundle.settings.projectSettings).toEqual({ 'me/a': { devBranch: 'develop', deployBranch: 'main', mergeMethod: 'squash' } });
    const json = JSON.parse(JSON.stringify(bundle));
    database.close();
    rmSync(tmp, { recursive: true, force: true });

    const b = setup();
    const r = await importBundle(b.deps, json);

    expect(b.merged).toEqual([['me/a']]);
    expect(b.mergedBranches).toEqual([{ 'me/a': { devBranch: 'develop', deployBranch: 'main', mergeMethod: 'squash' } }]);
    expect(r.result).toEndWith(' · 대상 프로젝트 추가 1 · 프로젝트 설정 1 · 거부 0');
  });

  test('빈 프로젝트 설정은 합치지 않는다(결과 글이 바뀌지 않는다)', async () => {
    const h = setup();
    const r = await importBundle(h.deps, { format: FORMAT, version: 1, settings: { projects: [], projectSettings: {} } });
    expect(h.mergedBranches).toEqual([]);
    expect(r.result).not.toContain('프로젝트 설정');
  });

  test('파일 이름은 이 PC 의 날짜', () => {
    expect(bundleFileName(new Date(2026, 0, 5, 23, 59))).toBe('dev-agent-bundle-2026-01-05.json');
  });

  test('화면 API: 내려받기 머리글, 가져오기는 JSON 본문(읽을 수 없으면 400)', async () => {
    const h = setup();
    const handler = createHandler(config, { routes: [bundleRoutes(h.deps)] });
    const BASE = `http://127.0.0.1:${config.port}`;
    const res = await handler(new Request(`${BASE}/api/bundle/export`));
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="dev-agent-bundle-2026-12-04.json"');
    expect(((await res.json()) as { format: string }).format).toBe(FORMAT);
    const imported = await handler(
      new Request(`${BASE}/api/bundle/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: FORMAT }),
      }),
    );
    expect(await imported.json()).toEqual({ ok: true, result: '가져오기 완료 — 스킬 0 · MCP 서버 0 · 루틴 0', errors: [] });
    const broken = await handler(
      new Request(`${BASE}/api/bundle/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }),
    );
    expect(broken.status).toBe(400);
  });
});

describe('구성 묶음 — 자동 병합 설정(3.7.0)', () => {
  /** 진짜 설정·대상 프로젝트(GitHub 만 가짜)로 — 묶음이 bot_setting 의 자동 병합 키를 건드리지 않는지 본다. */
  function realSetup() {
    const h = setup();
    const settings = new Settings(database.db);
    const automation = issueAutomation(settings);
    const github = new FakeGitHub();
    github.add('acme/shop', [], { defaultBranch: 'main' });
    github.branchNames.set('acme/shop', ['main', 'develop', 'release']);
    const projects = new IssueProjects({ projects: ['acme/shop'], label: 'ai-fix' }, github, settings, new IssueSessionStore(database.db));
    const titles: string[] = [];
    const now = new Date(Date.UTC(2026, 11, 7, 4, 0, 0));
    const policy = mergePolicyLog({
      automation,
      notifications: { add: (_k, _l, title) => titles.push(title) },
      sendSelf: null,
      now: () => now,
    });
    projects.setOnPolicyChange((c, via) => policy.projectsChanged(c, via));
    const deps: BundleDeps = { ...h.deps, projects };
    return { deps, settings, automation, projects, titles, now };
  }

  const AUTO_MERGE_KEYS = [
    'issue_auto_merge',
    'issue_merge_daily_cap',
    'issue_max_diff_lines',
    'issue_max_diff_files',
    'issue_risk_paths',
    'issue_auto_merge_paused',
    'issue_merge_policy_at',
  ];

  test('내보내기에 자동 병합 키·autoMergeDeploy 가 없다', () => {
    const r = realSetup();
    r.automation.setAutoMerge('on');
    r.automation.setMergeDailyCap(5);
    r.automation.setRiskPaths('deploy/');
    r.automation.pauseMerge('acme/shop', '예상하지 못한 병합', r.now);
    r.automation.touchPolicy(r.now);
    writeProjectSettings(r.settings, 'acme/shop', { devBranch: 'develop', autoMergeDeploy: true });
    const out = exportBundle(r.deps) as { settings: Record<string, unknown> };
    expect(out.settings.projectSettings).toEqual({ 'acme/shop': { devBranch: 'develop' } });
    const text = JSON.stringify(out);
    for (const word of ['autoMerge', 'mergeDailyCap', 'maxDiff', 'riskPath', 'mergePaused', 'policy', ...AUTO_MERGE_KEYS]) {
      expect(text).not.toContain(word);
    }
  });

  test('가져오기는 자동 병합 키·autoMergeDeploy 를 받지 않고 지우지도 않는다 — 브랜치 변경만 받고 정책 시각·알림', async () => {
    const r = realSetup();
    r.automation.setAutoMerge('observe');
    r.automation.setMergeDailyCap(5);
    r.automation.setMaxDiffLines(300);
    r.automation.setMaxDiffFiles(20);
    r.automation.setRiskPaths('deploy/');
    r.automation.pauseMerge('acme/shop', '예상하지 못한 병합', new Date(Date.UTC(2026, 11, 1)));
    writeProjectSettings(r.settings, 'acme/shop', { devBranch: 'develop', autoMergeDeploy: true });
    const before = Object.fromEntries(AUTO_MERGE_KEYS.map((k) => [k, r.settings.get(k)]));

    const bundle = {
      format: FORMAT,
      version: 1,
      autoMerge: 'on',
      settings: {
        autoMerge: 'on',
        mergeDailyCap: 100,
        maxDiffLines: 20000,
        maxDiffFiles: 500,
        riskPaths: '',
        mergePaused: [],
        ...Object.fromEntries(AUTO_MERGE_KEYS.map((k) => [k, ''])),
        projectSettings: { 'acme/shop': { deployBranch: 'release', autoMergeDeploy: false } },
      },
    };
    const res = await importBundle(r.deps, bundle);

    expect(res.ok).toBe(true);
    // 자동 병합 키 중 바뀐 것은 정책 시각뿐(브랜치를 받아 올렸다)
    // DB 에서 다시 읽는다(묶음의 에이전트 설정은 다른 Settings 로 쓴다 — 메모리 사본이 아니라 저장된 값을 본다)
    const fresh = new Settings(database.db);
    const after = Object.fromEntries(AUTO_MERGE_KEYS.map((k) => [k, fresh.get(k)]));
    expect({ ...after, issue_merge_policy_at: null }).toEqual({ ...before, issue_merge_policy_at: null });
    expect([r.automation.autoMerge(), r.automation.mergeDailyCap(), r.automation.maxDiffLines(), r.automation.maxDiffFiles()]).toEqual([
      'observe',
      5,
      300,
      20,
    ]);
    expect(r.automation.riskPaths()).toBe('deploy/');
    expect(r.automation.mergePaused().map((p) => p.project)).toEqual(['acme/shop']);
    expect(r.projects.autoMergeDeploy('acme/shop')).toBe(true);
    expect(await r.projects.deployBranch('acme/shop')).toBe('release');
    expect(r.automation.policyAt()).toBe(r.now.getTime());
    expect(r.titles).toEqual(['자동 병합 설정이 바뀜: 구성 묶음 가져오기 — acme/shop 배포 브랜치 (자동) → release']);
  });

  test('autoMergeDeploy 만 다른 묶음은 아무것도 바꾸지 않고 알리지 않는다', async () => {
    const r = realSetup();
    const res = await importBundle(r.deps, {
      format: FORMAT,
      version: 1,
      settings: { projectSettings: { 'acme/shop': { autoMergeDeploy: true } } },
    });
    expect(res.ok).toBe(true);
    expect(r.projects.autoMergeDeploy('acme/shop')).toBe(false);
    expect([r.automation.policyAt(), r.titles]).toEqual([null, []]);
  });
});
