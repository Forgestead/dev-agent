import type { ResearchOverview } from '@api/lists.ts';
import type { ResearchJobView } from '@api/research.ts';
import { type KeyboardEvent, memo, type ReactNode, useMemo, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { useNow } from '../../lib/awake.tsx';
import { dur, fmt, kfmt } from '../../lib/format.ts';
import { Send, X } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { ActivityLog, LogBar } from './ActivityLog.tsx';
import { AttachBar, ImageIcon, useAttachments } from './attachments.tsx';
import { mdCached } from './md.ts';
import { isActive, type LogFilter, logVisible, parseEntry, STATE_CLS, STATE_KO, type ThreadData, threadTotals, VERIFY } from './view.ts';

/**
 * 오른쪽 본문: 고른 스레드의 머리(프로젝트·상태·질문·합계·실행 중인 모델) · 「결과」(질문과 답 · 이어서 질문) · 「활동 로그」.
 * 이어서 질문 칸·로그 거르기·고른 탭은 스레드를 바꿔도 그대로 둔다(옛 화면과 같다).
 */

/** 진행 중 아이콘(픽셀 Claude) */
export function ClaudeIcon() {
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
      <rect x="15" y="14" width="5" height="9" fill="#1b1b1f" />
      <rect x="24" y="14" width="5" height="9" fill="#1b1b1f" />
      <rect x="16" y="15" width="2" height="2" fill="#fff" opacity=".85" />
      <rect x="25" y="15" width="2" height="2" fill="#fff" opacity=".85" />
    </svg>
  );
}

const HTTP_URL = /^https?:\/\//;
const DRAFT_QUESTION = '지금까지 조사한 내용을 바탕으로 이슈 초안을 작성해 주세요.';

/** 항목의 버튼이 부르는 것(그릴 때마다 바뀌지 않는 함수 — 바뀐 항목만 다시 그리게) */
interface ItemHandlers {
  toggleVerify(id: number): void;
  register(j: ResearchJobView): void;
  draft(id: number): void;
  workspace(j: ResearchJobView): void;
  copy(j: ResearchJobView): void;
}

export interface DetailActions {
  /** 접수 뒤(목록·스레드를 다시 읽는다) */
  readonly afterSubmit: () => Promise<void>;
  /** 중단 뒤(잠시 뒤 다시 읽는다) */
  readonly afterAbort: () => void;
  readonly onRegister: (j: ResearchJobView) => void;
  readonly onWorkspace: (j: ResearchJobView) => void;
}

export function Detail({
  data,
  ready,
  overview,
  issued,
  actions,
}: {
  readonly data: ThreadData;
  /** 보이는 것이 고른 스레드인가(다른 스레드로 바꾸는 중이면 false — 버튼이 옛 스레드에 닿지 않게) */
  readonly ready: boolean;
  readonly overview: ResearchOverview | null;
  readonly issued: Readonly<Record<string, string>>;
  readonly actions: DetailActions;
}) {
  const [tab, setTab] = useState<'res' | 'log'>('res');
  const [filter, setFilter] = useState<LogFilter>({ tool: true, result: false, text: true });
  const [follow, setFollow] = useState(true);
  const [fuText, setFuText] = useState('');
  const [sending, setSending] = useState(false);
  const [verifyOpen, setVerifyOpen] = useState<ReadonlySet<number>>(new Set());
  const fuAtts = useAttachments();
  const handlerRef = useRef<ItemHandlers | null>(null);
  const handlers = useMemo<ItemHandlers>(
    () => ({
      toggleVerify: (id) => handlerRef.current?.toggleVerify(id),
      register: (j) => handlerRef.current?.register(j),
      draft: (id) => handlerRef.current?.draft(id),
      workspace: (j) => handlerRef.current?.workspace(j),
      copy: (j) => handlerRef.current?.copy(j),
    }),
    [],
  );

  const items = data.items;
  const root = items[0];
  const last = items[items.length - 1];
  if (root === undefined || last === undefined) {
    return null;
  }
  const active = isActive(last.state);
  const projs = root.projects.split(',').filter(Boolean);
  const logCount = data.events.filter((e) => logVisible(e, filter)).length;

  const submitFollowup = async () => {
    if (!ready) {
      return;
    }
    const q = fuText.trim();
    if (q === '') {
      toast('질문을 입력하세요', 'err');
      return;
    }
    if (fuAtts.pending) {
      toast('이미지를 올리는 중입니다. 잠시 뒤 다시 보내세요', 'warn');
      return;
    }
    setSending(true);
    try {
      const r = await api.research.submit({ question: q, parentId: last.id, attachments: fuAtts.names });
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        setFuText('');
        fuAtts.clear();
        await actions.afterSubmit();
      }
    } catch (e) {
      toast(`접수 실패: ${errorText(e)}`, 'err');
    } finally {
      setSending(false);
    }
  };

  /** 같은 세션에 이어서 이슈 초안만 다시 쓴다(입력칸의 글은 초안에 반영할 요청으로 함께) */
  const toIssueDraft = async (id: number) => {
    if (!ready) {
      return;
    }
    const extra = fuText.trim();
    try {
      const r = await api.research.submit({ question: DRAFT_QUESTION + (extra ? `\n${extra}` : ''), parentId: id, kind: 'issue' });
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        setFuText('');
        await actions.afterSubmit();
      }
    } catch (e) {
      toast(`접수 실패: ${errorText(e)}`, 'err');
    }
  };

  const abort = async () => {
    if (!ready || !confirm(`#${last.id} 조사를 중단할까요?`)) {
      return;
    }
    try {
      const r = await api.research.abort(last.id);
      toast(r.result);
      actions.afterAbort();
    } catch (e) {
      toast(`중단 실패: ${errorText(e)}`, 'err');
    }
  };

  const copy = (j: ResearchJobView) => {
    const done = () => toast('마크다운을 복사했습니다', 'ok');
    const fail = () => toast('복사 실패', 'err');
    if (navigator.clipboard === undefined) {
      fail();
      return;
    }
    navigator.clipboard.writeText(j.resultMd ?? '').then(done, fail);
  };

  const onFuKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submitFollowup();
    }
  };

  const toggleVerify = (id: number) => {
    const next = new Set(verifyOpen);
    if (!next.delete(id)) {
      next.add(id);
    }
    setVerifyOpen(next);
  };

  handlerRef.current = {
    toggleVerify,
    register: actions.onRegister,
    draft: (id) => void toIssueDraft(id),
    workspace: actions.onWorkspace,
    copy,
  };

  return (
    <>
      <section className="hero">
        <div className="crumbs" id="dCrumbs">
          {projs.map((p, i) => {
            const e = parseEntry(p);
            return (
              <span key={i} className="proj">
                {e.p}
                {e.b !== null ? (
                  <>
                    {' '}
                    <b style={{ color: 'var(--accent)' }}>@{e.b}</b>
                  </>
                ) : null}
              </span>
            );
          })}
          <span className={`badge ${STATE_CLS[last.state] ?? 'gray'}`}>{STATE_KO[last.state] ?? last.state}</span>
          {root.requester === 'messenger' ? (
            <span className="badge gray">메신저 접수</span>
          ) : root.requester === 'routine' ? (
            <span className="badge gray">루틴 실행</span>
          ) : null}
        </div>
        <h1 id="dTitle">{root.question}</h1>
        <Stats items={items} />
        <Runner rootId={data.rootId} last={last} overview={overview} />
      </section>
      <div className="seg tabs">
        <button type="button" className={`tab ${tab === 'res' ? 'sel' : ''}`} data-p="res" onClick={() => setTab('res')}>
          결과{' '}
          <span className="cnt" id="cntRes">
            {items.length}
          </span>
        </button>
        <button type="button" className={`tab ${tab === 'log' ? 'sel' : ''}`} data-p="log" onClick={() => setTab('log')}>
          활동 로그{' '}
          <span className="cnt" id="cntLog">
            {logCount}
          </span>
        </button>
      </div>
      <div className={`pane ${tab === 'res' ? 'sel' : ''}`} id="p-res">
        <div id="items">
          {items.map((j, i) => (
            <Item
              key={j.id}
              j={j}
              index={i}
              isLast={i === items.length - 1}
              verifyShown={verifyOpen.has(j.id)}
              issuedUrl={issued[String(j.id)]}
              h={handlers}
            />
          ))}
        </div>
        <div className={`follow ${active ? '' : 'on'}`} id="follow">
          <div className="in">
            <div className="q" id="fuQ">
              {active
                ? '진행 중인 질문이 끝나면 이어서 질문할 수 있습니다.'
                : last.state === 'DONE'
                  ? '같은 세션을 이어서 질문합니다 — 이미 읽은 코드 맥락을 재사용하므로 빠르고 토큰도 적게 듭니다.'
                  : '실패한 스레드도 세션이 남아 있으면 이어서 질문할 수 있습니다.'}
            </div>
            <textarea
              className={`in ${fuAtts.dropping ? 'drop' : ''}`}
              id="fuIn"
              placeholder="이어서 질문… 예) stat 계열만 cron 과 함께 표로. Enter 보내기 · Shift+Enter 줄바꿈 · 이미지는 붙여넣기나 끌어놓기"
              value={fuText}
              disabled={active}
              onChange={(e) => setFuText(e.target.value)}
              onKeyDown={onFuKey}
              {...fuAtts.textareaProps}
            />
            <AttachBar id="fuAtt" atts={fuAtts} style={{ marginTop: 8 }} />
            <div className="btns">
              <button type="button" className="btn primary" id="fuBtn" disabled={active || sending} onClick={() => void submitFollowup()}>
                <Send />
                이어서 질문 <span className="kbd">⏎</span>
              </button>
              <button
                type="button"
                className="btn clip"
                id="fuClip"
                disabled={active}
                onClick={fuAtts.pick}
                title="이미지 첨부(최대 6장). 입력칸에 붙여넣기·끌어놓기도 됩니다."
              >
                <ImageIcon />
              </button>
              {active ? (
                <button type="button" className="btn danger" id="abBtn" onClick={() => void abort()}>
                  <X />
                  중단
                </button>
              ) : null}
              <span className="note" id="fuNote">
                {active ? `#${last.id} ${STATE_KO[last.state] ?? last.state}` : ''}
              </span>
            </div>
          </div>
        </div>
      </div>
      <div className={`pane ${tab === 'log' ? 'sel' : ''}`} id="p-log">
        <LogBar filter={filter} setFilter={setFilter} follow={follow} setFollow={setFollow} />
        <ActivityLog events={data.events} filter={filter} follow={follow} shown={tab === 'log'} />
      </div>
    </>
  );
}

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

/** 합계 칸(진행 중이면 1초마다 걸린 시간을 다시 센다) */
function Stats({ items }: { readonly items: readonly ResearchJobView[] }) {
  const root = items[0];
  const last = items[items.length - 1];
  const now = useNow(1000, last !== undefined && isActive(last.state));
  if (root === undefined) {
    return null;
  }
  const t = threadTotals(items, now);
  return (
    <div className="stats" id="dStats">
      <Stat label="질문" value={items.length} unit="건" />
      <Stat label="소요" value={dur(t.elapsed)} />
      <Stat label="턴" value={t.turns} />
      <Stat label="토큰" value={t.tokIn || t.tokOut ? `↑${kfmt(t.tokIn)} ↓${kfmt(t.tokOut)}` : '—'} title="입력(캐시 포함) ↑ · 출력 ↓" />
      <Stat label="모델" value={`${root.model ?? ''} / ${root.effort ?? ''}`} />
      <Stat label="시작" value={fmt(root.createdAt)} />
    </div>
  );
}

/** 지금 이 스레드를 돌리는 모델(또는 대기열 안내) */
function Runner({
  rootId,
  last,
  overview,
}: {
  readonly rootId: number;
  readonly last: ResearchJobView;
  readonly overview: ResearchOverview | null;
}) {
  const r = overview?.running;
  const mine = r !== undefined && r.rootId === rootId;
  const now = useNow(1000, mine);
  if (mine) {
    return (
      <div className={`runner m-${r.model}`} id="runner">
        <div className="av">
          <ClaudeIcon />
        </div>
        <div>
          <div className="nm">
            {r.model}
            <small>{r.effort}</small>
          </div>
          <div className="sub">
            #{r.id} 소스 조사 중 · {dur(now - r.startedAt)}
          </div>
        </div>
      </div>
    );
  }
  if (last.state === 'NEW') {
    return (
      <div className="runner" id="runner">
        <div className="av" style={{ opacity: 0.5 }}>
          <ClaudeIcon />
        </div>
        <div>
          <div className="nm" style={{ textTransform: 'none' }}>
            대기열
          </div>
          <div className="sub">{overview?.limited ? '사용량 한도 — 리셋 뒤 자동 시작' : '앞선 질의가 끝나면 시작합니다'}</div>
        </div>
      </div>
    );
  }
  return null;
}

/** 진행 중인 항목의 걸린 시간 */
function Elapsed({ since }: { readonly since: string | null }) {
  const now = useNow(1000, since !== null);
  return (
    <span className="el" style={{ marginLeft: 'auto', color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 12 }}>
      {since !== null ? dur(now - new Date(since).getTime()) : ''}
    </span>
  );
}

/** 질문 하나와 그 답(완료: 문서 · 진행 중: 기다림 · 그 밖: 실패 사유). 다시 그릴 때 바뀐 항목만 그린다. */
const Item = memo(function Item({
  j,
  index,
  isLast,
  verifyShown,
  issuedUrl,
  h,
}: {
  readonly j: ResearchJobView;
  readonly index: number;
  readonly isLast: boolean;
  readonly verifyShown: boolean;
  /** 이 초안으로 등록한 이슈 주소(이 브라우저의 기록) */
  readonly issuedUrl: string | undefined;
  readonly h: ItemHandlers;
}) {
  const v = j.verifyState ? VERIFY[j.verifyState] : undefined;
  const registered = issuedUrl !== undefined && HTTP_URL.test(issuedUrl);
  let buttons: ReactNode = null;
  if (j.kind === 'issue') {
    buttons = (
      <>
        {registered ? (
          <a className="btn sm" href={issuedUrl} target="_blank" rel="noopener" title="이 초안으로 등록한 이슈 열기">
            등록됨 ↗
          </a>
        ) : null}
        <button
          type="button"
          className={`btn sm ${registered ? '' : 'primary'}`}
          onClick={() => h.register(j)}
          title="이 초안을 GitHub 이슈로 등록합니다(등록 전에 고칠 수 있음)"
        >
          이슈로 등록
        </button>
      </>
    );
  } else if (isLast) {
    buttons = (
      <button
        type="button"
        className="btn sm"
        onClick={() => h.draft(j.id)}
        title="같은 세션에 이어서, 지금까지 조사한 내용을 이슈 본문 형식으로 다시 씁니다"
      >
        이슈 초안으로
      </button>
    );
  }
  let answer: ReactNode;
  if (j.state === 'DONE') {
    answer = (
      <div className="abox">
        <div className="bar">
          <span>
            ✦ {j.model ?? ''} / {j.effort ?? ''} · {j.turns}턴 · {dur(j.elapsedMs)} · ↑{kfmt(j.inputTokens)} ↓{kfmt(j.outputTokens)}
          </span>
          <span className="sp" />
          {v !== undefined ? (
            <button
              type="button"
              className={`badge ${v[0]}`}
              style={{ cursor: 'pointer' }}
              title={`${v[2]} — 눌러서 검증 내역 보기`}
              onClick={() => h.toggleVerify(j.id)}
            >
              {v[1]}
            </button>
          ) : j.verify ? null : (
            <span className="badge gray" title="이 질문은 2차 검증 없이 작성되었습니다">
              검증 안 함
            </span>
          )}
          {buttons}
          <button
            type="button"
            className="btn sm"
            onClick={() => h.workspace(j)}
            title="이 결과를 작업 공간의 입력칸에 넣습니다 — 작업 공간을 고르고 할 일을 덧붙여 보내면 그 폴더에서 바로 작업합니다"
          >
            작업 공간으로
          </button>
          <button type="button" className="btn sm" onClick={() => h.copy(j)} title="마크다운 원문 복사">
            복사
          </button>
          <a className="btn sm" href={`/api/research/${j.id}/download`} title={`research-${j.id}.md 내려받기`}>
            .md
          </a>
        </div>
        {j.verifyMd ? (
          <div
            className="vrep md"
            id={`vr-${j.id}`}
            style={verifyShown ? undefined : { display: 'none' }}
            // 머리글은 고정 글, 본문은 mdCached(모든 글을 이스케이프한다)
            dangerouslySetInnerHTML={{ __html: `<div class="vh">2차 검증 내역 — 독립 검증자 보고</div>${mdCached(j.verifyMd)}` }}
          />
        ) : null}
        <div className="doc md" id={`doc-${j.id}`} dangerouslySetInnerHTML={{ __html: mdCached(j.resultMd ?? '') }} />
      </div>
    );
  } else if (isActive(j.state)) {
    answer = (
      <div className="abox">
        <div className="wait">
          <span className={`m-${j.model ?? ''}`} style={{ width: 28, height: 28, display: 'inline-block' }}>
            <ClaudeIcon />
          </span>
          <span>
            {j.state === 'NEW' ? '대기열에서 차례를 기다리는 중' : '소스를 훑어 문서를 작성하는 중'}
            <span className="dots">
              <i />
              <i />
              <i />
            </span>
          </span>
          <Elapsed since={j.startedAt} />
        </div>
      </div>
    );
  } else {
    answer = (
      <div className="callout err errbox">
        <b>{STATE_KO[j.state] ?? j.state}</b>
        {j.lastError ? `\n${j.lastError}` : ''}
      </div>
    );
  }
  const names = (j.attachments ?? '').split(',').filter(Boolean);
  return (
    <div className="qa" id={`qa-${j.id}`}>
      <div className="qbox">
        <div className="who">{index === 0 ? 'Q' : `Q${index + 1}`}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="qt">{j.question}</div>
          {names.length > 0 ? (
            <div className="qatt">
              {names.map((n) => {
                const src = `/api/research/${j.id}/attach/${encodeURIComponent(n)}`;
                return (
                  <a key={n} href={src} target="_blank" rel="noopener" title="첨부 이미지 — 눌러서 크게 보기">
                    <img loading="lazy" src={src} alt="첨부 이미지" />
                  </a>
                );
              })}
            </div>
          ) : null}
          <div className="meta">
            <span>#{j.id}</span>
            {j.kind === 'issue' ? <span>이슈 초안</span> : null}
            <span>{fmt(j.createdAt)}</span>
          </div>
        </div>
      </div>
      {answer}
    </div>
  );
});
