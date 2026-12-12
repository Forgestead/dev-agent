// Seeds issue sessions and activity events straight into the QA home's SQLite DB (dev-agent.db).
// Replaces the Java seeder that wrote into the embedded PostgreSQL (same rows).
// Run with Bun while the app is NOT running (start-app.sh runs it before starting the app):
//   bun --no-env-file seed/issue-sessions.ts <QA_HOME> [--dry-run]
// Same data as before: 6 sessions (one REVIEW_WAIT with a PR for T-041), 11 events,
// 2000 events on a DONE session and 596 bulk sessions. Deterministic (fixed seed).
import { join } from 'node:path';

import { openDatabase } from '../../server/src/db/open.ts';
import { mulberry32 } from './rng.ts';

const SEED = 20261126;
const BULK = 596;
const HEAVY_EVENTS = 2000;
const FAKE = 'http://127.0.0.1:9/';
const MAIN = 'qa-group/qa-sample';
const KINDS = ['STATE', 'INFO', 'REPLY', 'CLAUDE', 'TOOL', 'TOOL_RESULT', 'TEXT', 'GIT', 'REMOTE', 'ERROR'];

const args = process.argv.slice(2);
if (args.includes('--dry-run')) {
  console.log(`seed: ${6 + 11 + HEAVY_EVENTS + BULK} rows, boundary 2`);
  process.exit(0);
}
const home = args.find((a) => !a.startsWith('--'));
if (home === undefined) {
  console.error('usage: bun --no-env-file seed/issue-sessions.ts <QA_HOME> [--dry-run]');
  process.exit(2);
}

const database = openDatabase(home);
const sqlite = database.sqlite;
// QA 의 새 DB 에만 넣는다 — 이미 세션이 있는 DB(개발 홈 server/ 등)에 가짜 세션 600여 건을 섞지 않게
const existing = (sqlite.query('SELECT count(*) AS n FROM issue_session').get() as { n: number }).n;
if (existing > 0) {
  database.close();
  console.error(`seed: ${join(home, 'dev-agent.db')} already has ${existing} issue sessions — seed only a fresh QA DB (start-app.sh wipes it first)`);
  process.exit(1);
}
const now = Date.now();
// 문장은 쓰고 바로 정리한다(정리하지 않은 문장이 남으면 Windows 에서 DB 파일이 잠긴 채 남는다) — 둘 다 try 안에서 만든다
let insertSession: ReturnType<typeof sqlite.prepare> | null = null;
let insertEvent: ReturnType<typeof sqlite.prepare> | null = null;

function session(project: string, n: number, title: string, state: string, prPath: string | null, branch: string | null, rounds: number): number {
  const row = insertSession!.get(
    project,
    n,
    title,
    `${FAKE}${project}/issues/${n}`,
    state,
    branch,
    prPath === null ? null : `${FAKE}${project}/${prPath}`,
    rounds,
    now - 2 * 3_600_000,
    now - (n % 500) * 60_000,
  ) as { id: number };
  return row.id;
}

function event(sessionId: number, kind: string, message: string, detail: string | null): void {
  insertEvent!.run(sessionId, kind, message, detail, Date.now());
}

let rows = 0;
let boundary = 0;
try {
  insertSession = sqlite.prepare(
    'INSERT INTO issue_session (project_path, issue_number, issue_title, issue_url, state, branch_name, pr_url, feedback_rounds, created_at, updated_at)' +
      ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
  );
  insertEvent = sqlite.prepare('INSERT INTO issue_event (session_id, kind, message, detail, created_at) VALUES (?, ?, ?, ?, ?)');
  sqlite.transaction(() => {
    const wait = session(MAIN, 9001, '설계 확인 대기 이슈', 'DESIGN_WAIT', null, null, 0);
    const review = session(MAIN, 9002, '변경 확인 대기 이슈 PR 있음', 'REVIEW_WAIT', 'pull/9002', 'fix/9002', 1);
    const done = session(MAIN, 9003, '완료된 이슈 이벤트 많음', 'DONE', 'pull/9003', 'fix/9003', 0);
    session(MAIN, 9004, '실패한 이슈 PR 없음', 'FAILED', null, null, 0);
    session('qa-group/qa-boundary', 9005, `🚀 긴 제목 ${'가'.repeat(300)} <b>&"'`, 'DONE', 'pull/9005', 'fix/9005', 0);
    session('qa-group/qa-boundary', 9006, '', 'ABORTED', null, null, 0);
    rows += 6;
    boundary += 2;
    for (const k of KINDS) {
      event(review, k, `${k === 'REMOTE' ? '원격 이벤트 ' : '이벤트 '}${k}`, `상세 ${k}`);
    }
    event(wait, 'STATE', '설계 확인 대기', 'DESIGN_WAIT');
    rows += KINDS.length + 1;
    const rng = mulberry32(SEED);
    for (let i = 0; i < HEAVY_EVENTS; i++) {
      event(done, KINDS[Math.floor(rng() * KINDS.length)]!, `활동 ${i}`, null);
    }
    rows += HEAVY_EVENTS;
    for (let i = 1; i <= BULK; i++) {
      const pr = rng() < 0.5;
      session('qa-group/qa-bulk', i, `대량 세션 ${i}`, 'DONE', pr ? `pull/${i}` : null, null, 0);
      rows++;
    }
  })();
} finally {
  insertSession?.finalize();
  insertEvent?.finalize();
  database.close();
}
console.log(`seed: ${rows} rows, boundary ${boundary} (${join(home, 'dev-agent.db')})`);
