import './messenger.css';

import type { MessengerNotify } from '@api/common.ts';
import type { PortEntry } from '@api/platform.ts';
import { useState } from 'react';

import { api } from '../lib/api.ts';
import { useEvery } from '../lib/awake.tsx';
import type { ScreenProps } from '../shell/screen-views.tsx';
import { Bell, Branch, Terminal } from '../ui/icons.tsx';
import { toast } from '../ui/toast.tsx';

/**
 * 메신저 화면: 메신저 연결 상태(`GET /api/platform` 의 messenger 포트), 메신저 알림 유형 켜고 끄기(`/api/messenger-notify`),
 * 메신저 명령 안내. 메신저 구현체를 바꾸는 일은 화면에서 하지 않는다(`.env` 의 `PLATFORM_MESSENGER` + 재시작).
 */
const BADGES: Readonly<Record<string, readonly [string, string]>> = { ok: ['ok', '정상'], warn: ['wait', '주의'], down: ['err', '실패'] };

type Loaded<T> = { readonly state: 'loading' } | { readonly state: 'failed' } | { readonly state: 'ok'; readonly value: T };

export function Messenger(_props: ScreenProps) {
  return (
    <div className="wrap scr-messenger">
      <div className="grid two">
        <div className="col">
          <ConnectionCard />
          <NotifyCard />
        </div>
        <div className="col">
          <CommandsCard />
        </div>
      </div>
    </div>
  );
}

function Skeleton() {
  return (
    <>
      <div className="skel" style={{ margin: '6px 0' }} />
      <div className="skel" style={{ margin: '6px 0', width: '70%' }} />
    </>
  );
}

function ConnectionCard() {
  const [port, setPort] = useState<Loaded<PortEntry | null>>({ state: 'loading' });
  useEvery(async () => {
    try {
      const d = await api.platform();
      setPort({ state: 'ok', value: d.ports.find((p) => p.port === 'messenger') ?? null });
    } catch {
      setPort({ state: 'failed' });
    }
  }, 20_000);
  const x = port.state === 'ok' ? port.value : null;
  const badge = x === null ? null : (BADGES[x.status] ?? (['gray', x.status] as const));
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Branch />
        </span>
        연결 상태
        <span className="sp" />
        <span className="hint" id="msgrSummary">
          {badge?.[1] ?? ''}
        </span>
      </h2>
      <div id="msgrState">
        {port.state === 'loading' ? (
          <Skeleton />
        ) : port.state === 'failed' ? (
          <div className="md-empty">상태 조회 실패</div>
        ) : x === null || badge === null ? (
          <div className="md-empty">메신저 포트 정보가 없습니다.</div>
        ) : (
          <>
            <div className="msgr">
              <div className="r1">
                <span className={`badge ${badge[0]}`}>{badge[1]}</span>
                <b>{x.label}</b>
                <span className="prov" title={x.envKey === null ? x.provider : `${x.envKey}=${x.provider}`}>
                  {x.provider}
                </span>
              </div>
              <div className="sum">{x.summary}</div>
            </div>
            {x.provider === 'none' ? (
              <div className="callout info" style={{ marginTop: 10 }}>
                <span>
                  <b>메신저 없이 사용 중</b> — 알림은 알림함에 남습니다. 메신저를 붙이려면 <code>.env</code> 의{' '}
                  <code>PLATFORM_MESSENGER</code> 를 바꾸고 재시작하세요.
                </span>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function NotifyCard() {
  const [d, setD] = useState<MessengerNotify | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const load = async () => {
    try {
      setD(await api.messengerNotify());
    } catch {
      // 처음 조회가 실패하면 뼈대를 그대로 둔다(옛 화면과 같다). 다음 조회에서 다시
    }
  };
  useEvery(load, 20_000);
  const change = async (key: string, on: boolean) => {
    setSaving(key);
    try {
      const r = await api.setMessengerNotify(key, on);
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch {
      toast('저장 실패', 'err');
    } finally {
      setSaving(null);
    }
    await load();
  };
  const n = d?.kinds.filter((k) => k.on).length ?? 0;
  const count = d === null ? '' : n === d.kinds.length ? '모두 켜짐' : n === 0 ? '모두 꺼짐' : `${n}/${d.kinds.length} 켜짐`;
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Bell />
        </span>
        메신저 알림
        <span className="sp" />
        <span className="hint" id="notifyCount">
          {count}
        </span>
      </h2>
      <div className="hint" style={{ marginBottom: 6 }}>
        플랫폼이 <b>내 자기방</b>으로 보내는 알림을 유형별로 켜고 끕니다. 꺼도 내용은 화면(알림함·각 탭)에 그대로 남습니다. 메신저에서{' '}
        <b>직접 보낸 명령의 답</b>은 알림이 아니라서 항상 보냅니다.
      </div>
      <div id="notifyKinds">
        {d === null ? (
          <>
            <div className="skel" style={{ margin: '12px 2px' }} />
            <div className="skel" style={{ margin: '12px 2px', width: '70%' }} />
          </>
        ) : (
          <>
            {d.connected ? null : (
              <div className="callout info" style={{ marginBottom: 10 }}>
                <span>메신저가 연결돼 있지 않아 지금은 어떤 알림도 보내지 않습니다. 설정은 연결 뒤에 적용됩니다.</span>
              </div>
            )}
            {d.kinds.map((k) => (
              <label key={k.key} className="nrow">
                <span className="nl">
                  <b>{k.label}</b>
                  <span className="hint">{k.hint}</span>
                </span>
                <span className="sw">
                  <input
                    type="checkbox"
                    data-notify={k.key}
                    checked={k.on}
                    disabled={saving === k.key}
                    onChange={(e) => void change(k.key, e.target.checked)}
                  />
                  <i />
                </span>
              </label>
            ))}
          </>
        )}
      </div>
    </section>
  );
}

/** 자기 대화에 보내는 명령(첫 단어로 구분 — 서버 `command/router.ts`). */
const COMMANDS: readonly { readonly codes: readonly string[]; readonly text: string }[] = [
  { codes: ['이슈 스캔'], text: '대상 프로젝트의 열린 이슈를 바로 스캔합니다.' },
  { codes: ['이슈 owner/repo#12'], text: '그 이슈를 큐에 등록합니다. 이슈 URL도 됩니다. 닫힌 이슈 재실행 포함.' },
  { codes: ['이슈 프로젝트 추가|삭제 owner/repo'], text: '대상 프로젝트를 바꿉니다.' },
  { codes: ['이슈 상태', '이슈 중단 [repo#12]'], text: '세션·큐 현황을 보거나 작업 중인 이슈를 멈춥니다.' },
];

function CommandsCard() {
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Terminal />
        </span>
        메신저 명령
        <span className="sp" />
        <span className="hint">내 자기 대화에 보냅니다</span>
      </h2>
      <div className="hint" style={{ marginBottom: 6 }}>
        첫 단어로 구분합니다. 앞에 붙이는 접두어는 없습니다.
      </div>
      {COMMANDS.map((c) => (
        <div key={c.codes.join()} className="crow">
          <div className="ci">
            {c.codes.map((code) => (
              <code key={code}>{code}</code>
            ))}
          </div>
          <span>{c.text}</span>
        </div>
      ))}
      <div className="crow">
        <div className="ci">
          <code>질문 owner/repo: 질문 내용</code>
        </div>
        <span>
          리서치로 접수하고 끝나면 알려 줍니다. <code>질의 …</code> 도 같습니다.
        </span>
      </div>
      <div className="crow">
        <div className="ci">
          <code>작업 작업공간: 요청</code>
          <code>새작업 …</code>
        </div>
        <span>
          등록한 작업 공간에 요청합니다(마지막 대화에 이어서 / 새 대화). 끝나면 답의 앞부분이 옵니다. 작업 공간이 하나면 이름은 생략합니다.
        </span>
      </div>
      <div className="crow">
        <div className="ci">
          <code>작업 상태</code>
          <code>작업 허용</code>
          <code>작업 거부 이유</code>
          <code>작업 중단</code>
        </div>
        <span>
          작업 공간 요청의 진행을 보거나, 「확인 후 실행」의 확인 요청에 답하거나, 멈춥니다. <code>작업</code> 만 보내면 목록·사용법.
        </span>
      </div>
      <div className="crow">
        <div className="ci">
          {['진행', '승인', '중단', 'diff', '상태', '검증', '피드백: …'].map((c) => (
            <code key={c}>{c}</code>
          ))}
        </div>
        <span>
          확인을 기다리는 이슈에 답합니다. 기다리는 이슈가 2건 이상이면 앞에 <code>repo#12</code> 를 붙입니다.
        </span>
      </div>
      <div className="hint" style={{ marginTop: 8 }}>
        그 밖의 입력은 무시합니다. 기다리는 이슈가 없으면 명령 안내를, 있으면 답하는 방법을 단계마다 한 번만 보내 줍니다.
      </div>
    </section>
  );
}
