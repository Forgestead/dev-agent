import type { RejectedPath, RepoListItem } from '@api/settings.ts';
import { useEffect, useMemo, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { changed } from '../../lib/changes.ts';
import { ago } from '../../lib/format.ts';
import { toast } from '../../ui/toast.tsx';

/**
 * 「GitHub에서 고르기」 창: 토큰이 접근할 수 있는 내 저장소를 체크로 골라 대상 프로젝트를 한 번에 저장한다(`POST /api/issues-projects/set`).
 * 창을 열 때 한 번만 조회한다(폴링 없음). 지금 대상을 모르면(조회 실패·이슈 에이전트 꺼짐) 저장하지 않는다 — 비운 목록을 저장해 버리지 않게.
 * 서버가 돌려준 글(저장소 이름·기본 브랜치·이유)은 전부 글자로만 넣는다. 저장소 링크는 GitHub 주소일 때만.
 */
const GH_URL_PREFIX = 'https://github.com/';
const BLOCK_FAIL = '현재 대상 프로젝트를 불러오지 못해 저장할 수 없습니다. 창을 닫고 다시 열어 주세요.';
const BLOCK_OFF = '이슈 에이전트가 꺼져 있어(ISSUE_ENABLED) 대상 프로젝트를 바꿀 수 없습니다.';

interface Loaded {
  readonly repos: readonly RepoListItem[] | null;
  /** 목록 위의 안내(일부만 표시·조회 실패) */
  readonly status: { readonly kind: 'warn' | 'err'; readonly text: string } | null;
  /** 저장을 막는 이유(비어 있지 않으면 저장 불가) */
  readonly block: string;
  /** 목록에 없는 지금 대상 */
  readonly extra: readonly string[];
  /** 창을 열 때 고른 것(보관된 저장소는 이때 대상이었던 것만 고를 수 있다 — 체크를 풀었다 다시 넣을 수 있게) */
  readonly initial: ReadonlySet<string>;
}

interface Message {
  readonly text: string;
  readonly kind: string;
  readonly rejected: readonly RejectedPath[];
}

export function RepoDialog({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [checked, setChecked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [filter, setFilter] = useState('');
  const [max, setMax] = useState(50);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<Message | null>(null);
  const seq = useRef(0);
  const abort = useRef<AbortController | null>(null);

  const load = async (refresh: boolean) => {
    if (saving) {
      return;
    }
    const my = ++seq.current;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setLoaded(null);
    const [rr, pr] = await Promise.allSettled([api.projects.repos(refresh, ac.signal), api.projects.list()]);
    if (my !== seq.current || ac.signal.aborted) {
      return;
    }
    let block = '';
    let current: string[] = [];
    const pj = pr.status === 'fulfilled' ? pr.value : null;
    if (pj === null || !Array.isArray(pj.projects)) {
      block = BLOCK_FAIL;
    } else if (pj.enabled === false) {
      block = BLOCK_OFF;
    } else {
      current = pj.projects.map((p) => p.path).filter((p): p is string => typeof p === 'string');
    }
    let repos: readonly RepoListItem[] | null = null;
    let status: Loaded['status'] = null;
    if (rr.status === 'fulfilled' && rr.value.ok) {
      if (rr.value.max) {
        setMax(rr.value.max);
      }
      repos = Array.isArray(rr.value.repos) ? rr.value.repos.filter((r) => typeof r?.path === 'string') : [];
      if (rr.value.truncated) {
        status = { kind: 'warn', text: '저장소가 많아 일부만 표시합니다(최대 1,000개까지). 없는 저장소는 아래 직접 입력으로 추가하세요.' };
      }
    } else {
      const reason = rr.status === 'fulfilled' && !rr.value.ok ? rr.value.reason : '';
      status = {
        kind: 'err',
        text: `${reason || '저장소 목록을 불러오지 못했습니다. 잠시 뒤 「새로고침」을 눌러 주세요.'} 직접 입력은 그대로 쓸 수 있습니다.`,
      };
    }
    const inList = new Set((repos ?? []).map((r) => r.path.toLowerCase()));
    const cur = new Set(current.map((p) => p.toLowerCase()));
    const next = new Map<string, boolean>();
    for (const r of repos ?? []) {
      next.set(r.path, r.selected || cur.has(r.path.toLowerCase()));
    }
    const extra = current.filter((p) => !inList.has(p.toLowerCase()));
    for (const p of extra) {
      next.set(p, true);
    }
    setChecked(next);
    setLoaded({ repos, status, block, extra, initial: new Set([...next].filter(([, v]) => v).map(([p]) => p)) });
  };

  useEffect(() => {
    const d = dlg.current;
    if (d === null) {
      return;
    }
    if (open && !d.open) {
      setFilter('');
      setMsg(null);
      d.showModal();
      void load(false);
    } else if (!open && d.open) {
      d.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만
  }, [open]);

  const cancel = () => {
    abort.current?.abort();
    seq.current++;
    onClose();
  };

  const paths = useMemo(() => [...checked].filter(([, v]) => v).map(([p]) => p), [checked]);
  const over = paths.length > max;
  const block = loaded?.block ?? '';

  const save = async () => {
    if (saving || block !== '' || loaded === null) {
      return;
    }
    if (paths.length === 0 && !confirm('체크한 저장소가 없습니다. 대상 프로젝트를 모두 비울까요? (진행 중인 세션은 유지됩니다)')) {
      return;
    }
    setSaving(true);
    try {
      const r = await api.projects.set(paths);
      if (r.ok === false) {
        setMsg({
          text: typeof r.result === 'string' && r.result ? r.result : '저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
          kind: 'err',
          rejected: [],
        });
        return;
      }
      const rej = Array.isArray(r.rejected) ? r.rejected : [];
      const sum = typeof r.result === 'string' && r.result ? r.result : rej.length ? '일부 저장소를 저장하지 못했습니다.' : '저장했습니다.';
      toast(sum + (rej.length ? ` — ${rej.map((x) => `${x.path}: ${x.reason}`).join(', ')}` : ''), rej.length ? 'err' : 'ok');
      changed('projects');
      if (rej.length === 0) {
        onClose();
        return;
      }
      setMsg({ text: sum, kind: 'err', rejected: rej });
    } catch {
      setMsg({ text: '저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.', kind: 'err', rejected: [] });
    } finally {
      setSaving(false);
    }
  };

  const q = filter.trim().toLowerCase();
  const row = (path: string, r: RepoListItem | null) => {
    const sel = checked.get(path) ?? false;
    const disabled = r !== null && r.archived && !(loaded?.initial.has(path) ?? false);
    const url = r !== null && typeof r.webUrl === 'string' && r.webUrl.startsWith(GH_URL_PREFIX) ? r.webUrl : '';
    return (
      <label
        key={path}
        className={`rp-row${disabled ? ' off' : ''}`}
        data-n={path.toLowerCase()}
        hidden={q !== '' && !path.toLowerCase().includes(q)}
      >
        <input
          type="checkbox"
          data-p={path}
          checked={sel}
          disabled={disabled}
          onChange={(e) => {
            const next = new Map(checked);
            next.set(path, e.target.checked);
            setChecked(next);
          }}
        />
        <span className="rp-nm">
          {url ? (
            <a href={url} target="_blank" rel="noopener">
              {path}
            </a>
          ) : (
            path
          )}
        </span>
        {r !== null ? (
          <span className="rp-meta">
            {r.private ? <span className="badge wait">비공개</span> : null}
            {r.archived ? <span className="badge gray">보관됨</span> : null}
            {r.fork ? <span className="badge info">포크</span> : null}
            {r.defaultBranch ? <span>{r.defaultBranch}</span> : null}
            {r.updatedAt ? <span>{ago(r.updatedAt)}</span> : null}
          </span>
        ) : null}
      </label>
    );
  };

  return (
    <dialog className="bundle-confirm repo-pick" id="repoDlg" aria-labelledby="rpTitle" ref={dlg} onClose={cancel}>
      <div className="bc-head">
        <h3 id="rpTitle">GitHub에서 대상 프로젝트 고르기</h3>
        <div className="hint">토큰의 Repository access가 &apos;All repositories&apos;가 아니면 고른 저장소만 보입니다.</div>
        <div className="rp-tools">
          <input
            className="in"
            id="rpFilter"
            type="search"
            placeholder="이름 필터 (이 화면 안에서만)"
            autoComplete="off"
            aria-label="저장소 이름 필터"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button type="button" className="btn" id="rpRefresh" disabled={saving || loaded === null} onClick={() => void load(true)}>
            새로고침
          </button>
        </div>
      </div>
      <div className="bc-body rp-body">
        <div id="rpStatus" role="status" aria-live="polite">
          {loaded?.status ? (
            <div className={`callout ${loaded.status.kind}`}>
              <span>{loaded.status.text}</span>
            </div>
          ) : null}
          {block ? (
            <div className="callout err">
              <span>{block}</span>
            </div>
          ) : null}
        </div>
        <div id="rpList" className="rp-list">
          {loaded === null ? (
            [0, 1, 2, 3].map((i) => <div key={i} className="rp-skel" />)
          ) : loaded.repos === null ? null : loaded.repos.length === 0 ? (
            <div className="md-empty">표시할 저장소가 없습니다.</div>
          ) : (
            loaded.repos.map((r) => row(r.path, r))
          )}
        </div>
        <div id="rpExtraBox" hidden={loaded === null || loaded.extra.length === 0}>
          <div className="rp-sub">
            목록에 없는 대상 <small>체크를 풀어야 대상에서 빠집니다</small>
          </div>
          <div id="rpExtra" className="rp-list">
            {(loaded?.extra ?? []).map((p) => row(p, null))}
          </div>
        </div>
      </div>
      <div className="bc-foot">
        <div className={`rp-msg ${msg?.kind ?? ''}`} id="rpMsg" role="status" aria-live="polite" hidden={msg === null}>
          {msg?.text}
          {(msg?.rejected ?? []).map((x) => (
            <div key={x.path}>
              {x.path} — {x.reason}
            </div>
          ))}
        </div>
        <div className="rp-bar">
          <span className={`hint${over ? ' over' : ''}`} id="rpCount">
            {over
              ? `${paths.length}개 선택 — 최대 ${max}개까지 저장할 수 있습니다. 체크를 줄여 주세요.`
              : `${paths.length}개 선택 (최대 ${max}개)`}
          </span>
          <div className="bc-btns">
            <button type="button" className="btn" onClick={cancel}>
              취소
            </button>
            <button
              type="button"
              className="btn primary"
              id="rpSave"
              disabled={over || block !== '' || saving || loaded === null}
              onClick={() => void save()}
            >
              {saving ? '저장 중…' : '저장'}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
