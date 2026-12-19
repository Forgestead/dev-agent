import { isBlank } from '@forgestead/agent-core/config/env.ts';
import { log } from '@forgestead/agent-core/log.ts';

import type { McpConfig } from '../config/mcp.ts';
import {
  allowedTools,
  isAllowedPlaceholder,
  type McpServer,
  type McpServerConfig,
  type McpServerInput,
  type McpServerValues,
  placeholdersOf,
  serverConfig,
  usageHint,
  validate,
} from './mcp-server.ts';
import type { McpServerStore } from './mcp-store.ts';

/**
 * 한 세션에 싣는 MCP 구성. 코딩 에이전트 구현체가 받는 모양(Agent SDK 어댑터의 `McpSelection`)과 구조가 같다 —
 * 기능 코드가 어댑터를 가져오지 않게 여기 따로 둔다.
 */
export interface McpSelection {
  /** 서버 이름 → 설정. 비밀값 자리에는 `${ENV}` 자리표시자가 그대로 있다. */
  readonly servers: Readonly<Record<string, McpServerConfig>>;
  /** 허용 목록에 넣을 도구 이름(`mcp__서버__도구` 또는 `mcp__서버`). */
  readonly tools: readonly string[];
  /** 세션 환경에 넣을 자리표시자 값(앱 비밀 키는 빠진다). */
  readonly env: Readonly<Record<string, string>>;
  /** 시스템 프롬프트에 붙일 안내. */
  readonly usageHint: string;
}

/** 작업 공간 설정에서 고를 수 있는 서버 한 건(작업 공간의 `McpChoice` 와 같은 모양). */
export interface McpChoiceView {
  readonly name: string;
  readonly description: string | null;
  /** 꺼 둔 서버도 고를 수는 있다(켜야 실린다). */
  readonly enabled: boolean;
}

/**
 * 사용자 정의 MCP 서버 관리(등록·수정·삭제)와 세션별 구성. Java `McpConfigService` 를 옮긴 것이다.
 *
 * Java 는 저장할 때마다 설정 파일(`mcp-servers.json`, 고른 조합마다 `mcp-servers-<hash>.json`)을 다시 써서 CLI 에 `--mcp-config` 로
 * 넘겼다. Agent SDK 는 `mcpServers` 옵션으로 객체를 받으므로 파일을 쓰지 않는다 — {@link forSession} 이 그 객체를 만든다.
 * 목록은 DB(`mcp_server`)가 원본이고 저장·삭제 때 메모리 목록을 다시 읽는다(Java `rebuild` 자리). 다음 에이전트 실행부터 반영된다.
 */
export class McpService {
  readonly #store: McpServerStore;
  readonly #config: McpConfig;
  #cache: McpServer[] = [];

  constructor(store: McpServerStore, config: McpConfig) {
    this.#store = store;
    this.#config = config;
    this.#reload();
  }

  /** 등록된 서버 전부(사용 안 함 포함, 이름 순). 화면·구성 묶음용. */
  list(): readonly McpServer[] {
    return this.#cache;
  }

  /** 등록·수정(이름이 같으면 덮어쓴다). 받을 수 없는 입력은 `InputError`. 저장한 값(정리된 모양)을 돌려준다. */
  save(input: McpServerInput): McpServerValues {
    const v = validate(input);
    this.#store.upsert(v);
    this.#reload();
    return v;
  }

  delete(name: string): boolean {
    const removed = this.#store.delete(name);
    this.#reload();
    return removed;
  }

  /**
   * 이 서버의 자리표시자 중 세션에 값을 줄 수 없는 이름(설정에 값이 없거나 비었다 — 또는 앱 비밀이라 넘기지 않는다).
   * 화면의 「env 없음」 표시. 이름만 돌려주고 값은 싣지 않는다.
   */
  missingEnv(s: Pick<McpServer, 'url' | 'headers' | 'args' | 'command'>): string[] {
    return placeholdersOf(s).filter((n) => !isAllowedPlaceholder(n) || isBlank(this.#config.env(n)));
  }

  /** 세션에 실을 수 있는 서버(사용 중인 것) 이름. 기능이 꺼져 있으면 없다. 고른 목록이 없는 옛 작업 공간이 「전부」로 쓴다. */
  serverNames(): string[] {
    return this.#active().map((s) => s.name);
  }

  /** 작업 공간 설정의 선택지(사용 안 함 포함). */
  choices(): McpChoiceView[] {
    return this.#cache.map((s) => ({ name: s.name, description: s.description, enabled: s.enabled }));
  }

  /**
   * 세션에 실을 MCP. `picked` 가 null 이면 기본(`MCP_AGENT_ENABLED` 가 켜져 있으면 사용 중인 서버 전부),
   * 목록이면 그 이름의 서버만(작업 공간처럼 세션마다 고르는 경우 — 사용 중이 아니거나 없는 이름은 빠진다). 실을 것이 없으면 null.
   */
  forSession(picked: readonly string[] | null): McpSelection | null {
    const active = this.#active();
    if (picked === null && !this.#config.agentEnabled) {
      return null;
    }
    const servers = picked === null ? active : active.filter((s) => picked.includes(s.name));
    if (servers.length === 0) {
      return null;
    }
    return {
      servers: Object.fromEntries(servers.map((s) => [s.name, serverConfig(s)])),
      tools: servers.flatMap((s) => allowedTools(s)),
      env: this.#env(servers),
      usageHint: usageHint(servers),
    };
  }

  /** 사용 중인 서버(기능이 꺼져 있으면 없음). */
  #active(): McpServer[] {
    return this.#config.enabled ? this.#cache.filter((s) => s.enabled) : [];
  }

  /** 서버들이 쓰는 `${NAME}` 의 값(설정에 있는 것만). 이미 저장된 서버라도 앱 비밀은 넘기지 않는다. 값은 로그에 쓰지 않는다. */
  #env(servers: readonly McpServer[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const s of servers) {
      let refused = 0;
      for (const name of placeholdersOf(s)) {
        if (!isAllowedPlaceholder(name)) {
          refused++;
          continue;
        }
        const value = this.#config.env(name);
        if (!isBlank(value)) {
          out[name] = value;
        }
      }
      if (refused > 0) {
        // 이름도 적지 않는다: 형식이 틀린 「이름」은 잘못 적어 넣은 비밀값일 수 있다
        log.warn(
          `MCP 서버 '${s.name}' 의 자리표시자 ${refused}개는 허용되지 않아 값을 넘기지 않습니다(서버를 다시 저장하면 이유가 보입니다).`,
        );
      }
    }
    return out;
  }

  #reload(): void {
    try {
      this.#cache = this.#store.findAll();
    } catch (e) {
      log.warn(`사용자 정의 MCP 서버 조회 실패(서버 없이 진행): ${(e as Error).message}`);
      this.#cache = [];
    }
  }
}
