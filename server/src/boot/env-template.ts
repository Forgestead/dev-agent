import { ensureEnvFile as ensureCoreEnvFile } from '@forgestead/agent-core/boot/env-file.ts';

import TEMPLATE from './env.template' with { type: 'text' };

export { ENV_FILE } from '@forgestead/agent-core/boot/env-file.ts';

/**
 * 홈에 `.env` 가 없으면 틀을 만든다(첫 기동, core `ensureEnvFile`). 이미 있으면 건드리지 않는다.
 * 토큰이 들어갈 파일이라 소유자만 읽고 쓰게 만든다(Windows 에는 해당 없음).
 * 만들지 못해도 기동은 계속한다 — 설정 없이도 뜬다.
 */
export function ensureEnvFile(home: string): boolean {
  return ensureCoreEnvFile(home, TEMPLATE);
}

export { TEMPLATE as ENV_TEMPLATE };
