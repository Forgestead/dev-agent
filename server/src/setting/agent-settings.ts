import type { AgentModels } from '../api/settings.ts';
import type { AgentConfig } from '../config/config.ts';
import type { Settings } from './settings.ts';

/** 단계별 모델·노력. 설정 탭 「에이전트」에서 바꾼 값(`bot_setting`)이 `.env` 보다 먼저다(모양은 화면과 함께 쓴다 — `api/settings.ts`). */
export type { AgentModels } from '../api/settings.ts';

/** 엔진이 실행마다 읽는 런타임 설정. */
export interface AgentSettings {
  models(): AgentModels;
  /**
   * PR 리뷰 모델·노력 중 **정한 적이 있는 것만**(`bot_setting` 에 값이 있을 때). `models()` 의 리뷰 칸은 정하지 않았으면 테스트 값을 대신
   * 주므로 둘을 가르지 못한다 — 구성 묶음이 「정하지 않음」을 그대로 실어 나를 때 쓴다.
   */
  reviewOverride(): { readonly reviewModel?: string; readonly reviewEffort?: string };
  /** 서브 에이전트 허용(기본 켜짐). */
  subagents(): boolean;
  /** 팀 에이전트 허용(기본 켜짐). */
  teams(): boolean;
  /**
   * 단계별 모델·노력 저장(다음 실행부터). 값은 부르는 쪽이 검증한다.
   * 리뷰 두 칸은 없으면 저장하지 않는다(그대로 — 정한 적이 없으면 계속 테스트 값을 따른다).
   */
  setModels(m: ModelsUpdate): void;
  setSubagents(on: boolean): void;
  setTeams(on: boolean): void;
  /**
   * PR 리뷰에 쓰는 모델·노력(정하지 않았으면 테스트 값을 따른 실효값)이 약해졌을 때 부를 것(조립이 자동 병합 정책 기록 `MergePolicyLog.weakened`
   * 를 끼운다 — 그 전에 PR 을 올린 세션은 관문이 사람에게 넘긴다, PR #33 리뷰). 약해짐의 기준은 {@link reviewWeakened}.
   */
  setOnReviewWeakened(fn: ((what: string) => void) | null): void;
}

/** 리뷰 모델의 급(작을수록 강하다). fable·opus 는 같은 급으로 본다. 목록에 없는 모델(.env 의 전체 모델 id 등)은 급을 모른다. */
const MODEL_TIER: Readonly<Record<string, number>> = { fable: 0, opus: 0, sonnet: 1, haiku: 2 };

/**
 * PR 리뷰 모델·노력이 약해졌는가(순수 함수): 모델의 급이 내려갔거나 노력이 낮아졌다. 급을 모르는 모델이 끼어 바뀌었으면 약해진 것으로 본다
 * (정책 시각을 올리는 것은 앞의 PR 을 사람에게 넘길 뿐이라 모를 때는 그쪽으로).
 */
export function reviewWeakened(
  before: { readonly model: string; readonly effort: string },
  after: { readonly model: string; readonly effort: string },
): boolean {
  const norm = (v: string) => v.trim().toLowerCase();
  const [bm, am] = [norm(before.model), norm(after.model)];
  if (bm !== am) {
    const [bt, at] = [MODEL_TIER[bm], MODEL_TIER[am]];
    if (bt === undefined || at === undefined || at > bt) {
      return true;
    }
  }
  const [be, ae] = [AGENT_EFFORTS.indexOf(norm(before.effort)), AGENT_EFFORTS.indexOf(norm(after.effort))];
  return be !== ae && (be < 0 || ae < 0 || ae < be);
}

/** 모델 저장 값. 리뷰 칸(3.6.0)은 옛 화면·옛 구성 묶음에 없다. */
export type ModelsUpdate = Omit<AgentModels, 'reviewModel' | 'reviewEffort'> & Partial<Pick<AgentModels, 'reviewModel' | 'reviewEffort'>>;

/** 고를 수 있는 모델·노력(화면·구성 묶음이 검증에 쓴다). */
export const AGENT_MODELS: readonly string[] = ['fable', 'opus', 'sonnet', 'haiku'];
export const AGENT_EFFORTS: readonly string[] = ['low', 'medium', 'high'];

export function agentSettings(settings: Settings, config: AgentConfig): AgentSettings {
  let onReviewWeakened: ((what: string) => void) | null = null;
  const text = (key: string, fallback: string) => {
    const value = settings.get(key);
    return value === null || value.trim() === '' ? fallback : value.trim();
  };
  // 꺼짐으로 저장된 것만 끈다(값이 없거나 다른 글이면 켜짐)
  const on = (key: string) => (settings.get(key) ?? '').trim().toLowerCase() !== 'false';
  const models = (): AgentModels => {
    const devModel = text('agent_dev_model', config.model);
    const devEffort = text('agent_dev_effort', config.effort);
    // 테스트 모델의 초기값은 `.env` 의 개발 모델이다(화면에서 바꾼 개발 모델을 따라가지 않는다 — Java 판과 같다)
    const verifyModel = text('agent_verify_model', config.verifyModel ?? config.model);
    const verifyEffort = text('agent_verify_effort', config.verifyEffort);
    return {
      devModel,
      devEffort,
      designModel: text('agent_design_model', devModel),
      designEffort: text('agent_design_effort', devEffort),
      verifyModel,
      verifyEffort,
      // PR 리뷰 모델은 정하지 않았으면 테스트 모델을 따른다(3.6.0)
      reviewModel: text('agent_review_model', verifyModel),
      reviewEffort: text('agent_review_effort', verifyEffort),
    };
  };
  return {
    models,
    reviewOverride: () => {
      const model = text('agent_review_model', '');
      const effort = text('agent_review_effort', '');
      return { ...(model === '' ? {} : { reviewModel: model }), ...(effort === '' ? {} : { reviewEffort: effort }) };
    },
    subagents: () => on('agent_subagents'),
    teams: () => on('agent_teams'),
    setModels: (m) => {
      const before = models();
      settings.set('agent_design_model', m.designModel.trim());
      settings.set('agent_design_effort', m.designEffort.trim());
      settings.set('agent_dev_model', m.devModel.trim());
      settings.set('agent_dev_effort', m.devEffort.trim());
      settings.set('agent_verify_model', m.verifyModel.trim());
      settings.set('agent_verify_effort', m.verifyEffort.trim());
      if (m.reviewModel !== undefined) {
        settings.set('agent_review_model', m.reviewModel.trim());
      }
      if (m.reviewEffort !== undefined) {
        settings.set('agent_review_effort', m.reviewEffort.trim());
      }
      // 리뷰 칸을 주지 않아도 테스트 값을 바꾸면 리뷰의 실효값이 따라 바뀐다 — 실효값으로 견준다
      const after = models();
      const b = { model: before.reviewModel, effort: before.reviewEffort };
      const a = { model: after.reviewModel, effort: after.reviewEffort };
      if (reviewWeakened(b, a)) {
        onReviewWeakened?.(`PR 리뷰 모델 ${b.model}/${b.effort} → ${a.model}/${a.effort}`);
      }
    },
    setSubagents: (v) => settings.set('agent_subagents', String(v)),
    setTeams: (v) => settings.set('agent_teams', String(v)),
    setOnReviewWeakened: (fn) => {
      onReviewWeakened = fn;
    },
  };
}
