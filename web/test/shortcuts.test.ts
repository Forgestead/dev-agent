import { describe, expect, test } from 'bun:test';

import { shellShortcut } from '../src/shell/shortcuts.ts';

/** 키 입력 하나. 기본은 Alt 만 눌린 것 */
function press(key: string, code: string, mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {}) {
  return { key, code, altKey: true, ctrlKey: false, metaKey: false, ...mods };
}

describe('셸 단축키', () => {
  test('Alt+1~6 은 탭(Windows·Linux 꼴: key 가 숫자)', () => {
    const ids = ['1', '2', '3', '4', '5', '6'].map((d) => {
      const s = shellShortcut(press(d, `Digit${d}`));
      return s?.kind === 'screen' ? s.screen.id : null;
    });
    expect(ids).toEqual(['home', 'agent', 'research', 'workspace', 'messenger', 'settings']);
  });

  test('macOS 의 Option+숫자는 key 가 다른 글자여도 자판 위치(code)로 탭을 고른다', () => {
    expect(shellShortcut(press('¡', 'Digit1'))).toMatchObject({ kind: 'screen', screen: { id: 'home' } });
    expect(shellShortcut(press('™', 'Digit2'))).toMatchObject({ kind: 'screen', screen: { id: 'agent' } });
    expect(shellShortcut(press('§', 'Digit6'))).toMatchObject({ kind: 'screen', screen: { id: 'settings' } });
  });

  test('macOS 의 Option+T·N·M(key 가 †·Dead·µ)도 테마·알림함·플랫폼 관리', () => {
    expect(shellShortcut(press('†', 'KeyT'))).toEqual({ kind: 'theme' });
    expect(shellShortcut(press('Dead', 'KeyN'))).toEqual({ kind: 'notices' });
    expect(shellShortcut(press('µ', 'KeyM'))).toEqual({ kind: 'maintain' });
    // Windows·Linux 꼴(대문자 key 도 같다)
    expect(shellShortcut(press('t', 'KeyT'))).toEqual({ kind: 'theme' });
    expect(shellShortcut(press('N', 'KeyN'))).toEqual({ kind: 'notices' });
  });

  test('key 만 맞고 자판 위치가 다르면 고르지 않는다(숫자 패드·다른 글쇠)', () => {
    expect(shellShortcut(press('1', 'Numpad1'))).toBeNull();
    expect(shellShortcut(press('t', 'KeyY'))).toBeNull();
    expect(shellShortcut(press('7', 'Digit7'))).toBeNull();
    expect(shellShortcut(press('0', 'Digit0'))).toBeNull();
    expect(shellShortcut(press('b', 'KeyB'))).toBeNull(); // Alt+B 는 작업 공간이 듣는다
  });

  test('Alt 가 없거나 Ctrl·Cmd 가 함께면(AltGr 포함) 셸 단축키가 아니다', () => {
    expect(shellShortcut(press('1', 'Digit1', { altKey: false }))).toBeNull();
    expect(shellShortcut(press('1', 'Digit1', { ctrlKey: true }))).toBeNull();
    expect(shellShortcut(press('¡', 'Digit1', { metaKey: true }))).toBeNull();
    expect(shellShortcut(press('t', 'KeyT', { ctrlKey: true }))).toBeNull();
  });
});
