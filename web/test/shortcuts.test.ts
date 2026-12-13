import { describe, expect, test } from 'bun:test';

import { altShortcutKey, isEditable, type ShortcutKey, shellShortcut } from '../src/shell/shortcuts.ts';

/** 초점 자리(DOM 없이 요소의 모양만) */
const BODY = { tagName: 'BODY', isContentEditable: false } as unknown as EventTarget;
const TEXTAREA = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as EventTarget;
const INPUT = { tagName: 'INPUT', type: 'text', isContentEditable: false } as unknown as EventTarget;

/** Alt 를 누른 키 입력 하나. 기본은 입력 칸 밖(body) */
function press(key: string, code: string, more: Partial<ShortcutKey> = {}): ShortcutKey {
  return { key, code, altKey: true, ctrlKey: false, metaKey: false, isComposing: false, target: BODY, ...more };
}

const screenOf = (key: string, code: string, more: Partial<ShortcutKey> = {}) => {
  const s = shellShortcut(press(key, code, more));
  return s?.kind === 'screen' ? s.screen.id : (s?.kind ?? null);
};

describe('Alt 단축키 판별(세 제품 공통 규칙)', () => {
  test('macOS US: Option+1(¡)은 입력 칸 밖에서 1, textarea 안에서는 글자 입력이라 null', () => {
    expect(altShortcutKey(press('¡', 'Digit1'))).toBe('1');
    expect(altShortcutKey(press('¡', 'Digit1', { target: TEXTAREA }))).toBeNull();
  });

  test('macOS 독일어: Option+5 `[`·Option+6 `]`·Option+L `@` 는 입력 칸 안에서 글자로 들어간다', () => {
    expect(altShortcutKey(press('[', 'Digit5', { target: TEXTAREA }))).toBeNull();
    expect(altShortcutKey(press(']', 'Digit6', { target: TEXTAREA }))).toBeNull();
    expect(altShortcutKey(press('@', 'KeyL', { target: INPUT }))).toBeNull();
    // 입력 칸 밖에서는 자판 위치로 단축키
    expect(altShortcutKey(press('[', 'Digit5'))).toBe('5');
  });

  test('macOS 스페인어·스웨덴어·폴란드어·포르투갈어: Option+2 `@` 와 Option+N(Dead, ñ)은 입력 칸 안에서 글자', () => {
    expect(altShortcutKey(press('@', 'Digit2', { target: TEXTAREA }))).toBeNull();
    expect(altShortcutKey(press('@', 'Digit2', { target: INPUT }))).toBeNull();
    expect(altShortcutKey(press('Dead', 'KeyN', { target: INPUT }))).toBeNull();
    expect(altShortcutKey(press('Dead', 'KeyN'))).toBe('n');
  });

  test('Windows·Linux: Alt+1 은 key 가 숫자라 textarea 안에서도 단축키', () => {
    expect(altShortcutKey(press('1', 'Digit1', { target: TEXTAREA }))).toBe('1');
    expect(altShortcutKey(press('T', 'KeyT', { target: INPUT }))).toBe('t');
  });

  test('Dvorak·AZERTY: 글자는 글쇠에 적힌 글자를 따르고, AZERTY 숫자 줄(&)은 위치로', () => {
    expect(altShortcutKey(press('t', 'KeyK'))).toBe('t'); // Dvorak 의 T 글쇠
    expect(altShortcutKey(press('b', 'KeyN'))).toBe('b'); // Dvorak 의 B 글쇠는 KeyN 자리
    expect(altShortcutKey(press('m', 'Semicolon'))).toBe('m'); // AZERTY 의 M 글쇠
    expect(altShortcutKey(press('&', 'Digit1'))).toBe('1');
  });

  test('한글 조합 중, Ctrl·Cmd 가 함께(AltGr 포함), Alt 없음, 숫자 패드는 단축키가 아니다', () => {
    expect(altShortcutKey(press('1', 'Digit1', { isComposing: true }))).toBeNull();
    expect(altShortcutKey(press('1', 'Digit1', { ctrlKey: true }))).toBeNull();
    expect(altShortcutKey(press('¡', 'Digit1', { metaKey: true }))).toBeNull();
    expect(altShortcutKey(press('1', 'Digit1', { altKey: false }))).toBeNull();
    expect(altShortcutKey(press('1', 'Numpad1'))).toBeNull();
  });

  test('영문·숫자가 아니고 자판 위치도 글자·숫자 글쇠가 아니면 null', () => {
    expect(altShortcutKey(press('ArrowDown', 'ArrowDown'))).toBeNull();
    expect(altShortcutKey(press('Alt', 'AltLeft'))).toBeNull();
    expect(altShortcutKey(press('…', 'Semicolon'))).toBeNull();
  });
});

describe('입력 칸 판별', () => {
  test('텍스트 계열 input·textarea·select·contenteditable 은 입력 칸, 체크 상자·단추·body 는 아니다', () => {
    expect(isEditable(TEXTAREA)).toBe(true);
    expect(isEditable(INPUT)).toBe(true);
    expect(isEditable({ tagName: 'input', type: 'search' } as unknown as EventTarget)).toBe(true);
    expect(isEditable({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(isEditable({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditable({ tagName: 'INPUT', type: 'checkbox' } as unknown as EventTarget)).toBe(false);
    expect(isEditable({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false);
    expect(isEditable(BODY)).toBe(false);
    expect(isEditable(null)).toBe(false);
  });
});

describe('셸 단축키', () => {
  test('Alt+1~6 은 탭(Windows·Linux 꼴: key 가 숫자)', () => {
    expect(['1', '2', '3', '4', '5', '6'].map((d) => screenOf(d, `Digit${d}`))).toEqual([
      'home',
      'agent',
      'research',
      'workspace',
      'messenger',
      'settings',
    ]);
    expect(screenOf('7', 'Digit7')).toBeNull();
    expect(screenOf('0', 'Digit0')).toBeNull();
  });

  test('macOS 의 Option+숫자·T·N·M 은 입력 칸 밖에서 탭·테마·알림함·플랫폼 관리', () => {
    expect(screenOf('¡', 'Digit1')).toBe('home');
    expect(screenOf('™', 'Digit2')).toBe('agent');
    expect(screenOf('§', 'Digit6')).toBe('settings');
    expect(screenOf('†', 'KeyT')).toBe('theme');
    expect(screenOf('Dead', 'KeyN')).toBe('notices');
    expect(screenOf('µ', 'KeyM')).toBe('maintain');
  });

  test('macOS 의 Option+T 를 textarea 안에서 누르면 테마가 아니라 글자(†)', () => {
    expect(shellShortcut(press('†', 'KeyT', { target: TEXTAREA }))).toBeNull();
  });

  test('Dvorak 의 Alt+B(KeyN 자리)는 알림함이 아니다(작업 공간 Alt+B 와 겹치지 않는다)', () => {
    expect(shellShortcut(press('b', 'KeyN'))).toBeNull();
    expect(screenOf('n', 'KeyL')).toBe('notices'); // Dvorak 의 N 글쇠
  });

  test('AZERTY 의 Alt+M(Semicolon 자리)은 플랫폼 관리, Alt+&(Digit1)는 홈', () => {
    expect(screenOf('m', 'Semicolon')).toBe('maintain');
    expect(screenOf('&', 'Digit1')).toBe('home');
  });

  test('숫자 패드는 예전(key 로 보던 때)과 달리 탭을 고르지 않는다 — Windows 의 Alt+숫자 패드는 글자 코드 입력', () => {
    expect(shellShortcut(press('1', 'Numpad1'))).toBeNull();
  });

  test('Alt+B 처럼 셸 단축키가 아닌 글자는 null(화면이 듣는다)', () => {
    expect(shellShortcut(press('b', 'KeyB'))).toBeNull();
    expect(shellShortcut(press('p', 'KeyP'))).toBeNull();
  });
});
