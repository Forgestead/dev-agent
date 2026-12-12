import { Params } from '@forgestead/agent-core/http/params.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import type { Hono } from 'hono';

import type { ActionResult } from '../api/common.ts';
import type { McpServerList } from '../api/settings.ts';
import { allowedTools } from '../mcp/mcp-server.ts';
import type { McpService } from '../mcp/mcp-service.ts';

/**
 * 사용자 정의 MCP 서버 등록·수정·삭제 API(설정 탭 MCP 구획). 경로·요청·응답은 Java `McpController` 와 같다.
 * 저장 즉시 다음 에이전트 실행부터 반영된다(재시작 불필요). 다른 사이트로부터의 보호는 라우터 앞의 접근 보호가 맡는다.
 */
export function mcpRoutes(mcp: McpService): (app: Hono) => void {
  return (app) => {
    /** 등록된 서버(사용 안 함 포함). 항목마다 세션에 값을 줄 수 없는 자리표시자(missingEnv — 이름만)를 덧붙인다. */
    app.get('/api/mcp-servers', (c) =>
      c.json({
        servers: mcp.list().map((s) => ({
          name: s.name,
          type: s.type,
          url: s.url,
          command: s.command,
          args: s.args,
          headers: s.headers,
          tools: s.tools,
          description: s.description,
          enabled: s.enabled,
          allowedTools: allowedTools(s),
          missingEnv: mcp.missingEnv(s),
          updatedAt: s.updatedAt.toISOString(),
        })),
      } satisfies McpServerList),
    );

    /** 등록·수정(이름이 같으면 덮어쓴다). */
    app.post('/api/mcp-servers', async (c) => {
      const params = await Params.of(c.req.raw);
      const input = {
        name: params.required('name'),
        type: params.required('type'),
        url: params.text('url'),
        command: params.text('command'),
        args: params.text('args'),
        headers: params.text('headers'),
        tools: params.text('tools'),
        description: params.text('description'),
        enabled: params.bool('enabled', true),
      };
      try {
        const saved = mcp.save(input);
        const missing = mcp.missingEnv(saved);
        return c.json({
          ok: true,
          result: `MCP 서버 '${saved.name}' 저장 — 다음 실행부터 반영${missing.length === 0 ? '' : ` (주의: .env 에 [${missing.join(', ')}] 가 없습니다. 추가 후 재시작)`}`,
        } satisfies ActionResult);
      } catch (e) {
        if (e instanceof InputError) {
          return c.json({ ok: false, result: e.message } satisfies ActionResult);
        }
        throw e;
      }
    });

    app.post('/api/mcp-servers/delete', async (c) => {
      const name = (await Params.of(c.req.raw)).required('name');
      const removed = mcp.delete(name);
      return c.json({ ok: removed, result: removed ? `MCP 서버 '${name}' 삭제` : `'${name}' 서버가 없습니다` } satisfies ActionResult);
    });
  };
}
