import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

import type { SkillView } from '../api/settings.ts';

/**
 * 플랫폼 스킬: 에이전트에게 주는 재사용 가능한 작업 지침(이름 + 한 줄 설명 + 본문). Java `AgentSkill` 과 같은 규칙이다.
 * 적용 단계({@link STAGES})를 골라 두면 그 단계의 시스템 프롬프트에 실린다. 짧은 본문은 그대로, 긴 본문은 설명만 싣고
 * 필요할 때 파일(`<작업 디렉터리>/skills/<name>/SKILL.md`)을 읽게 한다(점진적 공개).
 */

/**
 * 적용 단계 키: analyze(이슈 분석·설계) / fix(코드 수정) / verify(독립 리뷰) / research(질의) / maintain(플랫폼 관리 세션) / workspace(작업 공간 대화)
 * / review(PR 리뷰 규칙 — 3.6.0).
 *
 * `review` 는 다른 단계와 쓰임이 다르다: 세션의 시스템 프롬프트에 실리는 지침이 아니라, PR 리뷰의 「맞춤 규칙 차례」가 변경을 비춰 보는
 * 규칙이 된다({@link SkillService.reviewRules}). 그래서 **고른 스킬만** 리뷰 규칙이다 — 단계를 비운 스킬(「전 단계」)에는 들지 않는다.
 */
export const STAGES: readonly string[] = ['analyze', 'fix', 'verify', 'research', 'maintain', 'workspace', 'review'];

/** PR 리뷰 규칙 단계. */
export const REVIEW_STAGE = 'review';

/** 단계를 비웠을 때의 「전 단계」. 리뷰 규칙은 빼고 센다(커밋 규칙 같은 일반 지침이 리뷰의 판정 규칙이 되지 않게). */
export const DEFAULT_STAGES: readonly string[] = STAGES.filter((s) => s !== REVIEW_STAGE);

/** 이 길이 이하의 본문은 프롬프트에 그대로 싣는다. 넘으면 설명만 싣고 파일을 읽게 한다. */
export const INLINE_MAX = 1500;
export const BODY_MAX = 40_000;
/** 프롬프트에 그대로 싣는 스킬 본문의 합계 상한. 넘는 스킬은 파일 참조로 돌린다. */
export const NOTE_MAX = 6_000;

const NAME = /^[a-z0-9][a-z0-9-]{1,46}$/;

export interface AgentSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  /** 쉼표 구분 단계 키. 비우면 전 단계(리뷰 규칙 제외). */
  readonly stages: string | null;
  readonly enabled: boolean;
  readonly updatedAt: Date;
}

/** 저장할 값(검증을 거친 모양). */
export interface SkillValues {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly stages: string;
  readonly enabled: boolean;
}

/** 저장 요청(화면 입력 그대로). */
export interface SkillInput {
  readonly name?: string | null;
  readonly description?: string | null;
  readonly body?: string | null;
  readonly stages?: string | null;
  readonly enabled?: boolean;
}

/** 적용 단계 목록(아는 키만, 겹치지 않게). 비었으면 전 단계({@link DEFAULT_STAGES} — 리뷰 규칙은 고를 때만). */
export function stageList(stages: string | null | undefined): string[] {
  const out: string[] = [];
  for (const s of (stages ?? '').split(/[,\s]+/)) {
    const k = s.trim().toLowerCase();
    if (STAGES.includes(k) && !out.includes(k)) {
      out.push(k);
    }
  }
  return out.length === 0 ? [...DEFAULT_STAGES] : out;
}

export function appliesTo(s: Pick<AgentSkill, 'enabled' | 'stages'>, stageKey: string): boolean {
  return s.enabled && stageList(s.stages).includes(stageKey);
}

/** 입력을 검증해 저장할 모양으로(공백 정리, 단계는 아는 키만). 받을 수 없으면 {@link InputError}(Java 와 같은 글). */
export function validate(input: SkillInput): SkillValues {
  const name = (input.name ?? '').trim();
  if (!NAME.test(name)) {
    throw new InputError('이름은 영소문자·숫자·하이픈 2~47자여야 합니다(예: commit-convention).');
  }
  if ((input.description ?? '').trim() === '') {
    throw new InputError('설명을 입력하세요(언제 쓰는 스킬인지 한 줄 — 에이전트가 이 문장을 보고 쓸지 정합니다).');
  }
  const description = input.description!.trim().replace(/\s+/g, ' ');
  if (description.length > 300) {
    throw new InputError('설명은 300자 이내로 쓰세요.');
  }
  if ((input.body ?? '').trim() === '') {
    throw new InputError('본문(지침)을 입력하세요.');
  }
  if (input.body!.length > BODY_MAX) {
    throw new InputError(`본문이 너무 깁니다(${BODY_MAX}자 이내).`);
  }
  return { name, description, body: input.body!.trim(), stages: stageList(input.stages).join(','), enabled: input.enabled ?? true };
}

/** 화면용 모양(Java `SkillController.list` 의 항목과 같은 키). */
export function skillView(s: AgentSkill): SkillView {
  return {
    name: s.name,
    description: s.description,
    body: s.body,
    stages: stageList(s.stages),
    enabled: s.enabled,
    chars: s.body.length,
    updatedAt: s.updatedAt.toISOString(),
  };
}
