import type { WorkspaceTurnView } from '@api/workspace.ts';
import { useEffect, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { toast } from '../../ui/toast.tsx';
import { answerIssue } from './view.ts';

/**
 * 「이슈로 등록」 창: 답변을 GitHub 이슈로 올린다(작업 공간에서 확인한 것을 이슈 에이전트에게 넘긴다). 첫 제목 줄이 제목, 나머지가 본문 —
 * 등록 전에 고칠 수 있고 자동 등록은 하지 않는다(`POST /api/issues-create`). 열어 둔 사이 대상 프로젝트가 바뀌어 고른 것이 빠지면 첫 프로젝트로.
 */
export function RegisterIssue({
  turn,
  wsName,
  projects,
  onClose,
}: {
  /** 등록할 답변(닫혀 있으면 null) */
  readonly turn: WorkspaceTurnView | null;
  readonly wsName: string | null;
  readonly projects: readonly string[];
  readonly onClose: () => void;
}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const [project, setProject] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [start, setStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    const d = dlg.current;
    if (d === null) {
      return;
    }
    if (turn !== null && !d.open) {
      const draft = answerIssue(turn, wsName);
      setTitle(draft.title);
      setBody(draft.body);
      setProject(projects[0] ?? '');
      d.showModal();
      titleRef.current?.focus();
      titleRef.current?.select();
    } else if (turn === null && d.open) {
      d.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만
  }, [turn]);

  useEffect(() => {
    if (project !== '' && !projects.includes(project)) {
      setProject(projects[0] ?? '');
    }
  }, [projects, project]);

  const register = async () => {
    if (turn === null || busyRef.current) {
      return;
    }
    const t = title.trim();
    if (t === '') {
      toast('제목을 입력해 주세요.', 'err');
      titleRef.current?.focus();
      return;
    }
    if (!projects.includes(project)) {
      toast('대상 프로젝트를 골라 주세요.', 'err');
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const r = await api.issues.create(project, t, body, start);
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        dlg.current?.close();
      }
    } catch (e) {
      toast(`등록 실패: ${errorText(e)}`, 'err');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <dialog className="wdlg" id="wsRiDlg" ref={dlg} onClose={onClose}>
      <h3>이슈로 등록</h3>
      <p className="sub">
        이 답변을 GitHub 이슈로 올립니다. 「바로 시작」을 켜 두면 이슈 에이전트가 분석부터 시작하고, 진행은 에이전트 탭에서 봅니다.
      </p>
      <label className="l" htmlFor="wsRiProj">
        프로젝트
      </label>
      <select className="in" id="wsRiProj" value={project} onChange={(e) => setProject(e.target.value)}>
        {projects.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <label className="l" htmlFor="wsRiTitle">
        제목
      </label>
      <input
        className="in"
        id="wsRiTitle"
        ref={titleRef}
        maxLength={255}
        autoComplete="off"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <label className="l" htmlFor="wsRiBody">
        내용 (마크다운 — 등록 전에 고칠 수 있습니다)
      </label>
      <textarea className="in" id="wsRiBody" style={{ minHeight: 220 }} value={body} onChange={(e) => setBody(e.target.value)} />
      <label className="chk">
        <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} /> <span>등록 후 에이전트가 바로 시작</span>
      </label>
      <div className="btns">
        <span className="sp" />
        <button type="button" className="btn" onClick={() => dlg.current?.close()}>
          취소
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void register()}>
          등록
        </button>
      </div>
    </dialog>
  );
}
