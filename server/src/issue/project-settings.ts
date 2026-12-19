import type { ProjectSettingsValues, ProjectSettingsView } from '../api/settings.ts';
import type { Settings } from '../setting/settings.ts';

/**
 * 프로젝트별 설정(`bot_setting.project_settings`): 프로젝트 경로(`owner/repo`) → `{devBranch?, deployBranch?, verifyCommand?, mergeMethod?, autoMergeDeploy?}` JSON 하나.
 * 구성 묶음에 싣는 것은 브랜치 둘과 병합 방식뿐이다(`IssueProjects.branchSettings`·`mergeBranchSettings`) — 검사 명령·`autoMergeDeploy` 는 싣지도 받지도 않는다.
 * 대상 프로젝트에서 빼도 남긴다(다시 넣으면 쓴다). 쓰기는 `IssueProjects` 가 검사를 거쳐 부른다 — 다른 곳에서 이 키를 직접 고치지 않는다.
 */
export const KEY_PROJECT_SETTINGS = 'project_settings';
/** 검사 명령 길이 상한. */
export const VERIFY_COMMAND_MAX = 500;
const BRANCH_MAX = 200;

export type { ProjectSettingsValues } from '../api/settings.ts';

/**
 * PR 병합 방식(§6-4). 저장하지 않으면 auto — 저장소가 허용하는 것 중 merge → squash → rebase(정한 것 (j)).
 * 글은 화면 계약(`api/settings.ts` 의 `ProjectSettingsView.mergeMethod`)과 같다 — 아래 `satisfies` 가 맞춘다.
 */
export type MergeMethod = 'merge' | 'squash' | 'rebase';
export const MERGE_METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'] satisfies readonly NonNullable<
  ProjectSettingsView['mergeMethod']
>[];

export function validMergeMethod(v: unknown): v is MergeMethod {
  return typeof v === 'string' && (MERGE_METHODS as readonly string[]).includes(v);
}

/** 프로젝트 경로의 표기 정리: 앞뒤 공백을 떼고, 그다음 앞뒤의 `/` 를 뗀다(`IssueProjects` 가 받는 경로를 다루는 규칙). */
export function trimProjectPath(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/^\/+|\/+$/g, '');
}

/** 같은 프로젝트인가(표기 정리 뒤 대소문자 무시 — GitHub 저장소 이름은 대소문자를 가리지 않는다). */
export function sameProject(a: string | null | undefined, b: string | null | undefined): boolean {
  return trimProjectPath(a).toLowerCase() === trimProjectPath(b).toLowerCase();
}

/** 쓰기에 받는 값(묶음·DB 에서 온 모르는 모양도 받는다 — 검사를 통과한 것만 남긴다). */
export interface RawValues {
  readonly devBranch?: unknown;
  readonly deployBranch?: unknown;
  readonly verifyCommand?: unknown;
  readonly mergeMethod?: unknown;
  readonly autoMergeDeploy?: unknown;
}

/** 저장된 프로젝트 설정 전체. 형식이 틀린 값(손으로 고친 DB 등)은 빼고 읽는다. 돌려주는 객체는 고쳐도 된다(매번 새로 만든다). */
export function readProjectSettings(settings: Pick<Settings, 'get'>): Record<string, ProjectSettingsValues> {
  const raw = settings.get(KEY_PROJECT_SETTINGS);
  if (raw === null || raw.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) {
    return {};
  }
  const out: Record<string, ProjectSettingsValues> = {};
  for (const [path, value] of Object.entries(parsed)) {
    if (isRecord(value)) {
      const clean = cleanValues(value);
      if (Object.keys(clean).length > 0) {
        out[path] = clean;
      }
    }
  }
  return out;
}

/** 한 프로젝트의 설정(경로는 `sameProject` 로 견준다 — 앞뒤 빗금·대소문자 무시). 없으면 빈 객체. */
export function projectSettingsOf(settings: Pick<Settings, 'get'>, path: string): ProjectSettingsValues {
  const all = readProjectSettings(settings);
  const key = Object.keys(all).find((k) => sameProject(k, path));
  return key === undefined ? {} : all[key]!;
}

/** 한 프로젝트의 설정을 통째로 바꾼다(빈 값·틀린 값은 빼고, 다 비면 항목을 지운다). 같은 경로의 다른 표기 항목도 지운다. */
export function writeProjectSettings(settings: Pick<Settings, 'get' | 'set'>, path: string, values: RawValues): void {
  const all = readProjectSettings(settings);
  for (const k of Object.keys(all)) {
    if (sameProject(k, path)) {
      delete all[k];
    }
  }
  const clean = cleanValues(values);
  if (Object.keys(clean).length > 0) {
    all[trimProjectPath(path)] = clean;
  }
  settings.set(KEY_PROJECT_SETTINGS, JSON.stringify(all));
}

/**
 * 받을 브랜치 이름: 영문·숫자·`._/-`, 200자까지, 앞이 `-`·`/` 가 아니고 끝이 `/`·`.`·`.lock` 이 아니며
 * `..`·`//` 가 없고 `.` 로 시작하는 조각이 없다(git 의 ref 이름 규칙 중 쓰일 만한 것만 받는다).
 */
export function validBranchName(name: string): boolean {
  if (name === '' || name.length > BRANCH_MAX || !/^[\w./-]+$/.test(name)) {
    return false;
  }
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) {
    return false;
  }
  if (name.includes('..') || name.includes('//')) {
    return false;
  }
  return name.split('/').every((part) => part !== '' && !part.startsWith('.'));
}

/** 받을 검사 명령: 비지 않은 한 줄, 500자까지. */
export function validVerifyCommand(command: string): boolean {
  return command !== '' && command.length <= VERIFY_COMMAND_MAX && !/[\r\n\0]/.test(command);
}

function cleanValues(v: RawValues): ProjectSettingsValues {
  const out: { devBranch?: string; deployBranch?: string; verifyCommand?: string; mergeMethod?: MergeMethod; autoMergeDeploy?: boolean } =
    {};
  for (const key of ['devBranch', 'deployBranch'] as const) {
    const b = v[key];
    if (typeof b === 'string' && validBranchName(b.trim())) {
      out[key] = b.trim();
    }
  }
  const c = v.verifyCommand;
  if (typeof c === 'string' && validVerifyCommand(c.trim())) {
    out.verifyCommand = c.trim();
  }
  if (validMergeMethod(v.mergeMethod)) {
    out.mergeMethod = v.mergeMethod;
  }
  if (v.autoMergeDeploy === true) {
    out.autoMergeDeploy = true; // 꺼짐은 적지 않는다(없음 = 꺼짐)
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
