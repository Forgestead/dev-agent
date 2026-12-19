import { tmpdir } from 'node:os';

import { afterEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler, type Handler } from '../src/http/app.ts';
import { mcpRoutes } from '../src/http/mcp-routes.ts';
import { McpService } from '../src/mcp/mcp-service.ts';
import { McpServerStore } from '../src/mcp/mcp-store.ts';

/** 화면 API: 경로·요청·응답이 Java `McpController` 와 같다(설정 탭의 MCP 카드 — `web/src/screens/settings/McpCard.tsx` — 가 부른다). */

const config = loadConfig({}, new Map(), tmpdir());
const BASE = `http://127.0.0.1:${config.port}`;

let database: AppDatabase | null = null;
let service: McpService;
let handler: Handler;

afterEach(() => {
  database?.close();
  database = null;
});

function setup(env: Record<string, string> = {}): void {
  database = openMemoryDatabase();
  service = new McpService(new McpServerStore(database.db, () => Date.UTC(2026, 11, 4)), {
    enabled: true,
    agentEnabled: true,
    env: (n) => env[n],
  });
  handler = createHandler(config, { routes: [mcpRoutes(service)] });
}

async function list(): Promise<any> {
  return (await handler(new Request(`${BASE}/api/mcp-servers`))).json();
}

async function post(path: string, form: Record<string, string>, query = ''): Promise<{ status: number; body: any }> {
  const res = await handler(
    new Request(BASE + path + query, {
      method: 'POST',
      body: new URLSearchParams(form).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }),
  );
  return { status: res.status, body: await res.json() };
}

/** 화면(`mcpSave`)이 보내는 폼: 유형과 무관하게 모든 칸을 보낸다. */
function form(over: Record<string, string>): Record<string, string> {
  return { name: 'jira', type: 'http', url: '', headers: '', command: '', args: '', tools: '', description: '', enabled: 'true', ...over };
}

describe('MCP 서버 화면 API', () => {
  test('저장 → 목록(사용 안 함 포함, 허용 도구·「env 없음」 이름)', async () => {
    setup({ JIRA_TOKEN: 'secret-value' });
    expect(
      (
        await post(
          '/api/mcp-servers',
          form({
            url: 'https://jira/mcp',
            headers: 'Authorization: Bearer ${JIRA_TOKEN}\nX-Org: ${JIRA_ORG}',
            tools: 'get_issue',
            description: '이슈 조회',
          }),
        )
      ).body,
    ).toEqual({ ok: true, result: "MCP 서버 'jira' 저장 — 다음 실행부터 반영 (주의: .env 에 [JIRA_ORG] 가 없습니다. 추가 후 재시작)" });
    expect(
      (await post('/api/mcp-servers', form({ name: 'files', type: 'stdio', command: 'node', args: 'srv.js', enabled: 'false' }))).body,
    ).toEqual({
      ok: true,
      result: "MCP 서버 'files' 저장 — 다음 실행부터 반영",
    });

    const body = await list();
    expect(body).toEqual({
      servers: [
        {
          name: 'files',
          type: 'stdio',
          url: null,
          command: 'node',
          args: 'srv.js',
          headers: null,
          tools: null,
          description: null,
          enabled: false,
          allowedTools: ['mcp__files'],
          missingEnv: [],
          updatedAt: '2026-12-04T00:00:00.000Z',
        },
        {
          name: 'jira',
          type: 'http',
          url: 'https://jira/mcp',
          command: null,
          args: null,
          headers: 'Authorization: Bearer ${JIRA_TOKEN}\nX-Org: ${JIRA_ORG}',
          tools: 'get_issue',
          description: '이슈 조회',
          enabled: true,
          allowedTools: ['mcp__jira__get_issue'],
          missingEnv: ['JIRA_ORG'],
          updatedAt: '2026-12-04T00:00:00.000Z',
        },
      ],
    });
    // 자리표시자의 값은 응답 어디에도 없다
    expect(JSON.stringify(body)).not.toContain('secret-value');
  });

  test('받을 수 없는 입력은 ok=false 와 이유, 빠진 필수 값·잘못된 참거짓은 400', async () => {
    setup();
    expect((await post('/api/mcp-servers', form({ url: 'https://x', headers: 'X-Api-Key: abc123' }))).body).toEqual({
      ok: false,
      result: "헤더 'X-Api-Key' 의 값에는 비밀값을 직접 쓰지 말고 ${ENV_NAME} 자리표시자를 쓰세요(실제 값은 .env).",
    });
    expect((await post('/api/mcp-servers', form({ name: 'Bad_Name', url: 'https://x' }))).body.ok).toBe(false);
    expect((await post('/api/mcp-servers', { name: 'jira' })).status).toBe(400);
    expect((await post('/api/mcp-servers', form({ url: 'https://x', enabled: 'maybe' }))).status).toBe(400);
    expect((await list()).servers).toEqual([]);
  });

  test('삭제: 주소의 이름으로(화면이 그렇게 보낸다), 없으면 ok=false', async () => {
    setup();
    await post('/api/mcp-servers', form({ url: 'https://x' }));
    expect((await post('/api/mcp-servers/delete', {}, '?name=jira')).body).toEqual({ ok: true, result: "MCP 서버 'jira' 삭제" });
    expect((await post('/api/mcp-servers/delete', { name: 'jira' })).body).toEqual({ ok: false, result: "'jira' 서버가 없습니다" });
    expect((await post('/api/mcp-servers/delete', {})).status).toBe(400);
    expect(service.forSession(null)).toBeNull();
  });

  test('다른 사이트의 페이지가 보낸 저장은 받지 않는다(라우터 앞의 접근 보호)', async () => {
    setup();
    const res = await handler(
      new Request(`${BASE}/api/mcp-servers`, {
        method: 'POST',
        body: new URLSearchParams(form({ name: 'evil', type: 'stdio', command: 'sh' })).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' },
      }),
    );
    expect(res.status).toBe(403);
    expect(service.list()).toEqual([]);
  });
});
