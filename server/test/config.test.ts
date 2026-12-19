import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { DEFAULT_PORT, loadConfig } from '../src/config/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'dev-agent-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// .env 읽기(주석·따옴표·CRLF·$)·OS 환경 우선·쉼표 목록과 실행 방식 판정은 core 의 시험이 본다.
describe('설정', () => {
  test('아무 설정이 없어도 기본값으로 뜬다', () => {
    const c = loadConfig({}, new Map(), dir);
    expect(c.port).toBe(DEFAULT_PORT);
    expect(c.access.allowedOrigins).toEqual([]);
    expect(c.access.allowedHosts.size).toBe(0);
    expect(c.runMode).toBe('direct');
    expect(c.home).toBe(dir);
  });

  test('포트를 읽을 수 없으면 기본 포트', () => {
    expect(loadConfig({ ADMIN_PORT: '8778' }, new Map(), dir).port).toBe(8778);
    expect(loadConfig({ ADMIN_PORT: 'abc' }, new Map(), dir).port).toBe(DEFAULT_PORT);
    expect(loadConfig({ ADMIN_PORT: '70000' }, new Map(), dir).port).toBe(DEFAULT_PORT);
  });

  test('포트는 십진 숫자 1~65535 만 받는다', () => {
    // 0 은 빈 포트를 뜻해 화면 주소가 기동마다 달라진다. 16진·지수 표기는 잘못 적은 값이다
    for (const bad of ['0', '-1', '0x1F91', '1e3', '8777.0', '65536', ' ']) {
      expect(loadConfig({ ADMIN_PORT: bad }, new Map(), dir).port, bad).toBe(DEFAULT_PORT);
    }
    expect(loadConfig({ ADMIN_PORT: ' 65535 ' }, new Map(), dir).port).toBe(65535);
    expect(loadConfig({ ADMIN_PORT: '1' }, new Map(), dir).port).toBe(1);
  });

  test('화면 폴더가 없으면 null', () => {
    expect(loadConfig({ DEV_AGENT_STATIC_DIR: join(dir, 'nope') }, new Map(), dir).staticDir).toBeNull();
    expect(loadConfig({ DEV_AGENT_STATIC_DIR: dir }, new Map(), dir).staticDir).toBe(dir);
  });
});
