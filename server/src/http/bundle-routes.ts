import type { Hono } from 'hono';

import type { BundleImportResult } from '../api/settings.ts';
import { type BundleDeps, bundleFileName, exportBundle, importBundle } from '../bundle/bundle.ts';

/** 구성 묶음 API. 경로·응답은 Java `BundleController` 와 같다(내보내기는 파일로 내려받고, 가져오기는 JSON 본문). */
export function bundleRoutes(deps: BundleDeps): (app: Hono) => void {
  return (app) => {
    app.get('/api/bundle/export', (c) => {
      const body = exportBundle(deps);
      c.header('Content-Disposition', `attachment; filename="${bundleFileName(deps.now?.() ?? new Date())}"`);
      return c.json(body);
    });

    /** 묶음 적용. 항목별로 검증해 들어간 것과 거부된 것을 알려 준다(하나가 실패해도 나머지는 적용). */
    app.post('/api/bundle/import', async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json(
          { ok: false, result: '요청 본문을 읽지 못했습니다(JSON 이어야 합니다).', errors: [] } satisfies BundleImportResult,
          400,
        );
      }
      return c.json((await importBundle(deps, body)) satisfies BundleImportResult);
    });
  };
}
