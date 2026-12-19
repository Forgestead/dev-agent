import { resolve } from 'node:path';

import {
  coreSourceDir,
  isCompiled,
  newestMtime,
  type RunningProgram,
  SOURCE_EXTENSIONS,
  thisProgram,
} from '@forgestead/agent-core/platform/running-build.ts';

/**
 * 플랫폼 관리 창의 「재시작 적용」이 보는 이 프로세스.
 * dev 는 소스로 돌 때 공통 코어도 소스(`node_modules` 안의 `src`, core `coreSourceDir()`)로 읽는다.
 * 그래서 `bun install` 로 core 판만 바뀌어도 다시 띄워야 반영된다. 이 파일이 두 폴더를 함께 본다.
 * 실행 파일로 돌면 core 의 판단(실행 파일이 바뀌었는가)을 그대로 쓴다.
 */

/** dev 의 소스 폴더(`server/src`, 이 파일의 한 단계 위). */
export const DEV_SOURCE_DIR = resolve(import.meta.dir, '..');

/** 소스 실행에서 볼 폴더: dev `server/src` 와 core `src`(링크를 푼 실제 경로, `bun link` 면 그 저장소의 `src`). */
export function sourceDirs(): string[] {
  return [DEV_SOURCE_DIR, coreSourceDir()];
}

/** 폴더들 중 가장 늦게 고친 소스 파일의 시각. 하나도 못 읽으면 null. */
function newestOf(dirs: readonly string[]): number | null {
  let newest: number | null = null;
  for (const dir of dirs) {
    const t = newestMtime(dir, SOURCE_EXTENSIONS);
    if (t !== null && (newest === null || t > newest)) {
      newest = t;
    }
  }
  return newest;
}

export interface DevProgramOptions {
  /** 소스 실행에서 볼 폴더(기본 `sourceDirs`). 시험이 바꾼다. */
  readonly dirs?: () => readonly string[];
  /** 실행 파일로 도는가(기본 core `isCompiled()`). 시험이 바꾼다. */
  readonly compiled?: boolean;
}

/**
 * 이 프로세스. 소스로 돌면 dev 와 core 두 폴더 중 가장 새 시각이 띄운 뒤인지 본다.
 * 실행 파일로 돌면 폴더를 찾지 않고 core `thisProgram` 을 그대로 돌려준다.
 */
export function devProgram(options: DevProgramOptions = {}): RunningProgram {
  const base = thisProgram(DEV_SOURCE_DIR);
  if (options.compiled ?? isCompiled()) {
    return base;
  }
  const dirs = options.dirs ?? sourceDirs;
  const built = () => newestOf(dirs());
  return {
    startedAt: base.startedAt,
    builtAt: built,
    changed: () => (built() ?? 0) > base.startedAt,
  };
}
