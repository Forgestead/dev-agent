import { log } from '@forgestead/agent-core/log.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import type { Notifications } from '../notify/notifications.ts';
import type { ResearchJob } from '../research/job.ts';
import type { ResearchService } from '../research/service.ts';
import { MAX_ROUTINES, type Routine, type RoutineInput, isDue, normalize, projectList } from './routine.ts';
import type { RoutineStore } from './routine-store.ts';

/**
 * 루틴 실행기. 1분마다 "실행할 때가 된" 루틴을 질의 워크플로우에 접수한다 — 실제 실행·검증·알림은 {@link ResearchService} 가 한다.
 * 예약 실행의 접수 실패는 지켜보는 사람이 없으므로 알림함에 남긴다.
 */
export class RoutineService {
  readonly #store: RoutineStore;
  readonly #research: Pick<ResearchService, 'enabled' | 'submit'>;
  readonly #notifications: Pick<Notifications, 'add'>;
  readonly #now: () => number;

  constructor(
    store: RoutineStore,
    research: Pick<ResearchService, 'enabled' | 'submit'>,
    notifications: Pick<Notifications, 'add'>,
    now: () => number = Date.now,
  ) {
    this.#store = store;
    this.#research = research;
    this.#notifications = notifications;
    this.#now = now;
  }

  list(): Routine[] {
    return this.#store.findAll();
  }

  /** 등록(id 없음)·수정. 받을 수 없는 입력은 {@link InputError}. */
  save(id: number | null, input: RoutineInput): Routine {
    const values = normalize(input);
    if (id === null) {
      if (this.#store.count() >= MAX_ROUTINES) {
        throw new InputError(`루틴은 ${MAX_ROUTINES}개까지 등록할 수 있습니다.`);
      }
      return this.#store.insert(values);
    }
    const saved = this.#store.update(id, values);
    if (saved === null) {
      throw new InputError(`루틴 #${id} 이 없습니다.`);
    }
    return saved;
  }

  delete(id: number): boolean {
    return this.#store.delete(id);
  }

  /** 지금 한 번 실행(예약과 무관). 접수된 질의를 돌려준다. */
  async runNow(id: number): Promise<ResearchJob> {
    const r = this.#store.find(id);
    if (r === null) {
      throw new InputError(`루틴 #${id} 이 없습니다.`);
    }
    return this.#submit(r);
  }

  /** 주기 작업(1분). 앞 실행이 끝난 뒤 다음을 걸므로 겹치지 않는다(`platform/schedule.ts` 의 `repeat`). */
  async tick(): Promise<void> {
    if (!this.#research.enabled) {
      return;
    }
    const now = new Date(this.#now());
    for (const r of this.#store.findAll()) {
      if (!isDue(r, now)) {
        continue;
      }
      try {
        await this.#submit(r);
      } catch (e) {
        // 접수 실패(프로젝트 삭제 등)여도 오늘 치는 소진한다 — 1분마다 같은 오류를 반복하지 않게
        this.#store.markRun(r.id, null);
        const reason = e instanceof Error ? e.message : String(e);
        log.warn(`루틴 '${r.name}' 접수 실패: ${reason}`);
        this.#notifications.add('research', 'err', `루틴 '${r.name}' 접수 실패`, reason, '/research');
      }
    }
  }

  async #submit(r: Routine): Promise<ResearchJob> {
    const job = await this.#research.submit({
      question: r.question,
      projects: projectList(r.projects),
      model: r.model,
      effort: r.effort,
      notify: r.notify,
      requester: 'routine',
      verify: r.verify,
    });
    this.#store.markRun(r.id, job.id);
    log.info(`루틴 '${r.name}' 실행 → 질의 #${job.id}`);
    return job;
  }
}
