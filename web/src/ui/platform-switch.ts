import { PLATFORMS, type PlatformId, type PlatformStatus, type PlatformsResponse } from '@api/peers.ts';

/**
 * 위 막대 「플랫폼 전환」 메뉴의 보이는 모양(순수 함수 — 시험한다). 그리기는 `PlatformSwitcher.tsx`.
 * 목록은 서버의 `GET /api/platforms`(core 의 떠 있는 플랫폼 찾기)가 준다. 메뉴를 열 때만 부른다.
 */

/** 이 화면의 제품. 목록을 아직 못 받았거나 못 불렀을 때도 「지금」 줄은 이것이다. */
export const SELF_ID: PlatformId = 'dev';

/** 목록 부르기의 상태 */
export type SwitchLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ok'; readonly platforms: readonly PlatformStatus[] }
  | { readonly kind: 'error' };

/**
 * 줄의 종류.
 * - `current`: 지금 이 화면(「지금」, 고를 수 없음)
 * - `go`: 떠 있고 옮겨 갈 수 있음(링크)
 * - `off`: 꺼짐
 * - `checking`: 확인 중(목록을 부르는 동안)
 * - `blocked`: 떠 있지만 이 PC 밖의 주소로 연 화면이라 옮겨 가지 못함
 * - `unknown`: 목록을 불러오지 못함
 */
export type SwitchKind = 'current' | 'go' | 'off' | 'checking' | 'blocked' | 'unknown';

export interface SwitchRow {
  readonly id: string;
  /** 제품 이름(Dev Agent …) */
  readonly name: string;
  /** 한국어 라벨(개발·연구·영상) */
  readonly label: string;
  readonly kind: SwitchKind;
  /** 옮겨 갈 주소(`go` 일 때만) */
  readonly href: string | null;
  /** 상태 점: on(떠 있음) · off(꺼짐) · wait(확인 중·모름) */
  readonly dot: 'on' | 'off' | 'wait';
  /** 둘째 줄 글 */
  readonly status: string;
}

export interface SwitchNote {
  readonly cls: 'warn' | 'err';
  readonly text: string;
}

export interface SwitchView {
  /** 메뉴 위 안내(이 PC 밖의 주소, 불러오기 실패) */
  readonly notes: readonly SwitchNote[];
  /** 「다시 시도」를 보일까(불러오기 실패) */
  readonly retry: boolean;
  readonly rows: readonly SwitchRow[];
}

export const REMOTE_NOTE = '이 PC(127.0.0.1)에서 열었을 때만 다른 플랫폼으로 옮겨 갈 수 있습니다';
export const LOAD_ERROR = '플랫폼 목록을 불러오지 못했습니다';
export const OFF_TEXT = '꺼짐 · 실행하면 여기서 옮겨 갈 수 있습니다';

/** 다른 플랫폼으로 옮겨 갈 수 있는 주소로 열었는가. 알림의 주소(`http://127.0.0.1:<port>/`)는 서버가 도는 PC 의 것이다. */
export function isThisPc(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

const PEER_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/;

/**
 * 떠 있는 다른 제품으로 옮겨 갈 주소. `localhost` 로 열었으면 `http://localhost:<port>/`(같은 이름을 쓴다), 127.0.0.1 이면 응답의 `url`.
 * 그 밖의 호스트(허용 호스트, 터널)는 null — 그 주소는 브라우저 쪽 PC 의 127.0.0.1 이다. 주소 꼴이 어긋나도 null.
 */
export function switchHref(p: PlatformStatus, hostname: string): string | null {
  if (p.current || !p.running || p.port === null || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535) {
    return null;
  }
  if (hostname === 'localhost') {
    return `http://localhost:${p.port}/`;
  }
  if (hostname === '127.0.0.1' && p.url !== null && PEER_URL.exec(p.url)?.[1] === String(p.port)) {
    return p.url;
  }
  return null;
}

/** 응답의 모양인가(서버가 오류 JSON 을 주었거나 다른 것이 답했을 수 있다 — 모양을 보지 않고 그리면 그리기 중 예외로 상단바가 내려간다). */
export function isPlatformsResponse(v: unknown): v is PlatformsResponse {
  if (typeof v !== 'object' || v === null || !Array.isArray((v as { platforms?: unknown }).platforms)) {
    return false;
  }
  return (v as { platforms: unknown[] }).platforms.every((p) => {
    if (typeof p !== 'object' || p === null) {
      return false;
    }
    const r = p as Record<string, unknown>;
    return (
      typeof r.id === 'string' &&
      typeof r.name === 'string' &&
      typeof r.label === 'string' &&
      typeof r.current === 'boolean' &&
      typeof r.running === 'boolean' &&
      (r.url === null || typeof r.url === 'string') &&
      (r.port === null || typeof r.port === 'number') &&
      (r.version === null || typeof r.version === 'string')
    );
  });
}

function versionText(version: string | null): string {
  return version === null ? '떠 있음' : `떠 있음 · v${version}`;
}

/** 메뉴의 줄과 안내. 줄은 늘 플랫폼 표의 순서다(받은 목록이 있으면 그 순서). */
export function switchView(load: SwitchLoad, hostname: string): SwitchView {
  const local = isThisPc(hostname);
  const notes: SwitchNote[] = [];
  if (!local) {
    notes.push({ cls: 'warn', text: REMOTE_NOTE });
  }
  if (load.kind === 'error') {
    notes.push({ cls: 'err', text: LOAD_ERROR });
  }
  if (load.kind !== 'ok') {
    const rows = PLATFORMS.map((p): SwitchRow => {
      const base = { id: p.id, name: p.name, label: p.label, href: null };
      if (p.id === SELF_ID) {
        return { ...base, kind: 'current', dot: 'on', status: '떠 있음' };
      }
      return load.kind === 'loading'
        ? { ...base, kind: 'checking', dot: 'wait', status: '확인 중…' }
        : { ...base, kind: 'unknown', dot: 'wait', status: '상태를 알 수 없음' };
    });
    return { notes, retry: load.kind === 'error', rows };
  }
  const rows = load.platforms.map((p): SwitchRow => {
    const base = { id: p.id, name: p.name, label: p.label };
    if (p.current) {
      return { ...base, kind: 'current', href: null, dot: 'on', status: versionText(p.version) };
    }
    if (!p.running) {
      return { ...base, kind: 'off', href: null, dot: 'off', status: OFF_TEXT };
    }
    const href = switchHref(p, hostname);
    return { ...base, kind: href === null ? 'blocked' : 'go', href, dot: 'on', status: versionText(p.version) };
  });
  return { notes, retry: false, rows };
}
