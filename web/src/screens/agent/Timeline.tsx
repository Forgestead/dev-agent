import type { IssueEventView } from '@api/common.ts';
import { memo, useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { useNow } from '../../lib/awake.tsx';
import { dur, fmt, hhmm } from '../../lib/format.ts';
import { hasDetail } from '../research/view.ts';
import { HIDDEN_TL, subagentList } from './view.ts';

/**
 * 「타임라인」(상태·Claude 실행·git·오류 같은 굵직한 이벤트 — 도구 호출·결과·중간 글은 활동 로그에만)과
 * 「서브 에이전트」(Agent/Task 도구로 띄운 하위 세션의 현황) 탭. 줄을 누르면 본문을 펼친다 — 목록에는 본문이 없으므로
 * 처음 펼칠 때 `GET /api/agent/events/:id` 로 읽는다(실시간으로 온 이벤트는 본문이 함께 온다).
 */

/**
 * 펼친 줄(`open` — 줄의 열쇠)과 따로 읽은 본문(이벤트 id 별, null = 읽는 중). 열쇠와 본문의 이벤트를 나눠 둔 것은 서브 에이전트 때문이다:
 * 끝나면 보일 본문이 시작 프롬프트에서 결과로 바뀌는데, 펼친 칸은 그대로 열려 있어야 한다.
 */
function useEventDetails() {
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [details, setDetails] = useState<ReadonlyMap<number, string | null>>(new Map());
  const asked = useRef(new Set<number>());
  /** 펼치거나 접는다. 펼쳤으면 true */
  const toggle = (key: number): boolean => {
    const next = new Set(open);
    const opened = !next.delete(key);
    if (opened) {
      next.add(key);
    }
    setOpen(next);
    return opened;
  };
  /** 본문이 이벤트에 실려 있지 않으면 읽는다(이벤트마다 한 번) */
  const ensure = (id: number, known: string | null) => {
    if ((known !== null && known !== '') || asked.current.has(id)) {
      return;
    }
    asked.current.add(id);
    setDetails((m) => new Map(m).set(id, null));
    api
      .agentEvent(id)
      .then((full) => setDetails((m) => new Map(m).set(id, full?.detail || '(본문 없음)')))
      .catch(() => setDetails((m) => new Map(m).set(id, '(조회 실패)')));
  };
  /** 보일 본문: 이벤트에 실린 것 → 따로 읽은 것 → 읽는 중 */
  const body = (id: number, known: string | null) => (known !== null && known !== '' ? known : (details.get(id) ?? '불러오는 중…'));
  return { open, toggle, ensure, body };
}

export const Timeline = memo(function Timeline({ events }: { readonly events: readonly IssueEventView[] }) {
  const d = useEventDetails();
  const list = events.filter((e) => !HIDDEN_TL.has(e.kind));
  return (
    <div className="tl" id="tl">
      {list.length === 0 ? (
        <div className="md-empty">이벤트가 없습니다.</div>
      ) : (
        list.map((e) => {
          const has = hasDetail(e);
          return (
            <div
              key={e.id || `${e.createdAt}:${e.message}`}
              className={`ev k-${e.kind} ${has ? 'has' : ''}`}
              data-id={e.id}
              onClick={(ev) => {
                // 펼친 본문 안을 누르면(글 고르기) 접지 않는다
                if (has && !(ev.target instanceof Element && ev.target.closest('.det2')) && d.toggle(e.id)) {
                  d.ensure(e.id, e.detail);
                }
              }}
            >
              <span className="t">{fmt(e.createdAt)}</span>
              <span className="m">
                <span className="kd">{e.kind}</span>
                {e.message ?? ''}
              </span>
              {has ? (
                <div className={`det2 ${d.open.has(e.id) ? 'open' : ''}`}>{d.open.has(e.id) ? d.body(e.id, e.detail) : ''}</div>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
});

const SUB_KO: Readonly<Record<string, string>> = { run: '실행 중', done: '완료', err: '오류', lost: '종료(결과 미기록)' };

/** 펼친 서브 에이전트의 본문. 펼친 동안 보일 이벤트가 바뀌면(끝나서 결과가 왔다) 그 본문이 없을 때 읽는다. */
function SubBody({
  id,
  known,
  ensure,
  body,
}: {
  readonly id: number;
  readonly known: string | null;
  readonly ensure: (id: number, known: string | null) => void;
  readonly body: (id: number, known: string | null) => string;
}) {
  useEffect(() => {
    ensure(id, known);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 보일 이벤트가 바뀔 때만
  }, [id, known]);
  return <pre className="sd">{body(id, known)}</pre>;
}

export const Subagents = memo(function Subagents({
  events,
  alive,
}: {
  readonly events: readonly IssueEventView[];
  readonly alive: boolean;
}) {
  const d = useEventDetails();
  const now = useNow(5000, alive);
  const list = subagentList(events, alive, now);
  if (list.length === 0) {
    return (
      <div className="subs" id="subs">
        <div className="md-empty">이 세션은 서브 에이전트를 띄우지 않았습니다.</div>
      </div>
    );
  }
  const msgs = events.filter((e) => e.kind === 'TOOL' && /^SendMessage\s/.test(e.message ?? '')).length;
  const known = (id: number) => events.find((e) => e.id === id)?.detail ?? null;
  // 펼친 칸은 시작 이벤트(x.id)로 기억한다 — 실행 중에 펼쳐 둔 칸이 끝날 때 닫히지 않고 결과 본문으로 바뀐다
  return (
    <div className="subs" id="subs">
      {list.map((x) => (
        <div key={x.id || `${x.at}:${x.desc}`} className="sub">
          <div className={`si ${x.status}`} onClick={() => d.toggle(x.id)} title="클릭: 결과/프롬프트 보기">
            <span className="st" />
            <div className="d">
              {x.desc || '(설명 없음)'}
              <small>
                {SUB_KO[x.status]}
                {x.summary ? ` · ${x.summary}` : ''}
              </small>
            </div>
            <span className="t">{hhmm(x.at)}</span>
            <span className="el">{x.status === 'lost' ? '—' : dur(x.sec * 1000)}</span>
          </div>
          {d.open.has(x.id) ? <SubBody id={x.detailId} known={known(x.detailId)} ensure={d.ensure} body={d.body} /> : null}
        </div>
      ))}
      <div className="note">
        서브 에이전트 {list.length}개{msgs ? ` · 팀 메시지 ${msgs}회` : ''}. 각 서브 에이전트는 자기 맥락으로 돌아 토큰을 병렬로 쓰며, 그
        안의 도구 호출은 이 로그에 나오지 않습니다(부모가 받은 결과만 기록). 설정 탭 「에이전트」의 「서브 에이전트 허용」을 끄면 다음
        실행부터 Agent/Task 도구가 금지됩니다.
      </div>
    </div>
  );
});
