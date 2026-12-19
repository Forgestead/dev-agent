import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import {
  KEY_PROJECT_SETTINGS,
  MERGE_METHODS,
  projectSettingsOf,
  readProjectSettings,
  sameProject,
  trimProjectPath,
  validBranchName,
  validMergeMethod,
  validVerifyCommand,
  writeProjectSettings,
} from '../src/issue/project-settings.ts';
import { Settings } from '../src/setting/settings.ts';

/** `bot_setting.project_settings`(프로젝트 경로 → 개발·배포 브랜치·검사 명령)의 읽기·쓰기·검사. */
let database: AppDatabase;
let settings: Settings;
beforeEach(() => {
  database = openMemoryDatabase();
  settings = new Settings(database.db);
});
afterEach(() => database.close());

describe('프로젝트 설정 저장', () => {
  test('없으면 빈 값', () => {
    expect(readProjectSettings(settings)).toEqual({});
    expect(projectSettingsOf(settings, 'me/app')).toEqual({});
  });

  test('쓰고 읽기: 경로는 대소문자를 가리지 않고, 빈 값은 빼고, 다 비면 항목을 지운다', () => {
    writeProjectSettings(settings, 'me/app', { devBranch: ' develop ', deployBranch: '', verifyCommand: './gradlew test' });
    expect(projectSettingsOf(settings, 'ME/App')).toEqual({ devBranch: 'develop', verifyCommand: './gradlew test' });
    // 다른 표기로 쓰면 옛 표기 항목을 지운다
    writeProjectSettings(settings, 'Me/App', { devBranch: 'dev' });
    expect(readProjectSettings(settings)).toEqual({ 'Me/App': { devBranch: 'dev' } });
    writeProjectSettings(settings, 'me/app', {});
    expect(readProjectSettings(settings)).toEqual({});
    expect(settings.get(KEY_PROJECT_SETTINGS)).toBe('{}');
  });

  test('손상된 값·형식이 틀린 항목은 빼고 읽는다(손으로 고친 DB)', () => {
    settings.set(KEY_PROJECT_SETTINGS, '{not json');
    expect(readProjectSettings(settings)).toEqual({});
    settings.set(
      KEY_PROJECT_SETTINGS,
      JSON.stringify({ 'me/a': { devBranch: '../x', deployBranch: 'main', verifyCommand: 'a\nb' }, 'me/b': 'x', 'me/c': [1] }),
    );
    expect(readProjectSettings(settings)).toEqual({ 'me/a': { deployBranch: 'main' } });
  });

  test('브랜치 이름 검사', () => {
    for (const ok of ['develop', 'release/2026.12', 'feature/a_b-c', 'main']) {
      expect(validBranchName(ok), ok).toBe(true);
    }
    for (const bad of ['', '-x', '/x', 'x/', 'x.', 'x.lock', 'a..b', 'a//b', 'a/.b', '.a', 'a b', 'a~1', 'a:b', 'a\\b', 'x'.repeat(201)]) {
      expect(validBranchName(bad), bad).toBe(false);
    }
  });

  test('병합 방식: merge·squash·rebase 만 남긴다(auto 는 저장하지 않는 값)', () => {
    expect(MERGE_METHODS).toEqual(['merge', 'squash', 'rebase']);
    expect(['merge', 'squash', 'rebase'].every((m) => validMergeMethod(m))).toBe(true);
    for (const bad of ['auto', 'Merge', 'ff', '', null, 3]) {
      expect(validMergeMethod(bad), String(bad)).toBe(false);
    }
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', mergeMethod: 'squash' });
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', mergeMethod: 'squash' });
    writeProjectSettings(settings, 'me/app', { mergeMethod: 'auto' });
    expect(readProjectSettings(settings)).toEqual({});
    settings.set(
      KEY_PROJECT_SETTINGS,
      JSON.stringify({ 'me/a': { mergeMethod: 'octopus', deployBranch: 'main' }, 'me/b': { mergeMethod: 'rebase' } }),
    );
    expect(readProjectSettings(settings)).toEqual({ 'me/a': { deployBranch: 'main' }, 'me/b': { mergeMethod: 'rebase' } });
  });

  test('개발 = 배포 자동 병합(autoMergeDeploy, 3.7.0): 켰을 때만 저장하고, 끄면 지운다 — 다른 칸과 함께 남는다', () => {
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', autoMergeDeploy: true });
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', autoMergeDeploy: true });
    writeProjectSettings(settings, 'me/app', { ...projectSettingsOf(settings, 'me/app'), verifyCommand: 'make test' });
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop', verifyCommand: 'make test', autoMergeDeploy: true });
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop', autoMergeDeploy: false });
    expect(projectSettingsOf(settings, 'me/app')).toEqual({ devBranch: 'develop' });
    // 켬 하나만 있어도 항목이 남는다
    writeProjectSettings(settings, 'me/b', { autoMergeDeploy: true });
    expect(projectSettingsOf(settings, 'me/b')).toEqual({ autoMergeDeploy: true });
    // 손으로 고친 값: true 가 아닌 것은 꺼짐(읽지 않는다)
    settings.set(
      KEY_PROJECT_SETTINGS,
      JSON.stringify({ 'me/a': { autoMergeDeploy: 'true', deployBranch: 'main' }, 'me/c': { autoMergeDeploy: 1 } }),
    );
    expect(readProjectSettings(settings)).toEqual({ 'me/a': { deployBranch: 'main' } });
  });

  test('프로젝트 경로 견주기: 앞뒤 공백·빗금을 떼고 대소문자 무시', () => {
    expect(trimProjectPath('  /Acme/Shop/ ')).toBe('Acme/Shop');
    expect(trimProjectPath(null)).toBe('');
    expect(sameProject(' /Acme/Shop/', 'acme/shop')).toBe(true);
    expect(sameProject('acme/shop', 'acme/shop2')).toBe(false);
    expect(sameProject(undefined, '')).toBe(true);
    // 읽기·쓰기도 같은 규칙으로 견준다 — 빗금이 붙은 표기로 써도 정리한 경로 하나로 남는다
    writeProjectSettings(settings, 'me/app', { devBranch: 'develop' });
    expect(projectSettingsOf(settings, '/Me/App/')).toEqual({ devBranch: 'develop' });
    writeProjectSettings(settings, ' /me/app/ ', { devBranch: 'dev' });
    expect(readProjectSettings(settings)).toEqual({ 'me/app': { devBranch: 'dev' } });
  });

  test('검사 명령은 한 줄·500자까지', () => {
    expect(validVerifyCommand('./gradlew test')).toBe(true);
    expect(validVerifyCommand('')).toBe(false);
    expect(validVerifyCommand('a\nb')).toBe(false);
    expect(validVerifyCommand('x'.repeat(501))).toBe(false);
  });
});
