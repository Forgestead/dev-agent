import type { ProjectListItem } from '@api/settings.ts';
import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { changed, useRefresh } from '../../lib/changes.ts';
import { Branch, Gear, Plus, X } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { RepoDialog } from './RepoDialog.tsx';
import { projectHash } from './sections.ts';

/**
 * 대상 프로젝트 카드: 칩·추가·빼기·「GitHub에서 고르기」.
 * 대상 프로젝트는 다른 화면(에이전트 「이슈 목록」 시작·구성 묶음)에서도 바뀌므로 다시 보일 때·변경 신호(`projects`)에 칩 목록만 다시 읽는다.
 */
export function ProjectsCard({ reload }: { readonly reload: number }) {
  const [list, setList] = useState<readonly ProjectListItem[] | null>(null);
  const [input, setInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [picking, setPicking] = useState(false);
  const seq = useRef(0);
  // 마지막 요청의 응답만 반영한다(늦게 온 이전 응답 버림). 오류·형식이 다르면 이전 칩을 그대로 둔다
  const load = useCallback(async () => {
    const my = ++seq.current;
    let d;
    try {
      d = await api.projects.list();
    } catch {
      return;
    }
    if (my !== seq.current || !Array.isArray(d.projects)) {
      return;
    }
    setList(d.projects);
  }, []);
  useEffect(() => {
    void load();
  }, [load, reload]);
  useRefresh(['projects'], load);

  const add = async () => {
    const t = input.trim();
    if (t === '' || adding) {
      return;
    }
    setAdding(true);
    try {
      const r = await api.projects.add(t);
      const ok = /추가했습니다/.test(r.result);
      toast(r.result, ok ? 'ok' : 'err');
      if (ok) {
        setInput('');
        changed('projects'); // 이 화면도 이 신호로 다시 읽는다
      } else {
        void load();
      }
    } catch {
      toast('추가 실패', 'err');
      void load(); // 서버는 넣었는데 응답만 잃었을 수 있다
    }
    setAdding(false);
  };
  const remove = async (path: string) => {
    if (!confirm(`${path} 를 대상 프로젝트에서 뺄까요? (진행 중인 세션은 유지됩니다)`)) {
      return;
    }
    try {
      const r = await api.projects.remove(path);
      const ok = /뺐습니다/.test(r.result);
      toast(r.result, ok ? 'ok' : 'err');
      if (ok) {
        changed('projects');
        return;
      }
    } catch {
      toast('삭제 실패', 'err');
    }
    void load();
  };

  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Branch />
        </span>
        대상 프로젝트
        <span className="n" id="projCount">
          {list?.length ?? 0}
        </span>
        <span className="sp" />
        <button
          type="button"
          className="btn sm"
          id="repoOpenBtn"
          title="토큰이 접근할 수 있는 내 GitHub 저장소 목록에서 체크로 고릅니다"
          onClick={() => setPicking(true)}
        >
          GitHub에서 고르기
        </button>
      </h2>
      <div id="projList" className="chips" style={{ marginBottom: 8 }}>
        {list === null ? null : list.length === 0 ? (
          <div className="md-empty">대상 프로젝트가 없습니다. 아래에서 추가하세요.</div>
        ) : (
          list.map((p) => {
            const err = 'error' in p;
            return (
              <span key={p.path} className={`chip ${err ? 'err' : 'ok'}`} title={err ? p.error : `id ${p.id} · ${p.defaultBranch || ''}`}>
                <span className="dot" />
                {!err && p.webUrl ? (
                  <a href={p.webUrl} target="_blank" rel="noopener" style={{ color: 'inherit', textDecoration: 'none' }}>
                    {p.path}
                  </a>
                ) : (
                  p.path
                )}
                <a
                  className="gear"
                  href={`/settings${projectHash(p.path)}`}
                  title="프로젝트 설정(개발·배포 브랜치·검사 명령)"
                  aria-label={`${p.path} 설정`}
                >
                  <Gear size={12} />
                </a>
                <button type="button" className="x" title="목록에서 빼기" onClick={() => void remove(p.path)}>
                  <X />
                </button>
              </span>
            );
          })
        )}
      </div>
      <div className="toolbar">
        <div className="field has-ico">
          <span className="ico">
            <Plus />
          </span>
          <input
            id="projIn"
            placeholder="추가: owner/repo"
            autoComplete="off"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                void add();
              }
            }}
          />
        </div>
        <button type="button" className="btn" id="projAddBtn" disabled={adding} onClick={() => void add()}>
          추가
        </button>
      </div>
      <div className="hint">
        라벨 <code>ai-fix</code> 스캔과 수동 시작은 이 목록의 프로젝트에서만 됩니다. 변경은 저장 즉시 반영되며 재시작이 필요 없습니다. 빼도
        진행 중인 세션은 끝까지 갑니다. 톱니를 누르면 그 프로젝트의 개발·배포 브랜치와 검사 명령을 정합니다.
      </div>
      <RepoDialog open={picking} onClose={() => setPicking(false)} />
    </section>
  );
}
