import { describe, expect, test } from 'bun:test';

import type { PlatformStatus } from '@api/peers.ts';

import { isPlatformsResponse, isThisPc, LOAD_ERROR, OFF_TEXT, REMOTE_NOTE, switchHref, switchView } from '../src/ui/platform-switch.ts';

const dev: PlatformStatus = { id: 'dev', name: 'Dev Agent', label: '개발', current: true, running: true, url: 'http://127.0.0.1:8777/', port: 8777, version: '3.8.0' };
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
const video: PlatformStatus = { id: 'video', name: 'Video Agent', label: '영상', current: false, running: false, url: null, port: null, version: null };
const list = [dev, research, video];

describe('플랫폼 전환 메뉴', () => {
  test('127.0.0.1 로 열면: 지금 줄은 고를 수 없고, 떠 있는 제품은 응답의 주소로, 꺼진 제품은 비활성', () => {
    const v = switchView({ kind: 'ok', platforms: list }, '127.0.0.1');
    expect(v.notes).toEqual([]);
    expect(v.retry).toBe(false);
    expect(v.rows).toEqual([
      { id: 'dev', name: 'Dev Agent', label: '개발', kind: 'current', href: null, dot: 'on', status: '떠 있음 · v3.8.0' },
      { id: 'research', name: 'Research Agent', label: '연구', kind: 'go', href: 'http://127.0.0.1:8780/', dot: 'on', status: '떠 있음 · v0.2.0' },
      { id: 'video', name: 'Video Agent', label: '영상', kind: 'off', href: null, dot: 'off', status: OFF_TEXT },
    ]);
  });

  test('localhost 로 열면 같은 이름으로 옮겨 간다', () => {
    expect(switchView({ kind: 'ok', platforms: list }, 'localhost').rows[1]).toMatchObject({ kind: 'go', href: 'http://localhost:8780/' });
  });

  test('이 PC 밖의 주소(허용 호스트, 터널)로 열면 다른 제품을 모두 비활성으로 두고 안내한다', () => {
    for (const host of ['devbox.tailnet.ts.net', '192.168.0.10', '[::1]']) {
      const v = switchView({ kind: 'ok', platforms: list }, host);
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

  test('부르는 동안: 표의 세 줄, 지금 줄 말고는 확인 중', () => {
    const v = switchView({ kind: 'loading' }, '127.0.0.1');
    expect(v.notes).toEqual([]);
    expect(v.rows.map((r) => [r.id, r.kind, r.status])).toEqual([
      ['dev', 'current', '떠 있음'],
      ['research', 'checking', '확인 중…'],
      ['video', 'checking', '확인 중…'],
    ]);
    expect(v.rows.every((r) => r.href === null)).toBe(true);
  });

  test('못 불렀으면: 다른 제품은 비활성, 안내와 다시 시도', () => {
    const v = switchView({ kind: 'error' }, '127.0.0.1');
    expect(v.notes).toEqual([{ cls: 'err', text: LOAD_ERROR }]);
    expect(v.retry).toBe(true);
    expect(v.rows.map((r) => [r.id, r.kind, r.href])).toEqual([
      ['dev', 'current', null],
      ['research', 'unknown', null],
      ['video', 'unknown', null],
    ]);
  });

  test('이 PC 밖에서 열었고 못 불렀으면 안내 둘', () => {
    expect(switchView({ kind: 'error' }, 'devbox').notes.map((n) => n.cls)).toEqual(['warn', 'err']);
  });

  test('버전이 없으면 「떠 있음」만', () => {
    const v = switchView({ kind: 'ok', platforms: [dev, { ...research, version: null }, video] }, '127.0.0.1');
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
});
