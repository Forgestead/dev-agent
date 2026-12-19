import { Params } from '@forgestead/agent-core/http/params.ts';
import type { Hono } from 'hono';

import type { AgentModelsInfo, ResultText } from '../api/settings.ts';
import { AGENT_EFFORTS, AGENT_MODELS, type AgentSettings } from '../setting/agent-settings.ts';

/** 선택한 모델을 쓸 수 없을 때(권한 없음) 엔진이 대신 쓰는 모델 — 화면 안내용. */
const FALLBACK_MODEL = 'opus';

/**
 * 설정 탭 「에이전트」 구획(에이전트 설정 카드) API. 경로·요청·응답은 Java `AdminController` 의 이 부분과 같다. 저장은 재시작 없이 다음 Claude
 * 실행부터 적용된다(진행 중인 실행은 그대로 끝난다).
 */
export function agentSettingsRoutes(agent: AgentSettings): (app: Hono) => void {
  return (app) => {
    /** 단계별 모델·노력(DB 우선, 없으면 .env)과 선택지. */
    app.get('/api/agent-models', (c) =>
      c.json({
        ...agent.models(),
        models: AGENT_MODELS,
        efforts: AGENT_EFFORTS,
        fallback: FALLBACK_MODEL,
        subagents: agent.subagents(),
        teams: agent.teams(),
      } satisfies AgentModelsInfo),
    );

    /** 서브 에이전트 허용 토글(다음 Claude 실행부터). */
    app.post('/api/agent-subagents', async (c) => {
      const on = (await Params.of(c.req.raw)).requiredBool('on');
      agent.setSubagents(on);
      return c.json({
        result: on ? '서브 에이전트 허용 — 병렬로 토큰을 많이 쓸 수 있습니다 (다음 실행부터)' : '서브 에이전트 금지 (다음 실행부터)',
      } satisfies ResultText);
    });

    /** 팀 에이전트(실험 기능) 허용/금지. 서브 에이전트와 별개 — 서브는 두고 팀만 끌 수 있다. */
    app.post('/api/agent-teams', async (c) => {
      const on = (await Params.of(c.req.raw)).requiredBool('on');
      agent.setTeams(on);
      return c.json({
        result: on ? '팀 에이전트 허용 — 팀원 세션이 병렬로 토큰을 씁니다 (다음 실행부터)' : '팀 에이전트 금지 (다음 실행부터)',
      } satisfies ResultText);
    });

    /** 모델 저장. 기획 값이 없으면 개발 값을 따른다. 리뷰 값이 없으면(옛 화면) 지금 값을 둔다. */
    app.post('/api/agent-models', async (c) => {
      const params = await Params.of(c.req.raw);
      const devModel = params.required('devModel');
      const devEffort = params.required('devEffort');
      const verifyModel = params.required('verifyModel');
      const verifyEffort = params.required('verifyEffort');
      const designModel = (params.text('designModel') ?? '').trim() === '' ? devModel : params.text('designModel')!;
      const designEffort = (params.text('designEffort') ?? '').trim() === '' ? devEffort : params.text('designEffort')!;
      const given = (key: string) => ((params.text(key) ?? '').trim() === '' ? undefined : params.text(key)!);
      const reviewModel = given('reviewModel');
      const reviewEffort = given('reviewEffort');
      for (const m of [designModel, devModel, verifyModel, ...(reviewModel === undefined ? [] : [reviewModel])]) {
        if (!AGENT_MODELS.includes(m.trim().toLowerCase())) {
          return c.json({ result: `모델은 [${AGENT_MODELS.join(', ')}] 중 하나여야 합니다: ${m}` } satisfies ResultText);
        }
      }
      for (const e of [designEffort, devEffort, verifyEffort, ...(reviewEffort === undefined ? [] : [reviewEffort])]) {
        if (!AGENT_EFFORTS.includes(e.trim().toLowerCase())) {
          return c.json({ result: `노력 단계는 [${AGENT_EFFORTS.join(', ')}] 중 하나여야 합니다: ${e}` } satisfies ResultText);
        }
      }
      const norm = (v: string) => v.trim().toLowerCase();
      agent.setModels({
        designModel: norm(designModel),
        designEffort: norm(designEffort),
        devModel: norm(devModel),
        devEffort: norm(devEffort),
        verifyModel: norm(verifyModel),
        verifyEffort: norm(verifyEffort),
        ...(reviewModel === undefined ? {} : { reviewModel: norm(reviewModel) }),
        ...(reviewEffort === undefined ? {} : { reviewEffort: norm(reviewEffort) }),
      });
      const now = agent.models();
      return c.json({
        result: `저장했습니다: 기획 ${designModel}/${designEffort} · 개발 ${devModel}/${devEffort} · 테스트 ${verifyModel}/${verifyEffort} · 리뷰 ${now.reviewModel}/${now.reviewEffort} (다음 실행부터 적용, 사용 불가 모델은 ${FALLBACK_MODEL} 로 대체)`,
      } satisfies ResultText);
    });
  };
}
