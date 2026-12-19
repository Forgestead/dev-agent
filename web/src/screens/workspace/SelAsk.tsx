import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Quote } from '../../ui/icons.tsx';
import { pickText, quoteLines, type QuotePick, quoteText } from './view.ts';

/**
 * 긁어서 질문: 파일 보기(`.fview`)·답변(`.wa .md`)에서 글을 긁으면 옆에 「이 부분 물어보기」 버튼이 뜨고, 누르면 인용(경로·줄 번호)을
 * 만들어 `onQuote` 로 넘긴다. 줄 번호는 원문 보기(`pre.cd`)에서만 — 미리보기·변경분은 경로만 싣는다.
 * 이 화면 안(`root`)의 선택만 보고, 보이는 동안(`enabled`)만 문서의 마우스·키 입력을 듣는다.
 */
export function SelAsk({
  root,
  enabled,
  file,
  onQuote,
  hideSignal,
}: {
  readonly root: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  /** 지금 파일 보기에 열린 파일 */
  readonly file: () => string | null;
  readonly onQuote: (text: string) => void;
  /** 바뀌면 숨긴다(Esc 등) */
  readonly hideSignal: number;
}) {
  const [rect, setRect] = useState<{ readonly top: number; readonly bottom: number; readonly right: number } | null>(null);
  const pick = useRef<QuotePick | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const fileRef = useRef(file);
  fileRef.current = file;

  useEffect(() => setRect(null), [hideSignal]);

  useEffect(() => {
    if (!enabled) {
      setRect(null);
      return;
    }
    const check = () => {
      const s = window.getSelection();
      const box = root.current;
      if (s === null || s.isCollapsed || s.rangeCount === 0 || box === null) {
        setRect(null);
        return;
      }
      const r = s.getRangeAt(0);
      const n = r.commonAncestorContainer;
      const el = n.nodeType === 1 ? (n as Element) : n.parentElement;
      if (el === null || !box.contains(el)) {
        setRect(null);
        return;
      }
      const inFile = el.closest('.fview');
      const inAns = el.closest('.wa .md');
      const raw = s.toString();
      const text = pickText(raw);
      if ((inFile === null && inAns === null) || text.trim().length < 2) {
        setRect(null);
        return;
      }
      let lines: readonly [number, number] | null = null;
      const cd = inFile !== null ? inFile.querySelector('pre.cd') : null;
      if (cd !== null && cd.contains(r.startContainer)) {
        // 원문 보기: 처음부터 긁기 시작한 곳까지의 글로 줄 번호를 센다
        const pre = document.createRange();
        pre.selectNodeContents(cd);
        pre.setEnd(r.startContainer, r.startOffset);
        lines = quoteLines(pre.toString(), raw);
      }
      pick.current = { text, path: inFile !== null ? fileRef.current() : null, lines };
      const rc = r.getBoundingClientRect();
      setRect({ top: rc.top, bottom: rc.bottom, right: rc.right });
    };
    const onUp = (e: MouseEvent) => {
      if (e.target !== btn.current && !(e.target instanceof Node && btn.current?.contains(e.target))) {
        setTimeout(check, 0);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key === 'Shift') {
        check();
      }
    };
    const onScroll = () => setRect(null);
    const box = root.current;
    document.addEventListener('mouseup', onUp);
    document.addEventListener('keyup', onKeyUp);
    box?.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('keyup', onKeyUp);
      box?.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [enabled, root]);

  // 버튼 크기를 안 뒤에 자리를 잡는다(화면 밖으로 나가지 않게, 아래에 자리가 없으면 위에)
  useLayoutEffect(() => {
    const b = btn.current;
    if (b === null || rect === null) {
      return;
    }
    b.style.left = `${Math.max(8, Math.min(rect.right - 60, window.innerWidth - b.offsetWidth - 12))}px`;
    b.style.top = `${rect.bottom + 8 + b.offsetHeight > window.innerHeight ? Math.max(8, rect.top - b.offsetHeight - 8) : rect.bottom + 8}px`;
  }, [rect]);

  const quote = () => {
    const p = pick.current;
    setRect(null);
    if (p === null) {
      return;
    }
    window.getSelection()?.removeAllRanges();
    onQuote(quoteText(p));
  };

  return (
    <button
      type="button"
      className="selask"
      ref={btn}
      hidden={rect === null}
      // 누르는 동안 긁어 둔 것이 풀리지 않게
      onMouseDown={(e) => e.preventDefault()}
      onClick={quote}
    >
      <Quote />이 부분 물어보기
    </button>
  );
}
