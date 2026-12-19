import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';

import type { IssueSessionView } from '../api/agent.ts';
import type { Db } from '../db/open.ts';
import { issueSession, prReview } from '../db/schema.ts';
import { FINISHED, isActive, isPending, type IssueSession, isWaiting, NEW, NOT_ACTIVE, PREPARING, READY, WAITING } from './session.ts';

/**
 * 이슈 세션 저장소(`issue_session`). Java `IssueSessionMapper` 의 질의와 같은 뜻이다.
 *
 * 세션 객체는 서비스가 들고 고친 뒤 `update` 로 통째로 쓴다. 다른 워커가 그 사이에 상태를 바꿨을 수 있는 자리는
 * `updateIf`·`claimState`·`restartIfFinished` 처럼 조건이 붙은 것을 쓴다(조건에 맞지 않으면 false).
 */

/** 새 세션에 넣는 값. */
export interface NewSession {
  readonly projectPath: string;
  readonly issueNumber: number;
  readonly issueTitle: string | null;
  readonly issueUrl: string | null;
  readonly defaultBranch: string | null;
  readonly state: string;
}

/** 화면에 내려가는 세션 모양(화면과 함께 쓴다 — `api/agent.ts`). DB 에 열을 더하면 그 파일에도 더한다(아래 확인이 잡는다). */
export type { IssueSessionView } from '../api/agent.ts';
type MissingInView = Exclude<keyof IssueSession, keyof IssueSessionView>;
/** 화면 계약에 빠진 열이 있으면 여기서 형 오류가 난다. */
export const VIEW_HAS_ALL_COLUMNS: [MissingInView] extends [never] ? true : never = true;

export function sessionView(s: IssueSession): IssueSessionView {
  return {
    ...s,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    ciSince: s.ciSince === null ? null : s.ciSince.toISOString(),
    mergedAt: s.mergedAt === null ? null : s.mergedAt.toISOString(),
    mergeAttemptAt: s.mergeAttemptAt === null ? null : s.mergeAttemptAt.toISOString(),
    mergeWaitSince: s.mergeWaitSince === null ? null : s.mergeWaitSince.toISOString(),
    prOpenedAt: s.prOpenedAt === null ? null : s.prOpenedAt.toISOString(),
    waiting: isWaiting(s),
    active: isActive(s),
    pending: isPending(s),
  };
}

export class IssueSessionStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 새 세션을 넣는다. 같은 이슈의 세션이 이미 있으면 넣지 않고 null. */
  insertIgnore(s: NewSession): IssueSession | null {
    const at = new Date(this.#now());
    const row = this.#db
      .insert(issueSession)
      .values({ ...s, createdAt: at, updatedAt: at })
      .onConflictDoNothing({ target: [issueSession.projectPath, issueSession.issueNumber] })
      .returning()
      .get();
    return row ?? null;
  }

  /** 세션을 통째로 쓴다(만든 시각·이슈 주소·기본 브랜치는 그대로). 고친 시각이 세션 객체에도 반영된다. */
  update(s: IssueSession): boolean {
    return this.#write(s, eq(issueSession.id, s.id));
  }

  /**
   * DB 의 상태가 `expected` 일 때만 쓴다. 선분석 워커가 뒤늦게 결과를 쓸 때 그 사이의 중단(ABORTED)을 덮지 않게.
   */
  updateIf(s: IssueSession, expected: string): boolean {
    return this.#write(s, and(eq(issueSession.id, s.id), eq(issueSession.state, expected)));
  }

  /** 상태 선점: `from` 일 때만 `to` 로. 두 워커가 같은 세션을 함께 집지 않게 한다. */
  claimState(id: number, from: string, to: string): boolean {
    const rows = this.#db
      .update(issueSession)
      .set({ state: to, updatedAt: new Date(this.#now()) })
      .where(and(eq(issueSession.id, id), eq(issueSession.state, from)))
      .returning({ id: issueSession.id })
      .all();
    return rows.length === 1;
  }

  /**
   * 끝난 세션을 다시 시작한다: 끝난 상태일 때만 NEW 로 되돌리고 작업 결과(설계·요약·검증 기록·작업 유형·PR 리뷰 기록)를 비운다.
   * false 면 그 사이 다른 요청이 이미 다시 시작했거나 진행 중이다 — 부르는 쪽은 아무것도 지우지 않고 거부한다.
   */
  restartIfFinished(id: number, title: string | null): boolean {
    const rows = this.#db
      .update(issueSession)
      .set({
        state: NEW,
        claudeSessionId: null,
        branchName: null,
        designText: null,
        changeSummary: null,
        commitSha: null,
        prUrl: null,
        lastError: null,
        feedbackRounds: 0,
        // 앞 실행의 검증 기록도 비운다. 회차가 남으면 새 실행의 첫 검증 실패가 이미 상한을 넘긴 것으로 읽혀 자동 재수정이 돌지 않는다
        verifyRounds: 0,
        verifyResult: null,
        workType: null,
        baseBranch: null,
        // PR 뒤 기록도 비운다 — 새 실행은 새 PR(같은 이름이 있으면 -ai 브랜치)·새 head 로 처음부터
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
        // 자동 병합 관문(3.7.0)의 기록도 — 새 실행은 새 PR 로 처음부터 평가한다
        mergeGate: null,
        mergeAttemptKind: null,
        prOpenedAt: null,
        issueTitle: title,
        updatedAt: new Date(this.#now()),
      })
      .where(and(eq(issueSession.id, id), inArray(issueSession.state, [...FINISHED])))
      .returning({ id: issueSession.id })
      .all();
    if (rows.length !== 1) {
      return false;
    }
    // 앞 실행의 PR 리뷰 기록도 지운다(같은 구간 — 사이에 다른 작업이 끼지 않는다). 남으면 새 실행의 리뷰 회차가 이어 세어지고
    // 앞 실행의 반박이 새 리뷰의 「같은 지적 반복」 판정에 걸린다
    this.#db.delete(prReview).where(eq(prReview.sessionId, id)).run();
    return true;
  }

  find(id: number): IssueSession | null {
    return this.#db.select().from(issueSession).where(eq(issueSession.id, id)).get() ?? null;
  }

  findByIssue(projectPath: string, issueNumber: number): IssueSession | null {
    return (
      this.#db
        .select()
        .from(issueSession)
        .where(and(eq(issueSession.projectPath, projectPath), eq(issueSession.issueNumber, issueNumber)))
        .get() ?? null
    );
  }

  /** 사용자와 주고받는 중인 세션 중 가장 최근에 바뀐 것. 대기열·선분석·끝난 것은 뺀다. */
  findActive(): IssueSession | null {
    return (
      this.#db
        .select()
        .from(issueSession)
        .where(notInArray(issueSession.state, [...NOT_ACTIVE]))
        .orderBy(desc(issueSession.updatedAt), desc(issueSession.id))
        .limit(1)
        .get() ?? null
    );
  }

  /** 활성 세션 전부(오래된 순). */
  findActiveAll(): IssueSession[] {
    return this.#db
      .select()
      .from(issueSession)
      .where(notInArray(issueSession.state, [...NOT_ACTIVE]))
      .orderBy(asc(issueSession.createdAt), asc(issueSession.id))
      .all();
  }

  /** 중단할 수 있는 세션: 끝나지 않은 것 전부(대기열·선분석 포함, 오래된 순). */
  findAbortable(): IssueSession[] {
    return this.#db
      .select()
      .from(issueSession)
      .where(notInArray(issueSession.state, [...FINISHED]))
      .orderBy(asc(issueSession.createdAt), asc(issueSession.id))
      .all();
  }

  /** 사용자 확인을 기다리는 세션 전부(병합 대기 포함, 오래된 순). */
  findWaiting(): IssueSession[] {
    return this.#db
      .select()
      .from(issueSession)
      .where(inArray(issueSession.state, [...WAITING]))
      .orderBy(asc(issueSession.createdAt), asc(issueSession.id))
      .all();
  }

  findNextNew(): IssueSession | null {
    return this.#oldestIn(NEW);
  }

  findReady(): IssueSession | null {
    return this.#oldestIn(READY);
  }

  findPreparing(): IssueSession | null {
    return this.#oldestIn(PREPARING);
  }

  /** 고른 상태의 세션(오래된 순). 빈 목록이면 빈 결과. */
  findInStates(states: readonly string[]): IssueSession[] {
    if (states.length === 0) {
      return [];
    }
    return this.#db
      .select()
      .from(issueSession)
      .where(inArray(issueSession.state, [...states]))
      .orderBy(asc(issueSession.createdAt), asc(issueSession.id))
      .all();
  }

  /** 최근에 바뀐 순. */
  recent(limit: number): IssueSession[] {
    return this.#db.select().from(issueSession).orderBy(desc(issueSession.updatedAt), desc(issueSession.id)).limit(limit).all();
  }

  /** 목록용: 긴 본문(설계안·변경 요약·검증 보고·CI 자료·병합 관문)은 null 로 — 화면이 15초마다 부른다. */
  recentLight(limit: number): IssueSession[] {
    const { designText: _d, changeSummary: _c, verifyResult: _v, ciDetail: _ci, mergeGate: _g, ...light } = COLUMNS;
    return this.#db
      .select(light)
      .from(issueSession)
      .orderBy(desc(issueSession.updatedAt), desc(issueSession.id))
      .limit(limit)
      .all()
      .map((r) => ({ ...r, designText: null, changeSummary: null, verifyResult: null, ciDetail: null, mergeGate: null }));
  }

  #oldestIn(state: string): IssueSession | null {
    return (
      this.#db
        .select()
        .from(issueSession)
        .where(eq(issueSession.state, state))
        .orderBy(asc(issueSession.createdAt), asc(issueSession.id))
        .limit(1)
        .get() ?? null
    );
  }

  #write(s: IssueSession, where: ReturnType<typeof and>): boolean {
    const at = new Date(this.#now());
    const rows = this.#db
      .update(issueSession)
      .set({
        state: s.state,
        claudeSessionId: s.claudeSessionId,
        branchName: s.branchName,
        designText: s.designText,
        changeSummary: s.changeSummary,
        commitSha: s.commitSha,
        prUrl: s.prUrl,
        lastError: s.lastError,
        feedbackRounds: s.feedbackRounds,
        verifyRounds: s.verifyRounds,
        verifyResult: s.verifyResult,
        workType: s.workType,
        baseBranch: s.baseBranch,
        prNumber: s.prNumber,
        headSha: s.headSha,
        pushedShas: s.pushedShas,
        prAutomation: s.prAutomation,
        ciState: s.ciState,
        ciSince: s.ciSince,
        ciDetail: s.ciDetail,
        ciFixRounds: s.ciFixRounds,
        reviewFixRounds: s.reviewFixRounds,
        mergeManual: s.mergeManual,
        waitReason: s.waitReason,
        mergedAt: s.mergedAt,
        mergeSha: s.mergeSha,
        mergeKind: s.mergeKind,
        mergeAttemptSha: s.mergeAttemptSha,
        mergeAttemptAt: s.mergeAttemptAt,
        mergeWaitSince: s.mergeWaitSince,
        mergeGate: s.mergeGate,
        mergeAttemptKind: s.mergeAttemptKind,
        prOpenedAt: s.prOpenedAt,
        issueTitle: s.issueTitle,
        updatedAt: at,
      })
      .where(where)
      .returning({ id: issueSession.id })
      .all();
    if (rows.length === 1) {
      s.updatedAt = at;
      return true;
    }
    return false;
  }
}

const COLUMNS = {
  id: issueSession.id,
  projectPath: issueSession.projectPath,
  issueNumber: issueSession.issueNumber,
  issueTitle: issueSession.issueTitle,
  issueUrl: issueSession.issueUrl,
  defaultBranch: issueSession.defaultBranch,
  state: issueSession.state,
  claudeSessionId: issueSession.claudeSessionId,
  branchName: issueSession.branchName,
  designText: issueSession.designText,
  changeSummary: issueSession.changeSummary,
  commitSha: issueSession.commitSha,
  prUrl: issueSession.prUrl,
  lastError: issueSession.lastError,
  feedbackRounds: issueSession.feedbackRounds,
  verifyRounds: issueSession.verifyRounds,
  verifyResult: issueSession.verifyResult,
  workType: issueSession.workType,
  baseBranch: issueSession.baseBranch,
  prNumber: issueSession.prNumber,
  headSha: issueSession.headSha,
  pushedShas: issueSession.pushedShas,
  prAutomation: issueSession.prAutomation,
  ciState: issueSession.ciState,
  ciSince: issueSession.ciSince,
  ciDetail: issueSession.ciDetail,
  ciFixRounds: issueSession.ciFixRounds,
  reviewFixRounds: issueSession.reviewFixRounds,
  mergeManual: issueSession.mergeManual,
  waitReason: issueSession.waitReason,
  mergedAt: issueSession.mergedAt,
  mergeSha: issueSession.mergeSha,
  mergeKind: issueSession.mergeKind,
  mergeAttemptSha: issueSession.mergeAttemptSha,
  mergeAttemptAt: issueSession.mergeAttemptAt,
  mergeWaitSince: issueSession.mergeWaitSince,
  mergeGate: issueSession.mergeGate,
  mergeAttemptKind: issueSession.mergeAttemptKind,
  prOpenedAt: issueSession.prOpenedAt,
  createdAt: issueSession.createdAt,
  updatedAt: issueSession.updatedAt,
} as const;
