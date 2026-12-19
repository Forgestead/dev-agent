import { useEffect, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { toast } from '../../ui/toast.tsx';

/**
 * 「새 이슈」 창: 대상 프로젝트에 GitHub 이슈를 등록한다(`POST /api/issues-create`). 「등록 후 바로 시작」이면 스캔 라벨을 붙여 만들고
 * 바로 큐에 넣는다. 여는 쪽(`Agent.tsx`)이 대상 프로젝트를 먼저 다시 읽고, 없으면 열지 않는다. 적던 제목·내용은 등록할 때까지 남는다.
 */
/** 등록 뒤 목록을 다시 읽기까지(서버가 세션을 만들 틈) */
const AFTER_CREATE_MS = 700;

export function NewIssueDialog({
  signal,
  projects,
  projFilter,
  reloadOverview,
}: {
  /** 바뀔 때마다 연다(0 이면 열지 않는다) */
  readonly signal: number;
  readonly projects: readonly string[];
  /** 세션 목록의 프로젝트 거르기(처음 고를 프로젝트) */
  readonly projFilter: string;
  readonly reloadOverview: () => void;
}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const [project, setProject] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [start, setStart] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const d = dlg.current;
    if (signal === 0 || d === null || d.open) {
      return;
    }
    // 고르던 프로젝트 → 목록 거르기 → 첫 프로젝트
    setProject((cur) => (projects.includes(cur) ? cur : projects.includes(projFilter) ? projFilter : (projects[0] ?? '')));
    d.showModal();
    titleRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만
  }, [signal]);
  // 연 동안 대상 프로젝트가 바뀌어(다른 탭에서 뺐다) 고른 것이 없어지면, 상자에 보이는 첫 프로젝트로 맞춘다
  // (그대로 두면 상자는 다른 프로젝트를 보이는데 등록은 빠진 프로젝트로 간다)
  // 닫혀 있을 때는 손대지 않는다 — 열 때 고르는 순서(목록 거르기 먼저)를 앞지르지 않게
  useEffect(() => {
    if (dlg.current?.open) {
      setProject((cur) => (projects.includes(cur) ? cur : (projects[0] ?? '')));
    }
  }, [projects]);

  const create = async () => {
    if (busy) {
      return;
    }
    if (!projects.includes(project)) {
      toast('대상 프로젝트가 없습니다. 설정 탭에서 먼저 등록해 주세요.', 'err');
      return;
    }
    const t = title.trim();
    if (t === '') {
      toast('제목을 입력해 주세요.', 'err');
      titleRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const r = await api.issues.create(project, t, body, start);
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        setTitle('');
        setBody('');
        dlg.current?.close();
        setTimeout(reloadOverview, AFTER_CREATE_MS);
      }
    } catch (e) {
      toast(`등록 실패: ${errorText(e)}`, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog className="newissue" id="niDlg" ref={dlg}>
      <h3>새 이슈 등록</h3>
      <label className="l" htmlFor="niProj">
        프로젝트
      </label>
      <select className="in" id="niProj" value={project} onChange={(e) => setProject(e.target.value)}>
        {projects.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <label className="l" htmlFor="niTitle">
        제목
      </label>
      <input
        className="in"
        id="niTitle"
        ref={titleRef}
        maxLength={255}
        autoComplete="off"
        placeholder="무엇을 고치거나 만들지 한 줄로"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <label className="l" htmlFor="niBody">
        내용
      </label>
      <textarea
        className="in"
        id="niBody"
        placeholder="현상, 기대 동작, 재현 방법, 참고할 화면·파일 등 (마크다운)"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      <label className="chk">
        <input type="checkbox" id="niStart" checked={start} onChange={(e) => setStart(e.target.checked)} />{' '}
        <span>등록 후 에이전트가 바로 시작</span>
      </label>
      <div className="btns">
        <button type="button" className="btn" onClick={() => dlg.current?.close()}>
          취소
        </button>
        <button type="button" className="btn primary" id="niGo" disabled={busy} onClick={() => void create()}>
          등록
        </button>
      </div>
    </dialog>
  );
}
