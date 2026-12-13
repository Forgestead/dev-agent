import type { Screen } from '@api/screens.ts';

import { screenByKey } from './routes.ts';

/** 셸 단축키가 보는 키 입력. `key` 는 보지 않는다 — 시험은 macOS 꼴(`key: '¡'`)을 그대로 넘긴다. */
export type ShortcutKey = Pick<KeyboardEvent, 'code' | 'altKey' | 'ctrlKey' | 'metaKey'>;

/** 셸 단축키가 할 일 */
export type ShellShortcut =
  | { readonly kind: 'screen'; readonly screen: Screen }
  | { readonly kind: 'theme' | 'notices' | 'maintain' };

const LETTERS: Readonly<Record<string, ShellShortcut>> = {
  KeyT: { kind: 'theme' },
  KeyN: { kind: 'notices' },
  KeyM: { kind: 'maintain' },
};

/**
 * Alt+1~6 탭, Alt+T 테마, Alt+N 알림함, Alt+M 플랫폼 관리. 아니면 null(Ctrl·Cmd 가 함께 눌렸을 때도 — AltGr 는 Ctrl+Alt 다).
 * 자판 위치(`code`: `Digit1`·`KeyT`)로 본다. macOS 의 Option+숫자·글자는 `key` 가 다른 글자(`¡`·`†`·Dead)라
 * `key` 로 보면 먹지 않는다. 한글 입력 중이어도 `code` 는 같다.
 */
export function shellShortcut(e: ShortcutKey): ShellShortcut | null {
  if (!e.altKey || e.ctrlKey || e.metaKey) {
    return null;
  }
  const digit = /^Digit(\d)$/.exec(e.code)?.[1];
  if (digit !== undefined) {
    const screen = screenByKey(digit);
    return screen === null ? null : { kind: 'screen', screen };
  }
  return LETTERS[e.code] ?? null;
}
