import type { PlatformStatus } from '@api/peers.ts';
import { describe, expect, test } from 'bun:test';

import {
  DISCOVERY_OFF_NOTE,
  DISCOVERY_OFF_TEXT,
  isLocalPage,
  isPlatformsResponse,
  isThisPc,
  LOAD_ERROR,
  OFF_TEXT,
  type PageAddress,
  pageAddress,
  REMOTE_NOTE,
  switchHref,
  switchView,
} from '../src/ui/platform-switch.ts';

const dev: PlatformStatus = {
  id: 'dev',
  name: 'Dev Agent',
  label: '개발',
  current: true,
  running: true,
  url: 'http://127.0.0.1:8777/',
  port: 8777,
  version: '3.8.0',
};
const research: PlatformStatus = {
  id: 'research',
  name: 'Research Agent',
  label: '연구',
  current: false,
  running: true,
  url: 'http://127.0.0.1:8780/',
  port: 8780,
  version: '0.2.0',
};
const video: PlatformStatus = {
  id: 'video',
  name: 'Video Agent',
  label: '영상',
  current: false,
  running: false,
  url: null,
  port: null,
  version: null,
};
const list = [dev, research, video];
/** 화면을 연 주소. 포트는 지금 제품(dev)의 포트가 기본이다. */
const at = (hostname: string, port = 8777): PageAddress => ({ hostname, port });

describe('플랫폼 전환 메뉴', () => {
  test('127.0.0.1 로 열면: 지금 줄은 고를 수 없고, 떠 있는 제품은 응답의 주소로, 꺼진 제품은 비활성', () => {
    const v = switchView({ kind: 'ok', platforms: list }, at('127.0.0.1'));
    expect(v.notes).toEqual([]);
    expect(v.retry).toBe(false);
    expect(v.rows).toEqual([
      { id: 'dev', name: 'Dev Agent', label: '개발', kind: 'current', href: null, dot: 'on', status: '떠 있음 · v3.8.0' },
      {
        id: 'research',
        name: 'Research Agent',
        label: '연구',
        kind: 'go',
        href: 'http://127.0.0.1:8780/',
        dot: 'on',
        status: '떠 있음 · v0.2.0',
      },
      { id: 'video', name: 'Video Agent', label: '영상', kind: 'off', href: null, dot: 'off', status: OFF_TEXT },
    ]);
  });

  test('localhost 로 열면 같은 이름으로 옮겨 간다', () => {
    expect(switchView({ kind: 'ok', platforms: list }, at('localhost')).rows[1]).toMatchObject({
      kind: 'go',
      href: 'http://localhost:8780/',
    });
  });

  test('이 PC 밖의 주소(허용 호스트, 터널)로 열면 다른 제품을 모두 비활성으로 두고 안내한다', () => {
    for (const host of ['devbox.tailnet.ts.net', '192.168.0.10', '[::1]']) {
      const v = switchView({ kind: 'ok', platforms: list }, at(host));
      expect(v.notes).toEqual([{ cls: 'warn', text: REMOTE_NOTE }]);
      expect(v.rows.map((r) => [r.id, r.kind, r.href])).toEqual([
        ['dev', 'current', null],
        ['research', 'blocked', null],
        ['video', 'off', null],
      ]);
      // 떠 있는 것은 그대로 보인다(버전도) — 옮겨 가지만 못한다
      expect(v.rows[1]!.status).toBe('떠 있음 · v0.2.0');
    }
  });

  test('localhost, 127.0.0.1 이어도 화면을 연 포트가 지금 제품의 포트와 다르면(SSH 포트 포워딩, 화면 개발 서버) 원격처럼 막고 안내한다', () => {
    for (const page of [at('localhost', 18777), at('127.0.0.1', 5173), at('localhost', 80)]) {
      const v = switchView({ kind: 'ok', platforms: list }, page);
      expect(v.notes).toEqual([{ cls: 'warn', text: REMOTE_NOTE }]);
      expect(v.rows.map((r) => [r.id, r.kind, r.href])).toEqual([
        ['dev', 'current', null],
        ['research', 'blocked', null],
        ['video', 'off', null],
      ]);
    }
  });

  test('응답에 지금 줄이 없거나 그 포트가 없으면 이 PC 로 보지 않는다', () => {
    for (const platforms of [
      [research, video],
      [{ ...dev, port: null }, research, video],
    ]) {
      const v = switchView({ kind: 'ok', platforms }, at('127.0.0.1'));
      expect(v.notes).toEqual([{ cls: 'warn', text: REMOTE_NOTE }]);
      expect(v.rows.find((r) => r.id === 'research')).toMatchObject({ kind: 'blocked', href: null });
    }
  });

  test('목록을 받기 전에는 호스트 이름만 본다(안내 없음). 받은 뒤 포트가 다르면 안내가 붙는다', () => {
    expect(switchView({ kind: 'loading' }, at('localhost', 18777)).notes).toEqual([]);
    expect(switchView({ kind: 'error' }, at('localhost', 18777)).notes).toEqual([{ cls: 'err', text: LOAD_ERROR }]);
    expect(switchView({ kind: 'ok', platforms: list }, at('localhost', 18777)).notes).toEqual([{ cls: 'warn', text: REMOTE_NOTE }]);
  });

  test('부르는 동안: 표의 세 줄, 지금 줄 말고는 확인 중', () => {
    const v = switchView({ kind: 'loading' }, at('127.0.0.1'));
    expect(v.notes).toEqual([]);
    expect(v.rows.map((r) => [r.id, r.kind, r.status])).toEqual([
      ['dev', 'current', '떠 있음'],
      ['research', 'checking', '확인 중…'],
      ['video', 'checking', '확인 중…'],
    ]);
    expect(v.rows.every((r) => r.href === null)).toBe(true);
  });

  test('못 불렀으면: 다른 제품은 비활성, 안내와 다시 시도', () => {
    const v = switchView({ kind: 'error' }, at('127.0.0.1'));
    expect(v.notes).toEqual([{ cls: 'err', text: LOAD_ERROR }]);
    expect(v.retry).toBe(true);
    expect(v.rows.map((r) => [r.id, r.kind, r.href])).toEqual([
      ['dev', 'current', null],
      ['research', 'unknown', null],
      ['video', 'unknown', null],
    ]);
  });

  test('이 PC 밖에서 열었고 못 불렀으면 안내 둘', () => {
    expect(switchView({ kind: 'error' }, at('devbox')).notes.map((n) => n.cls)).toEqual(['warn', 'err']);
  });

  test('버전이 없으면 「떠 있음」만', () => {
    const v = switchView({ kind: 'ok', platforms: [dev, { ...research, version: null }, video] }, at('127.0.0.1'));
    expect(v.rows[1]!.status).toBe('떠 있음');
  });
});

describe('옮겨 갈 주소', () => {
  test('지금 제품과 꺼진 제품은 주소가 없다', () => {
    expect(switchHref(dev, '127.0.0.1')).toBeNull();
    expect(switchHref(video, '127.0.0.1')).toBeNull();
  });

  test('응답의 주소가 127.0.0.1 의 그 포트가 아니면 옮기지 않는다', () => {
    for (const url of ['http://127.0.0.1:9999/', 'http://evil.example:8780/', 'http://127.0.0.1:8780/x', 'javascript:alert(1)', null]) {
      expect(switchHref({ ...research, url }, '127.0.0.1'), String(url)).toBeNull();
    }
    for (const port of [0, 70000, 8780.5]) {
      expect(switchHref({ ...research, port }, 'localhost'), String(port)).toBeNull();
    }
  });

  test('이 PC 의 주소인지', () => {
    expect(isThisPc('127.0.0.1')).toBe(true);
    expect(isThisPc('localhost')).toBe(true);
    expect(isThisPc('127.0.0.2')).toBe(false);
    expect(isThisPc('devbox')).toBe(false);
  });

  test('이 PC 에서 연 화면인지: 호스트 이름과, 받은 목록이 있으면 지금 제품의 포트', () => {
    expect(isLocalPage(at('localhost'), null)).toBe(true);
    expect(isLocalPage(at('devbox'), null)).toBe(false);
    expect(isLocalPage(at('localhost'), list)).toBe(true);
    expect(isLocalPage(at('127.0.0.1'), list)).toBe(true);
    expect(isLocalPage(at('localhost', 18777), list)).toBe(false);
    expect(isLocalPage(at('devbox'), list)).toBe(false);
    // 지금 줄이 없거나 포트가 없으면 확인할 수 없다
    expect(isLocalPage(at('127.0.0.1'), [research, video])).toBe(false);
    expect(isLocalPage(at('127.0.0.1'), [{ ...dev, port: null }, research, video])).toBe(false);
  });

  test('화면을 연 포트: 빈 글이면 프로토콜의 기본 포트', () => {
    expect(pageAddress({ hostname: 'localhost', port: '8777', protocol: 'http:' })).toEqual({ hostname: 'localhost', port: 8777 });
    expect(pageAddress({ hostname: 'localhost', port: '', protocol: 'http:' })).toEqual({ hostname: 'localhost', port: 80 });
    expect(pageAddress({ hostname: 'devbox', port: '', protocol: 'https:' })).toEqual({ hostname: 'devbox', port: 443 });
    // ADMIN_PORT=80 으로 띄우고 포트 없이 연 화면도 이 PC 다
    expect(isLocalPage(pageAddress({ hostname: '127.0.0.1', port: '', protocol: 'http:' }), [{ ...dev, port: 80 }, research, video])).toBe(
      true,
    );
  });
});

describe('응답 모양', () => {
  test('목록 응답만 받는다', () => {
    expect(isPlatformsResponse({ platforms: list })).toBe(true);
    expect(isPlatformsResponse({ platforms: [] })).toBe(true);
    expect(isPlatformsResponse({ ok: false, result: '찾을 수 없습니다.' })).toBe(false);
    expect(isPlatformsResponse(null)).toBe(false);
    expect(isPlatformsResponse({ platforms: [{ ...research, running: 'yes' }] })).toBe(false);
    expect(isPlatformsResponse({ platforms: [{ ...research, port: '8780' }] })).toBe(false);
  });

  test('discovery 는 없거나(0.1.2 서버) boolean 이어야 한다', () => {
    expect(isPlatformsResponse({ platforms: list, discovery: true })).toBe(true);
    expect(isPlatformsResponse({ platforms: list, discovery: false })).toBe(true);
    for (const discovery of ['false', 0, null, {}]) {
      expect(isPlatformsResponse({ platforms: list, discovery }), JSON.stringify(discovery)).toBe(false);
    }
  });
});

describe('찾기를 꺼 둔 인스턴스(discovery: false)', () => {
  const offList = [dev, { ...research, running: false, url: null, port: null, version: null }, video];

  test('문구는 세 제품이 같다', () => {
    expect(REMOTE_NOTE).toBe('이 PC(127.0.0.1)에서 열었을 때만 다른 플랫폼으로 옮겨 갈 수 있습니다');
    expect(LOAD_ERROR).toBe('플랫폼 목록을 불러오지 못했습니다');
    expect(OFF_TEXT).toBe('꺼짐 · 실행하면 여기서 옮겨 갈 수 있습니다');
    expect(DISCOVERY_OFF_NOTE).toBe('다른 플랫폼 찾기를 꺼 두었습니다(FORGESTEAD_PEERS=off)');
    expect(DISCOVERY_OFF_TEXT).toBe('찾지 않음 · 상태를 알 수 없음');
  });

  test('안내 한 줄을 보이고, 다른 줄은 「꺼짐 · 실행하면 옮겨 갈 수 있다」가 아니라 「찾지 않음」으로 비활성', () => {
    const v = switchView({ kind: 'ok', platforms: offList, discovery: false }, at('127.0.0.1'));
    expect(v.notes).toEqual([{ cls: 'warn', text: DISCOVERY_OFF_NOTE }]);
    expect(v.retry).toBe(false);
    expect(v.rows).toEqual([
      { id: 'dev', name: 'Dev Agent', label: '개발', kind: 'current', href: null, dot: 'on', status: '떠 있음 · v3.8.0' },
      { id: 'research', name: 'Research Agent', label: '연구', kind: 'unknown', href: null, dot: 'off', status: DISCOVERY_OFF_TEXT },
      { id: 'video', name: 'Video Agent', label: '영상', kind: 'unknown', href: null, dot: 'off', status: DISCOVERY_OFF_TEXT },
    ]);
    expect(v.rows.some((r) => r.status === OFF_TEXT)).toBe(false);
  });

  test('응답에 떠 있는 줄이 섞여 와도 옮겨 가지 않는다(찾지 않은 것으로 본다)', () => {
    const v = switchView({ kind: 'ok', platforms: list, discovery: false }, at('127.0.0.1'));
    expect(v.rows.map((r) => [r.id, r.kind, r.href, r.status])).toEqual([
      ['dev', 'current', null, '떠 있음 · v3.8.0'],
      ['research', 'unknown', null, DISCOVERY_OFF_TEXT],
      ['video', 'unknown', null, DISCOVERY_OFF_TEXT],
    ]);
  });

  test('이 PC 밖에서 열었으면 안내 둘(이 PC 밖, 찾기 꺼짐)', () => {
    expect(switchView({ kind: 'ok', platforms: offList, discovery: false }, at('devbox')).notes).toEqual([
      { cls: 'warn', text: REMOTE_NOTE },
      { cls: 'warn', text: DISCOVERY_OFF_NOTE },
    ]);
  });

  test('discovery 가 true 이거나 없으면(0.1.2 서버) 켜진 것으로 본다. false 일 때만 꺼짐이다', () => {
    const before = switchView({ kind: 'ok', platforms: list }, at('127.0.0.1'));
    expect(switchView({ kind: 'ok', platforms: list, discovery: true }, at('127.0.0.1'))).toEqual(before);
    expect(before.notes).toEqual([]);
    expect(before.rows.map((r) => r.kind)).toEqual(['current', 'go', 'off']);
  });
});
