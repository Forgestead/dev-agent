import type { FileResult, GitDiffResult, TreeResult, TurnDiffResult, WorkspaceViewError } from '@api/workspace.ts';
import { Fragment, type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { useEvery } from '../../lib/awake.tsx';
import { fmt } from '../../lib/format.ts';
import { KEYS, readJson, readText, writeJson, writeText } from '../../lib/storage.ts';
import { Ext, ListTree, Maximize, Pin, Refresh, Search, X } from '../../ui/icons.tsx';
import { forgetNames } from './Finder.tsx';
import { isMarkdown, mdDocCached } from './md-doc.ts';
import {
  ancestors,
  changedDirs,
  type ChangeKind,
  diffRows,
  dirOf,
  fileModes,
  folderMoved,
  initialMode,
  pushRecent,
  splitPath,
  type ViewMode,
} from './view.ts';

/**
 * 파일 패널: 폴더 트리 | 파일 보기(원문·마크다운 미리보기·git 변경분·그 요청의 변경). 대화 창과 별도 창(`#…&pop=1`)이 함께 쓴다.
 * 서버는 작업 공간 루트 안만 읽어 준다(읽기 전용, 경로는 루트 기준 상대 경로 '/').
 *
 * - 열어 둔 파일은 3초마다 수정 시각만 확인하고(`ifMtime`) 바뀌었으면 다시 읽는다. 작업 중이면 펼친 폴더도 6초마다 다시 읽는다.
 * - 조회는 순번을 매겨 늦게 온 옛 응답이 새 응답을 덮지 않게 한다. 파일을 처음부터 읽는 동안에는 수정 시각 확인을 보내지 않는다.
 * - 트리는 평소 접혀 있다가 버튼·경로를 누르면 파일 위에 겹쳐 뜨고(`treeopen`, 파일을 고르면 닫힘) 핀으로 옆에 고정(`pin`)한다.
 * - 문서 미리보기는 `md-doc.ts` 의 `mdDoc`(모든 글을 이스케이프 — 그 함수의 설명) 결과만 HTML 로 넣고, 그 안의 파일 링크(`data-open`)는
 *   위임 클릭으로 받는다.
 */

type Dir = TreeResult | WorkspaceViewError;
type Loaded<T> = T | WorkspaceViewError;

const isErr = (r: unknown): r is WorkspaceViewError => typeof (r as { error?: unknown } | null)?.error === 'string';

export interface PanelState {
  readonly dirs: ReadonlyMap<string, Dir>;
  readonly expanded: ReadonlySet<string>;
  readonly file: string | null;
  readonly data: FileResult | null;
  readonly err: string | null;
  readonly mode: ViewMode;
  readonly diff: Loaded<GitDiffResult> | null;
  /** 그 요청의 변경을 보는 차례 */
  readonly turn: number | null;
  readonly tdiff: Loaded<TurnDiffResult> | null;
  readonly treeOpen: boolean;
  readonly treePin: boolean;
}

const fresh = (pin: boolean): PanelState => ({
  dirs: new Map(),
  expanded: new Set(['']),
  file: null,
  data: null,
  err: null,
  mode: 'source',
  diff: null,
  turn: null,
  tdiff: null,
  treeOpen: false,
  treePin: pin,
});

export interface FilePanelApi {
  readonly st: PanelState;
  /** 지금 상태(이벤트 처리에서 — 다시 그리기 전 값까지) */
  readonly now: () => PanelState;
  readonly openFile: (path: string, mode?: ViewMode | null, turn?: number | null) => void;
  readonly toggleDir: (path: string) => void;
  readonly setMode: (m: ViewMode) => void;
  /** 펼친 폴더와 연 파일을 다시 읽는다 */
  readonly reload: () => void;
  readonly toggleTree: (on?: boolean) => void;
  readonly togglePin: () => void;
}

/**
 * 파일 패널 상태. `ws` 가 바뀌면 처음부터(마지막으로 연 파일을 다시 연다), `open` 이 켜지면 아직 읽지 않은 것을 읽는다.
 * `live`(작업 중) 이면 펼친 폴더를 주기적으로 다시 읽는다. `root`(작업 공간의 폴더 — 모르면 null)가 바뀌면 그 폴더 기준의
 * 기억(마지막으로 연 파일·최근 파일·파일 찾기 목록)을 버리고 처음부터 읽는다(등록 창에서 폴더를 바꾼 경우).
 */
export function useFilePanel(ws: number | null, open: boolean, live: boolean, root: string | null = null): FilePanelApi {
  const [st, setSt] = useState<PanelState>(() => fresh(readText(KEYS.wsTree) === 'pin'));
  const stRef = useRef(st);
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const liveRef = useRef(live);
  liveRef.current = live;
  const dirSeq = useRef(new Map<string, number>());
  const fileSeq = useRef(0);
  const fileBusy = useRef(false);
  const diffSeq = useRef(0);
  const tdiffSeq = useRef(0);
  const tick = useRef(0);
  const shownWs = useRef<number | null | undefined>(undefined);
  const shownRoot = useRef<string | null>(null);

  const update = (f: (s: PanelState) => PanelState) => {
    stRef.current = f(stRef.current);
    setSt(stRef.current);
  };

  const loadDir = async (dir: string) => {
    const w = wsRef.current;
    if (w === null) {
      return;
    }
    const my = (dirSeq.current.get(dir) ?? 0) + 1;
    dirSeq.current.set(dir, my);
    let d: Dir;
    try {
      d = await api.workspace.tree(w, dir);
    } catch {
      d = { error: '조회 실패' };
    }
    if (w !== wsRef.current || dirSeq.current.get(dir) !== my) {
      return;
    }
    update((s) => {
      const dirs = new Map(s.dirs);
      const expanded = new Set(s.expanded);
      if (isErr(d) && dir !== '') {
        dirs.delete(dir); // 없어진 폴더: 접는다
        expanded.delete(dir);
      } else {
        dirs.set(dir, d);
      }
      return { ...s, dirs, expanded };
    });
  };

  const loadDiff = async () => {
    const w = wsRef.current;
    const path = stRef.current.file;
    if (w === null || path === null) {
      return;
    }
    const my = ++diffSeq.current;
    let d: Loaded<GitDiffResult>;
    try {
      d = await api.workspace.diff(w, path);
    } catch {
      d = { error: '조회 실패' };
    }
    if (w === wsRef.current && path === stRef.current.file && my === diffSeq.current) {
      update((s) => ({ ...s, diff: d }));
    }
  };

  const loadTurnDiff = async () => {
    const w = wsRef.current;
    const { file: path, turn } = stRef.current;
    if (w === null || path === null || turn === null) {
      return;
    }
    const my = ++tdiffSeq.current;
    let d: Loaded<TurnDiffResult>;
    try {
      d = await api.workspace.turnDiff(turn, path);
    } catch {
      d = { error: '조회 실패' };
    }
    if (w === wsRef.current && path === stRef.current.file && turn === stRef.current.turn && my === tdiffSeq.current) {
      update((s) => ({ ...s, tdiff: d }));
    }
  };

  /** 파일 읽기. `force` 가 아니면 수정 시각만 확인한다(처음부터 읽는 중이면 보내지 않는다). */
  const loadFile = async (force: boolean) => {
    const w = wsRef.current;
    const s0 = stRef.current;
    const path = s0.file;
    if (w === null || path === null || (!force && fileBusy.current)) {
      return;
    }
    const my = ++fileSeq.current;
    if (force) {
      fileBusy.current = true;
    }
    const seen = !force && s0.data !== null ? s0.data.mtime : 0;
    let d: Loaded<FileResult> | null;
    try {
      d = await api.workspace.file(w, path, seen);
    } catch {
      d = null;
    } finally {
      if (force && my === fileSeq.current) {
        fileBusy.current = false;
      }
    }
    if (w !== wsRef.current || path !== stRef.current.file || my !== fileSeq.current || d === null) {
      return; // 그 사이 다른 파일을 열었거나 더 나중에 보낸 조회가 있다
    }
    if (isErr(d)) {
      update((s) => ({ ...s, err: d.error, data: null }));
      return;
    }
    if (d.unchanged === true) {
      return;
    }
    update((s) => ({ ...s, err: null, data: d }));
    if (stRef.current.mode === 'diff') {
      void loadDiff();
    }
  };

  const openFile = (path: string, mode: ViewMode | null = null, turn: number | null = null) => {
    const w = wsRef.current;
    if (w === null) {
      return;
    }
    writeText(KEYS.wsFilePrefix + w, path);
    writeJson(KEYS.wsRecentPrefix + w, pushRecent(readJson<unknown>(KEYS.wsRecentPrefix + w), path));
    const need: string[] = [];
    update((s) => {
      const expanded = new Set(s.expanded);
      for (const d of ancestors(path)) {
        if (!expanded.has(d)) {
          expanded.add(d);
          if (!s.dirs.has(d)) {
            need.push(d);
          }
        }
      }
      return {
        ...s,
        expanded,
        file: path,
        data: null,
        diff: null,
        err: null,
        turn,
        tdiff: null,
        mode: initialMode(path, mode, turn, readText(KEYS.wsMdMode)),
        treeOpen: s.treePin ? s.treeOpen : false,
      };
    });
    need.forEach((d) => void loadDir(d));
    if (turn !== null) {
      void loadTurnDiff();
    }
    void loadFile(true);
  };

  const toggleDir = (path: string) => {
    let load = false;
    update((s) => {
      const expanded = new Set(s.expanded);
      if (expanded.has(path)) {
        expanded.delete(path);
      } else {
        expanded.add(path);
        load = !s.dirs.has(path);
      }
      return { ...s, expanded };
    });
    if (load) {
      void loadDir(path);
    }
  };

  const setMode = (m: ViewMode) => {
    const s = stRef.current;
    if (isMarkdown(s.file) && (m === 'preview' || m === 'source')) {
      writeText(KEYS.wsMdMode, m);
    }
    update((x) => ({ ...x, mode: m, diff: m === 'diff' ? null : x.diff }));
    if (m === 'diff') {
      void loadDiff();
    } else if (m === 'turn' && s.tdiff === null) {
      void loadTurnDiff();
    }
  };

  /** 펼친 폴더(읽은 것)를 다시 읽는다 */
  const reloadDirs = () => {
    const s = stRef.current;
    [...s.expanded].filter((d) => d === '' || s.dirs.has(d)).forEach((d) => void loadDir(d));
  };

  const reload = () => {
    if (wsRef.current === null) {
      return;
    }
    reloadDirs();
    if (stRef.current.file !== null) {
      void loadFile(true);
    }
  };

  const toggleTree = (on?: boolean) => {
    update((s) => {
      if (s.treePin) {
        if (on === true) {
          return s;
        }
        writeText(KEYS.wsTree, null);
        return { ...s, treePin: false, treeOpen: false };
      }
      return { ...s, treeOpen: on ?? !s.treeOpen };
    });
  };

  const togglePin = () => {
    update((s) => {
      const pin = !s.treePin;
      writeText(KEYS.wsTree, pin ? 'pin' : null);
      return { ...s, treePin: pin, treeOpen: !pin };
    });
  };

  // 작업 공간이 바뀌면 처음부터(마지막으로 연 파일을 다시 연다). 패널이 열리면 아직 읽지 않은 것을 읽는다
  useEffect(() => {
    const moved = folderMoved(shownWs.current, shownRoot.current, ws, root);
    if (root !== null || shownWs.current !== ws) {
      shownRoot.current = root; // 같은 작업 공간에서 폴더를 잠깐 모를 때(목록 조회 실패)는 앞의 것을 둔다
    }
    if (moved && ws !== null) {
      writeText(KEYS.wsFilePrefix + ws, null);
      writeText(KEYS.wsRecentPrefix + ws, null);
      forgetNames(ws);
    }
    if (shownWs.current !== ws || moved) {
      shownWs.current = ws;
      dirSeq.current = new Map();
      fileSeq.current++;
      fileBusy.current = false;
      update((s) => ({ ...fresh(s.treePin) }));
      if (ws === null) {
        return;
      }
      const last = readText(KEYS.wsFilePrefix + ws);
      if (open) {
        void loadDir('');
        if (last !== null) {
          openFile(last);
        } else {
          update((s) => ({ ...s, treeOpen: true }));
        }
      } else if (last !== null) {
        update((s) => ({ ...s, file: last, mode: initialMode(last, null, null, readText(KEYS.wsMdMode)) }));
      }
      return;
    }
    if (open && ws !== null) {
      const s = stRef.current;
      if (!s.dirs.has('')) {
        void loadDir('');
      }
      if (s.file === null) {
        update((x) => ({ ...x, treeOpen: true }));
      } else if (s.data === null && s.err === null && !fileBusy.current) {
        // 닫혀 있는 동안 고른 파일(마지막으로 연 파일) — 막 연 파일을 읽는 중이면 다시 읽지 않는다
        openFile(s.file, s.mode === 'turn' ? null : s.mode, s.turn);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 작업 공간·폴더·열림이 바뀔 때만
  }, [ws, open, root]);

  // 열어 둔 파일은 3초마다 수정 시각만 확인, 작업 중이면 펼친 폴더도 6초마다(가려지면 쉰다)
  useEvery(
    () => {
      tick.current++;
      const s = stRef.current;
      if (s.file !== null && s.data !== null) {
        void loadFile(false);
      } else if (s.file !== null && s.data === null && s.err === null && !fileBusy.current) {
        void loadFile(true); // 연 파일 읽기가 실패했다(연결 오류) — 「불러오는 중…」에 머물지 않게 다시
      }
      if (liveRef.current && tick.current % 2 === 0) {
        reloadDirs();
      }
    },
    3000,
    open && ws !== null,
  );

  return { st, now: () => stRef.current, openFile, toggleDir, setMode, reload, toggleTree, togglePin };
}

// ---------------------------------------------------------------- 그리기

function Tree({
  st,
  changed,
  onPick,
}: {
  readonly st: PanelState;
  readonly changed: ReadonlyMap<string, ChangeKind>;
  readonly onPick: (e: MouseEvent) => void;
}) {
  const dirs = useMemo(() => changedDirs(changed), [changed]);
  const walk = (dir: string, depth: number): ReactNode => {
    const d = st.dirs.get(dir);
    const pad = { paddingLeft: 10 + depth * 14 };
    if (d === undefined) {
      return (
        <div className="fnote" style={pad}>
          불러오는 중…
        </div>
      );
    }
    if (isErr(d)) {
      return <div className="fnote">{d.error}</div>;
    }
    if (d.items.length === 0) {
      return (
        <div className="fnote" style={pad}>
          (비어 있음)
        </div>
      );
    }
    return (
      <>
        {d.items.map((x) => {
          const rowPad = { paddingLeft: 6 + depth * 14 };
          if (x.dir) {
            const isOpen = st.expanded.has(x.path);
            return (
              <Fragment key={x.path}>
                <div className="fr d" data-dir={x.path} style={rowPad} title={x.path}>
                  <span className="cv">{isOpen ? '▾' : '▸'}</span>
                  <span className="nm">{x.name}</span>
                  {dirs.has(x.path) ? <span className="chd" /> : null}
                </div>
                {isOpen ? walk(x.path, depth + 1) : null}
              </Fragment>
            );
          }
          const k = changed.get(x.path);
          return (
            <div key={x.path} className={`fr${x.path === st.file ? ' sel' : ''}`} data-file={x.path} style={rowPad} title={x.path}>
              <span className="cv" />
              <span className="nm">{x.name}</span>
              {k !== undefined ? <span className={`chd ${k}`} title={k === 'A' ? '이번에 새로 생김' : '이번에 수정됨'} /> : null}
            </div>
          );
        })}
        {d.more ? (
          <div className="fnote" style={pad}>
            … 항목이 많아 일부만 표시
          </div>
        ) : null}
      </>
    );
  };
  return (
    <div className="ftree" onClick={onPick}>
      {walk('', 0)}
    </div>
  );
}

const Empty = ({ children }: { readonly children: ReactNode }) => (
  <div className="fempty">
    <div>{children}</div>
  </div>
);

function DiffView({ d }: { readonly d: Loaded<GitDiffResult> | Loaded<TurnDiffResult> | null }) {
  if (d === null) {
    return <Empty>불러오는 중…</Empty>;
  }
  if (isErr(d)) {
    return <Empty>{d.error}</Empty>;
  }
  if (d.git !== true) {
    return (
      <Empty>
        이 폴더는 git 저장소가 아니어서(또는 아직 커밋이 없어서) 변경분을 비교할 수 없습니다.
        <br />
        바뀐 파일 목록은 답변 아래에 표시됩니다.
      </Empty>
    );
  }
  if (!d.diff?.trim()) {
    return (
      <Empty>
        {'untracked' in d && d.untracked === true
          ? '새 파일입니다(아직 커밋된 적 없음) — 전체가 새 내용입니다. 「원문」에서 보세요.'
          : '마지막 커밋과 같습니다(변경 없음).'}
      </Empty>
    );
  }
  const rows = diffRows(d.diff);
  return (
    <div className="fdiff">
      {rows.length === 0 ? (
        <div className="m">표시할 줄이 없습니다(바이너리이거나 내용 변경 없음)</div>
      ) : (
        rows.map((r, i) => (
          // 줄은 순서가 곧 정체다(diff 가 바뀌면 통째로 다시 그린다) — 그래서 key 가 줄 번호다
          <div key={i} className={r.k === '' ? undefined : r.k}>
            {r.text || ' '}
          </div>
        ))
      )}
      {d.truncated === true ? <div className="m">… 변경분이 길어 여기까지만 표시합니다</div> : null}
    </div>
  );
}

function TurnDiffView({ d }: { readonly d: Loaded<TurnDiffResult> | null }) {
  if (d !== null && !isErr(d) && !d.diff?.trim()) {
    return <Empty>내용은 그대로입니다(수정 시각만 바뀌었거나 글이 아닌 파일).</Empty>;
  }
  const kind =
    d !== null && !isErr(d)
      ? d.kind === 'A'
        ? '이 요청에서 새로 만든 파일입니다.'
        : d.kind === 'D'
          ? '이 요청에서 지운 파일입니다.'
          : ''
      : '';
  return (
    <>
      {kind !== '' ? (
        <div className="fdiff" style={{ paddingBottom: 0 }}>
          <div className="m">{kind}</div>
        </div>
      ) : null}
      <DiffView d={d} />
    </>
  );
}

function Source({ text }: { readonly text: string }) {
  const ln = useMemo(() => {
    const n = text.split('\n').length;
    let s = '';
    for (let i = 1; i <= n; i++) {
      s += `${i}\n`;
    }
    return s;
  }, [text]);
  return (
    <div className="fsrc">
      <pre className="ln">{ln}</pre>
      <pre className="cd">{text}</pre>
    </div>
  );
}

function View({ ws, st }: { readonly ws: number; readonly st: PanelState }) {
  const p = st.file;
  const d = st.data;
  if (p === null) {
    return (
      <div className="fempty" style={{ paddingLeft: 'min(340px, 50%)' }}>
        <div>
          폴더 트리에서 파일을 고르거나 <b>Ctrl+P</b> 로 이름을 찾으세요.
          <br />
          답변 아래의 「바뀐 파일」을 눌러도 여기에 열립니다.
        </div>
      </div>
    );
  }
  if (st.mode === 'turn' && st.turn !== null) {
    return <TurnDiffView d={st.tdiff} />; // 지워진 파일도 이 요청의 변경은 볼 수 있다
  }
  if (st.err !== null) {
    return <Empty>{st.err}</Empty>;
  }
  if (d === null) {
    return <Empty>불러오는 중…</Empty>;
  }
  if (d.image === true) {
    return (
      <div className="fimg">
        <img src={api.workspace.rawUrl(ws, p, d.mtime)} alt={d.name} />
      </div>
    );
  }
  if (d.tooBig === true) {
    return <Empty>파일이 커서({(d.size / 1048576).toFixed(1)} MB) 여기서는 열지 않습니다.</Empty>;
  }
  if (d.binary === true || d.text === undefined) {
    return <Empty>글이 아닌 파일이라 내용을 보여 주지 않습니다.</Empty>;
  }
  if (st.mode === 'diff') {
    return <DiffView d={st.diff} />;
  }
  if (st.mode === 'preview') {
    // mdDoc 은 모든 글을 이스케이프하고, 속성은 정해진 것만 만든다(md-doc.ts 의 설명·web/test/workspace.test.ts)
    return (
      <div
        className="doc"
        dangerouslySetInnerHTML={{ __html: mdDocCached(d.text, dirOf(p), ws, (path) => api.workspace.rawUrl(ws, path)) }}
      />
    );
  }
  return <Source text={d.text} />;
}

export function FilePanel({
  ws,
  panel,
  changed,
  pop,
  fmax,
  onMax,
  onPop,
  onClose,
  onFind,
}: {
  readonly ws: number | null;
  readonly panel: FilePanelApi;
  readonly changed: ReadonlyMap<string, ChangeKind>;
  /** 별도 창(크게·떼기·닫기 버튼이 없다) */
  readonly pop: boolean;
  readonly fmax: boolean;
  readonly onMax: () => void;
  readonly onPop: () => void;
  readonly onClose: () => void;
  readonly onFind: () => void;
}) {
  const { st } = panel;
  const p = st.file;
  const modes = p === null ? [] : fileModes(p, st.data, st.turn);
  // 고를 수 있는 탭에 지금 보기가 없으면 첫 탭으로 보인다(첫 탭은 「이 요청의 변경」·미리보기·원문 — 따로 읽을 것이 없다)
  const mode =
    (st.data?.text !== undefined || st.err !== null) && modes.length > 0 && !modes.some((m) => m[0] === st.mode)
      ? (modes[0]?.[0] ?? st.mode)
      : st.mode;
  const [dir, name] = p === null ? ['', ''] : splitPath(p);
  const d = st.data;
  const tip: Partial<Record<ViewMode, string>> = {
    diff: '마지막 커밋과 비교(git 저장소일 때)',
    turn: '이 요청이 이 파일을 바꾼 내용(요청 전 → 요청 후)',
  };

  const onTreeClick = (e: MouseEvent) => {
    const r = e.target instanceof Element ? e.target.closest('.fr') : null;
    if (!(r instanceof HTMLElement)) {
      return;
    }
    if (r.dataset.dir !== undefined) {
      panel.toggleDir(r.dataset.dir);
    } else if (r.dataset.file !== undefined) {
      panel.openFile(r.dataset.file);
    }
  };
  // 문서 미리보기의 파일 링크(data-open — mdDoc 이 만든 것): 그 파일을 연다
  const onViewClick = (e: MouseEvent) => {
    const a = e.target instanceof Element ? e.target.closest('[data-open]') : null;
    if (a instanceof HTMLElement && a.dataset.open !== undefined) {
      e.preventDefault();
      panel.openFile(a.dataset.open);
    }
  };
  const viewRef = useRef<HTMLDivElement>(null);
  // 다른 파일을 열면 맨 위부터
  useEffect(() => {
    viewRef.current?.scrollTo(0, 0);
  }, [p, mode]);

  return (
    <aside className={`wfiles${st.treePin ? ' pin' : st.treeOpen ? ' treeopen' : ''}`}>
      <div className="fbar">
        <button
          type="button"
          className={`icon-btn${st.treePin || st.treeOpen ? ' on' : ''}`}
          onClick={() => panel.toggleTree()}
          title="폴더 트리 — 파일을 고르면 닫힙니다(트리 안의 핀으로 옆에 고정)"
        >
          <ListTree />
        </button>
        <div
          className="fp"
          onClick={() => panel.toggleTree(true)}
          title={p === null ? '' : p + (d !== null ? `\n${(d.size / 1024).toFixed(1)} KB · ${fmt(d.mtime)} 수정` : '')}
        >
          {p === null ? null : (
            <>
              {dir}
              <b>{name}</b>
            </>
          )}
        </div>
        {modes.length > 0 ? (
          <div className="seg">
            {modes.map(([m, label]) => (
              <button type="button" key={m} className={`tab${m === mode ? ' sel' : ''}`} title={tip[m]} onClick={() => panel.setMode(m)}>
                {label}
              </button>
            ))}
          </div>
        ) : null}
        {pop ? null : (
          <>
            <button
              type="button"
              className={`icon-btn${fmax ? ' on' : ''}`}
              onClick={onMax}
              title="파일만 크게 보기 / 대화와 나란히 (Alt+Shift+P)"
            >
              <Maximize />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onPop}
              title="파일 보기를 별도 창으로 떼기(다른 모니터에 두고 대화와 나란히)"
            >
              <Ext size={15} />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} title="파일 패널 닫기 (Alt+P)">
              <X />
            </button>
          </>
        )}
      </div>
      <div className="fbody">
        <div className="ftw">
          <div className="fth">
            <button type="button" className="fq" onClick={onFind} title="파일 이름으로 찾기">
              <Search size={14} />
              <span>파일 찾기</span>
              <kbd>Ctrl+P</kbd>
            </button>
            <button type="button" className="icon-btn" onClick={panel.reload} title="새로 읽기">
              <Refresh />
            </button>
            <button
              type="button"
              className={`icon-btn${st.treePin ? ' on' : ''}`}
              onClick={panel.togglePin}
              title="트리를 옆에 고정 / 고정 풀기"
            >
              <Pin />
            </button>
          </div>
          {ws === null ? null : <Tree st={st} changed={changed} onPick={onTreeClick} />}
        </div>
        <div
          className="fview"
          ref={viewRef}
          onClick={onViewClick}
          // 겹쳐 뜬 트리는 바깥(파일)을 누르면 닫힌다
          onMouseDown={() => {
            if (st.treeOpen && !st.treePin && st.file !== null) {
              panel.toggleTree(false);
            }
          }}
        >
          {ws === null ? null : <View ws={ws} st={{ ...st, mode }} />}
        </div>
      </div>
    </aside>
  );
}
