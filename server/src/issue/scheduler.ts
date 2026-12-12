import { repeat } from '@forgestead/agent-core/platform/schedule.ts';

import type { IssueConfig } from '../config/issue.ts';
import { type IssueAgentService, PR_CHECK_MS } from './agent-service.ts';

export interface IssueSchedulerOptions {
  /** 기동 뒤 첫 스캔까지(기본 30초). */
  readonly scanInitialDelayMs?: number;
  /** 기동 뒤 첫 확인 재촉까지(기본 15초). */
  readonly remindInitialDelayMs?: number;
  /** 기동 뒤 첫 PR 확인까지(기본 20초). */
  readonly prCheckInitialDelayMs?: number;
}

/**
 * 이슈 에이전트의 주기 작업: ① 라벨 이슈 스캔(`ISSUE_SCAN_INTERVAL_MS`) ② 확인 대기 재촉(`ISSUE_REPLY_POLL_MS`)
 * ③ PR 확인(1분 — PR 뒤 자동화의 CI·병합 여부).
 * 답변 수신은 메신저 명령 라우터와 화면이 한다. 실제 작업(분석·수정·푸시)은 서비스의 작업 줄에서 돌아 이 주기를 막지 않는다.
 * 꺼져 있으면(`ISSUE_ENABLED=false`) 아무것도 걸지 않는다.
 */
export class IssueScheduler {
  readonly #service: Pick<IssueAgentService, 'enabled' | 'scan' | 'remindWaiting' | 'checkPrs'>;
  readonly #config: Pick<IssueConfig, 'scanIntervalMs' | 'replyPollIntervalMs'>;
  readonly #options: IssueSchedulerOptions;
  #stops: (() => void)[] = [];

  constructor(
    service: Pick<IssueAgentService, 'enabled' | 'scan' | 'remindWaiting' | 'checkPrs'>,
    config: Pick<IssueConfig, 'scanIntervalMs' | 'replyPollIntervalMs'>,
    options: IssueSchedulerOptions = {},
  ) {
    this.#service = service;
    this.#config = config;
    this.#options = options;
  }

  start(): void {
    if (!this.#service.enabled() || this.#stops.length > 0) {
      return;
    }
    this.#stops = [
      repeat('이슈 스캔', () => this.#service.scan().then(() => {}), {
        initialDelayMs: this.#options.scanInitialDelayMs ?? 30_000,
        delayMs: this.#config.scanIntervalMs,
      }),
      repeat('확인 대기 리마인더', () => this.#service.remindWaiting(), {
        initialDelayMs: this.#options.remindInitialDelayMs ?? 15_000,
        delayMs: this.#config.replyPollIntervalMs,
      }),
      // PR 뒤 자동화: CI·병합 여부 확인. GitHub 읽기는 서비스가 세션마다 칸 없이 돌린다(이 주기를 막지 않는다)
      repeat('PR 확인', () => this.#service.checkPrs(), {
        initialDelayMs: this.#options.prCheckInitialDelayMs ?? 20_000,
        delayMs: PR_CHECK_MS,
      }),
    ];
  }

  stop(): void {
    for (const stop of this.#stops) {
      stop();
    }
    this.#stops = [];
  }
}
