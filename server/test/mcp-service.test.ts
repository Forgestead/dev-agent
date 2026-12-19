import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { afterEach, describe, expect, test } from 'bun:test';

import type { ClaudeAgentDeps } from '../src/agent/claude/sdk-agent.ts';
import { type McpConfig, mcpConfig } from '../src/config/mcp.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import type { McpServerInput, McpServerValues } from '../src/mcp/mcp-server.ts';
import { McpService } from '../src/mcp/mcp-service.ts';
import { McpServerStore } from '../src/mcp/mcp-store.ts';
import type { WorkspaceCatalog } from '../src/workspace/service.ts';

/** Java `McpCustomOnlyTest`·`McpSessionSelectionTest`·`McpPlaceholderSecurityTest`(값 넘기기)를 옮긴 것 + 저장·삭제·「env 없음」. */

const opened: AppDatabase[] = [];

afterEach(() => {
  for (const d of opened.splice(0)) {
    d.close();
  }
});

const http = (name: string, more: Partial<McpServerInput> = {}): McpServerInput => ({
  name,
  type: 'http',
  url: `http://localhost:9/${name}`,
  enabled: true,
  ...more,
});

interface Setup {
  readonly service: McpService;
  readonly store: McpServerStore;
  readonly config: McpConfig;
}

/** 메모리 DB 에 서버를 (검증을 거쳐) 넣고 서비스를 만든다. `env` 는 자리표시자 값(OS 환경 → .env 자리). */
function setup(
  options: { enabled?: boolean; agentEnabled?: boolean; env?: Record<string, string>; servers?: McpServerInput[] } = {},
): Setup {
  const database = openMemoryDatabase();
  opened.push(database);
  let clock = 1_700_000_000_000;
  const store = new McpServerStore(database.db, () => clock++);
  const env = options.env ?? {};
  const config: McpConfig = { enabled: options.enabled ?? true, agentEnabled: options.agentEnabled ?? true, env: (n) => env[n] };
  const seed = new McpService(store, config);
  for (const s of options.servers ?? []) {
    seed.save(s);
  }
  // 기동 때처럼 DB 에서 읽어 시작한다
  return { service: new McpService(store, config), store, config };
}

describe('설정(MCP_*)', () => {
  test('기본은 둘 다 켜짐, 자리표시자 값은 받은 읽기 함수로', () => {
    const c = mcpConfig((k) => ({ MCP_AGENT_ENABLED: 'false', MY_KEY: 'v' })[k]);
    expect([c.enabled, c.agentEnabled, c.env('MY_KEY'), c.env('NONE')]).toEqual([true, false, 'v', undefined]);
    expect(mcpConfig(() => undefined).agentEnabled).toBe(true);
  });
});

describe('사용자 정의 서버만으로 에이전트 실행에 붙는다(TC-014)', () => {
  test('서버 하나: 설정·도구·안내', () => {
    const { service } = setup({ servers: [http('opensearch', { url: 'http://localhost:9/mcp', tools: 'search, get_mapping' })] });
    const sel = service.forSession(null)!;
    expect(sel).not.toBeNull();
    expect(sel.tools).toEqual(['mcp__opensearch__search', 'mcp__opensearch__get_mapping']);
    expect(service.serverNames()).toEqual(['opensearch']);
    expect(sel.servers).toEqual({ opensearch: { type: 'http', url: 'http://localhost:9/mcp' } });
    expect(sel.usageHint).toContain('opensearch');
    expect(sel.usageHint).not.toContain('운영 데이터');
    expect(sel.env).toEqual({});
  });

  test('설정에는 등록한 서버만(playwright 같은 내장 서버 없음)', () => {
    const sel = setup({ servers: [http('jira')] }).service.forSession(null)!;
    expect(Object.keys(sel.servers)).toEqual(['jira']);
    expect(sel.tools).toEqual(['mcp__jira']);
  });

  test('서버가 없으면 아무것도 싣지 않는다', () => {
    const { service } = setup();
    expect(service.forSession(null)).toBeNull();
    expect(service.forSession(['jira'])).toBeNull();
    expect(service.serverNames()).toEqual([]);
  });

  test('MCP_AGENT_ENABLED=false 면 기본 세션에는 싣지 않는다(고른 세션은 싣는다)', () => {
    const { service } = setup({ agentEnabled: false, servers: [http('jira')] });
    expect(service.forSession(null)).toBeNull();
    expect(service.forSession(['jira'])).not.toBeNull();
    expect(service.serverNames()).toEqual(['jira']);
  });

  test('MCP_ENABLED=false 면 등록한 서버를 어디에도 싣지 않는다(목록은 그대로)', () => {
    const { service } = setup({ enabled: false, servers: [http('jira')] });
    expect(service.forSession(null)).toBeNull();
    expect(service.forSession(['jira'])).toBeNull();
    expect(service.serverNames()).toEqual([]);
    expect(service.list().map((s) => s.name)).toEqual(['jira']);
  });
});

describe('세션에 실을 서버 고르기(작업 공간)', () => {
  test('기본은 에이전트 설정대로', () => {
    expect(setup({ agentEnabled: true, servers: [http('jira')] }).service.forSession(null)).not.toBeNull();
    expect(setup({ agentEnabled: false, servers: [http('jira')] }).service.forSession(null)).toBeNull();
  });

  test('고른 서버만: 꺼 둔 서버·없는 이름은 빠진다, 안내도 그 서버만', () => {
    const { service } = setup({
      agentEnabled: false,
      servers: [http('jira', { description: 'jira 서버' }), http('wiki', { description: 'wiki 서버' }), http('off', { enabled: false })],
    });
    const sel = service.forSession(['wiki', 'off', 'nope'])!;
    expect(sel).not.toBeNull();
    expect(Object.keys(sel.servers)).toEqual(['wiki']);
    expect(sel.tools).toEqual(['mcp__wiki']);
    expect(sel.usageHint).toContain('wiki');
    expect(sel.usageHint).not.toContain('jira');
  });

  test('전부 고르면 기본과 같고, 빈 목록은 싣지 않는다', () => {
    const { service } = setup({ servers: [http('jira'), http('wiki')] });
    expect(service.forSession(['jira', 'wiki'])).toEqual(service.forSession(null));
    expect(service.forSession([])).toBeNull();
  });

  test('작업 공간 선택지는 꺼 둔 서버도 보인다(이름 순)', () => {
    const { service } = setup({ servers: [http('wiki', { description: '위키' }), http('off', { enabled: false })] });
    expect(service.choices()).toEqual([
      { name: 'off', description: null, enabled: false },
      { name: 'wiki', description: '위키', enabled: true },
    ]);
    expect(service.serverNames()).toEqual(['wiki']);
  });
});

describe('자리표시자 값은 세션 환경으로만, 앱 비밀은 넘기지 않는다', () => {
  test('이미 저장된 서버라도 앱 비밀은 빠진다', () => {
    const { store, config } = setup({
      env: { GITHUB_TOKEN: 'gl-secret', DB_PASSWORD: 'db-secret', 'spring.datasource.password': 'ds-secret', MY_API_KEY: 'ok-value' },
    });
    // 검증을 거치지 않은 행(예전 판이 저장한 것)
    const stored: McpServerValues = {
      name: 'jira',
      type: 'http',
      url: 'http://x/mcp',
      command: null,
      args: null,
      headers: 'A: ${GITHUB_TOKEN}\nB: ${DB_PASSWORD}\nC: ${spring.datasource.password}\nD: ${MY_API_KEY}',
      tools: null,
      description: null,
      enabled: true,
    };
    store.upsert(stored);
    const fresh = new McpService(store, config);
    const sel = fresh.forSession(null)!;
    expect(sel.env).toEqual({ MY_API_KEY: 'ok-value' });
    const values = Object.values(sel.env);
    expect(values).not.toContain('gl-secret');
    expect(values).not.toContain('db-secret');
    expect(values).not.toContain('ds-secret');
    // 세션 설정에는 자리표시자 그대로(값이 명령행에 실리지 않는다)
    expect(JSON.stringify(sel.servers)).not.toContain('ok-value');
    expect(fresh.missingEnv(stored)).toEqual(['GITHUB_TOKEN', 'DB_PASSWORD', 'spring.datasource.password']);
  });

  test('주소·헤더·인자·명령의 값을 모으고, 빈 값·없는 값은 넣지 않는다', () => {
    const { service } = setup({
      env: { HOST: 'h.example', TOKEN_A: 'a', ARG_B: 'b', TOOLS_DIR: '/opt/t', BLANK: '  ' },
      servers: [
        http('jira', { url: 'https://${HOST}/mcp', headers: 'Authorization: Bearer ${TOKEN_A}\nX-Empty: ${BLANK}\nX-None: ${NOPE}' }),
        { name: 'files', type: 'stdio', command: '${TOOLS_DIR}/srv', args: '--b=${ARG_B}' },
      ],
    });
    const sel = service.forSession(null)!;
    expect(sel.env).toEqual({ HOST: 'h.example', TOKEN_A: 'a', ARG_B: 'b', TOOLS_DIR: '/opt/t' });
    expect(sel.servers).toEqual({
      files: { type: 'stdio', command: '${TOOLS_DIR}/srv', args: ['--b=${ARG_B}'] },
      jira: {
        type: 'http',
        url: 'https://${HOST}/mcp',
        headers: { Authorization: 'Bearer ${TOKEN_A}', 'X-Empty': '${BLANK}', 'X-None': '${NOPE}' },
      },
    });
    // 고른 서버의 값만
    expect(service.forSession(['files'])!.env).toEqual({ ARG_B: 'b', TOOLS_DIR: '/opt/t' });
    expect(service.missingEnv(service.list().find((s) => s.name === 'jira')!)).toEqual(['BLANK', 'NOPE']);
  });
});

describe('저장·삭제', () => {
  test('저장은 정리된 값을 돌려주고 바로 반영, 같은 이름은 덮어쓴다', () => {
    const { service, store } = setup();
    expect(service.save({ name: ' jira ', type: 'HTTP', url: ' http://x/mcp ', tools: ' get_issue ' }).name).toBe('jira');
    expect(service.forSession(null)!.tools).toEqual(['mcp__jira__get_issue']);
    const first = service.list()[0]!.updatedAt;

    service.save({ name: 'jira', type: 'sse', url: 'http://x/sse', enabled: false });
    expect(service.list()).toHaveLength(1);
    const s = service.list()[0]!;
    expect([s.type, s.url, s.tools, s.enabled]).toEqual(['sse', 'http://x/sse', null, false]);
    expect(s.updatedAt.getTime()).toBeGreaterThan(first.getTime());
    expect(service.forSession(null)).toBeNull();
    expect(store.findAll()).toHaveLength(1);
  });

  test('받을 수 없는 입력은 InputError 이고 저장하지 않는다', () => {
    const { service } = setup();
    expect(() => service.save(http('jira', { headers: 'Authorization: Bearer abc123' }))).toThrow(InputError);
    expect(service.list()).toEqual([]);
  });

  test('삭제: 있으면 true 이고 다음 세션부터 빠진다', () => {
    const { service } = setup({ servers: [http('jira'), http('wiki')] });
    expect(service.delete('jira')).toBe(true);
    expect(service.delete('jira')).toBe(false);
    expect(Object.keys(service.forSession(null)!.servers)).toEqual(['wiki']);
  });
});

describe('조립할 곳의 모양과 맞는다(형식 확인)', () => {
  test('엔진의 mcpFor·작업 공간의 선택지에 그대로 끼울 수 있다', () => {
    const { service } = setup({ servers: [http('jira')] });
    // 아래 두 줄은 `bun run typecheck` 가 확인한다(기능 코드는 어댑터를 가져오지 않는다)
    const mcpFor: NonNullable<ClaudeAgentDeps['mcpFor']> = (picked) => service.forSession(picked);
    const catalog: Pick<WorkspaceCatalog, 'mcpServers' | 'mcpNames'> = {
      mcpServers: () => service.choices(),
      mcpNames: () => service.serverNames(),
    };
    expect(mcpFor(null)?.tools).toEqual(['mcp__jira']);
    expect(catalog.mcpNames()).toEqual(['jira']);
  });
});
