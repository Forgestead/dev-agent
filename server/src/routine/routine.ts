import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import type { routine } from '../db/schema.ts';
import { EFFORTS, MODELS } from '../research/job.ts';

/**
 * 루틴(예약 질의): 정해 둔 요일·시각마다 같은 질문을 질의 워크플로우에 접수한다.
 * 예) 매주 월요일 09:00 "지난주 변경된 배치 잡 정리". 결과는 질의 탭에 쌓이고, 알림을 켜면 메신저로도 간다.
 *
 * 시각은 **이 PC 의 시간대**로 읽는다(Java 판은 Asia/Seoul 고정이었다). 개인 설치형이라 PC 의 시계가 곧 사용자의 시계다.
 */
export type Routine = typeof routine.$inferSelect;

/** 요일 키(저장 형식). 비우면 매일. */
export const DAYS: readonly string[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
export const MAX_ROUTINES = 50;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 등록·수정 값(화면의 폼). */
export interface RoutineInput {
  readonly name: string | null | undefined;
  readonly question: string | null | undefined;
  readonly projects: string | null | undefined;
  readonly runAt: string | null | undefined;
  readonly days?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  /** null 이면 질의 기본값. */
  readonly verify?: boolean | null;
  readonly notify?: boolean;
  readonly enabled?: boolean;
}

/** 저장할 값(정리를 마친 것). */
export interface RoutineValues {
  readonly name: string;
  readonly question: string;
  readonly projects: string;
  readonly runAt: string;
  /** 쉼표 구분 요일 키. 매일이면 빈 글. */
  readonly days: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly verify: boolean | null;
  readonly notify: boolean;
  readonly enabled: boolean;
}

/** 요일 키 목록(적힌 순서, 겹침·모르는 값 제외). 비면 매일. */
export function dayList(days: string | null | undefined): string[] {
  const out: string[] = [];
  for (const d of (days ?? '').split(/[,\s]+/)) {
    const key = d.trim().toUpperCase();
    if (DAYS.includes(key) && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

/** 쉼표 구분 대상 프로젝트(`group/repo[@branch]`). */
export function projectList(projects: string | null | undefined): string[] {
  return (projects ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
}

/** 그 날의 요일 키(이 PC 의 시간대). */
export function dayKey(at: Date): string {
  return DAYS[(at.getDay() + 6) % 7]!;
}

/** `at` 이 든 날(이 PC 의 시간대)의 `HH:mm` 시각. `plusDays` 만큼 뒤의 날. */
function slotOf(at: Date, runAt: string, plusDays = 0): Date {
  const [h, m] = runAt.split(':').map(Number);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + plusDays, h, m, 0, 0);
}

function before(t: Date | null, slot: Date): boolean {
  return t === null || t.getTime() < slot.getTime();
}

/**
 * 실행할 때인가: 오늘이 대상 요일이고, 오늘의 예약 시각이 지났고, 그 시각 이후로 실행·수정된 적이 없을 때.
 * 놓친 실행(그 시각에 앱이 꺼져 있었음)은 같은 날 안에 켜지면 한 번 따라잡고, 날이 바뀌면 건너뛴다.
 * 수정 시각을 함께 보는 이유: 오후에 "09:00" 루틴을 새로 만들었을 때 곧바로 실행되지 않게.
 */
export function isDue(r: Pick<Routine, 'enabled' | 'runAt' | 'days' | 'lastRunAt' | 'updatedAt'>, now: Date): boolean {
  if (!r.enabled || !TIME.test(r.runAt)) {
    return false;
  }
  const days = dayList(r.days);
  if (days.length > 0 && !days.includes(dayKey(now))) {
    return false;
  }
  const slot = slotOf(now, r.runAt);
  if (now.getTime() < slot.getTime()) {
    return false;
  }
  return before(r.lastRunAt, slot) && before(r.updatedAt, slot);
}

/** 다음 실행 시각(화면 표시용). 꺼져 있거나 시각이 잘못됐으면 null. */
export function nextRun(r: Pick<Routine, 'enabled' | 'runAt' | 'days' | 'lastRunAt' | 'updatedAt'>, now: Date): Date | null {
  if (!r.enabled || !TIME.test(r.runAt)) {
    return null;
  }
  const days = dayList(r.days);
  for (let i = 0; i <= 7; i++) {
    const slot = slotOf(now, r.runAt, i);
    if ((days.length === 0 || days.includes(dayKey(slot))) && (slot.getTime() > now.getTime() || (i === 0 && isDue(r, now)))) {
      return slot;
    }
  }
  return null;
}

function blankToNull(s: string | null | undefined): string | null {
  return s === null || s === undefined || s.trim() === '' ? null : s.trim();
}

/** 입력을 확인하고 저장 형식으로 정리한다. 맞지 않으면 {@link InputError}(글은 Java 판과 같다). */
export function normalize(input: RoutineInput): RoutineValues {
  const name = (input.name ?? '').trim();
  if (name === '' || name.length > 80) {
    throw new InputError('이름을 1~80자로 입력하세요.');
  }
  const question = input.question ?? '';
  if (question.trim() === '') {
    throw new InputError('질문을 입력하세요.');
  }
  if (question.length > 4000) {
    throw new InputError('질문은 4,000자 이하로 입력하세요.');
  }
  const projects = projectList(input.projects);
  if (projects.length === 0) {
    throw new InputError('대상 프로젝트를 하나 이상 고르세요.');
  }
  const runAt = (input.runAt ?? '').trim();
  if (!TIME.test(runAt)) {
    throw new InputError('실행 시각은 HH:mm 형식(예: 09:00)으로 입력하세요.');
  }
  const model = blankToNull(input.model);
  if (model !== null && !MODELS.includes(model)) {
    throw new InputError(`모델은 [${MODELS.join(', ')}] 중 하나여야 합니다.`);
  }
  const effort = blankToNull(input.effort);
  if (effort !== null && !EFFORTS.includes(effort)) {
    throw new InputError(`노력은 [${EFFORTS.join(', ')}] 중 하나여야 합니다.`);
  }
  const days = dayList(input.days);
  return {
    name,
    question: question.trim(),
    projects: projects.join(','),
    runAt,
    days: days.length === 0 || days.length === DAYS.length ? '' : days.join(','), // 7일 모두는 매일과 같다
    model,
    effort,
    verify: input.verify ?? null,
    notify: input.notify ?? false,
    enabled: input.enabled ?? true,
  };
}
