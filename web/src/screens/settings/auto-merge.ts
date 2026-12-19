/**
 * 「이슈 자동화」 구획의 자동 병합 절·대상 프로젝트 설정 칸의 글 만들기(3.7.0) — 순수 함수(시험은 `web/test/settings.test.ts`).
 * 서버가 준 글(멈춘 까닭·병합 대기 까닭·거부 답)은 글자 그대로 넘긴다 — 화면은 글 노드로만 그린다.
 */
import type { AutoMergeMode } from '@api/agent.ts';
import type { IssueAutomationStats, IssueAutomationView, ProjectSettingsView } from '@api/settings.ts';

import { fmt } from '../../lib/format.ts';
import { GATE_ITEM_NAMES } from '../agent/view.ts';

/** 숫자 칸의 값: 정수이고 [min, max] 안이면 그 수, 아니면 null(서버도 같은 범위를 본다 — 정한 것 (ab)). */
export function rangeValue(raw: string, min: number, max: number): number | null {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) {
    return null;
  }
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

/** 자동 병합 모드의 선택지(값 · 이름). */
export const AUTO_MERGE_MODES: readonly { readonly value: AutoMergeMode; readonly label: string }[] = [
  { value: 'off', label: '끔' },
  { value: 'observe', label: '관찰' },
  { value: 'on', label: '켬' },
];

/** 숫자 칸의 범위(서버도 같은 범위를 본다). */
export const AUTO_MERGE_RANGES = {
  mergeDailyCap: { min: 0, max: 100, err: '하루 자동 병합 상한은 0~100건입니다.' },
  maxDiffLines: { min: 1, max: 20000, err: '변경 줄 수 상한은 1~20000줄입니다.' },
  maxDiffFiles: { min: 1, max: 500, err: '변경 파일 수 상한은 1~500개입니다.' },
} as const;

/** 위험 경로 입력칸의 안내(서버의 `normalizeRiskPattern` 규칙). */
export const RISK_GUIDE =
  '한 줄에 하나 · / 로 시작하면 저장소 루트 기준(아니면 어느 깊이든) · 폴더째는 끝에 / · # 로 시작하는 줄은 주석 · 대소문자 무시 · 줄 머리의 !, 그리고 ?·+·[]·{}·\\ 는 쓸 수 없음 · ** 는 조각 하나를 통째로(a/**/b)';

/** 고른 모드가 무엇을 하는지(선택 상자 아래 안내). 모르는 값이면 관찰의 글. */
export function autoMergeModeNote(mode: string): string {
  if (mode === 'off') {
    return '끔 — 병합 관문을 평가하지 않습니다. CI·리뷰를 통과한 PR 은 병합 대기로 알리고 사람이 병합합니다.';
  }
  if (mode === 'on') {
    return '켬 — 관문의 조건을 모두 지난 PR 은 봇이 사람 확인 없이 병합합니다. 하나라도 걸리면 병합 대기로 알립니다.';
  }
  return '관찰 — 관문을 평가해 「자동이었다면 병합/보류」만 남기고 병합은 사람이 합니다(에이전트 화면의 「PR」 탭과 아래 통계에서 봅니다).';
}

/** 멈춘 저장소 목록 — 모양이 다른 값(옛 서버·깨진 응답)은 빈 목록으로. */
export function pausedList(info: Pick<IssueAutomationView, 'mergePaused'> | null): IssueAutomationView['mergePaused'] {
  const list = info?.mergePaused;
  return Array.isArray(list) ? list.filter((p) => p !== null && typeof p === 'object' && typeof p.project === 'string') : [];
}

/** 「켬」으로 바꿀 때의 확인 글. 지금 멈춘 저장소가 있으면 그 목록(켜도 「다시 켜기」 전까지는 병합하지 않는다). */
export function autoMergeOnConfirm(paused: IssueAutomationView['mergePaused']): string {
  let t =
    '자동 병합을 켤까요?\n' +
    '조건을 모두 통과한 PR 을 봇이 사람 확인 없이 병합합니다(하루 상한·위험 경로·크기 상한 안에서). ' +
    '켜기 전에 PR 을 올린 세션은 관문에서 걸려 사람에게 갑니다.';
  if (paused.length > 0) {
    t += `\n\n자동 병합을 멈춘 저장소 ${paused.length}개 — 켜도 「다시 켜기」 전까지는 병합하지 않습니다:\n${paused.map((p) => `- ${p.project}: ${p.reason}`).join('\n')}`;
  }
  return t;
}

/** 멈춘 저장소 「다시 켜기」의 확인 글. */
export function resumeConfirm(p: IssueAutomationView['mergePaused'][number]): string {
  return (
    `${p.project} 의 자동 병합을 다시 켤까요?\n` +
    `멈춘 까닭: ${p.reason}\n` +
    '사람이 직접 병합한 것이면 다시 켜도 됩니다. 다시 켜기 전에 PR 을 올린 세션은 관문에서 걸려 사람에게 갑니다.'
  );
}

/** 멈춘 저장소 한 줄(화면용) — 까닭은 서버의 글 그대로. */
export function pausedRow(p: IssueAutomationView['mergePaused'][number]): {
  readonly project: string;
  readonly at: string;
  readonly reason: string;
} {
  return { project: p.project, at: fmt(p.at), reason: typeof p.reason === 'string' ? p.reason : '' };
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export interface StatsView {
  /** `최근 30일 · PR 12개` */
  readonly title: string;
  readonly rows: readonly { readonly key: string; readonly label: string; readonly value: string }[];
  /** 관찰 모드에서 보류한 평가의 걸린 항목(많은 순) — 이름은 관문 항목 이름, 모르는 key 는 그대로 */
  readonly held: readonly { readonly name: string; readonly count: number }[];
  /** 지금 병합 대기인 세션의 까닭(서버 순서 — 많은 순). 까닭은 서버의 글 그대로 */
  readonly waiting: readonly { readonly reason: string; readonly count: number }[];
}

/**
 * 통계 표(`GET /api/issue-automation/stats`): PR 수 · 병합 종류별 · 관찰(자동이었다면 병합/보류·그중 사람이 병합) · 리뷰 지적과 처리,
 * 보류한 평가의 걸린 항목별 수, 병합 대기 까닭 상위. 빠졌거나 모양이 다른 칸은 0·빈 목록으로 읽는다(화면이 내려가지 않게).
 */
export function statsView(st: IssueAutomationStats): StatsView {
  const merged = st.merged ?? { auto: 0, humanButton: 0, humanGithub: 0, unexpected: 0 };
  const obs = st.observe ?? { wouldMerge: 0, humanMerged: 0, wouldHold: 0, held: [] };
  const rv = st.reviews ?? { rounds: 0, important: 0, other: 0, fixed: 0, rebutted: 0 };
  const heldRaw = Array.isArray(obs.held) ? obs.held.filter((h) => h !== null && typeof h === 'object') : [];
  const held = heldRaw
    .map((h) => ({ name: GATE_ITEM_NAMES[h.key as keyof typeof GATE_ITEM_NAMES] ?? String(h.key ?? '?'), count: num(h.count) }))
    .sort((a, b) => b.count - a.count);
  const waiting = (Array.isArray(st.waiting) ? st.waiting : [])
    .filter((w) => w !== null && typeof w === 'object')
    .map((w) => ({ reason: typeof w.reason === 'string' ? w.reason : '', count: num(w.count) }));
  return {
    title: `최근 ${num(st.days) || 30}일 · PR ${num(st.prs)}개`,
    rows: [
      { key: 'prs', label: 'PR', value: `${num(st.prs)}개(이 기간에 PR 을 올린 자동화 세션)` },
      {
        key: 'merged',
        label: '병합',
        value: `자동 ${num(merged.auto)} · 사람(병합 버튼) ${num(merged.humanButton)} · 사람(GitHub) ${num(merged.humanGithub)} · 예상하지 못한 병합 ${num(merged.unexpected)}`,
      },
      {
        key: 'observe',
        label: '관찰',
        value: `자동이었다면 병합 ${num(obs.wouldMerge)}(그중 사람이 병합 ${num(obs.humanMerged)}) · 자동이었다면 보류 ${num(obs.wouldHold)}`,
      },
      { key: 'held', label: '보류 까닭', value: held.length > 0 ? held.map((h) => `${h.name} ${h.count}`).join(' · ') : '없음' },
      {
        key: 'reviews',
        label: '리뷰',
        value: `${num(rv.rounds)}회차 · 병합을 막는 지적 ${num(rv.important)} · 그 밖의 지적 ${num(rv.other)} · 고침 ${num(rv.fixed)} · 반박 ${num(rv.rebutted)}`,
      },
    ],
    held,
    waiting,
  };
}

/**
 * 대상 프로젝트 설정 칸의 「배포 브랜치로도 자동 병합」 안내(저장된 브랜치 기준 — `on` 은 지금 체크 상자의 값):
 * 개발 브랜치를 정하지 않았으면(기본 브랜치로 PR 을 올린다) 정하라고, 정했는데 배포 브랜치와 같으면 이 체크 상자를 켜야 자동 병합한다고 —
 * 켜 두었으면 그 브랜치에 바로 병합될 수 있다고. 배포 브랜치가 추측한 값이면 그렇다고.
 */
export function autoMergeDeployNotes(
  v: Pick<ProjectSettingsView, 'devBranchSaved' | 'deployGuessed' | 'devBranch' | 'deployBranch'>,
  on: boolean,
): string[] {
  const notes: string[] = [];
  const at = (b: string | null) => (b ? `(${b})` : '');
  if (v.devBranchSaved !== true) {
    notes.push(
      on
        ? `개발 브랜치를 정하지 않았습니다 — 이 체크 상자가 켜져 있어 기본 브랜치${at(v.devBranch)}로 올린 PR 도 자동 병합합니다.`
        : `개발 브랜치를 정하지 않아 기본 브랜치${at(v.devBranch)}로 PR 을 올립니다 — 자동 병합하려면 개발 브랜치를 정하세요(또는 이 체크 상자를 켜세요).`,
    );
  } else if (v.devBranch && v.deployBranch && v.devBranch === v.deployBranch) {
    notes.push(
      on
        ? `개발 브랜치와 배포 브랜치가 같습니다(${v.devBranch}) — 이 체크 상자가 켜져 있어 배포 브랜치에 바로 자동 병합합니다.`
        : `개발 브랜치와 배포 브랜치가 같습니다(${v.devBranch}) — 이 체크 상자를 켜야 자동 병합합니다.`,
    );
  }
  if (v.deployGuessed === true) {
    notes.push(
      `배포 브랜치는 추측한 값입니다${v.deployBranch ? `(${v.deployBranch})` : ''} — 다르면 위의 「배포 브랜치」 칸에 정해 두세요.`,
    );
  }
  return notes;
}
