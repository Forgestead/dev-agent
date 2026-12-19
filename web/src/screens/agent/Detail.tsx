import type { AgentOverview, IssueSessionView, PrReviewView, RunningInfo } from '@api/agent.ts';
import type { IssueEventView } from '@api/common.ts';
import { type CSSProperties, type KeyboardEvent, useMemo, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { useNow } from '../../lib/awake.tsx';
import { fmt, stateClass } from '../../lib/format.ts';
import { Branch, Check, Ext, Info, Refresh, Send, Terminal, Warn, X } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { ActivityLog } from '../research/ActivityLog.tsx';
import { type LogFilter, logVisible } from '../research/view.ts';
import { DiffPane } from './Diff.tsx';
import { mdCached, verifyMdCached } from './md.ts';
import { PrPane } from './PrPane.tsx';
import { Subagents, Timeline } from './Timeline.tsx';
import {
  abortConfirm,
  actionView,
  branchUrl,
  FONT_SCALES,
  HIDDEN_TL,
  httpUrl,
  ICON,
  isActive,
  mergeCardView,
  mergeConfirm,
  replyDelivered,
  riderView,
  type SessionData,
  sha7,
  stateName,
  statsOf,
  stepsView,
  subagentList,
} from './view.ts';

/**
 * 오른쪽 본문: 고른 세션의 머리(프로젝트·상태·제목·링크·합계) · 진행 단계(스테퍼 + 모델 아바타) · 확인 카드(진행·피드백·중단) ·
 * 탭(활동 로그·설계안·변경 요약·검증·PR(CI·리뷰 기록)·Diff·서브 에이전트·타임라인)과 보기 도구(글자 크기·집중 보기).
 * 고른 탭·로그 거르기는 세션을 바꿔도 그대로 둔다(옛 화면과 같다). 확인 카드의 입력칸은 세션마다 새로.
 * 「PR」 탭은 PR 뒤 자동화 세션(`prAutomation`)에만 있다 — 그 탭을 고른 채 다른 세션으로 옮기면 활동 로그를 보인다.
 */
export type Tab = 'log' | 'design' | 'summary' | 'verify' | 'pr' | 'diff' | 'sub' | 'tl';

export interface DetailActions {
  /** 목록을 다시 읽는다(답변·중단 뒤) */
  readonly reloadOverview: () => Promise<void>;
  readonly onWorkspace: (s: IssueSessionView) => void;
}

/** 답변·중단 뒤 다시 읽기까지(서버가 상태를 바꿀 틈) */
const AFTER_ACTION_MS = 700;

export function Detail({
  data,
  ready,
  overview,
  tab,
  setTab,
  fz,
  setFz,
  focus,
  toggleFocus,
  actions,
}: {
  readonly data: SessionData;
  /** 보이는 것이 고른 세션인가(다른 세션으로 바꾸는 중이면 false — 버튼이 옛 세션에 닿지 않게) */
  readonly ready: boolean;
  readonly overview: AgentOverview | null;
  readonly tab: Tab;
  readonly setTab: (t: Tab) => void;
  readonly fz: number;
  readonly setFz: (i: number) => void;
  readonly focus: boolean;
  readonly toggleFocus: () => void;
  readonly actions: DetailActions;
}) {
  const [filter, setFilter] = useState<LogFilter>({ tool: true, result: true, text: true });
  const [follow, setFollow] = useState(true);
  const s = data.session;
  const events = data.events;
  const running = overview?.running[String(s.id)] ?? null;
  const alive = overview?.busyIds.includes(s.id) ?? false;
  const logCount = useMemo(() => events.filter((e) => logVisible(e, filter)).length, [events, filter]);
  const tlCount = useMemo(() => events.filter((e) => !HIDDEN_TL.has(e.kind)).length, [events]);
  const subCount = useMemo(() => subagentList(events, alive, 0).length, [events, alive]);
  const pct = `${Math.round((FONT_SCALES[fz] ?? 1) * 100)}%`;
  // 고른 탭은 Agent.tsx 가 세션과 따로 들고 있다 — PR 탭이 없는 세션에서는 활동 로그를(빈 칸이 보이지 않게)
  const shown: Tab = tab === 'pr' && !s.prAutomation ? 'log' : tab;
  // PR 탭의 수: 자동 PR 수정 전체(CI 수정 + 리뷰 지적 반영) — 스테퍼 CI 칸의 「n회차」와 같은 수
  const prFixes = s.ciFixRounds + (s.reviewFixRounds ?? 0);

  const tabBtn = (t: Tab, label: string, cnt?: { readonly id: string; readonly n: string | number | null }) => (
    <button type="button" className={`tab ${shown === t ? 'sel' : ''}`} data-p={t} onClick={() => setTab(t)}>
      {label}
      {cnt !== undefined ? (
        <>
          {' '}
          <span className="cnt" id={cnt.id} style={cnt.n === null ? { display: 'none' } : undefined}>
            {cnt.n ?? ''}
          </span>
        </>
      ) : null}
    </button>
  );

  return (
    <>
      <Hero s={s} events={events} onWorkspace={actions.onWorkspace} />
      <Flow s={s} events={events} running={running} reviews={data.reviews} />
      {s.lastError && (s.state === 'FAILED' || s.state === 'ABORTED') ? (
        <div className="callout err errbox" id="dErr">
          <span className="ic">
            <Warn />
          </span>
          <span>{s.lastError}</span>
        </div>
      ) : null}
      <ActionCard key={s.id} s={s} overview={overview} ready={ready} actions={actions} />
      <div className="tabrow">
        <div className="seg tabs" role="tablist">
          {tabBtn('log', '활동 로그', { id: 'cntLog', n: logCount })}
          {tabBtn('design', '설계안')}
          {tabBtn('summary', '변경 요약')}
          {tabBtn('verify', '검증', { id: 'cntVerify', n: s.verifyRounds ? `${s.verifyRounds}회` : null })}
          {s.prAutomation ? tabBtn('pr', 'PR', { id: 'cntPr', n: prFixes ? `${prFixes}회` : null }) : null}
          {tabBtn('diff', 'Diff')}
          {tabBtn('sub', '서브 에이전트', { id: 'cntSub', n: subCount || null })}
          {tabBtn('tl', '타임라인', { id: 'cntTl', n: tlCount })}
        </div>
        <span className="sp" />
        <div className="seg vtools">
          <button
            type="button"
            className="tab"
            id="fzDown"
            disabled={fz === 0}
            title={`글자 작게 (지금 ${pct})`}
            onClick={() => setFz(fz - 1)}
          >
            A−
          </button>
          <button
            type="button"
            className="tab"
            id="fzUp"
            disabled={fz === FONT_SCALES.length - 1}
            title={`글자 크게 (지금 ${pct})`}
            onClick={() => setFz(fz + 1)}
          >
            A+
          </button>
          <span className="vsep" />
          <button
            type="button"
            className={`tab ${focus ? 'on' : ''}`}
            id="btnFocus"
            title={focus ? '기본 보기로 돌아갑니다 (Alt+W)' : '집중 보기: 세션 목록·진행 단계를 접고 본문만 넓게 (Alt+W)'}
            onClick={toggleFocus}
          >
            {focus ? <NarrowIcon /> : <WideIcon />}
          </button>
        </div>
      </div>
      <div className={`pane ${shown === 'log' ? 'sel' : ''}`} data-pane="log">
        <LogBar filter={filter} setFilter={setFilter} follow={follow} setFollow={setFollow} />
        <ActivityLog
          events={events}
          filter={filter}
          follow={follow}
          shown={shown === 'log'}
          icons={ICON}
          emptyText="아직 활동이 없습니다. 에이전트가 움직이면 여기에 실시간으로 표시됩니다."
          scrollKey={`${focus}:${fz}`}
        />
      </div>
      <div className={`pane ${shown === 'design' ? 'sel' : ''}`} data-pane="design">
        <Doc
          id="design"
          html={s.designText ? mdCached(s.designText) : null}
          empty="아직 설계안이 없습니다. 분석이 끝나면 여기에 표시됩니다."
        />
      </div>
      <div className={`pane ${shown === 'summary' ? 'sel' : ''}`} data-pane="summary">
        <Doc
          id="summary"
          html={s.changeSummary ? mdCached(s.changeSummary) : null}
          empty="아직 변경 요약이 없습니다. 코드 수정이 끝나면 표시됩니다."
        />
      </div>
      <div className={`pane ${shown === 'verify' ? 'sel' : ''}`} data-pane="verify">
        <Doc
          id="verify"
          html={s.verifyResult ? verifyMdCached(s.verifyResult) : null}
          empty={
            s.state === 'VERIFYING'
              ? '검증 중입니다 — 봇이 빌드·정적검사를 돌리고 독립 리뷰어가 확인합니다. 활동 로그에서 진행을 볼 수 있습니다.'
              : '아직 검증 결과가 없습니다. 코드 수정이 끝나면 봇 검사(빌드·JS/JSP 문법)와 독립 리뷰어 판정이 여기 표시됩니다.'
          }
        />
      </div>
      <div className={`pane ${shown === 'pr' ? 'sel' : ''}`} data-pane="pr">
        {s.prAutomation ? <PrPane s={s} reviews={data.reviews} /> : null}
      </div>
      <div className={`pane ${shown === 'diff' ? 'sel' : ''}`} data-pane="diff">
        <DiffPane sessionId={s.id} version={s.updatedAt} shown={shown === 'diff'} session={s} />
      </div>
      <div className={`pane ${shown === 'sub' ? 'sel' : ''}`} data-pane="sub">
        <Subagents events={events} alive={alive} />
      </div>
      <div className={`pane ${shown === 'tl' ? 'sel' : ''}`} data-pane="tl">
        <Timeline events={events} />
      </div>
    </>
  );
}

/** 보고서 한 장(서버의 글에 화면에서만 절 카드·배지를 입힌다 — `md.ts`, 모든 글을 이스케이프한다) */
function Doc({ id, html, empty }: { readonly id: string; readonly html: string | null; readonly empty: string }) {
  return html === null ? (
    <div className="md" id={id}>
      <div className="md-empty">{empty}</div>
    </div>
  ) : (
    <div className="md" id={id} dangerouslySetInnerHTML={{ __html: html }} />
  );
}

function LogBar({
  filter,
  setFilter,
  follow,
  setFollow,
}: {
  readonly filter: LogFilter;
  readonly setFilter: (f: LogFilter) => void;
  readonly follow: boolean;
  readonly setFollow: (on: boolean) => void;
}) {
  return (
    <div className="logbar">
      <label>
        <input type="checkbox" checked={filter.tool} onChange={(e) => setFilter({ ...filter, tool: e.target.checked })} /> 도구 호출
      </label>
      <label>
        <input type="checkbox" checked={filter.text} onChange={(e) => setFilter({ ...filter, text: e.target.checked })} /> 중간 텍스트
      </label>
      <label>
        <input type="checkbox" checked={filter.result} onChange={(e) => setFilter({ ...filter, result: e.target.checked })} /> 도구 결과
      </label>
      <span className="sp" />
      <label>
        <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> 자동 스크롤
      </label>
      <span>줄을 클릭하면 상세를 펼칩니다</span>
    </div>
  );
}

// ---------------------------------------------------------------- 머리

function Stat({
  label,
  value,
  unit,
  title,
}: {
  readonly label: string;
  readonly value: string | number;
  readonly unit?: string;
  readonly title?: string;
}) {
  return (
    <div className="stat" title={title}>
      <div className="l">{label}</div>
      <div className="v">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
    </div>
  );
}

function Hero({
  s,
  events,
  onWorkspace,
}: {
  readonly s: IssueSessionView;
  readonly events: readonly IssueEventView[];
  readonly onWorkspace: (s: IssueSessionView) => void;
}) {
  const issueUrl = httpUrl(s.issueUrl);
  const tree = branchUrl(issueUrl, s.branchName);
  const prUrl = httpUrl(s.prUrl);
  // 지금 head(CI 수정·피드백 커밋이 더해지면 바뀐다) — PR 탭·「병합」 버튼과 같은 커밋. head 를 모르는 세션은 첫 푸시 커밋
  const commit = s.headSha || s.commitSha;
  return (
    <section className="hero">
      <div className="crumbs">
        <span className="proj" id="dProj">
          {s.projectPath}
        </span>
        <span className="iid" id="dIid">
          이슈 #{s.issueNumber}
        </span>
        <span className={`badge ${stateClass(s.state)}`} id="dState">
          {stateName(s.state)}
        </span>
      </div>
      <h1>{s.issueTitle || '(제목 없음)'}</h1>
      <div className="links" id="dLinks">
        {issueUrl !== null ? (
          <a className="lbtn" href={issueUrl} target="_blank" rel="noopener">
            <Ext />
            이슈
          </a>
        ) : null}
        {tree !== null && s.branchName ? (
          <a className="lbtn" href={tree} target="_blank" rel="noopener">
            <Branch />
            <code>{s.branchName}</code>
          </a>
        ) : null}
        {prUrl !== null ? (
          <a className="lbtn" href={prUrl} target="_blank" rel="noopener">
            <Ext />
            Pull Request
          </a>
        ) : null}
        {commit ? (
          <span className="lbtn" id="dCommit" title={commit}>
            커밋 <code>{sha7(commit)}</code>
          </span>
        ) : null}
        {s.designText || s.changeSummary ? (
          <a
            className="lbtn"
            href="#"
            title="이 세션의 설계안·변경 요약·검증 결과를 작업 공간의 입력칸에 넣습니다 — 내 폴더에서 이어서 손보거나 확인할 때"
            onClick={(e) => {
              e.preventDefault();
              onWorkspace(s);
            }}
          >
            <Terminal size={13} />
            작업 공간으로
          </a>
        ) : null}
      </div>
      <Stats s={s} events={events} />
    </section>
  );
}

/** 합계 칸(진행 중이면 5초마다 걸린 시간을 다시 센다) */
function Stats({ s, events }: { readonly s: IssueSessionView; readonly events: readonly IssueEventView[] }) {
  const now = useNow(5000, isActive(s.state));
  // 시계는 5초마다만 고친다 — 그 사이 이벤트가 오면 지금 시각으로 센다
  const t = useMemo(() => statsOf(s, events, Math.max(now, Date.now())), [s, events, now]);
  return (
    <div className="stats" id="dStats">
      <Stat label="경과" value={t.elapsed} />
      <Stat label="피드백" value={s.feedbackRounds} unit="회" />
      <Stat label="Claude 실행" value={t.claudeRuns} unit="회" />
      <Stat label="도구 호출" value={t.tools} unit="회" />
      <Stat label="토큰" value={t.tokens} title="입력(캐시 포함) ↑ · 출력 ↓" />
      <Stat label="시작" value={fmt(s.createdAt)} />
    </div>
  );
}

// ---------------------------------------------------------------- 진행 단계

function Flow({
  s,
  events,
  running,
  reviews,
}: {
  readonly s: IssueSessionView;
  readonly events: readonly IssueEventView[];
  readonly running: RunningInfo | null;
  readonly reviews: readonly PrReviewView[];
}) {
  const now = useNow(5000, isActive(s.state));
  // 시계는 5초마다만 고친다 — 상태 이벤트가 막 왔으면 그 시각이 시계보다 늦어 새 단계의 시간이 비거나 줄어 보이므로 지금 시각으로 센다
  const v = useMemo(() => stepsView(s, events, Math.max(now, Date.now()), reviews), [s, events, now, reviews]);
  return (
    <section className="flow">
      {/* 칸 수는 세션마다(PR 뒤 자동화 세션은 열 칸) — CSS 가 --n 으로 나눈다 */}
      <div className="steps" id="steps" style={{ '--n': v.steps.length } as CSSProperties}>
        <div className="bar" style={{ width: `calc((100% - 100% / ${v.steps.length}) * ${v.progress})` }} />
        {v.steps.map((x) => (
          <div key={x.k} className={`stp ${x.cls}`} title={x.title ?? undefined}>
            <div className="node">{x.mark}</div>
            <div className="nm">{x.n}</div>
            <div className="du">{x.du}</div>
            {/* 「n회차」(CI 칸 = 자동 PR 수정, 리뷰 칸 = 리뷰)는 노드 아래에 — 노드 위는 아바타가 서는 자리라 PR 수정 중에 가린다 */}
            {x.round !== '' ? <div className="rnd">{x.round}</div> : null}
          </div>
        ))}
      </div>
      <Rider s={s} events={events} running={running} />
    </section>
  );
}

/** 스테퍼 위의 모델 아바타(실행 중이면 1초마다 위치·걸린 시간을 다시 센다) */
function Rider({
  s,
  events,
  running,
}: {
  readonly s: IssueSessionView;
  readonly events: readonly IssueEventView[];
  readonly running: RunningInfo | null;
}) {
  const now = useNow(1000, running !== null);
  const v = riderView(s, running, events, now);
  if (v === null) {
    return null;
  }
  return (
    <div className={`rider ${v.mode} m-${v.model}`} id="rider" title={v.title} style={{ left: v.left }}>
      <div className="tag">
        <span>{v.info}</span>
        <span className="el" style={{ marginLeft: 4 }}>
          {v.elapsed}
        </span>
      </div>
      <Avatar />
    </div>
  );
}

/** Claude Code 터미널의 네모 픽셀 캐릭터(색은 모델별 — 바깥의 m-<모델>). 대기 중엔 눈을 감고 z 를 띄운다. */
function Avatar() {
  return (
    <svg viewBox="0 0 44 44" aria-hidden="true" shapeRendering="crispEdges">
      <rect x="10" y="4" width="24" height="4" fill="currentColor" />
      <rect x="8" y="8" width="28" height="24" fill="currentColor" />
      <rect x="10" y="32" width="24" height="4" fill="currentColor" />
      <rect x="4" y="16" width="4" height="10" fill="currentColor" />
      <rect x="36" y="16" width="4" height="10" fill="currentColor" />
      <rect x="12" y="36" width="7" height="6" fill="currentColor" />
      <rect x="25" y="36" width="7" height="6" fill="currentColor" />
      <rect x="8" y="8" width="28" height="6" fill="#fff" opacity=".12" />
      <g className="eye-open">
        <rect x="15" y="14" width="5" height="9" fill="#1b1b1f" />
        <rect x="24" y="14" width="5" height="9" fill="#1b1b1f" />
        <rect x="16" y="15" width="2" height="2" fill="#fff" opacity=".85" />
        <rect x="25" y="15" width="2" height="2" fill="#fff" opacity=".85" />
      </g>
      <g className="eye-closed">
        <rect x="15" y="20" width="5" height="2" fill="#1b1b1f" />
        <rect x="24" y="20" width="5" height="2" fill="#1b1b1f" />
      </g>
      <text className="zz" x="36" y="10" fill="currentColor">
        z
      </text>
    </svg>
  );
}

// ---------------------------------------------------------------- 확인 카드

/**
 * 확인 대기면 진행·피드백(병합 대기면 「진행」 자리에 병합), 작업 중이면 안내, 끝나지 않은 세션은 중단.
 * 세션마다 새로 만든다(`key`) — 입력칸이 다른 세션에 남지 않게.
 */
function ActionCard({
  s,
  overview,
  ready,
  actions,
}: {
  readonly s: IssueSessionView;
  readonly overview: AgentOverview | null;
  readonly ready: boolean;
  readonly actions: DetailActions;
}) {
  const [note, setNote] = useState('');
  /** 답변을 보내고 목록을 다시 읽기까지(연타·한글 Enter 두 번 막기) */
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  /** 병합을 요청하고 목록을 다시 읽기까지 */
  const [merging, setMerging] = useState(false);
  const v = actionView(s, overview);
  if (!v.show) {
    return null;
  }
  const mc = mergeCardView(s);
  /** 자동 PR 수정 전체(CI 수정 + 리뷰 지적 반영) */
  const prFixes = s.ciFixRounds + (s.reviewFixRounds ?? 0);

  const reply = async (text: string, withNote: string | undefined) => {
    if (sending || !ready) {
      return;
    }
    setSending(true);
    let ok = false;
    try {
      const r = await api.issues.reply(text, s.id, withNote);
      ok = replyDelivered(r.result);
      toast(r.result, ok ? 'ok' : 'err');
    } catch (e) {
      toast(`전송 실패: ${errorText(e)}`, 'err');
    }
    if (ok) {
      setNote('');
    }
    // 다음 목록 조회가 상태(작업 중)를 알려 줄 때까지 버튼을 막아 둔다
    setTimeout(() => {
      void actions.reloadOverview().finally(() => setSending(false));
    }, AFTER_ACTION_MS);
  };
  /** 진행: 입력칸에 쓴 글이 있으면 함께(설계 확인 → 추가 지시, 리뷰 확인 → 푸시하지 않고 그 내용부터 반영) */
  const approve = () => void reply('진행', note.trim() || undefined);
  const feedback = () => {
    const t = note.trim();
    if (t !== '') {
      void reply(t, undefined);
    }
  };
  const abort = async () => {
    if (aborting || !ready || !confirm(abortConfirm(s))) {
      return;
    }
    setAborting(true);
    try {
      toast((await api.issues.abort(s.id)).result);
    } catch (e) {
      toast(`중단 실패: ${errorText(e)}`, 'err');
    }
    setTimeout(() => {
      void actions.reloadOverview().finally(() => setAborting(false));
    }, AFTER_ACTION_MS);
  };
  /** 병합: 보여 준 head SHA 를 함께 보낸다 — 그 사이 head 가 바뀌었으면 서버가 거부한다(§1-4). */
  const merge = async () => {
    if (merging || !ready || s.headSha === null || !confirm(mergeConfirm(s))) {
      return;
    }
    setMerging(true);
    try {
      const r = await api.issues.merge(s.id, s.headSha);
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch (e) {
      toast(`병합 요청 실패: ${errorText(e)}`, 'err');
    }
    setTimeout(() => {
      void actions.reloadOverview().finally(() => setMerging(false));
    }, AFTER_ACTION_MS);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      feedback();
    }
  };
  const blocked = v.blocked || sending || !ready;

  let q;
  if (s.state === 'DESIGN_WAIT') {
    q = (
      <>
        <b>설계안을 확인해 주세요.</b> 「진행」이면 이 설계대로 코드를 수정합니다(입력칸에 쓴 글은 추가 지시로 함께 전달). 피드백을 보내면
        설계를 다시 정리합니다.
      </>
    );
  } else if (s.state === 'REVIEW_WAIT') {
    q = (
      <>
        <b>변경 내용을 확인해 주세요.</b> 「진행」이면 이슈 브랜치(<code>fix/이슈번호</code> 등)로 커밋·푸시하고{' '}
        {/* 세션의 prAutomation 은 PUSHING 에서 떠 두므로 리뷰 확인에서는 지금 설정을 본다(§7) */}
        {overview?.prAutomation
          ? 'PR 을 올린 뒤 CI 와 리뷰를 지켜봅니다(통과하면 병합 대기로 알립니다 — 자동 병합을 켰으면 조건을 모두 지난 PR 은 봇이 병합합니다).'
          : 'Draft PR을 만듭니다.'}{' '}
        입력칸에 글을 쓴 채 「진행」을 누르면 푸시하지 않고 그 내용부터 반영합니다. 피드백을 보내면 추가 수정하고,
        「검증」「재검증」이라고만 보내면 수정 없이 검증만 다시 돌립니다.
      </>
    );
  } else if (s.state === 'MERGE_WAIT') {
    q = (
      <>
        <b>병합 대기</b> — {s.waitReason ?? '사람의 확인을 기다립니다'}. 「병합」은 PR head <code>{mc.sha7}</code> 그대로일 때만{' '}
        <code>{mc.base}</code> 에 병합하고 이슈를 닫습니다. 피드백을 보내면 같은 수정 세션이 고쳐 PR 에 커밋을 더합니다.
        {mc.blocked
          ? ' 저장소 보호 규칙(승인 필요 등) 때문에 봇이 병합할 수 없습니다 — GitHub 에서 병합하면 봇이 알아채고 정리합니다.'
          : ''}
        {mc.dirty ? ' 충돌은 GitHub 에서 풀어 주세요 — 봇이 기준 브랜치를 합쳐 주지 않습니다.' : ''}
        <span className="aci" id="aCi">
          {mc.ci}
        </span>
        {mc.gate !== null ? (
          <span className="agate" id="aGate">
            {mc.gate}
          </span>
        ) : null}
      </>
    );
  } else if (s.state === 'CI_WAIT') {
    q = (
      <>
        <b>CI 확인 중</b> — 1분마다 PR 의 CI 를 봅니다{prFixes ? `(자동 수정 ${prFixes}회 함)` : ''}. 실패하면 같은 수정 세션이 고쳐 커밋을
        더하고, 통과하면 리뷰(리뷰 수준이 「끔」이면 건너뜁니다)와 병합 관문을 거쳐 병합 대기로 알리거나 자동 병합합니다. 「PR」 탭에서
        체크·리뷰 기록·병합 관문을 볼 수 있습니다.
      </>
    );
  } else if (s.state === 'PR_REVIEWING') {
    q = (
      <>
        <b>PR 리뷰 중</b> — CI 가 통과해 이 PR 의 변경을 리뷰하고 있습니다. 병합을 막는 지적이 있으면 같은 수정 세션이 고쳐 커밋을
        더하고(다시 CI → 리뷰), 없으면 병합 관문을 보고 병합 대기로 알리거나 자동 병합합니다. 끝나면 「PR」 탭에 리뷰 기록과 병합 관문이
        남습니다.
      </>
    );
  } else if (s.state === 'PR_FIXING') {
    q = (
      <>
        <b>PR 수정 중</b> — CI 실패·리뷰 지적·피드백을 같은 수정 세션이 고쳐 PR 에 커밋을 더합니다. 활동 로그에서 실시간으로 볼 수 있습니다.
      </>
    );
  } else if (s.state === 'MERGING') {
    q = (
      <>
        <b>{s.mergeAttemptKind === 'auto' ? '자동 병합 중' : '병합 중'}</b> — GitHub 에 병합을 요청했습니다
        {s.mergeAttemptKind === 'auto' ? '(병합 관문을 모두 지나 봇이 요청)' : ''}. 끝나면 이슈를 닫고 브랜치·작업트리를 정리합니다.
      </>
    );
  } else if (s.state === 'NEW') {
    q = '대기열에 있습니다. 앞선 세션이 끝나면 자동으로 시작합니다.';
  } else if (s.state === 'PREPARING') {
    q = (
      <>
        <b>선분석 중</b> — 앞선 세션이 확인을 기다리는 동안 이 이슈를 미리 분석하고 있습니다.
      </>
    );
  } else if (s.state === 'READY') {
    q = (
      <>
        <b>설계가 준비되었습니다.</b> 앞선 세션이 끝나면 자동으로 설계 확인을 요청합니다. 설계안 탭에서 미리 볼 수 있습니다.
      </>
    );
  } else {
    q = (
      <>
        <b>{stateName(s.state)}</b> — 에이전트가 작업 중입니다. 활동 로그에서 실시간으로 볼 수 있습니다.
      </>
    );
  }
  return (
    <section className={`act ${v.waiting ? 'wait' : ''}`} id="act">
      <div className="in">
        <div className="q">
          <span className="ic">
            {v.waiting ? (
              <Info />
            ) : (
              <span style={{ color: 'var(--run)' }}>
                <Refresh />
              </span>
            )}
          </span>
          <span id="aQ">{q}</span>
        </div>
        {v.waiting ? (
          <textarea
            className="in"
            id="fbIn"
            placeholder={
              s.state === 'MERGE_WAIT'
                ? 'PR 에 더할 피드백. Enter 보내기 · Shift+Enter 줄바꿈 (병합은 「병합」 버튼)'
                : '피드백을 쓰면 설계/수정에 반영됩니다. Enter 보내기 · Shift+Enter 줄바꿈'
            }
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={onKey}
          />
        ) : null}
        <div className="btns">
          {v.waiting ? (
            <>
              {s.state !== 'MERGE_WAIT' ? (
                <button type="button" className="btn primary" id="btnApprove" disabled={blocked} onClick={approve}>
                  <Check />
                  진행
                </button>
              ) : mc.blocked && mc.prUrl !== null ? (
                // 보호 규칙에 막힌 병합은 봇의 호출이 어차피 거부된다 — GitHub 에서 병합하면 다음 확인이 알아채고 정리한다(정한 것 (bi))
                <a className="btn primary" id="btnMergeGh" href={mc.prUrl} target="_blank" rel="noreferrer">
                  <Ext />
                  GitHub 에서 병합
                </a>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  id="btnMerge"
                  disabled={blocked || merging || s.headSha === null}
                  onClick={() => void merge()}
                >
                  <Check />
                  병합 <code>{mc.sha7}</code>
                </button>
              )}
              <button type="button" className="btn" id="btnFb" disabled={blocked} onClick={feedback}>
                <Send />
                피드백 보내기 <span className="kbd">⏎</span>
              </button>
            </>
          ) : null}
          <button type="button" className="btn danger" id="btnAbort" disabled={aborting || !ready} onClick={() => void abort()}>
            <X />
            중단
          </button>
          <span className="note" id="aNote">
            {v.note}
          </span>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 보기 도구 아이콘

function WideIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  );
}

function NarrowIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="4 14 10 14 10 20" />
      <polyline points="20 10 14 10 14 4" />
      <line x1="14" y1="10" x2="21" y2="3" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  );
}
