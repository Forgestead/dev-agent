import type { IssueSessionView, PrReviewView } from '@api/agent.ts';
import { useMemo } from 'react';

import { useNow } from '../../lib/awake.tsx';
import { isActive, type MergeGatePane, mergeGateView, prView, type ReviewRoundView, reviewsView } from './view.ts';

/**
 * 「PR」 탭(§7): PR 링크·head·CI 체크(또는 CI 가 없을 때의 검사 명령 결과)·실패 로그 끝·병합 대기 까닭·병합 기록·병합 관문(3.7.0)·리뷰 기록(3.6.0).
 * 체크·로그는 지금 head 의 것만 보인다(앞 커밋의 것이면 「이 커밋의 CI 결과 없음」 안내 — 고침 I2).
 * 서버가 준 글(체크 이름·로그·까닭·관문 항목의 근거·리뷰의 요약·시나리오·반박·원문)은 React 가 이스케이프한다 — 이 파일은 `dangerouslySetInnerHTML` 을 쓰지 않는다.
 * 주소는 `prView` 가 http(s) 만 남긴다.
 */
export function PrPane({ s, reviews }: { readonly s: IssueSessionView; readonly reviews: readonly PrReviewView[] }) {
  const now = useNow(30_000, s.active);
  const v = prView(s, now);
  const rounds = useMemo(() => reviewsView(reviews, s), [reviews, s]);
  const gate = useMemo(() => mergeGateView(s), [s]);
  if (v === null) {
    return (
      <div className="md" id="prPane">
        <div className="md-empty">아직 PR 이 없습니다. PR 을 올리면 여기에 CI 를 보여 줍니다.</div>
      </div>
    );
  }
  return (
    <div className="prpane" id="prPane">
      <div className="prhead">
        {v.url !== null ? (
          <a id="prLink" href={v.url} target="_blank" rel="noreferrer">
            {v.title}
          </a>
        ) : (
          <span id="prLink">{v.title}</span>
        )}
        <code id="prHead" title={s.headSha ?? ''}>
          head {v.head}
        </code>
        <span className={`badge ${v.ciCls}`} id="prCi">
          {v.ci}
        </span>
      </div>
      {v.reason !== null ? (
        <div className="callout warn" id="prReason">
          {v.reason}
        </div>
      ) : null}
      {v.merged !== null ? (
        <div className="callout info" id="prMerged">
          {v.merged}
        </div>
      ) : null}
      {v.autoAttempt !== null ? (
        <div className="callout warn" id="prAutoAttempt">
          {v.autoAttempt}
        </div>
      ) : null}
      {gate !== null ? <Gate g={gate} /> : null}
      {v.stale !== null ? (
        <div className="hint" id="prStale">
          {v.stale}
        </div>
      ) : null}
      <dl className="prmeta">
        {v.presence !== null ? (
          <>
            <dt>CI</dt>
            <dd id="prPresence">{v.presence}</dd>
          </>
        ) : null}
        {v.mergeState !== null ? (
          <>
            <dt>병합 상태</dt>
            <dd id="prMergeState">{v.mergeState}</dd>
          </>
        ) : null}
        {v.since !== null ? (
          <>
            <dt>확인 시작</dt>
            <dd>{v.since}</dd>
          </>
        ) : null}
      </dl>
      {v.checks.length > 0 ? (
        <table className="prchecks" id="prChecks">
          <thead>
            <tr>
              <th>체크</th>
              <th>결과</th>
              <th>필수</th>
            </tr>
          </thead>
          <tbody>
            {v.checks.map((c, i) => (
              // 이름이 같은 체크가 여럿일 수 있다(다른 워크플로의 같은 작업 이름) — 자리를 함께 키로
              <tr key={`${i}:${c.name}`}>
                <td>
                  {c.link !== null ? (
                    <a href={c.link} target="_blank" rel="noreferrer">
                      {c.name}
                    </a>
                  ) : (
                    c.name
                  )}
                </td>
                <td>
                  <span className={`badge ${c.cls}`}>{c.status}</span>
                </td>
                <td>{c.required ? '필수' : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {v.local !== null ? (
        <details className="prlocal" id="prLocal" open={!v.local.ok}>
          <summary>
            <span className={`badge ${v.local.ok ? 'ok' : 'err'}`}>{v.local.ok ? '통과' : '실패'}</span> 검사 명령{' '}
            <code>{v.local.command}</code> · {v.local.elapsed}
          </summary>
          <pre>{v.local.output || '(출력 없음)'}</pre>
        </details>
      ) : null}
      {v.logs.map((l, i) => (
        <details key={`${i}:${l.name}`} className="prlog" open>
          <summary>
            실패 로그 끝 — {l.name}
            {l.url !== null ? (
              <>
                {' · '}
                <a href={l.url} target="_blank" rel="noreferrer">
                  전체 로그
                </a>
              </>
            ) : null}
          </summary>
          <pre>{l.tail ?? '(로그를 읽지 못했습니다 — 링크에서 보세요)'}</pre>
        </details>
      ))}
      <Reviews rounds={rounds} state={s.state} />
    </div>
  );
}

/**
 * 병합 관문(3.7.0): 마지막 관문 평가의 결론(관찰 모드면 「자동이었다면 병합/보류」)·평가한 head·항목 표(이름·통과/걸림·근거).
 * 평가한 head 가 지금 head 가 아니거나 평가 뒤 CI 가 바뀌었으면 경고 한 줄, 첫 평가가 달랐으면 그 한 줄.
 * 항목의 이름·근거는 서버가 만든 글(브랜치 이름·경로·체크 이름이 든다) — 글 노드로만 그린다.
 */
function Gate({ g }: { readonly g: MergeGatePane }) {
  return (
    <section className="prgate" id="prGate" data-mode={g.mode}>
      <h3>병합 관문</h3>
      <div className="pghead">
        <span className={`badge ${g.cls}`} id="prGateVerdict">
          {g.title}
        </span>
        <code title={g.headSha}>{g.sha7}</code>
        {g.current ? null : <span className="pgmeta">앞 커밋</span>}
        {g.ciChanged ? <span className="pgmeta">평가 뒤 CI 가 바뀜</span> : null}
        <span className="pgmeta">{g.at}</span>
      </div>
      {g.note !== null ? (
        <div className="callout warn" id="prGateNote">
          {g.note}
        </div>
      ) : null}
      {g.first !== null ? (
        <div className="hint" id="prGateFirst">
          {g.first}
        </div>
      ) : null}
      {g.rows.length > 0 ? (
        <table className="pgitems" id="prGateItems">
          <thead>
            <tr>
              <th>항목</th>
              <th>결과</th>
              <th>근거</th>
            </tr>
          </thead>
          <tbody>
            {g.rows.map((r, i) => (
              <tr key={`${i}:${r.key}`} data-key={r.key} className={r.ok ? undefined : 'held'}>
                <td>{r.name}</td>
                <td>
                  <span className={`badge ${r.cls}`}>{r.badge}</span>
                </td>
                <td className="pgdetail">{r.detail ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

/**
 * 리뷰 기록: 회차마다(최근 위) 머리(엔진/수준·SHA·판정)·온전하지 않은 까닭·지적 표·반박·원문.
 * 요약·시나리오·까닭·반박·원문·파일 이름은 **모델이 쓴 글**이다 — 글 노드로만 그린다(HTML 로 넣지 않는다, 링크로도 만들지 않는다).
 * 기록이 없으면 끝나지 않은 세션에만 안내를 둔다(리뷰가 없던 옛 세션·끝난 세션에는 절을 두지 않는다).
 */
function Reviews({ rounds, state }: { readonly rounds: readonly ReviewRoundView[]; readonly state: string }) {
  if (rounds.length === 0) {
    return isActive(state) ? (
      <section className="prreviews" id="prReviews">
        <h3>리뷰</h3>
        <div className="hint" id="prReviewNone">
          {state === 'PR_REVIEWING'
            ? '리뷰 중입니다 — 끝나면 여기에 판정과 지적을 보여 줍니다. 진행은 활동 로그에서 볼 수 있습니다.'
            : state === 'MERGE_WAIT' || state === 'MERGING'
              ? '이 PR 은 리뷰하지 않았습니다 — 까닭은 위의 병합 대기 까닭을 보세요(CI 가 통과하지 않았거나, 리뷰 수준이 「끔」이거나, 리뷰하지 않는 변경입니다).'
              : '아직 리뷰 기록이 없습니다. CI 가 통과하면 이 PR 의 변경을 리뷰합니다(설정 → 이슈 자동화의 리뷰 수준이 「끔」이면 리뷰하지 않습니다).'}
        </div>
      </section>
    ) : null;
  }
  return (
    <section className="prreviews" id="prReviews">
      <h3>리뷰</h3>
      {state === 'PR_REVIEWING' ? (
        <div className="hint" id="prReviewRunning">
          새 회차를 리뷰하는 중입니다 — 끝나면 맨 위에 더합니다. 아래는 앞 회차의 기록입니다.
        </div>
      ) : null}
      {rounds.map((r, i) => (
        // 가장 최근 회차만 펼쳐 둔다
        <details key={r.id} className="rvround" data-round={r.id} open={i === 0}>
          <summary>
            <b>{r.title}</b>
            <span className={`badge ${r.verdictCls}`}>{r.verdict}</span>
            <span className="rvmeta">{r.engine}</span>
            <code title={r.headSha}>{r.sha7}</code>
            {r.current ? null : <span className="rvmeta">앞 커밋</span>}
            <span className="rvmeta">{r.counts}</span>
            <span className="rvmeta">{r.at}</span>
          </summary>
          {r.why !== null ? (
            <div className={r.incomplete ? 'callout warn rvwhy' : 'hint rvwhy'}>{r.incomplete ? `온전히 돌지 못함 — ${r.why}` : r.why}</div>
          ) : null}
          {r.why === null && r.incomplete ? <div className="callout warn rvwhy">온전히 돌지 못함 — 판정에 쓰지 않았습니다.</div> : null}
          {r.findings.length > 0 ? (
            <table className="rvfindings">
              <thead>
                <tr>
                  <th>심각도</th>
                  <th>지적</th>
                  <th>처리</th>
                </tr>
              </thead>
              <tbody>
                {r.findings.map((f, j) => (
                  <tr key={j} className={f.outOfRange ? 'out' : undefined}>
                    <td>
                      <span className={`badge ${f.severityCls}`}>{f.severity}</span>
                    </td>
                    <td>
                      <code className="rvwhere">{f.where}</code>
                      {f.source !== null ? <span className="rvsrc">{f.source}</span> : null}
                      <div className="rvsum">{f.summary}</div>
                      {f.scenario !== null ? <div className="rvscn">{f.scenario}</div> : null}
                    </td>
                    <td>{f.disposition !== null ? <span className={`badge ${f.disposition[1]}`}>{f.disposition[0]}</span> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {r.rebuttal !== null ? (
            <div className="rvrebut">
              <div className="rvlbl">수정 세션의 반박</div>
              <pre>{r.rebuttal}</pre>
            </div>
          ) : null}
          {r.raw !== null ? (
            <details className="rvraw">
              <summary>리뷰 원문</summary>
              <pre>{r.raw}</pre>
            </details>
          ) : null}
        </details>
      ))}
    </section>
  );
}
