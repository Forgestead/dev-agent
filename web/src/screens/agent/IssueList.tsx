import type { OpenIssueItem, OpenIssueList } from '@api/agent.ts';
import type { RepoListItem } from '@api/settings.ts';
import { useEffect, useRef, useState } from 'react';

import { api, ApiError } from '../../lib/api.ts';
import { changed } from '../../lib/changes.ts';
import { stateClass } from '../../lib/format.ts';
import { KEYS, readText, writeText } from '../../lib/storage.ts';
import { toast } from '../../ui/toast.tsx';
import {
  findRepo,
  initialRepo,
  issueAction,
  repoEntries,
  type RepoEntry,
  repoEntryName,
  repoStatus,
  startConfirm,
  stateName,
} from './view.ts';

/**
 * 「이슈 목록」 창(T-033): 왼쪽 저장소(대상 ★ 먼저 + 내 저장소) · 오른쪽 그 저장소의 열린 이슈. 767px 이하는 두 단계(저장소 → 이슈).
 * 창을 열 때 저장소·대상 두 조회(함께 — 하나가 실패해도 다른 것은 쓴다), 저장소를 고를 때만 이슈 조회. 주기 조회는 없고 창이 닫혀
 * 있으면 요청이 없다(닫으면 읽던 조회를 끊는다). 시작·다시 시작은 `POST /api/issues-start` — 대상이 아니면 서버가 검사 뒤 대상에
 * 추가하고, 그러면 다른 화면에 알린다(`changed('projects')`).
 */
const NO_REPOS = '고를 저장소가 없습니다 — 설정 탭 「시스템」의 설치 점검(GitHub 항목)에서 GitHub 토큰을 확인하세요';
/** 시작 뒤 이슈·목록을 다시 읽기까지(서버가 세션을 만들 틈) */
const AFTER_START_MS = 700;

type IssueListOk = Extract<OpenIssueList, { ok: true }>;
type Issues =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly text: string }
  | { readonly status: 'ok'; readonly d: IssueListOk };

interface Repos {
  readonly loading: boolean;
  readonly ok: boolean;
  readonly reason: string;
  readonly truncated: boolean;
  readonly list: readonly RepoListItem[];
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

export function IssueListDialog({
  open,
  projects,
  projFilter,
  onClose,
  onTargets,
  onGoto,
  reloadOverview,
}: {
  readonly open: boolean;
  /** 지금 아는 대상 프로젝트(창을 열 때 먼저 쓰고, 조회가 오면 바꾼다) */
  readonly projects: readonly string[];
  /** 세션 목록의 프로젝트 거르기(처음 고를 저장소 후보) */
  readonly projFilter: string;
  readonly onClose: () => void;
  /** 대상 프로젝트를 새로 읽었다(목록 거르기·새 이슈 창이 같은 목록을 쓰게) */
  readonly onTargets: (paths: readonly string[]) => void;
  /** 진행 중·완료 이슈의 「보기」 — 창을 닫고 그 세션으로 */
  readonly onGoto: (sessionId: number) => void;
  readonly reloadOverview: () => void;
}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [off, setOff] = useState<string | null>(null);
  const [repos, setRepos] = useState<Repos>({ loading: true, ok: false, reason: '', truncated: false, list: [] });
  const [targets, setTargets] = useState<readonly string[]>([]);
  const [sel, setSel] = useState('');
  const [filter, setFilter] = useState('');
  const [step, setStep] = useState<'repos' | 'issues'>('repos');
  const [issues, setIssues] = useState<Issues>({ status: 'idle' });
  const [msg, setMsg] = useState<{ readonly text: string; readonly err: boolean } | null>(null);
  const [reloading, setReloading] = useState(false);
  const [starting, setStarting] = useState<ReadonlySet<number>>(new Set());
  // 조회마다 끊을 수단과 순번(닫거나 다른 저장소를 고르면 앞 조회의 응답은 버린다)
  const openCtl = useRef<AbortController | null>(null);
  const issueCtl = useRef<AbortController | null>(null);
  const issueSeq = useRef(0);
  const reloadCtl = useRef<AbortController | null>(null);
  const reloadSeq = useRef(0);
  const selRef = useRef('');
  const openRef = useRef(false);

  const list = repoEntries(targets, repos.list);

  const loadIssues = async (path: string) => {
    issueCtl.current?.abort();
    const my = ++issueSeq.current;
    if (path === '') {
      setIssues({ status: 'idle' });
      return;
    }
    const ctl = new AbortController();
    issueCtl.current = ctl;
    setIssues({ status: 'loading' });
    let d: OpenIssueList;
    try {
      d = await api.issues.list(path, ctl.signal);
    } catch (e) {
      if (my !== issueSeq.current || isAbort(e)) {
        return;
      }
      setIssues({ status: 'error', text: '목록을 가져오지 못했습니다. 잠시 뒤 다시 시도해 주세요.' });
      return;
    }
    if (my !== issueSeq.current) {
      return;
    }
    setIssues(d.ok ? { status: 'ok', d } : { status: 'error', text: d.result || '목록을 가져오지 못했습니다.' });
  };

  /** 저장소를 고른다(사용자가 고른 것만 다음에 창을 열 때 먼저 고르도록 기억한다) */
  const pick = (path: string, next: 'repos' | 'issues' = 'issues', remember = true) => {
    selRef.current = path;
    setSel(path);
    setMsg(null);
    if (remember) {
      writeText(KEYS.agentIssueRepo, path);
    }
    setStep(next);
    void loadIssues(path);
  };

  const applyTargets = (paths: readonly string[]) => {
    setTargets(paths);
    onTargets(paths);
  };

  /** 창을 열 때: 저장소·대상 두 조회 → 처음 고를 저장소의 이슈 */
  const start = async () => {
    openCtl.current?.abort();
    reloadCtl.current?.abort();
    reloadSeq.current++;
    const ctl = new AbortController();
    openCtl.current = ctl;
    setOff(null);
    setRepos({ loading: true, ok: false, reason: '', truncated: false, list: [] });
    setTargets(projects);
    selRef.current = '';
    setSel('');
    setFilter('');
    setStep('repos');
    setIssues({ status: 'idle' });
    setMsg(null);
    setReloading(false);
    const [rp, pj] = await Promise.allSettled([api.projects.repos(false, ctl.signal), api.projects.list(ctl.signal)]);
    if (ctl.signal.aborted) {
      return;
    }
    const pjv = pj.status === 'fulfilled' ? pj.value : null;
    if (pjv !== null && pjv.enabled === false) {
      setOff('이슈 에이전트가 꺼져 있습니다(ISSUE_ENABLED).');
      return;
    }
    const tg = pjv !== null && Array.isArray(pjv.projects) ? pjv.projects.map((p) => p.path) : projects;
    if (pjv !== null) {
      applyTargets(tg);
    }
    const r: Repos =
      rp.status === 'fulfilled' && rp.value.ok
        ? { loading: false, ok: true, reason: '', truncated: rp.value.truncated, list: rp.value.repos }
        : {
            loading: false,
            ok: false,
            reason: rp.status === 'fulfilled' && !rp.value.ok ? rp.value.reason : '저장소 목록을 불러오지 못했습니다.',
            truncated: false,
            list: [],
          };
    setRepos(r);
    const first = initialRepo(repoEntries(tg, r.list), readText(KEYS.agentIssueRepo) ?? '', projFilter);
    pick(first, 'repos', false);
  };

  /** 열고 닫기: 열면 처음부터 읽고, 닫으면(Esc·닫기·화면 숨김) 읽던 조회를 끊는다 */
  useEffect(() => {
    const d = dlg.current;
    if (d === null) {
      return;
    }
    openRef.current = open;
    if (open && !d.open) {
      d.showModal();
      void start();
    } else if (!open && d.open) {
      d.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만
  }, [open]);

  const onClosed = () => {
    openRef.current = false;
    issueSeq.current++;
    reloadSeq.current++;
    openCtl.current?.abort();
    issueCtl.current?.abort();
    reloadCtl.current?.abort();
    onClose();
  };

  const reloadRepos = async () => {
    reloadCtl.current?.abort();
    const ctl = new AbortController();
    reloadCtl.current = ctl;
    const my = ++reloadSeq.current;
    setReloading(true);
    try {
      const d = await api.projects.repos(true, ctl.signal);
      if (my !== reloadSeq.current) {
        return;
      }
      setRepos((prev) =>
        d.ok
          ? { loading: false, ok: true, reason: '', truncated: d.truncated, list: d.repos }
          : { ...prev, loading: false, ok: false, reason: d.reason, truncated: false },
      );
    } catch (e) {
      if (my !== reloadSeq.current || isAbort(e)) {
        return;
      }
      setRepos((prev) => ({ ...prev, loading: false, ok: false, reason: '저장소 목록을 불러오지 못했습니다.' }));
    } finally {
      if (my === reloadSeq.current) {
        setReloading(false);
      }
    }
  };

  const startIssue = async (it: OpenIssueItem, d: IssueListOk) => {
    if (starting.has(it.iid)) {
      return;
    }
    const ask = startConfirm(it, d);
    if (ask !== '' && !confirm(ask)) {
      return;
    }
    setStarting((s) => new Set(s).add(it.iid));
    setMsg(null);
    let ok = false;
    let added = false;
    let text: string;
    try {
      const r = await api.issues.start(d.project, it.iid);
      ok = r.ok === true;
      added = r.added === true;
      text = String(r.result || (ok ? '큐에 넣었습니다.' : '시작하지 못했습니다.'));
    } catch (e) {
      text =
        e instanceof ApiError && e.status !== 0
          ? `시작하지 못했습니다(HTTP ${e.status}).`
          : '시작하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
    }
    const line = text.split('\n')[0] ?? '';
    toast(line, ok ? 'ok' : 'err');
    if (openRef.current && selRef.current.toLowerCase() === d.project.toLowerCase()) {
      setMsg({ text: line, err: !ok });
    }
    if (added) {
      // 다른 화면(설정의 대상 프로젝트 칩·리서치 목록)과 이 화면의 거르기가 다시 읽도록. 창의 ★ 는 여기서 바로 고친다
      changed('projects');
      try {
        const pj = await api.projects.list();
        if (Array.isArray(pj.projects)) {
          applyTargets(pj.projects.map((p) => p.path));
        }
      } catch {
        // ★ 는 다음에 창을 열 때
      }
    }
    setTimeout(() => {
      setStarting((s) => {
        const next = new Set(s);
        next.delete(it.iid);
        return next;
      });
      reloadOverview();
      if (openRef.current && selRef.current !== '') {
        void loadIssues(selRef.current);
      }
    }, AFTER_START_MS);
  };

  const entry = findRepo(list, sel);
  const q = filter.trim().toLowerCase();
  const shown = list.map((e, i) => ({ e, i })).filter((x) => q === '' || x.e.path.toLowerCase().includes(q));
  const d = issues.status === 'ok' ? issues.d : null;
  const status = d !== null && entry !== undefined ? repoStatus(d, entry) : null;
  const archived = !!(d?.archived || entry?.archived);

  return (
    <dialog className="newissue ilx" id="ilDlg" aria-labelledby="ilHeading" ref={dlg} onClose={onClosed}>
      <div className="ilx-top">
        <h3 id="ilHeading">이슈 목록</h3>
        <button className="btn" id="ilClose" type="button" onClick={() => dlg.current?.close()}>
          닫기
        </button>
      </div>
      <div className="md-empty ilx-off" id="ilOff" hidden={off === null}>
        {off ?? ''}
      </div>
      <div className="ilx-cols" id="ilCols" data-step={step} hidden={off !== null}>
        <section className="ilx-left" aria-label="저장소">
          <div className="ilx-lhead">
            <input
              className="in"
              id="ilFilter"
              type="search"
              autoComplete="off"
              placeholder="저장소 이름 거르기"
              aria-label="저장소 이름 거르기"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button
              className="btn"
              id="ilReload"
              type="button"
              disabled={reloading}
              title="GitHub 에서 저장소 목록을 다시 읽습니다"
              onClick={() => void reloadRepos()}
            >
              새로고침
            </button>
          </div>
          <div className={`ilx-note${repos.loading || repos.ok ? '' : ' err'}`} id="ilNote" role="status">
            {repos.loading
              ? ''
              : repos.ok
                ? repos.truncated
                  ? '일부만 표시합니다(저장소가 많아 목록이 잘렸습니다).'
                  : ''
                : repos.reason || '저장소 목록을 불러오지 못했습니다.'}
          </div>
          <div className="ilx-repos" id="ilRepos">
            {repos.loading ? (
              <>
                <div className="skel" />
                <div className="skel" style={{ width: '70%' }} />
                <div className="skel" style={{ width: '85%' }} />
              </>
            ) : list.length === 0 ? (
              <div className="md-empty">{NO_REPOS}</div>
            ) : shown.length === 0 ? (
              <div className="md-empty">일치하는 저장소가 없습니다.</div>
            ) : (
              shown.map(({ e, i }) => (
                <RepoButton key={e.path} e={e} index={i} on={entry !== undefined && e.path === entry.path} onPick={pick} />
              ))
            )}
          </div>
        </section>
        <section className="ilx-right" aria-label="이슈">
          <div className="ilx-rhead">
            <button className="btn ilx-back" id="ilBack" type="button" onClick={() => setStep('repos')}>
              ← 저장소
            </button>
            <h4 id="ilTitle">{entry !== undefined ? `이슈 (${repoEntryName(entry)})` : '이슈'}</h4>
          </div>
          <div className="ilx-status" id="ilStatus">
            {status === null ? null : status.kind === 'target' ? (
              <>
                <span className="star">★</span>
                {status.text}
              </>
            ) : (
              status.text
            )}
          </div>
          <div className={`ilx-msg${msg?.err ? ' err' : ''}`} id="ilMsg" role="status" hidden={msg === null}>
            {msg?.text ?? ''}
          </div>
          <div className="ilist" id="ilist">
            {entry === undefined && issues.status === 'idle' ? (
              repos.loading ? null : (
                <div className="md-empty">저장소를 고르세요.</div>
              )
            ) : issues.status === 'loading' || issues.status === 'idle' ? (
              <>
                <div className="skel" />
                <div className="skel" style={{ width: '70%' }} />
                <div className="skel" style={{ width: '85%' }} />
              </>
            ) : issues.status === 'error' ? (
              <div className="md-empty">{issues.text}</div>
            ) : issues.d.issues.length === 0 ? (
              <div className="md-empty">열린 이슈가 없습니다.</div>
            ) : (
              issues.d.issues.map((it) => (
                <IssueRow
                  key={it.iid}
                  it={it}
                  d={issues.d}
                  archived={archived}
                  busy={starting.has(it.iid)}
                  onGo={() => it.sessionId !== undefined && onGoto(it.sessionId)}
                  onStart={() => void startIssue(it, issues.d)}
                />
              ))
            )}
          </div>
        </section>
      </div>
    </dialog>
  );
}

function RepoButton({
  e,
  index,
  on,
  onPick,
}: {
  readonly e: RepoEntry;
  readonly index: number;
  readonly on: boolean;
  readonly onPick: (path: string) => void;
}) {
  return (
    <button
      type="button"
      className={`ilx-repo ${on ? 'on' : ''}`}
      data-i={index}
      title={e.path}
      aria-current={on ? 'true' : undefined}
      onClick={() => onPick(e.path)}
    >
      <span className="mk">{on ? '▸' : ''}</span>
      <span className="star">{e.target ? '★' : ''}</span>
      <span className="nm">{repoEntryName(e)}</span>
      {e.isPrivate ? <span className="badge gray">비공개</span> : null}
      {e.archived ? <span className="badge wait">보관됨</span> : null}
    </button>
  );
}

function IssueRow({
  it,
  d,
  archived,
  busy,
  onGo,
  onStart,
}: {
  readonly it: OpenIssueItem;
  readonly d: IssueListOk;
  readonly archived: boolean;
  readonly busy: boolean;
  readonly onGo: () => void;
  readonly onStart: () => void;
}) {
  const act = issueAction(it, archived);
  const url = String(it.webUrl || '');
  const title = it.title || '(제목 없음)';
  return (
    <div className="irow">
      <span className="no">#{it.iid}</span>
      <div style={{ minWidth: 0 }}>
        <div className="tt" title={it.title}>
          {url.startsWith('https://github.com/') ? (
            <a href={url} target="_blank" rel="noopener">
              {title}
            </a>
          ) : (
            title
          )}
        </div>
        <div className="meta">
          {it.state ? <span className={`badge ${stateClass(it.state)}`}>{stateName(it.state)}</span> : null}
          {it.blocked ? (
            <span className="badge err" title={it.blocked}>
              처리 안 함
            </span>
          ) : null}
          {it.labels.map((l) => (
            <span key={l} className={`lb ${l === d.label ? 'on' : ''}`}>
              {l}
            </span>
          ))}
          <span>{it.author}</span>
        </div>
        {it.blocked ? <div className="why">{it.blocked}</div> : null}
      </div>
      {act.kind === 'go' ? (
        <button type="button" className="btn sm" onClick={onGo}>
          {act.label}
        </button>
      ) : act.kind === 'start' ? (
        <button
          type="button"
          className={`btn sm ${act.primary ? 'primary' : ''}`}
          disabled={act.disabled || busy}
          title={act.disabled ? '보관된 저장소는 시작할 수 없습니다' : undefined}
          onClick={onStart}
        >
          {act.label}
        </button>
      ) : null}
    </div>
  );
}
