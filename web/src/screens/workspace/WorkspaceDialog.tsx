import type { McpChoice, SkillChoice, WorkspaceRow } from '@api/lists.ts';
import type { WorkspaceBrowse, WorkspaceViewError } from '@api/workspace.ts';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { Folder } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { browseSelectable } from './view.ts';

/** 열기 신호: 고칠 작업 공간(null = 새로 추가). `n` 은 열 때마다 바뀐다. */
export interface DialogOpen {
  readonly editId: number | null;
  readonly n: number;
}

/**
 * 작업 공간 추가·설정 창: 폴더(찾아보기 — 서버가 이 PC 의 폴더를 한 단계씩 보여 준다)·이름·실행 방식·스킬·MCP.
 * 새로 추가할 때는 찾아보기를 바로 펼친다(경로를 손으로 칠 일이 없게). 설정을 고치는 중에 그 작업 공간이 목록에서 사라지면 창을 닫는다.
 */
export function WorkspaceDialog({
  open,
  list,
  skills,
  mcpServers,
  onSaved,
  onRemoved,
}: {
  readonly open: DialogOpen | null;
  readonly list: readonly WorkspaceRow[];
  readonly skills: readonly SkillChoice[];
  readonly mcpServers: readonly McpChoice[];
  readonly onSaved: (id: number, isNew: boolean) => void;
  readonly onRemoved: (id: number) => void;
}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [editId, setEditId] = useState<number | null>(null);
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const autoName = useRef(true);
  const [mode, setMode] = useState('bypass');
  const [sk, setSk] = useState<ReadonlySet<string>>(new Set());
  const [mcp, setMcp] = useState<ReadonlySet<string>>(new Set());
  const [err, setErr] = useState('');
  const [showBrowse, setShowBrowse] = useState(false);
  const [browse, setBrowse] = useState<WorkspaceBrowse | WorkspaceViewError | null>(null);
  const browseSeq = useRef(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const editing = editId === null ? null : (list.find((w) => w.id === editId) ?? null);

  const browseTo = async (dir: string) => {
    const my = ++browseSeq.current;
    let d: WorkspaceBrowse | WorkspaceViewError;
    try {
      d = await api.workspace.browse(dir);
    } catch {
      d = { error: '폴더 목록을 읽지 못했습니다.' };
    }
    if (my === browseSeq.current) {
      setBrowse(d); // 더 나중에 누른 폴더의 응답이 이미 왔으면 버린다
    }
  };

  useEffect(() => {
    const d = dlg.current;
    if (open === null || d === null) {
      return;
    }
    const w = open.editId === null ? null : (list.find((x) => x.id === open.editId) ?? null);
    setEditId(w?.id ?? null);
    setPath(w?.path ?? '');
    setName(w?.name ?? '');
    autoName.current = w === null;
    setMode(w?.mode ?? 'bypass');
    setSk(new Set(w?.skills ?? []));
    setMcp(new Set(w?.mcp ?? []));
    setErr('');
    setShowBrowse(w === null);
    setBrowse(null);
    if (!d.open) {
      d.showModal();
    }
    if (w === null) {
      void browseTo('');
    } else {
      nameRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만
  }, [open]);

  // 고치는 중인 작업 공간이 목록에서 사라졌다(다른 창에서 해제) — 없는 것을 저장하지 않게 닫는다
  useEffect(() => {
    if (editId !== null && dlg.current?.open === true && !list.some((w) => w.id === editId)) {
      dlg.current.close();
      toast('설정하던 작업 공간이 목록에서 사라져 창을 닫았습니다.', 'warn');
    }
  }, [list, editId]);

  const pickDir = () => {
    if (browse === null || 'error' in browse) {
      return;
    }
    setPath(browse.dir);
    setErr('');
    if (autoName.current || name.trim() === '') {
      const c = browse.crumbs[browse.crumbs.length - 1];
      setName(c?.name ?? '');
      autoName.current = true;
    }
    setShowBrowse(false);
    requestAnimationFrame(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    });
  };

  const save = async () => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const r = await api.workspace.save({ id: editId, path, name, mode, mcp: [...mcp].join(','), skills: [...sk].join(',') });
      if (!r.ok) {
        setErr(r.result || '저장하지 못했습니다.');
        return;
      }
      dlg.current?.close();
      toast(r.result, 'ok');
      onSaved(r.id, editId === null);
    } catch (e) {
      setErr(`저장 요청 실패: ${errorText(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const remove = async () => {
    const w = editing;
    if (w === null || busyRef.current) {
      return;
    }
    if (!confirm(`「${w.name}」 작업 공간의 등록을 해제할까요?\n이 작업 공간의 대화 기록이 지워집니다. 폴더와 파일은 그대로 남습니다.`)) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const r = await api.workspace.remove(w.id);
      if (!r.ok) {
        setErr(r.result);
        return;
      }
      dlg.current?.close();
      toast(r.result, 'ok');
      onRemoved(w.id);
    } catch (e) {
      setErr(`요청 실패: ${errorText(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const enter = (e: KeyboardEvent<HTMLInputElement>, fn: () => void) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      fn();
    }
  };

  const b = browse !== null && !('error' in browse) ? browse : null;
  const selectable = b !== null && browseSelectable(b.selectable, b.dir, editing?.path ?? null);
  return (
    <dialog className="wdlg" id="wsDlg" ref={dlg}>
      <h3>{editId === null ? '작업 공간 추가' : '작업 공간 설정'}</h3>
      <p className="sub">
        이 PC 의 폴더를 고르면, 그 폴더를 작업 디렉터리로 한 Claude 세션과 대화하며 일할 수 있습니다. 코드 저장소가 아니어도
        됩니다(논문·문서·실험 폴더).
      </p>
      <label className="l" htmlFor="wsDlgPath">
        폴더
      </label>
      <div className="prow">
        <input
          className="in mono"
          id="wsDlgPath"
          autoComplete="off"
          spellCheck={false}
          placeholder="아래에서 고르거나 경로를 붙여 넣으세요"
          value={path}
          onChange={(e) => {
            setPath(e.target.value);
            setErr('');
          }}
          // 찾아보기가 열려 있으면 그 경로로 이동(붙여 넣은 경로 확인), 닫혀 있으면 저장
          onKeyDown={(e) => enter(e, () => (showBrowse ? void browseTo(path.trim()) : void save()))}
        />
        <button
          type="button"
          className="btn"
          title="폴더 찾아보기 열기/닫기"
          onClick={() => {
            const on = !showBrowse;
            setShowBrowse(on);
            if (on) {
              void browseTo(path.trim());
            }
          }}
        >
          <Folder size={15} />
          찾아보기
        </button>
      </div>
      {showBrowse ? (
        <div
          className="brw"
          onClick={(e) => {
            const g = e.target instanceof Element ? e.target.closest('[data-go]') : null;
            if (g instanceof HTMLElement && g.dataset.go !== undefined) {
              void browseTo(g.dataset.go);
            }
          }}
        >
          <div className="bsc">
            {b === null
              ? null
              : [
                  ...b.shortcuts.map((s) => (
                    <span key={`s:${s.path}`} className="chip" data-go={s.path} title={s.path}>
                      {s.name}
                    </span>
                  )),
                  ...(b.roots.length > 1
                    ? b.roots.map((r) => (
                        <span key={`r:${r}`} className="chip" data-go={r}>
                          {r.replace(/[\\/]$/, '')}
                        </span>
                      ))
                    : []),
                ]}
          </div>
          <div className="bcr">
            {b?.crumbs.map((c, i) => (
              <span key={c.path}>
                {i > 0 ? <i>›</i> : null}
                <a data-go={c.path}>{c.name.replace(/[\\/]$/, '') || '/'}</a>
              </span>
            ))}
          </div>
          <div className="bls">
            {browse === null ? (
              <div className="bnone">불러오는 중…</div>
            ) : 'error' in browse ? (
              <div className="bnone">{browse.error}</div>
            ) : (
              <>
                {browse.parent !== null ? (
                  <div className="bd up" data-go={browse.parent}>
                    <Folder size={15} />
                    <span>.. (상위 폴더)</span>
                  </div>
                ) : null}
                {browse.items.length > 0 ? (
                  browse.items.map((x) => (
                    <div key={x.path} className="bd" data-go={x.path} title={x.path}>
                      <Folder size={15} />
                      <span>{x.name}</span>
                      {x.git ? (
                        <span className="badge gray" style={{ flex: 'none' }}>
                          git
                        </span>
                      ) : null}
                    </div>
                  ))
                ) : (
                  <div className="bnone">하위 폴더가 없습니다. 이 폴더를 쓰려면 아래 「이 폴더 선택」을 누르세요.</div>
                )}
                {browse.more ? <div className="bnone">… 폴더가 많아 일부만 표시합니다. 경로를 위 칸에 붙여 넣어도 됩니다.</div> : null}
              </>
            )}
          </div>
          <div className="bft">
            <span className={`bi${selectable ? '' : ' no'}`}>
              {b === null ? null : b.missing !== undefined ? (
                <span>없는 경로라 기본 위치를 보여 줍니다: {b.missing}</span>
              ) : selectable ? (
                <>
                  <span>지금 위치를 등록합니다</span>
                  {b.git ? <span className="badge gray">git 저장소</span> : null}
                  {b.claudeMd ? <span className="badge gray">CLAUDE.md 있음</span> : null}
                </>
              ) : (
                <span>{b.reason ?? ''}</span>
              )}
            </span>
            <button type="button" className="btn sm primary" disabled={!selectable} onClick={pickDir}>
              이 폴더 선택
            </button>
          </div>
        </div>
      ) : null}
      <label className="l" htmlFor="wsDlgName">
        이름 <span style={{ fontWeight: 400 }}>(비우면 폴더 이름)</span>
      </label>
      <input
        className="in"
        id="wsDlgName"
        ref={nameRef}
        maxLength={80}
        autoComplete="off"
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          autoName.current = false;
        }}
        onKeyDown={(e) => enter(e, () => void save())}
      />
      <label className="l">실행 방식</label>
      <div className="wmodes">
        <label>
          <input type="radio" name="wsDlgMode" value="bypass" checked={mode === 'bypass'} onChange={() => setMode('bypass')} />
          <div>
            <b>바로 실행</b>
            <span>확인 없이 파일을 고치고 명령을 돌립니다. 대화가 끊기지 않습니다.</span>
          </div>
        </label>
        <label>
          <input type="radio" name="wsDlgMode" value="ask" checked={mode === 'ask'} onChange={() => setMode('ask')} />
          <div>
            <b>확인 후 실행</b>
            <span>파일 수정·명령 실행 전에 화면에서 허용/거부를 묻습니다(읽기·검색은 묻지 않음).</span>
          </div>
        </label>
      </div>
      <label className="l">
        스킬 <span style={{ fontWeight: 400 }}>— 이 작업 공간의 세션에 실을 작업 지침(설정 탭에서 등록·수정)</span>
      </label>
      <div className="wskills">
        {skills.length === 0 ? (
          <span className="none">
            등록된 스킬이 없습니다. <a href="/settings#s=skills">설정 탭</a>의 스킬 구획에서 등록하면 여기서 고를 수 있습니다.
          </span>
        ) : (
          skills.map((s) =>
            s.auto ? (
              <span
                key={s.name}
                className="sk on auto"
                title={`${s.description ?? ''}\n적용 단계가 「작업 공간」이라 모든 작업 공간에 실립니다`}
              >
                {s.name} <small>항상</small>
              </span>
            ) : (
              <span
                key={s.name}
                className={`sk${sk.has(s.name) ? ' on' : ''}`}
                title={s.description ?? ''}
                onClick={() => setSk(toggled(sk, s.name))}
              >
                {s.name}
              </span>
            ),
          )
        )}
      </div>
      {mcpServers.length > 0 ? (
        <>
          <label className="l">
            MCP{' '}
            <span style={{ fontWeight: 400 }}>— 이 작업 공간의 세션에 실을 MCP 서버(설정 탭에서 등록). 고르지 않으면 싣지 않습니다</span>
          </label>
          <div className="wskills">
            {mcpServers.map((m) => (
              <span
                key={m.name}
                className={`sk${mcp.has(m.name) ? ' on' : ''}`}
                title={`${m.description ?? ''}${m.enabled ? '' : '\n설정 탭에서 꺼 둔 서버 — 켜야 실립니다'}`}
                onClick={() => setMcp(toggled(mcp, m.name))}
              >
                {m.name}
                {m.enabled ? null : <small> 꺼짐</small>}
              </span>
            ))}
          </div>
        </>
      ) : null}
      {err !== '' ? <div className="derr">{err}</div> : null}
      <div className="btns">
        {editId !== null ? (
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() => void remove()}
            title="등록만 해제합니다 — 폴더와 파일은 그대로 둡니다"
          >
            등록 해제
          </button>
        ) : null}
        <span className="sp" />
        <button type="button" className="btn" onClick={() => dlg.current?.close()}>
          취소
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
          저장
        </button>
      </div>
    </dialog>
  );
}

function toggled(set: ReadonlySet<string>, name: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(name)) {
    next.delete(name);
  } else {
    next.add(name);
  }
  return next;
}
