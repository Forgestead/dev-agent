import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { agentSettingsRoutes } from '../src/http/agent-settings-routes.ts';
import { createHandler } from '../src/http/app.ts';
import { agentSettings, reviewWeakened } from '../src/setting/agent-settings.ts';
import { Settings } from '../src/setting/settings.ts';

let database: AppDatabase;
afterEach(() => database?.close());

const config = loadConfig({ ISSUE_AGENT_MODEL: 'sonnet', ISSUE_AGENT_EFFORT: 'medium' }, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

function setup() {
  database = openMemoryDatabase();
  const settings = new Settings(database.db);
  const agent = agentSettings(settings, config.agent);
  const handler = createHandler(config, { routes: [agentSettingsRoutes(agent)] });
  const call = async (method: string, path: string, form?: Record<string, string>) => {
    const init: RequestInit = { method };
    if (form !== undefined) {
      init.body = new URLSearchParams(form).toString();
      init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    }
    const res = await handler(new Request(BASE + path, init));
    return { status: res.status, body: (await res.json()) as any };
  };
  return { agent, settings, call };
}

describe('에이전트 설정 화면 API', () => {
  test('모델 조회·저장(기획 값이 없으면 개발 값), 잘못된 값은 저장하지 않는다', async () => {
    const { agent, call } = setup();
    expect((await call('GET', '/api/agent-models')).body).toEqual({
      designModel: 'sonnet',
      designEffort: 'medium',
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'sonnet',
      verifyEffort: 'medium',
      reviewModel: 'sonnet',
      reviewEffort: 'medium',
      models: ['fable', 'opus', 'sonnet', 'haiku'],
      efforts: ['low', 'medium', 'high'],
      fallback: 'opus',
      subagents: true,
      teams: true,
    });
    expect(
      (await call('POST', '/api/agent-models', { devModel: ' Opus ', devEffort: 'HIGH', verifyModel: 'haiku', verifyEffort: 'low' })).body,
    ).toEqual({
      result:
        '저장했습니다: 기획  Opus /HIGH · 개발  Opus /HIGH · 테스트 haiku/low · 리뷰 haiku/low (다음 실행부터 적용, 사용 불가 모델은 opus 로 대체)',
    });
    // 리뷰 칸 없이 저장하면(옛 화면) 리뷰는 저장하지 않는다 — 계속 테스트 값을 따른다
    expect(agent.models()).toEqual({
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'haiku',
      verifyEffort: 'low',
      reviewModel: 'haiku',
      reviewEffort: 'low',
    });
    expect(
      (await call('POST', '/api/agent-models', { devModel: 'gpt', devEffort: 'low', verifyModel: 'haiku', verifyEffort: 'low' })).body,
    ).toEqual({
      result: '모델은 [fable, opus, sonnet, haiku] 중 하나여야 합니다: gpt',
    });
    expect(
      (
        await call('POST', '/api/agent-models', {
          devModel: 'opus',
          devEffort: 'max',
          verifyModel: 'haiku',
          verifyEffort: 'low',
          designModel: 'fable',
        })
      ).body,
    ).toEqual({
      result: '노력 단계는 [low, medium, high] 중 하나여야 합니다: max',
    });
    expect(agent.models().designModel).toBe('opus'); // 거부된 저장은 반영하지 않는다
    expect((await call('POST', '/api/agent-models', { devModel: 'opus' })).status).toBe(400);
  });

  test('리뷰 모델·노력: 보내면 따로 저장하고, 그 뒤로는 테스트 값을 따라가지 않는다', async () => {
    const { agent, settings, call } = setup();
    const six = { devModel: 'opus', devEffort: 'high', verifyModel: 'haiku', verifyEffort: 'low' };
    expect((await call('POST', '/api/agent-models', { ...six, reviewModel: ' Sonnet ', reviewEffort: 'MEDIUM' })).body).toEqual({
      result:
        '저장했습니다: 기획 opus/high · 개발 opus/high · 테스트 haiku/low · 리뷰 sonnet/medium (다음 실행부터 적용, 사용 불가 모델은 opus 로 대체)',
    });
    expect(agent.models()).toMatchObject({ verifyModel: 'haiku', verifyEffort: 'low', reviewModel: 'sonnet', reviewEffort: 'medium' });
    expect([settings.get('agent_review_model'), settings.get('agent_review_effort')]).toEqual(['sonnet', 'medium']);

    // 리뷰 칸이 없는 저장(옛 화면)은 리뷰 값을 건드리지 않는다 — 테스트 모델을 바꿔도 리뷰는 그대로
    await call('POST', '/api/agent-models', { ...six, verifyModel: 'opus', verifyEffort: 'high' });
    expect(agent.models()).toMatchObject({ verifyModel: 'opus', verifyEffort: 'high', reviewModel: 'sonnet', reviewEffort: 'medium' });
    // 빈 값으로 온 칸도 없는 것과 같다
    await call('POST', '/api/agent-models', { ...six, reviewModel: '', reviewEffort: '  ' });
    expect(agent.models()).toMatchObject({ reviewModel: 'sonnet', reviewEffort: 'medium' });
    // 한 칸만 보내면 그 칸만
    await call('POST', '/api/agent-models', { ...six, reviewEffort: 'high' });
    expect(agent.models()).toMatchObject({ reviewModel: 'sonnet', reviewEffort: 'high' });
  });

  test('리뷰 값이 틀리면 아무것도 저장하지 않는다', async () => {
    const { agent, settings, call } = setup();
    const before = agent.models();
    expect(
      (
        await call('POST', '/api/agent-models', {
          devModel: 'opus',
          devEffort: 'high',
          verifyModel: 'haiku',
          verifyEffort: 'low',
          reviewModel: 'gpt',
        })
      ).body,
    ).toEqual({
      result: '모델은 [fable, opus, sonnet, haiku] 중 하나여야 합니다: gpt',
    });
    expect(
      (
        await call('POST', '/api/agent-models', {
          devModel: 'opus',
          devEffort: 'high',
          verifyModel: 'haiku',
          verifyEffort: 'low',
          reviewModel: 'haiku',
          reviewEffort: 'max',
        })
      ).body,
    ).toEqual({
      result: '노력 단계는 [low, medium, high] 중 하나여야 합니다: max',
    });
    expect(agent.models()).toEqual(before);
    expect(settings.get('agent_review_model')).toBeNull();
  });

  test('서브·팀 에이전트 토글', async () => {
    const { agent, settings, call } = setup();
    expect((await call('POST', '/api/agent-subagents', { on: 'false' })).body).toEqual({ result: '서브 에이전트 금지 (다음 실행부터)' });
    expect((await call('POST', '/api/agent-teams', { on: 'false' })).body).toEqual({ result: '팀 에이전트 금지 (다음 실행부터)' });
    expect([agent.subagents(), agent.teams(), settings.get('agent_subagents')]).toEqual([false, false, 'false']);
    expect((await call('POST', '/api/agent-teams', { on: 'true' })).body.result).toStartWith('팀 에이전트 허용');
    expect(agent.teams()).toBe(true);
    expect((await call('POST', '/api/agent-teams', {})).status).toBe(400);
    // 빈 값은 「끔」으로 읽지 않고 거부한다(Java @RequestParam boolean 과 같다)
    expect((await call('POST', '/api/agent-subagents', { on: '' })).status).toBe(400);
    expect(agent.subagents()).toBe(false); // 앞에서 끈 그대로(바뀌지 않았다)
    expect((await call('POST', '/api/agent-subagents', { on: 'true' })).status).toBe(200);
    expect((await call('POST', '/api/agent-subagents', { on: ' ' })).status).toBe(400);
    expect(agent.subagents()).toBe(true);
  });
});

describe('PR 리뷰 모델이 약해짐(자동 병합 정책 — PR #33 리뷰)', () => {
  test('reviewWeakened: 모델의 급이 내려가거나 노력이 낮아지면 참, fable·opus 는 같은 급, 모르는 모델로 바뀌면 참', () => {
    const r = (model: string, effort: string) => ({ model, effort });
    expect(reviewWeakened(r('opus', 'high'), r('haiku', 'high'))).toBe(true);
    expect(reviewWeakened(r('opus', 'high'), r('opus', 'medium'))).toBe(true);
    expect(reviewWeakened(r('sonnet', 'low'), r('opus', 'low'))).toBe(false);
    expect(reviewWeakened(r('opus', 'low'), r('opus', 'high'))).toBe(false);
    expect(reviewWeakened(r('fable', 'high'), r('opus', 'high'))).toBe(false);
    expect(reviewWeakened(r('opus', 'high'), r('Opus ', 'HIGH'))).toBe(false);
    expect(reviewWeakened(r('claude-opus-5-5', 'high'), r('opus', 'high'))).toBe(true);
    expect(reviewWeakened(r('opus', 'high'), r('sonnet', 'max'))).toBe(true);
  });

  test('저장으로 리뷰의 실효값이 약해지면 알린다 — 리뷰 칸 없이 테스트 모델만 바꿔도(정하지 않았으면 따라간다)', async () => {
    const { agent, call } = setup();
    const changed: string[] = [];
    agent.setOnReviewWeakened((what) => changed.push(what));
    const form = (extra: Record<string, string>) => ({
      devModel: 'sonnet',
      devEffort: 'medium',
      verifyModel: 'opus',
      verifyEffort: 'high',
      ...extra,
    });
    await call('POST', '/api/agent-models', form({})); // sonnet/medium → opus/high: 강해짐
    await call('POST', '/api/agent-models', form({ devModel: 'haiku' })); // 리뷰와 무관
    expect(changed).toEqual([]);
    await call('POST', '/api/agent-models', form({ verifyModel: 'haiku' }));
    expect(changed).toEqual(['PR 리뷰 모델 opus/high → haiku/high']);
    await call('POST', '/api/agent-models', form({ verifyModel: 'haiku', reviewModel: 'opus', reviewEffort: 'low' }));
    expect(changed).toEqual(['PR 리뷰 모델 opus/high → haiku/high', 'PR 리뷰 모델 haiku/high → opus/low']);
  });
});
