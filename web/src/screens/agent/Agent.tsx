import './agent.css';

import type { AgentOverview, AgentSessionDetail, IssueSessionView } from '@api/agent.ts';
import type { IssueEventView } from '@api/common.ts';
import type { CSSProperties } from 'react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { useAsleep, useEvery } from '../../lib/awake.tsx';
import { useRefresh } from '../../lib/changes.ts';
import { ago, stateClass } from '../../lib/format.ts';
import { KEYS, readText, writeText } from '../../lib/storage.ts';
import { useAgentStream } from '../../lib/stream.ts';
import type { ScreenProps } from '../../shell/screen-views.tsx';
import { shell } from '../../shell/shell.ts';
import { Clock, Plus, Refresh, Search } from '../../ui/icons.tsx';
import { SplitBody } from '../../ui/SplitBody.tsx';
import { toast } from '../../ui/toast.tsx';
import { Detail, type DetailActions, type Tab } from './Detail.tsx';
import { IssueListDialog } from './IssueList.tsx';
import { NewIssueDialog } from './NewIssue.tsx';
import {
  addLiveEvent,
  filterChoices,
  FONT_SCALES,
  fontIndex,
  hashSession,
  incrementalVerdict,
  initialSession,
  ISSUE_EVENT_MAX,
  mergeSession,
  parseHash,
  refSession,
  reloadNeed,
  repoName,
  type SessionData,
  stateName,
  workspaceDraft,
} from './view.ts';

/**
 * 에이전트 화면(옛 `agent.html`): 왼쪽 이슈 세션 목록(프로젝트 거르기·새 이슈·이슈 목록·가져오기), 오른쪽 고른 세션
 * (진행 단계·확인 카드·활동 로그·설계안·변경 요약·검증·Diff·서브 에이전트·타임라인).
 * 주소 `#s=<세션 id>` 가 고른 세션이고, 알림 링크의 `#ref=<owner/repo#번호>` 는 목록에서 그 이슈의 세션으로 푼다
 * (가진 목록에 없으면 목록을 다시 읽어 한 번 더 찾고, 그래도 없으면 알린다).
 *
 * - 목록 15초마다(가려지면 쉰다). 고른 세션은 목록의 상태·고친 시각이 바뀔 때만 이벤트 증분(`afterId`)으로 다시 읽는다
 *   (끝난 세션이 다시 시작됐으면 처음부터 — 서버가 앞 회차의 이벤트를 지운다. 목록 조회와 증분 조회 어느 쪽이 먼저 알아채도).
 * - 실시간 이벤트(SSE)는 보이는 동안만: 고른 세션의 것은 로그에 붙이고(상태·오류·답변이면 다시 읽기, 상태면 토스트),
 *   다른 이슈 세션의 상태 변화는 목록만 다시 읽는다. 다시 연결되면(다시 보일 때 포함) 놓친 것을 읽는다.
 * - 대상 프로젝트는 처음 한 번 + 다시 보일 때·변경 신호 때 다시 읽는다(T-034 — 실패하면 이전 목록 유지).
 * - 보기 설정: 글자 크기(본문 `--pz`)·집중 보기(Alt+W — 목록·진행 단계를 접는다), 둘 다 브라우저에 기억한다.
 */
const SCREEN = 'agent';
const OVERVIEW_LIMIT = 80;
/** 한 번에 읽는 이벤트 수(서버 상한과 같다). 가득 차면 이어서 읽는다 */
const EVENT_LIMIT = 2000;
/** 한 번 고를 때 이어서 읽는 쪽 수의 상한(세션 하나에 이벤트 2만 개까지) */
const MAX_PAGES = 10;
/** 상태 이벤트 뒤 다시 읽기까지(서버가 기록을 마칠 틈) */
const RELOAD_DELAY_MS = 500;

/** 작업 공간 입력칸에 이 세션의 기록을 넘겨준다(작업 공간 화면이 넣고, 보내는 것은 사용자). */
function toWorkspace(s: IssueSessionView): void {
  const d = workspaceDraft(s);
  try {
    localStorage.setItem(KEYS.wsDraft, JSON.stringify({ text: d.text, from: d.from, at: Date.now() }));
  } catch {
    toast('넘겨줄 글을 저장하지 못했습니다', 'err');
    return;
  }
  shell.go('/workspace');
}

/** 알림 링크(`#ref=`)의 이슈가 목록에 없다 — 아무 일도 없는 것처럼 보이지 않게 알린다(목록은 최근 세션만 받는다). */
function refMissing(ref: string): void {
  toast(`${ref} 의 세션이 최근 ${OVERVIEW_LIMIT}개 목록에 없습니다.`, 'err');
}

export function Agent({ hash }: ScreenProps) {
  const [overview, setOverview] = useState<AgentOverview | null>(null);
  const ovRef = useRef<AgentOverview | null>(null);
  const ovSeq = useRef(0);
  const ovApplied = useRef(0);
  const [projects, setProjectsState] = useState<readonly string[]>([]);
  const projRef = useRef<readonly string[]>([]);
  const projSeq = useRef(0);
  const [projFilter, setProjFilterState] = useState(() => readText(KEYS.agentProjFilter) ?? '');
  const [selId, setSelId] = useState<number | null>(null);
  const selRef = useRef<number | null>(null);
  const [data, setDataState] = useState<SessionData | null>(null);
  const dataRef = useRef<SessionData | null>(null);
  const hashRef = useRef(hash);
  hashRef.current = hash;
  /** 세션 조회 순번: 겹친 조회 중 늦게 온 옛 응답이 새 응답을 덮지 않게 */
  const loadSeq = useRef(0);
  const appliedSeq = useRef(0);
  /**
   * 처음부터 읽는 중인 조회(세션·순번). 그동안은 같은 세션의 증분 조회를 보내지 않고 받은 증분 응답도 버린다 — 처음부터 읽은 결과가
   * 늦게 오면 순번 확인에 걸려 버려지므로. 순번으로 표시해 두어 앞서 보낸 조회가 끝나도 뒤에 보낸 조회의 표시를 지우지 않는다.
   */
  const fullLoading = useRef<{ readonly id: number; readonly seq: number } | null>(null);
  /** 주소의 `#ref=` 가 그때 가진 목록에 없던 이슈(다음 목록 조회 — 순번 `seq` 이후 — 에서 한 번 더 찾는다) */
  const pendingRef = useRef<{ readonly ref: string; readonly seq: number } | null>(null);
  /** 못 읽어 알린 세션(같은 세션을 다시 시도할 때마다 알리지 않게) */
  const failedId = useRef<number | null>(null);
  // 세션 바꿔 끼우기: 옛 내용을 둔 채 흐리게(swap-out), 새 내용이 오면 목록에서 움직인 방향으로 밀어 넣는다(swap-in)
  const detailRef = useRef<HTMLDivElement>(null);
  const swapDir = useRef(0);
  const [swapN, setSwapN] = useState(0);
  const connected = useRef(false);
  const otherTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tab, setTab] = useState<Tab>('log');
  const [fz, setFzState] = useState(() => fontIndex(readText(KEYS.agentFontSize)));
  const [focus, setFocusState] = useState(() => readText(KEYS.agentFocus) === '1');
  const focusRef = useRef(focus);
  const [ilOpen, setIlOpen] = useState(false);
  /** 새 이슈 창을 여는 신호(열 때마다 1씩) */
  const [niOpen, setNiOpen] = useState(0);
  const niBusy = useRef(false);
  const [scanning, setScanning] = useState(false);

  const putData = (d: SessionData | null) => {
    dataRef.current = d;
    setDataState(d);
  };
  const setProjects = (p: readonly string[]) => {
    projRef.current = p;
    setProjectsState(p);
  };

  /** 대상 프로젝트를 다시 읽는다. 실패하면 이전 목록을 그대로 둔다(빈 목록으로 바꾸면 「대상 프로젝트가 없습니다」가 잘못 뜬다). */
  const loadProjects = async (): Promise<boolean> => {
    const seq = ++projSeq.current;
    try {
      const d = await api.projects.list();
      if (seq !== projSeq.current || !Array.isArray(d?.projects)) {
        return false;
      }
      setProjects(d.projects.map((p) => p.path));
      return true;
    } catch {
      return false;
    }
  };

  /**
   * 고른 세션을 읽는다. `full` 이거나 처음 읽는 세션이면 처음부터, 아니면 조회 커서 뒤의 이벤트만.
   * 처음부터 읽은 뒤에는 그동안 생긴 이벤트를 한 번 더 증분으로 메운다(`catchUp` — 그 조회는 다시 메우지 않는다).
   * 한 번에 받은 이벤트가 상한만큼이면 다음 쪽을 이어서 읽는다(`page` — 커서가 나아갈 때만, `MAX_PAGES` 까지).
   */
  const loadDetail = async (full: boolean, catchUp = true, page = 0): Promise<void> => {
    const id = selRef.current;
    if (id === null) {
      return;
    }
    if (!full && fullLoading.current?.id === id) {
      return; // 처음부터 읽는 중이다 — 그 조회가 끝나면 스스로 메운다(연결 직후·상태 이벤트 뒤의 증분 요청이 그 결과를 밀어내지 않게)
    }
    const my = ++loadSeq.current;
    const prev = dataRef.current;
    const fresh = full || prev === null || prev.id !== id;
    const after = fresh ? 0 : prev.lastEventId;
    if (fresh) {
      fullLoading.current = { id, seq: my };
    }
    let d: AgentSessionDetail | null;
    try {
      d = await api.agent.session(id, after, EVENT_LIMIT);
    } catch {
      d = null;
    }
    if (fresh && fullLoading.current?.seq === my) {
      fullLoading.current = null;
    }
    if (id !== selRef.current || my < appliedSeq.current) {
      return; // 그 사이 다른 세션으로 옮겼거나, 나중에 보낸 조회가 먼저 반영됐다
    }
    const shown = dataRef.current;
    if (!fresh && d !== null && d.session !== null && shown !== null && shown.id === id) {
      const v = incrementalVerdict(shown.session, d.session, fullLoading.current?.id === id);
      if (v === 'drop') {
        return;
      }
      if (v === 'full') {
        void loadDetail(true); // 끝난 세션이 다시 시작됐다 — 앞 회차의 이벤트와 합치지 않는다
        return;
      }
    }
    if (d === null) {
      detailRef.current?.classList.remove('swap-out');
      if (dataRef.current?.id !== id && failedId.current !== id) {
        // 고른 세션을 못 읽었다 — 앞 세션이 남아 있으면 조작이 모두 막히므로 알린다(목록 조회가 다시 시도한다)
        failedId.current = id;
        toast(`세션 #${id} 를 불러오지 못했습니다. 잠시 뒤 다시 시도합니다.`, 'err');
      }
      return;
    }
    appliedSeq.current = my;
    failedId.current = null;
    if (d.session === null) {
      // 없는 세션(주소가 가리킨 세션이 지워졌다): 대표 세션이나 맨 위로
      detailRef.current?.classList.remove('swap-out');
      selRef.current = null;
      setSelId(null);
      putData(null);
      const ov = ovRef.current;
      const next = ov === null ? null : initialSession('', ov, id);
      if (next !== null) {
        selectSession(next);
      } else {
        shell.setHash(SCREEN, '');
      }
      return;
    }
    const merged = mergeSession(dataRef.current, id, d.session, d.events, fresh, d.reviews);
    putData(merged);
    if (swapDir.current !== 0) {
      setSwapN((n) => n + 1);
    }
    if (d.events.length >= EVENT_LIMIT && merged.lastEventId > after && page + 1 < MAX_PAGES) {
      void loadDetail(false, false, page + 1);
    } else if (fresh && catchUp) {
      // 처음부터 읽는 동안 생긴 이벤트(아직 이 세션으로 알아보지 못해 실시간으로 받지 못한 것)를 한 번 메운다
      void loadDetail(false, false);
    }
  };

  const selectSession = (id: number) => {
    if (selRef.current !== id) {
      const list = ovRef.current?.sessions ?? [];
      const from = list.findIndex((s) => s.id === selRef.current);
      const to = list.findIndex((s) => s.id === id);
      swapDir.current = from >= 0 && to >= 0 && to < from ? -1 : 1;
      const el = detailRef.current;
      if (selRef.current !== null && el !== null) {
        el.classList.remove('swap-in');
        el.classList.add('swap-out');
      }
      selRef.current = id;
      setSelId(id);
      shell.setHash(SCREEN, `#s=${id}`);
    }
    void loadDetail(true);
  };

  // 목록 줄에는 한 번 만든 함수를 넘긴다(바뀐 줄만 다시 그리게)
  const selectRef = useRef(selectSession);
  selectRef.current = selectSession;
  const onSelect = useCallback((id: number) => selectRef.current(id), []);

  useLayoutEffect(() => {
    const el = detailRef.current;
    if (swapN === 0 || el === null) {
      return;
    }
    el.classList.remove('swap-out', 'swap-in');
    el.style.setProperty('--dy', swapDir.current < 0 ? '-12px' : '12px');
    void el.offsetWidth; // 같은 애니메이션을 다시 시작시키기 위한 강제 재계산
    el.classList.add('swap-in');
    swapDir.current = 0;
  }, [swapN]);

  const loadOverview = async () => {
    const my = ++ovSeq.current;
    let d: AgentOverview;
    try {
      d = await api.agentOverview(OVERVIEW_LIMIT);
    } catch {
      return;
    }
    if (my < ovApplied.current) {
      return; // 나중에 보낸 조회가 먼저 반영됐다
    }
    ovApplied.current = my;
    ovRef.current = d;
    setOverview(d);
    const sel = selRef.current;
    const target = parseHash(hashRef.current);
    if (sel === null) {
      pendingRef.current = null;
      if (target?.kind === 'ref' && refSession(target.ref, d.sessions) === null) {
        refMissing(target.ref);
      }
      const pick = initialSession(hashRef.current, d);
      if (pick !== null) {
        selectSession(pick);
      }
      return;
    }
    const pend = pendingRef.current;
    if (pend !== null && my >= pend.seq) {
      // 알림 링크가 가리킨 이슈를 그때는 목록에서 찾지 못했다 — 새로 받은 목록에서 한 번 더
      pendingRef.current = null;
      const found = target?.kind === 'ref' && target.ref === pend.ref ? refSession(pend.ref, d.sessions) : null;
      if (found !== null && found !== sel) {
        selectSession(found);
        return;
      }
      if (found === null && target?.kind === 'ref' && target.ref === pend.ref) {
        refMissing(pend.ref);
      }
    }
    const cur = dataRef.current;
    if (cur?.id !== sel) {
      // 고른 세션을 아직 못 읽었다(앞 조회 실패) — 읽는 중이 아니면 다시
      if (fullLoading.current?.id !== sel) {
        void loadDetail(true);
      }
      return;
    }
    const row = d.sessions.find((s) => s.id === sel);
    const need = row === undefined ? 'none' : reloadNeed(cur.session, row);
    if (need !== 'none') {
      void loadDetail(need === 'full');
    }
  };

  useEffect(() => {
    void loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 처음 한 번
  }, []);
  // 다른 탭에서 대상 프로젝트를 바꿨을 수 있다(T-034): 다시 보일 때·변경 신호를 받을 때 다시 읽는다
  useRefresh(['projects'], loadProjects);
  useEvery(loadOverview, 15_000);

  // 주소의 # 가 바뀌면(알림 링크·뒤로 가기·홈의 링크) 그 세션으로. 처음에는 목록을 받은 뒤 고른다(loadOverview)
  useEffect(() => {
    const ov = ovRef.current;
    if (ov === null) {
      return;
    }
    const h = hashSession(hash, ov.sessions);
    if (h !== null) {
      pendingRef.current = null;
      if (h !== selRef.current) {
        selectSession(h);
      }
      return;
    }
    const t = parseHash(hash);
    if (t?.kind === 'ref') {
      // 가진 목록에 없다(목록을 받은 뒤 생긴 세션일 수 있다) — 지금 목록을 다시 읽어 한 번 더 찾는다
      pendingRef.current = { ref: t.ref, seq: ovSeq.current + 1 };
      void loadOverview();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 주소가 바뀔 때만
  }, [hash]);

  const onEvent = (e: IssueEventView) => {
    if (e.sessionId >= ISSUE_EVENT_MAX) {
      return; // 리서치·플랫폼 관리·작업 공간의 이벤트
    }
    if (e.sessionId === selRef.current) {
      const cur = dataRef.current;
      if (cur !== null && cur.id === e.sessionId) {
        const next = addLiveEvent(cur, e);
        if (next !== cur) {
          putData(next);
        }
      }
      if (e.kind === 'STATE' || e.kind === 'ERROR' || e.kind === 'REPLY') {
        setTimeout(() => {
          void loadOverview();
          void loadDetail(false);
        }, RELOAD_DELAY_MS);
      }
      if (e.kind === 'STATE') {
        const s = cur?.id === e.sessionId ? cur.session : null;
        const ref = s !== null ? `${repoName(s.projectPath)}#${s.issueNumber} · ` : '';
        toast(
          `${ref}${e.detail ? stateName(e.detail) : (e.message ?? '')}`,
          e.detail === 'FAILED' ? 'err' : e.detail === 'DONE' ? 'ok' : '',
        );
      }
    } else if ((e.kind === 'STATE' || e.kind === 'INFO') && otherTimer.current === null) {
      // 다른 이슈 세션의 변화: 목록만(몰려와도 한 번)
      otherTimer.current = setTimeout(() => {
        otherTimer.current = null;
        void loadOverview();
      }, RELOAD_DELAY_MS);
    }
  };
  // 연결되면(다시 보일 때 포함) 끊긴 동안·연결 전에 놓친 이벤트를 읽는다(증분 — 조회 커서부터). 목록은 다시 연결될 때만
  const onOpen = () => {
    if (connected.current) {
      void loadOverview();
    }
    void loadDetail(false);
    connected.current = true;
  };
  useAgentStream(SCREEN, onEvent, onOpen);

  // ── 보기 설정 ─────────────────────────────
  const setFz = (i: number) => {
    const v = Math.max(0, Math.min(FONT_SCALES.length - 1, i));
    setFzState(v);
    writeText(KEYS.agentFontSize, String(v));
  };
  const toggleFocus = () => {
    const on = !focusRef.current;
    focusRef.current = on;
    setFocusState(on);
    writeText(KEYS.agentFocus, on ? '1' : '');
  };
  const toggleFocusRef = useRef(toggleFocus);
  toggleFocusRef.current = toggleFocus;
  const asleep = useAsleep();
  useEffect(() => {
    if (asleep) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key.toLowerCase() === 'w' || e.code === 'KeyW')) {
        e.preventDefault();
        toggleFocusRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [asleep]);

  // ── 목록 위 버튼 ─────────────────────────────
  const scan = async () => {
    if (scanning) {
      return;
    }
    setScanning(true);
    try {
      const r = await api.issues.command('스캔');
      toast((r.result || '').split('\n')[0] ?? '', 'ok');
    } catch (e) {
      toast(`이슈를 가져오지 못했습니다: ${errorText(e)}`, 'err');
    }
    setScanning(false);
    void loadOverview();
  };
  const openNewIssue = async () => {
    if (niBusy.current) {
      return;
    }
    niBusy.current = true;
    try {
      await loadProjects(); // 열 때 먼저 다시 읽는다(실패하면 이전 목록)
    } finally {
      niBusy.current = false;
    }
    if (projRef.current.length === 0) {
      toast('대상 프로젝트가 없습니다. 설정 탭에서 먼저 등록해 주세요.', 'err');
      return;
    }
    setNiOpen((n) => n + 1);
  };
  const setProjFilter = (p: string) => {
    setProjFilterState(p);
    writeText(KEYS.agentProjFilter, p);
  };

  // 본문의 버튼이 부르는 것: 한 번 만든 함수가 지금의 함수를 부른다
  const actionsRef = useRef({ loadOverview });
  actionsRef.current = { loadOverview };
  const actions: DetailActions = useMemo(
    () => ({
      reloadOverview: () => actionsRef.current.loadOverview(),
      onWorkspace: toWorkspace,
    }),
    [],
  );

  const sessions = overview?.sessions ?? [];
  const filter = filterChoices(projects, sessions, projFilter);
  const shown = filter.value ? sessions.filter((s) => s.projectPath === filter.value) : sessions;
  const ready = data !== null && data.id === selId;
  return (
    <SplitBody storageKey={SCREEN} def={340} className={`scr-agent${focus ? ' focus' : ''}`}>
      <aside className="panel-card sidebar">
        <div className="cmdbtns">
          <button type="button" className="btn sm" id="btnNew" onClick={() => void openNewIssue()} title="GitHub 이슈를 여기서 등록합니다">
            <Plus />새 이슈
          </button>
          <button
            type="button"
            className="btn sm"
            id="btnList"
            onClick={() => setIlOpen(true)}
            title="GitHub 에 열려 있는 이슈를 보고 골라서 시작합니다(라벨이 없어도, 중단된 이슈 다시 시작도)"
          >
            <Search />
            이슈 목록
          </button>
          <button
            type="button"
            className="btn sm"
            id="btnScan"
            disabled={scanning}
            onClick={() => void scan()}
            title="라벨 이슈를 지금 바로 가져옵니다(평소에는 2분마다 자동)"
          >
            <Refresh />
            가져오기
          </button>
        </div>
        <div className="sec">
          <span>
            세션
            <span className="n" id="scount">
              {sessions.length}
            </span>
          </span>
          {filter.show ? (
            <select
              className={`in pfsel ${filter.value ? 'on' : ''}`}
              id="pfilter"
              title="프로젝트로 거르기"
              value={filter.value}
              onChange={(e) => setProjFilter(e.target.value)}
            >
              {filter.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <div className="slist" id="slist">
          {overview === null ? (
            <>
              <div className="skel" />
              <div className="skel" style={{ width: '70%' }} />
              <div className="skel" style={{ width: '85%' }} />
            </>
          ) : sessions.length === 0 ? (
            <div className="md-empty">
              세션이 없습니다.
              <br />
              라벨 <code>ai-fix</code> 이슈가 등록되면 자동으로 나타납니다.
            </div>
          ) : shown.length === 0 ? (
            <div className="md-empty">{repoName(filter.value)} 프로젝트의 세션이 없습니다.</div>
          ) : (
            shown.map((s) => (
              <SessionItem
                key={s.id}
                s={s}
                model={overview.running[String(s.id)]?.model ?? null}
                selected={s.id === selId}
                onSelect={onSelect}
              />
            ))
          )}
        </div>
      </aside>
      <main className="panel-card content" style={{ '--pz': FONT_SCALES[fz] } as CSSProperties}>
        {data === null ? (
          <div className="empty">
            <div className="art">
              <Clock size={30} />
            </div>
            <h3>세션을 선택하세요</h3>
            <p>왼쪽 목록에서 이슈를 고르면 진행 단계, 실시간 활동, 설계안과 변경 내용을 볼 수 있습니다.</p>
          </div>
        ) : (
          <div className="detail" ref={detailRef}>
            <Detail
              data={data}
              ready={ready}
              overview={overview}
              tab={tab}
              setTab={setTab}
              fz={fz}
              setFz={setFz}
              focus={focus}
              toggleFocus={toggleFocus}
              actions={actions}
            />
          </div>
        )}
      </main>
      <IssueListDialog
        open={ilOpen}
        projects={projects}
        projFilter={filter.value}
        onClose={() => setIlOpen(false)}
        onTargets={setProjects}
        onGoto={(id) => {
          setIlOpen(false);
          selectSession(id);
        }}
        reloadOverview={() => void loadOverview()}
      />
      <NewIssueDialog signal={niOpen} projects={projects} projFilter={filter.value} reloadOverview={() => void loadOverview()} />
    </SplitBody>
  );
}

/** 목록의 세션 한 줄(바뀐 줄만 다시 그린다) */
const SessionItem = memo(function SessionItem({
  s,
  model,
  selected,
  onSelect,
}: {
  readonly s: IssueSessionView;
  /** 지금 돌고 있으면 그 모델 */
  readonly model: string | null;
  readonly selected: boolean;
  readonly onSelect: (id: number) => void;
}) {
  return (
    <div className={`sitem st-${stateClass(s.state)} ${selected ? 'sel' : ''}`} onClick={() => onSelect(s.id)}>
      <div className="r1">
        <span className="ref">
          {model !== null ? <i className={`runmini m-${model}`} title={`${model} 실행 중`} /> : null}
          {repoName(s.projectPath)} <b>#{s.issueNumber}</b>
        </span>
        <span className={`badge ${stateClass(s.state)}`}>{stateName(s.state)}</span>
      </div>
      <div className="title" title={s.issueTitle ?? ''}>
        {s.issueTitle || '(제목 없음)'}
      </div>
      <div className="r3">
        <span>{ago(s.updatedAt)}</span>
        {s.feedbackRounds ? <span>피드백 {s.feedbackRounds}</span> : null}
        {s.prUrl ? <span>PR</span> : null}
      </div>
    </div>
  );
});
