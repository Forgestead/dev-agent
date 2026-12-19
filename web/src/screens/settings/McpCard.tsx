import type { McpServerList, McpServerView } from '@api/settings.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { Pulse } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';

/**
 * MCP 서버 카드: 사용자 정의 MCP 서버(원격 http·sse / 로컬 stdio) 등록·수정·삭제. 저장 즉시 다음 에이전트 실행부터 반영된다.
 * 비밀값은 `${ENV}` 자리표시자로만 받는다(실제 값은 `.env` — 서버가 검사한다). 저장·삭제하면 연동 카드도 다시 읽는다.
 */
interface Form {
  readonly editing: boolean;
  readonly name: string;
  readonly type: string;
  readonly url: string;
  readonly headers: string;
  readonly command: string;
  readonly args: string;
  readonly tools: string;
  readonly description: string;
  readonly enabled: boolean;
}

const fromServer = (x: McpServerView | null): Form => ({
  editing: x !== null,
  name: x?.name ?? '',
  type: x?.type ?? 'http',
  url: x?.url ?? '',
  headers: x?.headers ?? '',
  command: x?.command ?? '',
  args: x?.args ?? '',
  tools: x?.tools ?? '',
  description: x?.description ?? '',
  enabled: x?.enabled !== false,
});

export function McpCard({ reload, onChanged }: { readonly reload: number; readonly onChanged: () => void }) {
  const [data, setData] = useState<McpServerList | null | 'failed'>(null);
  const [form, setForm] = useState<Form | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const focusNext = useRef<{ readonly current: HTMLElement | null } | null>(null);
  // 폼을 연 직후 같은 흐름에서 초점을 준다(다음 그리기 틀로 미루면 그 사이 시작한 다른 칸의 입력이 이 칸으로 간다 — e2e 실측)
  useLayoutEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    target?.current?.focus();
  });
  const load = useCallback(async () => {
    try {
      setData(await api.mcp.list());
    } catch {
      setData('failed');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, reload]);

  const edit = (x: McpServerView | null) => {
    setForm(fromServer(x));
    focusNext.current = x === null ? nameRef : urlRef;
  };
  const set = <K extends keyof Form>(k: K, v: Form[K]) => form !== null && setForm({ ...form, [k]: v });
  const save = async () => {
    if (form === null) {
      return;
    }
    try {
      const r = await api.mcp.save({
        name: form.name.trim(),
        type: form.type,
        url: form.url,
        headers: form.headers,
        command: form.command,
        args: form.args,
        tools: form.tools,
        description: form.description,
        enabled: form.enabled,
      });
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        setForm(null);
        void load();
        onChanged();
      }
    } catch {
      toast('저장 실패', 'err');
    }
  };
  const remove = async (name: string) => {
    if (!confirm(`MCP 서버 '${name}' 를 삭제할까요?`)) {
      return;
    }
    try {
      const r = await api.mcp.remove(name);
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch {
      toast('삭제 실패', 'err');
    }
    void load();
    onChanged();
  };

  const stdio = form?.type === 'stdio';
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Pulse />
        </span>
        MCP 서버
      </h2>
      <div className="sec" style={{ margin: '2px 0 6px' }}>
        <span>사용자 정의 MCP 서버</span>
        <button type="button" className="btn sm" onClick={() => edit(null)}>
          + 서버 추가
        </button>
      </div>
      <div className="crud" id="mcpCustom">
        {data === null ? (
          <div className="hint">불러오는 중…</div>
        ) : data === 'failed' ? (
          <div className="hint">조회 실패</div>
        ) : data.servers.length === 0 ? (
          <div className="hint">등록된 MCP 서버가 없습니다. + 서버 추가로 올리면 이슈 에이전트와 리서치가 조회 도구로 씁니다.</div>
        ) : (
          data.servers.map((x) => (
            <div key={x.name} className={`it ${x.enabled ? '' : 'off'}`}>
              <div className="r1">
                <span className={`badge ${x.enabled ? 'info' : 'gray'}`}>{x.type}</span>
                <b>{x.name}</b>
                {x.enabled ? null : <span className="badge gray">사용 안 함</span>}
                {x.missingEnv.length ? (
                  <span className="badge err" title=".env 에 값이 없습니다">
                    env 없음: {x.missingEnv.join(', ')}
                  </span>
                ) : null}
                <span style={{ flex: 1 }} />
                <button type="button" className="btn sm" onClick={() => edit(x)}>
                  수정
                </button>
                <button type="button" className="btn sm danger" onClick={() => void remove(x.name)}>
                  삭제
                </button>
              </div>
              {x.description ? <div className="d">{x.description}</div> : null}
              <div className="m">
                {x.type === 'stdio' ? `${x.command ?? ''} ${(x.args ?? '').split(/\n/).join(' ')}` : (x.url ?? '')} · 허용{' '}
                {x.allowedTools.join(', ')}
              </div>
            </div>
          ))
        )}
      </div>
      <div className={`frm${form !== null ? ' open' : ''}`} id="mcpForm">
        <div className="two">
          <div>
            <label className="l" htmlFor="mfName">
              이름 (도구 접두어 mcp__이름__)
            </label>
            <input
              className="in"
              id="mfName"
              ref={nameRef}
              placeholder="jira"
              autoComplete="off"
              disabled={form?.editing === true}
              value={form?.name ?? ''}
              onChange={(e) => set('name', e.target.value)}
            />
          </div>
          <div>
            <label className="l" htmlFor="mfType">
              유형
            </label>
            <select className="in" id="mfType" value={form?.type ?? 'http'} onChange={(e) => set('type', e.target.value)}>
              <option value="http">http (Streamable HTTP)</option>
              <option value="sse">sse</option>
              <option value="stdio">stdio (로컬 프로세스)</option>
            </select>
          </div>
        </div>
        <div id="mfRemote" style={{ display: stdio ? 'none' : undefined }}>
          <label className="l" htmlFor="mfUrl">
            URL
          </label>
          <input
            className="in"
            id="mfUrl"
            ref={urlRef}
            placeholder="http://host:port/mcp"
            autoComplete="off"
            value={form?.url ?? ''}
            onChange={(e) => set('url', e.target.value)}
          />
          <label className="l" htmlFor="mfHeaders" style={{ marginTop: 8, display: 'block' }}>
            헤더 (한 줄에 하나, 비밀값은 ${'{'}ENV_NAME{'}'} — 실제 값은 .env)
          </label>
          <textarea
            className="in"
            id="mfHeaders"
            placeholder={'Authorization: Bearer ${JIRA_MCP_TOKEN}'}
            value={form?.headers ?? ''}
            onChange={(e) => set('headers', e.target.value)}
          />
        </div>
        <div id="mfLocal" style={{ display: stdio ? undefined : 'none' }}>
          <label className="l" htmlFor="mfCommand">
            실행 명령
          </label>
          <input
            className="in"
            id="mfCommand"
            placeholder="cmd"
            autoComplete="off"
            value={form?.command ?? ''}
            onChange={(e) => set('command', e.target.value)}
          />
          <label className="l" htmlFor="mfArgs" style={{ marginTop: 8, display: 'block' }}>
            인자 (한 줄에 하나. Windows 의 npx 는 명령 cmd + /c, npx, …)
          </label>
          <textarea
            className="in"
            id="mfArgs"
            placeholder={'/c\nnpx\n-y\n@scope/some-mcp-server'}
            value={form?.args ?? ''}
            onChange={(e) => set('args', e.target.value)}
          />
        </div>
        <div>
          <label className="l" htmlFor="mfTools">
            허용 도구 (쉼표·줄바꿈 구분. 비우면 서버의 모든 도구 허용 — 변경 도구가 있는 서버는 조회 도구만 적으세요)
          </label>
          <input
            className="in"
            id="mfTools"
            placeholder="get_issue, search_issues"
            autoComplete="off"
            value={form?.tools ?? ''}
            onChange={(e) => set('tools', e.target.value)}
          />
        </div>
        <div>
          <label className="l" htmlFor="mfDesc">
            설명 (모델에게 주는 한 줄 안내)
          </label>
          <input
            className="in"
            id="mfDesc"
            placeholder="Jira 이슈 조회용. 읽기 전용."
            autoComplete="off"
            value={form?.description ?? ''}
            onChange={(e) => set('description', e.target.value)}
          />
        </div>
        <div className="acts">
          <label className="hint" style={{ display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
            <input type="checkbox" id="mfEnabled" checked={form?.enabled ?? true} onChange={(e) => set('enabled', e.target.checked)} /> 사용
          </label>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn sm" onClick={() => setForm(null)}>
            취소
          </button>
          <button type="button" className="btn sm primary" onClick={() => void save()}>
            저장
          </button>
        </div>
      </div>
    </section>
  );
}
