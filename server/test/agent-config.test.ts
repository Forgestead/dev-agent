import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { agentSettings } from '../src/setting/agent-settings.ts';
import { Settings } from '../src/setting/settings.ts';

const databases: AppDatabase[] = [];
const memory = () => {
  const d = openMemoryDatabase();
  databases.push(d);
  return d;
};
afterEach(() => {
  for (const d of databases.splice(0)) {
    d.close();
  }
});

describe('에이전트 설정', () => {
  const config = (env: Record<string, string> = {}) => loadConfig(env, new Map(), tmpdir()).agent;

  test('.env 의 기본값', () => {
    expect(config()).toEqual({
      exeCommand: null,
      cliCommand: 'claude',
      model: 'opus',
      effort: 'high',
      verifyModel: null,
      verifyEffort: 'medium',
      timeoutMs: 3_600_000,
      maxTurns: 80,
      fixTimeoutMs: 14_400_000,
      fixMaxTurns: 600,
      reviewerTimeoutMs: 3_600_000,
      idleTimeoutMs: 2_700_000,
    });
  });

  test('.env 로 바꾼 값. 읽을 수 없는 숫자는 기본값', () => {
    const c = config({
      CLAUDE_EXE_COMMAND: ' /opt/claude ',
      ISSUE_AGENT_MODEL: 'sonnet',
      ISSUE_VERIFY_MODEL: 'haiku',
      ISSUE_AGENT_IDLE_TIMEOUT_MS: '0',
      ISSUE_AGENT_MAX_TURNS: '-3',
      ISSUE_AGENT_TIMEOUT_MS: '60s',
      ISSUE_AGENT_FIX_MAX_TURNS: ' 50 ',
    });
    expect(c).toMatchObject({
      exeCommand: '/opt/claude',
      model: 'sonnet',
      verifyModel: 'haiku',
      idleTimeoutMs: 0,
      maxTurns: 80,
      timeoutMs: 3_600_000,
      fixMaxTurns: 50,
    });
  });

  test('단계별 모델: 화면에서 바꾼 값이 먼저, 기획의 초기값은 개발 값', () => {
    const settings = new Settings(memory().db);
    const agent = agentSettings(settings, config({ ISSUE_AGENT_MODEL: 'sonnet', ISSUE_AGENT_EFFORT: 'low' }));
    expect(agent.models()).toEqual({
      designModel: 'sonnet',
      designEffort: 'low',
      devModel: 'sonnet',
      devEffort: 'low',
      verifyModel: 'sonnet',
      verifyEffort: 'medium',
      // 리뷰는 정하지 않았으면 테스트 값을 따른다
      reviewModel: 'sonnet',
      reviewEffort: 'medium',
    });

    settings.set('agent_dev_model', 'opus');
    settings.set('agent_dev_effort', ' high ');
    // 기획은 개발을 따라가고, 테스트는 .env 의 개발 모델에 머문다
    expect(agent.models()).toMatchObject({ designModel: 'opus', designEffort: 'high', devModel: 'opus', verifyModel: 'sonnet' });

    settings.set('agent_design_model', 'fable');
    settings.set('agent_verify_model', 'haiku');
    settings.set('agent_verify_effort', '');
    expect(agent.models()).toMatchObject({ designModel: 'fable', devModel: 'opus', verifyModel: 'haiku', verifyEffort: 'medium' });
  });

  test('리뷰 모델: 정하지 않았으면 테스트 값을 따라가고, 정하면 따로 간다. 리뷰 칸 없는 저장은 리뷰를 건드리지 않는다', () => {
    const settings = new Settings(memory().db);
    const agent = agentSettings(settings, config({ ISSUE_AGENT_MODEL: 'sonnet', ISSUE_VERIFY_MODEL: 'haiku', ISSUE_VERIFY_EFFORT: 'low' }));
    expect(agent.models()).toMatchObject({ verifyModel: 'haiku', verifyEffort: 'low', reviewModel: 'haiku', reviewEffort: 'low' });
    // 화면에서 테스트 모델을 바꾸면 리뷰도 따라간다(리뷰를 정한 적이 없다)
    const six = {
      designModel: 'opus',
      designEffort: 'high',
      devModel: 'opus',
      devEffort: 'high',
      verifyModel: 'sonnet',
      verifyEffort: 'medium',
    };
    agent.setModels(six);
    expect(agent.models()).toMatchObject({ reviewModel: 'sonnet', reviewEffort: 'medium' });
    expect(settings.get('agent_review_model')).toBeNull();

    agent.setModels({ ...six, reviewModel: ' fable ', reviewEffort: 'high' });
    expect(agent.models()).toMatchObject({ verifyModel: 'sonnet', reviewModel: 'fable', reviewEffort: 'high' });
    agent.setModels({ ...six, verifyModel: 'haiku', verifyEffort: 'low' });
    expect(agent.models()).toMatchObject({ verifyModel: 'haiku', verifyEffort: 'low', reviewModel: 'fable', reviewEffort: 'high' });
    // 빈 글로 저장돼 있으면 다시 테스트 값을 따른다
    settings.set('agent_review_model', ' ');
    expect(agent.models().reviewModel).toBe('haiku');
  });

  test('서브·팀 에이전트: 꺼짐으로 저장된 것만 끈다', () => {
    const settings = new Settings(memory().db);
    const agent = agentSettings(settings, config());
    expect([agent.subagents(), agent.teams()]).toEqual([true, true]);
    settings.set('agent_subagents', 'False');
    settings.set('agent_teams', 'true');
    expect([agent.subagents(), agent.teams()]).toEqual([false, true]);
    settings.set('agent_teams', null);
    expect(agent.teams()).toBe(true);
  });
});
