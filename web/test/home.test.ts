import type { AgentOverview, IssueSessionView } from '@api/agent.ts';
import type { WorkspaceRow } from '@api/lists.ts';
import type { PortEntry } from '@api/platform.ts';
import { describe, expect, test } from 'bun:test';

import { alerts, concurrencyHint, type HomeData, kpis, shortEntry } from '../src/screens/home/view.ts';

const session = (id: number, state: string, over: Partial<IssueSessionView> = {}): IssueSessionView => ({
  id,
  projectPath: 'acme/shop',
  issueNumber: id,
  issueTitle: `이슈 ${id}`,
  issueUrl: null,
  defaultBranch: 'main',
  state,
  claudeSessionId: null,
  branchName: null,
  designText: null,
  changeSummary: null,
  commitSha: null,
  prUrl: null,
  lastError: null,
  feedbackRounds: 0,
  verifyRounds: 0,
  verifyResult: null,
  workType: null,
  baseBranch: null,
  prNumber: null,
  headSha: null,
  pushedShas: '[]',
  prAutomation: false,
  ciState: null,
  ciSince: null,
  ciDetail: null,
  ciFixRounds: 0,
  reviewFixRounds: 0,
  mergeManual: false,
  waitReason: null,
  mergedAt: null,
  mergeSha: null,
  mergeKind: null,
  mergeAttemptSha: null,
  mergeAttemptAt: null,
  mergeWaitSince: null,
  mergeGate: null,
  mergeAttemptKind: null,
  prOpenedAt: null,
  createdAt: '',
  updatedAt: '',
  waiting: state.endsWith('_WAIT'),
  active: true,
  pending: false,
  ...over,
});

const overview = (sessions: IssueSessionView[], over: Partial<AgentOverview> = {}): AgentOverview => ({
  enabled: true,
  busy: false,
  busyIds: [],
  concurrency: 2,
  slotIds: sessions.map((s) => s.id),
  prIds: [],
  prAutomation: false,
  activeIds: sessions.map((s) => s.id),
  activeRefs: [],
  running: {},
  limit: { active: false, until: null, untilText: null, lastHitAt: null, message: null },
  activeId: sessions[0]?.id ?? null,
  activeState: sessions[0]?.state ?? null,
  activeRef: null,
  nextRef: null,
  subscribers: 0,
  sessions,
  ...over,
});

const port = (name: string, status: 'ok' | 'warn' | 'down'): PortEntry => ({
  port: name,
  label: name === 'messenger' ? '메신저' : '코딩 에이전트',
  role: '',
  envKey: 'X',
  provider: 'none',
  status,
  summary: '요약',
  details: {},
  testHint: '',
});

const ws = (id: number, over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  id,
  name: `ws${id}`,
  path: '/x',
  mode: 'ask',
  mcp: [],
  skills: [],
  exists: true,
  runningThread: null,
  waiting: 0,
  ...over,
});

const empty: HomeData = { overview: null, research: null, usage: null, platform: null, workspaces: null };

describe('홈 화면 숫자 칸', () => {
  test('아무것도 못 받았으면 빈 값(—)과 기본 링크', () => {
    const k = kpis(empty);
    expect(k.map((x) => x.label)).toEqual(['진행 중 이슈', '확인 대기', '리서치', '연동', '구독 사용률 (5시간)', '토큰 (24시간)']);
    expect(k.find((x) => x.label === '구독 사용률 (5시간)')?.value).toBe('—');
    expect(k.find((x) => x.label === '확인 대기')).toMatchObject({ value: '0', href: '/agent', hot: false });
  });

  test('확인 대기: 이슈 세션 먼저(그 세션으로), 확인을 기다리는 작업 공간 수도 센다, 연동 실패는 눈에 띄게', () => {
    const d: HomeData = {
      ...empty,
      overview: overview([session(7, 'DESIGN_WAIT'), session(8, 'FIXING')]),
      platform: { ports: [port('messenger', 'down'), port('agent', 'ok')], messenger: 'none', codingAgent: 'x' },
      workspaces: {
        enabled: true,
        workspaces: [ws(3, { waiting: 2, runningThread: 11 })],
        models: [],
        defaultModel: '',
        mcpServers: [],
        skills: [],
        limited: false,
        limitUntil: null,
      },
    };
    const k = kpis(d);
    expect(k.find((x) => x.label === '확인 대기')).toMatchObject({ value: '2', sub: 'shop#7, ws3', href: '/agent#s=7', hot: true });
    expect(k.find((x) => x.label === '작업 공간')).toMatchObject({ value: '1', small: ' 작업 중', href: '/workspace#w=3&t=11' });
    expect(k.find((x) => x.label === '연동')).toMatchObject({ value: '1', small: ' / 2 정상', sub: '메신저 확인 필요', hot: true });
    expect(k.find((x) => x.label === '진행 중 이슈')).toMatchObject({ value: '2', small: ' / 2', sub: '작업 중' });
  });

  test('이슈 에이전트가 꺼져 있으면 그렇게 적는다', () => {
    expect(kpis({ ...empty, overview: overview([], { enabled: false }) })[0]?.sub).toBe('이슈 에이전트 비활성');
  });

  test('PR 단계 세션은 칸을 쥐지 않는다 — 「작업 중 N / 동시 · PR 진행 M」, 병합 대기도 확인 대기다', () => {
    const d: HomeData = {
      ...empty,
      overview: overview([session(7, 'MERGE_WAIT'), session(8, 'FIXING'), session(9, 'CI_WAIT')], { slotIds: [8], prIds: [7, 9] }),
    };
    const k = kpis(d);
    expect(k.find((x) => x.label === '진행 중 이슈')).toMatchObject({ value: '1', small: ' / 2', sub: '작업 중 · PR 진행 2' });
    expect(k.find((x) => x.label === '확인 대기')).toMatchObject({ value: '1', sub: 'shop#7', href: '/agent#s=7', hot: true });
    expect(alerts(d).map((a) => [a.kind, a.title, a.href, a.action])).toEqual([['warn', '병합 대기', '/agent#s=7', '병합 검토']]);
    // 이슈 카드 아래 한 줄도 칸을 쥔 세션만 「동시 N/M건」으로 센다(위 칸과 같은 수)
    expect(concurrencyHint(d.overview!)).toBe(
      '동시 1/2건 진행 중 · PR 진행 2건. 자기방에서 답할 땐 「repo#1 진행」처럼 대상을 앞에 붙입니다.',
    );
    const five = overview(
      [session(1, 'MERGE_WAIT'), session(2, 'MERGE_WAIT'), session(3, 'MERGE_WAIT'), session(4, 'FIXING'), session(5, 'ANALYZING')],
      { slotIds: [4, 5], prIds: [1, 2, 3] },
    );
    expect(concurrencyHint(five)).toStartWith('동시 2/2건 진행 중 · PR 진행 3건.'); // 「동시 5/2건」이 아니다
    expect(concurrencyHint(overview([session(4, 'FIXING'), session(5, 'DESIGN_WAIT')]))).toStartWith('동시 2/2건 진행 중. ');
    expect(concurrencyHint(overview([session(4, 'FIXING')], { concurrency: 0 }))).toStartWith('동시 1/1건 진행 중. ');
    // 칸을 쥔 세션이 없어도 PR 단계가 있으면 함께 적는다
    expect(kpis({ ...empty, overview: overview([session(9, 'CI_WAIT')], { slotIds: [], prIds: [9] }) })[0]?.sub).toBe('유휴 · PR 진행 1');
  });
});

describe('홈 화면 주의할 것', () => {
  test('한도 → 확인 대기 세션 → 작업 공간 확인 → 연동 순, 링크는 화면 주소', () => {
    const d: HomeData = {
      ...empty,
      overview: overview([session(9, 'REVIEW_WAIT')]),
      platform: { ports: [port('messenger', 'warn')], messenger: 'none', codingAgent: 'x' },
      workspaces: {
        enabled: true,
        workspaces: [ws(4, { waiting: 1, runningThread: 12 })],
        models: [],
        defaultModel: '',
        mcpServers: [],
        skills: [],
        limited: false,
        limitUntil: null,
      },
      usage: {
        windows: { '5h': { calls: 0, in: 0, out: 0 }, '24h': { calls: 0, in: 0, out: 0 }, '7d': { calls: 0, in: 0, out: 0 } },
        byModel24h: [],
        bySource24h: [],
        hourly24h: [],
        limitHits24h: 1,
        limit: { active: true, until: null, untilText: '14:20', lastHitAt: null, message: null },
        budget: { source: 'estimate', capacity: 1, used: 0, usedPct: 0, remainingPct: 100, learned: false },
        plan: null,
        planError: null,
      },
    };
    expect(alerts(d).map((a) => [a.kind, a.title, a.href, a.action])).toEqual([
      ['err', 'Claude 사용량 한도', null, ''],
      ['warn', '리뷰 확인 대기', '/agent#s=9', '변경 내용 검토'],
      ['warn', '실행 전 확인 대기', '/workspace#w=4&t=12', '확인하러 가기'],
      ['warn', '메신저', '/settings#s=system', '연동 확인'],
    ]);
  });

  test('질의 프로젝트 칸의 짧은 이름', () => {
    expect(shortEntry('acme/shop')).toBe('shop');
    expect(shortEntry('acme/shop@feature/x')).toBe('shop@feature/x');
  });
});
