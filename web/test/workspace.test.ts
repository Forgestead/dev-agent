import type { WorkspacePending, WorkspaceThread, WorkspaceTurnView } from '@api/workspace.ts';
import { describe, expect, test } from 'bun:test';

import { isMarkdown, joinPath, mdDoc } from '../src/screens/workspace/md-doc.ts';
import {
  answerIssue,
  appendQuote,
  browseSelectable,
  changedDirs,
  changedFiles,
  changedMap,
  diffRows,
  emptyConv,
  fileModes,
  finderList,
  folderMoved,
  followThread,
  hashOf,
  initialMode,
  insertPath,
  isMention,
  liveLog,
  mergeConv,
  parseHash,
  pickWorkspace,
  pushRecent,
  qoScore,
  quoteLines,
  quoteText,
  readDraft,
  readPopOpen,
  readQuote,
  revertWhat,
  splitPct,
} from '../src/screens/workspace/view.ts';

const raw = (p: string) => `/api/workspaces/7/raw?path=${encodeURIComponent(p)}`;
const doc = (src: string, base = 'docs') => mdDoc(src, { base, raw });

/**
 * 이 변환기가 만드는 태그의 모양 전부. 결과에서 이것들을 지우고 나면 `<`·`>`·`"` 가 하나도 남지 않아야 한다 — 남는다면 문서의 글이
 * 태그나 속성으로 읽힐 수 있다. 속성 값은 따옴표·꺾쇠 없이(이스케이프된 것만) 들어 있어야 한다.
 */
const VALUE = '[^"<>]*';
const OWN_TAGS = new RegExp(
  [
    '</?(?:h[1-6]|p|b|i|del|code|pre|ul|li|ol|table|thead|tbody|tr|th|td|blockquote|a|img)>',
    '<hr>',
    '<pre class="math">',
    '<ol start="\\d+">',
    `<a href="https?://${VALUE}" target="_blank" rel="noopener noreferrer">`,
    `<a href="#" data-open="${VALUE}">`,
    `<img src="/api/workspaces/7/raw\\?path=${VALUE}" alt="${VALUE}">`,
  ].join('|'),
  'g',
);
const leftover = (html: string) => html.replace(OWN_TAGS, '');

/** 결과를 정말로 HTML 로 읽었을 때(브라우저와 같은 규칙은 아니지만 속성 이름만 본다) 나오는 속성 이름 전부 */
function attrNames(html: string): string[] {
  const names: string[] = [];
  for (const tag of html.match(/<[a-z][^>]*>/gi) ?? []) {
    for (const m of tag.slice(1).matchAll(/\s([^\s=>"']+)(?:="[^"]*")?/g)) {
      names.push((m[1] ?? '').toLowerCase());
    }
  }
  return names;
}

describe('작업 공간 문서 미리보기(mdDoc) — 스크립트를 끼워 넣지 못한다', () => {
  const NASTY = [
    // 옛 화면의 구멍: 이스케이프한 글에서 주소를 뽑아 joinPath 가 %22 를 따옴표로 되돌렸다
    '[x](a%22%20onmouseover%3D%22window.__pwned%3D1)',
    '![x](b%22%20onerror%3D%22window.__pwned%3D1.png)',
    '![x](b%22onerror%3D%22window.__pwned%3D1%22.png)',
    '[x](%22onmouseover=%22alert(1))',
    '[y](javascript:window.__pwned=1)',
    '[y](JaVaScRiPt:alert(1))',
    '[y](vbscript:msgbox(1))',
    '[y](data:text/html,<script>alert(1)</script>)',
    '![z](javascript:alert(1))',
    '![z](data:image/svg+xml,<svg onload=alert(1)>)',
    '<img src=x onerror=window.__pwned=1>',
    '<script>window.__pwned=1</script>',
    '"><svg onload=alert(1)>',
    "'><iframe src=javascript:alert(1)>",
    '[x](https://a.com/"onmouseover="alert(1))',
    '[x](https://a.com/https://b.com/"onmouseover=alert(1)//)',
    'https://a.com/"onmouseover="alert(1)',
    '**https://a.com/" x="y**',
    '`<b onclick=x>`',
    '[`"><img src=x onerror=1>`](https://a.com)',
    '![`" onerror="1`](a.png)',
    '![a](`" onerror="1`.png)',
    '[a](https://e/) [b](a%000%00) [c](x%00%31%00)',
    '\u00000\u0000 [a](https://x.com) \u00000\u0000',
    // 표·인용·목록·제목 안
    '| <img src=x onerror=1> | [a](x%22onclick%3D%221.md) |\n|---|---|\n| `"` | ![q](%22onerror%3D%221.png) |',
    '> <a href="javascript:alert(1)">x</a>\n> [y](javascript:alert(1))\n>> ![z](c%22%20onerror%3D%221.gif)',
    '- [a](x%22onclick%3D%221)\n  - ![b](y%22onerror%3D%221.png)\n    1. <img src=x onerror=1>',
    '- [ ] [a](javascript:alert(1))\n- [x] <script>1</script>',
    '# <img src=x onerror=1> [h](%22onclick%3D%22x) #',
    '~~<b>~~ *<i onclick=1>* **"x"**',
    '```\n<script>alert(1)</script>\n```\n$$\n<img src=x onerror=1>\n$$',
    '[![in](a%22onerror%3D%221.png)](https://x.com/%22onclick)',
  ];

  for (const src of NASTY) {
    test(`태그·속성을 끼워 넣지 못한다: ${JSON.stringify(src).slice(0, 70)}`, () => {
      const html = doc(src);
      expect(leftover(html)).not.toMatch(/[<>"]/);
      expect(html).not.toContain('\u0000');
      // href 는 # 아니면 http(s), 그림은 /raw 만
      expect(html).not.toMatch(/href="(?!#"|https?:\/\/)/);
      expect(html).not.toMatch(/src="(?!\/api\/workspaces\/7\/raw\?path=)/);
      // on* 속성 없음, 속성은 정해진 것뿐
      for (const name of attrNames(html)) {
        expect(['href', 'target', 'rel', 'data-open', 'src', 'alt', 'class', 'start']).toContain(name);
      }
      expect(html.toLowerCase()).not.toContain('javascript:"');
      // 링크 안에 링크가 없다
      expect(html).not.toMatch(/<a [^>]*>(?:(?!<\/a>).)*<a /);
    });
  }

  test('옛 구멍 그대로: %22 가 따옴표로 풀려도 속성 안에서 이스케이프된다', () => {
    expect(doc('[x](a%22%20onmouseover%3D%22window.__pwned%3D1)', '')).toBe(
      '<p><a href="#" data-open="a&quot; onmouseover%3D&quot;window.__pwned%3D1">x</a></p>',
    );
    // 그림: 경로를 주소에 넣을 때 다시 인코딩한다(따옴표가 %22 로 — decodeURI 가 풀지 않은 %3D 는 %253D 로)
    expect(doc('![x](b%22%20onerror%3D%22window.__pwned%3D1.png)', '')).toBe(
      '<p><img src="/api/workspaces/7/raw?path=b%22%20onerror%253D%22window.__pwned%253D1.png" alt="x"></p>',
    );
  });

  test('javascript:·data:·vbscript: 링크와 #… 는 글만 남는다', () => {
    expect(doc('[y](javascript:window.__pwned=1)')).toBe('<p>y</p>');
    expect(doc('[y](data:text/html,x) [z](vbscript:x) [w](#top) [m](mailto:a@b.c)')).toBe('<p>y z w m</p>');
    // 주소는 첫 ) 에서 끝난다(옛 규칙) — 남은 ) 는 글자
    expect(doc('![alt](javascript:alert(1))')).toBe('<p>alt)</p>');
  });

  test('글은 이스케이프되어 그대로 보인다', () => {
    expect(doc('<img src=x onerror=alert(1)>')).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p>');
    expect(doc('a "b" & <c>')).toBe('<p>a &quot;b&quot; &amp; &lt;c&gt;</p>');
  });

  test('그림은 작업 공간 안의 png·jpg·gif·webp 만 /raw 로, svg 는 그 파일을 여는 링크, 바깥 그림은 링크', () => {
    expect(doc('![그림](../fig/a.png)')).toBe('<p><img src="/api/workspaces/7/raw?path=fig%2Fa.png" alt="그림"></p>');
    expect(doc('![x](b.JPEG) ![y](c.webp) ![z](d.gif)')).toContain('raw?path=docs%2Fb.JPEG');
    expect(doc('![로고](logo.svg)')).toBe('<p><a href="#" data-open="docs/logo.svg">로고</a></p>');
    expect(doc('![ext](https://tracker.example/p.png)')).toBe(
      '<p><a href="https://tracker.example/p.png" target="_blank" rel="noopener noreferrer">ext</a></p>',
    );
    expect(doc('![](a.png "제목")')).toBe('<p><img src="/api/workspaces/7/raw?path=docs%2Fa.png" alt=""></p>');
  });

  test('링크: 바깥은 새 창, 작업 공간 안은 data-open(문서 폴더 기준, #·? 는 뗀다)', () => {
    expect(doc('[b](https://x.com/a?b=1&c=2)')).toBe(
      '<p><a href="https://x.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">b</a></p>',
    );
    expect(doc('[다음](../guide/next.md#절)')).toBe('<p><a href="#" data-open="guide/next.md">다음</a></p>');
    expect(doc('[루트](/README.md)')).toBe('<p><a href="#" data-open="README.md">루트</a></p>');
    expect(doc('[**굵게** `코드`](a.md)')).toBe('<p><a href="#" data-open="docs/a.md"><b>굵게</b> <code>코드</code></a></p>');
    expect(doc('보기: https://x.com/a. 끝')).toBe(
      '<p>보기: <a href="https://x.com/a" target="_blank" rel="noopener noreferrer">https://x.com/a</a>. 끝</p>',
    );
    // 링크 안의 주소를 다시 링크로 바꾸지 않는다
    expect(doc('[https://a.com](https://b.com)')).toBe(
      '<p><a href="https://b.com" target="_blank" rel="noopener noreferrer">https://a.com</a></p>',
    );
  });

  test('블록: 제목·문단 잇기·중첩 목록·체크 상자·인용·코드·수식·표·가로줄', () => {
    expect(doc('# 제목 #\n\n한 줄\n이어서')).toBe('<h1>제목</h1><p>한 줄 이어서</p>');
    expect(doc('- a\n  - b\n- c')).toBe('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
    expect(doc('3. x\n4. y')).toBe('<ol start="3"><li>x</li><li>y</li></ol>');
    expect(doc('- [ ] 할 일\n- [x] 끝')).toBe('<ul><li>☐ 할 일</li><li>☑ 끝</li></ul>');
    expect(doc('> 인용\n>> 안쪽')).toBe('<blockquote><p>인용</p><blockquote><p>안쪽</p></blockquote></blockquote>');
    expect(doc('```js\nconst a = "<b>";\n```')).toBe('<pre><code>const a = &quot;&lt;b&gt;&quot;;</code></pre>');
    expect(doc('$$\na<b\n$$')).toBe('<pre class="math">$$\na&lt;b\n$$</pre>');
    expect(doc('| a | b |\n|---|:-:|\n| 1 | *2* |')).toBe(
      '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td><i>2</i></td></tr></tbody></table>',
    );
    expect(doc('---')).toBe('<hr>');
  });

  test('닫히지 않는 괄호·긴 표 줄도 금방 끝난다(문서가 탭을 멈추지 못한다)', () => {
    const t0 = performance.now();
    doc('['.repeat(200_000));
    doc('!['.repeat(100_000));
    doc(`| a |\n${'|'.repeat(200_000)}x`);
    doc(`${'*a '.repeat(50_000)}`);
    doc(`${'`'.repeat(100_001)}`);
    doc(`x ${'https://a.b/'.repeat(20_000)}`);
    doc(`http://x${'.'.repeat(80_000)}b`); // 맨 주소 끝의 문장 부호 떼기(리뷰: 8만 자에 6.7초)
    doc(`# a${' '.repeat(80_000)}b`); // 제목 끝의 공백·# 떼기(리뷰: 4만 자에 2.2초)
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test('제목 끝의 닫는 #·공백과 맨 주소 끝의 문장 부호는 뺀다, 0 부터 세는 목록', () => {
    expect(doc('## 제목 ##  ')).toBe('<h2>제목</h2>');
    expect(doc('# C#')).toBe('<h1>C#</h1>'); // 닫는 # 는 앞이 공백일 때만
    expect(doc('# ###')).toBe('<h1></h1>');
    expect(doc('보기 https://a.com/x. 끝')).toBe(
      '<p>보기 <a href="https://a.com/x" target="_blank" rel="noopener noreferrer">https://a.com/x</a>. 끝</p>',
    );
    expect(doc('https://a.com/x?!.;')).toBe(
      '<p><a href="https://a.com/x" target="_blank" rel="noopener noreferrer">https://a.com/x</a>?!.;</p>',
    );
    expect(doc('0. init\n1. run')).toBe('<ol start="0"><li>init</li><li>run</li></ol>');
  });

  test('끝없이 깊은 인용도 스택을 넘기지 않는다', () => {
    const html = doc('>'.repeat(5000) + ' x');
    expect(html.match(/<blockquote>/g)?.length).toBeLessThanOrEqual(9);
    expect(leftover(html)).not.toMatch(/[<>"]/);
  });

  test('joinPath: 상대·절대·.. · %xx · 제어 문자', () => {
    expect(joinPath('a/b', '../c/d.png')).toBe('a/c/d.png');
    expect(joinPath('a', '../../../etc/passwd')).toBe('etc/passwd');
    expect(joinPath('a', '/x.md')).toBe('x.md');
    expect(joinPath('', './x%20y.md?q#h')).toBe('x y.md');
    expect(joinPath('', 'a%22b')).toBe('a"b');
    expect(joinPath('', 'a%000%00b')).toBe('a0b');
    expect(joinPath('', '%E0%A4%A')).toBe('%E0%A4%A');
    expect(joinPath('', 'a\\b.md')).toBe('a/b.md');
  });

  test('isMarkdown', () => {
    expect([isMarkdown('a.md'), isMarkdown('A.MARKDOWN'), isMarkdown('x.mdx'), isMarkdown('a.txt'), isMarkdown(null)]).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe('주소', () => {
  test('#w=…&t=…&pop=1 읽기·쓰기', () => {
    expect(parseHash('#w=3&t=12')).toEqual({ w: 3, t: 12, pop: false });
    expect(parseHash('#w=3&pop=1')).toEqual({ w: 3, t: null, pop: true });
    expect(parseHash('#t=1&w=x')).toEqual({ w: null, t: 1, pop: false });
    expect(parseHash('')).toEqual({ w: null, t: null, pop: false });
    expect(parseHash('#w=0&t=-1')).toEqual({ w: null, t: null, pop: false });
    expect(parseHash('#ww=3&tw=4')).toEqual({ w: null, t: null, pop: false });
    expect(hashOf(3, 12)).toBe('#w=3&t=12');
    expect(hashOf(3, null, true)).toBe('#w=3&pop=1');
    expect(hashOf(null, 5)).toBe('');
  });

  test('처음 고를 작업 공간: 주소 → 마지막으로 보던 것 → 맨 위, 주소의 것이 없으면 알린다', () => {
    const list = [{ id: 1 }, { id: 2 }];
    expect(pickWorkspace(list, 2, 1)).toEqual({ id: 2, missing: null });
    expect(pickWorkspace(list, null, 2)).toEqual({ id: 2, missing: null });
    expect(pickWorkspace(list, 9, 2)).toEqual({ id: 2, missing: 9 });
    expect(pickWorkspace(list, 9, null)).toEqual({ id: 1, missing: 9 });
    expect(pickWorkspace([], null, 2)).toEqual({ id: null, missing: null });
  });
});

function turn(id: number, over: Partial<WorkspaceTurnView> = {}): WorkspaceTurnView {
  return {
    id,
    workspaceId: 1,
    threadId: 1,
    question: `질문 ${id}`,
    answerMd: null,
    state: 'DONE',
    claudeSessionId: null,
    model: 'sonnet',
    lastError: null,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 1000,
    changed: null,
    origin: null,
    revertedAt: null,
    checkpoint: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    active: false,
    ...over,
  };
}

const ev = (id: number, kind = 'TOOL') => ({
  id,
  sessionId: 3_000_000_001,
  kind,
  message: `m${id}`,
  detail: null,
  hasDetail: false,
  createdAt: '2026-12-01T00:00:00.000Z',
});
const pend = (id: number): WorkspacePending => ({ id, turnId: 1, tool: 'Bash', summary: 'ls', detail: 'ls -la', createdAt: 1 });
function detail(over: Partial<WorkspaceThread> = {}): WorkspaceThread {
  return { threadId: 1, workspaceId: 1, turns: [turn(1, { state: 'RUNNING' })], liveId: 1, events: [], pending: [], ...over };
}

describe('대화 합치기', () => {
  test('처음부터 읽으면 새로, 증분이면 새 이벤트만, 보여 주는 차례가 바뀌면 새로', () => {
    let c = mergeConv(emptyConv(1), detail({ events: [ev(1), ev(2)] }), false);
    expect([c.events.map((e) => e.id), c.lastEv, c.loaded]).toEqual([[1, 2], 2, true]);
    c = mergeConv(c, detail({ events: [ev(2), ev(3)] }), true);
    expect(c.events.map((e) => e.id)).toEqual([1, 2, 3]);
    c = mergeConv(c, detail({ liveId: 5, events: [ev(9)] }), true);
    expect([c.events.map((e) => e.id), c.liveId]).toEqual([[9], 5]);
    c = mergeConv(c, detail({ liveId: 5, events: [ev(4)] }), false);
    expect(c.events.map((e) => e.id)).toEqual([4]);
  });

  test('이미 답한 확인은 늦게 온 응답으로 되살아나지 않는다, 활동 로그는 상한까지', () => {
    const c = mergeConv(emptyConv(1), detail({ pending: [pend(7), pend(8)] }), true, new Set([7]));
    expect(c.pending.map((p) => p.id)).toEqual([8]);
    const many = Array.from({ length: 450 }, (_, i) => ev(i + 1));
    expect(mergeConv(emptyConv(1), detail({ events: many }), false).events).toHaveLength(400);
  });

  test('진행 중 로그는 상태·도구 결과를 빼고 마지막 14줄', () => {
    const evs = [ev(1, 'STATE'), ev(2, 'TOOL_RESULT'), ...Array.from({ length: 20 }, (_, i) => ev(i + 3, 'TOOL'))];
    const log = liveLog(evs);
    expect(log).toHaveLength(14);
    expect(log.every((e) => e.kind === 'TOOL')).toBe(true);
  });
});

describe('바뀐 파일', () => {
  test('줄을 읽고, 생략 안내 줄은 더 있음으로', () => {
    expect(changedFiles('A a.md\nM b/c.ts\nD d\n… 외 3개')).toEqual({
      files: [
        { kind: 'A', path: 'a.md' },
        { kind: 'M', path: 'b/c.ts' },
        { kind: 'D', path: 'd' },
      ],
      more: true,
    });
    expect(changedFiles(null)).toEqual({ files: [], more: false });
    // 되돌리기 확인 창: 잘린 목록의 안내 줄은 파일로 세지 않는다
    expect(revertWhat('A a.md\nM b/c.ts')).toBe('파일 2개를');
    expect(revertWhat('M a\nM b\n… 그 밖에 더 있음')).toBe('2개가 넘는 파일을');
    expect(revertWhat(null)).toBe('파일 0개를');
  });

  test('가장 최근에 바꾼 차례(되돌린 것은 건너뜀)의 변경과 그 폴더', () => {
    const turns = [
      turn(1, { changed: 'M old.md' }),
      turn(2, { changed: 'A x/y/new.md\nD gone.md' }),
      turn(3, { changed: 'M z.md', revertedAt: '2026-12-01T00:00:00.000Z' }),
      turn(4),
    ];
    const m = changedMap(turns);
    expect([...m]).toEqual([
      ['x/y/new.md', 'A'],
      ['gone.md', 'D'],
    ]);
    expect([...changedDirs(m)]).toEqual(['x', 'x/y']);
  });
});

describe('파일 패널', () => {
  test('보기 탭과 처음 보기', () => {
    const text = { path: 'a.md', name: 'a.md', size: 1, mtime: 1, text: 'x' };
    expect(fileModes('a.md', text, null).map((m) => m[0])).toEqual(['preview', 'source', 'diff']);
    expect(fileModes('a.ts', { ...text, path: 'a.ts' }, 4).map((m) => m[0])).toEqual(['turn', 'source', 'diff']);
    expect(fileModes('a.png', { path: 'a.png', name: 'a.png', size: 1, mtime: 1, image: true }, null)).toEqual([]);
    expect([
      initialMode('a.md', null, null, null),
      initialMode('a.md', null, null, 'source'),
      initialMode('a.ts', null, null, 'preview'),
      initialMode('a.ts', null, 3, null),
      initialMode('a.ts', 'diff', null, null),
    ]).toEqual(['preview', 'source', 'source', 'turn', 'diff']);
  });

  test('diff 는 첫 @@ 부터 줄 종류를 붙인다', () => {
    expect(diffRows('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n c\n\\ No newline\n')).toEqual([
      { k: 'h', text: '@@ -1 +1 @@' },
      { k: 'd', text: '-a' },
      { k: 'a', text: '+b' },
      { k: '', text: ' c' },
      { k: 'm', text: '\\ No newline' },
    ]);
    expect(diffRows('')).toEqual([]);
  });

  test('최근에 연 파일: 저장 값의 모양을 믿지 않는다', () => {
    expect(pushRecent(['b', 'a', 3, 'c'], 'a', 3)).toEqual(['a', 'b', 'c']);
    expect(pushRecent('x', 'a')).toEqual(['a']);
  });

  test('대화 | 파일 경계', () => {
    expect(splitPct(500, 100, 1000)).toBe(40);
    expect(splitPct(0, 100, 1000)).toBe(12);
    expect(splitPct(5000, 100, 1000)).toBe(88);
    expect(splitPct(5, 0, 0)).toBe(42);
  });
});

describe('파일 찾기', () => {
  const files = ['README.md', 'docs/guide.md', 'src/app/main.ts', 'src/readme-notes.txt', 'paper/ch3/results.tex'];
  test('이름 > 경로 > 글자 순서', () => {
    expect(qoScore('src/app/main.ts', 'main')).toBeGreaterThan(qoScore('src/main/x.ts', 'main'));
    expect(qoScore('src/main/x.ts', 'main')).toBeGreaterThan(qoScore('src/m_a_i_n.ts', 'main'));
    expect(qoScore('abc', 'xyz')).toBe(-1);
    expect(finderList(files, 'READ ME', [], new Map())[0]).toBe('README.md');
    expect(finderList(files, 'ch3res', [], new Map())).toEqual(['paper/ch3/results.tex']);
  });

  test('빈 찾기: 최근 → 바뀐 파일(지운 것 빼고) → 앞쪽, 없는 파일은 뺀다', () => {
    const changed = new Map([
      ['docs/guide.md', 'M' as const],
      ['gone.md', 'D' as const],
    ]);
    expect(finderList(files, '', ['src/app/main.ts', 'missing.md'], changed).slice(0, 3)).toEqual([
      'src/app/main.ts',
      'docs/guide.md',
      'README.md',
    ]);
    expect(
      finderList(
        Array.from({ length: 100 }, (_, i) => `f${i}`),
        '',
        [],
        new Map(),
      ),
    ).toHaveLength(40);
  });
});

describe('입력칸·긁어서 질문', () => {
  test('경로 넣기: @ 자리를 바꾸거나 커서에', () => {
    expect(insertPath('보기 @', 3, 4, 'a/b.md', 3)).toEqual({ value: '보기 `a/b.md` ', caret: 12 });
    expect(insertPath('abc', 1, 2, 'x', null)).toEqual({ value: 'a`x` c', caret: 5 });
    // @ 가 지워졌으면 커서 자리에
    expect(insertPath('보기', 2, 2, 'x', 2)).toEqual({ value: '보기`x` ', caret: 6 });
    expect([isMention('@', 0), isMention('a @', 2), isMention('a@', 1)]).toEqual([true, true, false]);
  });

  test('인용 붙이기', () => {
    expect(appendQuote('', 'Q\n', false)).toBe('Q\n');
    expect(appendQuote('앞 글  \n', 'Q\n', false)).toBe('앞 글\n\nQ\n');
    expect(appendQuote('앞 ', '`p` ', true)).toBe('앞 `p` ');
  });

  test('원문에서 긁은 줄 번호와 인용 글', () => {
    expect(quoteLines('l1\nl2\nl', 'ine3\nline4')).toEqual([3, 4]);
    // 앞 줄 끝의 줄바꿈부터 긁었으면 다음 줄부터
    expect(quoteLines('l1', '\nl2\nl3  ')).toEqual([2, 3]);
    expect(quoteText({ text: 'a\nb', path: 'x/y.md', lines: [3, 4] })).toBe('`x/y.md` 3–4줄 의 이 부분:\n> a\n> b\n\n');
    expect(quoteText({ text: 'a', path: 'x.md', lines: [5, 5] })).toBe('`x.md` 5줄 의 이 부분:\n> a\n\n');
    expect(quoteText({ text: 'a', path: null, lines: null })).toBe('위 답변의 이 부분:\n> a\n\n');
    expect(quoteText({ text: 'x'.repeat(3100), path: null, lines: null })).toContain('…(이하 생략)');
  });
});

describe('넘겨받은 글 · 창 사이 신호', () => {
  const now = 1_000_000_000;
  test('ws.draft: 10분 지난 것·모양이 다른 것은 버린다', () => {
    expect(readDraft({ text: '할 일', from: '리서치 #3', at: now - 1000 }, now)).toEqual({ text: '할 일', from: '리서치 #3' });
    expect(readDraft({ text: '할 일', at: now }, now)).toEqual({ text: '할 일', from: '넘겨받은 글' });
    expect(readDraft({ text: '할 일', at: now - 11 * 60_000 }, now)).toBeNull();
    expect(readDraft({ text: '', at: now }, now)).toBeNull();
    expect(readDraft({ text: 3, at: now }, now)).toBeNull();
    expect(readDraft('x', now)).toBeNull();
    expect(readDraft(null, now)).toBeNull();
  });

  test('ws.popopen · ws.quote', () => {
    expect(readPopOpen({ ws: 1, path: 'a.md', mode: 'preview', turn: 3, at: 1 })).toEqual({
      ws: 1,
      path: 'a.md',
      mode: 'preview',
      turn: 3,
    });
    expect(readPopOpen({ ws: 1, path: 'a.md', mode: 'evil' })).toEqual({ ws: 1, path: 'a.md', mode: null, turn: null });
    expect(readPopOpen({ ws: '1', path: 'a.md' })).toBeNull();
    expect(readQuote({ ws: 2, text: 'q', inline: true })).toEqual({ ws: 2, text: 'q', inline: true });
    expect(readQuote({ ws: 2, text: '' })).toBeNull();
  });

  test('파일 패널: 같은 작업 공간의 폴더가 바뀌었을 때만 처음부터', () => {
    expect(folderMoved(1, '/a', 1, '/b')).toBe(true);
    expect(folderMoved(1, '/a', 1, '/a')).toBe(false);
    expect(folderMoved(1, '/a', 2, '/b')).toBe(false); // 작업 공간이 바뀐 것(따로 처음부터)
    expect(folderMoved(1, null, 1, '/b')).toBe(false); // 처음 알게 됨
    expect(folderMoved(1, '/a', 1, null)).toBe(false); // 잠깐 모름
    expect(folderMoved(undefined, null, 1, '/a')).toBe(false);
    expect(folderMoved(null, null, null, null)).toBe(false);
  });

  test('파일 창이 따라갈 대화: 돌고 있는 대화, 없으면 대화 창이 마지막으로 연 대화', () => {
    expect(followThread(7, '3')).toBe(7);
    expect(followThread(null, '3')).toBe(3);
    expect(followThread(null, null)).toBeNull();
    expect(followThread(null, '')).toBeNull();
    expect(followThread(null, 'x')).toBeNull();
    expect(followThread(null, '-2')).toBeNull();
  });
});

describe('답변 → 이슈 · 등록 창', () => {
  test('첫 제목 줄이 제목, 없으면 요청', () => {
    expect(answerIssue({ answerMd: '앞\n## 고칠 것\n본문', question: '요청 글' }, 'paper')).toEqual({
      title: '고칠 것',
      body: '앞\n본문\n\n---\n요청: 요청 글\n(작업 공간 「paper」 대화에서 정리)',
    });
    expect(answerIssue({ answerMd: '본문만', question: '긴 요청' }, null)).toEqual({
      title: '긴 요청',
      body: '본문만\n\n---\n요청: 긴 요청',
    });
  });

  test('찾아보기: 고치는 중인 작업 공간의 자기 폴더는 고를 수 있다', () => {
    expect(browseSelectable(false, '/a/B', '/a/b')).toBe(true);
    expect(browseSelectable(false, '/a/c', '/a/b')).toBe(false);
    expect(browseSelectable(true, '/x', null)).toBe(true);
  });
});
