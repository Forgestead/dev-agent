import type { SystemStatus } from '@api/common.ts';
import type { DoctorReport } from '@api/settings.ts';
import { type ChangeEvent, useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { changed } from '../../lib/changes.ts';
import { Pulse } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { BUNDLE_MAX_BYTES, BUNDLE_MAX_SHOWN, countsOf, parseBundle, stdioOf, visible } from './bundle.ts';

/**
 * 시스템 카드: 실행 정보 · 설치 점검 · 구성 묶음 내보내기/가져오기 · 재시작. 상태는 처음에 한 번, 설치 점검은 처음과 「다시 점검」 때만
 * (서버가 60초 기억한다 — 외부 프로세스·네트워크를 부른다).
 */
const RUN_MODE: Readonly<Record<string, string>> = { systemd: '서비스(systemd)', direct: '직접 실행' };
const DOC_BADGE: Readonly<Record<string, readonly [string, string]>> = {
  ok: ['ok', '정상'],
  warn: ['wait', '주의'],
  fail: ['err', '필요'],
  off: ['gray', '끔'],
};

export function upFmt(sec: number): string {
  return sec < 3600 ? `${Math.floor(sec / 60)}분` : sec < 86400 ? `${Math.floor(sec / 3600)}시간` : `${Math.floor(sec / 86400)}일`;
}

export function SystemCard({ onImported }: { readonly onImported: () => void }) {
  const [st, setSt] = useState<SystemStatus | null>(null);
  const [doc, setDoc] = useState<DoctorReport | null | 'failed'>(null);
  const [checking, setChecking] = useState(false);
  const [bundle, setBundle] = useState<Record<string, unknown> | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const loadDoctor = async (refresh: boolean) => {
    setChecking(true);
    let d: DoctorReport | null = null;
    try {
      d = await api.doctor(refresh);
    } catch {
      d = null;
    }
    setChecking(false);
    setDoc(d ?? 'failed');
    if (refresh && d !== null) {
      toast('설치 점검 완료', d.fail ? 'err' : 'ok');
    }
  };
  useEffect(() => {
    api.status().then(setSt, () => {});
    void loadDoctor(false);
  }, []);

  const restart = async () => {
    let s: SystemStatus;
    try {
      s = await api.status();
    } catch {
      return;
    }
    let force = false;
    if (s.busy) {
      if (!confirm(`작업 중인 세션이 ${s.busy}건 있습니다. 지금 재시작하면 그 작업은 실패 처리됩니다. 그래도 재시작할까요?`)) {
        return;
      }
      force = true;
    } else if (!confirm('Dev Agent 를 재시작할까요? 10초쯤 걸립니다.')) {
      return;
    }
    let r;
    try {
      r = await api.restart(force);
    } catch {
      toast('요청 실패', 'err');
      return;
    }
    toast(r.result, r.ok ? 'ok' : 'err');
    if (!r.ok) {
      return;
    }
    const t0 = Date.now();
    const wait = setInterval(async () => {
      try {
        const x = await api.status();
        if (x.uptimeSec < 60 && Date.now() - t0 > 3000) {
          clearInterval(wait);
          location.reload();
        }
      } catch {
        // 내려가 있는 동안
      }
      if (Date.now() - t0 > 120_000) {
        clearInterval(wait);
        toast('다시 연결되지 않습니다. 로그를 확인하세요.', 'err');
      }
    }, 1500);
  };

  const pick = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f === undefined) {
      return;
    }
    if (f.size > BUNDLE_MAX_BYTES) {
      toast(`파일이 너무 큽니다 (최대 ${BUNDLE_MAX_BYTES / 1024 / 1024}MB)`, 'err');
      return;
    }
    const parsed = parseBundle(await f.text());
    if (!parsed.ok) {
      toast(parsed.reason, 'err');
      return;
    }
    setBundle(parsed.json);
  };

  const summary =
    doc === null || doc === 'failed'
      ? ''
      : doc.fail
        ? `필요 ${doc.fail}건${doc.warn ? ` · 주의 ${doc.warn}건` : ''}`
        : doc.warn
          ? `주의 ${doc.warn}건`
          : '모두 정상';
  const home = st?.home ?? '';
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Pulse />
        </span>
        시스템
        <span className="sp" />
        <span className="hint" id="sysSummary">
          {summary}
        </span>
      </h2>
      <div className="det-line" id="sysInfo">
        {st === null ? (
          <div className="skel" style={{ width: '70%' }} />
        ) : (
          <>
            <span>
              <b>버전</b>
              {st.version}
            </span>
            <span>
              <b>실행</b>
              {RUN_MODE[st.runMode] ?? st.runMode}
            </span>
            <span>
              <b>OS</b>
              {st.os}
            </span>
            <span>
              <b>DB</b>
              {st.db === 'embedded' ? '내장' : '외부'}
            </span>
            <span>
              <b>가동</b>
              {upFmt(st.uptimeSec)}
            </span>
            <span title={home}>
              <b>홈</b>
              {home.length > 34 ? `…${home.slice(-33)}` : home}
            </span>
          </>
        )}
      </div>
      <div className="sec" style={{ margin: '12px 0 2px' }}>
        <span>설치 점검</span>
        <button type="button" className="btn sm" id="doctorBtn" disabled={checking} onClick={() => void loadDoctor(true)}>
          {checking ? '점검 중…' : '다시 점검'}
        </button>
      </div>
      <div id="doctorList">
        {doc === null ? (
          <>
            <div className="skel" style={{ margin: '6px 0' }} />
            <div className="skel" style={{ margin: '6px 0', width: '60%' }} />
          </>
        ) : doc === 'failed' ? (
          <div className="md-empty">점검 실패</div>
        ) : (
          doc.checks.map((c) => {
            const b = DOC_BADGE[c.status] ?? (['gray', c.status] as const);
            // 정상·끔 항목은 한 줄로 접고, 손봐야 할 항목만 설명과 고치는 방법을 펼친다
            return c.hint ? (
              <div key={c.key} className="doc">
                <div className="r1">
                  <span className={`badge ${b[0]}`}>{b[1]}</span>
                  <b>{c.name}</b>
                </div>
                <div className="d">{c.detail}</div>
                <div className="h">→ {c.hint}</div>
              </div>
            ) : (
              <div key={c.key} className="doc">
                <div className="r1">
                  <span className={`badge ${b[0]}`}>{b[1]}</span>
                  <b>{c.name}</b>
                  <span className="dd" title={c.detail}>
                    {c.detail}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>
      <div className="hint" id="envHint" style={{ marginTop: 8 }}>
        {doc !== null && doc !== 'failed' ? (
          <>
            설정 파일: <code>{doc.envFile}</code> — 고친 뒤 재시작하면 반영됩니다. 계정·토큰은 화면에서 다루지 않습니다.
          </>
        ) : null}
      </div>
      <div className="sec" style={{ margin: '14px 0 6px' }}>
        <span>구성 묶음</span>
      </div>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <a className="btn sm" href="/api/bundle/export" download>
          내보내기
        </a>
        <button type="button" className="btn sm" onClick={() => file.current?.click()}>
          가져오기
        </button>
        <input
          type="file"
          id="bundleFile"
          ref={file}
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={(e) => void pick(e)}
        />
        <span style={{ flex: 1 }} />
        {st?.supervised === true ? (
          <button
            type="button"
            className="btn sm"
            id="sysRestartBtn"
            title={st.busy ? `작업 중인 세션 ${st.busy}건 — 끝난 뒤 재시작하세요` : '.env 를 고쳤거나 새 버전을 올렸을 때'}
            onClick={() => void restart()}
          >
            재시작
          </button>
        ) : null}
      </div>
      <div className="hint" style={{ marginTop: 8 }}>
        구성 묶음은 스킬 · 사용자 정의 MCP 서버 · 루틴 · 에이전트 설정 · 대상 프로젝트를 JSON 한 파일로 옮깁니다. 계정·토큰(
        <code>.env</code>)은 들어가지 않습니다. 가져오기는 같은 이름을 덮어쓰고 지우지는 않습니다.
      </div>
      <BundleDialog
        bundle={bundle}
        onClose={() => setBundle(null)}
        onImported={() => {
          changed('projects');
          onImported();
        }}
      />
    </section>
  );
}

/** 구성 묶음 가져오기 확인 창: 개수, 실행 명령(stdio MCP) 목록과 경고, 실행을 허용한다는 확인. */
function BundleDialog({
  bundle,
  onClose,
  onImported,
}: {
  readonly bundle: Record<string, unknown> | null;
  readonly onClose: () => void;
  readonly onImported: () => void;
}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [ack, setAck] = useState(false);
  useEffect(() => {
    const d = dlg.current;
    if (d === null) {
      return;
    }
    if (bundle !== null && !d.open) {
      setAck(false);
      d.showModal();
    } else if (bundle === null && d.open) {
      d.close();
    }
  }, [bundle]);
  const stdio = bundle === null ? [] : stdioOf(bundle);
  const commit = async () => {
    const json = bundle;
    if (json === null || (stdio.length > 0 && !ack)) {
      return;
    }
    onClose();
    let r;
    try {
      r = await api.importBundle(json);
    } catch (e) {
      toast(
        e instanceof Error && /HTTP/.test(e.message) ? `서버 응답을 읽지 못했습니다 (${e.message.split('— ')[1] ?? ''})` : '가져오기 실패',
        'err',
      );
      return;
    }
    toast(r.result + (r.errors?.length ? ` — ${r.errors[0]}` : ''), r.ok ? 'ok' : 'err');
    // 일부가 거부돼도(ok=false) 나머지는 이미 들어갔다 — 카드를 다시 읽는다(옛 모델 값을 그대로 두면 「저장」이 가져온 설정을 덮는다)
    onImported();
  };
  return (
    <dialog className="bundle-confirm" id="bundleDlg" aria-labelledby="bcTitle" ref={dlg} onClose={onClose}>
      <div className="bc-head">
        <h3 id="bcTitle">구성 묶음을 가져올까요?</h3>
        <div className="hint" id="bcCount">
          {bundle === null ? '' : countsOf(bundle)}
        </div>
      </div>
      <div className="bc-body">
        <div className="callout warn" id="bcWarn" hidden={stdio.length === 0}>
          <span>
            이 명령은 다음 에이전트 실행 때 이 서버 계정 권한으로 실행됩니다. 직접 만들었거나 믿을 수 있는 묶음일 때만 가져오세요.
          </span>
        </div>
        <div className="bc-list" id="bcStdio" hidden={stdio.length === 0}>
          {stdio.slice(0, BUNDLE_MAX_SHOWN).map((s, i) => (
            // 글은 전부 글자로 넣는다(묶음 안의 HTML 이 그려지지 않게)
            <div key={i} className="bc-it">
              <div className="bc-nm">{visible(s.name) || '(이름 없음)'}</div>
              <pre className="bc-cmd">{visible([s.command, ...s.args].join('\n'))}</pre>
            </div>
          ))}
          {stdio.length > BUNDLE_MAX_SHOWN ? (
            <div className="bc-nm">외 {stdio.length - BUNDLE_MAX_SHOWN}개 (모두 실행 명령으로 등록됩니다)</div>
          ) : null}
        </div>
        <div className="hint">같은 이름은 덮어쓰고 지우지는 않습니다.</div>
      </div>
      <div className="bc-foot">
        <label className="bc-ack" id="bcAckRow" hidden={stdio.length === 0}>
          <input type="checkbox" id="bcAck" checked={ack} onChange={(e) => setAck(e.target.checked)} /> 위 명령을 확인했고 실행을 허용합니다
        </label>
        <div className="bc-btns">
          <button type="button" className="btn" onClick={onClose}>
            취소
          </button>
          <button type="button" className="btn primary" id="bcOk" disabled={stdio.length > 0 && !ack} onClick={() => void commit()}>
            가져오기
          </button>
        </div>
      </div>
    </dialog>
  );
}
