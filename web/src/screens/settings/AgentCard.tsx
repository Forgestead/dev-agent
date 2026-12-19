import type { AgentModels, AgentModelsInfo } from '@api/settings.ts';
import { useCallback, useEffect, useState } from 'react';

import { api } from '../../lib/api.ts';
import { Agent, Arrow } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';

/**
 * 에이전트 설정 카드: 단계별 모델·노력(기획·개발·테스트·리뷰 — 저장 버튼), 서브·팀 에이전트 허용(바로 저장).
 * 대상 프로젝트는 따로 「대상 프로젝트」 구획(`ProjectsCard.tsx`)에 있다.
 */
const STAGES: readonly { readonly key: 'design' | 'dev' | 'verify' | 'review'; readonly label: string; readonly sub: string }[] = [
  { key: 'design', label: '기획', sub: '분석·설계' },
  { key: 'dev', label: '개발', sub: '코드 수정' },
  { key: 'verify', label: '테스트', sub: '독립 리뷰어' },
  // PR 뒤 자동화의 리뷰(3.6.0) — 따로 정하지 않았으면 서버가 테스트 값을 싣는다
  { key: 'review', label: '리뷰', sub: 'PR 리뷰' },
];

/** 모델 줄 위의 한 줄 요약(지금 저장된 값). */
export function modelsHint(info: AgentModelsInfo): string {
  return (
    `기획 ${info.designModel}/${info.designEffort} · 개발 ${info.devModel}/${info.devEffort} · 테스트 ${info.verifyModel}/${info.verifyEffort}` +
    ` · 리뷰 ${info.reviewModel}/${info.reviewEffort} · 사용 불가 시 ${info.fallback || 'opus'} 대체`
  );
}

const pick = (d: AgentModelsInfo): AgentModels => ({
  designModel: d.designModel,
  designEffort: d.designEffort,
  devModel: d.devModel,
  devEffort: d.devEffort,
  verifyModel: d.verifyModel,
  verifyEffort: d.verifyEffort,
  reviewModel: d.reviewModel,
  reviewEffort: d.reviewEffort,
});

/** 저장할 때 보내는 값. 리뷰 두 칸은 뺄 수 있다(서버가 빠진 칸을 그대로 둔다). */
export type ModelsToSave = Omit<AgentModels, 'reviewModel' | 'reviewEffort'> & Partial<Pick<AgentModels, 'reviewModel' | 'reviewEffort'>>;

/**
 * 저장할 값: 리뷰 모델·노력은 **불러온 값과 다르게 골랐을 때만** 싣는다. 서버가 주는 리뷰 값은 정한 적이 없으면 테스트 값을 따라간
 * 것인데, 그것을 그대로 되보내면 그 순간의 테스트 값으로 굳어 그 뒤로는 테스트 모델을 따라가지 않는다(PR #31 리뷰 U1).
 */
export function modelsToSave(edit: AgentModels, loaded: AgentModels): ModelsToSave {
  const { reviewModel, reviewEffort, ...rest } = edit;
  return {
    ...rest,
    ...(reviewModel === loaded.reviewModel ? {} : { reviewModel }),
    ...(reviewEffort === loaded.reviewEffort ? {} : { reviewEffort }),
  };
}

export function AgentCard({ reload }: { readonly reload: number }) {
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Agent />
        </span>
        에이전트 설정
        <span className="sp" />
        <a className="more" href="/agent">
          대시보드 열기 <Arrow />
        </a>
      </h2>
      <Models reload={reload} />
    </section>
  );
}

function Models({ reload }: { readonly reload: number }) {
  const [info, setInfo] = useState<AgentModelsInfo | null>(null);
  const [edit, setEdit] = useState<AgentModels | null>(null);
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    let d: AgentModelsInfo;
    try {
      d = await api.agentModels();
    } catch {
      return;
    }
    setInfo(d);
    setEdit(pick(d));
  }, []);
  useEffect(() => {
    void load();
  }, [load, reload]);

  const save = async () => {
    if (edit === null || info === null) {
      return;
    }
    setSaving(true);
    try {
      const r = await api.saveAgentModels(modelsToSave(edit, info));
      toast(r.result, /저장했습니다/.test(r.result) ? 'ok' : 'err');
    } catch {
      toast('저장 실패', 'err');
    }
    setSaving(false);
    void load();
  };
  const toggle = async (which: 'subagents' | 'teams', on: boolean) => {
    try {
      const r = which === 'subagents' ? await api.setSubagents(on) : await api.setTeams(on);
      toast(r.result, on ? 'warn' : 'ok');
    } catch {
      toast('저장 실패', 'err');
    }
    // 편집 중인 모델 선택은 두고 켜짐 상태만 다시 읽는다
    try {
      const d = await api.agentModels();
      setInfo(d);
    } catch {
      // 다음 조회에서
    }
  };

  const hint = info === null ? '' : modelsHint(info);
  return (
    <>
      <div className="sec" style={{ margin: '2px 0 6px' }}>
        <span>모델</span>
        <span className="hint" id="modelHint">
          {hint}
        </span>
      </div>
      <div className="models">
        {STAGES.map((s) => {
          const mk = `${s.key}Model` as const;
          const ek = `${s.key}Effort` as const;
          return (
            <div key={s.key} className="mrow">
              <span className="ml">
                {s.label} <small>{s.sub}</small>
              </span>
              <select
                className="in sel"
                id={mk}
                value={edit?.[mk] ?? ''}
                onChange={(e) => edit !== null && setEdit({ ...edit, [mk]: e.target.value })}
              >
                {(info?.models ?? []).map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
              <select
                className="in sel"
                id={ek}
                value={edit?.[ek] ?? ''}
                onChange={(e) => edit !== null && setEdit({ ...edit, [ek]: e.target.value })}
              >
                {(info?.efforts ?? []).map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          );
        })}
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <label
            className="hint"
            style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            title="켜면 Claude 가 서브 에이전트(Agent/Task)를 병렬로 띄울 수 있습니다. 빠르지만 토큰을 몇 배로 씁니다. 끄면 도구를 금지."
          >
            <input
              type="checkbox"
              id="subagentsChk"
              checked={info?.subagents ?? false}
              onChange={(e) => void toggle('subagents', e.target.checked)}
            />{' '}
            서브 에이전트 허용 <small>(토큰 多)</small>
          </label>
          <label
            className="hint"
            style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            title="Claude Code 실험 기능(CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS). 켜면 팀원 세션을 만들어 메시지로 협업할 수 있습니다(토큰 급증). 끄면 자식 프로세스에서 플래그를 0 으로 덮고 팀 메시지 도구를 금지. 서브 에이전트와 별개."
          >
            <input type="checkbox" id="teamsChk" checked={info?.teams ?? false} onChange={(e) => void toggle('teams', e.target.checked)} />{' '}
            팀 에이전트 허용 <small>(토큰 多)</small>
          </label>
          <button type="button" className="btn" id="modelSaveBtn" disabled={saving || edit === null} onClick={() => void save()}>
            저장
          </button>
        </div>
      </div>
    </>
  );
}
