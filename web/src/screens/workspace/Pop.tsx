import './workspace.css';

import { useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { useEvery } from '../../lib/awake.tsx';
import { KEYS, readText, writeJson } from '../../lib/storage.ts';
import { toast } from '../../ui/toast.tsx';
import { FilePanel, useFilePanel } from './FilePanel.tsx';
import { Finder } from './Finder.tsx';
import { SelAsk } from './SelAsk.tsx';
import { changedMap, type ChangeKind, followThread, isLiveTurn, parseHash, readPopOpen } from './view.ts';

const NO_CHANGES: ReadonlyMap<string, ChangeKind> = new Map();
/** 대화 상세를 활동 로그 없이 받는다(차례만 본다 — afterId 가 마지막 이벤트보다 크면 로그가 비어 온다) */
const NO_EVENTS = 999_999_999_999_999;

interface Follow {
  readonly live: boolean;
  readonly changed: ReadonlyMap<string, ChangeKind>;
}

/**
 * 파일 보기만 띄운 별도 창(`/workspace#w=<id>&pop=1` — 대화 창의 「별도 창으로 떼기」). 상단바·탭·다른 화면의 주기 조회 없이
 * 파일 패널만 창 가득 그린다(`main.tsx` 가 셸 대신 이것을 띄운다). 다른 모니터에 두고 대화와 나란히 보는 용도다.
 * - 대화 창이 연 파일(localStorage `ws.popopen` 의 `storage` 이벤트)을 따라 연다.
 * - 여기서 긁은 인용·파일 찾기의 「경로 넣기」는 `ws.quote` 로 대화 창 입력칸에 보낸다(두 창은 다른 문서라 `storage` 이벤트가 간다).
 * - 작업 공간의 대화(`followThread`)를 스스로 조회한다(작업 중 2초, 아니면 10초): 작업 중이면 펼친 폴더를 다시 읽고,
 *   끝나면 트리와 연 파일을 새로 읽고, 바뀐 파일 표시를 단다 — 대화 창과 같다.
 */
export function WorkspacePop({ hash }: { readonly hash: string }) {
  const ws = parseHash(hash).w;
  const [follow, setFollow] = useState<Follow>({ live: false, changed: NO_CHANGES });
  const followRef = useRef(follow);
  const polling = useRef(false);
  /** 작업 공간의 폴더(조회로 안다 — 등록 창에서 바꾸면 패널이 처음부터 읽는다) */
  const [root, setRoot] = useState<string | null>(null);
  const panel = useFilePanel(ws, true, follow.live, root);
  const panelRef = useRef(panel);
  panelRef.current = panel;

  const applyFollow = (next: Follow) => {
    const prev = followRef.current;
    const same =
      prev.live === next.live && prev.changed.size === next.changed.size && [...next.changed].every(([k, v]) => prev.changed.get(k) === v);
    if (same) {
      return; // 그대로면 다시 그리지 않는다
    }
    const was = prev.live;
    followRef.current = next;
    setFollow(next);
    if (was && !next.live) {
      panelRef.current.reload(); // 방금 끝났다: 트리와 연 파일을 새로 읽는다
    }
  };

  const poll = async () => {
    if (ws === null || polling.current) {
      return;
    }
    polling.current = true;
    try {
      const o = await api.workspaces();
      const row = o.enabled ? o.workspaces.find((x) => x.id === ws) : undefined;
      if (row !== undefined) {
        setRoot(row.path);
      }
      const t = followThread(row?.runningThread ?? null, readText(KEYS.wsThreadPrefix + ws));
      const d = t === null ? null : await api.workspace.thread(t, NO_EVENTS);
      if (d === null || d.workspaceId !== ws) {
        applyFollow({ live: false, changed: NO_CHANGES });
      } else {
        applyFollow({ live: isLiveTurn(d.turns.at(-1)), changed: changedMap(d.turns) });
      }
    } catch {
      // 다음 조회에서 다시
    } finally {
      polling.current = false;
    }
  };
  useEvery(() => poll(), follow.live ? 2000 : 10_000, ws !== null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [finder, setFinder] = useState(false);
  const [hideSel, setHideSel] = useState(0);

  // 창 제목: 작업 공간 이름
  useEffect(() => {
    if (ws === null) {
      document.title = '파일 · Dev Agent';
      return;
    }
    void api
      .workspaces()
      .then((d) => {
        const w = d.enabled ? d.workspaces.find((x) => x.id === ws) : undefined;
        document.title = `${w?.name ?? `작업 공간 #${ws}`} — 파일`;
      })
      .catch(() => {});
  }, [ws]);

  // 대화 창에서 연 파일
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== KEYS.wsPopOpen || e.newValue === null) {
        return;
      }
      let raw: unknown = null;
      try {
        raw = JSON.parse(e.newValue);
      } catch {
        return;
      }
      const d = readPopOpen(raw);
      if (d !== null && d.ws === ws) {
        panelRef.current.openFile(d.path, d.mode, d.turn);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [ws]);

  const sendQuote = (text: string, inline: boolean) => {
    if (ws === null) {
      return;
    }
    writeJson(KEYS.wsQuote, { ws, text, inline, at: Date.now() });
    toast('대화 창의 입력칸에 넣었습니다.', 'ok');
  };

  // 단축키: Ctrl+P 파일 찾기 · Esc 겹쳐 뜬 트리 닫기
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyP' || e.key.toLowerCase() === 'p') && ws !== null) {
        e.preventDefault();
        setFinder((f) => !f);
      } else if (e.key === 'Escape') {
        const s = panelRef.current.now();
        if (s.treeOpen && !s.treePin && s.file !== null) {
          panelRef.current.toggleTree(false);
        }
        setHideSel((n) => n + 1);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [ws]);

  return (
    <div className="scr-workspace pop" ref={rootRef}>
      <main className="panel-card wmain files">
        {ws === null ? (
          <div className="fempty">
            <div>주소에 작업 공간이 없습니다(#w=번호&amp;pop=1).</div>
          </div>
        ) : (
          <FilePanel
            ws={ws}
            panel={panel}
            changed={follow.changed}
            pop
            fmax={false}
            onMax={() => {}}
            onPop={() => {}}
            onClose={() => {}}
            onFind={() => setFinder(true)}
          />
        )}
      </main>
      {finder && ws !== null ? (
        <Finder
          ws={ws}
          mention={false}
          changed={follow.changed}
          onClose={() => setFinder(false)}
          onPick={(path, insert) => {
            setFinder(false);
            if (insert) {
              sendQuote(`\`${path}\` `, true);
            } else {
              panel.openFile(path);
            }
          }}
        />
      ) : null}
      <SelAsk root={rootRef} enabled file={() => panel.now().file} onQuote={(q) => sendQuote(q, false)} hideSignal={hideSel} />
    </div>
  );
}
