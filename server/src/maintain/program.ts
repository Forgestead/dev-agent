import { realPathOr } from '@forgestead/agent-core/platform/real-path.ts';
import { isCompiled, type RunningProgram, thisProgram } from '@forgestead/agent-core/platform/running-build.ts';
import { dirname, resolve } from 'node:path';

/**
 * 플랫폼 관리 창의 「재시작 적용」이 보는 이 프로세스.
 * dev 는 소스로 돌 때 공통 코어도 소스(`node_modules` 안의 `src`)로 읽는다. 그래서 `bun install` 로 core 판만 바뀌어도
 * 다시 띄워야 반영된다. dev 와 core 두 폴더를 core `thisProgram` 에 함께 넘긴다(core 0.1.3 부터 폴더를 여럿 받는다).
 * 실행 파일로 돌면 core 의 판단(실행 파일이 바뀌었는가)을 그대로 쓴다.
 */

/** dev 의 소스 폴더(`server/src`, 이 파일의 한 단계 위). */
export const DEV_SOURCE_DIR = resolve(import.meta.dir, '..');

/** core 의 소스 폴더 바로 아래에 있는 모듈. 이것을 모듈 해석으로 찾아 폴더를 얻는다. */
const CORE_ANCHOR = '@forgestead/agent-core/log.ts';

/**
 * 공통 코어의 소스 폴더(`src`). `node_modules` 경로를 박지 않고 모듈 해석으로 찾는다.
 * 링크를 푼 실제 경로다. `bun link` 로 core 저장소를 링크했으면 그 저장소의 `src` 다.
 */
export function coreSourceDir(from: string = import.meta.dir): string {
  return realPathOr(dirname(Bun.resolveSync(CORE_ANCHOR, from)));
}

/** 소스 실행에서 볼 폴더: dev `server/src` 와 core `src`. */
export function sourceDirs(): string[] {
  return [DEV_SOURCE_DIR, coreSourceDir()];
}

export interface DevProgramOptions {
  /** 소스 실행에서 볼 폴더(기본 `sourceDirs`). 시험이 바꾼다. */
  readonly dirs?: () => readonly string[];
  /** 실행 파일로 도는가(기본 core `isCompiled()`). 시험이 바꾼다. */
  readonly compiled?: boolean;
}

/**
 * 이 프로세스. 소스로 돌면 dev 와 core 두 폴더 중 가장 새 시각이 띄운 뒤인지 본다(못 읽는 폴더는 건너뛴다).
 * 실행 파일로 돌면 폴더를 찾지 않고 core `thisProgram` 의 실행 파일 판단을 그대로 쓴다.
 */
export function devProgram(options: DevProgramOptions = {}): RunningProgram {
  if (options.compiled ?? isCompiled()) {
    return thisProgram(DEV_SOURCE_DIR);
  }
  return thisProgram((options.dirs ?? sourceDirs)());
}
