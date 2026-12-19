import type { BundleImportResult, ProjectBranchSettings } from '../api/settings.ts';
import type { RoutineService } from '../routine/routine-service.ts';
import { AGENT_EFFORTS, AGENT_MODELS, type AgentSettings } from '../setting/agent-settings.ts';
import { stageList } from '../skill/skill.ts';
import type { SkillService } from '../skill/skill-service.ts';

/**
 * 구성 묶음(번들) 내보내기·가져오기: 스킬 · 사용자 정의 MCP 서버 · 루틴 · 에이전트 설정(모델·서브/팀 에이전트) · 대상 프로젝트 ·
 * 프로젝트별 개발·배포 브랜치·병합 방식을 JSON 한 파일로(Java `BundleController` 와 같은 모양·글). 다른 PC 에 같은 구성을 옮기거나 팀에 공유할 때 쓴다.
 *
 * **비밀값은 들어가지 않는다** — MCP 서버의 인증 헤더는 저장 단계에서 이미 `${ENV}` 자리표시자만 허용되고(가져올 때도 같은 검증을
 * 탄다), 계정·토큰(`.env`)은 묶음 대상이 아니다. 가져오기는 같은 이름을 덮어쓰고 없는 것은 그대로 둔다(삭제 없음).
 */
export const FORMAT = 'dev-agent-bundle';

/** 묶음에 싣는 MCP 서버 한 건(`mcp_server` 의 열과 같은 이름). */
export interface BundleMcpServer {
  readonly name: string | null;
  readonly type: string | null;
  readonly url: string | null;
  readonly command: string | null;
  readonly args: string | null;
  readonly headers: string | null;
  readonly tools: string | null;
  readonly description: string | null;
  readonly enabled: boolean;
}

/** 묶음이 쓰는 MCP 기능: 등록된 서버 목록과 저장(저장의 검증이 비밀값이 든 헤더를 거부한다 — 받을 수 없으면 예외). */
export interface BundleMcp {
  list(): readonly BundleMcpServer[];
  save(server: BundleMcpServer): void;
}

/**
 * 대상 프로젝트: 지금 목록과 합치기(이 PC 에만 있는 것을 지우지 않는다) + 프로젝트마다 개발·배포 브랜치·병합 방식(검사 명령은 싣지 않는다 —
 * 가져오기가 곧 셸 명령 실행이 된다). 합친 결과 한 줄을 돌려준다.
 */
export interface BundleProjects {
  projects(): readonly string[];
  mergeProjects(incoming: readonly string[]): Promise<string>;
  /** 프로젝트마다 개발·배포 브랜치·병합 방식(검사 명령은 싣지 않는다). */
  branchSettings(): Readonly<Record<string, ProjectBranchSettings>>;
  /** 받은 프로젝트 설정을 합친다. 받을 것이 없으면 null. */
  mergeBranchSettings(incoming: unknown): Promise<string | null>;
}

export interface BundleDeps {
  readonly skills: Pick<SkillService, 'list' | 'save'>;
  readonly mcp: BundleMcp;
  readonly routines: Pick<RoutineService, 'list' | 'save'>;
  readonly agent: AgentSettings;
  readonly projects: BundleProjects;
  readonly now?: () => Date;
}

/** 가져오기 결과(`POST /api/bundle/import` — 모양은 화면과 함께 쓴다). */
export type ImportResult = BundleImportResult;

/** 내려받을 파일 이름의 날짜(이 PC 의 날짜). */
export function bundleFileName(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `dev-agent-bundle-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.json`;
}

export function exportBundle(d: BundleDeps): Record<string, unknown> {
  const now = d.now?.() ?? new Date();
  const m = d.agent.models();
  return {
    format: FORMAT,
    version: 1,
    exportedAt: now.toISOString(),
    skills: d.skills.list().map((s) => ({
      name: s.name,
      description: s.description,
      body: s.body,
      stages: stageList(s.stages).join(','),
      enabled: s.enabled,
    })),
    mcpServers: d.mcp.list().map((s) => ({
      name: s.name,
      type: s.type,
      url: s.url,
      command: s.command,
      args: s.args,
      headers: s.headers,
      tools: s.tools,
      description: s.description,
      enabled: s.enabled,
    })),
    routines: d.routines.list().map((r) => ({
      name: r.name,
      question: r.question,
      projects: r.projects,
      model: r.model,
      effort: r.effort,
      verify: r.verify,
      days: r.days,
      runAt: r.runAt,
      notify: r.notify,
      enabled: r.enabled,
    })),
    settings: {
      designModel: m.designModel,
      designEffort: m.designEffort,
      devModel: m.devModel,
      devEffort: m.devEffort,
      verifyModel: m.verifyModel,
      verifyEffort: m.verifyEffort,
      // 리뷰 모델·노력은 정한 적이 있을 때만 싣는다 — 「정하지 않음」(테스트 값을 따름)인 설치의 실효값을 실으면, 가져온 쪽에서
      // 그 값이 굳어 테스트 모델을 바꿔도 리뷰 모델이 따라가지 않는다
      ...d.agent.reviewOverride(),
      subagents: d.agent.subagents(),
      teams: d.agent.teams(),
      projects: [...d.projects.projects()],
      projectSettings: d.projects.branchSettings(),
    },
  };
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 배열 항목 중 객체만(그 밖은 건너뛴다 — Java 의 JsonNode 순회와 같다). 배열이 아니면 빈 목록. */
function items(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

/** 글 값. 없거나 null 이면 null, 글이 아니면 글로(Java `asText`). */
function text(n: Json, key: string): string | null {
  const v = n[key];
  if (v === undefined || v === null) {
    return null;
  }
  return typeof v === 'string' ? v : typeof v === 'object' ? '' : String(v);
}

/** 참·거짓 값. 읽을 수 없으면 `fallback`(Java `asBoolean(fallback)`). */
function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') {
    return v;
  }
  if (typeof v === 'number') {
    return v !== 0;
  }
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    return t === 'true' ? true : t === 'false' ? false : fallback;
  }
  return fallback;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 묶음 적용. 항목별로 검증해 들어간 것과 거부된 것을 알려 준다(하나가 실패해도 나머지는 적용). */
export async function importBundle(d: BundleDeps, b: unknown): Promise<ImportResult> {
  if (!isObject(b) || b.format !== FORMAT) {
    return { ok: false, result: `Dev Agent 구성 묶음 파일이 아닙니다(format 이 ${FORMAT} 여야 합니다).`, errors: [] };
  }
  const errors: string[] = [];
  let nSkill = 0;
  for (const n of items(b.skills)) {
    const name = text(n, 'name');
    try {
      d.skills.save({
        name,
        description: text(n, 'description'),
        body: text(n, 'body'),
        stages: text(n, 'stages'),
        enabled: bool(n.enabled, true),
      });
      nSkill++;
    } catch (e) {
      errors.push(`스킬 ${name}: ${messageOf(e)}`);
    }
  }
  let nMcp = 0;
  for (const n of items(b.mcpServers)) {
    const server: BundleMcpServer = {
      name: text(n, 'name'),
      type: text(n, 'type'),
      url: text(n, 'url'),
      command: text(n, 'command'),
      args: text(n, 'args'),
      headers: text(n, 'headers'),
      tools: text(n, 'tools'),
      description: text(n, 'description'),
      enabled: bool(n.enabled, true),
    };
    try {
      d.mcp.save(server); // 비밀값이 든 헤더는 여기 검증에서 거부된다
      nMcp++;
    } catch (e) {
      errors.push(`MCP 서버 ${server.name}: ${messageOf(e)}`);
    }
  }
  let nRoutine = 0;
  // 이름 → id: 같은 묶음 안에서 같은 이름이 또 나오면 앞에서 넣은 것을 덮어쓴다(같은 이름은 덮어쓴다는 규칙)
  const ids = new Map(d.routines.list().map((r) => [r.name, r.id]));
  for (const n of items(b.routines)) {
    const name = text(n, 'name');
    try {
      const saved = d.routines.save(ids.get(name ?? '') ?? null, {
        name,
        question: text(n, 'question'),
        projects: text(n, 'projects'),
        model: text(n, 'model'),
        effort: text(n, 'effort'),
        verify: n.verify === undefined || n.verify === null ? null : bool(n.verify, false),
        days: text(n, 'days'),
        runAt: text(n, 'runAt'),
        notify: bool(n.notify, false),
        enabled: bool(n.enabled, true),
      });
      ids.set(saved.name, saved.id);
      nRoutine++;
    } catch (e) {
      errors.push(`루틴 ${name}: ${messageOf(e)}`);
    }
  }
  let settingsApplied = false;
  let projectsNote: string | null = null;
  if (isObject(b.settings)) {
    try {
      projectsNote = await applySettings(d, b.settings);
      settingsApplied = true;
    } catch (e) {
      errors.push(`설정: ${messageOf(e)}`);
    }
  }
  return {
    ok: errors.length === 0,
    result:
      `가져오기 완료 — 스킬 ${nSkill} · MCP 서버 ${nMcp} · 루틴 ${nRoutine}` +
      (settingsApplied ? ' · 에이전트 설정' : '') +
      (errors.length === 0 ? '' : ` (거부 ${errors.length}건)`) +
      (projectsNote === null ? '' : ` · ${projectsNote}`),
    errors,
  };
}

/** 설정을 적용하고, 대상 프로젝트·프로젝트 설정을 합쳤으면 그 결과 한 줄(없으면 null). 모델·노력 값이 하나라도 틀리면 아무것도 바꾸지 않는다. */
async function applySettings(d: BundleDeps, st: Json): Promise<string | null> {
  const cur = d.agent.models();
  const pick = (key: string, current: string, allowed: readonly string[], what: string) => {
    const v = (text(st, key) ?? '').trim().toLowerCase();
    if (v === '') {
      return current;
    }
    if (!allowed.includes(v)) {
      throw new Error(`${what} 값이 올바르지 않습니다: ${v}`);
    }
    return v;
  };
  const next = {
    designModel: pick('designModel', cur.designModel, AGENT_MODELS, '모델'),
    designEffort: pick('designEffort', cur.designEffort, AGENT_EFFORTS, '노력'),
    devModel: pick('devModel', cur.devModel, AGENT_MODELS, '모델'),
    devEffort: pick('devEffort', cur.devEffort, AGENT_EFFORTS, '노력'),
    verifyModel: pick('verifyModel', cur.verifyModel, AGENT_MODELS, '모델'),
    verifyEffort: pick('verifyEffort', cur.verifyEffort, AGENT_EFFORTS, '노력'),
    // 옛 묶음(3.6.0 전)에는 리뷰 칸이 없다 — 없으면 저장하지 않는다(정한 적 없으면 계속 테스트 값을 따른다)
    ...((text(st, 'reviewModel') ?? '').trim() === '' ? {} : { reviewModel: pick('reviewModel', cur.reviewModel, AGENT_MODELS, '모델') }),
    ...((text(st, 'reviewEffort') ?? '').trim() === ''
      ? {}
      : { reviewEffort: pick('reviewEffort', cur.reviewEffort, AGENT_EFFORTS, '노력') }),
  };
  d.agent.setModels(next);
  if (st.subagents !== undefined && st.subagents !== null) {
    d.agent.setSubagents(bool(st.subagents, false));
  }
  if (st.teams !== undefined && st.teams !== null) {
    d.agent.setTeams(bool(st.teams, false));
  }
  // 대상 프로젝트는 합친다(이 PC 에만 있는 프로젝트를 지우지 않는다). 새 대상은 일괄 저장과 같은 규칙으로 확인한다
  const notes: string[] = [];
  if (Array.isArray(st.projects)) {
    notes.push(await d.projects.mergeProjects(st.projects.map((p) => (typeof p === 'string' ? p.trim() : ''))));
  }
  // 프로젝트 설정은 대상 프로젝트를 합친 뒤에 — 새로 들어온 대상의 브랜치도 받게. 개발·배포 브랜치·병합 방식만(검사 명령은 무시)
  if (isObject(st.projectSettings) && Object.keys(st.projectSettings).length > 0) {
    const note = await d.projects.mergeBranchSettings(st.projectSettings);
    if (note !== null) {
      notes.push(note);
    }
  }
  return notes.length === 0 ? null : notes.join(' · ');
}
