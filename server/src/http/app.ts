import { checkAccess } from '@forgestead/agent-core/http/access-control.ts';
import { embeddedStatic, serveEmbedded } from '@forgestead/agent-core/http/embedded-static.ts';
import { ParamError } from '@forgestead/agent-core/http/params.ts';
import { serveStatic } from '@forgestead/agent-core/http/static.ts';
import { log } from '@forgestead/agent-core/log.ts';
import { Hono } from 'hono';

import { HOME_PATH } from '../api/screens.ts';
import type { AppConfig } from '../config/config.ts';
import { NO_SOURCES, type StatusSources, systemStatus } from '../system/status.ts';
import { screenRoute, serveAppIndex } from './screens.ts';

export interface AppDeps {
  status?: StatusSources;
  /** 기능 모듈의 라우트(모듈을 옮길 때마다 여기에 더한다). */
  routes?: readonly ((app: Hono) => void)[];
}

export type Handler = (req: Request) => Promise<Response>;

/**
 * 요청 처리기. 접근 보호를 라우터 **앞**에 둔다 — 경로 표기와 무관하게 모든 요청이 지나간다.
 * 새 라우트에 Origin 확인을 따로 넣을 필요는 없다. Origin 없는 호출까지 막아야 하는 라우트만 `fromPage` 를 쓴다.
 */
export function createHandler(config: AppConfig, deps: AppDeps = {}): Handler {
  const app = createApp(config, deps);
  const rules = { ...config.access, port: config.port };
  return async (req) => {
    const rejected = checkAccess(req, rules);
    if (rejected !== null) {
      return rejected;
    }
    return app.fetch(req);
  };
}

function createApp(config: AppConfig, deps: AppDeps): Hono {
  const app = new Hono();
  const status = deps.status ?? NO_SOURCES;

  // 첫 화면은 홈. 예전 관리 화면 주소는 메신저 화면으로 보낸다.
  app.get('/', (c) => c.redirect(HOME_PATH));
  app.get('/index.html', (c) => c.redirect('/messenger'));
  app.get('/admin.html', (c) => c.redirect('/messenger'));

  app.get('/api/system/status', (c) => c.json(systemStatus(config, status)));
  for (const register of deps.routes ?? []) {
    register(app);
  }

  app.notFound(async (c) => {
    const method = c.req.method;
    const path = c.req.path;
    // 대소문자를 가리지 않는 파일 시스템(macOS·Windows)에서 `/API/…` 로 돌아가지 못하게 소문자로 본다
    const lower = path.toLowerCase();
    const isApi = lower === '/api' || lower.startsWith('/api/');
    const isPage = (method === 'GET' || method === 'HEAD') && !isApi;
    if (isPage) {
      // 화면 폴더가 있으면 폴더(소스 실행·DEV_AGENT_STATIC_DIR), 없으면 실행 파일에 넣은 화면(릴리스 빌드)
      const embedded = embeddedStatic();
      // 화면 주소(/home·/agent …)는 화면 앱, 옮긴 화면의 옛 문서 주소는 새 주소로(http/screens.ts)
      const route = screenRoute(path);
      if (route?.kind === 'app') {
        return serveAppIndex(config.staticDir, embedded, c.req.raw);
      }
      if (route?.kind === 'moved') {
        return c.redirect(route.to);
      }
      const res =
        config.staticDir !== null
          ? await serveStatic(config.staticDir, path, c.req.raw)
          : embedded !== null
            ? await serveEmbedded(embedded, path, c.req.raw)
            : null;
      if (res !== null) {
        return res;
      }
    }
    return c.json({ ok: false, result: '찾을 수 없습니다.' }, 404);
  });

  app.onError((err, c) => {
    if (err instanceof ParamError) {
      return c.json({ ok: false, result: err.message }, 400);
    }
    // 응답에는 내부 오류 내용을 싣지 않는다
    log.error(`요청 처리 중 오류: ${c.req.method} ${c.req.path} — ${err.message}`);
    return c.json({ ok: false, result: '요청을 처리하지 못했습니다.' }, 500);
  });

  return app;
}
