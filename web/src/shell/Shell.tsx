import { type ReactNode, useEffect, useRef } from 'react';

import { Shown } from '../lib/awake.tsx';
import { notices } from '../lib/notices.ts';
import { toggleTheme } from '../lib/theme.ts';
import { Guard } from '../ui/Guard.tsx';
import { Maintain } from '../ui/Maintain.tsx';
import { maintainDialog } from '../ui/maintain-store.ts';
import { closeSelectPopup } from '../ui/select-popup.ts';
import { Toasts } from '../ui/toast.tsx';
import { TopBar } from '../ui/TopBar.tsx';
import { linkTarget, screenById } from './routes.ts';
import { SCREEN_VIEWS } from './screen-views.tsx';
import { shell, useShell } from './shell.ts';
import { shellShortcut } from './shortcuts.ts';

/** 같은 출처의 화면 링크를 누르면 탭 이동으로 바꾼다(문서를 새로 읽지 않게). */
function onDocumentClick(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    return;
  }
  const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
  if (a === null || a.getAttribute('target') === '_blank' || a.hasAttribute('download')) {
    return;
  }
  const t = linkTarget(a.getAttribute('href') ?? '', location.href, location.origin);
  if (t !== null) {
    e.preventDefault();
    shell.open(t);
  }
}

/**
 * 단축키: Alt+1~6 탭, Alt+T 테마, Alt+N 알림함, Alt+M 플랫폼 관리. 판별은 `shellShortcut`(글자 먼저, 아니면 자판 위치).
 * 단축키를 실행할 때만 기본 동작을 막는다. 입력 칸 안의 macOS Option 글자(`@`·`[`)는 단축키가 아니라 글자로 들어간다.
 */
function onKeyDown(e: KeyboardEvent): void {
  const s = shellShortcut(e);
  if (s === null) {
    return;
  }
  e.preventDefault();
  if (s.kind === 'screen') {
    shell.open({ screen: s.screen, hash: '' });
  } else if (s.kind === 'theme') {
    toggleTheme();
  } else if (s.kind === 'notices') {
    notices.setOpen(!notices.snapshot().open);
  } else {
    void maintainDialog.open();
  }
}

/**
 * 화면 하나를 담는 칸. 가려질 때 그 안에 열린 창(모달 dialog)을 닫는다 — 모달은 문서 전체를 막으므로,
 * 화면만 숨기면 보이지 않는 창이 다른 탭의 입력까지 막는다(뒤로 가기·Alt+숫자로 옮길 때).
 */
function ScreenBox({ shown, children }: { readonly shown: boolean; readonly children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown) {
      box.current?.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((d) => d.close());
    }
  }, [shown]);
  return (
    <div className="screen" hidden={!shown} ref={box}>
      {children}
    </div>
  );
}

export function Shell() {
  const st = useShell();
  // 화면을 옮기면 떠 있는 선택 상자 목록을 닫는다(목록은 문서 끝에 붙어 있어 화면과 함께 숨지 않는다)
  // `st.current` 는 ref 가 아니라 셸 상태의 지금 화면 id 다(규칙이 이름만 보고 ref 로 읽는다)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => closeSelectPopup(), [st.current]);
  useEffect(() => {
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('click', onDocumentClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return (
    <>
      <div className="app">
        <Guard name="상단바">
          <TopBar active={st.current ?? ''} />
        </Guard>
        {st.visited.map((id) => {
          const Screen = SCREEN_VIEWS[id];
          return Screen === undefined ? null : (
            <Shown key={id} when={st.current === id}>
              <ScreenBox shown={st.current === id}>
                <Guard name={`${screenById(id)?.label ?? id} 화면`}>
                  <Screen hash={st.hashes[id] ?? ''} />
                </Guard>
              </ScreenBox>
            </Shown>
          );
        })}
      </div>
      <Toasts />
      {/* 플랫폼 관리 창은 어느 화면에서나 뜨는 모달이라 화면 칸 밖에 둔다(화면이 가려져도 조회를 쉬지 않게) */}
      <Guard name="플랫폼 관리 창">
        <Maintain />
      </Guard>
    </>
  );
}
