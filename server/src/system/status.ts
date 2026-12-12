import { osName } from '@forgestead/agent-core/platform/os.ts';
import { supervised } from '@forgestead/agent-core/platform/run-mode.ts';

import type { SystemStatus } from '../api/common.ts';
import type { AppConfig } from '../config/config.ts';

/**
 * 기능 모듈이 상태에 보태는 값. 모듈을 옮길 때마다 여기에 연결한다.
 * `/api/system/status` 는 화면이 자주 부르므로 외부 호출을 넣지 않는다.
 */
export interface StatusSources {
  /** 작업 중인 세션 수(줄 서 있는 요청 포함). 0 이 아니면 재시작을 막는다. */
  busy: () => number;
  /** 첫 실행 길잡이: 아직 채우지 않은 핵심 설정. */
  setup: () => string[];
  /** DB 방식 표시. 화면은 `embedded` 를 「내장」으로 보여 준다(홈 폴더의 SQLite 파일이 이것이다). */
  db: () => string;
}

export const NO_SOURCES: StatusSources = {
  busy: () => 0,
  setup: () => [],
  db: () => 'none',
};

export function systemStatus(config: AppConfig, sources: StatusSources): SystemStatus {
  return {
    name: 'Dev Agent',
    version: config.version,
    os: osName(),
    home: config.home,
    runMode: config.runMode,
    supervised: supervised(config.runMode),
    db: sources.db(),
    uptimeSec: Math.floor(process.uptime()),
    busy: sources.busy(),
    setup: sources.setup(),
  };
}
