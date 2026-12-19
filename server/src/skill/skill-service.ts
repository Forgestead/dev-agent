import { mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { log } from '@forgestead/agent-core/log.ts';

import type { Settings } from '../setting/settings.ts';
import { DEFAULT_SKILLS } from './default-skills.ts';
import { type AgentSkill, appliesTo, INLINE_MAX, NOTE_MAX, REVIEW_STAGE, type SkillInput, validate } from './skill.ts';
import type { SkillStore } from './skill-store.ts';

/** PR 리뷰의 맞춤 규칙으로 넘기는 글의 상한(리뷰마다 프롬프트에 그대로 실린다). */
export const REVIEW_RULES_MAX = 6_000;

/** 기본 스킬을 이미 심었다는 표시(`bot_setting`). 있으면 다시 심지 않는다 — 사용자가 지운 스킬이 재시작 때 되살아나지 않게. */
export const SEEDED_KEY = 'skills_seeded';

/**
 * 플랫폼 스킬 관리(등록·수정·삭제)와 프롬프트 주입(Java `SkillService` 와 같은 글).
 *
 * Claude Code 의 네이티브 스킬(`.claude/skills`)을 쓰지 않는다: 네이티브 스킬은 Claude Code 전용이라 다른 코딩 에이전트 구현체로
 * 바꾸면 사라진다. 그래서 스킬을 플랫폼이 갖고, 구현체가 실행 때 {@link promptNote} 를 시스템 프롬프트에 덧붙인다
 * (Agent SDK 어댑터는 조립에서 받는 `skillNote`).
 *
 * 저장은 DB(`agent_skill`)가 원본이고, 긴 본문을 에이전트가 읽을 수 있게 `<dir>/<name>/SKILL.md` 로도 내보낸다.
 */
export class SkillService {
  readonly #store: SkillStore;
  readonly #settings: Pick<Settings, 'get' | 'set'>;
  readonly #dir: string;
  #cache: AgentSkill[] = [];

  /** @param dir 스킬 파일을 내보낼 폴더(작업 디렉터리 아래 `skills`). */
  constructor(store: SkillStore, settings: Pick<Settings, 'get' | 'set'>, dir: string) {
    this.#store = store;
    this.#settings = settings;
    this.#dir = dir;
  }

  /** 기동: 기본 스킬을 (처음 한 번) 심고 목록·파일을 맞춘다. 실패해도 스킬 없이 진행한다. */
  start(): void {
    try {
      this.#seedDefaults();
      this.#reload();
    } catch (e) {
      log.warn(`스킬 준비 실패(스킬 없이 진행): ${String(e)}`);
    }
  }

  /**
   * 기본 스킬을 설치당 한 번만 심는다. 같은 이름이 이미 있으면 건드리지 않고, 심은 뒤에는 표시를 남겨 사용자가 고치거나 지운 것을
   * 되돌리지 않는다.
   */
  #seedDefaults(): void {
    if (this.#settings.get(SEEDED_KEY) !== null) {
      return;
    }
    const n = this.#insertDefaults();
    this.#settings.set(SEEDED_KEY, '1');
    log.info(`기본 스킬 ${n}개를 넣었습니다(설정 탭 「스킬」에서 수정·끄기·삭제 가능)`);
  }

  /** 화면의 「기본 스킬 다시 넣기」: 지워서 없는 기본 스킬만 다시 넣는다(있는 것은 그대로). 넣은 개수. */
  restoreDefaults(): number {
    const n = this.#insertDefaults();
    this.#settings.set(SEEDED_KEY, '1');
    this.#reload();
    return n;
  }

  #insertDefaults(): number {
    let n = 0;
    for (const s of DEFAULT_SKILLS) {
      if (this.#store.insertIfAbsent(validate(s))) {
        n++;
      }
    }
    return n;
  }

  list(): readonly AgentSkill[] {
    return this.#cache;
  }

  /**
   * PR 리뷰 규칙(단계 `review` 를 고른 켜진 스킬)이 바뀌었을 때 부를 것(조립이 자동 병합 정책 기록 `MergePolicyLog.weakened` 를 끼운다).
   * 있던 규칙을 고치거나 끄거나 지우면 리뷰가 덜 짚을 수 있다 — 그 전에 PR 을 올린 세션은 자동 병합 관문이 사람에게 넘긴다(3.7.0).
   * 리뷰에 싣던 규칙 절(`## 이름` + 본문)이 하나라도 그대로 남지 않았을 때만 부른다: 규칙을 새로 더한 것은 부르지 않고,
   * 더한 규칙이 상한을 채워 앞의 규칙이 밀려났으면 부른다(PR #33 리뷰).
   */
  setOnReviewRulesChange(fn: ((what: string) => void) | null): void {
    this.#onReviewRulesChange = fn;
  }

  #onReviewRulesChange: ((what: string) => void) | null = null;

  /** 등록·수정(이름이 같으면 덮어쓴다). 받을 수 없는 입력은 `InputError`. 다음 에이전트 실행부터 반영. 저장한 이름을 돌려준다. */
  save(input: SkillInput): string {
    const v = validate(input);
    const before = this.#reviewRuleParts().parts;
    this.#store.upsert(v);
    this.#reload();
    this.#reviewRulesChanged(before, `PR 리뷰 규칙 스킬 '${v.name}' 저장`);
    return v.name;
  }

  delete(name: string): boolean {
    const before = this.#reviewRuleParts().parts;
    const removed = this.#store.delete(name);
    this.#reload();
    this.#reviewRulesChanged(before, `PR 리뷰 규칙 스킬 '${name}' 삭제`);
    return removed;
  }

  #reviewRulesChanged(before: readonly string[], what: string): void {
    const after = new Set(this.#reviewRuleParts().parts);
    if (before.some((part) => !after.has(part))) {
      this.#onReviewRulesChange?.(what);
    }
  }

  /**
   * 단계에 적용되는 스킬 + 이름으로 따로 고른 스킬(작업 공간마다 고른 것 — 단계와 무관하게 싣는다)을 시스템 프롬프트용 블록으로.
   * 없으면 빈 글. 꺼 둔 스킬은 골라도 싣지 않는다.
   *
   * @param stageKey analyze | fix | verify | research | maintain | workspace (`review` 는 프롬프트에 싣지 않는다 — {@link reviewRules})
   */
  promptNote(stageKey: string, extraNames: readonly string[] = []): string {
    const skills = this.#cache.filter((s) => appliesTo(s, stageKey) || (s.enabled && extraNames.includes(s.name)));
    if (skills.length === 0) {
      return '';
    }
    let out = '플랫폼 스킬(관리자가 등록한 작업 지침). 설명이 지금 작업에 해당하면 그 지침을 따르세요.';
    for (const s of skills) {
      out += `\n\n### 스킬: ${s.name}\n언제: ${s.description}`;
      // 실을 분량을 묶는다(모든 실행에 붙는다)
      if (s.body.length <= INLINE_MAX && out.length + s.body.length <= NOTE_MAX) {
        out += `\n${s.body}`;
      } else {
        out += `\n지침 전문은 길어서 파일에 있습니다. 이 스킬이 필요하면 먼저 Read 로 읽으세요: ${this.file(s.name).replaceAll('\\', '/')}`;
      }
    }
    return out;
  }

  /**
   * PR 리뷰의 맞춤 규칙: 단계에 `review` 를 **고른** 켜진 스킬의 본문을 `## <이름>` 아래에 이어 붙인 글. 없으면 null(규칙 차례를 돌리지 않는다).
   * 상한({@link REVIEW_RULES_MAX})은 **스킬 경계에서** 지킨다: 목록 순서(이름순)대로 통째로 들어가는 스킬까지만 싣고, 넘치는 스킬부터는
   * 싣지 않는다(뒤의 짧은 스킬로 건너뛰지 않는다 — 무엇이 빠졌는지 알기 쉽게). 규칙 문장 중간에서 자르면 뜻이 바뀐다
   * (「X 를 하지 말 것, 단 Y 면 예외」→「X 를 하지 말 것」). 첫 스킬 하나가 상한을 넘을 때만 그것을 잘라 싣는다(규칙이 하나도 없는 것보다 낫다).
   * 싣지 않은 규칙은 검토되지 않는다 — 로그에 이름을 남긴다. 규칙은 짧게 쓴다.
   */
  reviewRules(): string | null {
    const { parts, dropped, cut } = this.#reviewRuleParts();
    if (parts.length === 0) {
      return null;
    }
    if (cut !== null) {
      log.warn(`PR 리뷰 규칙 스킬 '${cut}' 이 상한(${REVIEW_RULES_MAX}자)을 넘어 앞부분만 실었습니다.`);
    }
    if (dropped.length > 0) {
      log.warn(`PR 리뷰 규칙이 상한(${REVIEW_RULES_MAX}자)을 넘어 스킬 ${dropped.length}개를 싣지 않았습니다: ${dropped.join(', ')}`);
    }
    return parts.join('\n\n');
  }

  /** {@link reviewRules} 가 싣는 절들(로그 없이 — 저장·삭제 전후를 견줄 때도 쓴다). `cut` = 상한을 넘어 잘라 실은 첫 스킬의 이름. */
  #reviewRuleParts(): { parts: string[]; dropped: string[]; cut: string | null } {
    const parts: string[] = [];
    const dropped: string[] = [];
    let cut: string | null = null;
    let size = 0;
    let full = false;
    for (const s of this.#cache.filter((x) => appliesTo(x, REVIEW_STAGE))) {
      const part = `## ${s.name}\n${s.body.trim()}`;
      const next = size + (parts.length === 0 ? 0 : 2) + part.length;
      if (!full && next <= REVIEW_RULES_MAX) {
        parts.push(part);
        size = next;
        continue;
      }
      full = true;
      if (parts.length === 0) {
        parts.push(part.slice(0, REVIEW_RULES_MAX));
        cut = s.name;
      } else {
        dropped.push(s.name);
      }
    }
    return { parts, dropped, cut };
  }

  file(name: string): string {
    return join(this.#dir, name, 'SKILL.md');
  }

  /**
   * DB → 캐시 → 파일 동기화. 파일이 실패해도 프롬프트 주입은 계속한다.
   * 지우는 것은 **이 인스턴스의 목록에서 빠진 스킬의 폴더만**이다 — 같은 작업 디렉터리를 쓰는 다른 인스턴스(전환 동안의 Java 앱,
   * `ISSUE_WORK_DIR` 를 OS 환경에 둔 채 돌린 `--check`)의 스킬 파일을 지우지 않게(Java 는 목록에 없는 폴더를 모두 지웠다).
   */
  #reload(): void {
    const before = new Set(this.#cache.map((s) => s.name));
    const all = this.#store.findAll();
    this.#cache = all;
    try {
      mkdirSync(this.#dir, { recursive: true });
      for (const s of all) {
        mkdirSync(join(this.#dir, s.name), { recursive: true });
        writeFileSync(this.file(s.name), `---\nname: ${s.name}\ndescription: ${s.description}\n---\n\n${s.body}\n`, 'utf8');
      }
      const names = new Set(all.map((s) => s.name));
      for (const gone of [...before].filter((n) => !names.has(n))) {
        const p = join(this.#dir, gone);
        // 내보낸 파일만 지운다 — 사용자가 그 폴더에 둔 다른 파일이 있으면 폴더는 남는다
        rmSync(join(p, 'SKILL.md'), { force: true });
        try {
          rmdirSync(p);
        } catch {
          // 비어 있지 않거나 이미 없다
        }
      }
    } catch (e) {
      log.warn(`스킬 파일 동기화 실패(프롬프트 주입은 계속): ${String(e)}`);
    }
  }
}
