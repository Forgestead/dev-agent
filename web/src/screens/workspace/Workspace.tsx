import './workspace.css';

import type { WorkspaceOverview, WorkspaceRow, WorkspaceThreadRow } from '@api/lists.ts';
import type { WorkspaceThread, WorkspaceTurnView } from '@api/workspace.ts';
import {
  type ChangeEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { api, errorText } from '../../lib/api.ts';
import { useAsleep, useEvery } from '../../lib/awake.tsx';
import { useOnShow, useRefresh } from '../../lib/changes.ts';
import { ago } from '../../lib/format.ts';
import { KEYS, readJson, readText, writeJson, writeText } from '../../lib/storage.ts';
import type { ScreenProps } from '../../shell/screen-views.tsx';
import { shell } from '../../shell/shell.ts';
import { Folder, Gear, Plus, Send, Sidebar, Terminal, Warn } from '../../ui/icons.tsx';
import { SplitBody } from '../../ui/SplitBody.tsx';
import { toast } from '../../ui/toast.tsx';
import { type AskAct, Asks } from './Asks.tsx';
import { FilePanel, useFilePanel } from './FilePanel.tsx';
import { Finder } from './Finder.tsx';
import { RegisterIssue } from './RegisterIssue.tsx';
import { SelAsk } from './SelAsk.tsx';
import { DoneTurn, LiveTurn, type TurnActions } from './Turns.tsx';
import {
  appendQuote,
  changedMap,
  type Conv,
  cut,
  DRAFT_MARK,
  emptyConv,
  hashOf,
  insertPath,
  isLiveTurn,
  isMention,
  mergeConv,
  MODE_CLS,
  MODE_KO,
  modeTitle,
  parseHash,
  pickWorkspace,
  readDraft,
  readQuote,
  revertWhat,
  splitPct,
  threadDot,
  type ViewMode,
} from './view.ts';
import { type DialogOpen, WorkspaceDialog } from './WorkspaceDialog.tsx';

/**
 * 작업 공간 화면(옛 `workspace.html`): 왼쪽 작업 공간 목록(고른 것 아래에 대화 목록), 오른쪽 대화 | 파일 패널.
 * 주소 `#w=<작업 공간>&t=<대화>` 가 고른 것이다(알림 링크도 이 형식). 마지막으로 보던 것은 `ws.sel`·`ws.thread.<id>`.
 *
 * - 실시간 이벤트(SSE)를 쓰지 않고 폴링한다: 진행 중이면 2초마다 그 대화만(활동 로그 증분), 목록은 15초마다(가려지면 쉰다).
 *   대화 조회는 순번으로 늦게 온 옛 응답을 버리고, 처음부터 읽는 동안에는 증분 조회를 보내지도 받지도 않는다.
 * - 배치: 평소에는 대화와 파일 두 칸, 목록과 트리는 필요할 때 겹쳐 띄운다 — 목록 접기(`sideoff`, Alt+B, 머리줄 이름을 누르면 `sidepop`),
 *   파일 패널(Alt+P), 파일만 크게(`fmax`, Alt+Shift+P), 본문 폭 760px 미만이면 파일을 열 때 대화를 접는다(`narrow`), 대화 | 파일 경계
 *   `--chat-w`(작업 공간마다 `ws.split.<id>`). 클래스는 모두 화면 뿌리·본문에 붙인다(같은 문서의 다른 화면에 새지 않게).
 * - 파일 보기를 별도 창으로 뗄 수 있다(`#w=<id>&pop=1` — `Pop.tsx`). 떼어 둔 동안 여기서 여는 파일은 그 창에 연다(`ws.popopen`),
 *   그 창에서 긁은 인용은 이 창 입력칸으로 온다(`ws.quote`).
 * - 다른 화면이 넘겨준 글(`ws.draft` — 리서치·에이전트의 「작업 공간으로」)은 처음 열릴 때·다시 보일 때·다른 브라우저 탭이 썼을 때
 *   입력칸에 넣는다(보내는 것은 사용자). 같은 문서의 화면이 쓴 값은 `storage` 이벤트가 오지 않으므로 보일 때 읽는 것이 본 길이다.
 */
const SCREEN = 'workspace';
const HINTS = ['이 폴더가 어떤 구조인지 훑어보고 요약해 줘', '최근에 바뀐 내용을 정리해 줘', 'README 를 읽고 실행 방법을 알려 줘'];
const NARROW_PX = 760;

type Enabled = Extract<WorkspaceOverview, { enabled: true }>;
const enabledOf = (o: WorkspaceOverview | null): Enabled | null => (o !== null && o.enabled ? o : null);

export function Workspace({ hash }: ScreenProps) {
  const [ov, setOvState] = useState<WorkspaceOverview | null>(null);
  const ovRef = useRef<WorkspaceOverview | null>(null);
  const ovSeq = useRef(0);
  const [sel, setSelState] = useState<number | null>(null);
  const selRef = useRef<number | null>(null);
  const [threads, setThreadsState] = useState<readonly WorkspaceThreadRow[]>([]);
  const thSeq = useRef(0);
  const [conv, setConvState] = useState<Conv>(() => emptyConv(null));
  const convRef = useRef(conv);
  const convSeq = useRef(0);
  const convApplied = useRef(0);
  /** 처음부터 읽는 중인 대화 조회의 순번(그동안 증분 조회는 보내지도 받지도 않는다) */
  const fullPending = useRef<number | null>(null);
  /** 알린 확인·답한 확인(id) */
  const asked = useRef(new Set<number>());
  const decided = useRef(new Set<number>());
  const [text, setText] = useState('');
  const textRef = useRef(text);
  textRef.current = text;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** 다음 그리기 뒤 입력칸에 할 일(커서 옮기기·넘겨받은 글의 빈자리 고르기) */
  const afterText = useRef<((el: HTMLTextAreaElement) => void) | null>(null);
  const [model, setModelState] = useState(() => readText(KEYS.wsModel) ?? '');
  const modelRef = useRef(model);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [busyTurns, setBusyTurns] = useState<ReadonlySet<number>>(new Set());
  const busyRef = useRef(new Set<number>());
  const [projects, setProjects] = useState<readonly string[]>([]);
  const projSeq = useRef(0);
  /** 첫 목록을 받아 처음 고를 것까지 골랐다(그 전에는 주소 변경·넘겨받은 글을 미룬다) */
  const firstLoaded = useRef(false);
  /** 첫 목록 조회가 끝났을 때 풀리는 약속 — 처음 그릴 때의 조회와 주기 조회가 겹쳐 앞 것이 버려져도 실제로 반영된 조회를 기다린다 */
  const ready = useRef<{ readonly promise: Promise<void>; readonly resolve: () => void } | null>(null);
  if (ready.current === null) {
    let resolve = () => {};
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    ready.current = { promise, resolve };
  }
  const toldMissing = useRef<number | null>(null);
  const hashRef = useRef(hash);
  hashRef.current = hash;
  /** 이 화면이 마지막으로 주소에 쓴 #(아래 「처음 읽는 동안 바뀐 주소」에서 자기가 쓴 것을 빼려고) */
  const ownHash = useRef<string | null>(null);
  /** 처음 읽는 동안 밖에서 바뀐 주소(알림 링크 등) — 처음 읽기가 끝나면 그것으로 옮긴다 */
  const pendingHash = useRef<string | null>(null);
  const mountHash = useRef(hash);
  const setOwnHash = (h: string) => {
    ownHash.current = h;
    shell.setHash(SCREEN, h);
  };

  // ── 배치
  const [sideOff, setSideOff] = useState(() => {
    const p = readText(KEYS.wsSide);
    return p === null ? window.innerWidth < 1600 : p === '0';
  });
  const [sidePop, setSidePop] = useState(false);
  const [filesOpen, setFilesOpenState] = useState(() => {
    const p = readText(KEYS.wsFiles);
    return p === null ? window.innerWidth >= 1500 : p === '1';
  });
  const [fmax, setFmax] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const popWin = useRef<Window | null>(null);
  const [dlg, setDlg] = useState<DialogOpen | null>(null);
  const [riTurn, setRiTurn] = useState<WorkspaceTurnView | null>(null);
  const [finder, setFinder] = useState<{ readonly mention: number | null } | null>(null);
  const [hideSel, setHideSel] = useState(0);

  const info = enabledOf(ov);
  const list = info?.workspaces ?? [];
  const cur: WorkspaceRow | null = list.find((w) => w.id === sel) ?? null;
  const live = isLiveTurn(conv.turns.at(-1));
  const changed = useMemo(() => changedMap(conv.turns), [conv.turns]);
  const panel = useFilePanel(sel, filesOpen, live, cur?.path ?? null);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const asleep = useAsleep();
  const asleepRef = useRef(asleep);
  asleepRef.current = asleep;
  const offEff = sideOff && cur !== null;

  const putConv = (c: Conv) => {
    convRef.current = c;
    setConvState(c);
  };
  const putSel = (id: number | null) => {
    selRef.current = id;
    setSelState(id);
  };
  const setFilesOpen = (on: boolean) => {
    setFilesOpenState(on);
    writeText(KEYS.wsFiles, on ? '1' : '0');
    if (!on) {
      setFmax(false);
    }
  };
  const scrollBottom = () => {
    requestAnimationFrame(() => {
      const b = chatRef.current;
      if (b !== null) {
        b.scrollTop = b.scrollHeight;
        atBottom.current = true;
      }
    });
  };
  const markBusy = (id: number, on: boolean) => {
    if (on) {
      busyRef.current.add(id);
    } else {
      busyRef.current.delete(id);
    }
    setBusyTurns(new Set(busyRef.current));
  };

  // ── 조회 ─────────────────────────────

  const loadThreads = async (): Promise<readonly WorkspaceThreadRow[] | null> => {
    const id = selRef.current;
    if (id === null) {
      return null;
    }
    const my = ++thSeq.current;
    let d: WorkspaceThreadRow[];
    try {
      d = await api.workspace.threads(id);
    } catch {
      return null;
    }
    if (id !== selRef.current) {
      return null;
    }
    if (my === thSeq.current) {
      setThreadsState(d);
    }
    return d;
  };

  /**
   * 고른 대화를 읽는다. 처음부터(`inc=false`)면 활동 로그를 새로, 아니면 조회 커서 뒤의 것만. 없는 대화(지워졌거나 다른 작업 공간의 것)면
   * 알리고 새 대화로 둔다.
   */
  const loadThread = async (inc: boolean): Promise<void> => {
    const id = convRef.current.thread;
    const ws = selRef.current;
    if (id === null || ws === null || (inc && fullPending.current !== null)) {
      return;
    }
    const my = ++convSeq.current;
    if (!inc) {
      fullPending.current = my;
    }
    let d: WorkspaceThread | null | undefined;
    try {
      d = await api.workspace.thread(id, inc ? convRef.current.lastEv : 0);
    } catch {
      d = undefined; // 연결 실패 — 다음 주기에
    }
    if (!inc && fullPending.current === my) {
      fullPending.current = null;
    }
    if (
      id !== convRef.current.thread ||
      ws !== selRef.current ||
      my < convApplied.current ||
      (inc && fullPending.current !== null) ||
      d === undefined
    ) {
      return; // 그 사이 다른 대화로 옮겼거나, 나중에 보낸 조회가 먼저 반영됐거나, 처음부터 읽는 중이다
    }
    if (d === null || d.workspaceId !== ws) {
      toast(`대화 #${id} 를 찾을 수 없습니다 — 새 대화로 엽니다.`, 'err');
      selectThread(null);
      return;
    }
    convApplied.current = my;
    const was = isLiveTurn(convRef.current.turns.at(-1));
    const next = mergeConv(convRef.current, d, inc, decided.current);
    putConv(next);
    let fresh = false;
    for (const p of next.pending) {
      if (!asked.current.has(p.id)) {
        asked.current.add(p.id);
        fresh = true;
        toast(`확인이 필요합니다 — ${p.tool}${p.summary ? `: ${cut(p.summary, 60)}` : ''}`, 'warn');
      }
    }
    if (fresh) {
      void loadOverview(); // 왼쪽 목록의 「확인 대기」 점을 바로 켠다
    }
    if (was && !isLiveTurn(next.turns.at(-1))) {
      // 방금 끝났다: 목록의 상태·파일 패널 갱신
      void loadOverview();
      void loadThreads();
      panelRef.current.reload();
    }
  };

  const selectThread = (id: number | null) => {
    putConv(emptyConv(id));
    const ws = selRef.current;
    if (ws !== null) {
      writeText(KEYS.wsThreadPrefix + ws, id === null ? null : String(id));
    }
    setOwnHash(hashOf(ws, id));
    if (id !== null) {
      void loadThread(false).then(scrollBottom);
    }
    inputRef.current?.focus();
  };

  /** 작업 공간 선택. `threadId` 를 주지 않으면 실행 중인 대화 → 마지막으로 보던 대화 → 가장 최근 대화 순으로 연다. */
  const selectWs = async (id: number, threadId?: number | null): Promise<void> => {
    if (selRef.current !== id) {
      putSel(id);
      setThreadsState([]);
      putConv(emptyConv(null));
      setSidePop(false);
    }
    writeText(KEYS.wsSel, String(id));
    const rows = await loadThreads();
    if (id !== selRef.current) {
      return;
    }
    if (threadId !== undefined) {
      // 주소가 가리킨 대화: 최근 목록에 없어도 열어 본다(없으면 loadThread 가 알린다)
      if (threadId !== convRef.current.thread || !convRef.current.loaded) {
        selectThread(threadId);
      }
      return;
    }
    const w = enabledOf(ovRef.current)?.workspaces.find((x) => x.id === id);
    const t = w?.runningThread || Number(readText(KEYS.wsThreadPrefix + id)) || rows?.[0]?.id || null;
    selectThread(t !== null && (rows ?? []).some((x) => x.id === t) ? t : null);
  };

  const loadOverview = async (): Promise<void> => {
    const my = ++ovSeq.current;
    let d: WorkspaceOverview;
    try {
      d = await api.workspaces();
    } catch {
      return;
    }
    if (my !== ovSeq.current) {
      return;
    }
    ovRef.current = d;
    setOvState(d);
    if (!d.enabled) {
      ready.current?.resolve();
      return;
    }
    const all = d.workspaces;
    if (modelRef.current !== '' && !d.models.includes(modelRef.current)) {
      setModel(''); // 고를 수 없게 된 모델(저장해 둔 옛 값)
    }
    if (selRef.current !== null && !all.some((w) => w.id === selRef.current)) {
      // 고른 작업 공간이 사라졌다(다른 창에서 해제)
      putSel(null);
      setThreadsState([]);
      putConv(emptyConv(null));
      setOwnHash('');
      hashRef.current = ''; // 아래에서 옛 주소(#w=그 작업 공간)를 보고 「찾을 수 없습니다」를 띄우지 않게(다음 그리기 전이다)
    }
    if (selRef.current === null && all.length > 0) {
      const h = parseHash(hashRef.current);
      const pick = pickWorkspace(all, h.w, Number(readText(KEYS.wsSel)) || null);
      if (pick.missing !== null && toldMissing.current !== pick.missing) {
        toldMissing.current = pick.missing;
        toast(`작업 공간 #${pick.missing} 을(를) 찾을 수 없습니다.`, 'err');
      }
      if (pick.id !== null) {
        await selectWs(pick.id, pick.id === h.w && h.t !== null ? h.t : undefined);
      }
    }
    ready.current?.resolve();
  };

  const loadProjects = async () => {
    const seq = ++projSeq.current;
    try {
      const d = await api.projects.list();
      if (seq === projSeq.current && Array.isArray(d?.projects)) {
        setProjects(d.projects.map((p) => p.path));
      }
    } catch {
      // 이전 목록 그대로(대상 프로젝트가 없으면 「이슈로 등록」이 숨을 뿐)
    }
  };

  // ── 넘겨받은 글(ws.draft): 입력칸에 넣기만 하고 보내는 것은 사용자가
  const takeDraft = () => {
    const d = readDraft(readJson<unknown>(KEYS.wsDraft), Date.now());
    if (d === null) {
      return;
    }
    writeText(KEYS.wsDraft, null);
    if (selRef.current !== null) {
      selectThread(null);
    }
    setText(d.text);
    afterText.current = (el) => {
      el.focus();
      const mark = d.text.indexOf(DRAFT_MARK);
      if (mark >= 0) {
        el.setSelectionRange(mark, mark + DRAFT_MARK.length);
      }
      el.scrollTop = 0;
    };
    const many = (enabledOf(ovRef.current)?.workspaces.length ?? 0) > 1;
    toast(`${d.from} 을 입력칸에 넣었습니다 — ${many ? '작업 공간을 고르고 ' : ''}할 일을 적어 보내세요.`, 'ok');
  };

  useEffect(() => {
    void loadOverview();
    void (async () => {
      await ready.current?.promise;
      firstLoaded.current = true;
      const p = pendingHash.current;
      pendingHash.current = null;
      if (p !== null) {
        followHash(p);
      }
      takeDraft();
    })();
    void loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 처음 한 번
  }, []);
  useRefresh(['projects'], loadProjects);
  // 같은 문서의 다른 화면(리서치·에이전트)이 넘겨준 글은 storage 이벤트가 오지 않는다 — 다시 보일 때 읽는다
  useOnShow(() => {
    if (firstLoaded.current) {
      takeDraft();
    }
  });
  useEvery(() => {
    void loadOverview();
    if (!isLiveTurn(convRef.current.turns.at(-1))) {
      void loadThreads();
    }
  }, 15_000);
  useEvery(() => {
    const c = convRef.current;
    if (isLiveTurn(c.turns.at(-1))) {
      void loadThread(true);
    } else if (c.thread !== null && !c.loaded && fullPending.current === null) {
      void loadThread(false); // 처음 읽기가 실패했다(연결 오류) — 「불러오는 중…」에 머물지 않게 다시
    }
  }, 2000);

  // 주소의 #w=…&t=… 가 바뀌면(알림 링크·뒤로 가기) 그것으로. 목록에 없으면 목록을 새로 받아 한 번 더 보고, 그래도 없으면 알린다
  const followHash = (hash: string) => {
    const h = parseHash(hash);
    if (h.w === null || (h.w === selRef.current && h.t === convRef.current.thread)) {
      return;
    }
    const w = h.w;
    const has = () => enabledOf(ovRef.current)?.workspaces.some((x) => x.id === w) === true;
    if (has()) {
      void selectWs(w, h.t ?? undefined);
      return;
    }
    void (async () => {
      await loadOverview();
      if (has()) {
        void selectWs(w, h.t ?? undefined);
      } else if (toldMissing.current !== w) {
        toldMissing.current = w;
        toast(`작업 공간 #${w} 을(를) 찾을 수 없습니다.`, 'err');
      }
    })();
  };
  useEffect(() => {
    if (firstLoaded.current) {
      followHash(hash);
    } else if (hash !== mountHash.current && hash !== ownHash.current) {
      pendingHash.current = hash; // 처음 읽기가 끝나면 이것으로(처음 읽기가 고른 것이 주소를 덮어써도)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 주소가 바뀔 때만
  }, [hash]);

  // 다른 브라우저 탭이 넘겨준 글 · 떼어 낸 파일 창에서 긁은 인용. 듣는 것은 처음 한 번 걸고, 부르는 함수는 지금 그린 것을 쓴다
  // (처음 그린 addQuote 는 처음의 배치 — 파일만 크게·좁은 폭 — 를 보아 인용이 숨은 입력칸에 들어갔다)
  const storageRef = useRef<(e: StorageEvent) => void>(() => {});
  storageRef.current = (e: StorageEvent) => {
    if (e.newValue === null) {
      return;
    }
    if (e.key === KEYS.wsDraft && !asleepRef.current && firstLoaded.current) {
      takeDraft();
    } else if (e.key === KEYS.wsQuote && !asleepRef.current) {
      let raw: unknown = null;
      try {
        raw = JSON.parse(e.newValue);
      } catch {
        return;
      }
      const q = readQuote(raw);
      if (q !== null && q.ws === selRef.current) {
        writeText(KEYS.wsQuote, null);
        addQuote(q.text, q.inline);
      }
    }
  };
  useEffect(() => {
    const onStorage = (e: StorageEvent) => storageRef.current(e);
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // ── 입력칸 ─────────────────────────────

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el === null) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(240, Math.max(56, el.scrollHeight + 2))}px`;
    const fn = afterText.current;
    afterText.current = null;
    fn?.(el);
  }, [text, cur?.id]);

  const setModel = (m: string) => {
    modelRef.current = m;
    setModelState(m);
    writeText(KEYS.wsModel, m === '' ? null : m);
  };

  /** 입력칸이 보이게 한다(파일만 크게 보던 중이면 대화를 다시 편다). */
  const showChat = () => {
    if (fmax) {
      setFmax(false);
    }
    if (narrow && filesOpen) {
      setFilesOpen(false);
    }
  };
  const addQuote = (q: string, inline: boolean) => {
    const v = appendQuote(textRef.current, q, inline);
    setText(v);
    showChat();
    afterText.current = (el) => {
      el.focus();
      el.setSelectionRange(v.length, v.length);
      el.scrollTop = el.scrollHeight;
    };
  };
  const putPath = (path: string, mention: number | null) => {
    const el = inputRef.current;
    const r = insertPath(
      textRef.current,
      el?.selectionStart ?? textRef.current.length,
      el?.selectionEnd ?? textRef.current.length,
      path,
      mention,
    );
    setText(r.value);
    showChat();
    afterText.current = (x) => {
      x.focus();
      x.setSelectionRange(r.caret, r.caret);
    };
  };

  const onInput = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    // 입력칸에서 낱말 첫 글자로 @ 를 치면 파일 찾기가 열린다(Esc 로 닫으면 @ 는 그대로 남는다)
    const ne = e.nativeEvent as InputEvent;
    if (ne.data === '@' && !ne.isComposing && selRef.current !== null) {
      const pos = e.target.selectionStart - 1;
      if (isMention(e.target.value, pos)) {
        setFinder({ mention: pos });
      }
    }
  };

  const send = async () => {
    const w = cur;
    const q = text.trim();
    if (w === null || q === '' || sendingRef.current) {
      return;
    }
    if (live) {
      toast('앞선 요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 보내세요.', 'warn');
      return;
    }
    sendingRef.current = true;
    setSending(true);
    try {
      const r = await api.workspace.ask(w.id, q, convRef.current.thread, model);
      if (!r.ok) {
        toast(r.result || '요청을 접수하지 못했습니다.', 'err');
        return;
      }
      if (selRef.current !== w.id) {
        toast(`「${w.name}」 에 요청을 보냈습니다.`, 'ok'); // 보내는 사이 다른 작업 공간으로 옮겼다
        void loadOverview();
        return;
      }
      setText('');
      if (convRef.current.thread !== r.threadId) {
        putConv(emptyConv(r.threadId));
      }
      writeText(KEYS.wsThreadPrefix + w.id, String(r.threadId));
      setOwnHash(hashOf(w.id, r.threadId));
      await loadThread(false);
      scrollBottom();
      void loadOverview();
      void loadThreads();
    } catch (e) {
      toast(`요청을 보내지 못했습니다: ${errorText(e)}`, 'err');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const onKeyInput = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  // ── 차례·확인 ─────────────────────────────

  const abortTurn = async (id: number) => {
    if (busyRef.current.has(id) || !confirm('진행 중인 작업을 중단할까요?\n그때까지 고친 내용은 폴더에 그대로 남습니다.')) {
      return;
    }
    markBusy(id, true);
    try {
      const r = await api.workspace.abort(id);
      toast(r.result, r.ok ? '' : 'err');
    } catch {
      toast('중단 요청 실패', 'err');
    } finally {
      markBusy(id, false);
    }
    void loadThread(true);
  };

  const revertTurn = async (id: number) => {
    if (busyRef.current.has(id)) {
      return;
    }
    if (isLiveTurn(convRef.current.turns.at(-1))) {
      toast('요청을 처리하는 중에는 되돌릴 수 없습니다.', 'warn');
      return;
    }
    const t = convRef.current.turns.find((x) => x.id === id);
    if (t === undefined) {
      return;
    }
    if (
      !confirm(
        `이 요청이 바꾼 ${revertWhat(t.changed)} 요청 전 상태로 되돌릴까요?\n\n· 새로 만든 파일은 지우고, 고치거나 지운 파일은 요청 전 내용으로 돌려놓습니다.\n· 이 요청 뒤에 다시 바뀐 파일은 건드리지 않고 건너뜁니다.\n· 셸 명령이 폴더 밖에 한 일(설치·서버 변경 등)은 되돌리지 못합니다.`,
      )
    ) {
      return;
    }
    markBusy(id, true);
    try {
      const r = await api.workspace.revert(id);
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch {
      toast('되돌리기 요청 실패', 'err');
    } finally {
      markBusy(id, false);
    }
    await loadThread(false);
    panelRef.current.reload();
  };

  const decide = async (id: number, act: AskAct, message: string) => {
    if (decided.current.has(id)) {
      return;
    }
    decided.current.add(id);
    putConv({ ...convRef.current, pending: convRef.current.pending.filter((p) => p.id !== id) });
    let sent = false;
    try {
      const r = await api.workspace.decide(id, act !== 'deny', act === 'always', act === 'deny' && message !== '' ? message : null);
      sent = r.ok;
      if (!r.ok) {
        toast(r.result, 'warn');
      }
    } catch {
      toast('확인을 보내지 못했습니다 — 카드가 다시 뜨면 다시 답하세요', 'err');
    }
    if (!sent) {
      // 서버가 아직 기다리고 있으면 다음 조회에 카드가 다시 뜬다(이미 끝난 확인은 서버 목록에 없어 뜨지 않는다)
      decided.current.delete(id);
    }
    void loadThread(true);
    void loadOverview();
  };

  const turnActions = useRef<TurnActions>({ onAbort: () => {}, onCopy: () => {}, onRegister: () => {} });
  turnActions.current = {
    onAbort: (id) => void abortTurn(id),
    onCopy: (t) => {
      navigator.clipboard.writeText(t.answerMd ?? '').then(
        () => toast('답변을 복사했습니다', 'ok'),
        () => toast('복사 실패', 'err'),
      );
    },
    onRegister: (t) => setRiTurn(t),
  };
  const actions = useMemo<TurnActions>(
    () => ({
      onAbort: (id) => turnActions.current.onAbort(id),
      onCopy: (t) => turnActions.current.onCopy(t),
      onRegister: (t) => turnActions.current.onRegister(t),
    }),
    [],
  );

  // ── 파일 ─────────────────────────────

  const popAlive = () => popWin.current !== null && !popWin.current.closed;
  /** 파일 열기. 패널이 닫혀 있으면 연다. 파일 보기를 별도 창으로 떼어 두었으면 그 창에 연다. */
  const openFile = (path: string, mode: ViewMode | null = null, turn: number | null = null) => {
    const ws = selRef.current;
    if (ws === null) {
      return;
    }
    if (popAlive()) {
      writeJson(KEYS.wsPopOpen, { ws, path, mode, turn, at: Date.now() });
      return;
    }
    panel.openFile(path, mode, turn);
    if (!filesOpen) {
      setFilesOpen(true);
    }
  };
  const popOut = () => {
    const ws = selRef.current;
    if (ws === null) {
      return;
    }
    const f = panel.now().file;
    if (f !== null) {
      writeText(KEYS.wsFilePrefix + ws, f);
    }
    const w = window.open(`/workspace${hashOf(ws, null, true)}`, `da-ws-pop-${ws}`, 'popup,width=1180,height=920');
    if (w === null) {
      toast('새 창이 차단되었습니다. 브라우저의 팝업 허용을 확인하세요.', 'warn');
      return;
    }
    popWin.current = w;
    setFilesOpen(false);
  };

  // 대화 영역의 위임 클릭: 바뀐 파일(data-open·data-turn) · 되돌리기(data-revert)
  const onChatClick = (e: MouseEvent) => {
    const t = e.target instanceof Element ? e.target : null;
    if (t === null) {
      return;
    }
    const rv = t.closest('[data-revert]');
    if (rv instanceof HTMLElement) {
      void revertTurn(Number(rv.dataset.revert));
      return;
    }
    const a = t.closest('[data-open]');
    if (a instanceof HTMLElement && a.dataset.open !== undefined) {
      e.preventDefault();
      openFile(a.dataset.open, null, Number(a.dataset.turn) || null);
    }
  };

  // ── 배치 ─────────────────────────────

  const toggleSide = () => {
    const off = !sideOff;
    setSideOff(off);
    setSidePop(false);
    writeText(KEYS.wsSide, off ? '0' : '1');
  };
  // 겹쳐 뜬 목록은 대화를 고르거나 바깥을 누르면 닫힌다
  useEffect(() => {
    if (!sidePop) {
      return;
    }
    const onDown = (e: Event) => {
      if (e.target instanceof Element && e.target.closest('.wside, .whead .wt, .btnside, dialog') === null) {
        setSidePop(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [sidePop]);

  // 본문 폭이 좁으면(창이 작거나 목록을 펴 둔 경우) 파일을 열 때 대화를 접는다 — 화면 폭이 아니라 본문 폭 기준
  useEffect(() => {
    const m = mainRef.current;
    if (m === null || typeof ResizeObserver === 'undefined') {
      return;
    }
    const ro = new ResizeObserver(() => {
      if (m.clientWidth > 0) {
        setNarrow(m.clientWidth < NARROW_PX);
      }
    });
    ro.observe(m);
    return () => ro.disconnect();
  }, []);

  // 대화 | 파일 경계: 작업 공간마다 기억(더블클릭 = 기본)
  const applySplit = () => {
    const ws = selRef.current;
    const v = (ws !== null ? readText(KEYS.wsSplitPrefix + ws) : null) ?? readText(KEYS.wsSplit);
    const m = mainRef.current;
    if (m === null) {
      return;
    }
    if (v !== null && Number(v) > 0) {
      m.style.setProperty('--chat-w', `${Number(v)}%`);
    } else {
      m.style.removeProperty('--chat-w');
    }
  };
  useLayoutEffect(applySplit, [sel]);
  const onSplitDown = (e: PointerEvent<HTMLDivElement>) => {
    const h = e.currentTarget;
    const m = mainRef.current;
    if (e.button !== 0 || m === null) {
      return;
    }
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add('drag');
    document.body.classList.add('resizing');
    const r = m.getBoundingClientRect();
    let pct = 0;
    const move = (ev: globalThis.PointerEvent) => {
      pct = splitPct(ev.clientX, r.left, r.width);
      m.style.setProperty('--chat-w', `${pct.toFixed(1)}%`);
    };
    const up = () => {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      h.removeEventListener('pointercancel', up);
      h.classList.remove('drag');
      document.body.classList.remove('resizing');
      if (pct > 0) {
        writeText(KEYS.wsSplit, pct.toFixed(1));
        if (selRef.current !== null) {
          writeText(KEYS.wsSplitPrefix + selRef.current, pct.toFixed(1));
        }
      }
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
    h.addEventListener('pointercancel', up);
  };

  // 새 내용이 오면 맨 아래를 보고 있던 경우에만 따라 내려간다
  useLayoutEffect(() => {
    const b = chatRef.current;
    if (b !== null && atBottom.current) {
      b.scrollTop = b.scrollHeight;
    }
  }, [conv]);

  // ── 단축키(보이는 동안만): Alt+B 목록 · Alt+P 파일 패널 · Alt+Shift+P 파일만 크게 · Ctrl+P 파일 찾기 · Esc 겹쳐 뜬 것 닫기
  const keyRef = useRef<(e: globalThis.KeyboardEvent) => void>(() => {});
  keyRef.current = (e) => {
    const k = e.key.toLowerCase();
    const alt = e.altKey && !e.ctrlKey && !e.metaKey;
    if (alt && (e.code === 'KeyP' || k === 'p')) {
      e.preventDefault();
      if (e.shiftKey) {
        if (!filesOpen) {
          setFilesOpen(true);
        }
        setFmax((v) => !v);
      } else {
        setFilesOpen(!filesOpen);
      }
    } else if (alt && (e.code === 'KeyB' || k === 'b')) {
      e.preventDefault();
      toggleSide();
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyP' || k === 'p') && selRef.current !== null) {
      e.preventDefault(); // 인쇄 창이 뜨지 않게
      if (rootRef.current?.querySelector('dialog[open]') == null) {
        setFinder((f) => (f === null ? { mention: null } : null));
      }
    } else if (e.key === 'Escape' && rootRef.current?.querySelector('dialog[open]') == null) {
      if (finder !== null) {
        setFinder(null);
      } else if (sidePop) {
        setSidePop(false);
      } else {
        const s = panel.now();
        if (s.treeOpen && !s.treePin && s.file !== null) {
          panel.toggleTree(false);
        }
      }
      setHideSel((n) => n + 1);
    }
  };
  useEffect(() => {
    if (asleep) {
      return;
    }
    const onKey = (e: globalThis.KeyboardEvent) => keyRef.current(e);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [asleep]);
  // 가려지면 겹쳐 뜬 것을 닫는다(파일 찾기·목록)
  useEffect(() => {
    if (asleep) {
      setFinder(null);
      setSidePop(false);
    }
  }, [asleep]);

  // ── 그리기 ─────────────────────────────

  const th = threads.find((t) => t.id === conv.thread);
  const off = ov !== null && !ov.enabled;
  const rootCls = `scr-workspace${offEff ? ' sideoff' : ''}${offEff && sidePop ? ' sidepop' : ''}`;
  const lastTurn = conv.turns.at(-1);
  return (
    <SplitBody storageKey={SCREEN} def={320} className={rootCls}>
      <div className="wroot" ref={rootRef} style={{ display: 'contents' }}>
        <aside className="panel-card wside">
          <button
            type="button"
            className="btn add"
            disabled={off}
            onClick={() => setDlg({ editId: null, n: Date.now() })}
            title="작업할 폴더를 등록합니다"
          >
            <Plus />
            작업 공간 추가
          </button>
          <div className="sec">
            <span>
              작업 공간<span className="n">{list.length}</span>
            </span>
          </div>
          <div className="wlist" id="wsList">
            {ov === null ? (
              <>
                <div className="skel" />
                <div className="skel" style={{ width: '70%' }} />
              </>
            ) : !ov.enabled ? (
              <div className="wnone">
                작업 공간이 꺼져 있습니다.
                <br />
                {ov.reason}
              </div>
            ) : list.length === 0 ? (
              <div className="wnone">
                등록된 작업 공간이 없습니다.
                <br />
                위의 「작업 공간 추가」로 폴더를 등록하세요.
              </div>
            ) : (
              list.map((w) => (
                <div key={w.id} className={`wsp${w.id === sel ? ' sel' : ''}${w.exists ? '' : ' gone'}`}>
                  <div className="wh" onClick={() => void selectWs(w.id)} title={`${w.path}${w.exists ? '' : '\n폴더가 없습니다'}`}>
                    <div className="wn">
                      <b>{w.name}</b>
                      <span>&lrm;{w.path}</span>
                    </div>
                    {w.waiting ? (
                      <span className="wdot ask" title="확인을 기다리는 중" />
                    ) : w.runningThread !== null ? (
                      <span className="wdot" title="작업 중" />
                    ) : null}
                    <button
                      type="button"
                      className="wgear"
                      title="설정"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDlg({ editId: w.id, n: Date.now() });
                      }}
                    >
                      <Gear />
                    </button>
                  </div>
                  {w.id === sel ? (
                    <div className="wths">
                      <div
                        className={`wth new${conv.thread === null ? ' sel' : ''}`}
                        onClick={() => {
                          selectThread(null);
                          setSidePop(false);
                        }}
                      >
                        <Plus size={13} />
                        <span className="tt">새 대화</span>
                      </div>
                      {threads.map((t) => (
                        <div
                          key={t.id}
                          className={`wth${t.id === conv.thread ? ' sel' : ''}`}
                          title={cut(t.title, 300)}
                          onClick={() => {
                            selectThread(t.id);
                            setSidePop(false);
                          }}
                        >
                          <span className={`ts ${threadDot(t.state)}`} />
                          <span className="tt">{cut(t.title, 60)}</span>
                          <span className="tw">{ago(t.updatedAt)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </aside>

        <main className={`panel-card wmain${filesOpen ? ' files' : ''}${fmax ? ' fmax' : ''}${narrow ? ' narrow' : ''}`} ref={mainRef}>
          <div className="wcol">
            {cur !== null ? (
              <div className="whead">
                <button
                  type="button"
                  className={`icon-btn btnside${offEff ? '' : ' on'}`}
                  onClick={toggleSide}
                  title="작업 목록 접기/펴기 (Alt+B)"
                >
                  <Sidebar />
                </button>
                <div
                  className="wt"
                  onClick={() => {
                    if (offEff) {
                      setSidePop((v) => !v);
                    }
                  }}
                  title={offEff ? `${cur.path}\n누르면 작업 공간·대화 목록이 열립니다` : cur.path}
                >
                  <b className="wname">{cur.name}</b>
                  <span className="wpath">{offEff ? (th !== undefined ? cut(th.title, 70) : '새 대화') : cur.path}</span>
                </div>
                <span className={`badge ${MODE_CLS[cur.mode] ?? ''}`} title={modeTitle(cur)}>
                  {MODE_KO[cur.mode] ?? cur.mode}
                </span>
                <select
                  className="in"
                  id="wsModel"
                  title="이 요청에 쓸 모델"
                  value={info?.models.includes(model) === true ? model : ''}
                  onChange={(e) => setModel(e.target.value)}
                >
                  <option value="">기본 ({info?.defaultModel ?? ''})</option>
                  {(info?.models ?? []).map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={`icon-btn${filesOpen ? ' on' : ''}`}
                  onClick={() => setFilesOpen(!filesOpen)}
                  title="파일 패널 열기/닫기 (Alt+P)"
                >
                  <Folder />
                </button>
              </div>
            ) : null}
            {cur !== null && !cur.exists ? (
              <div className="callout warn wwarn">
                <span className="ic">
                  <Warn />
                </span>
                <span>
                  폴더가 없습니다: <b>{cur.path}</b> — 옮겼다면 설정(톱니바퀴)에서 경로를 고치세요.
                </span>
              </div>
            ) : cur !== null && info?.limited === true ? (
              <div className="callout warn wwarn">
                <span className="ic">
                  <Warn />
                </span>
                <span>
                  Claude 사용량 한도에 걸려 있습니다{info.limitUntil ? ` (리셋 ${info.limitUntil})` : ''}. 리셋 뒤에 보낼 수 있습니다.
                </span>
              </div>
            ) : null}
            <div
              className="wchat"
              id="wsChat"
              ref={chatRef}
              onClick={onChatClick}
              onScroll={() => {
                const b = chatRef.current;
                if (b !== null) {
                  atBottom.current = b.scrollHeight - b.scrollTop - b.clientHeight < 90;
                }
              }}
            >
              {cur === null ? (
                <div className="wempty">
                  <div className="wic">
                    <Terminal size={22} />
                  </div>
                  <b>작업 공간</b>
                  <div>
                    {off ? (
                      '작업 공간이 꺼져 있습니다.'
                    ) : (
                      <>
                        폴더를 등록하면 그 폴더에서 Claude 세션과 대화하며 일할 수 있습니다 — 파일 수정, 명령·실험 실행, 질문.
                        <br />
                        이슈를 만들지 않고 바로 소통하며 처리하는 길이고, 대화는 작업 공간마다 따로 이어집니다.
                      </>
                    )}
                  </div>
                  {off || ov === null ? null : (
                    <button type="button" className="btn primary" onClick={() => setDlg({ editId: null, n: Date.now() })}>
                      <Plus />
                      작업 공간 추가
                    </button>
                  )}
                </div>
              ) : conv.turns.length === 0 ? (
                conv.thread !== null ? (
                  <div className="wempty">
                    <div>불러오는 중…</div>
                  </div>
                ) : (
                  <div className="wempty">
                    <div className="wic">
                      <Terminal size={22} />
                    </div>
                    <b>{cur.name}</b>
                    <div>
                      이 폴더에서 할 일을 적으면 세션이 바로 시작합니다. 같은 대화는 맥락을 이어 가고, 왼쪽의 「새 대화」는 새 세션으로
                      시작합니다.
                      <br />
                      실행 방식: <b>{MODE_KO[cur.mode] ?? cur.mode}</b>
                      {cur.mode === 'ask' ? ' — 파일 수정·명령 실행 전에 여기서 허용/거부를 묻습니다.' : ' — 확인 없이 바로 진행됩니다.'}
                      {cur.skills.length > 0 ? (
                        <>
                          <br />
                          스킬: {cur.skills.join(', ')}
                        </>
                      ) : null}
                    </div>
                    <div className="whints">
                      {HINTS.map((x) => (
                        <button
                          type="button"
                          key={x}
                          className="chip"
                          onClick={() => {
                            setText(x);
                            afterText.current = (el) => el.focus();
                          }}
                        >
                          {x}
                        </button>
                      ))}
                    </div>
                  </div>
                )
              ) : (
                conv.turns.map((t) => (
                  <div key={t.id} className="wturn">
                    <div className="wq">
                      <div className="bub">{t.question}</div>
                    </div>
                    {isLiveTurn(t) ? (
                      <LiveTurn
                        t={t}
                        events={t === lastTurn ? conv.events : []}
                        running={conv.running}
                        aborting={busyTurns.has(t.id)}
                        actions={actions}
                      />
                    ) : (
                      <DoneTurn t={t} canRegister={projects.length > 0} reverting={busyTurns.has(t.id)} actions={actions} />
                    )}
                  </div>
                ))
              )}
            </div>
            {cur !== null ? <Asks pending={conv.pending} onDecide={(id, act, msg) => void decide(id, act, msg)} /> : null}
            {cur !== null ? (
              <div className="winput">
                <textarea
                  className="in"
                  id="wsIn"
                  ref={inputRef}
                  rows={2}
                  placeholder="이 폴더에서 할 일을 적으세요. 예) 3장 실험 결과 표를 최신 로그로 다시 채워 줘   (Enter 전송 · Shift+Enter 줄바꿈 · @ 파일 넣기)"
                  value={text}
                  onChange={onInput}
                  onKeyDown={onKeyInput}
                />
                <button
                  type="button"
                  className="btn primary"
                  id="wsSend"
                  title="보내기 (Enter)"
                  disabled={live || sending || !cur.exists}
                  onClick={() => void send()}
                >
                  <Send />
                </button>
              </div>
            ) : null}
          </div>
          <div
            className="wsplit"
            title="끌어서 대화·파일 폭 조절 · 더블클릭하면 기본 폭"
            onPointerDown={onSplitDown}
            onDoubleClick={() => {
              writeText(KEYS.wsSplit, null);
              if (selRef.current !== null) {
                writeText(KEYS.wsSplitPrefix + selRef.current, null);
              }
              applySplit();
            }}
          />
          <FilePanel
            ws={sel}
            panel={panel}
            changed={changed}
            pop={false}
            fmax={fmax}
            onMax={() => setFmax((v) => !v)}
            onPop={popOut}
            onClose={() => setFilesOpen(false)}
            onFind={() => {
              if (selRef.current !== null) {
                setFinder({ mention: null });
              }
            }}
          />
        </main>

        {finder !== null && sel !== null ? (
          <Finder
            ws={sel}
            mention={finder.mention !== null}
            changed={changed}
            onClose={() => {
              const m = finder.mention;
              setFinder(null);
              if (m !== null) {
                inputRef.current?.focus();
              }
            }}
            onPick={(path, insert) => {
              const m = finder.mention;
              setFinder(null);
              if (insert) {
                putPath(path, m);
              } else {
                openFile(path);
              }
            }}
          />
        ) : null}
        <SelAsk root={rootRef} enabled={!asleep} file={() => panel.now().file} onQuote={(q) => addQuote(q, false)} hideSignal={hideSel} />
        <WorkspaceDialog
          open={dlg}
          list={list}
          skills={info?.skills ?? []}
          mcpServers={info?.mcpServers ?? []}
          onSaved={(id, isNew) => {
            void (async () => {
              await loadOverview();
              if (isNew) {
                await selectWs(id, null);
              }
            })();
          }}
          onRemoved={(id) => {
            writeText(KEYS.wsThreadPrefix + id, null);
            if (selRef.current === id) {
              putSel(null);
              setThreadsState([]);
              putConv(emptyConv(null));
              setOwnHash('');
            }
            void loadOverview();
          }}
        />
        <RegisterIssue turn={riTurn} wsName={cur?.name ?? null} projects={projects} onClose={() => setRiTurn(null)} />
      </div>
    </SplitBody>
  );
}
