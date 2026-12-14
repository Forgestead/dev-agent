import {
  ENV_PEERS,
  ENV_RUN_DIR,
  type PeerOptions,
  type PlatformSelf,
  peerOptionsFromEnv,
} from '@forgestead/agent-core/platform/peers.ts';

/**
 * 떠 있는 플랫폼 찾기(`FORGESTEAD_*`). dev·research·video 세 제품이 같은 키를 쓴다 — 세 제품에 같은 값을 줘야 서로 찾는다.
 * - `FORGESTEAD_RUN_DIR`: 알림 파일 폴더(절대 경로, 앞의 `~/` 는 홈). 비우면 `~/.forgestead/run`.
 * - `FORGESTEAD_PEERS`: `off`(`false`·`no`·`0`)면 알리지도 찾지도 않는다. 시험·e2e·데모 인스턴스가 사용자의 알림을 덮어쓰지 않게.
 * 해석은 core `peerOptionsFromEnv` 가 한다(상대 경로는 경고하고 기본 폴더).
 */
export function peersConfig(get: (key: string) => string | undefined): PeerOptions {
  return peerOptionsFromEnv({ [ENV_RUN_DIR]: get(ENV_RUN_DIR), [ENV_PEERS]: get(ENV_PEERS) });
}

/** 이 제품의 자기 소개 재료. `port` 는 실제로 연 포트(`listen` 이 돌려준 것)를 넣은 설정에서 만든다. */
export function devSelf(config: { readonly version: string; readonly port: number }): PlatformSelf {
  return { id: 'dev', version: config.version, port: config.port };
}
