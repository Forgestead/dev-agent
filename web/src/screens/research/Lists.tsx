import type { ResearchOverview, ResearchThreadRow, RoutineView } from '@api/lists.ts';
import { useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { ago, fmt } from '../../lib/format.ts';
import { KEYS, readText, writeText } from '../../lib/storage.ts';
import { toast } from '../../ui/toast.tsx';
import { daysLabel, shortEntry, STATE_CLS, STATE_KO, VERIFY } from './view.ts';

/** 왼쪽 목록: 루틴(예약 질의 — 접을 수 있다)과 스레드. */

const FOLD_ROUTINES = `${KEYS.researchFoldPrefix}routines`;

export function RoutineList({
  routines,
  onEdit,
  onOpenJob,
  reload,
  onRan,
}: {
  readonly routines: readonly RoutineView[];
  /** 이름을 누르면 위 폼에 불러와 고친다 */
  readonly onEdit: (r: RoutineView) => void;
  /** 마지막 실행 결과 스레드 열기 */
  readonly onOpenJob: (id: number) => void;
  readonly reload: () => void;
  /** 지금 실행으로 접수된 질의 */
  readonly onRan: (jobId: number) => Promise<void>;
}) {
  const [open, setOpen] = useState(() => readText(FOLD_ROUTINES) !== '0');
  const toggle = () => {
    writeText(FOLD_ROUTINES, open ? '0' : '1');
    setOpen(!open);
  };
  const post = async <T extends { readonly ok: boolean; readonly result: string }>(call: () => Promise<T>): Promise<T | null> => {
    try {
      const r = await call();
      toast(r.result, r.ok ? 'ok' : 'err');
      return r;
    } catch (e) {
      toast(`요청 실패: ${errorText(e)}`, 'err');
      return null;
    }
  };
  /** 실행을 부탁한 루틴(연타로 두 번 돌지 않게 — 실행마다 새 리서치가 생긴다) */
  const [running, setRunning] = useState<ReadonlySet<number>>(new Set());
  const run = async (id: number) => {
    if (running.has(id)) {
      return;
    }
    setRunning((prev) => new Set(prev).add(id));
    try {
      const r = await post(() => api.routines.run(id));
      if (r?.ok) {
        await onRan(r.jobId);
        reload();
      }
    } finally {
      setRunning((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const enable = async (r: RoutineView, on: boolean) => {
    await post(() =>
      api.routines.save({
        id: r.id,
        name: r.name,
        question: r.question,
        projects: r.projects.join(','),
        runAt: r.runAt,
        days: r.days.join(','),
        model: r.model ?? '',
        effort: r.effort ?? '',
        ...(r.verify === null ? {} : { verify: r.verify }),
        notify: r.notify,
        enabled: on,
      }),
    );
    reload();
  };
  const remove = async (r: RoutineView) => {
    if (!confirm(`루틴 '${r.name}' 을 삭제할까요? 이미 실행된 결과는 남습니다.`)) {
      return;
    }
    await post(() => api.routines.remove(r.id));
    reload();
  };

  return (
    <>
      <div
        className={`sec fold ${open ? '' : 'shut'}`}
        id="rsec"
        style={routines.length > 0 ? undefined : { display: 'none' }}
        onClick={toggle}
        title="접기/펴기"
      >
        <span>
          루틴
          <span className="n" id="rcount">
            {routines.length}
          </span>
        </span>
        <span className="chev">▾</span>
      </div>
      <div className={`rlist ${open ? '' : 'shut'}`} id="rlist">
        {routines.map((r) => (
          <div key={r.id} className={`ritem ${r.enabled ? '' : 'off'}`}>
            <div className="ri" onClick={() => onEdit(r)} title={r.question}>
              <div className="rn">{r.name}</div>
              <div className="rs">
                {daysLabel(r.days)} {r.runAt} · {r.projects.map(shortEntry).join(' + ')}
                {r.enabled ? (r.nextRunAt ? ` · 다음 ${fmt(r.nextRunAt)}` : '') : ' · 꺼짐'}
              </div>
            </div>
            {r.lastJobId !== null ? (
              <button
                type="button"
                onClick={() => onOpenJob(r.lastJobId ?? 0)}
                title={`마지막 실행 결과 #${r.lastJobId}${r.lastRunAt ? ` · ${ago(r.lastRunAt)}` : ''}`}
              >
                ↗
              </button>
            ) : null}
            <button type="button" disabled={running.has(r.id)} onClick={() => void run(r.id)} title="지금 한 번 실행">
              ▶
            </button>
            <button type="button" onClick={() => void enable(r, !r.enabled)} title={r.enabled ? '끄기' : '켜기'}>
              {r.enabled ? '⏸' : '⏵'}
            </button>
            <button type="button" onClick={() => void remove(r)} title="삭제">
              ✕
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

export function ThreadList({
  overview,
  selected,
  onSelect,
}: {
  /** 아직 받지 못했으면 null(자리 표시) */
  readonly overview: ResearchOverview | null;
  readonly selected: number | null;
  readonly onSelect: (id: number) => void;
}) {
  const threads = overview?.threads ?? [];
  return (
    <>
      <div className="sec">
        <span>
          스레드
          <span className="n" id="tcount">
            {threads.length}
          </span>
        </span>
      </div>
      <div className="tlist" id="tlist">
        {overview === null ? (
          <>
            <div className="skel" />
            <div className="skel" style={{ width: '70%' }} />
            <div className="skel" style={{ width: '85%' }} />
          </>
        ) : threads.length === 0 ? (
          <div className="md-empty">
            아직 스레드가 없습니다.
            <br />
            왼쪽 위에서 첫 질문을 올려 보세요.
          </div>
        ) : (
          threads.map((t) => <ThreadItem key={t.id} t={t} running={overview.running} selected={t.id === selected} onSelect={onSelect} />)
        )}
      </div>
    </>
  );
}

function ThreadItem({
  t,
  running,
  selected,
  onSelect,
}: {
  readonly t: ResearchThreadRow;
  readonly running: ResearchOverview['running'];
  readonly selected: boolean;
  readonly onSelect: (id: number) => void;
}) {
  const mine = running !== undefined && running.rootId === t.id;
  const v = t.verifyState ? VERIFY[t.verifyState] : undefined;
  return (
    <div className={`titem st-${STATE_CLS[t.state] ?? 'info'} ${selected ? 'sel' : ''}`} onClick={() => onSelect(t.id)}>
      <div className="r1">
        <span className="pr">
          {mine ? <i className={`runmini m-${running.model}`} title={`${running.model} 실행 중`} /> : null}
          {t.projects.map(shortEntry).join(' + ')} <b>#{t.id}</b>
        </span>
        <span className={`badge ${STATE_CLS[t.state] ?? 'gray'}`}>{STATE_KO[t.state] ?? t.state}</span>
      </div>
      <div className="q" title={t.question}>
        {t.question}
      </div>
      <div className="r3">
        <span>{ago(t.updatedAt)}</span>
        <span className={`m-${t.model ?? ''}`}>{t.model ?? ''}</span>
        {t.kind === 'issue' ? <span>이슈 초안</span> : null}
        {t.followups ? <span>후속 {t.followups}</span> : null}
        {v !== undefined ? <span title={v[2]}>{v[1]}</span> : null}
        {t.requester === 'messenger' ? <span>메신저</span> : t.requester === 'routine' ? <span>루틴</span> : null}
      </div>
    </div>
  );
}
