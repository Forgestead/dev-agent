import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readEnvFile } from '@forgestead/agent-core/config/env.ts';
import { isSecretKey } from '@forgestead/agent-core/platform/child-env.ts';
import { isWindows } from '@forgestead/agent-core/platform/os.ts';
import { afterAll, describe, expect, test } from 'bun:test';

import { ensureEnvFile, ENV_FILE, ENV_TEMPLATE } from '../src/boot/env-template.ts';
import { findLegacyKeys, legacyHints } from '../src/boot/legacy-env.ts';
import { DEFAULT_PORT, loadConfig } from '../src/config/config.ts';
import { openMemoryDatabase } from '../src/db/open.ts';
import { Settings } from '../src/setting/settings.ts';

const root = mkdtempSync(join(tmpdir(), 'dev-agent-boot-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('.env 틀', () => {
  test('없으면 만들고, 있으면 건드리지 않는다', () => {
    const home = mkdtempSync(join(root, 'env-'));
    expect(ensureEnvFile(home)).toBe(true);
    const file = join(home, ENV_FILE);
    expect(readFileSync(file, 'utf8')).toBe(ENV_TEMPLATE);
    if (!isWindows()) {
      // 토큰이 들어갈 파일이다: 소유자만 읽고 쓴다
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    writeFileSync(file, 'GITHUB_TOKEN=mine\n', 'utf8');
    expect(ensureEnvFile(home)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('GITHUB_TOKEN=mine\n');
  });

  test('만들지 못해도 예외를 내지 않는다', () => {
    expect(ensureEnvFile(join(root, 'no-such-folder'))).toBe(false);
  });

  test('틀만으로 기본값으로 뜬다', () => {
    const home = mkdtempSync(join(root, 'tpl-'));
    ensureEnvFile(home);
    const env = readEnvFile(join(home, ENV_FILE));
    const config = loadConfig({}, env, home);
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.access.allowedOrigins).toEqual([]);
    // 틀에 값이 채워진 키는 꺼 두는 스위치 하나뿐이다(나머지는 빈 값이거나 주석)
    expect([...env].filter(([, v]) => v !== '')).toEqual([['ISSUE_ENABLED', 'false']]);
    expect(findLegacyKeys(env.keys())).toEqual({ gitlab: [], db: [] });
  });

  test('틀의 비밀 키는 자식 프로세스 환경에서 지우는 목록에 있다', () => {
    const env = readEnvFile(writeTemp('secret.env', ENV_TEMPLATE));
    for (const key of [...env.keys()].filter((k) => /TOKEN|PASSWORD|SECRET/.test(k))) {
      expect(isSecretKey(key), key).toBe(true);
    }
  });
});

describe('옛 설정 키', () => {
  test('키 이름만 모아 정렬하고 겹치는 것은 한 번만', () => {
    const fileEnv = new Map([
      ['GITLAB_TOKEN', 'secret-value'],
      ['GITLAB_ENABLED', 'true'],
      ['DB_URL', 'jdbc:postgresql://x'],
      ['ISSUE_ENABLED', 'true'],
    ]);
    const keys = findLegacyKeys(fileEnv.keys(), ['GITLAB_ENABLED', 'GITLAB_LABEL', 'PATH']);
    expect(keys).toEqual({ gitlab: ['GITLAB_ENABLED', 'GITLAB_LABEL', 'GITLAB_TOKEN'], db: ['DB_URL'] });

    const hints = legacyHints(keys);
    expect(hints.length).toBe(2);
    expect(hints[0]).toContain('GITLAB_ENABLED, GITLAB_LABEL, GITLAB_TOKEN');
    expect(hints[1]).toContain('dev-agent.db');
    // 값은 싣지 않는다
    expect(hints.join('\n')).not.toContain('secret-value');
    expect(hints.join('\n')).not.toContain('jdbc:');
  });

  test('DB 키는 .env 에 있을 때만 알린다', () => {
    // DB_URL 같은 이름은 다른 프로젝트가 셸에 흔히 내보내 둔다 — 이 앱과 무관한 값으로 기동마다 경고하지 않는다
    const os = ['DB_URL', 'DB_USERNAME', 'DB_PASSWORD', 'SPRING_DATASOURCE_URL'];
    expect(legacyHints(findLegacyKeys(['ISSUE_ENABLED'], os))).toEqual([]);
    expect(findLegacyKeys(['DB_PASSWORD'], os).db).toEqual(['DB_PASSWORD']);
  });

  test('옛 키가 없으면 안내도 없다', () => {
    expect(legacyHints(findLegacyKeys(['ISSUE_ENABLED', 'GITHUB_TOKEN', 'DB_FILE']))).toEqual([]);
  });
});

describe('설정 저장소', () => {
  test('저장한 값을 읽고, 다시 열어도 남는다', () => {
    const d = openMemoryDatabase();
    const s = new Settings(d.db);
    expect(s.get('projects')).toBeNull();
    expect(s.has('projects')).toBe(false);

    s.set('projects', 'a/b,c/d');
    s.set('projects', 'a/b');
    s.set('agent_teams', 'false');
    expect(s.get('projects')).toBe('a/b');

    const reopened = new Settings(d.db);
    expect(reopened.get('projects')).toBe('a/b');
    expect(reopened.get('agent_teams')).toBe('false');
    expect(d.sqlite.query('SELECT count(*) AS n FROM bot_setting').get()).toEqual({ n: 2 });
    d.close();
  });

  test('NULL 로 저장한 값은 있는 것으로 본다', () => {
    const d = openMemoryDatabase();
    const s = new Settings(d.db);
    s.set('messenger_notify_off', null);
    expect(s.get('messenger_notify_off')).toBeNull();
    expect(s.has('messenger_notify_off')).toBe(true);
    expect(new Settings(d.db).has('messenger_notify_off')).toBe(true);
    d.close();
  });

  test('고치면 updated_at 이 바뀐다', () => {
    const d = openMemoryDatabase();
    const s = new Settings(d.db);
    s.set('k', 'v1');
    d.sqlite.run('UPDATE bot_setting SET updated_at = 1000');
    s.set('k', 'v2');
    const row = d.sqlite.query<{ updated_at: number }, []>('SELECT updated_at FROM bot_setting').get();
    expect(row!.updated_at).toBeGreaterThan(1000);
    d.close();
  });
});

function writeTemp(name: string, text: string): string {
  const file = join(root, name);
  writeFileSync(file, text, 'utf8');
  return file;
}
