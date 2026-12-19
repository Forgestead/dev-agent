import type { AgentOverview, IssueSessionView } from '@api/agent.ts';
import type { ResearchOverview, WorkspaceOverview, WorkspaceRow } from '@api/lists.ts';
import type { PlatformInfo } from '@api/platform.ts';
import type { UsageSummary } from '@api/usage.ts';

import { kfmt, STATE_NAMES } from '../../lib/format.ts';

/**
 * 홈 화면의 계산(순수 함수 — 시험한다): 위쪽 숫자 칸(KPI)과 「주의할 것」 목록. 옛 `home.html` 의 `loadHome` 과 같은 규칙.
 * 받지 못한 응답은 null 로 넘긴다(그 칸은 「—」·빈 값).
 */
export interface HomeData {
  readonly overview: AgentOverview | null;
  readonly research: ResearchOverview | null;
  readonly usage: UsageSummary | null;
  readonly platform: PlatformInfo | null;
  readonly workspaces: WorkspaceOverview | null;
}

export interface Kpi {
  readonly label: string;
  /** 큰 글 */
  readonly value: string;
  /** 큰 글 옆 작은 글 */
  readonly small: string;
  readonly sub: string;
  readonly href: string | null;
  /** 눈에 띄게(확인 대기 있음·연동 실패·사용률 90% 이상) */
  readonly hot: boolean;
}

export interface Alert {
  readonly kind: 'err' | 'warn';
  readonly title: string;
  readonly text: string;
  readonly href: string | null;
  readonly action: string;
}

const isWait = (s: IssueSessionView) => s.state === 'DESIGN_WAIT' || s.state === 'REVIEW_WAIT' || s.state === 'MERGE_WAIT';
/** 확인 대기 알림의 버튼 글 */
const WAIT_ACTION: Readonly<Record<string, string>> = {
  DESIGN_WAIT: '설계안 검토',
  REVIEW_WAIT: '변경 내용 검토',
  MERGE_WAIT: '병합 검토',
};
const repoName = (path: string) => path.split('/').pop() ?? path;
const wsLink = (w: WorkspaceRow) => `/workspace#w=${w.id}&t=${w.runningThread}`;

export function workspacesOf(d: HomeData): readonly WorkspaceRow[] {
  return d.workspaces?.enabled === true ? d.workspaces.workspaces : [];
}

/**
 * 진행 중인 세션이 둘 이상일 때 이슈 카드 아래의 한 줄. 「동시 N/M건」은 동시 처리 칸을 쥔 세션만 센다(`slotIds` — 옆의 「진행 중 이슈」 칸과
 * 같은 수). 칸을 쥐지 않는 PR 단계(CI 확인·병합 대기)는 따로 적는다.
 */
export function concurrencyHint(ov: Pick<AgentOverview, 'slotIds' | 'prIds' | 'concurrency'>): string {
  const slots = ov.slotIds.length;
  const prs = ov.prIds.length;
  return `동시 ${slots}/${ov.concurrency || slots || 1}건 진행 중${prs ? ` · PR 진행 ${prs}건` : ''}. 자기방에서 답할 땐 「repo#1 진행」처럼 대상을 앞에 붙입니다.`;
}

export function kpis(d: HomeData): Kpi[] {
  const ov = d.overview;
  const sessions = ov?.sessions ?? [];
  const waiting = sessions.filter(isWait);
  const wsList = workspacesOf(d);
  const wsAsk = wsList.filter((w) => w.waiting > 0);
  const wsRun = wsList.filter((w) => w.runningThread !== null);
  const threads = d.research?.threads ?? [];
  const rQueued = threads.filter((t) => t.state === 'NEW').length;
  const ports = d.platform?.ports ?? [];
  const badPorts = ports.filter((p) => p.status !== 'ok');
  const plan = d.usage?.plan ?? null;
  const w24 = d.usage?.windows['24h'] ?? null;
  const slots = ov?.slotIds ?? [];
  const prs = ov?.prIds ?? [];
  const now = ov?.nextRef ? `다음 대기 ${ov.nextRef}` : slots.length ? '작업 중' : '유휴';
  const out: Kpi[] = [
    {
      label: '진행 중 이슈',
      value: String(slots.length),
      small: ` / ${ov?.concurrency || 1}`,
      // CI_WAIT·MERGE_WAIT 는 칸을 쥐지 않는다 — 따로 센다
      sub: ov !== null && !ov.enabled ? '이슈 에이전트 비활성' : prs.length ? `${now} · PR 진행 ${prs.length}` : now,
      href: '/agent',
      hot: false,
    },
    {
      label: '확인 대기',
      value: String(waiting.length + wsAsk.length),
      small: ' 건',
      sub:
        waiting.length || wsAsk.length
          ? [...waiting.map((s) => `${repoName(s.projectPath)}#${s.issueNumber}`), ...wsAsk.map((w) => w.name)].join(', ')
          : '내 확인을 기다리는 작업 없음',
      href: waiting[0] !== undefined ? `/agent#s=${waiting[0].id}` : wsAsk[0] !== undefined ? wsLink(wsAsk[0]) : '/agent',
      hot: waiting.length + wsAsk.length > 0,
    },
  ];
  if (wsList.length) {
    out.push({
      label: '작업 공간',
      value: wsRun.length ? String(wsRun.length) : '유휴',
      small: wsRun.length ? ' 작업 중' : '',
      sub: `등록 ${wsList.length}개${wsRun.length ? ` · ${wsRun.map((w) => w.name).join(', ')}` : ''}`,
      href: wsRun[0] !== undefined ? wsLink(wsRun[0]) : '/workspace',
      hot: false,
    });
  }
  out.push(
    {
      label: '리서치',
      value: d.research?.runningId ? '조사 중' : rQueued ? `대기 ${rQueued}` : '유휴',
      small: '',
      sub: `스레드 ${threads.length}개${rQueued && d.research?.runningId ? ` · 대기 ${rQueued}` : ''}`,
      href: '/research',
      hot: false,
    },
    {
      label: '연동',
      value: String(ports.length - badPorts.length),
      small: ` / ${ports.length} 정상`,
      sub: badPorts.length ? `${badPorts.map((p) => p.label).join(', ')} 확인 필요` : '메신저 · 코딩 에이전트',
      href: '/settings#s=system',
      hot: badPorts.some((p) => p.status === 'down'),
    },
    {
      label: '구독 사용률 (5시간)',
      value: plan?.fiveHour ? String(Math.round(plan.fiveHour.percent)) : d.usage?.budget ? String(d.usage.budget.usedPct) : '—',
      small: plan?.fiveHour ? ' %' : d.usage?.budget ? ' % 추정' : '',
      sub: plan?.fiveHour
        ? `리셋 ${plan.fiveHour.resetsAtText ?? ''}${plan.stale ? ' · 이전 값' : ''}`
        : '구독 API 를 못 읽어 토큰 합계로 추정',
      href: null,
      hot: (plan?.fiveHour?.percent ?? 0) >= 90,
    },
    {
      label: '토큰 (24시간)',
      value: w24 ? `↑${kfmt(w24.in)}` : '—',
      small: w24 ? `↓${kfmt(w24.out)}` : '',
      sub: w24 ? `Claude 호출 ${w24.calls}회` : '',
      href: null,
      hot: false,
    },
  );
  return out;
}

export function alerts(d: HomeData): Alert[] {
  const out: Alert[] = [];
  const lim = d.usage?.limit;
  if (lim?.active) {
    out.push({
      kind: 'err',
      title: 'Claude 사용량 한도',
      text: ` — 리셋(${lim.untilText || '?'})까지 새 작업을 시작하지 않습니다. 대기열은 리셋 뒤 자동으로 이어집니다.`,
      href: null,
      action: '',
    });
  }
  for (const s of (d.overview?.sessions ?? []).filter(isWait)) {
    out.push({
      kind: 'warn',
      title: STATE_NAMES[s.state] ?? s.state,
      text: ` · ${repoName(s.projectPath)}#${s.issueNumber} ${s.issueTitle ?? ''}`,
      href: `/agent#s=${s.id}`,
      action: WAIT_ACTION[s.state] ?? '검토',
    });
  }
  for (const w of workspacesOf(d).filter((x) => x.waiting > 0)) {
    out.push({
      kind: 'warn',
      title: '실행 전 확인 대기',
      text: ` · 작업 공간 ${w.name} — ${w.waiting}건(답이 없으면 40분 뒤 거부로 처리)`,
      href: wsLink(w),
      action: '확인하러 가기',
    });
  }
  for (const p of (d.platform?.ports ?? []).filter((x) => x.status !== 'ok')) {
    out.push({
      kind: p.status === 'down' ? 'err' : 'warn',
      title: p.label,
      text: ` (${p.provider}) — ${p.summary}`,
      href: '/settings#s=system',
      action: '연동 확인',
    });
  }
  return out;
}

/** 질의 프로젝트 칸의 짧은 이름: `owner/repo@branch` → `repo@branch`. */
export function shortEntry(s: string): string {
  const at = s.indexOf('@');
  const path = at < 0 ? s : s.slice(0, at);
  return (path.split('/').pop() ?? path) + (at < 0 ? '' : `@${s.slice(at + 1)}`);
}
