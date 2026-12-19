import { esc } from '../../lib/md-lite.ts';

/**
 * 리서치 결과 문서의 마크다운 → HTML(옛 `research.html` 의 `md()` 를 옮긴 것): 제목(#~####)·표·코드 블록·인용·가로줄·
 * 들여쓰기 2단계까지의 목록·문단(줄 잇기는 <br>)과, 글 안의 `코드`·**굵게**·*기울임*·[글](주소)·주소 링크.
 *
 * **모든 글은 먼저 이스케이프한다** — 넣는 태그는 이 함수가 만든 것뿐이고, 링크 주소는 `http://`·`https://` 로 시작하는 것만이다
 * (따옴표는 `&quot;` 로 남아 속성을 닫지 못한다). 글 안 꾸밈은 이미 만든 태그를 다시 훑지 않도록 코드·링크를 자리표시로 빼 두었다가
 * 마지막에 넣는다 — 옛 화면은 만든 `<a href="…">` 안의 주소를 한 번 더 링크로 바꿔 속성이 깨질 수 있었다.
 * 결과는 `dangerouslySetInnerHTML` 로 넣는다.
 */

/** 자리표시 앞뒤 글자(입력에서는 미리 지운다 — 입력이 자리표시를 흉내 내지 못하게) */
const MARK = '\u0000';
const MARK_RE = /\u0000/g;
const SLOT_RE = /\u0000(\d+)\u0000/g;

function emphasis(s: string): string {
  return s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,]|$)/g, '$1<em>$2</em>');
}

const link = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;

/** 한 줄(또는 문단·칸) 안의 꾸밈. */
export function inline(raw: string): string {
  const slots: string[] = [];
  const hold = (html: string) => `${MARK}${slots.push(html) - 1}${MARK}`;
  let s = esc(raw.replace(MARK_RE, ''));
  s = s.replace(/`([^`]+)`/g, (_m, code: string) => hold(`<code>${code}</code>`));
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)\u0000]+)\)/g, (_m, text: string, href: string) => hold(link(href, emphasis(text))));
  s = emphasis(s);
  // 맨 주소: 따옴표 바로 뒤(옛 규칙)·태그 바로 뒤(굵게 안의 주소 등 — 옛 규칙)·자리표시 바로 뒤는 링크로 바꾸지 않는다.
  // 글은 이미 이스케이프돼 있으므로 주소는 이스케이프한 따옴표·꺾쇠(&quot; &gt; &lt;) 앞에서 끝낸다 — "https://…" 나 <https://…> 의
  // 닫는 문자가 주소에 딸려 들어가지 않게(질의 문자열의 &amp; 는 주소의 일부다)
  s = s.replace(
    /(^|[^'">\u0000])(https?:\/\/(?:(?!&quot;|&gt;|&lt;)[^\s<)\u0000])+)/g,
    (_m, pre: string, href: string) => pre + hold(link(href, href)),
  );
  const restore = (t: string): string => t.replace(SLOT_RE, (_m, i: string) => restore(slots[Number(i)] ?? ''));
  return restore(s);
}

const isTableRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
const isSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const cells = (l: string) =>
  l
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
const LIST_RE = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
/** 문단을 끝내는 줄(제목·코드·목록·인용·표) */
const BLOCK_START = /^(#{1,4}\s|```|\s*([-*•]|\d+[.)])\s|\s*>|\s*\|)/;

export function md(src: string): string {
  const lines = String(src).replace(/\r/g, '').split('\n');
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const l = lines[i] ?? '';
    if (l.startsWith('```')) {
      let code = '';
      i++;
      while (i < lines.length && !(lines[i] ?? '').startsWith('```')) {
        code += `${esc(lines[i])}\n`;
        i++;
      }
      i++;
      out += `<pre><code>${code}</code></pre>`;
      continue;
    }
    if (isTableRow(l) && i + 1 < lines.length && isSep(lines[i + 1] ?? '')) {
      const head = cells(l);
      i += 2;
      let rows = '';
      while (i < lines.length && isTableRow(lines[i] ?? '')) {
        rows += `<tr>${cells(lines[i] ?? '')
          .map((c) => `<td>${inline(c)}</td>`)
          .join('')}</tr>`;
        i++;
      }
      out += `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,4})\s+(.*)$/.exec(l)) !== null) {
      const lv = (m[1] ?? '#').length;
      out += `<h${lv}>${inline(m[2] ?? '')}</h${lv}>`;
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
      out += '<hr>';
      i++;
      continue;
    }
    if (/^\s*>/.test(l)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? '')) {
        q.push(inline((lines[i] ?? '').replace(/^\s*>\s?/, '')));
        i++;
      }
      out += `<blockquote>${q.join('<br>')}</blockquote>`;
      continue;
    }
    if (/^\s*([-*•]|\d+[.)])\s+/.test(l)) {
      // 들여쓰기 2단계까지의 목록
      const stack: ('ul' | 'ol')[] = [];
      let html = '';
      while (i < lines.length && (m = LIST_RE.exec(lines[i] ?? '')) !== null) {
        const depth = Math.min(2, Math.floor((m[1] ?? '').replace(/\t/g, '  ').length / 2));
        const type = /\d/.test(m[2] ?? '') ? 'ol' : 'ul';
        while (stack.length > depth + 1) {
          html += `</li></${stack.pop()}>`;
        }
        if (stack.length === depth + 1) {
          html += '</li>';
        }
        while (stack.length < depth + 1) {
          html += `<${type}>`;
          stack.push(type);
        }
        html += `<li>${inline(m[3] ?? '')}`;
        i++;
      }
      while (stack.length > 0) {
        html += `</li></${stack.pop()}>`;
      }
      out += html;
      continue;
    }
    if (l.trim() === '') {
      i++;
      continue;
    }
    let p = l;
    i++;
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && !BLOCK_START.test(lines[i] ?? '')) {
      p += `\n${lines[i]}`;
      i++;
    }
    out += `<p>${inline(p).replace(/\n/g, '<br>')}</p>`;
  }
  return out;
}

/** 같은 문서를 갱신 때마다 다시 바꾸지 않는다(옛 `UI.memo` — 최근 것 조금만 기억). */
const cache = new Map<string, string>();
const CACHE_MAX = 40;

export function mdCached(src: string): string {
  let v = cache.get(src);
  if (v === undefined) {
    if (cache.size >= CACHE_MAX) {
      cache.clear();
    }
    v = md(src);
    cache.set(src, v);
  }
  return v;
}
