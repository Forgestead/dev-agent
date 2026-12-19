import type { RoutineView } from '@api/lists.ts';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { Plus, Send } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.tsx';
import type { Ask } from './ask-state.ts';
import { AttachBar, ImageIcon, useAttachments } from './attachments.tsx';
import { branchChoices, DAY_KEYS, DAY_KO, entryStr, hasDuplicate, projectLabel } from './view.ts';

/**
 * 왼쪽 위 「새 리서치」 폼: 프로젝트·브랜치 칩 · 질문(+이미지) · 모델·노력 · 2차 검증 · 이슈 초안 · 보내기, 그리고 같은 내용을 루틴으로
 * 예약하는 폼(「예약」). 사용량 한도 중이면 맨 아래에 안내 한 줄.
 */
const HINT_TITLE = '소스를 읽기 전용으로 훑어 문서로 정리합니다. 코드 수정·빌드는 하지 않습니다.';

export function AskForm({
  ask,
  routines,
  limitText,
  onSubmitted,
  reloadRoutines,
}: {
  readonly ask: Ask;
  readonly routines: readonly RoutineView[];
  /** 사용량 한도 안내(한도가 아니면 null) */
  readonly limitText: string | null;
  /** 접수된 새 스레드(목록을 다시 읽고 고른다) */
  readonly onSubmitted: (rootId: number) => Promise<void>;
  readonly reloadRoutines: () => void;
}) {
  const atts = useAttachments();
  const [busy, setBusy] = useState(false);
  /** 루틴 저장 중(연타로 같은 루틴이 둘 생기지 않게 — 서버는 이름이 같아도 받는다) */
  const [savingRoutine, setSavingRoutine] = useState(false);
  const qRef = useRef<HTMLTextAreaElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const { options, entries, routine } = ask;
  const enabled = options === null || options.enabled;

  // 루틴 폼을 열면 이름 칸으로
  useEffect(() => {
    if (routine !== null) {
      nameRef.current?.focus();
    }
  }, [routine?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps -- 열 때마다

  const toggleOpen = () => {
    const next = !ask.open;
    ask.setOpen(next);
    if (next) {
      // 펼친 뒤(그려진 다음)에 초점
      setTimeout(() => qRef.current?.focus(), 0);
    }
  };

  const submit = async () => {
    const q = ask.question.trim();
    if (q === '') {
      toast('질문을 입력하세요', 'err');
      qRef.current?.focus();
      return;
    }
    if (entries.length === 0) {
      toast('대상 프로젝트를 고르세요', 'err');
      return;
    }
    if (hasDuplicate(entries)) {
      toast('같은 프로젝트·브랜치가 두 번 들어 있습니다', 'err');
      return;
    }
    if (atts.pending) {
      toast('이미지를 올리는 중입니다. 잠시 뒤 다시 보내세요', 'warn');
      return;
    }
    setBusy(true);
    try {
      const r = await api.research.submit({
        question: q,
        projects: entries.map(entryStr).join(','),
        model: ask.model,
        effort: ask.effort,
        verify: ask.verify,
        kind: ask.asIssue ? 'issue' : 'doc',
        attachments: atts.names,
      });
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        ask.setQuestion('');
        atts.clear();
        ask.setAsIssue(false);
        await onSubmitted(r.rootId);
      }
    } catch (e) {
      toast(`접수 실패: ${errorText(e)}`, 'err');
    } finally {
      setBusy(false);
    }
  };

  const saveRoutine = async () => {
    if (routine === null || savingRoutine) {
      return;
    }
    const q = ask.question.trim();
    const name = routine.name.trim();
    if (name === '') {
      toast('루틴 이름을 입력하세요', 'err');
      nameRef.current?.focus();
      return;
    }
    if (q === '') {
      toast('질문을 입력하세요', 'err');
      qRef.current?.focus();
      return;
    }
    if (entries.length === 0) {
      toast('대상 프로젝트를 고르세요', 'err');
      return;
    }
    if (atts.list.length > 0) {
      toast('루틴에는 이미지를 붙일 수 없어 글만 저장합니다', 'warn');
    }
    const cur = routine.id !== null ? routines.find((x) => x.id === routine.id) : undefined;
    setSavingRoutine(true);
    try {
      const r = await api.routines.save({
        ...(routine.id !== null ? { id: routine.id } : {}),
        name,
        question: q,
        projects: entries.map(entryStr).join(','),
        runAt: routine.time,
        days: routine.days.join(','),
        model: ask.model,
        effort: ask.effort,
        verify: ask.verify,
        notify: routine.notify,
        enabled: cur ? cur.enabled : true,
      });
      toast(r.result, r.ok ? 'ok' : 'err');
      if (r.ok) {
        ask.setRoutine(null);
        ask.setQuestion('');
        reloadRoutines();
      }
    } catch (e) {
      toast(`저장 실패: ${errorText(e)}`, 'err');
    } finally {
      setSavingRoutine(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const hint =
    options === null ? '읽기 전용' : options.enabled ? `읽기 전용 · 상한 ${options.timeoutMin}분/${options.maxTurns}턴` : '리서치 꺼짐';
  return (
    <div className={`ask ${ask.open ? '' : 'shut'}`} id="ask">
      <div className="askhd" onClick={toggleOpen} title="접기/펴기">
        <span className="lbl">새 리서치</span>
        <span className="chev">▾</span>
      </div>
      <div className="askbody">
        <div
          className="lbl"
          title="여러 개를 고를 수 있습니다(번호 1 이 작업 디렉터리). 「프로젝트 추가」로 고르고, 칩의 브랜치 칸을 눌러 브랜치를 바꾸고, × 로 뺍니다."
        >
          프로젝트 · 브랜치
        </div>
        <ProjectChips ask={ask} />
        <textarea
          className={`in ${atts.dropping ? 'drop' : ''}`}
          id="qIn"
          ref={qRef}
          placeholder={'예) 스케줄 Call 작업 목록을 유형별로 표로 정리해줘\nCtrl+Enter 로 보내기 · 이미지는 붙여넣기(Ctrl+V)나 끌어놓기'}
          value={ask.question}
          onChange={(e) => ask.setQuestion(e.target.value)}
          onKeyDown={onKey}
          {...atts.textareaProps}
        />
        <AttachBar id="qAtt" atts={atts} />
        <div className="optrow">
          <select className="in" id="mdl" title="모델" value={ask.model} onChange={(e) => ask.setModel(e.target.value)}>
            {(options?.models ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
                {m === options?.defaultModel ? ' (기본)' : ''}
              </option>
            ))}
          </select>
          <select className="in" id="eff" title="노력 단계" value={ask.effort} onChange={(e) => ask.setEffort(e.target.value)}>
            {(options?.efforts ?? []).map((x) => (
              <option key={x} value={x}>
                {x}
                {x === options?.defaultEffort ? ' (기본)' : ''}
              </option>
            ))}
          </select>
          <label
            className="tg"
            title="독립 검증자(테스트 모델, 새 세션)가 문서를 소스와 대조합니다. 틀린 곳이 있으면 작성 세션이 한 번 고쳐 씁니다. 토큰이 더 듭니다."
          >
            <input type="checkbox" id="vfy" checked={ask.verify} onChange={(e) => ask.setVerify(e.target.checked)} />
            <span>2차 검증</span>
          </label>
          <label
            className="tg"
            title="조사한 뒤 결과를 GitHub 이슈 본문 형식(제목·배경·현재 동작·요구 사항·수정 방향·확인 방법)으로 씁니다. 완료되면 결과에 「이슈로 등록」 버튼이 생깁니다."
          >
            <input type="checkbox" id="asIssue" checked={ask.asIssue} onChange={(e) => ask.setAsIssue(e.target.checked)} />
            <span>이슈 초안</span>
          </label>
        </div>
        <div className="foot">
          <div
            className="hint"
            id="askHint"
            title={
              options !== null && !options.enabled ? '리서치 워크플로우가 꺼져 있습니다(research.enabled / issue.enabled).' : HINT_TITLE
            }
          >
            {hint}
          </div>
          <button
            type="button"
            className="btn clip"
            onClick={atts.pick}
            title="이미지 첨부 — 화면 캡처·다이어그램을 함께 보냅니다(최대 6장). 입력칸에 붙여넣기(Ctrl+V)·끌어놓기도 됩니다. 이미지는 스레드가 끝나고 1주일 뒤 정리됩니다."
          >
            <ImageIcon />
          </button>
          <button
            type="button"
            className="btn"
            id="rtBtn"
            onClick={() => (routine !== null ? ask.setRoutine(null) : ask.openRoutine(null))}
            title="이 질문을 정해진 요일·시각마다 자동으로 실행(루틴)"
          >
            예약
          </button>
          <button type="button" className="btn primary" id="askBtn" disabled={!enabled || busy} onClick={() => void submit()}>
            <Send />
            질문하기
          </button>
        </div>
        <div className={`rform ${routine !== null ? 'open' : ''}`} id="rform">
          <div className="lbl" id="rfTitle">
            {routine?.title ?? '루틴으로 예약'}
          </div>
          <div className="r">
            <input
              className="in"
              id="rfName"
              ref={nameRef}
              placeholder="이름: 예) 주간 배치 변경 정리"
              maxLength={80}
              autoComplete="off"
              value={routine?.name ?? ''}
              onChange={(e) => {
                const v = e.target.value;
                ask.setRoutine((f) => (f === null ? f : { ...f, name: v }));
              }}
            />
            <input
              className="in"
              id="rfTime"
              type="time"
              value={routine?.time ?? '09:00'}
              onChange={(e) => {
                const v = e.target.value;
                ask.setRoutine((f) => (f === null ? f : { ...f, time: v }));
              }}
            />
          </div>
          <div className="dchips" id="rfDays">
            {DAY_KEYS.map((d, i) => (
              <button key={d} type="button" className={`dc ${routine?.days.includes(d) ? 'sel' : ''}`} onClick={() => ask.toggleDay(d)}>
                {DAY_KO[i]}
              </button>
            ))}
          </div>
          <div className="foot">
            <label
              className="hint"
              style={{ display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer', flex: 1 }}
              title="완료되면 자기방에 [질의] 알림을 보냅니다(메신저 연결 시)"
            >
              <input
                type="checkbox"
                id="rfNotify"
                checked={routine?.notify ?? false}
                onChange={(e) => {
                  const v = e.target.checked;
                  ask.setRoutine((f) => (f === null ? f : { ...f, notify: v }));
                }}
              />{' '}
              완료 알림
            </label>
            <button type="button" className="btn sm" onClick={() => ask.setRoutine(null)}>
              취소
            </button>
            <button type="button" className="btn sm primary" disabled={savingRoutine} onClick={() => void saveRoutine()}>
              루틴 저장
            </button>
          </div>
          <div className="hint" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
            위의 질문·프로젝트·모델·검증 설정 그대로 예약합니다. 요일을 고르지 않으면 매일. 그 시각에 꺼져 있었다면 같은 날 켜질 때 한 번
            실행합니다.
          </div>
        </div>
      </div>
      {limitText !== null ? (
        <div className="lim" id="limBox">
          {limitText}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 고른 프로젝트 칩(고른 순서 = 번호, 1 이 작업 디렉터리): [번호 이름 | 브랜치 ▾ | ×]. 브랜치 칸을 누르면 선택 목록
 * (맨 아래 항목으로 같은 프로젝트의 다른 브랜치를 추가), × 로 뺀다. 나머지 프로젝트는 「프로젝트 추가」 목록 안에 둔다 —
 * 보이지 않는 선택 상자를 칩 위에 덮어 공통 선택 목록(검색 포함)을 띄운다.
 */
function ProjectChips({ ask }: { readonly ask: Ask }) {
  const { options, entries, branches } = ask;
  if (options === null) {
    return (
      <div className="pchips" id="projChips">
        <span className="skel" style={{ width: '60%' }} />
      </div>
    );
  }
  const all = options.projects;
  if (all.length === 0) {
    return (
      <div className="pchips" id="projChips">
        <span className="md-empty">대상 프로젝트가 없습니다. 설정 → 대상 프로젝트에서 추가하세요.</span>
      </div>
    );
  }
  const rest = all.filter((p) => !entries.some((e) => e.p === p));
  return (
    <div className="pchips" id="projChips">
      {entries.map((e, i) => {
        const name = projectLabel(e.p, all);
        const bc = branchChoices(e, branches[e.p]);
        return (
          <span key={`${i}:${e.p}`} className="pc sel" title={`${e.p}${e.b ? ` @${e.b}` : ''}`}>
            <span className="pn">
              <span className="o">{i + 1}</span>
              {name}
            </span>
            <span className={`pb ${e.b ? 'set' : ''}`} title={`조사할 브랜치: ${bc.cur}${e.b ? '' : ' (기본)'} — 눌러서 바꾸기`}>
              <span className="bt">{bc.cur}</span>
              <span className="cv">▾</span>
              <select aria-label={`${name} 브랜치`} value={e.b ?? ''} onChange={(ev) => ask.pickBranch(i, ev.target.value)}>
                {bc.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </span>
            <button type="button" className="px" onClick={() => ask.removeEntry(i)} title="빼기" aria-label={`${name} 빼기`}>
              ×
            </button>
          </span>
        );
      })}
      {rest.length > 0 ? (
        <span className="pc add" title="조사할 프로젝트를 고릅니다(여러 개 가능)">
          <Plus />
          <span>{entries.length > 0 ? '프로젝트 추가' : '프로젝트 선택'}</span>
          <select aria-label="프로젝트 추가" value="" onChange={(ev) => ask.addProject(ev.target.value)}>
            <option value="" hidden />
            {rest.map((p) => (
              <option key={p} value={p}>
                {projectLabel(p, all)}
              </option>
            ))}
          </select>
        </span>
      ) : null}
    </div>
  );
}
