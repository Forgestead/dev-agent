import { log } from '@forgestead/agent-core/log.ts';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import TEMPLATE from './env.template' with { type: 'text' };

export const ENV_FILE = '.env';

/**
 * 홈에 `.env` 가 없으면 틀을 만든다(첫 기동). 이미 있으면 건드리지 않는다.
 * 토큰이 들어갈 파일이라 소유자만 읽고 쓰게 만든다(Windows 에는 해당 없음).
 * 만들지 못해도 기동은 계속한다 — 설정 없이도 뜬다.
 */
export function ensureEnvFile(home: string): boolean {
  const file = join(home, ENV_FILE);
  if (existsSync(file)) {
    return false;
  }
  try {
    writeFileSync(file, TEMPLATE, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);
    log.info(`설정 파일 틀을 만들었습니다: ${file}`);
    return true;
  } catch (e) {
    log.warn(`설정 파일 틀을 만들지 못했습니다: ${(e as Error).message}`);
    return false;
  }
}

export { TEMPLATE as ENV_TEMPLATE };
