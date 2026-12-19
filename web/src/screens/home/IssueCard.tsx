import type { AgentOverview, IssueSessionView } from '@api/agent.ts';
import { useState } from 'react';

import { api } from '../../lib/api.ts';
import { ago, STATE_NAMES, stateClass } from '../../lib/format.ts';
import { Agent, Arrow, Check, Send, Terminal, Warn, X } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { abortConfirm, replyDelivered } from '../agent/view.ts';
import { concurrencyHint } from './view.ts';

/**
 * 홈의 이슈 에이전트 카드: 진행 중인 세션(단계 점·검토하러 가기·진행/중단·피드백), 수동 시작 입력, 최근 세션.
 * 확인 대기 세션의 「진행」·피드백은 자기방 답과 같은 길(`POST /api/issues-reply`)로 넘긴다.
 */
/** 홈의 점은 일곱 칸 그대로 — PR 단계는 「푸시 · PR」 점에 둔다(긴 스테퍼는 에이전트 화면). */
const ORDER: Readonly<Record<string, number>> = {
  NEW: 0,
  PREPARING: 1,
  ANALYZING: 1,
  READY: 2,
  DESIGN_WAIT: 2,
  FIXING: 3,
  VERIFYING: 4,
  REVIEW_WAIT: 5,
  PUSHING: 6,
  CI_WAIT: 6,
  PR_REVIEWING: 6,
  PR_FIXING: 6,
  MERGE_WAIT: 6,
  MERGING: 6,
  DONE: 7,
};
const STEPS = ['ANALYZING', 'DESIGN_WAIT', 'FIXING', 'VERIFYING', 'REVIEW_WAIT', 'PUSHING', 'DONE'] as const;
const isWait = (s: IssueSessionView) => s.state === 'DESIGN_WAIT' || s.state === 'REVIEW_WAIT' || s.state === 'MERGE_WAIT';
/** 확인 대기 세션의 첫 버튼 글 */
const REVIEW_LABEL: Readonly<Record<string, string>> = {
  DESIGN_WAIT: '설계안 검토하기',
  REVIEW_WAIT: '변경 내용 검토하기',
  MERGE_WAIT: '병합 검토하기',
};

export function IssueCard({ ov, reload }: { readonly ov: AgentOverview | null; readonly reload: () => void }) {
  const [cmd, setCmd] = useState('');
  const later = () => setTimeout(reload, 800);

  const abort = async (id: number | null) => {
    const target = id ?? ov?.activeId ?? null;
    if (target === null) {
      toast('중단할 세션이 없습니다', 'err');
      return;
    }
    // PR 단계의 세션이면 PR·브랜치가 남는다는 것을 확인 글이 말한다
    if (!confirm(abortConfirm(ov?.sessions.find((x) => x.id === target) ?? null))) {
      return;
    }
    try {
      toast((await api.issues.abort(target)).result);
    } catch {
      toast('실행 실패', 'err');
    }
    later();
  };
  const command = async () => {
    const t = cmd.trim();
    if (t === '') {
      return;
    }
    setCmd('');
    if (t === '중단') {
      await abort(null);
      return;
    }
    try {
      toast(((await api.issues.command(t)).result || '').split('\n')[0] ?? '');
    } catch {
      toast('실행 실패', 'err');
    }
    later();
  };

  const sessions = ov?.sessions ?? [];
  const activeIds = ov?.activeIds ?? [];
  const actives = activeIds.map((id) => sessions.find((x) => x.id === id)).filter((x): x is IssueSessionView => x !== undefined);
  const recent = sessions.filter((x) => !activeIds.includes(x.id)).slice(0, 6);
  return (
    <section className="card">
      <h2>
        <span className="ic">
          <Agent />
        </span>
        이슈 에이전트
        <span className="sp" />
        <a className="more" href="/agent">
          대시보드 열기 <Arrow />
        </a>
      </h2>
      <div id="issueActive">
        {ov === null ? null : !ov.enabled ? (
          <div className="callout err">
            <span className="ic">
              <Warn />
            </span>
            <span>이슈 에이전트가 비활성 상태입니다 (ISSUE_ENABLED=false).</span>
          </div>
        ) : actives.length === 0 ? (
          <div className="active">
            <div className="in">
              <div className="ref">
                <span className="badge gray">유휴</span>
                <span>진행 중인 이슈 없음{ov.nextRef ? ` · 다음 대기 ${ov.nextRef}` : ''}</span>
              </div>
              <div className="hint" style={{ marginTop: 8 }}>
                라벨 <code>ai-fix</code> 이슈가 등록되면 자동으로 시작합니다(동시 {ov.concurrency || 1}건). 아래 입력으로 수동 시작도
                됩니다.
              </div>
            </div>
          </div>
        ) : (
          <>
            {actives.map((s) => (
              <ActiveSession key={s.id} s={s} busy={ov.busyIds.includes(s.id)} onAbort={() => void abort(s.id)} onDone={later} />
            ))}
            {actives.length > 1 ? (
              <div className="hint" style={{ marginTop: 6 }}>
                {concurrencyHint(ov)}
              </div>
            ) : null}
          </>
        )}
      </div>
      <div className="toolbar" style={{ marginBottom: 8 }}>
        <div className="field has-ico">
          <span className="ico">
            <Terminal size={16} />
          </span>
          <input
            id="issueCmd"
            placeholder="수동 시작: owner/repo#12 · 이슈 URL · 스캔"
            autoComplete="off"
            value={cmd}
            onChange={(e) => setCmd(e.target.value)}
            onKeyDown={(e) => {
              // 한글 조합 중의 Enter 는 건너뛴다(조합을 끝내는 Enter 와 두 번 온다)
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                void command();
              }
            }}
          />
        </div>
        <button type="button" className="btn" onClick={() => void command()}>
          실행
        </button>
      </div>
      <div className="sec" style={{ margin: '14px 0 6px' }}>
        <span>최근 세션</span>
        <span className="n" id="issueCount">
          {sessions.length}
        </span>
      </div>
      <div id="issueRecent">
        {ov === null || !ov.enabled ? null : recent.length === 0 ? (
          <div className="md-empty">세션 이력이 없습니다.</div>
        ) : (
          recent.map((x) => (
            <a key={x.id} className="sess" href={`/agent#s=${x.id}`}>
              <span className={`badge ${stateClass(x.state)}`}>{STATE_NAMES[x.state] ?? x.state}</span>
              <span className="ref">
                {x.projectPath.split('/').pop()}#{x.issueNumber}
              </span>
              <span className="ttl" title={x.issueTitle ?? ''}>
                {x.issueTitle}
              </span>
              <span className="when">{ago(x.updatedAt)}</span>
            </a>
          ))
        )}
      </div>
    </section>
  );
}

function ActiveSession({
  s,
  busy,
  onAbort,
  onDone,
}: {
  readonly s: IssueSessionView;
  readonly busy: boolean;
  readonly onAbort: () => void;
  readonly onDone: () => void;
}) {
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const waiting = isWait(s);
  const cur = ORDER[s.state] ?? 0;
  const reply = async (text: string | null) => {
    const t = (text ?? note).trim();
    if (t === '' || sending) {
      return;
    }
    if (t === '중단') {
      onAbort();
      return;
    }
    setSending(true); // 연타 방지
    let ok = false;
    try {
      const r = await api.issues.reply(t, s.id);
      ok = replyDelivered(r.result);
      toast(r.result, ok ? 'ok' : 'err');
    } catch {
      toast('전송 실패', 'err');
    }
    if (ok && text === null) {
      setNote('');
    }
    setSending(false);
    onDone();
  };
  return (
    <div className={`active ${waiting ? 'wait' : 'run'}`} data-id={s.id}>
      <div className="in">
        <div className="ref">
          <span className={`badge ${stateClass(s.state)}`}>
            {busy ? '작업 중 · ' : ''}
            {STATE_NAMES[s.state] ?? s.state}
          </span>
          <span>
            {s.projectPath}#{s.issueNumber}
          </span>
          {s.feedbackRounds ? <span style={{ color: 'var(--muted)' }}>피드백 {s.feedbackRounds}</span> : null}
        </div>
        <div className="ttl">{s.issueTitle}</div>
        <div className="dots">
          {STEPS.map((k) => {
            const o = ORDER[k] ?? 0;
            return <i key={k} className={o < cur ? 'd' : o === cur ? (waiting ? 'w' : 'c') : ''} />;
          })}
          <span>{ago(s.updatedAt)}</span>
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <a className="btn primary" href={`/agent#s=${s.id}`}>
            {waiting ? (REVIEW_LABEL[s.state] ?? '검토하기') : '실시간 활동 보기'} <Arrow />
          </a>
          {/* 병합 대기의 「진행」은 병합이 아니다(정한 것 (ak)) — 병합은 SHA 를 확인하는 에이전트 화면의 버튼으로 */}
          {waiting && s.state !== 'MERGE_WAIT' ? (
            <button type="button" className="btn" disabled={busy || sending} onClick={() => void reply('진행')}>
              <Check />
              진행
            </button>
          ) : null}
          <button type="button" className="btn danger" disabled={(busy && waiting) || sending} onClick={onAbort}>
            <X />
            중단
          </button>
        </div>
        {waiting ? (
          <div className="row" style={{ marginTop: 10 }}>
            <div className="field">
              <input
                className="issueReplyIn"
                data-id={s.id}
                placeholder="피드백 문장 (Enter)"
                autoComplete="off"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void reply(null);
                  }
                }}
              />
            </div>
            <button type="button" className="btn" disabled={sending} onClick={() => void reply(null)}>
              <Send />
              보내기
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
