import type { IssueEventView } from '@api/common.ts';
import type { ResearchJobView, ResearchThread } from '@api/research.ts';
import { describe, expect, test } from 'bun:test';

import { inline, md } from '../src/screens/research/md.ts';
import {
  ADD_BRANCH,
  addEvent,
  branchChoices,
  branchInfo,
  daysLabel,
  hasDetail,
  hasDuplicate,
  hashId,
  issuedMap,
  issueDraft,
  issueProjects,
  keepEntries,
  logVisible,
  mergeThread,
  parseEntry,
  projectLabel,
  savedEntries,
  threadTotals,
  toolParts,
  WORKSPACE_DOC_MAX,
  workspaceDraft,
} from '../src/screens/research/view.ts';

/**
 * 이 변환기가 만드는 태그의 모양 전부(속성은 링크의 href·target·rel 뿐, href 는 http(s) 주소이고 따옴표·꺾쇠·공백이 없다).
 * 결과에서 이것들을 지우고 나면 `<`·`>`·`"` 가 하나도 남지 않아야 한다 — 남는다면 글이 태그나 속성으로 읽힐 수 있다.
 */
const OWN_TAGS =
  /<\/?(?:h[1-4]|p|b|em|code|pre|ul|ol|li|table|thead|tbody|tr|th|td|blockquote|a)>|<br>|<hr>|<a href="https?:\/\/[^"<>\s]*" target="_blank" rel="noopener">/g;
const leftover = (html: string) => html.replace(OWN_TAGS, '');

describe('리서치 문서 마크다운 — 넣을 수 있는 것', () => {
  const NASTY = [
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)</script>',
    '"><svg onload=alert(1)>',
    "'><iframe src=javascript:alert(1)>",
    '[x](javascript:alert(1))',
    '[x](https://a.com/"onmouseover="alert(1))',
    '[x](https://a.com/https://b.com/"onmouseover=alert(1)//)',
    'https://a.com/"onmouseover="alert(1)',
    '**https://a.com/" x="y**',
    '`<b onclick=x>`',
    '| <img src=x> | [a](https://x.com/"><script>) |\n|---|---|\n| `"` | https://y.com/<script> |',
    '> <a href="javascript:alert(1)">x</a>',
    '- [a](https://a.com) https://b.com/[c](https://d.com)',
    '\u00001\u0000 [a](https://x.com) \u00000\u0000',
  ];

  for (const src of NASTY) {
    test(`태그·속성을 끼워 넣지 못한다: ${JSON.stringify(src).slice(0, 60)}`, () => {
      const html = md(src);
      expect(leftover(html)).not.toMatch(/[<>"]/);
      expect(html).not.toMatch(/href="(?!https?:\/\/)/);
      expect(html).not.toContain('\u0000');
      // 링크는 겹치지 않는다(<a> 안에 <a> 가 없다)
      expect(html).not.toMatch(/<a [^>]*>(?:(?!<\/a>).)*<a /);
    });
  }

  test('글은 이스케이프되어 그대로 보인다', () => {
    expect(md('<img src=x onerror=alert(1)>')).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p>');
    expect(inline('a "b" & <c>')).toBe('a &quot;b&quot; &amp; &lt;c&gt;');
  });

  test('javascript: 링크는 글자로 남는다', () => {
    expect(md('[x](javascript:alert(1))')).toBe('<p>[x](javascript:alert(1))</p>');
  });

  test('링크 안의 주소를 다시 링크로 바꾸지 않는다(속성이 깨지지 않게)', () => {
    expect(inline('[x](https://a.com/https://b.com)')).toBe('<a href="https://a.com/https://b.com" target="_blank" rel="noopener">x</a>');
    expect(inline('[https://a.com](https://b.com)')).toBe('<a href="https://b.com" target="_blank" rel="noopener">https://a.com</a>');
  });
});

describe('리서치 문서 마크다운 — 따옴표·꺾쇠로 감싼 주소', () => {
  test('닫는 따옴표·꺾쇠는 주소에 들어가지 않고, 질의 문자열의 & 는 들어간다', () => {
    expect(inline('"https://a.com/x" 참고')).toBe(
      '&quot;<a href="https://a.com/x" target="_blank" rel="noopener">https://a.com/x</a>&quot; 참고',
    );
    expect(inline('<https://a.com>')).toBe('&lt;<a href="https://a.com" target="_blank" rel="noopener">https://a.com</a>&gt;');
    expect(inline('https://a.com/?x=1&y=2')).toContain('href="https://a.com/?x=1&amp;y=2"');
  });
});

describe('리서치 문서 마크다운 — 모양(옛 화면과 같은 결과)', () => {
  test('제목·문단(줄 잇기)·가로줄', () => {
    expect(md('# 제목\n## 요약\n#### 작게')).toBe('<h1>제목</h1><h2>요약</h2><h4>작게</h4>');
    expect(md('첫 줄\n둘째 줄\n\n다음 문단')).toBe('<p>첫 줄<br>둘째 줄</p><p>다음 문단</p>');
    expect(md('---')).toBe('<hr>');
  });

  test('글 안 꾸밈: 코드·굵게·기울임·링크·맨 주소', () => {
    expect(inline('`a**b**` **굵게** *기울임* 끝')).toBe('<code>a**b**</code> <b>굵게</b> <em>기울임</em> 끝');
    expect(inline('**[a](https://x.com)**')).toBe('<b><a href="https://x.com" target="_blank" rel="noopener">a</a></b>');
    expect(inline('[`f.ts`](https://x.com/f)')).toBe('<a href="https://x.com/f" target="_blank" rel="noopener"><code>f.ts</code></a>');
    expect(inline('보기 https://x.com/a?b=1&c=2 끝')).toBe(
      '보기 <a href="https://x.com/a?b=1&amp;c=2" target="_blank" rel="noopener">https://x.com/a?b=1&amp;c=2</a> 끝',
    );
    // 굵게·코드 안의 주소, 작은따옴표 뒤의 주소는 링크로 바꾸지 않는다(옛 규칙)
    expect(inline('**https://x.com**')).toBe('<b>https://x.com</b>');
    expect(inline('`https://x.com`')).toBe('<code>https://x.com</code>');
    expect(inline("'https://x.com'")).toBe("'https://x.com'");
  });

  test('표(구분선이 있어야)·코드 블록·인용', () => {
    expect(md('| 이름 | 수 |\n|---|:--:|\n| `a` | 1 |')).toBe(
      '<table><thead><tr><th>이름</th><th>수</th></tr></thead><tbody><tr><td><code>a</code></td><td>1</td></tr></tbody></table>',
    );
    expect(md('| 구분선 없음 |')).toBe('<p>| 구분선 없음 |</p>');
    expect(md('```ts\nconst a = "<b>";\n```')).toBe('<pre><code>const a = &quot;&lt;b&gt;&quot;;\n</code></pre>');
    expect(md('> 하나\n> **둘**')).toBe('<blockquote>하나<br><b>둘</b></blockquote>');
  });

  test('목록: 들여쓰기 2단계까지 중첩, 번호 목록', () => {
    expect(md('- a\n  - b\n    - c\n      - d\n- e')).toBe('<ul><li>a<ul><li>b<ul><li>c</li><li>d</li></ul></li></ul></li><li>e</li></ul>');
    expect(md('1. 하나\n2) 둘')).toBe('<ol><li>하나</li><li>둘</li></ol>');
  });
});

describe('리서치 화면 계산', () => {
  test('주소의 #r=', () => {
    expect(hashId('#r=12')).toBe(12);
    expect(hashId('#r=7&x=1')).toBe(7);
    expect(hashId('')).toBeNull();
    expect(hashId('#r=abc')).toBeNull();
  });

  test('프로젝트 항목: 첫 @ 로 브랜치, 저장값은 지금 대상인 것만', () => {
    expect(parseEntry('acme/shop@feature/a@b')).toEqual({ p: 'acme/shop', b: 'feature/a@b' });
    expect(parseEntry('acme/shop')).toEqual({ p: 'acme/shop', b: null });
    const raw = [{ p: 'acme/shop', b: 'dev' }, { p: 'acme/gone' }, { p: 'acme/api', b: '' }, null, 'x', { b: 'main' }];
    expect(savedEntries(raw, ['acme/shop', 'acme/api'])).toEqual([
      { p: 'acme/shop', b: 'dev' },
      { p: 'acme/api', b: null },
    ]);
    expect(savedEntries({ p: 'acme/shop' }, ['acme/shop'])).toEqual([]);
  });

  test('대상 목록이 바뀌면 빠진 프로젝트의 칩만 빼고, 남은 게 없고 대상이 하나면 그것을 고른다', () => {
    const es = [
      { p: 'a/x', b: 'dev' },
      { p: 'a/y', b: null },
    ];
    expect(keepEntries(es, ['a/y', 'a/z'])).toEqual({ entries: [{ p: 'a/y', b: null }], save: true });
    expect(keepEntries(es, ['a/x', 'a/y'])).toEqual({ entries: es, save: true });
    expect(keepEntries([], ['a/only'])).toEqual({ entries: [{ p: 'a/only', b: null }], save: true });
    expect(keepEntries([], ['a/x', 'a/y'])).toEqual({ entries: [], save: false });
  });

  test('칩 이름은 저장소 이름, 겹치면 전체 경로 · 같은 항목 두 번', () => {
    expect(projectLabel('a/shop', ['a/shop', 'b/api'])).toBe('shop');
    expect(projectLabel('a/shop', ['a/shop', 'b/shop'])).toBe('a/shop');
    expect(
      hasDuplicate([
        { p: 'a/x', b: null },
        { p: 'a/x', b: 'dev' },
      ]),
    ).toBe(false);
    expect(
      hasDuplicate([
        { p: 'a/x', b: 'dev' },
        { p: 'a/x', b: 'dev' },
      ]),
    ).toBe(true);
  });

  test('브랜치 칸: 기본 브랜치·고른 브랜치·비교 추가 항목', () => {
    const c = branchInfo({ project: 'a/x', defaultBranch: 'main', branches: ['main', 'dev'] });
    const r = branchChoices({ p: 'a/x', b: 'old' }, c);
    expect(r.cur).toBe('old');
    expect(r.options.map((o) => o.value)).toEqual(['', 'old', 'dev', ADD_BRANCH]);
    expect(r.options[0]?.label).toBe('main (기본)');
    expect(branchChoices({ p: 'a/x', b: null }, c).cur).toBe('main');
    expect(branchChoices({ p: 'a/x', b: null }, undefined).cur).toBe('…');
    const failed = branchInfo({ error: '없음', branches: [] });
    expect(branchChoices({ p: 'a/x', b: null }, failed)).toMatchObject({
      cur: '기본',
      options: [{ value: '', label: '기본 브랜치' }, { value: ADD_BRANCH }],
    });
  });

  test('요일 이름', () => {
    expect(daysLabel([])).toBe('매일');
    expect(daysLabel(['MON', 'TUE', 'WED', 'THU', 'FRI'])).toBe('평일');
    expect(daysLabel(['MON', 'SUN'])).toBe('월·일');
  });

  test('이슈 초안: 첫 # 줄이 제목, 나머지가 본문 · 프로젝트는 브랜치를 떼고 겹치지 않게', () => {
    expect(issueDraft('앞말\n# 로그인 오류\n\n## 배경\n본문\r\n')).toEqual({ title: '로그인 오류', body: '## 배경\n본문' });
    expect(issueDraft('제목 없음')).toEqual({ title: '', body: '제목 없음' });
    expect(issueDraft(`# ${'가'.repeat(300)}`).title).toHaveLength(255);
    expect(issueProjects('a/x@dev,a/x,b/y')).toEqual(['a/x', 'b/y']);
  });

  test('작업 공간으로 넘길 글: 질문과 문서, 길면 자른다', () => {
    const text = workspaceDraft({ id: 5, question: '목록', resultMd: '# 결과\r\n내용' });
    expect(text).toContain('리서치 #5 의 조사 결과');
    expect(text).toContain('질문: 목록\n\n# 결과\n내용');
    const long = workspaceDraft({ id: 6, question: 'q', resultMd: 'x'.repeat(WORKSPACE_DOC_MAX + 10) });
    expect(long).toContain('…(문서가 길어 여기까지만 붙였습니다 — 전체는 리서치 #6)');
    expect(long.length).toBeLessThan(WORKSPACE_DOC_MAX + 300);
  });

  test('등록한 이슈 기록은 모양을 믿지 않는다', () => {
    expect(issuedMap({ '1': 'https://github.com/a/b/issues/1', '2': 3 })).toEqual({ '1': 'https://github.com/a/b/issues/1' });
    expect(issuedMap(['x'])).toEqual({});
    expect(issuedMap(null)).toEqual({});
  });
});

describe('스레드 · 활동 로그', () => {
  const ev = (id: number, sessionId = 1_000_000_001, kind = 'TOOL'): IssueEventView => ({
    id,
    sessionId,
    kind,
    message: `Read f${id}`,
    detail: null,
    hasDetail: false,
    createdAt: '2026-12-05T00:00:00Z',
  });
  const job = (over: Partial<ResearchJobView> = {}): ResearchJobView => ({
    id: 1,
    parentId: null,
    rootId: 1,
    question: 'q',
    projects: 'a/x',
    model: 'opus',
    effort: 'high',
    state: 'DONE',
    claudeSessionId: null,
    resultMd: null,
    lastError: null,
    turns: 3,
    inputTokens: 1000,
    outputTokens: 200,
    elapsedMs: 5000,
    notify: false,
    requester: 'dashboard',
    verify: true,
    verifyState: null,
    verifyMd: null,
    kind: 'doc',
    attachments: null,
    createdAt: '2026-12-05T00:00:00Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-12-05T00:00:00Z',
    active: false,
    ...over,
  });
  const res = (events: IssueEventView[]): ResearchThread => ({ rootId: 1, items: [job()], eventIds: [1_000_000_001], events });

  test('조회 합치기: 처음·다른 스레드는 새로, 증분은 없던 것만', () => {
    const a = mergeThread(null, 1, res([ev(1), ev(2)]), true);
    expect(a.events.map((e) => e.id)).toEqual([1, 2]);
    expect(a.lastEventId).toBe(2);
    const b = mergeThread(a, 1, res([ev(2), ev(3)]), false);
    expect(b.events.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(b.lastEventId).toBe(3);
    expect(mergeThread(b, 9, res([ev(7)]), false).events.map((e) => e.id)).toEqual([7]);
  });

  test('실시간 이벤트: 이 스레드의 것만, 이미 있으면 그대로', () => {
    const a = mergeThread(null, 1, res([ev(1)]), true);
    expect(addEvent(a, ev(1))).toBe(a);
    expect(addEvent(a, ev(5, 1_000_000_009))).toBe(a);
    const b = addEvent(a, ev(4));
    expect(b.events.map((e) => e.id)).toEqual([1, 4]);
    // 실시간 이벤트는 조회 커서를 옮기지 않는다 — 1 과 4 사이에 놓친 것(2·3)을 다음 증분 조회가 메운다
    expect(b.lastEventId).toBe(1);
    const c = mergeThread(b, 1, res([ev(2), ev(3), ev(4)]), false);
    expect(c.events.map((e) => e.id)).toEqual([1, 2, 3, 4]);
    expect(c.lastEventId).toBe(4);
  });

  test('다시 연결된 뒤 밀린 이벤트를 읽어 와도 실시간으로 먼저 온 것보다 앞에 놓인다(id 순)', () => {
    const a = mergeThread(null, 1, res([ev(1009)]), true);
    const live = addEvent(addEvent(a, ev(1041)), ev(1042));
    const back = mergeThread(live, 1, res([ev(1010), ev(1040)]), false);
    expect(back.events.map((e) => e.id)).toEqual([1009, 1010, 1040, 1041, 1042]);
  });

  test('처음부터 다시 읽어도 그 뒤에 실시간으로 받은 것은 남긴다(조회 범위 밖만)', () => {
    const a = mergeThread(null, 1, res([ev(1), ev(2)]), true);
    const live = addEvent(a, ev(9));
    const full = mergeThread(live, 1, res([ev(1), ev(2), ev(3)]), true);
    expect(full.events.map((e) => e.id)).toEqual([1, 2, 3, 9]);
    expect(full.lastEventId).toBe(3);
  });

  test('합계: 진행 중인 마지막 항목은 지금까지 걸린 시간을 더한다', () => {
    const start = Date.parse('2026-12-05T00:00:00Z');
    const items = [
      job(),
      job({ id: 2, state: 'RUNNING', startedAt: '2026-12-05T00:00:00Z', elapsedMs: 0, inputTokens: 0, outputTokens: 0, turns: 0 }),
    ];
    expect(threadTotals(items, start + 7000)).toEqual({ tokIn: 1000, tokOut: 200, turns: 3, elapsed: 12000 });
  });

  test('거르기·본문 있음·도구 이름', () => {
    const f = { tool: false, result: false, text: true };
    expect(logVisible({ kind: 'TOOL' }, f)).toBe(false);
    expect(logVisible({ kind: 'TOOL_RESULT' }, f)).toBe(false);
    expect(logVisible({ kind: 'TEXT' }, f)).toBe(true);
    expect(logVisible({ kind: 'STATE' }, f)).toBe(true);
    expect(hasDetail({ hasDetail: false, detail: 'Read f1', message: 'Read f1' })).toBe(false);
    expect(hasDetail({ hasDetail: false, detail: '긴 본문', message: 'Read f1' })).toBe(true);
    expect(hasDetail({ hasDetail: true, detail: null, message: 'x' })).toBe(true);
    expect(toolParts('Grep "a b" src')).toEqual(['Grep', '"a b" src']);
    expect(toolParts('TodoWrite')).toEqual(['TodoWrite', '']);
  });
});
