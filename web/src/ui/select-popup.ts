/**
 * 선택 상자: 브라우저 기본 펼침 목록 대신 공통 스타일의 목록(`ui.css` 의 `.selpop`)을 띄운다. 항목이 많으면(8개 이상) 검색칸.
 * `<select>` 요소는 그대로 두고(값·change 이벤트·React 의 onChange 가 그대로 돈다)
 * 목록은 열 때의 option 으로 만든다. 고르면 `selectedIndex` 를 바꾸고 input·change 이벤트를 보낸다.
 * 제외: multiple · size>1 · data-native 속성 · 비활성. 문서마다 한 번 `installSelectPopup()` 한다.
 */
interface Open {
  readonly el: HTMLDivElement;
  readonly sel: HTMLSelectElement;
}

let pop: Open | null = null;

const custom = (s: Element | null): s is HTMLSelectElement =>
  s instanceof HTMLSelectElement && !s.multiple && s.size <= 1 && !s.disabled && !s.hasAttribute('data-native');

function close(refocus: boolean): void {
  if (pop === null) {
    return;
  }
  const s = pop.sel;
  pop.el.remove();
  s.classList.remove('open');
  pop = null;
  if (refocus && s.isConnected) {
    s.focus();
  }
}

function open(sel: HTMLSelectElement): void {
  close(false);
  const opts = [...sel.options].filter((o) => !o.hidden);
  const el = document.createElement('div');
  el.className = 'selpop';
  const q = opts.length > 7 ? document.createElement('input') : null;
  if (q !== null) {
    q.className = 'sq';
    q.placeholder = '검색';
    q.autocomplete = 'off';
    q.spellcheck = false;
    el.appendChild(q);
  }
  const list = document.createElement('div');
  list.className = 'sl';
  list.tabIndex = -1;
  el.appendChild(list);
  let shown: HTMLOptionElement[] = [];
  let cur = 0;
  const mark = () => {
    [...list.children].forEach((c, i) => c.classList.toggle('cur', i === cur));
    list.children[cur]?.scrollIntoView({ block: 'nearest' });
  };
  const draw = () => {
    const kw = q === null ? '' : q.value.trim().toLowerCase();
    shown = opts.filter((o) => kw === '' || o.text.toLowerCase().includes(kw));
    cur = Math.max(
      0,
      shown.findIndex((o) => o.index === sel.selectedIndex),
    );
    list.replaceChildren(
      ...(shown.length
        ? shown.map((o, i) => {
            const d = document.createElement('div');
            d.className = `so${o.index === sel.selectedIndex ? ' sel' : ''}${o.disabled ? ' dis' : ''}`;
            d.dataset.i = String(i);
            d.title = o.text;
            d.textContent = o.text;
            return d;
          })
        : [Object.assign(document.createElement('div'), { className: 'se', textContent: '일치하는 항목이 없습니다' })]),
    );
    mark();
  };
  const pick = (i: number) => {
    const o = shown[i];
    if (o === undefined || o.disabled) {
      return;
    }
    close(true);
    if (!sel.isConnected || sel.selectedIndex === o.index) {
      return;
    }
    sel.selectedIndex = o.index;
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const itemOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>('.so') : null);
  list.addEventListener('mousedown', (e) => e.preventDefault()); // 검색칸 초점 유지
  list.addEventListener('click', (e) => {
    const t = itemOf(e.target);
    if (t !== null) {
      pick(Number(t.dataset.i));
    }
  });
  list.addEventListener('mousemove', (e) => {
    const t = itemOf(e.target);
    if (t !== null && Number(t.dataset.i) !== cur) {
      cur = Number(t.dataset.i);
      mark();
    }
  });
  q?.addEventListener('input', draw);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length) {
        cur = (cur + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length;
        mark();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(cur);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // 창(dialog) 안에서는 목록만 닫는다
      close(true);
    } else if (e.key === 'Tab') {
      close(true);
    }
  });
  (sel.closest('dialog[open]') ?? document.body).appendChild(el); // 모달 창 안의 선택 상자는 창 안에 붙여야 위에 보인다
  const r = sel.getBoundingClientRect();
  el.style.minWidth = `${Math.max(r.width, 170)}px`;
  const below = window.innerHeight - r.bottom - 12;
  const up = below < 200 && r.top > below;
  const head = q === null ? 12 : 48;
  el.style.setProperty('--sl-max', `${Math.max(110, Math.min(320, (up ? r.top - 12 : below) - head))}px`);
  pop = { el, sel };
  sel.classList.add('open');
  draw();
  el.style.top = `${up ? Math.max(8, r.top - el.offsetHeight - 4) : r.bottom + 4}px`;
  el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8))}px`;
  (q ?? list).focus({ preventScroll: true });
}

/** 열린 목록을 닫는다(화면을 옮길 때 — 가려진 화면의 선택 상자 목록이 떠 있지 않게). */
export function closeSelectPopup(): void {
  close(false);
}

let installed = false;

export function installSelectPopup(): void {
  if (installed) {
    return;
  }
  installed = true;
  document.addEventListener(
    'mousedown',
    (e) => {
      if (pop !== null && !pop.el.contains(e.target as Node)) {
        const same = e.target === pop.sel;
        close(false);
        if (same) {
          e.preventDefault(); // 열린 선택 상자를 다시 누르면 닫기만
          return;
        }
      }
      const s = e.target instanceof Element ? e.target.closest('select') : null;
      if (e.button !== 0 || !custom(s)) {
        return;
      }
      e.preventDefault();
      s.focus();
      open(s);
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (!custom(e.target as Element) || (e.altKey && e.key !== 'ArrowDown') || e.ctrlKey || e.metaKey) {
        return;
      }
      if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        open(e.target as HTMLSelectElement);
      }
    },
    true,
  );
  window.addEventListener('resize', () => close(false));
  window.addEventListener('blur', () => close(false));
  // 선택 상자가 움직이는 스크롤만(로그 자동 스크롤에는 닫지 않음)
  window.addEventListener(
    'scroll',
    (e) => {
      if (pop !== null && e.target instanceof Node && e.target.contains(pop.sel)) {
        close(false);
      }
    },
    true,
  );
}
