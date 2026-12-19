import { log } from '@forgestead/agent-core/log.ts';
import { desc, sql } from 'drizzle-orm';

import type { Db } from '../db/open.ts';
import { notification } from '../db/schema.ts';

/**
 * 알림함 기록(`notification`). 사용자가 알아야 할 일은 메신저 전송과 별개로 여기에 남긴다
 * (메신저는 활용하되 의존하지 않는다). 읽음 여부는 서버가 모른다 — 브라우저가 기억한다.
 *
 * 저장에 실패해도 예외를 던지지 않는다(알림 때문에 본 작업이 멈추면 안 된다).
 */

export type Notice = typeof notification.$inferSelect;

/** 넣을 알림. */
export interface NewNotice {
  /** issue · research · workspace · maintain · system */
  readonly kind: string;
  /** info · ok · warn · err · wait(사용자의 확인을 기다림) */
  readonly level: string;
  readonly title: string;
  readonly body: string | null;
  readonly link: string | null;
}

/** 남겨 두는 건수. */
export const KEEP = 200;
/** 화면에 내려 주는 건수. */
const SHOW = 60;
const PRUNE_EVERY = 50;
const TITLE_MAX = 160;
const BODY_MAX = 600;

export class Notifications {
  readonly #db: Db;
  readonly #now: () => number;
  #cache: Notice[] | null = null;
  #sinceInsert = 0;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  add(kind: string, level: string, title: string, body: string | null = null, link: string | null = null): void {
    this.#add({ kind, level, title, body, link });
  }

  /** 이슈 에이전트의 안내문(첫 줄 = 제목)을 알림으로 남긴다. 명령에 대한 되받아치기 같은 것은 건너뛴다. */
  addIssue(text: string | null): void {
    this.#add(issueNotice(text));
  }

  /** 최근 알림(최신순). */
  recent(): readonly Notice[] {
    if (this.#cache === null) {
      try {
        this.#cache = this.#db.select().from(notification).orderBy(desc(notification.id)).limit(SHOW).all();
      } catch (e) {
        log.warn(`알림 조회 실패: ${(e as Error).message}`);
        return [];
      }
    }
    return this.#cache;
  }

  #add(n: NewNotice | null): void {
    if (n === null || n.title.trim() === '') {
      return;
    }
    try {
      const body = n.body === null || n.body.trim() === '' ? null : cut(n.body.trim(), BODY_MAX);
      this.#db
        .insert(notification)
        .values({
          kind: n.kind,
          level: n.level,
          title: cut(n.title.trim(), TITLE_MAX),
          body,
          link: n.link,
          createdAt: new Date(this.#now()),
        })
        .run();
      this.#cache = null;
      if (++this.#sinceInsert >= PRUNE_EVERY) {
        this.#sinceInsert = 0;
        this.#prune();
      }
    } catch (e) {
      log.warn(`알림 기록 실패(무시): ${(e as Error).message}`);
    }
  }

  /** 최근 `KEEP` 건만 남긴다. */
  #prune(): void {
    this.#db.run(
      sql`delete from ${notification} where ${notification.id} <= (select ${notification.id} from ${notification} order by ${notification.id} desc limit 1 offset ${KEEP})`,
    );
  }
}

// ---------------------------------------------------------------- 이슈 안내문 분류(순수 함수)

/** 이슈 에이전트 안내문을 알림으로. 알림이 아닌 글(되받아치기·나눠 보낸 글의 이어지는 조각·빈 글)은 null. */
export function issueNotice(text: string | null | undefined): NewNotice | null {
  if (text == null) {
    return null;
  }
  let rest = text.trim();
  if (rest.startsWith('[이슈]')) {
    rest = rest.slice(4).trim();
  }
  const nl = rest.indexOf('\n');
  const title = (nl < 0 ? rest : rest.slice(0, nl)).trim();
  if (title === '' || title.startsWith('(관리 페이지 답변)') || title.startsWith('(계속 ')) {
    return null;
  }
  return { kind: 'issue', level: issueLevel(title), title, body: nl < 0 ? null : rest.slice(nl + 1), link: issueLink(rest) };
}

const ISSUE_REF = /([\w.-]+(?:\/[\w.-]+)+#\d+)/;

/** 안내문에 이슈 참조(group/repo#12)가 있으면 그 세션으로 바로 가는 주소(에이전트 화면이 `#ref=` 를 세션으로 푼다), 없으면 대시보드. */
export function issueLink(text: string | null | undefined): string {
  const m = ISSUE_REF.exec(text ?? '');
  return m === null ? '/agent' : `/agent#ref=${encodeURIComponent(m[1]!)}`;
}

/**
 * 이슈 제목의 낱말(「실패」·「중단」)에 끌려가지 않게 맨 앞에서 가르는 첫 줄 머리(정한 것 (o)).
 * 자동 진행 알림(설정 → 이슈 자동화)과 PR 뒤 진행 알림은 기다리지 않으니 info, 병합 대기는 사람을 기다리니 wait.
 */
const LEVEL_PREFIXES: readonly (readonly [string, string])[] = [
  ['병합 대기', 'wait'],
  ['예상하지 못한 병합', 'warn'],
  ['설계안(자동 진행)', 'info'],
  ['수정 완료(자동 진행)', 'info'],
  ['PR 올림', 'info'],
  ['CI 수정 푸시', 'info'],
  ['피드백 반영 푸시', 'info'],
];

export function issueLevel(title: string): string {
  for (const [prefix, level] of LEVEL_PREFIXES) {
    if (title.startsWith(prefix)) {
      return level;
    }
  }
  if (title.includes('실패')) {
    return 'err';
  }
  if (title.includes('⚠') || title.includes('한도') || title.includes('중단') || title.includes('않았습니다')) {
    return 'warn';
  }
  if (
    title.startsWith('설계안') ||
    title.includes('기다리고') ||
    title.includes('선분석 완료') ||
    (title.startsWith('수정 완료 ') && !title.startsWith('수정 완료 —'))
  ) {
    return 'wait'; // 사용자의 확인을 기다리는 알림
  }
  return title.startsWith('완료 ') ? 'ok' : 'info';
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
