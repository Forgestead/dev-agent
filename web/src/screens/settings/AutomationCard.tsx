import type { IssueAutomationView } from '@api/settings.ts';
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../lib/api.ts';
import { useOnShow } from '../../lib/changes.ts';
import { Gear } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import { rangeValue } from './auto-merge.ts';
import { AutoMergeSection } from './AutoMerge.tsx';

/**
 * 리뷰 확인 자동이 돌지 않는 설치의 안내(PASS 판정이 생기지 않는다). 둘 다 켜져 있으면 null.
 * 검증 단계가 꺼져 있으면 리뷰어도 돌지 않으므로 검증 쪽만 알린다.
 */
export function reviewNote(info: IssueAutomationView): string | null {
  if (!info.verifyEnabled) {
    return '검증 단계가 꺼져 있어(ISSUE_VERIFY_ENABLED) PASS 판정이 생기지 않습니다 — 리뷰 확인 자동은 돌지 않습니다.';
  }
  if (!info.reviewerEnabled) {
    return '독립 리뷰어가 꺼져 있어(ISSUE_VERIFY_REVIEWER) PASS 판정이 생기지 않습니다 — 리뷰 확인 자동은 돌지 않습니다.';
  }
  return null;
}

/** PR 뒤 자동화를 켰는데 PR 을 만들지 않는 설치(ISSUE_CREATE_PR=false)의 안내. 해당 없으면 null. */
export function prAutomationNote(info: IssueAutomationView): string | null {
  return info.prAutomation && !info.createPr ? 'ISSUE_CREATE_PR=false 라 PR 을 만들지 않아 PR 뒤 자동화가 적용되지 않습니다.' : null;
}

/** 리뷰 수준의 선택지(값 · 이름). */
export const REVIEW_LEVELS: readonly { readonly value: IssueAutomationView['reviewLevel']; readonly label: string }[] = [
  { value: 'off', label: '끔' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
];

/** 고른 리뷰 수준이 무엇을 보는지(선택 상자 아래 안내). 모르는 값이면 low 의 글. */
export function reviewLevelNote(level: string): string {
  if (level === 'off') {
    return '끔 — CI 가 통과하면 리뷰 없이 병합 대기로 알립니다.';
  }
  if (level === 'medium') {
    return 'medium — 바뀐 줄의 버그에 더해 대상 저장소의 CLAUDE.md 규칙 위반도 짚고 시험 파일도 봅니다. low 보다 오래 걸리고 토큰을 더 씁니다.';
  }
  return 'low — 바뀐 줄의 버그만 봅니다. 시험 파일과 CLAUDE.md 는 보지 않습니다(시험 파일만 바뀐 PR 은 그 회차만 medium 으로 돕니다).';
}

// 숫자 칸의 값 읽기는 자동 병합 절과 함께 쓴다(`auto-merge.ts` — 두 파일이 서로 가져오지 않게 그쪽에 둔다)
export { rangeValue };

/**
 * 「이슈 자동화」 구획: Draft PR 을 올리기 전의 두 확인(설계·리뷰)을 조건이 맞을 때 묻지 않고 넘긴다(바로 저장, 기본 꺼짐).
 * 검증이나 독립 리뷰어가 꺼진 설치는 PASS 판정이 생기지 않아 리뷰 확인 자동이 돌지 않는다고 알린다.
 * PR 뒤 자동화(켜기·CI 대기 상한·CI 수정 반복 상한·병합 뒤 브랜치 지우기, 3.5.0): 켜고 끄기는 바로 저장, 숫자는 「숫자 저장」.
 * PR 리뷰(3.6.0): 리뷰 수준(끔·low·medium — 고르면 바로 저장)과 리뷰 수정 반복 상한(0~5 — 「숫자 저장」의 세 번째 숫자).
 * 자동 병합(3.7.0): `AutoMerge.tsx` 의 절 — 저장은 이 카드의 `act` 로 한다(바쁨·조회 순번을 함께 쓴다).
 * 다른 브라우저 탭에서 바꿨을 수 있으니 다시 보일 때 다시 읽는다.
 */
export function AutomationCard({ reload }: { readonly reload: number }) {
  const [info, setInfo] = useState<IssueAutomationView | null>(null);
  const [busy, setBusy] = useState(false);
  /** 숫자 칸의 입력 글(저장 전) */
  const [timeout, setTimeoutText] = useState('');
  const [fixMax, setFixMax] = useState('');
  const [reviewMax, setReviewMax] = useState('');
  /** 입력칸에 마지막으로 채운 서버 값 — 사람이 고치지 않은 칸만 새 값으로 바꾼다 */
  const filled = useRef<{ readonly timeout: string; readonly fixMax: string; readonly reviewMax: string } | null>(null);
  const seq = useRef(0);
  // 마지막 요청의 응답만 반영한다 — 다시 보일 때의 조회와 바꾼 뒤의 조회가 겹쳐도 늦게 온 옛 응답이 방금 바꾼 상태를 덮지 않게
  // 숫자 칸은 고치지 않았을 때만 서버 값으로 채운다(켜고 끈 뒤·다시 보일 때의 조회가 쓰던 숫자를 지우지 않게). `force` 는 숫자 저장 뒤.
  const load = useCallback(async (force = false) => {
    const my = ++seq.current;
    let v: IssueAutomationView;
    try {
      v = await api.issueAutomation();
    } catch {
      return; // 다시 보일 때·다음 저장 뒤에 다시 읽는다
    }
    if (my === seq.current) {
      const prev = filled.current;
      const next = { timeout: String(v.ciTimeoutMin), fixMax: String(v.ciFixMax), reviewMax: String(v.reviewFixMax) };
      filled.current = next;
      setInfo(v);
      setTimeoutText((t) => (force || prev === null || t === prev.timeout ? next.timeout : t));
      setFixMax((t) => (force || prev === null || t === prev.fixMax ? next.fixMax : t));
      setReviewMax((t) => (force || prev === null || t === prev.reviewMax ? next.reviewMax : t));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, reload]);
  useOnShow(load);

  const toggle = async (which: 'design' | 'review' | 'pr' | 'deleteBranch', on: boolean) => {
    if (busy) {
      return;
    }
    setBusy(true);
    seq.current += 1; // 바꾸기 전에 나간 조회의 응답은 버린다
    try {
      const r = await api.setIssueAutomation(which, on);
      // 켜면 사람의 확인을 건너뛰거나 PR 뒤를 봇이 맡는다 — 눈에 띄게. 브랜치 지우기는 기본값이라 늘 ok
      toast(r.result, !r.ok ? 'err' : on && which !== 'deleteBranch' ? 'warn' : 'ok');
    } catch {
      toast('저장 실패', 'err');
    }
    setBusy(false);
    void load();
  };

  /** 리뷰 수준: 고르면 바로 저장한다(켜고 끄기와 같은 길 — 쓰던 숫자는 그대로 둔다). */
  const setLevel = async (value: string) => {
    const level = REVIEW_LEVELS.find((x) => x.value === value)?.value;
    if (busy || info === null || level === undefined || level === info.reviewLevel) {
      return;
    }
    setBusy(true);
    seq.current += 1;
    try {
      const r = await api.setIssueReviewLevel(level);
      toast(r.result, r.ok ? 'ok' : 'err');
    } catch {
      toast('저장 실패', 'err');
    }
    setBusy(false);
    void load();
  };

  /** 숫자 셋을 저장한다. 바뀐 것만 보낸다. 범위 밖이면 보내지 않고 알린다. */
  const saveNumbers = async () => {
    if (busy || info === null) {
      return;
    }
    const t = rangeValue(timeout, 5, 1440);
    const f = rangeValue(fixMax, 0, 10);
    const rv = rangeValue(reviewMax, 0, 5);
    if (t === null || f === null || rv === null) {
      toast(
        t === null
          ? 'CI 대기 상한은 5~1440분입니다.'
          : f === null
            ? 'CI 수정 반복 상한은 0~10회입니다.'
            : '리뷰 수정 반복 상한은 0~5회입니다.',
        'err',
      );
      return;
    }
    setBusy(true);
    seq.current += 1;
    let sent = 0;
    try {
      for (const [which, value, old] of [
        ['ciTimeoutMin', t, info.ciTimeoutMin],
        ['ciFixMax', f, info.ciFixMax],
        ['reviewFixMax', rv, info.reviewFixMax],
      ] as const) {
        if (value !== old) {
          sent += 1;
          const r = await api.setIssueAutomationValue(which, value);
          toast(r.result, r.ok ? 'ok' : 'err');
        }
      }
      if (sent === 0) {
        toast('바뀐 숫자가 없습니다.');
      }
    } catch {
      toast('저장 실패', 'err');
    }
    setBusy(false);
    void load(true);
  };

  /** 자동 병합 절의 저장: 바쁨 표시 · 앞서 나간 조회 버리기 · 저장 뒤 다시 읽기(그 절의 입력칸은 절이 스스로 채운다) */
  const act = async (fn: () => Promise<void>) => {
    if (busy || info === null) {
      return;
    }
    setBusy(true);
    seq.current += 1;
    try {
      await fn();
    } catch {
      toast('저장 실패', 'err');
    }
    setBusy(false);
    void load();
  };

  /** 숫자 칸의 Enter = 숫자 저장(한글 조합을 끝내는 Enter 는 건너뛴다) */
  const onNumKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void saveNumbers();
    }
  };

  const note = info === null ? null : reviewNote(info);
  const prNote = info === null ? null : prAutomationNote(info);
  return (
    <section className="card" id="autoCard">
      <h2>
        <span className="ic">
          <Gear />
        </span>
        이슈 자동화
        <span className="sp" />
      </h2>
      <div className="hint">
        Draft PR 을 올리기 전의 두 확인을 조건이 맞을 때 묻지 않고 넘깁니다. 기본은 둘 다 꺼짐 — 꺼 두면 지금처럼 매번 확인을 기다립니다.
        저장하면 다음 판정부터 적용됩니다.
      </div>
      <label className="autoRow">
        <input
          type="checkbox"
          id="autoDesignChk"
          checked={info?.autoDesign ?? false}
          disabled={info === null || busy}
          onChange={(e) => void toggle('design', e.target.checked)}
        />
        설계 확인 자동
        <small className="hint">설계안의 「## 확인 필요」가 「없음」일 때만 · hotfix 와 피드백으로 고친 설계는 늘 확인</small>
      </label>
      <label className="autoRow">
        <input
          type="checkbox"
          id="autoReviewChk"
          checked={info?.autoReview ?? false}
          disabled={info === null || busy}
          onChange={(e) => void toggle('review', e.target.checked)}
        />
        리뷰 확인 자동
        <small className="hint">
          봇 검사가 하나라도 실제로 돌아 통과 + 독립 리뷰어 PASS 일 때만 커밋·푸시·Draft PR · 검사를 모두 건너뛰면 확인 — 빌드를 찾지 못하는
          프로젝트는 대상 프로젝트의 「검사 명령」을 정해 두세요
        </small>
      </label>
      {note === null ? null : (
        <div className="hint autoNote" id="autoReviewNote">
          {note}
        </div>
      )}
      <h3 className="autoSub">PR 뒤</h3>
      <label className="autoRow">
        <input
          type="checkbox"
          id="autoPrChk"
          checked={info?.prAutomation ?? false}
          disabled={info === null || busy}
          onChange={(e) => void toggle('pr', e.target.checked)}
        />
        PR 뒤 자동화
        <small className="hint">
          켜면 PR 을 Draft 가 아닌 일반 PR 로 올리고(리뷰 요청·팀 알림이 바로 갑니다) CI 를 지켜봅니다 — 실패하면 같은 수정 세션이 고쳐
          커밋을 더하고, 통과하면 PR 을 리뷰한 뒤(아래 리뷰 수준이 「끔」이면 리뷰 없이) 병합 대기로 알립니다. 병합은 사람이 합니다(에이전트
          화면의 「병합」 버튼·메신저 「병합」) — 아래 「자동 병합」을 켜면 조건을 모두 지난 PR 은 봇이 병합합니다. 다음에 PR 을 올리는
          세션부터 적용
        </small>
      </label>
      {prNote === null ? null : (
        <div className="hint autoNote" id="autoPrNote">
          {prNote}
        </div>
      )}
      <div className="autoNums">
        <label htmlFor="autoCiTimeout">CI 대기 상한</label>
        <input
          id="autoCiTimeout"
          className="in"
          inputMode="numeric"
          autoComplete="off"
          value={timeout}
          disabled={info === null || busy}
          onChange={(e) => setTimeoutText(e.target.value)}
          onKeyDown={onNumKey}
        />
        <span className="hint">분(5~1440) · CI 가 이만큼 끝나지 않으면 병합 대기로</span>
        <label htmlFor="autoCiFixMax">CI 수정 반복 상한</label>
        <input
          id="autoCiFixMax"
          className="in"
          inputMode="numeric"
          autoComplete="off"
          value={fixMax}
          disabled={info === null || busy}
          onChange={(e) => setFixMax(e.target.value)}
          onKeyDown={onNumKey}
        />
        <span className="hint">회(0~10) · 0 이면 CI 가 실패할 때 늘 사람에게</span>
        <label htmlFor="autoReviewLevel">리뷰 수준</label>
        <select
          id="autoReviewLevel"
          className="in sel"
          value={info?.reviewLevel ?? 'low'}
          disabled={info === null || busy}
          onChange={(e) => void setLevel(e.target.value)}
        >
          {REVIEW_LEVELS.map((x) => (
            <option key={x.value} value={x.value}>
              {x.label}
            </option>
          ))}
        </select>
        <span className="hint">CI 가 통과한 PR 을 병합 대기 전에 리뷰 · 고르면 바로 저장</span>
        <label htmlFor="autoReviewFixMax">리뷰 수정 반복 상한</label>
        <input
          id="autoReviewFixMax"
          className="in"
          inputMode="numeric"
          autoComplete="off"
          value={reviewMax}
          disabled={info === null || busy}
          onChange={(e) => setReviewMax(e.target.value)}
          onKeyDown={onNumKey}
        />
        <span className="hint">회(0~5) · 0 이면 리뷰 지적이 있을 때 늘 사람에게</span>
      </div>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" id="autoNumSave" disabled={info === null || busy} onClick={() => void saveNumbers()}>
          숫자 저장
        </button>
      </div>
      <div className="hint" id="autoReviewLevelNote">
        리뷰 수준 {reviewLevelNote(info?.reviewLevel ?? 'low')}
      </div>
      <div className="hint">
        리뷰에서 병합을 막는 지적이 나오면 같은 수정 세션이 고쳐 커밋을 더한 뒤 다시 CI·리뷰를 거칩니다(상한까지). 리뷰 기록은 에이전트
        화면의 「PR」 탭과 PR 코멘트에 남습니다. PR 뒤 자동화가 꺼져 있으면 리뷰도 돌지 않습니다.
      </div>
      <label className="autoRow">
        <input
          type="checkbox"
          id="autoDeleteBranchChk"
          checked={info?.deleteBranch ?? true}
          disabled={info === null || busy}
          onChange={(e) => void toggle('deleteBranch', e.target.checked)}
        />
        병합 뒤 브랜치 지우기
        <small className="hint">저장소의 「병합 뒤 브랜치 자동 삭제」가 켜져 있으면 GitHub 이 지웁니다</small>
      </label>
      <div className="hint">
        CI 를 읽으려면 GitHub 토큰에 Checks·Actions·Commit statuses 읽기 권한이 있어야 합니다 — 설정 → 시스템의 설치 점검(GitHub)이 알려
        줍니다.
      </div>
      <AutoMergeSection info={info} busy={busy} act={act} />
    </section>
  );
}
