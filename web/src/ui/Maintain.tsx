import type { IssueEventView } from '@api/common.ts';
import type { MaintainStatus, MaintainThread, MaintainTurnView } from '@api/maintain.ts';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, errorText } from '../lib/api.ts';
import { useEvery, useNow } from '../lib/awake.tsx';
import { ago, dur, fmt } from '../lib/format.ts';
import { mdLite } from '../lib/md-lite.ts';
import { notices } from '../lib/notices.ts';
import { KEYS, readText, writeText } from '../lib/storage.ts';
import { Branch, Plus, Refresh, Send, Tool, X } from './icons.tsx';
import { maintainDialog, useMaintain } from './maintain-store.ts';

/**
 * 플랫폼 관리 창: 플랫폼 소스 저장소에서 도는 Claude 세션과의 대화(버그 확인·수정·빌드·커밋·스킬 등록).
 * 푸시와 재시작은 세션이 아니라 창 아래 버튼이 한다. 창이 열려 있는 동안만 조회한다(진행 중 2초, 저장소 상태 10초) —
 * 실시간 이벤트(SSE)를 쓰지 않는다 — 브라우저 탭마다 연결을 하나 더 열면 호스트당 연결 수 제한(6)에 닿는다.
 * 창이 떠 있으면 토스트가 가려지므로 안내는 창 안의 한 줄(`.mnote`)로 보인다(알림함에도 남는다).
 */
const STATE_NAMES: Readonly<Record<string, string>> = { DONE: '완료', FAILED: '실패', ABORTED: '중단됨' };
const HINTS = [
  '최근 로그에서 오류를 찾아 원인을 알려 줘',
  '지금 저장소에 남아 있는 변경을 요약해 줘',
  '테스트와 빌드가 통과하는지 확인해 줘',
];
const MAX_EVENTS = 300;
const TICK_MS = 2000;

const isLive = (t: MaintainTurnView | undefined) => t !== undefined && (t.state === 'NEW' || t.state === 'RUNNING');
const cut = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 42 ? `${t.slice(0, 42)}…` : t;
};

interface Note {
  readonly m: string;
  readonly k: string;
}

interface Conversation {
  readonly thread: number | null;
  readonly turns: readonly MaintainTurnView[];
  readonly events: readonly IssueEventView[];
  readonly lastEv: number;
  readonly liveId: number;
  readonly running: MaintainThread['running'] | null;
}

const EMPTY: Conversation = { thread: null, turns: [], events: [], lastEv: 0, liveId: 0, running: null };

/** 대화 상세를 받아 앞 상태에 합친다(증분이면 새 이벤트만 더한다). */
export function mergeThread(prev: Conversation, d: MaintainThread, inc: boolean): Conversation {
  let events = !inc || d.liveId !== prev.liveId ? [] : [...prev.events];
  let lastEv = inc ? prev.lastEv : 0;
  for (const e of d.events) {
    if (!inc || e.id > lastEv) {
      events.push(e);
      lastEv = Math.max(lastEv, e.id);
    }
  }
  if (events.length > MAX_EVENTS) {
    events = events.slice(-MAX_EVENTS);
  }
  return { thread: prev.thread, turns: d.turns, events, lastEv, liveId: d.liveId, running: d.running ?? null };
}

export function Maintain() {
  const { open, info } = useMaintain();
  const dlg = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const downOn = useRef<EventTarget | null>(null);
  const [conv, setConv] = useState<Conversation>(EMPTY);
  const convRef = useRef(conv);
  convRef.current = conv;
  const [status, setStatus] = useState<MaintainStatus | null>(null);
  const [note, setNoteState] = useState<Note | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [model, setModel] = useState(() => readText(KEYS.maintModel) ?? '');
  const tick = useRef(0);
  const live = isLive(conv.turns.at(-1));
  const now = useNow(1000, open && live);

  const setNote = useCallback((m: string | null, k = '') => {
    clearTimeout(noteTimer.current);
    setNoteState(m === null ? null : { m, k });
    if (m !== null) {
      noteTimer.current = setTimeout(() => setNoteState(null), k === 'err' ? 15000 : 7000);
      notices.add(m, k);
    }
  }, []);

  const stickToBottom = () => {
    const b = body.current;
    if (b !== null) {
      requestAnimationFrame(() => {
        b.scrollTop = b.scrollHeight;
      });
    }
  };

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api.maintain.status());
    } catch {
      // 다음 조회에서 다시
    }
  }, []);

  const loadThread = useCallback(
    async (inc: boolean) => {
      const id = convRef.current.thread;
      if (id === null) {
        return;
      }
      let d: MaintainThread | null;
      try {
        d = await api.maintain.thread(id, inc ? convRef.current.lastEv : 0);
      } catch {
        return;
      }
      if (d === null || convRef.current.thread !== id) {
        return; // 그 사이 다른 대화로 옮겼다
      }
      const wasLive = isLive(convRef.current.turns.at(-1));
      const next = mergeThread(convRef.current, d, inc);
      convRef.current = next;
      setConv(next);
      if (wasLive && !isLive(next.turns.at(-1))) {
        // 방금 끝났다: 저장소 상태·버튼 갱신
        void loadStatus();
        void maintainDialog.refresh();
      }
    },
    [loadStatus],
  );

  const select = useCallback(
    (id: number | null) => {
      const next = { ...EMPTY, thread: id };
      convRef.current = next;
      setConv(next);
      writeText(KEYS.maintThread, id === null ? null : String(id));
      if (id !== null) {
        void loadThread(false).then(stickToBottom);
      }
    },
    [loadThread],
  );

  // 열기: 실행 중인 대화(없으면 마지막으로 본 대화)를 고르고 저장소 상태를 읽는다
  useEffect(() => {
    const d = dlg.current;
    if (!open || d === null || d.open) {
      return;
    }
    d.showModal();
    tick.current = 0;
    void (async () => {
      const fresh = (await maintainDialog.refresh()) ?? info;
      const threads = fresh?.enabled === true ? fresh.threads : [];
      const want = (fresh?.enabled === true ? fresh.runningThread : null) ?? (Number(readText(KEYS.maintThread)) || null);
      select(threads.some((t) => t.id === want) ? want : null);
      void loadStatus();
    })();
    input.current?.focus();
  }, [open, info, select, loadStatus]);

  useEffect(() => {
    if (!open && dlg.current?.open === true) {
      dlg.current.close();
    }
  }, [open]);

  // 열려 있는 동안: 진행 중이면 2초마다 활동 로그, 10초마다 저장소 상태(끝났으면 대화 목록도)
  useEvery(
    () => {
      tick.current++;
      if (isLive(convRef.current.turns.at(-1))) {
        void loadThread(true);
      }
      if (tick.current % 5 === 0) {
        void loadStatus();
        if (!isLive(convRef.current.turns.at(-1))) {
          void maintainDialog.refresh();
        }
      }
    },
    TICK_MS,
    open,
  );

  // 새 내용이 오면 맨 아래를 보고 있던 경우에만 따라 내려간다
  const wasAtBottom = useRef(true);
  const onScroll = () => {
    const b = body.current;
    if (b !== null) {
      wasAtBottom.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80;
    }
  };
  useEffect(() => {
    if (wasAtBottom.current) {
      stickToBottom();
    }
  }, [conv]);

  const send = async () => {
    const q = input.current?.value.trim() ?? '';
    if (q === '' || sending) {
      return;
    }
    if (live) {
      setNote('앞선 요청을 처리하는 중입니다. 끝난 뒤(또는 중단한 뒤) 보내세요.', 'warn');
      return;
    }
    setSending(true);
    try {
      const r = await api.maintain.submit(q, conv.thread, model);
      if (!r.ok) {
        setNote(r.result || '요청을 접수하지 못했습니다.', 'err');
        return;
      }
      if (input.current !== null) {
        input.current.value = '';
      }
      setNote(null);
      const next = { ...EMPTY, thread: r.threadId };
      convRef.current = next;
      setConv(next);
      writeText(KEYS.maintThread, String(r.threadId));
      await loadThread(false);
      stickToBottom();
      void maintainDialog.refresh();
    } catch (e) {
      setNote(`요청을 보내지 못했습니다: ${errorText(e)}`, 'err');
    } finally {
      setSending(false);
    }
  };

  const abort = async (id: number) => {
    if (!confirm('진행 중인 작업을 중단할까요?\n그때까지 고친 내용은 저장소에 그대로 남습니다.')) {
      return;
    }
    try {
      const r = await api.maintain.abort(id);
      setNote(r.result, r.ok ? '' : 'err');
    } catch {
      setNote('중단 요청 실패', 'err');
    }
    void loadThread(true);
  };

  const s = status?.enabled === true ? status : null;

  const push = async () => {
    const st = s ?? { branch: '', ahead: 0, unpushed: [] };
    const list = st.unpushed ?? [];
    if (
      !confirm(
        `${st.branch} 브랜치${st.ahead ? `의 커밋 ${st.ahead}건` : ''}을 origin 에 올릴까요?${list.length ? `\n\n${list.join('\n')}` : ''}`,
      )
    ) {
      return;
    }
    setNote('올리는 중…');
    try {
      const r = await api.maintain.push();
      setNote(r.result, r.ok ? 'ok' : 'err');
    } catch {
      setNote('푸시 요청 실패', 'err');
    }
    void loadStatus();
  };

  const restart = async () => {
    if (!confirm('새로 빌드된 버전으로 플랫폼을 재시작할까요?\n10초쯤 화면이 끊겼다가 자동으로 다시 열립니다.')) {
      return;
    }
    let r;
    try {
      r = await api.restart();
    } catch {
      setNote('재시작 요청 실패', 'err');
      return;
    }
    if (!r.ok) {
      setNote(r.result, 'err');
      return;
    }
    setNote('재시작하는 중… 다시 연결되면 화면을 새로 엽니다.');
    let down = false;
    for (let i = 0; i < 80; i++) {
      await new Promise((ok) => setTimeout(ok, 1500));
      try {
        const st = await api.status();
        if (down || st.uptimeSec < 40) {
          writeText(KEYS.maintReopen, '1', 'session');
          location.reload();
          return;
        }
      } catch {
        down = true;
      }
    }
    setNote('2분이 지나도 다시 연결되지 않습니다. logs/dev-agent.log 를 확인하세요.', 'err');
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const threads = info?.enabled === true ? info.threads : [];
  const models = info?.enabled === true ? info.models : [];
  const defaultModel = info?.enabled === true ? info.defaultModel : '';
  const busy = live || s?.busy === true;
  const shownModel = models.includes(model) ? model : '';
  const log = useMemo(() => conv.events.filter((e) => e.kind !== 'STATE').slice(-10), [conv.events]);

  return (
    <dialog
      id="maintDlg"
      className="maint"
      ref={dlg}
      onClose={() => maintainDialog.close()}
      onMouseDown={(e) => {
        downOn.current = e.target;
      }}
      onClick={(e) => {
        // 바깥(배경)을 눌렀을 때만 닫는다 — 안에서 글을 끌어 선택하다 밖에서 놓은 경우는 제외
        if (e.target === dlg.current && downOn.current === dlg.current) {
          dlg.current.close();
        }
      }}
    >
      <div className="mhead">
        <span className="mic">
          <Tool />
        </span>
        <b>플랫폼 관리</b>
        <select
          className="in"
          id="mtThread"
          title="대화 선택"
          value={String(conv.thread ?? '')}
          onChange={(e) => select(Number(e.target.value) || null)}
        >
          <option value="">새 대화</option>
          {threads.map((t) => (
            <option key={t.id} value={String(t.id)}>
              {t.state === 'RUNNING' || t.state === 'NEW' ? '● ' : ''}
              {cut(t.title)} · {ago(t.updatedAt)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn sm"
          id="mtNew"
          title="새 대화(새 Claude 세션)"
          onClick={() => {
            select(null);
            input.current?.focus();
          }}
        >
          <Plus />새 대화
        </button>
        <span className="sp" />
        <select
          className="in"
          id="mtModel"
          title="이 요청에 쓸 모델"
          value={shownModel}
          onChange={(e) => {
            setModel(e.target.value);
            writeText(KEYS.maintModel, e.target.value || null);
          }}
        >
          <option value="">기본 ({defaultModel})</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="icon-btn"
          id="mtClose"
          title="닫기 (Esc) — 닫아도 작업은 계속됩니다"
          onClick={() => dlg.current?.close()}
        >
          <X />
        </button>
      </div>
      <div className="mbody" id="mtBody" ref={body} onScroll={onScroll}>
        {conv.turns.length === 0 ? (
          <div className="mempty">
            <div className="mic">
              <Tool />
            </div>
            <b>플랫폼 관리</b>
            <div>
              이 플랫폼의 소스 저장소에서 Claude 세션이 버그를 확인·수정하고, 테스트·빌드·커밋과 스킬 등록까지 처리합니다.
              <br />
              푸시와 재시작은 세션이 하지 않습니다 — 끝나면 아래에 나타나는 <b>푸시</b> · <b>재시작 적용</b> 버튼으로 직접 반영하세요.
            </div>
            <div className="mhints">
              {HINTS.map((h) => (
                <button
                  type="button"
                  key={h}
                  className="chip"
                  onClick={() => {
                    if (input.current !== null) {
                      input.current.value = h;
                      input.current.focus();
                    }
                  }}
                >
                  {h}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {conv.turns.map((t) => (
          <TurnView key={t.id} turn={t} log={log} running={conv.running} now={now} onAbort={abort} />
        ))}
      </div>
      <div className={`mnote ${note?.k ?? ''}`} id="mtNote">
        {note?.m ?? ''}
      </div>
      <div className="mstat" id="mtStat">
        <RepoLine status={status} />
        <span className="sp" />
        {s !== null && ((s.ahead ?? 0) > 0 || (s.branch && !s.upstream && !s.error)) ? (
          <button
            type="button"
            className="btn sm"
            id="mtPush"
            disabled={busy}
            title={busy ? '작업이 끝난 뒤에 누를 수 있습니다' : undefined}
            onClick={() => void push()}
          >
            푸시{s.ahead ? ` ${s.ahead}건` : ''}
          </button>
        ) : null}
        {s?.restartNeeded === true ? (
          <button
            type="button"
            className="btn sm primary"
            id="mtRestart"
            disabled={busy}
            title={busy ? '작업이 끝난 뒤에 누를 수 있습니다' : '프로그램이 바뀌었습니다 — 재시작해야 반영됩니다'}
            onClick={() => void restart()}
          >
            <Refresh />
            재시작 적용
          </button>
        ) : null}
      </div>
      <div className="minput">
        <textarea
          className="in"
          id="mtInput"
          rows={2}
          ref={input}
          onKeyDown={onKey}
          placeholder="플랫폼에 대해 물어보거나 고칠 것을 적으세요. 예) 리서치 탭에서 후속 질문이 안 보내져 — 원인 찾아서 고쳐 줘   (Enter 전송 · Shift+Enter 줄바꿈)"
        />
        <button
          type="button"
          className="btn primary"
          id="mtSend"
          title="보내기 (Enter)"
          disabled={live || sending}
          onClick={() => void send()}
        >
          <Send />
        </button>
      </div>
    </dialog>
  );
}

function TurnView({
  turn: t,
  log,
  running,
  now,
  onAbort,
}: {
  readonly turn: MaintainTurnView;
  readonly log: readonly IssueEventView[];
  readonly running: MaintainThread['running'] | null;
  readonly now: number;
  readonly onAbort: (id: number) => void;
}) {
  const answer = useMemo(() => (t.answerMd ? mdLite(t.answerMd) : ''), [t.answerMd]);
  const question = (
    <div className="mq">
      <div className="bub">{t.question}</div>
    </div>
  );
  if (isLive(t)) {
    const since = t.startedAt ? dur(now - new Date(t.startedAt).getTime()) : '';
    return (
      <>
        {question}
        <div className="ma live">
          <div className="mlh">
            <span className="mspin" />
            <b>{t.state === 'NEW' ? '시작하는 중…' : '작업 중'}</b>
            <span className="mm">
              {since}
              {running ? ` · ${running.model}` : ''}
            </span>
            <span className="sp" />
            <button type="button" className="btn sm danger" onClick={() => onAbort(t.id)}>
              중단
            </button>
          </div>
          <div className="mlog">
            {log.map((e) => (
              <div key={e.id} className={e.kind === 'ERROR' ? 'e' : e.kind === 'TEXT' ? 't' : ''}>
                {e.kind === 'TOOL' ? '▸ ' : ''}
                {e.message ?? ''}
              </div>
            ))}
          </div>
        </div>
      </>
    );
  }
  const bad = t.state !== 'DONE';
  return (
    <>
      {question}
      <div className={`ma ${bad ? 'bad' : ''}`}>
        {answer !== '' ? <div className="md" dangerouslySetInnerHTML={{ __html: answer }} /> : null}
        {t.lastError ? <div className="merr">{t.lastError}</div> : null}
        <div className="mmeta">
          {bad ? (
            <>
              <span className={`badge ${t.state === 'ABORTED' ? 'wait' : 'err'}`}>{STATE_NAMES[t.state] ?? t.state}</span>{' '}
            </>
          ) : null}
          {t.turns ? `${t.turns}턴 · ` : ''}
          {t.elapsedMs ? `${dur(t.elapsedMs)} · ` : ''}
          {fmt(t.finishedAt ?? t.createdAt)}
        </div>
      </div>
    </>
  );
}

function RepoLine({ status }: { readonly status: MaintainStatus | null }) {
  if (status === null || !status.enabled) {
    return <span className="mrepo">저장소 상태 확인 중…</span>;
  }
  const s = status;
  if (s.error) {
    return <span className="mrepo err">저장소 상태를 읽지 못했습니다: {s.error}</span>;
  }
  if (s.branch === undefined) {
    return <span className="mrepo">저장소 상태 확인 중…</span>;
  }
  const files = s.files ?? [];
  const unpushed = s.unpushed ?? [];
  const tip =
    (s.head ? `최근 커밋: ${s.head}\n` : '') +
    (unpushed.length ? `\n올리지 않은 커밋\n${unpushed.join('\n')}\n` : '') +
    (files.length ? `\n변경 파일\n${files.join('\n')}${(s.dirty ?? 0) > files.length ? '\n…' : ''}` : '');
  return (
    <span className="mrepo" title={tip}>
      <Branch />
      <b>{s.branch}</b>
      {s.dirty ? ` · 변경 ${s.dirty}개` : ''}
      {s.ahead ? ` · 올리지 않은 커밋 ${s.ahead}건` : ''}
      {s.behind ? ` · 원격보다 ${s.behind}건 뒤` : ''}
      {!s.dirty && !s.ahead ? ' · 변경 없음' : ''}
    </span>
  );
}
