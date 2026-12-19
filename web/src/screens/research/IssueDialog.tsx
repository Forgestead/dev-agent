import type { ResearchJobView } from '@api/research.ts';
import { useEffect, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { toast } from '../../ui/toast.tsx';
import { issueDraft } from './view.ts';

/**
 * 「이슈로 등록」 창: 이슈 초안의 첫 `# 제목` 줄이 제목, 나머지가 본문. 고친 뒤 등록한다(`POST /api/issues-create` — 자동 등록은 없다).
 * 프로젝트는 스레드의 첫 질문의 프로젝트 중에서. 등록한 이슈 주소는 이 브라우저에만 기억한다(`research.issued` — 같은 초안을 두 번
 * 올리지 않게 알려 주는 용도). 「등록 후 바로 시작」 선택은 창을 다시 열어도 그대로 둔다.
 */
export function IssueDialog({
  job,
  projects,
  issuedUrl,
  onClose,
  onRegistered,
}: {
  /** 등록할 초안(닫혀 있으면 null) */
  readonly job: ResearchJobView | null;
  readonly projects: readonly string[];
  /** 이미 등록했으면 그 주소 */
  readonly issuedUrl: string | undefined;
  readonly onClose: () => void;
  readonly onRegistered: (jobId: number, url: string) => void;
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
    if (d === null) {
      return;
    }
    if (job !== null && !d.open) {
      const draft = issueDraft(job.resultMd);
      setTitle(draft.title);
      setBody(draft.body);
      setProject(projects[0] ?? '');
      d.showModal();
      titleRef.current?.focus();
    } else if (job === null && d.open) {
      d.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만
  }, [job]);

  const register = async () => {
    if (job === null) {
      return;
    }
    const t = title.trim();
    if (t === '') {
      toast('제목을 입력해 주세요.', 'err');
      titleRef.current?.focus();
      return;
    }
    if (issuedUrl !== undefined && !confirm('이 초안은 이미 이슈로 등록했습니다. 한 번 더 등록할까요?')) {
      return;
    }
    setBusy(true);
    try {
      const r = await api.issues.create(project, t, body, start);
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        onRegistered(job.id, r.url);
        dlg.current?.close();
      }
    } catch (e) {
      toast(`등록 실패: ${errorText(e)}`, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog className="regissue" id="riDlg" ref={dlg} onClose={onClose}>
      <h3>이슈로 등록</h3>
      <label className="l" htmlFor="riProj">
        프로젝트
      </label>
      <select className="in" id="riProj" value={project} onChange={(e) => setProject(e.target.value)}>
        {projects.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <label className="l" htmlFor="riTitle">
        제목
      </label>
      <input
        className="in"
        id="riTitle"
        ref={titleRef}
        maxLength={255}
        autoComplete="off"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <label className="l" htmlFor="riBody">
        내용 (마크다운 — 등록 전에 고칠 수 있습니다)
      </label>
      <textarea className="in" id="riBody" value={body} onChange={(e) => setBody(e.target.value)} />
      <label className="chk">
        <input type="checkbox" id="riStart" checked={start} onChange={(e) => setStart(e.target.checked)} /> 등록 후 에이전트가 바로 시작
      </label>
      <div className="btns">
        <button type="button" className="btn" onClick={() => dlg.current?.close()}>
          취소
        </button>
        <button type="button" className="btn primary" id="riGo" disabled={busy} onClick={() => void register()}>
          등록
        </button>
      </div>
    </dialog>
  );
}
