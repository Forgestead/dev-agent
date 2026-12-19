import type { IssueEventView } from '@api/common.ts';
import { useEffect, useRef, useSyncExternalStore } from 'react';

import { useAsleep } from './awake.tsx';

/**
 * 실시간 이벤트(SSE `/api/agent/stream` — 이슈·리서치·작업 공간의 활동 로그가 한 스트림으로 온다. 화면이 `sessionId` 로 거른다).
 * 연결은 그 화면이 보이는 동안만 연다 — 가려진 화면은 쉬고(옛 `UI.every` 와 같은 규칙), 다시 보이면 새로 붙는다.
 * 그동안 놓친 이벤트는 화면이 다시 보일 때 조회로 채운다(`afterId`). 브라우저는 호스트당 연결을 6개까지만 연다.
 *
 * 연결 상태는 상단바의 「실시간」 칩(옛 화면이 상단바에 넣던 `#live`)이 보인다 — 화면 id 마다 하나.
 */
export type LiveState = 'connecting' | 'on' | 'retry';

/** 서버가 거절해 닫힌 연결을 다시 붙기까지(2초에서 두 배씩, 30초까지) */
const RETRY_MS = 2000;
const RETRY_MAX_MS = 30_000;

const listeners = new Set<() => void>();
let live: Readonly<Record<string, LiveState>> = {};

function setLive(screen: string, st: LiveState | null): void {
  if ((live[screen] ?? null) === st) {
    return;
  }
  const next = { ...live };
  if (st === null) {
    delete next[screen];
  } else {
    next[screen] = st;
  }
  live = next;
  listeners.forEach((fn) => fn());
}

// 구독 함수는 하나로(그릴 때마다 새 함수를 넘기면 React 가 매번 풀었다 다시 건다)
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => live;

/** 화면의 실시간 연결 상태(연결하지 않는 화면·쉬는 동안은 null). */
export function useLive(screen: string): LiveState | null {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return all[screen] ?? null;
}

/** 칩의 모양(옛 화면과 같은 글) */
export function liveView(st: LiveState): { readonly cls: string; readonly text: string } {
  if (st === 'on') {
    return { cls: 'chip live on', text: '실시간 연결됨' };
  }
  return { cls: 'chip live', text: st === 'retry' ? '재연결 중…' : '연결 중' };
}

/** 받은 글을 이벤트로(모양이 아니면 null) */
export function parseEvent(data: string): IssueEventView | null {
  try {
    const e = JSON.parse(data) as Partial<IssueEventView> | null;
    return e !== null && typeof e === 'object' && typeof e.sessionId === 'number' && typeof e.kind === 'string'
      ? (e as IssueEventView)
      : null;
  } catch {
    return null;
  }
}

/**
 * 보이는 동안 실시간 이벤트를 받는다. `onEvent` 는 바뀌어도 다시 붙지 않는다(마지막 것을 부른다).
 * `onOpen` 은 (다시) 연결될 때마다 — 끊긴 동안 놓친 것을 채울 때 쓴다.
 */
export function useAgentStream(screen: string, onEvent: (e: IssueEventView) => void, onOpen?: () => void): void {
  const asleep = useAsleep();
  const fn = useRef(onEvent);
  fn.current = onEvent;
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => {
    if (asleep || typeof EventSource === 'undefined') {
      return;
    }
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const connect = () => {
      const s = new EventSource('/api/agent/stream');
      es = s;
      setLive(screen, 'connecting');
      s.onopen = () => {
        tries = 0;
        setLive(screen, 'on');
        open.current?.();
      };
      s.onerror = () => {
        setLive(screen, 'retry');
        // 끊긴 연결은 브라우저가 다시 붙지만, 서버가 거절한 연결(재시작 중의 503·HTML 응답)은 영영 닫힌다 — 그때는 직접 다시 붙는다
        if (s.readyState === EventSource.CLOSED) {
          s.close();
          timer = setTimeout(connect, Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** tries++));
        }
      };
      s.addEventListener('event', (ev) => {
        const e = parseEvent((ev as MessageEvent<string>).data);
        if (e !== null) {
          fn.current(e);
        }
      });
    };
    connect();
    return () => {
      clearTimeout(timer);
      es?.close();
      setLive(screen, null);
    };
  }, [asleep, screen]);
}
