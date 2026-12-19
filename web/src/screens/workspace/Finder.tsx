import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { KEYS, readJson } from '../../lib/storage.ts';
import { type ChangeKind, finderList, recentList, splitPath } from './view.ts';

/**
 * 파일 찾기(Ctrl+P · 입력칸의 `@`): 폴더 전체의 파일 경로(`/names`)를 한 번 받아 30초 기억하고 화면에서 거른다(타자마다 서버를 부르지 않는다).
 * Enter 로 열고, Shift+Enter(또는 `@` 로 열었으면 Enter)로 입력칸에 경로를 넣는다. Esc·바깥 누르기로 닫는다.
 */
const CACHE_MS = 30_000;
const cache = new Map<number, { readonly files: readonly string[]; readonly more: boolean; readonly at: number }>();

/** 기억해 둔 파일 목록을 버린다(작업 공간의 폴더가 바뀌었을 때). */
export function forgetNames(ws: number): void {
  cache.delete(ws);
}

export function Finder({
  ws,
  mention,
  changed,
  onClose,
  onPick,
}: {
  readonly ws: number;
  /** 입력칸의 `@` 로 열었다(고르면 경로를 넣는다) */
  readonly mention: boolean;
  readonly changed: ReadonlyMap<string, ChangeKind>;
  readonly onClose: () => void;
  /** 고른 파일. `insert` 면 입력칸에 경로를 넣는다 */
  readonly onPick: (path: string, insert: boolean) => void;
}) {
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  const [names, setNames] = useState(() => cache.get(ws) ?? null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    input.current?.focus();
    const c = cache.get(ws);
    if (c !== undefined && Date.now() - c.at < CACHE_MS) {
      return;
    }
    let live = true;
    void (async () => {
      try {
        const d = await api.workspace.names(ws);
        if ('files' in d) {
          const v = { files: d.files, more: d.more, at: Date.now() };
          cache.set(ws, v);
          if (live) {
            setNames(v);
          }
          return;
        }
      } catch {
        // 아래에서 빈 목록
      }
      if (live) {
        setNames((n) => n ?? { files: [], more: false, at: 0 });
      }
    })();
    return () => {
      live = false;
    };
  }, [ws]);

  const shown = names === null ? [] : finderList(names.files, q, recentList(readJson<unknown>(KEYS.wsRecentPrefix + ws)), changed);
  const at = Math.min(cur, Math.max(0, shown.length - 1));

  useLayoutEffect(() => {
    list.current?.querySelector('.qr.sel')?.scrollIntoView({ block: 'nearest' });
  }, [at, q]);

  const pick = (i: number, insert: boolean) => {
    const p = shown[i];
    if (p !== undefined) {
      onPick(p, mention || insert);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) {
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = shown.length;
      if (n > 0) {
        setCur((at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(at, e.shiftKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // 화면의 Esc(겹쳐 뜬 목록·트리 닫기)까지 가지 않게
      onClose();
    }
  };

  return (
    <div
      className="qo"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="qbox">
        <input
          className="in"
          ref={input}
          autoComplete="off"
          spellCheck={false}
          placeholder={mention ? '요청에 넣을 파일 이름…' : '파일 이름으로 찾기…'}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setCur(0);
          }}
          onKeyDown={onKey}
        />
        <div className="qlist" ref={list}>
          {names === null ? (
            <div className="qnone">파일 목록을 읽는 중…</div>
          ) : shown.length === 0 ? (
            <div className="qnone">{names.files.length > 0 ? '맞는 파일이 없습니다.' : '파일이 없습니다.'}</div>
          ) : (
            shown.map((p, i) => {
              const [dir, name] = splitPath(p);
              const k = changed.get(p);
              return (
                <div key={p} className={`qr${i === at ? ' sel' : ''}`} onClick={(e) => pick(i, e.shiftKey)} title={p}>
                  <b>{name}</b>
                  <span>{dir.replace(/\/$/, '')}</span>
                  {k !== undefined ? <i>{k === 'A' ? '새 파일' : '수정됨'}</i> : null}
                </div>
              );
            })
          )}
        </div>
        <div className="qft">
          <span>
            <kbd>Enter</kbd> {mention ? '경로 넣기' : '열기'}
          </span>
          {mention ? null : (
            <span>
              <kbd>Shift+Enter</kbd> 입력칸에 경로 넣기
            </span>
          )}
          <span>
            <kbd>Esc</kbd> 닫기
          </span>
          <span style={{ marginLeft: 'auto' }}>
            {names !== null && names.files.length > 0
              ? `파일 ${names.files.length.toLocaleString()}개${names.more ? '+ (많아서 일부만)' : ''}`
              : ''}
          </span>
        </div>
      </div>
    </div>
  );
}
