/**
 * 연동(포트 구현체) 상태 API 의 모양 — 서버(`http/platform-routes.ts`)와 화면이 함께 쓴다.
 * 한 포트의 상태(`PortHealth`)와 연결 테스트 결과(`TestResult`)는 core `api/platform.ts` 에 있고 여기서 다시 내보낸다.
 */
import type { PortHealth } from '@forgestead/agent-core/api/platform.ts';

export type { HealthStatus, PortHealth, TestResult } from '@forgestead/agent-core/api/platform.ts';

/** 연동 카드의 한 줄. */
export interface PortEntry extends PortHealth {
  /** messenger · agent */
  readonly port: string;
  readonly label: string;
  readonly role: string;
  /** 구현체를 고르는 설정 키(고를 구현체가 하나뿐이면 null — 코딩 에이전트는 Agent SDK 어댑터 하나) */
  readonly envKey: string | null;
  readonly testHint: string;
}

/** `GET /api/platform` */
export interface PlatformInfo {
  readonly ports: readonly PortEntry[];
  /** 예전 형식(구현체 이름만) */
  readonly messenger: string;
  readonly codingAgent: string;
}
