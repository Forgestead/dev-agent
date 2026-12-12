import type { Db } from '../db/open.ts';
import { botSetting } from '../db/schema.ts';

/**
 * 런타임 설정 저장소(`bot_setting`). 화면에서 바꾸는 값(대상 프로젝트, 에이전트 모델, 알림 끄기 등)이 여기에 있다.
 *
 * 값 전체를 메모리에 두고 읽는다 — 폴링이 설정을 자주 읽는다. 쓰기는 이 저장소만 하므로 쓸 때 함께 고치면 된다.
 * DB 파일을 직접 고쳤으면 재시작해야 반영된다.
 */
export class Settings {
  readonly #db: Db;
  readonly #cache = new Map<string, string | null>();

  constructor(db: Db) {
    this.#db = db;
    for (const row of db.select().from(botSetting).all()) {
      this.#cache.set(row.key, row.value);
    }
  }

  /** 저장된 값. 없거나 NULL 이면 null. */
  get(key: string): string | null {
    return this.#cache.get(key) ?? null;
  }

  /** 값이 저장돼 있는지(NULL 로 저장된 것도 있는 것으로 본다). */
  has(key: string): boolean {
    return this.#cache.has(key);
  }

  set(key: string, value: string | null): void {
    this.#db
      .insert(botSetting)
      .values({ key, value })
      .onConflictDoUpdate({ target: botSetting.key, set: { value, updatedAt: new Date() } })
      .run();
    this.#cache.set(key, value);
  }
}
