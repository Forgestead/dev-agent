// 만든 파일이다. 손으로 고치지 말고 `bun run db:generate <이름>` 을 돌린다.
import type { Migration } from '@forgestead/agent-core/db/migrate.ts';

import m0 from './0000_init.sql' with { type: 'text' };
import m1 from './0001_pr_flow.sql' with { type: 'text' };
import m2 from './0002_pr_merge_attempt.sql' with { type: 'text' };
import m3 from './0003_pr_review.sql' with { type: 'text' };
import m4 from './0004_auto_merge.sql' with { type: 'text' };

/** 적용 순서대로. 이미 배포한 항목은 고치거나 지우지 않는다. */
export const MIGRATIONS: readonly Migration[] = [
  { tag: '0000_init', sql: m0 },
  { tag: '0001_pr_flow', sql: m1 },
  { tag: '0002_pr_merge_attempt', sql: m2 },
  { tag: '0003_pr_review', sql: m3 },
  { tag: '0004_auto_merge', sql: m4 },
];
