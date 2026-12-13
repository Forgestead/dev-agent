import type { Screen } from '@api/screens.ts';

import { screenByKey } from './routes.ts';

/** Alt 단축키가 보는 키 입력 */
export type ShortcutKey = Pick<KeyboardEvent, 'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'target'>;

/** 셸 단축키가 할 일 */
export type ShellShortcut =
  | { readonly kind: 'screen'; readonly screen: Screen }
  | { readonly kind: 'theme' | 'notices' | 'maintain' };

/** 글자를 치지 않는 `<input>` */
const NON_TEXT_INPUTS: ReadonlySet<string> = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/**
 * 글자를 치는 곳인가: 텍스트 계열 `<input>`, `<textarea>`, `<select>`, contenteditable(조상이 켠 것 포함).
 * DOM 없이 시험하도록 요소의 모양(`tagName`·`type`·`isContentEditable`)으로 본다.
 */
export function isEditable(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') {
    return false;
  }
  const el = target as { readonly tagName?: unknown; readonly type?: unknown; readonly isContentEditable?: unknown };
  if (el.isContentEditable === true) {
    return true;
  }
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return tag === 'INPUT' && !NON_TEXT_INPUTS.has(typeof el.type === 'string' ? el.type.toLowerCase() : 'text');
}

/**
 * Alt 단축키의 논리 글쇠('0'…'9', 'a'…'z'). 단축키가 아니면 null — 세 제품(dev·research·video) 공통 규칙이다.
 *
 * 1. 글쇠가 낸 글자(`key`)가 ASCII 영문·숫자면 그것. 자판 배열을 따른다(Windows·Linux 의 Alt, Dvorak·AZERTY 글자).
 * 2. 아니면 자판 위치(`code`: `Digit1`·`KeyT`). macOS 의 Option 은 `¡`·`†`·Dead 를, AZERTY 숫자 줄은 `&`·`é` 를 낸다.
 * 3. 다만 그 글쇠가 글자를 치는 중이고 초점이 입력 칸이면 단축키가 아니다. 글자 입력이 우선이다
 *    (독일어 Mac Option+L `@`, Option+5 `[`, 스페인어 Option+N `ñ`).
 *
 * Ctrl·Cmd 가 함께면(Ctrl+Alt 는 AltGr) 아니다. 한글 조합 중도 아니다.
 * 숫자 패드도 아니다. Windows 의 Alt+숫자 패드는 글자 코드 입력이다(Alt+164 → ñ).
 */
export function altShortcutKey(e: ShortcutKey): string | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.isComposing) {
    return null;
  }
  if (e.code.startsWith('Numpad')) {
    return null;
  }
  if (/^[a-z0-9]$/i.test(e.key)) {
    return e.key.toLowerCase();
  }
  const m = /^(?:Digit(\d)|Key([A-Z]))$/.exec(e.code);
  if (m === null) {
    return null;
  }
  if ((e.key.length === 1 || e.key === 'Dead') && isEditable(e.target)) {
    return null;
  }
  const k = m[1] ?? m[2];
  return k === undefined ? null : k.toLowerCase();
}

const LETTERS: Readonly<Record<string, ShellShortcut>> = {
  t: { kind: 'theme' },
  n: { kind: 'notices' },
  m: { kind: 'maintain' },
};

/** Alt+1~6 탭, Alt+T 테마, Alt+N 알림함, Alt+M 플랫폼 관리. 아니면 null. 글쇠는 `altShortcutKey` 로 판별한다. */
export function shellShortcut(e: ShortcutKey): ShellShortcut | null {
  const k = altShortcutKey(e);
  if (k === null) {
    return null;
  }
  if (/^\d$/.test(k)) {
    const screen = screenByKey(k);
    return screen === null ? null : { kind: 'screen', screen };
  }
  return LETTERS[k] ?? null;
}
