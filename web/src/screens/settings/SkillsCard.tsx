import type { SkillList, SkillView } from '@api/settings.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { Book } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';

/**
 * 스킬 카드: 에이전트·리서치·작업 공간·플랫폼 관리 세션의 시스템 프롬프트에 싣는 재사용 지침. 등록·수정·삭제, 기본 스킬 다시 넣기.
 * 단계 「PR 리뷰 규칙」(review, 3.6.0)은 고른 스킬만 — PR 리뷰의 맞춤 규칙으로 쓰인다(전 단계에 들지 않는다).
 * 본문 1,500자 이하는 프롬프트에 그대로, 넘으면 파일 참조로 실린다(서버 `skill/`).
 */
export const STAGE_NAMES: Readonly<Record<string, string>> = {
  analyze: '분석·설계',
  fix: '코드 수정',
  verify: '검증',
  research: '리서치',
  maintain: '플랫폼 관리',
  workspace: '작업 공간',
  review: 'PR 리뷰 규칙',
};
/**
 * 「전 단계」에 들지 않는 단계: PR 리뷰 규칙(3.6.0)은 **고른 스킬만** 적용된다 — 단계를 모두 끈(전 단계) 스킬은 리뷰 규칙이 아니다
 * (일반 지침이 리뷰어의 규칙이 되지 않게. 서버도 빈 값을 이 단계를 뺀 나머지로 푼다).
 */
const PICK_ONLY: ReadonlySet<string> = new Set(['review']);
const INLINE_MAX = 1500;

/** 「전 단계」로 풀리는 단계(고른 스킬만 적용되는 단계를 뺀 것). */
export const generalStages = (all: readonly string[]): string[] => all.filter((k) => !PICK_ONLY.has(k));

/**
 * 스킬의 단계 이름표: 일반 단계를 모두 가졌으면 「전 단계」 하나로 줄이고, 고른 스킬만 적용되는 단계(PR 리뷰 규칙)는 따로 단다.
 * `all` 은 서버가 아는 단계 전부(`SkillList.stages`).
 */
export function stageBadges(
  skill: readonly string[],
  all: readonly string[],
): { readonly everywhere: boolean; readonly keys: readonly string[] } {
  const general = generalStages(all);
  const everywhere = general.length > 0 && general.every((k) => skill.includes(k));
  return { everywhere, keys: everywhere ? skill.filter((k) => PICK_ONLY.has(k)) : [...skill] };
}

/**
 * 고치기 폼의 체크 상자: 스킬이 가진 단계를 그대로 켠다 — 「전 단계」 스킬도 일반 단계를 모두 켠 채 연다.
 * 모두 끈 채 열면(3.6.0 전의 모양) 「PR 리뷰 규칙」 한 칸만 켜고 저장했을 때 `stages=review` 가 되어 그 스킬이
 * 다른 단계에서 조용히 빠진다(리뷰 규칙으로 「더하려던」 것이 「리뷰 전용으로 바꾸기」가 된다 — PR #31 리뷰 U2).
 * 모두 끄고 저장하면 지금처럼 전 단계다(서버가 일반 단계 전부로 푼다).
 */
export function formStages(skill: readonly string[]): string[] {
  return [...skill];
}

interface Form {
  readonly editing: boolean;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  /** 고른 단계(비면 전 단계) */
  readonly stages: readonly string[];
  readonly enabled: boolean;
}

export function SkillsCard({ reload }: { readonly reload: number }) {
  const [data, setData] = useState<SkillList | null | 'failed'>(null);
  const [form, setForm] = useState<Form | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const focusNext = useRef<{ readonly current: HTMLElement | null } | null>(null);
  // 폼을 연 직후 같은 흐름에서 초점을 준다(다음 그리기 틀로 미루면 그 사이 시작한 다른 칸의 입력이 이 칸으로 간다 — e2e 실측)
  useLayoutEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    target?.current?.focus();
  });
  const load = useCallback(async () => {
    try {
      setData(await api.skills.list());
    } catch {
      setData('failed');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, reload]);

  const stages = data !== null && data !== 'failed' ? data.stages : Object.keys(STAGE_NAMES);
  const edit = (x: SkillView | null) => {
    setForm({
      editing: x !== null,
      name: x?.name ?? '',
      description: x?.description ?? '',
      body: x?.body ?? '',
      stages: x === null ? [] : formStages(x.stages),
      enabled: x?.enabled !== false,
    });
    focusNext.current = x === null ? nameRef : bodyRef;
  };
  const save = async () => {
    if (form === null) {
      return;
    }
    try {
      const r = await api.skills.save({
        name: form.name.trim(),
        description: form.description,
        body: form.body,
        stages: form.stages.join(','),
        enabled: form.enabled,
      });
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        setForm(null);
        void load();
      }
    } catch {
      toast('저장 실패', 'err');
    }
  };
  const defaults = async () => {
    try {
      const r = await api.skills.defaults();
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch {
      toast('기본 스킬 넣기 실패', 'err');
    }
    void load();
  };
  const remove = async (name: string) => {
    if (!confirm(`스킬 '${name}' 를 삭제할까요?`)) {
      return;
    }
    try {
      const r = await api.skills.remove(name);
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch {
      toast('삭제 실패', 'err');
    }
    void load();
  };

  const chars = form?.body.length ?? 0;
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Book />
        </span>
        스킬
        <span className="sp" />
        <button
          type="button"
          className="btn sm"
          title="지워서 없는 기본 스킬만 다시 넣습니다. 있는 스킬은 그대로 둡니다."
          onClick={() => void defaults()}
        >
          기본 스킬 다시 넣기
        </button>
        <button type="button" className="btn sm" onClick={() => edit(null)}>
          + 스킬 추가
        </button>
      </h2>
      <div className="crud" id="skillList">
        {data === null ? (
          <div className="hint">불러오는 중…</div>
        ) : data === 'failed' ? (
          <div className="hint">조회 실패</div>
        ) : data.skills.length === 0 ? (
          <div className="hint">
            등록된 스킬이 없습니다. 팀 코딩 규칙, 커밋 규칙, 조사 문서 양식 같은 반복 지침을 올려 두면 에이전트가 따릅니다.
          </div>
        ) : (
          data.skills.map((x) => {
            const b = stageBadges(x.stages, stages);
            return (
              <div key={x.name} className={`it ${x.enabled ? '' : 'off'}`}>
                <div className="r1">
                  <b>{x.name}</b>
                  {b.everywhere ? <span className="badge gray">전 단계</span> : null}
                  {b.keys.map((k) => (
                    <span key={k} className="badge info">
                      {STAGE_NAMES[k] ?? k}
                    </span>
                  ))}
                  {x.enabled ? null : <span className="badge gray">사용 안 함</span>}
                  <span className="hint">
                    {x.chars.toLocaleString()}자{x.chars > INLINE_MAX ? ' · 파일 참조' : ''}
                  </span>
                  <span style={{ flex: 1 }} />
                  <button type="button" className="btn sm" onClick={() => edit(x)}>
                    수정
                  </button>
                  <button type="button" className="btn sm danger" onClick={() => void remove(x.name)}>
                    삭제
                  </button>
                </div>
                <div className="d">{x.description}</div>
              </div>
            );
          })
        )}
      </div>
      <div className={`frm${form !== null ? ' open' : ''}`} id="skillForm">
        <div>
          <label className="l" htmlFor="sfName">
            이름
          </label>
          <input
            className="in"
            id="sfName"
            ref={nameRef}
            placeholder="commit-convention"
            autoComplete="off"
            disabled={form?.editing === true}
            value={form?.name ?? ''}
            onChange={(e) => form !== null && setForm({ ...form, name: e.target.value })}
          />
        </div>
        <div>
          <label className="l" htmlFor="sfDesc">
            설명 (언제 쓰는 지침인지 한 줄 — 에이전트가 이 문장을 보고 적용 여부를 정합니다)
          </label>
          <input
            className="in"
            id="sfDesc"
            placeholder="Java 서비스 코드를 수정할 때"
            autoComplete="off"
            value={form?.description ?? ''}
            onChange={(e) => form !== null && setForm({ ...form, description: e.target.value })}
          />
        </div>
        <div>
          <span className="l">
            적용 단계 (모두 끄면 전 단계 — 작업 공간·플랫폼 관리 세션 포함
            {stages.includes('review') ? '. 「PR 리뷰 규칙」은 전 단계에 들지 않고, 켠 스킬만 PR 리뷰의 맞춤 규칙이 됩니다' : ''})
          </span>
          <div className="chk" id="sfStages">
            {stages.map((k) => (
              <label key={k}>
                <input
                  type="checkbox"
                  value={k}
                  checked={form?.stages.includes(k) ?? false}
                  onChange={(e) =>
                    form !== null &&
                    setForm({
                      ...form,
                      stages: e.target.checked
                        ? [...form.stages, k].filter((v, i, a) => a.indexOf(v) === i)
                        : form.stages.filter((v) => v !== k),
                    })
                  }
                />{' '}
                {STAGE_NAMES[k] ?? k}
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className="l" htmlFor="sfBody">
            본문 (지침. 1,500자 이하는 프롬프트에 그대로, 넘으면 필요할 때 파일을 읽게 합니다)
          </label>
          <textarea
            className="in body"
            id="sfBody"
            ref={bodyRef}
            placeholder={'- 트랜잭션 경계는 서비스 메서드에 둔다\n- 로그는 한국어, 식별자는 영어\n- …'}
            value={form?.body ?? ''}
            onChange={(e) => form !== null && setForm({ ...form, body: e.target.value })}
          />
        </div>
        <div className="acts">
          <label className="hint" style={{ display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              id="sfEnabled"
              checked={form?.enabled ?? true}
              onChange={(e) => form !== null && setForm({ ...form, enabled: e.target.checked })}
            />{' '}
            사용
          </label>
          <span className="hint" id="sfChars">
            {chars.toLocaleString()}자{chars > INLINE_MAX ? ' · 길어서 파일 참조로 실립니다' : ''}
          </span>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn sm" onClick={() => setForm(null)}>
            취소
          </button>
          <button type="button" className="btn sm primary" onClick={() => void save()}>
            저장
          </button>
        </div>
      </div>
      <div className="hint" style={{ marginTop: 8 }}>
        스킬은 이슈 에이전트·리서치·작업 공간·플랫폼 관리 세션의 시스템 프롬프트에 실리는 재사용 지침입니다(작업 공간은 등록 창에서 따로
        고를 수도 있습니다). 저장하면 다음 실행부터 반영됩니다(재시작 불필요). 처음에 들어 있는 기본 스킬(<code>regression-test</code>,{' '}
        <code>new-dependency</code>)도 팀 기준에 맞게 고치거나 꺼도 됩니다.
        {stages.includes('review')
          ? ' 「PR 리뷰 규칙」 단계를 켠 스킬은 프롬프트에 실리는 지침이 아니라, PR 뒤 자동화의 리뷰가 그 본문에 비추어 PR 의 변경을 한 번 더 보는 맞춤 규칙입니다(여럿이면 이어 붙여 6,000자까지).'
          : ''}
      </div>
    </section>
  );
}
