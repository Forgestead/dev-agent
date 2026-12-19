import { type PlatformId, PLATFORMS, type PlatformsResponse, type PlatformStatus } from '@api/peers.ts';

/**
 * 상단바 「플랫폼 전환」 메뉴의 보이는 모양(순수 함수 — 시험한다). 그리기는 `PlatformSwitcher.tsx`.
 * 목록은 서버의 `GET /api/platforms`(core 의 떠 있는 플랫폼 찾기)가 준다. 메뉴를 열 때만 부른다.
 */

/** 이 화면의 제품. 목록을 아직 못 받았거나 못 불렀을 때도 「지금」 줄은 이것이다. */
export const SELF_ID: PlatformId = 'dev';

/**
 * 목록 부르기의 상태. `discovery` 는 응답의 그 칸(이 서버가 다른 플랫폼을 찾는가)이다. `false` 일 때만 찾기를 꺼 둔 것이고,
 * 없으면(core 0.1.2 서버) 켜진 것으로 본다.
 */
export type SwitchLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ok'; readonly platforms: readonly PlatformStatus[]; readonly discovery?: boolean }
  | { readonly kind: 'error' };

/**
 * 줄의 종류.
 * - `current`: 지금 이 화면(「지금」, 고를 수 없음)
 * - `go`: 떠 있고 옮겨 갈 수 있음(링크)
 * - `off`: 꺼짐
 * - `checking`: 확인 중(목록을 부르는 동안)
 * - `blocked`: 떠 있지만 이 PC 밖의 주소로 연 화면이라 옮겨 가지 못함
 * - `unknown`: 상태를 모름(목록을 불러오지 못함, 이 서버가 찾기를 꺼 둠)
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
  /** 메뉴 위 안내(이 PC 밖의 주소, 찾기 꺼짐, 불러오기 실패) */
  readonly notes: readonly SwitchNote[];
  /** 「다시 시도」를 보일까(불러오기 실패) */
  readonly retry: boolean;
  readonly rows: readonly SwitchRow[];
}

export const REMOTE_NOTE = '이 PC(127.0.0.1)에서 열었을 때만 다른 플랫폼으로 옮겨 갈 수 있습니다';
export const LOAD_ERROR = '플랫폼 목록을 불러오지 못했습니다';
export const OFF_TEXT = '꺼짐 · 실행하면 여기서 옮겨 갈 수 있습니다';
/** 이 서버가 찾기를 꺼 두었을 때(`FORGESTEAD_PEERS=off`, 응답의 `discovery: false`)의 안내와 다른 줄의 상태 글 */
export const DISCOVERY_OFF_NOTE = '다른 플랫폼 찾기를 꺼 두었습니다(FORGESTEAD_PEERS=off)';
export const DISCOVERY_OFF_TEXT = '찾지 않음 · 상태를 알 수 없음';

/** 다른 플랫폼으로 옮겨 갈 수 있는 주소로 열었는가. 알림의 주소(`http://127.0.0.1:<port>/`)는 서버가 도는 PC 의 것이다. */
export function isThisPc(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

/** 화면을 연 주소의 호스트 이름과 포트. */
export interface PageAddress {
  readonly hostname: string;
  readonly port: number;
}

/** `location` 에서 화면을 연 주소. 포트가 빈 글이면 프로토콜의 기본 포트(https 443, 그 밖 80)다. */
export function pageAddress(loc: { readonly hostname: string; readonly port: string; readonly protocol: string }): PageAddress {
  return { hostname: loc.hostname, port: loc.port === '' ? (loc.protocol === 'https:' ? 443 : 80) : Number(loc.port) };
}

/**
 * 이 화면이 서버가 도는 PC 에서 열렸다고 볼 수 있는가. 호스트 이름이 이 PC(127.0.0.1, localhost)이고,
 * 목록을 받았으면 지금 제품의 포트가 화면을 연 포트와 같아야 한다. SSH 포트 포워딩처럼 다른 기기에서 `localhost` 로 연 화면은
 * 포트가 다르다(같은 포트로 넘기면 가려낼 수 없다). 화면 개발 서버(5173)로 연 화면도 포트가 달라 옮겨 가지 못한다.
 * 지금 줄이 없거나 그 포트가 없는 응답은 확인할 수 없으므로 아니라고 본다.
 */
export function isLocalPage(page: PageAddress, platforms: readonly PlatformStatus[] | null): boolean {
  if (!isThisPc(page.hostname)) {
    return false;
  }
  if (platforms === null) {
    return true;
  }
  const self = platforms.find((p) => p.current);
  return self !== undefined && self.port !== null && self.port === page.port;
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
  // discovery 는 core 0.1.3 에서 더한 칸이다. 0.1.2 서버의 응답에는 없다
  const discovery = (v as { discovery?: unknown }).discovery;
  if (discovery !== undefined && typeof discovery !== 'boolean') {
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

/**
 * 메뉴의 줄과 안내. 줄은 늘 플랫폼 표의 순서다(받은 목록이 있으면 그 순서).
 * 이 PC 에서 연 화면이 아니면({@link isLocalPage}) 다른 제품을 모두 비활성으로 두고 안내한다.
 * 목록을 부르는 중이거나 못 불렀으면 호스트 이름만 본다(어차피 다른 줄은 비활성이다).
 * 이 서버가 찾기를 꺼 두었으면(`discovery: false`) 안내하고, 다른 제품은 꺼짐이 아니라 「찾지 않음」으로 비활성이다
 * (꺼짐으로 그리면 「실행하면 여기서 옮겨 갈 수 있다」고 잘못 안내한다).
 */
export function switchView(load: SwitchLoad, page: PageAddress): SwitchView {
  const local = isLocalPage(page, load.kind === 'ok' ? load.platforms : null);
  const searching = load.kind !== 'ok' || load.discovery !== false;
  const notes: SwitchNote[] = [];
  if (!local) {
    notes.push({ cls: 'warn', text: REMOTE_NOTE });
  }
  if (!searching) {
    notes.push({ cls: 'warn', text: DISCOVERY_OFF_NOTE });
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
    if (!searching) {
      return { ...base, kind: 'unknown', href: null, dot: 'off', status: DISCOVERY_OFF_TEXT };
    }
    if (!p.running) {
      return { ...base, kind: 'off', href: null, dot: 'off', status: OFF_TEXT };
    }
    const href = local ? switchHref(p, page.hostname) : null;
    return { ...base, kind: href === null ? 'blocked' : 'go', href, dot: 'on', status: versionText(p.version) };
  });
  return { notes, retry: false, rows };
}
