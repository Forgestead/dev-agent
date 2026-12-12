import { isBlank } from '@forgestead/agent-core/config/env.ts';
import { log } from '@forgestead/agent-core/log.ts';

/** 고를 수 있는 메신저 어댑터. 새 어댑터를 더하면 여기와 조립(`boot/services.ts`)에 더한다. */
export const MESSENGERS: readonly string[] = ['none', 'telegram'];

/**
 * 포트 구현체 고르기(`PLATFORM_*`, Java 와 같은 키). 화면에서 바꾸지 않는다(`.env` + 재시작).
 * 코딩 에이전트(`PLATFORM_CODING_AGENT`)는 아직 하나뿐이라 읽지 않는다(Agent SDK 어댑터).
 */
export interface PlatformConfig {
  /** 메신저 어댑터: none(기본 — 화면만) | telegram */
  readonly messenger: string;
}

export function platformConfig(get: (key: string) => string | undefined): PlatformConfig {
  const raw = get('PLATFORM_MESSENGER');
  const messenger = isBlank(raw) ? 'none' : raw.trim().toLowerCase();
  if (!MESSENGERS.includes(messenger)) {
    // Java 는 모르는 값이면 기동이 실패했다. 여기서는 메신저 없이 띄우고 알린다(화면은 쓸 수 있게)
    log.warn(`PLATFORM_MESSENGER=${messenger} 는 모르는 메신저입니다(${MESSENGERS.join(' | ')}) — 메신저 없이 시작합니다.`);
    return { messenger: 'none' };
  }
  return { messenger };
}
