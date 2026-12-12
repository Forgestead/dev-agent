import {
  type AppDatabase as CoreAppDatabase,
  type Db as CoreDb,
  openDatabase as openCoreDatabase,
  openMemoryDatabase as openCoreMemoryDatabase,
} from '@forgestead/agent-core/db/database.ts';

import { MIGRATIONS } from './migrations/index.ts';
import * as schema from './schema.ts';

/**
 * dev 의 DB 열기: core `db/database.ts`(WAL·문장 정리·마이그레이션·올리기 전 사본)에 dev 의 스키마와 마이그레이션을 넘긴다.
 * 파일 이름(`dev-agent.db`)과 앱 이름(`Dev Agent`)은 core 의 기본값이 dev 값이라 넘기지 않는다.
 */

export type Schema = typeof schema;
export type Db = CoreDb<Schema>;
export type AppDatabase = CoreAppDatabase<Schema>;

/** 홈 폴더의 DB 파일을 열고(없으면 만든다) 마이그레이션을 적용한다. */
export function openDatabase(home: string): AppDatabase {
  return openCoreDatabase(home, { schema, migrations: MIGRATIONS });
}

/** 메모리 DB(시험용). 닫으면 사라진다. */
export function openMemoryDatabase(): AppDatabase {
  return openCoreMemoryDatabase({ schema, migrations: MIGRATIONS });
}
