import type { IssueEventView } from '@api/common.ts';
import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { hhmm } from '../../lib/format.ts';
import { hasDetail, ICON, type LogFilter, logVisible, toolParts } from './view.ts';

/**
 * 활동 로그: 거르기(도구 호출·도구 결과·모델 발화)와 자동 스크롤. 줄을 누르면 본문을 펼친다 — 목록에는 본문이 없으므로
 * 처음 펼칠 때 `GET /api/agent/events/:id` 로 읽는다(실시간으로 온 줄은 본문이 함께 온다).
 * 거르기·자동 스크롤·펼침은 스레드를 바꿔도 그대로 둔다(옛 화면과 같다). 에이전트 화면도 이 로그를 쓴다(기호·빈 글만 다르다).
 */
export function LogBar({
  filter,
  setFilter,
  follow,
  setFollow,
}: {
  readonly filter: LogFilter;
  readonly setFilter: (f: LogFilter) => void;
  readonly follow: boolean;
  readonly setFollow: (on: boolean) => void;
}) {
  return (
    <div className="logbar">
      <label>
        <input type="checkbox" id="fTool" checked={filter.tool} onChange={(e) => setFilter({ ...filter, tool: e.target.checked })} /> 도구
        호출
      </label>
      <label>
        <input type="checkbox" id="fRes" checked={filter.result} onChange={(e) => setFilter({ ...filter, result: e.target.checked })} />{' '}
        도구 결과
      </label>
      <label>
        <input type="checkbox" id="fText" checked={filter.text} onChange={(e) => setFilter({ ...filter, text: e.target.checked })} /> 모델
        발화
      </label>
      <span className="sp" />
      <label>
        <input type="checkbox" id="logFollow" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> 자동 스크롤
      </label>
    </div>
  );
}

/** 펼친 본문: 받은 글, 읽는 중이면 null */
type Details = ReadonlyMap<number, string | null>;

export const ActivityLog = memo(function ActivityLog({
  events,
  filter,
  follow,
  shown,
  icons = ICON,
  emptyText = '아직 활동이 없습니다. 조사가 시작되면 여기에 실시간으로 표시됩니다.',
  scrollKey,
}: {
  readonly events: readonly IssueEventView[];
  readonly filter: LogFilter;
  readonly follow: boolean;
  /** 로그 탭이 보이는가(보이게 되면 맨 아래로) */
  readonly shown: boolean;
  /** 줄 머리의 기호(종류 → 글자 — 에이전트 화면은 REPLY·REMOTE 도 있다) */
  readonly icons?: Readonly<Record<string, string>>;
  readonly emptyText?: string;
  /** 바뀌면 맨 아래로 다시(배치가 바뀌어 로그 칸 높이가 달라졌을 때 — 에이전트 화면의 집중 보기) */
  readonly scrollKey?: unknown;
}) {
  const term = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [details, setDetails] = useState<Details>(new Map());
  const visible = events.filter((e) => logVisible(e, filter));

  // 새 줄이 붙거나 탭이 보이게 되면 맨 아래로(자동 스크롤을 켰을 때)
  useLayoutEffect(() => {
    const el = term.current;
    if (follow && shown && el !== null) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events, shown, follow, filter, scrollKey]);

  const toggle = (e: IssueEventView) => {
    const next = new Set(open);
    if (next.has(e.id)) {
      next.delete(e.id);
      setOpen(next);
      return;
    }
    next.add(e.id);
    setOpen(next);
    if (details.has(e.id) || (e.detail !== null && e.detail !== '')) {
      return;
    }
    setDetails((m) => new Map(m).set(e.id, null));
    api
      .agentEvent(e.id)
      .then((full) => setDetails((m) => new Map(m).set(e.id, full?.detail || '(본문 없음)')))
      .catch(() => setDetails((m) => new Map(m).set(e.id, '(조회 실패)')));
  };
  // 줄마다 같은 함수를 넘긴다(바뀐 줄만 다시 그리게)
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  const onToggle = useCallback((e: IssueEventView) => toggleRef.current(e), []);

  return (
    <div className="term" id="log" ref={term}>
      {visible.length === 0 ? (
        <div className="none">{emptyText}</div>
      ) : (
        visible.map((e) => (
          <LogLine
            key={e.id || `${e.sessionId}:${e.createdAt}:${e.message}`}
            e={e}
            icon={icons[e.kind] ?? '·'}
            open={open.has(e.id)}
            detail={details.get(e.id)}
            onToggle={onToggle}
          />
        ))
      )}
    </div>
  );
});

const LogLine = memo(function LogLine({
  e,
  icon,
  open,
  detail,
  onToggle,
}: {
  readonly e: IssueEventView;
  readonly icon: string;
  readonly open: boolean;
  /** 따로 읽은 본문(undefined = 읽지 않음, null = 읽는 중) */
  readonly detail: string | null | undefined;
  readonly onToggle: (e: IssueEventView) => void;
}) {
  const has = hasDetail(e);
  let msg;
  if (e.kind === 'TOOL') {
    const [name, rest] = toolParts(e.message);
    msg = (
      <>
        <span className="tn">{name}</span>
        {rest !== '' ? ` ${rest}` : ''}
      </>
    );
  } else {
    msg = e.message ?? '';
  }
  const body = e.detail !== null && e.detail !== '' ? e.detail : detail === undefined ? '' : (detail ?? '불러오는 중…');
  return (
    <>
      <div className={`ln k-${e.kind} ${has ? 'has' : ''}`} data-id={e.id} onClick={() => has && onToggle(e)}>
        <span className="ts">{hhmm(e.createdAt)}</span>
        <span className="ic">{icon}</span>
        <span className="m">{msg}</span>
      </div>
      {has ? (
        <div className={`det ${open ? 'open' : ''}`} id={`det-${e.id}`}>
          {body}
        </div>
      ) : null}
    </>
  );
});
