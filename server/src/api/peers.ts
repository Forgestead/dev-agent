/**
 * 위 막대 「플랫폼 전환」 메뉴의 응답 모양 — 서버의 `GET /api/platforms`(core `http/peer-routes.ts`)와 화면이 함께 쓴다.
 * 플랫폼 표(`PLATFORMS`: dev·research·video 의 이름과 라벨)와 타입은 core `api/peers.ts` 에 있고 여기서 다시 내보낸다.
 * 그 파일은 아무것도 가져오지 않는다(화면 묶음에 서버 코드가 딸려 가지 않는다 — `test/api-contract.test.ts`).
 */
export { PLATFORMS, PLATFORMS_PATH } from '@forgestead/agent-core/api/peers.ts';
export type { PlatformId, PlatformStatus, PlatformsResponse } from '@forgestead/agent-core/api/peers.ts';
