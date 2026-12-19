import type { IssueAutomationStats, IssueAutomationView } from '@api/settings.ts';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { toast } from '../../ui/toast.tsx';
import {
  AUTO_MERGE_MODES,
  AUTO_MERGE_RANGES,
  autoMergeModeNote,
  autoMergeOnConfirm,
  pausedList,
  pausedRow,
  rangeValue,
  resumeConfirm,
  RISK_GUIDE,
  type StatsView,
  statsView,
} from './auto-merge.ts';

/** 통계의 기간(일) */
const STATS_DAYS = 30;

type NumKey = keyof typeof AUTO_MERGE_RANGES;
type Fields = { readonly [K in NumKey]: string } & { readonly riskPaths: string };

const numText = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** 서버 값을 입력칸의 글로(빠진 칸은 빈 글 — 옛 서버·가짜 응답에도 내려가지 않게) */
function fieldsOf(info: IssueAutomationView): Fields {
  return {
    mergeDailyCap: numText(info.mergeDailyCap),
    maxDiffLines: numText(info.maxDiffLines),
    maxDiffFiles: numText(info.maxDiffFiles),
    riskPaths: typeof info.riskPaths === 'string' ? info.riskPaths : '',
  };
}

/**
 * 「이슈 자동화」 구획의 「자동 병합」 절(3.7.0): 모드(끔·관찰·켬 — 고르면 바로 저장, 켬은 확인 창), 숫자 셋(하루 상한·줄 수·파일 수 —
 * 「숫자 저장」, 바뀐 것만), 위험 경로(고정 목록은 접어서 읽기 전용, 사용자 줄은 「위험 경로 저장」 — 거부되면 입력을 두고 답을 보인다),
 * 「예상하지 못한 병합」으로 멈춘 저장소와 「다시 켜기」, 통계(펼칠 때만 읽는다).
 * 입력칸은 고치지 않았을 때만 서버 값으로 채운다(다른 칸을 저장한 뒤의 조회가 쓰던 글을 지우지 않게) — 저장에 성공한 칸은 서버 값으로.
 * 저장은 부모의 `act`(바쁨 표시·앞서 나간 조회 버리기·저장 뒤 다시 읽기)로 한다. 서버의 글(까닭·답)은 글 노드로만 그린다.
 */
export function AutoMergeSection({
  info,
  busy,
  act,
}: {
  readonly info: IssueAutomationView | null;
  readonly busy: boolean;
  readonly act: (fn: () => Promise<void>) => Promise<void>;
}) {
  const [fields, setFields] = useState<Fields>({ mergeDailyCap: '', maxDiffLines: '', maxDiffFiles: '', riskPaths: '' });
  /** 위험 경로 저장이 거부된 답(몇 번째 줄인지) — 다음 저장까지 둔다 */
  const [riskErr, setRiskErr] = useState<string | null>(null);
  /** 입력칸에 마지막으로 채운 서버 값 */
  const filled = useRef<Fields | null>(null);
  /** 다음 조회로 덮어쓸 칸(저장에 성공한 칸) */
  const force = useRef<{ nums: boolean; risk: boolean }>({ nums: false, risk: false });
  const [stats, setStats] = useState<StatsView | null>(null);
  const [statsState, setStatsState] = useState<'idle' | 'loading' | 'error'>('idle');
  const statsSeq = useRef(0);

  useEffect(() => {
    if (info === null) {
      return;
    }
    const prev = filled.current;
    const next = fieldsOf(info);
    filled.current = next;
    const f = force.current;
    force.current = { nums: false, risk: false };
    setFields((cur) => {
      const keep = (k: keyof Fields, forced: boolean) => (forced || prev === null || cur[k] === prev[k] ? next[k] : cur[k]);
      return {
        mergeDailyCap: keep('mergeDailyCap', f.nums),
        maxDiffLines: keep('maxDiffLines', f.nums),
        maxDiffFiles: keep('maxDiffFiles', f.nums),
        riskPaths: keep('riskPaths', f.risk),
      };
    });
  }, [info]);

  const set = (k: keyof Fields, v: string) => setFields((cur) => ({ ...cur, [k]: v }));
  const off = info === null || busy;
  const mode = info?.autoMerge ?? 'observe';
  const paused = pausedList(info);
  const builtin = Array.isArray(info?.riskPathsBuiltin) ? info.riskPathsBuiltin : [];

  /** 모드: 고르면 바로 저장. 켬은 확인 창을 거친다(취소하면 선택 상자가 지금 값으로 돌아간다 — 서버 값을 따르는 칸이다). */
  const setMode = (value: string) => {
    const next = AUTO_MERGE_MODES.find((x) => x.value === value)?.value;
    if (off || next === undefined || next === info.autoMerge) {
      return;
    }
    if (next === 'on' && !confirm(autoMergeOnConfirm(paused))) {
      return;
    }
    void act(async () => {
      const r = await api.setAutoMerge(next);
      // 켬은 봇이 사람 확인 없이 병합한다 — 눈에 띄게
      toast(r.result, !r.ok ? 'err' : next === 'on' ? 'warn' : 'ok');
    });
  };

  /** 숫자 셋: 바뀐 것만 보낸다. 범위 밖이면 보내지 않고 알린다(입력은 그대로 — 고쳐서 다시). */
  const saveNums = () => {
    if (off) {
      return;
    }
    const values: [NumKey, number][] = [];
    for (const k of Object.keys(AUTO_MERGE_RANGES) as NumKey[]) {
      const r = AUTO_MERGE_RANGES[k];
      const v = rangeValue(fields[k], r.min, r.max);
      if (v === null) {
        toast(r.err, 'err');
        return;
      }
      if (v !== info[k]) {
        values.push([k, v]);
      }
    }
    if (values.length === 0) {
      toast('바뀐 숫자가 없습니다.');
      return;
    }
    void act(async () => {
      for (const [which, value] of values) {
        const r = await api.setIssueAutomationValue(which, value);
        toast(r.result, r.ok ? 'ok' : 'err');
      }
      force.current.nums = true;
    });
  };

  const onNumKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      saveNums();
    }
  };

  /** 위험 경로: 글 전체를 보낸다. 거부되면 입력을 두고 답(몇 번째 줄인지)을 아래에 보인다. */
  const saveRisk = () => {
    if (off) {
      return;
    }
    const text = fields.riskPaths;
    if (text === info.riskPaths) {
      toast('바뀐 위험 경로가 없습니다.');
      return;
    }
    void act(async () => {
      const r = await api.setRiskPaths(text);
      if (r.ok) {
        setRiskErr(null);
        force.current.risk = true;
      } else {
        setRiskErr(r.result);
      }
      toast(r.result, r.ok ? 'ok' : 'err');
    });
  };

  const resume = (p: IssueAutomationView['mergePaused'][number]) => {
    if (off || !confirm(resumeConfirm(p))) {
      return;
    }
    void act(async () => {
      const r = await api.resumeMerge(p.project);
      toast(r.result, r.ok ? 'warn' : 'err');
    });
  };

  /** 통계는 펼칠 때만(펼칠 때마다) 읽는다 — 늦게 온 옛 응답은 버린다 */
  const loadStats = async () => {
    const my = ++statsSeq.current;
    setStatsState('loading');
    try {
      const st: IssueAutomationStats = await api.issueAutomationStats(STATS_DAYS);
      if (my === statsSeq.current) {
        setStats(statsView(st));
        setStatsState('idle');
      }
    } catch {
      if (my === statsSeq.current) {
        setStatsState('error');
      }
    }
  };

  return (
    <div className="amSec" id="autoMergeSec">
      <h3 className="autoSub">자동 병합</h3>
      {info?.autoMergeNote ? (
        <div className="hint autoNote" id="autoMergeNote">
          {info.autoMergeNote}
        </div>
      ) : null}
      <div className="hint">
        CI·리뷰를 통과한 PR 을 병합 관문(대상 · 같은 변경 · CI · 리뷰 · 위험 규칙 · 병합 가능 상태 · 브레이크)에 비춰 봅니다. 기본은 관찰 —
        병합하지 않고 「자동이었다면」만 남깁니다. 이 설정은 화면에서만 바꾸고 구성 묶음에 싣지 않습니다.
      </div>
      <div className="autoNums">
        <label htmlFor="amMode">자동 병합</label>
        <select id="amMode" className="in sel" value={mode} disabled={off} onChange={(e) => setMode(e.target.value)}>
          {AUTO_MERGE_MODES.map((x) => (
            <option key={x.value} value={x.value}>
              {x.label}
            </option>
          ))}
        </select>
        <span className="hint">고르면 바로 저장 · 켬은 확인을 거칩니다</span>
        <label htmlFor="amDailyCap">하루 자동 병합 상한</label>
        <input
          id="amDailyCap"
          className="in"
          inputMode="numeric"
          autoComplete="off"
          value={fields.mergeDailyCap}
          disabled={off}
          onChange={(e) => set('mergeDailyCap', e.target.value)}
          onKeyDown={onNumKey}
        />
        <span className="hint">건(0~100) · 이 PC 시간대의 자정부터 · 0 이면 자동 병합하지 않음</span>
        <label htmlFor="amMaxLines">변경 줄 수 상한</label>
        <input
          id="amMaxLines"
          className="in"
          inputMode="numeric"
          autoComplete="off"
          value={fields.maxDiffLines}
          disabled={off}
          onChange={(e) => set('maxDiffLines', e.target.value)}
          onKeyDown={onNumKey}
        />
        <span className="hint">줄(1~20000) · 더한 줄 + 지운 줄 · 넘으면 사람에게</span>
        <label htmlFor="amMaxFiles">변경 파일 수 상한</label>
        <input
          id="amMaxFiles"
          className="in"
          inputMode="numeric"
          autoComplete="off"
          value={fields.maxDiffFiles}
          disabled={off}
          onChange={(e) => set('maxDiffFiles', e.target.value)}
          onKeyDown={onNumKey}
        />
        <span className="hint">개(1~500) · 넘으면 사람에게</span>
      </div>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" id="amNumSave" disabled={off} onClick={saveNums}>
          숫자 저장
        </button>
      </div>
      <div className="hint" id="amModeNote">
        자동 병합 {autoMergeModeNote(mode)}
      </div>

      <div className="amBlock" id="amRisk">
        <label className="amLbl" htmlFor="amRiskPaths">
          위험 경로
        </label>
        <div className="hint">
          이 경로를 바꾼 PR 은 자동 병합하지 않고 사람에게 넘깁니다. 아래 고정 목록에 더할 줄을 적으세요 — {RISK_GUIDE}
        </div>
        <details className="amBuiltin" id="amRiskBuiltin">
          <summary>고정 목록 {builtin.length}줄 — 지울 수 없음</summary>
          <pre>{builtin.join('\n')}</pre>
        </details>
        <textarea
          id="amRiskPaths"
          className="in"
          rows={5}
          spellCheck={false}
          autoComplete="off"
          value={fields.riskPaths}
          disabled={off}
          placeholder={'예:\n/deploy/\nsecrets/\n*.pem'}
          onChange={(e) => set('riskPaths', e.target.value)}
        />
        {riskErr !== null ? (
          <div className="amErr" id="amRiskErr">
            {riskErr}
          </div>
        ) : null}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" id="amRiskSave" disabled={off} onClick={saveRisk}>
            위험 경로 저장
          </button>
        </div>
      </div>

      <div className="amBlock" id="amPaused">
        <div className="amLbl">자동 병합을 멈춘 저장소</div>
        {paused.length === 0 ? (
          <div className="hint" id="amPausedNone">
            없음 — 봇이 부르지 않았는데 PR 이 병합되면(예상하지 못한 병합) 그 저장소의 자동 병합을 멈추고 여기에 보입니다.
          </div>
        ) : (
          paused.map((p) => {
            const row = pausedRow(p);
            return (
              <div className="amPz" key={row.project} data-project={row.project}>
                <div className="amPzHead">
                  <b>{row.project}</b>
                  <span className="hint">{row.at}</span>
                  <span className="sp" />
                  <button type="button" className="btn sm" disabled={off} onClick={() => resume(p)}>
                    다시 켜기
                  </button>
                </div>
                <div className="amWhy">{row.reason}</div>
              </div>
            );
          })
        )}
      </div>

      <details
        className="amStats"
        id="amStats"
        onToggle={(e) => {
          if (e.currentTarget.open) {
            void loadStats();
          }
        }}
      >
        <summary>통계(최근 {STATS_DAYS}일) — 펼치면 읽습니다</summary>
        {statsState === 'loading' && stats === null ? <div className="hint">읽는 중…</div> : null}
        {statsState === 'error' ? (
          <div className="amErr" id="amStatsErr">
            통계를 읽지 못했습니다 — 접었다 다시 펼쳐 보세요.
          </div>
        ) : null}
        {stats !== null ? <Stats v={stats} /> : null}
      </details>
    </div>
  );
}

/** 통계 표 — 병합 대기 까닭은 서버의 글(GitHub 의 문구가 들어 있을 수 있다)이라 글 노드로만. */
function Stats({ v }: { readonly v: StatsView }) {
  return (
    <div className="amStatsBody" id="amStatsBody">
      <div className="amLbl" id="amStatsTitle">
        {v.title}
      </div>
      <table className="amStatsTbl">
        <tbody>
          {v.rows.map((r) => (
            <tr key={r.key} data-key={r.key}>
              <th>{r.label}</th>
              <td>{r.value}</td>
            </tr>
          ))}
          <tr data-key="waiting">
            <th>병합 대기 까닭</th>
            <td>
              {v.waiting.length === 0 ? (
                '지금 병합 대기 없음'
              ) : (
                <ul className="amWaiting">
                  {v.waiting.map((w, i) => (
                    <li key={`${i}:${w.reason}`}>
                      <span className="amWhy">{w.reason || '(까닭 없음)'}</span> <b>{w.count}</b>
                    </li>
                  ))}
                </ul>
              )}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
