import type { IssueEventView } from '@api/common.ts';
import type { WorkspaceThread, WorkspaceTurnView } from '@api/workspace.ts';
import { memo, useMemo } from 'react';

import { useNow } from '../../lib/awake.tsx';
import { dur, fmt } from '../../lib/format.ts';
import { mdLite } from '../../lib/md-lite.ts';
import { changedFiles, liveLog, STATE_KO } from './view.ts';

/**
 * 대화의 차례(요청 말풍선 + 답). 진행 중이면 걸린 시간·모델·중단 버튼·활동 로그 마지막 줄들, 끝났으면 답변(작은 마크다운 `mdLite` —
 * 모든 글을 먼저 이스케이프한다)·오류·바뀐 파일·메타. 바뀐 파일 칩과 되돌리기 버튼은 경로·차례를 `data-*` 에 싣고 대화 영역의
 * 위임 클릭이 받는다(`data-open`·`data-turn`·`data-revert`).
 */
export interface TurnActions {
  readonly onAbort: (id: number) => void;
  readonly onCopy: (t: WorkspaceTurnView) => void;
  readonly onRegister: (t: WorkspaceTurnView) => void;
}

export const LiveTurn = memo(function LiveTurn({
  t,
  events,
  running,
  aborting,
  actions,
}: {
  readonly t: WorkspaceTurnView;
  readonly events: readonly IssueEventView[];
  readonly running: NonNullable<WorkspaceThread['running']> | null;
  readonly aborting: boolean;
  readonly actions: TurnActions;
}) {
  const now = useNow(1000);
  const started = t.startedAt !== null ? new Date(t.startedAt).getTime() : NaN;
  // 갱신 직후 지금 시각이 시작 시각보다 앞설 수 있다(1초마다 도는 시계) — 0 아래로 내려가지 않게
  const since = Number.isNaN(started) ? '' : dur(Math.max(0, Math.max(now, Date.now()) - started));
  const log = liveLog(events);
  return (
    <div className="wa live">
      <div className="wlh">
        <span className="wspin" />
        <b>{t.state === 'NEW' ? '시작하는 중…' : '작업 중'}</b>
        <span className="mm">
          {since}
          {running !== null ? ` · ${running.model}` : ''}
        </span>
        <span className="sp" />
        <button type="button" className="btn sm danger" disabled={aborting} onClick={() => actions.onAbort(t.id)}>
          중단
        </button>
      </div>
      {log.length > 0 ? (
        <div className="wlog">
          {log.map((e) => (
            <div key={e.id} className={e.kind === 'ERROR' ? 'e' : e.kind === 'TEXT' ? 't' : undefined}>
              {e.kind === 'TOOL' ? '▸ ' : ''}
              {e.message ?? ''}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
});

function Changed({ t, reverting }: { readonly t: WorkspaceTurnView; readonly reverting: boolean }) {
  const { files, more } = changedFiles(t.changed);
  if (files.length === 0) {
    return null;
  }
  // 되돌리기 지점이 있으면 파일을 눌렀을 때 「이 요청의 변경」(요청 전 → 후)을 보여 주고, 그 요청만 되돌릴 수 있다
  const ck = t.checkpoint;
  return (
    <div className="wchg">
      <span>
        바뀐 파일 {files.length}
        {more ? '+' : ''}
      </span>
      {files.slice(0, 24).map((f) => {
        const name = f.path.slice(f.path.lastIndexOf('/') + 1);
        const openable = f.kind !== 'D' || ck;
        return (
          <span
            key={`${f.kind}:${f.path}`}
            className={`cf ${f.kind}`}
            data-open={openable ? f.path : undefined}
            data-turn={openable && ck ? t.id : undefined}
            style={openable ? { cursor: 'pointer' } : undefined}
            title={`${f.path} (${f.kind === 'A' ? '새 파일' : f.kind === 'M' ? '수정' : '삭제'})${ck ? '\n누르면 이 요청에서 바뀐 내용을 봅니다' : ''}`}
          >
            <b>{f.kind}</b>
            <span>{name}</span>
          </span>
        );
      })}
      {files.length > 24 ? <span>외 {files.length - 24}개</span> : null}
      {t.revertedAt !== null ? (
        <span className="badge wait rv" title={`${fmt(t.revertedAt)} 에 요청 전 상태로 되돌렸습니다`}>
          되돌림
        </span>
      ) : ck ? (
        <button
          type="button"
          className="btn sm ghost rv"
          data-revert={t.id}
          disabled={reverting}
          title="이 요청이 바꾼 파일을 요청 전 상태로 되돌립니다(이후에 또 바뀐 파일은 건너뜁니다)"
        >
          되돌리기
        </button>
      ) : null}
    </div>
  );
}

export const DoneTurn = memo(function DoneTurn({
  t,
  canRegister,
  reverting,
  actions,
}: {
  readonly t: WorkspaceTurnView;
  readonly canRegister: boolean;
  readonly reverting: boolean;
  readonly actions: TurnActions;
}) {
  const bad = t.state !== 'DONE';
  const html = useMemo(() => (t.answerMd ? mdLite(t.answerMd) : ''), [t.answerMd]);
  return (
    <div className={`wa${bad ? ' bad' : ''}`}>
      {/* mdLite 는 모든 글을 먼저 이스케이프하고 링크는 http(s) 주소만 만든다(web/src/lib/md-lite.ts) */}
      {t.answerMd ? <div className="md" dangerouslySetInnerHTML={{ __html: html }} /> : null}
      {t.lastError ? <div className="werr">{t.lastError}</div> : null}
      <Changed t={t} reverting={reverting} />
      <div className="wmeta">
        {bad ? <span className={`badge ${t.state === 'ABORTED' ? 'wait' : 'err'}`}>{STATE_KO[t.state] ?? t.state}</span> : null}
        {t.origin === 'messenger' ? (
          <span className="badge gray" title="메신저(작업 …)로 보낸 요청">
            메신저
          </span>
        ) : null}
        <span>
          {t.turns ? `${t.turns}턴 · ` : ''}
          {t.elapsedMs ? `${dur(t.elapsedMs)} · ` : ''}
          {t.model ? `${t.model} · ` : ''}
          {fmt(t.finishedAt ?? t.createdAt)}
        </span>
        <span style={{ flex: 1 }} />
        {t.answerMd ? (
          <button type="button" className="btn sm ghost" title="답변 마크다운 복사" onClick={() => actions.onCopy(t)}>
            복사
          </button>
        ) : null}
        {t.answerMd && canRegister ? (
          <button
            type="button"
            className="btn sm ghost"
            title="이 답변을 GitHub 이슈로 등록해 이슈 에이전트에게 넘깁니다(등록 전에 고칠 수 있음)"
            onClick={() => actions.onRegister(t)}
          >
            이슈로 등록
          </button>
        ) : null}
      </div>
    </div>
  );
});
