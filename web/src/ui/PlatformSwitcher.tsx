import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { api } from '../lib/api.ts';
import { notices, useNotices } from '../lib/notices.ts';
import { Apps, Arrow, Refresh } from './icons.tsx';
import { useMaintain } from './maintain-store.ts';
import { isPlatformsResponse, pageAddress, type SwitchLoad, type SwitchRow, switchView } from './platform-switch.ts';

/** 메뉴를 그린 뒤 초점을 둘 줄 */
type Aim = 'first' | 'last' | null;

/**
 * 상단바 브랜드 옆의 「플랫폼 전환」 단추와 메뉴. 메뉴를 열 때마다 `GET /api/platforms` 를 한 번 부른다(주기적으로 묻지 않는다).
 * 떠 있는 다른 제품은 링크다 — 같은 탭으로 옮겨 가고, 가운데 누르기·Ctrl/Cmd+누르기의 새 탭은 브라우저가 한다(다른 출처라 셸이 가로채지 않는다).
 * 줄의 모양은 `platform-switch.ts` 의 `switchView` 가 정한다.
 *
 * 키보드(WAI-ARIA 메뉴 단추): Enter·Space·↓ 로 열고 첫 줄로, ↑ 로 열고 끝 줄로. 메뉴 안에서 ↑↓·Home·End 로 줄을 옮긴다
 * (비활성 줄도 초점은 받는다 — 화면 읽기에서 꺼진 제품도 들리게. 고르지는 못한다). Esc·바깥 누르기는 닫고 초점을 단추로 돌려준다.
 * Tab 은 닫고 단추 다음으로 넘어간다. 새 전역 단축키는 없다.
 * 알림함, 플랫폼 관리 창이 열리거나 화면(`active`)을 옮기면 닫는다.
 */
export function PlatformSwitcher({ active }: { readonly active: string }) {
  const [open, setOpen] = useState(false);
  const noticesOpen = useNotices().open;
  const maintainOpen = useMaintain().open;
  const [load, setLoad] = useState<SwitchLoad>({ kind: 'loading' });
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const aim = useRef<Aim>(null);
  /** 늦게 온 앞 응답이 새 응답을 덮지 않게 */
  const seq = useRef(0);

  const fetchList = useCallback(() => {
    const mine = ++seq.current;
    setLoad({ kind: 'loading' });
    api.platforms().then(
      (r) => {
        if (seq.current === mine) {
          setLoad(isPlatformsResponse(r) ? { kind: 'ok', platforms: r.platforms, discovery: r.discovery } : { kind: 'error' });
        }
      },
      () => {
        if (seq.current === mine) {
          setLoad({ kind: 'error' });
        }
      },
    );
  }, []);

  const items = (): HTMLElement[] => [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

  const show = (focus: Aim): void => {
    aim.current = focus;
    // 알림함과 함께 열리지 않게(390px 에서는 둘 다 화면 폭이라 겹친다). 단추를 누르면 문서 누르기로도 닫히지만 ↑↓ 로 열면 아니다
    notices.setOpen(false);
    setOpen(true);
    fetchList();
  };

  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) {
      button.current?.focus();
    }
  };

  // 메뉴가 열린 동안 창이 다시 보이거나 초점을 얻으면 한 번 다시 부른다 — 그 사이 다른 제품이 꺼지면 남은 링크가
  // 브라우저 오류 화면으로 옮겨 간다. 탭으로 돌아올 때 둘이 잇달아 오므로 0.5초 안의 것은 하나로 합친다. 주기 조회는 하지 않는다
  useEffect(() => {
    if (!open) {
      return;
    }
    let last = 0;
    const again = () => {
      const now = Date.now();
      if (now - last < 500) {
        return;
      }
      last = now;
      fetchList();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        again();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', again);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', again);
    };
  }, [open, fetchList]);

  // 알림함, 플랫폼 관리 창이 열리거나(단축키 포함) 화면을 옮기면 닫는다. 초점이 메뉴 안이었으면 단추로 돌려준다
  // (숨긴 줄에 초점이 남지 않게. 모달 창이 열렸으면 단추는 그 뒤라 초점을 받지 않는다)
  useEffect(() => {
    if (noticesOpen || maintainOpen) {
      // 플랫폼 관리 창은 이 효과 뒤에 열린다(같은 그리기에서 상단바가 `Maintain` 보다 먼저 효과를 돈다). 모달은 열 때의
      // 초점을 닫을 때 돌려주므로, 숨길 줄에 남아 있으면 문서 처음으로 떨어진다. 창이 열리기 전에 단추로 옮겨 둔다
      if (menu.current?.contains(document.activeElement)) {
        button.current?.focus();
      }
      setOpen(false);
    }
  }, [noticesOpen, maintainOpen]);
  useEffect(() => {
    setOpen(false);
  }, [active]);
  useEffect(() => {
    if (!open && menu.current?.contains(document.activeElement)) {
      button.current?.focus();
    }
  }, [open]);

  // 연 뒤(또는 다시 시도 뒤) 줄이 그려지면 초점을 옮긴다. 줄은 부르는 동안에도 셋이 다 있다(확인 중)
  useEffect(() => {
    if (!open || aim.current === null) {
      return;
    }
    const list = items();
    const target = aim.current === 'last' ? list[list.length - 1] : list[0];
    aim.current = null;
    target?.focus();
  }, [open, load]);

  // 바깥을 누르면 닫는다. 다른 단추(알림함 종)가 전파를 막아도 보도록 잡기 단계에서 듣는다.
  // 누른 곳이 초점을 받는 것(입력 칸 등)이면 그대로 두고, 아니면 단추로 돌려준다 — 초점은 누르기의 기본 동작이 끝난 뒤에 본다
  useEffect(() => {
    if (!open) {
      return;
    }
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && wrap.current?.contains(e.target)) {
        return;
      }
      setOpen(false);
      setTimeout(() => {
        const a = document.activeElement;
        if (a === null || a === document.body || (menu.current?.contains(a) ?? false)) {
          button.current?.focus();
        }
      }, 0);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  const onWrapKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };

  const onButtonKey = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') {
      return;
    }
    e.preventDefault();
    const last = e.key === 'ArrowUp';
    if (!open) {
      show(last ? 'last' : 'first');
      return;
    }
    const list = items();
    (last ? list[list.length - 1] : list[0])?.focus();
  };

  const onMenuKey = (e: ReactKeyboardEvent) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const move = (i: number) => {
      e.preventDefault();
      list[(i + list.length) % list.length]?.focus();
    };
    switch (e.key) {
      case 'ArrowDown':
        move(at + 1);
        return;
      case 'ArrowUp':
        move(at < 0 ? list.length - 1 : at - 1);
        return;
      case 'Home':
        move(0);
        return;
      case 'End':
        move(list.length - 1);
        return;
      case 'Tab':
        // 단추로 돌려 둔 뒤 브라우저의 Tab 이동에 맡긴다 — 단추 다음(Shift 면 앞)으로 간다. 숨긴 줄에서 Tab 이 문서 처음으로 튀지 않게
        button.current?.focus();
        setOpen(false);
        return;
      case 'Enter':
      case ' ': {
        const el = at < 0 ? null : list[at];
        if (el === undefined || el === null) {
          return;
        }
        if (el.getAttribute('aria-disabled') === 'true') {
          e.preventDefault();
          return;
        }
        // 링크·단추의 Enter 는 브라우저 기본 동작 그대로. Space 는 링크가 받지 않으므로 누른 것으로 바꾼다
        if (e.key === ' ') {
          e.preventDefault();
          el.click();
        }
        return;
      }
    }
  };

  const retry = () => {
    aim.current = 'first';
    fetchList();
  };

  const view = switchView(load, pageAddress(location));
  return (
    <div className="pswitch" ref={wrap} onKeyDown={onWrapKey}>
      <button
        type="button"
        ref={button}
        className={`icon-btn${open ? ' on' : ''}`}
        id="platformBtn"
        title="플랫폼 전환"
        aria-label="플랫폼 전환"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="platformMenu"
        onClick={() => (open ? close(false) : show('first'))}
        onKeyDown={onButtonKey}
      >
        <Apps />
      </button>
      <div className="pswitch-pop" id="platformPop" hidden={!open}>
        <div className="pshead">플랫폼 전환</div>
        <div className="psnotes" id="platformNote" role="status">
          {view.notes.map((n) => (
            <div key={n.text} className={`psnote ${n.cls}`}>
              {n.text}
            </div>
          ))}
        </div>
        <div
          className="psmenu"
          role="menu"
          id="platformMenu"
          ref={menu}
          aria-label="플랫폼 전환"
          aria-describedby={view.notes.length > 0 ? 'platformNote' : undefined}
          aria-busy={load.kind === 'loading'}
          onKeyDown={onMenuKey}
        >
          {view.retry ? (
            <button type="button" role="menuitem" tabIndex={-1} className="btn sm psretry" onClick={retry}>
              <Refresh size={13} />
              다시 시도
            </button>
          ) : null}
          {view.rows.map((r) => (
            <Row key={r.id} row={r} onGo={() => setOpen(false)} />
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 메뉴의 한 줄. 모두 `<a>` 로 그린다 — 확인 중에서 떠 있음으로 바뀌어도 같은 요소라 초점이 남는다.
 * 옮겨 갈 수 있는 줄만 주소(`href`)가 있고, 나머지는 `aria-disabled` 로 고르지 못한다.
 */
function Row({ row, onGo }: { readonly row: SwitchRow; readonly onGo: () => void }) {
  const go = row.kind === 'go' && row.href !== null;
  const inner = (
    <>
      <span className={`psdot ${row.dot}`} aria-hidden="true" />
      <span className="psb">
        <span className="psn">
          <b>{row.name}</b> <span className="psl">{row.label}</span>
        </span>
        <span className="pss">{row.status}</span>
      </span>
      {row.kind === 'current' ? (
        <span className="pstag">지금</span>
      ) : go ? (
        <span className="psgo" aria-hidden="true">
          <Arrow size={13} />
        </span>
      ) : null}
    </>
  );
  if (go) {
    return (
      <a role="menuitem" tabIndex={-1} className={`psitem ${row.kind}`} data-platform={row.id} href={row.href!} onClick={onGo}>
        {inner}
      </a>
    );
  }
  return (
    <a
      role="menuitem"
      tabIndex={-1}
      className={`psitem ${row.kind}`}
      data-platform={row.id}
      aria-disabled="true"
      aria-current={row.kind === 'current' ? 'page' : undefined}
      onClick={(e: ReactMouseEvent) => e.preventDefault()}
    >
      {inner}
    </a>
  );
}
