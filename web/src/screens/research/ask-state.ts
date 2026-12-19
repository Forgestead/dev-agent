import type { RoutineView } from '@api/lists.ts';
import type { ResearchOptions } from '@api/research.ts';
import { useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { KEYS, readJson, readText, writeJson, writeText } from '../../lib/storage.ts';
import { toast } from '../../ui/toast.tsx';
import {
  ADD_BRANCH,
  BRANCH_LOADING,
  type BranchInfo,
  branchInfo,
  type Entry,
  keepEntries,
  parseEntry,
  savedEntries,
  WEEKDAYS,
} from './view.ts';

/**
 * 새 질문 폼의 상태: 선택지(모델·노력·대상 프로젝트) · 고른 프로젝트·브랜치(칩) · 질문 · 2차 검증 · 이슈 초안 · 접기 · 루틴 폼.
 * 루틴 목록의 「수정」이 이 폼을 채우므로 화면(`Research.tsx`)이 갖고 폼과 루틴 목록에 넘긴다.
 *
 * 선택지는 처음 한 번 읽고, 탭이 다시 보일 때·대상 프로젝트 변경 신호(`projects`) 때는 프로젝트 목록과 켜짐만 다시 읽는다(T-034) —
 * 모델·노력·검증 선택, 입력 중인 질문·첨부는 그대로 두고, 목록에서 빠진 프로젝트의 칩만 뺀다. 다시 읽기가 실패하면 이전 목록을 둔다.
 */

/** 루틴 폼(열려 있을 때). 위 질문 폼의 질문·프로젝트·모델·검증을 그대로 예약한다. */
export interface RoutineForm {
  /** 수정 중인 루틴(새로 만들면 null) */
  readonly id: number | null;
  readonly title: string;
  readonly name: string;
  /** HH:mm */
  readonly time: string;
  /** MON … SUN(비우면 매일) */
  readonly days: readonly string[];
  readonly notify: boolean;
  /** 열 때마다 바뀐다(이름 칸에 초점) */
  readonly nonce: number;
}

const foldKey = (k: string) => KEYS.researchFoldPrefix + k;

export function useAsk() {
  const [options, setOptionsState] = useState<ResearchOptions | null>(null);
  const optionsRef = useRef<ResearchOptions | null>(null);
  const setOptions = (o: ResearchOptions) => {
    optionsRef.current = o;
    setOptionsState(o);
  };
  const [entries, setEntriesState] = useState<readonly Entry[]>([]);
  const entriesRef = useRef<readonly Entry[]>([]);
  const setEntries = (next: readonly Entry[], save: boolean) => {
    entriesRef.current = next;
    setEntriesState(next);
    if (save) {
      writeJson(KEYS.researchEntries, next);
    }
  };
  // 프로젝트 경로 → 브랜치(처음 고를 때 조회)
  const [branches, setBranchesState] = useState<Readonly<Record<string, BranchInfo>>>({});
  const branchRef = useRef<Readonly<Record<string, BranchInfo>>>({});
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [verify, setVerify] = useState(true);
  const [asIssue, setAsIssue] = useState(false);
  const [question, setQuestion] = useState('');
  const [open, setOpenState] = useState(() => readText(foldKey('ask')) !== '0');
  const [routine, setRoutine] = useState<RoutineForm | null>(null);
  const refreshSeq = useRef(0);

  const setOpen = (on: boolean) => {
    writeText(foldKey('ask'), on ? '1' : '0');
    setOpenState(on);
  };

  const loadBranches = async (p: string) => {
    if (branchRef.current[p] !== undefined) {
      return;
    }
    const put = (b: BranchInfo) => {
      branchRef.current = { ...branchRef.current, [p]: b };
      setBranchesState(branchRef.current);
    };
    put(BRANCH_LOADING);
    try {
      put(branchInfo(await api.research.branches(p)));
    } catch (e) {
      put({ defaultBranch: null, branches: [], error: errorText(e), loading: false });
    }
  };

  const pickOr = (v: string, list: readonly string[]) => (list.includes(v) ? v : (list[0] ?? ''));

  /** 처음 읽기: 저장해 둔 칩을 되살리고(지금 대상인 것만, 없고 대상이 하나면 그것), 모델·노력·검증은 기본값으로. */
  const applyOptions = (o: ResearchOptions) => {
    setOptions(o);
    let es = savedEntries(readJson<unknown>(KEYS.researchEntries), o.projects);
    if (es.length === 0 && o.projects.length === 1) {
      es = [{ p: o.projects[0] ?? '', b: null }];
    }
    setEntries(es, false);
    es.forEach((e) => void loadBranches(e.p));
    // 기본값이 선택지 밖이면(설정에 목록에 없는 값) 첫 선택지로 — 옛 선택 상자와 같다. 그대로 두면 빈 칸이 되고 서버가 접수를 거부한다
    setModel(pickOr(o.defaultModel, o.models));
    setEffort(pickOr(o.defaultEffort, o.efforts));
    setVerify(o.defaultVerify !== false);
  };

  const loadOptions = async () => {
    let o: ResearchOptions;
    try {
      o = await api.research.options();
    } catch {
      toast('옵션 조회 실패', 'err');
      return;
    }
    applyOptions(o);
  };

  /** 탭 복귀·변경 신호: 프로젝트 목록과 켜짐만(마지막 요청의 응답만 반영 — 늦게 온 이전 응답은 버린다). */
  const refreshProjects = async () => {
    const seq = ++refreshSeq.current;
    let d: ResearchOptions;
    try {
      d = await api.research.options();
    } catch {
      return;
    }
    if (seq !== refreshSeq.current || !Array.isArray(d?.projects)) {
      return;
    }
    const prev = optionsRef.current;
    if (prev === null) {
      // 처음 읽기가 실패했었다 — 이제 처음 읽기를 한다
      applyOptions(d);
      return;
    }
    const next = { ...prev, projects: d.projects, enabled: typeof d.enabled === 'boolean' ? d.enabled : prev.enabled };
    setOptions(next);
    const kept = keepEntries(entriesRef.current, next.projects);
    setEntries(kept.entries, kept.save);
    kept.entries.forEach((e) => void loadBranches(e.p));
  };

  const addProject = (p: string) => {
    if (p === '' || entriesRef.current.some((e) => e.p === p)) {
      return;
    }
    setEntries([...entriesRef.current, { p, b: null }], true);
    void loadBranches(p);
  };

  /** 칩의 브랜치 칸: 브랜치 고르기, 또는 같은 프로젝트를 한 번 더(브랜치 비교 — 새 칩에서 브랜치를 고른다) */
  const pickBranch = (i: number, v: string) => {
    const cur = entriesRef.current;
    const e = cur[i];
    if (e === undefined) {
      return;
    }
    const next = [...cur];
    if (v === ADD_BRANCH) {
      next.splice(i + 1, 0, { p: e.p, b: null });
    } else {
      next[i] = { p: e.p, b: v || null };
    }
    setEntries(next, true);
  };

  const removeEntry = (i: number) =>
    setEntries(
      entriesRef.current.filter((_, j) => j !== i),
      true,
    );

  /** 루틴 폼 열기: 새로(r=null — 위 폼 그대로) 또는 수정(저장된 내용을 위 질문 폼에 올린다). */
  const openRoutine = (r: RoutineView | null) => {
    setOpen(true);
    setRoutine({
      id: r?.id ?? null,
      title: r ? `루틴 수정 — ${r.name}` : '루틴으로 예약',
      name: r?.name ?? '',
      time: r?.runAt ?? '09:00',
      days: r ? [...r.days] : [...WEEKDAYS],
      notify: r?.notify ?? false,
      nonce: Date.now() + Math.random(),
    });
    if (r !== null) {
      const o = optionsRef.current;
      setQuestion(r.question);
      const es = r.projects.map(parseEntry).filter((e) => (o?.projects ?? []).includes(e.p));
      setEntries(es, true);
      es.forEach((e) => void loadBranches(e.p));
      if (r.model) {
        setModel(r.model);
      }
      if (r.effort) {
        setEffort(r.effort);
      }
      setVerify(r.verify === null ? o?.defaultVerify !== false : r.verify);
    }
  };

  const toggleDay = (d: string) =>
    setRoutine((f) => (f === null ? f : { ...f, days: f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d] }));

  return {
    options,
    entries,
    branches,
    model,
    setModel,
    effort,
    setEffort,
    verify,
    setVerify,
    asIssue,
    setAsIssue,
    question,
    setQuestion,
    open,
    setOpen,
    routine,
    setRoutine,
    loadOptions,
    refreshProjects,
    addProject,
    pickBranch,
    removeEntry,
    openRoutine,
    toggleDay,
  };
}

export type Ask = ReturnType<typeof useAsk>;
