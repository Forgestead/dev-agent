import type { PortEntry, TestResult } from '@api/platform.ts';
import { useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { useEvery } from '../../lib/awake.tsx';
import { ago } from '../../lib/format.ts';
import { Branch } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';

/**
 * 연동 카드: 포트 구현체(메신저·코딩 에이전트)의 상태(`health()` — 호출 없음, 20초마다)와 연결 시험(버튼 — 실제 호출).
 * 구현체 전환은 화면에서 하지 않는다(`.env` 의 `PLATFORM_*` + 재시작).
 */
const BADGES: Readonly<Record<string, readonly [string, string]>> = { ok: ['ok', '정상'], warn: ['wait', '주의'], down: ['err', '실패'] };
/** 부가 정보 중 화면에 보이는 키와 그 이름(넣은 순서대로) */
const DETAIL_NAMES: Readonly<Record<string, string>> = {
  host: '호스트',
  account: '계정',
  userSeq: '사용자',
  model: '모델',
  effort: '노력',
  cli: 'CLI',
  running: '실행 중',
  sections: '섹션',
  lastIngest: '마지막 적재',
  source: '소스',
  models: '단계별 모델',
  mcpServers: 'MCP 서버',
  lastOkAt: '마지막 성공',
  lastElapsedMs: '소요',
  lastErrorAt: '마지막 실패',
};

/** 부가 정보 값의 표시 */
export function detailValue(k: string, v: unknown): string {
  if (k === 'lastOkAt' || k === 'lastErrorAt') {
    return ago(v as string | number);
  }
  if (k === 'lastElapsedMs' && typeof v === 'number') {
    return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v}ms`;
  }
  if (k === 'cli') {
    return String(v).split(/[\\/]/).pop() ?? '';
  }
  if (v === true) {
    return '예';
  }
  if (v === false) {
    return '아니오';
  }
  return String(v);
}

export function PortsCard({ reload }: { readonly reload: number }) {
  const [ports, setPorts] = useState<readonly PortEntry[] | null | 'failed'>(null);
  const [results, setResults] = useState<Readonly<Record<string, TestResult>>>({});
  // 시험 중인 포트(포트마다 따로 — 하나가 먼저 끝나도 다른 버튼을 풀지 않게)
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  const load = async () => {
    try {
      setPorts((await api.platform()).ports);
    } catch {
      setPorts('failed');
    }
  };
  useEvery(load, 20_000);
  // `reload` 가 그린 뒤에 바뀔 때만 다시 읽는다 — 처음 그릴 때는 위의 주기 실행이 이미 읽는다(묶음을 가져온 뒤 처음 그려도 두 번 부르지 않게)
  const seenReload = useRef(reload);
  useEffect(() => {
    if (reload !== seenReload.current) {
      seenReload.current = reload;
      void load();
    }
  }, [reload]);

  const test = async (port: string) => {
    setTesting((prev) => new Set(prev).add(port));
    let r: TestResult;
    try {
      r = await api.platformTest(port);
      toast(`${r.ok ? '연결 정상: ' : '연결 실패: '}${r.message}`, r.ok ? 'ok' : 'err');
    } catch (e) {
      r = { ok: false, message: String(e), elapsedMs: 0 };
      toast('테스트 실패', 'err');
    }
    setResults((prev) => ({ ...prev, [port]: r }));
    setTesting((prev) => {
      const next = new Set(prev);
      next.delete(port);
      return next;
    });
    void load();
  };

  const list = ports !== null && ports !== 'failed' ? ports : [];
  const bad = list.filter((x) => x.status !== 'ok').length;
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Branch />
        </span>
        연동
        <span className="sp" />
        <span className="hint" id="platSummary">
          {ports === null || ports === 'failed' ? '' : bad ? `${list.length - bad}/${list.length} 정상` : `${list.length}개 모두 정상`}
        </span>
      </h2>
      <div id="platPorts">
        {ports === null ? (
          <>
            <div className="skel" style={{ margin: '6px 0' }} />
            <div className="skel" style={{ margin: '6px 0', width: '70%' }} />
          </>
        ) : ports === 'failed' ? (
          <div className="md-empty">상태 조회 실패</div>
        ) : (
          list.map((x) => {
            const b = BADGES[x.status] ?? (['gray', x.status] as const);
            const det = Object.entries(x.details ?? {}).filter(([k]) => DETAIL_NAMES[k] !== undefined);
            const r = results[x.port];
            return (
              <div key={x.port} className="plat">
                <div className="r1">
                  <span className={`badge ${b[0]}`}>{b[1]}</span>
                  <b>{x.label}</b>
                  <span className="prov" title={x.envKey === null ? x.provider : `${x.envKey}=${x.provider}`}>
                    {x.provider}
                  </span>
                  <span className="sp" style={{ flex: 1 }} />
                  <button
                    type="button"
                    className="btn sm"
                    id={`platBtn-${x.port}`}
                    title={x.testHint}
                    disabled={testing.has(x.port)}
                    onClick={() => void test(x.port)}
                  >
                    {testing.has(x.port) ? '확인 중…' : '테스트'}
                  </button>
                </div>
                <div className="sum" title={x.role}>
                  {x.summary} <span style={{ color: 'var(--muted)' }}>· {x.role}</span>
                </div>
                {det.length ? (
                  <div className="det">
                    {det.map(([k, v]) => (
                      <span key={k}>
                        <b>{DETAIL_NAMES[k]}</b> {detailValue(k, v)}
                      </span>
                    ))}
                  </div>
                ) : null}
                {r ? (
                  <div className={`res ${r.ok ? 'ok' : 'err'}`}>
                    {r.ok ? '✓' : '✖'} {r.message} · {r.elapsedMs}ms
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      <div className="hint" style={{ marginTop: 8 }}>
        메신저와 LLM 은 포트(인터페이스) 뒤의 구현체로 연결됩니다. 구현체 전환은 <code>.env</code> 의 <code>PLATFORM_*</code> 값을 바꾸고
        재시작합니다. 테스트 버튼은 실제 호출로 연결을 확인합니다.
      </div>
    </section>
  );
}
