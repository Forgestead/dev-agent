import type { IssueSessionView } from '@api/agent.ts';
import { memo, type SyntheticEvent, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import {
  AUTO_OPEN_MAX_LINES,
  type DiffFile,
  diffTotals,
  diffTree,
  dirHasVisible,
  fileBodyHtml,
  fileMatches,
  FILTER_MIN_FILES,
  type Highlighter,
  hlPrepare,
  type ParsedDiff,
  parseDiff,
  TREE_MIN_FILES,
  type TreeDir,
} from './diff.ts';
import { loadHighlighter } from './highlight.ts';
import { type DiffHeadView, diffHeadView } from './view.ts';

/**
 * Diff 탭: 세션의 변경 내용(수정 중·리뷰 대기면 작업트리, 푸시 뒤면 커밋)을 파일마다 접히는 묶음으로.
 * 탭이 보일 때만, 세션·고친 시각·head 가 바뀌었을 때만 읽는다(겹친 조회는 마지막 것만 — 순번). 문법 강조 라이브러리도 처음 열 때 함께 읽는다.
 *
 * **PR 단계의 diff 는 어느 커밋의 것인지 머리에 보인다**(`#diffHead` — 「병합 (SHA 7자)」 버튼과 눈으로 맞춰 본다). 이 PC 에 그 커밋의 변경이
 * 없으면(`missing`) 「표시할 diff 가 없습니다」로 넘기지 않고 GitHub 에서 확인하라고 알린다(`#diffMissing`). 받은 diff 의 커밋이 세션의
 * 지금 head 와 다르면 묵은 응답이다 — 잠깐 뒤 다시 읽고(두 번까지), 그래도 다르면 경고(`#diffMismatch`)와 함께 보인다.
 *
 * **줄은 펼칠 때 그린다**: 파일 목록은 React 가 그리고, 펼친 파일의 줄(`.dfb` 안)은 처음 펼칠 때 한 번 HTML 로 넣는다(`fileBodyHtml`) —
 * 70개 파일·수천 줄 diff 도 처음엔 파일 목록만 DOM 에 있다. 전체 400줄 이하면 처음부터 모두 펼친다. `.dfb` 에는 React 자식이 없으므로
 * 다시 그려도(거르기·트리 고르기) 넣은 줄이 그대로 남고, 같은 diff 가 다시 오면 목록을 새로 만든다(`key`).
 */
/** 받은 diff 가 어느 커밋의 것인지(서버가 준 그대로 — 세션의 지금 head 와는 그릴 때 견준다) */
interface DiffOrigin {
  readonly head: string | null;
  readonly missing: boolean;
}
type DiffState =
  | { readonly key: string; readonly status: 'loading'; readonly again: boolean }
  | { readonly key: string; readonly status: 'error' }
  | { readonly key: string; readonly status: 'empty'; readonly origin: DiffOrigin }
  | {
      readonly key: string;
      readonly status: 'ok';
      readonly origin: DiffOrigin;
      readonly parsed: ParsedDiff;
      readonly hl: Highlighter | null;
    };

/** 고른 세션에서 Diff 탭이 쓰는 것: 지금 head(받은 diff 의 커밋과 견준다)·PR 주소·기준 브랜치 */
type DiffSession = Pick<IssueSessionView, 'headSha' | 'prUrl' | 'baseBranch' | 'defaultBranch'>;

/** 묵은 응답(세션의 head 와 다른 커밋의 diff)을 다시 읽기까지, 다시 읽는 횟수 */
const STALE_RETRY_MS = 1500;
const STALE_RETRIES = 2;

export function DiffPane({
  sessionId,
  version,
  shown,
  session,
}: {
  readonly sessionId: number;
  readonly version: string;
  readonly shown: boolean;
  readonly session: DiffSession;
}) {
  const [st, setSt] = useState<DiffState | null>(null);
  /** 묵은 응답을 다시 읽으라는 신호(값이 바뀌면 조회를 다시 건다) */
  const [again, setAgain] = useState(0);
  const loaded = useRef<string | null>(null);
  const seq = useRef(0);
  const retry = useRef<{ key: string; n: number; timer: ReturnType<typeof setTimeout> | null }>({ key: '', n: 0, timer: null });
  const headSha = session.headSha;
  // head 가 바뀌면 고친 시각도 바뀌지만, 열쇠에 함께 넣어 head 만 바뀐 세션도 다시 읽는다
  const key = `${sessionId}:${version}:${headSha ?? ''}`;

  useEffect(() => {
    if (!shown || loaded.current === key) {
      return;
    }
    loaded.current = key;
    const r = retry.current;
    if (r.key !== key) {
      r.key = key;
      r.n = 0;
    }
    if (r.timer !== null) {
      clearTimeout(r.timer);
      r.timer = null;
    }
    const my = ++seq.current;
    setSt({ key, status: 'loading', again: r.n > 0 });
    void Promise.all([api.agent.diff(sessionId).catch(() => null), loadHighlighter()]).then(([d, hl]) => {
      if (my !== seq.current) {
        return; // 그 사이 다른 세션·다른 회차를 읽기 시작했다
      }
      if (d === null) {
        loaded.current = null; // 다음에 탭을 열 때 다시
        setSt({ key, status: 'error' });
        return;
      }
      const origin: DiffOrigin = { head: d.head ?? null, missing: d.missing === true };
      // 세션의 지금 head 와 다른 커밋의 diff 는 묵은 응답이다(그 사이 head 가 바뀌었다) — 잠깐 뒤 다시 읽는다
      if (origin.head !== null && headSha !== null && origin.head !== headSha && r.n < STALE_RETRIES) {
        r.n++;
        r.timer = setTimeout(() => {
          r.timer = null;
          if (my === seq.current) {
            loaded.current = null;
            setAgain((n) => n + 1);
          }
        }, STALE_RETRY_MS);
        setSt({ key, status: 'loading', again: true });
        return;
      }
      if (origin.missing || (origin.head !== null && headSha !== null && origin.head !== headSha)) {
        loaded.current = null; // 못 받았거나 끝내 다른 커밋의 것이다 — 탭을 다시 열면 다시 읽는다
      }
      if (!d.available || d.diff.trim() === '') {
        setSt({ key, status: 'empty', origin });
      } else {
        setSt({ key, status: 'ok', origin, parsed: parseDiff(d.diff), hl });
      }
    });
  }, [shown, key, sessionId, headSha, again]);
  // 화면이 내려가면 다시 읽기를 걸어 둔 타이머를 지운다
  useEffect(() => {
    const r = retry.current;
    return () => {
      if (r.timer !== null) {
        clearTimeout(r.timer);
        r.timer = null;
      }
    };
  }, []);

  // 다른 세션의 것이 남아 있으면 그리지 않는다(탭이 가려진 동안 세션을 바꿨다 — 다시 보이면 새로 읽는다)
  if (st === null || !st.key.startsWith(`${sessionId}:`)) {
    return <div id="diff" />;
  }
  const head = st.status === 'empty' || st.status === 'ok' ? diffHeadView(st.origin, session) : null;
  return (
    <div id="diff">
      {head !== null ? <DiffHead v={head} /> : null}
      {st.status === 'loading' ? (
        <div className="md-empty">{st.again ? 'PR head 가 바뀌어 다시 읽는 중…' : '불러오는 중…'}</div>
      ) : st.status === 'error' ? (
        <div className="md-empty">diff 를 불러오지 못했습니다. 탭을 다시 열면 다시 시도합니다.</div>
      ) : st.status === 'empty' ? (
        // 이 PC 에 head 의 변경이 없을 때는 위 안내가 말한다 — 「diff 가 없다」로 읽히지 않게
        head?.kind === 'missing' ? null : (
          <div className="md-empty">
            표시할 diff 가 없습니다.
            <br />
            코드 수정 단계 이후엔 작업트리 diff, 푸시 후엔 커밋 diff 를 보여줍니다.
          </div>
        )
      ) : (
        <DiffView key={st.key} parsed={st.parsed} hl={st.hl} />
      )}
    </div>
  );
}

/** Diff 탭 머리: 어느 커밋의 diff 인가(서버가 준 글·SHA 는 React 글로, 링크는 `diffHeadView` 가 http(s) 만 남긴다) */
function DiffHead({ v }: { readonly v: DiffHeadView }) {
  const link =
    v.prUrl !== null ? (
      <>
        {' '}
        <a href={v.prUrl} target="_blank" rel="noreferrer">
          GitHub 에서 PR 보기
        </a>
      </>
    ) : null;
  if (v.kind === 'head') {
    return (
      <div className="dhead" id="diffHead" title={v.full}>
        <code>head {v.sha7}</code> 기준 — {v.text}
      </div>
    );
  }
  return (
    <div className="callout warn dnote" id={v.kind === 'missing' ? 'diffMissing' : 'diffMismatch'} title={v.full}>
      <span>
        {v.text}
        {link}
      </span>
    </div>
  );
}

/** 강조를 포기한 경고는 화면당 한 번만(「모두 펼치기」 때 파일마다 쌓이지 않게) */
let warned = false;

const DiffView = memo(function DiffView({ parsed, hl }: { readonly parsed: ParsedDiff; readonly hl: Highlighter | null }) {
  const box = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState<number | null>(null);
  const files = parsed.files;
  const totals = useMemo(() => diffTotals(files), [files]);
  const tree = useMemo(() => (files.length >= TREE_MIN_FILES ? diffTree(files) : null), [files]);
  const autoOpen = totals.lines <= AUTO_OPEN_MAX_LINES;

  /** 펼친 파일의 줄을 처음 한 번 그린다 */
  const fill = (el: HTMLDetailsElement) => {
    if (!el.open || el.dataset.done) {
      return;
    }
    const f = files[Number(el.dataset.i)];
    const body = el.querySelector('.dfb');
    if (f === undefined || body === null) {
      return;
    }
    el.dataset.done = '1';
    const r = hlPrepare(f, hl);
    if (r.fail !== null && !warned) {
      warned = true;
      console.warn(`diff highlight skipped: ${r.fail}`);
    }
    body.innerHTML = fileBodyHtml(f, r.rows, r.big);
  };
  const fillRef = useRef(fill);
  fillRef.current = fill;

  // 작은 diff 는 처음부터 펼쳐 둔다(펼침 이벤트를 기다리지 않고 바로 그린다)
  useEffect(() => {
    if (autoOpen) {
      box.current?.querySelectorAll<HTMLDetailsElement>('details.df').forEach((el) => fillRef.current(el));
    }
  }, [autoOpen]);

  const all = (open: boolean) => {
    box.current?.querySelectorAll<HTMLDetailsElement>('details.df').forEach((el) => {
      if (el.style.display !== 'none') {
        el.open = open;
        fillRef.current(el);
      }
    });
  };
  const go = (i: number) => {
    const el = box.current?.querySelector<HTMLDetailsElement>(`details.df[data-i="${i}"]`);
    if (el === null || el === undefined) {
      return;
    }
    el.open = true;
    fillRef.current(el);
    el.scrollIntoView({ block: 'start' });
    setCur(i);
  };

  if (files.length === 0) {
    // 파일 머리가 없는 출력(커밋 메시지만 등): 그대로
    return (
      <div className="diff">
        <div className="df">
          <div className="dfb">
            <div className="w">
              {parsed.head.map((l, k) => (
                <div key={k} className="l meta">
                  {l || ' '}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }
  const visible = (i: number) => fileMatches(files[i] ?? { path: '' }, q);
  const title = parsed.head.find((l) => l.startsWith('commit '));
  const list = <FileList files={files} autoOpen={autoOpen} q={q} onToggle={fillRef} />;
  return (
    <div ref={box}>
      <div className="dbar">
        {title !== undefined ? (
          <div className="ttl" title={title}>
            {title}
          </div>
        ) : null}
        <b>파일 {files.length}개</b>
        <span className="a">+{totals.add}</span>
        <span className="d">−{totals.del}</span>
        <span className="sp" />
        {files.length >= FILTER_MIN_FILES ? (
          <input className="in" placeholder="파일 이름으로 거르기" value={q} onChange={(e) => setQ(e.target.value)} />
        ) : null}
        <button type="button" className="btn sm" onClick={() => all(true)}>
          모두 펼치기
        </button>
        <button type="button" className="btn sm" onClick={() => all(false)}>
          모두 접기
        </button>
      </div>
      {tree !== null ? (
        <div className="dwrap">
          <nav className="dtree">
            <TreeBody d={tree} visible={visible} cur={cur} onGo={go} />
          </nav>
          {list}
        </div>
      ) : (
        list
      )}
    </div>
  );
});

/**
 * 파일 묶음 목록. `.dfb` 는 비워 두고(React 자식 없음) 펼칠 때 `fill` 이 줄을 넣는다. `open` 은 처음 값으로만 쓰고(같은 값이면 다시
 * 쓰지 않는다) 그 뒤는 사용자가 펼치고 접는다.
 */
const FileList = memo(function FileList({
  files,
  autoOpen,
  q,
  onToggle,
}: {
  readonly files: readonly DiffFile[];
  readonly autoOpen: boolean;
  readonly q: string;
  readonly onToggle: { readonly current: (el: HTMLDetailsElement) => void };
}) {
  const toggle = (e: SyntheticEvent<HTMLDetailsElement>) => onToggle.current(e.currentTarget);
  return (
    <div className="diff">
      {files.map((f, i) => {
        const cut = f.path.lastIndexOf('/') + 1;
        return (
          <details
            key={i}
            className="df"
            data-i={i}
            open={autoOpen}
            onToggle={toggle}
            style={fileMatches(f, q) ? undefined : { display: 'none' }}
          >
            <summary>
              <span className="p" title={f.path}>
                <b>{f.path.slice(cut)}</b>
                <span className="dir">{f.path.slice(0, cut)}</span>
              </span>
              {f.tag ? <span className="tg">{f.tag}</span> : null}
              <span className="cnt">
                {f.add ? <span className="a">+{f.add}</span> : null}
                {f.del ? <span className="d">−{f.del}</span> : null}
              </span>
            </summary>
            <div className="dfb" />
          </details>
        );
      })}
    </div>
  );
});

/** 변경 파일 트리(파일 4개 이상일 때 왼쪽에): 누르면 그 파일을 펼치고 그 자리로 간다 */
function TreeBody({
  d,
  visible,
  cur,
  onGo,
}: {
  readonly d: TreeDir;
  readonly visible: (i: number) => boolean;
  readonly cur: number | null;
  readonly onGo: (i: number) => void;
}) {
  return (
    <>
      {d.dirs.map((c) => (
        <details key={c.name} className="dtd" open style={dirHasVisible(c, visible) ? undefined : { display: 'none' }}>
          <summary title={c.name}>{c.name}</summary>
          <div className="dtc">
            <TreeBody d={c} visible={visible} cur={cur} onGo={onGo} />
          </div>
        </details>
      ))}
      {d.files.map((x) => (
        <div
          key={x.i}
          className={`dtf${x.f.tag === '신규' ? ' new' : x.f.tag === '삭제' ? ' gone' : ''}${cur === x.i ? ' cur' : ''}`}
          data-i={x.i}
          hidden={!visible(x.i)}
          title={`${x.f.path}${x.f.tag ? ` (${x.f.tag})` : ''}`}
          onClick={() => onGo(x.i)}
        >
          <span className="nm">{x.name}</span>
          {x.f.add ? <span className="a">+{x.f.add}</span> : null}
          {x.f.del ? <span className="d">−{x.f.del}</span> : null}
        </div>
      ))}
    </>
  );
}
