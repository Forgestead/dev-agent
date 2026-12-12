import { serveEmbedded } from '@forgestead/agent-core/http/embedded-static.ts';
import { serveStatic } from '@forgestead/agent-core/http/static.ts';

import { APP_DIR, type Screen, screenOf } from '../api/screens.ts';

/**
 * 화면 주소 처리. 화면 앱(`web/` 의 빌드 결과 — 정적 파일 폴더의 `app/`)이 상단바와 탭을 맡는다:
 * - 화면 주소(`/home`·`/agent` …) → 화면 앱의 첫 문서(`app/index.html`). 화면 앱이 주소를 보고 탭을 고른다.
 * - 옛 주소(옛 화면 문서 `/messenger.html` 등, 이름이 바뀐 화면의 예전 주소 `/platform`) → 화면 주소로 넘긴다(알림 링크·즐겨찾기).
 *   `#…` 는 브라우저가 이어 붙인다.
 */
export type ScreenRoute = { readonly kind: 'app'; readonly screen: Screen } | { readonly kind: 'moved'; readonly to: string } | null;

/** 주소의 경로가 화면 주소(app)인가, 옛 주소(moved)인가. 화면이 아니면 null. */
export function screenRoute(pathname: string): ScreenRoute {
  const screen = pathname === '/' ? null : screenOf(pathname);
  if (screen === null) {
    return null;
  }
  if (pathname === screen.path) {
    return { kind: 'app', screen };
  }
  return { kind: 'moved', to: screen.path };
}

export const APP_INDEX = `${APP_DIR}/index.html`;

/** 화면 빌드가 없을 때(소스에서 실행하며 `web/` 을 빌드하지 않았다) 보여 줄 안내. */
export const MISSING_APP_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><title>Dev Agent</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:60px auto;line-height:1.6">
<h1>화면 빌드가 없습니다</h1>
<p>저장소의 <code>web/</code> 폴더에서 아래를 실행한 뒤 이 페이지를 새로 여세요(서버는 다시 띄우지 않아도 됩니다).</p>
<pre>bun install
bun run build</pre>
</body></html>
`;

/**
 * 화면 앱의 첫 문서. 화면 폴더가 있으면 폴더에서(소스 실행), 없으면 실행 파일에 넣은 것(릴리스 빌드).
 * 둘 다 없으면 빌드 안내(503).
 */
export async function serveAppIndex(
  staticDir: string | null,
  embedded: ReadonlyMap<string, string> | null,
  req: Request,
): Promise<Response> {
  const res =
    staticDir !== null
      ? await serveStatic(staticDir, `/${APP_INDEX}`, req)
      : embedded !== null
        ? await serveEmbedded(embedded, `/${APP_INDEX}`, req)
        : null;
  return (
    res ??
    new Response(MISSING_APP_HTML, {
      status: 503,
      headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-cache' },
    })
  );
}
