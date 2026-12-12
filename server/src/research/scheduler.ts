import { repeat } from '@forgestead/agent-core/platform/schedule.ts';

import type { RoutineService } from '../routine/routine-service.ts';
import type { ResearchService } from './service.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * 질의·루틴의 주기 작업(Java `@Scheduled` 와 같은 간격).
 * - 질의 대기열: 1분마다 — 사용량 한도로 멈춘 질의를 풀리면 다시 시작한다(접수·완료 때는 서비스가 스스로 본다).
 * - 첨부 이미지 정리: 기동 3분 뒤, 그 뒤 6시간마다.
 * - 루틴: 기동 45초 뒤, 그 뒤 1분마다.
 */
export class ResearchScheduler {
  readonly #research: Pick<ResearchService, 'tick' | 'sweepAttachments'>;
  readonly #routines: Pick<RoutineService, 'tick'>;
  #stops: (() => void)[] = [];

  constructor(research: Pick<ResearchService, 'tick' | 'sweepAttachments'>, routines: Pick<RoutineService, 'tick'>) {
    this.#research = research;
    this.#routines = routines;
  }

  start(): void {
    if (this.#stops.length > 0) {
      return;
    }
    this.#stops = [
      repeat('질의 대기열', () => this.#research.tick(), { initialDelayMs: MINUTE, delayMs: MINUTE }),
      repeat('질의 첨부 정리', () => void this.#research.sweepAttachments(), { initialDelayMs: 3 * MINUTE, delayMs: 6 * HOUR }),
      repeat('루틴', () => this.#routines.tick(), { initialDelayMs: 45_000, delayMs: MINUTE }),
    ];
  }

  stop(): void {
    for (const stop of this.#stops) {
      stop();
    }
    this.#stops = [];
  }
}
