import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { APP_DIR } from '../src/api/screens.ts';
import { APP_INDEX } from '../src/http/screens.ts';
import { bundledPackages, noticesText, packageNotice, uniqueNotices, vendorNotices, webNotices } from './notices.ts';

/**
 * 실행 파일 빌드: `bun run build [-- --target=<Bun 대상>] [--outfile=<경로>]`.
 *
 * 화면 파일(`server/static` — 화면 앱 빌드 `app/` 과 `vendor/`)을 실행 파일 안에 넣는다 — 받아서 실행만 해도 화면이 뜨게.
 * 화면 파일마다 `import … with { type: 'file' }` 를 쓴 모듈을 만들고(`.build/static-assets.ts`), 그것을 등록한 뒤 앱을 시작하는
 * 진입점(`.build/entry.ts`)을 컴파일한다. 파일을 진입점으로 그냥 넘기면 Bun 이 HTML·JS 를 묶어 버려(실측) 내용이 바뀐다.
 *
 * Bun 의 자동 `.env`·bunfig 읽기는 끈다(`.env` 는 앱이 직접 읽는다 — 값 안의 `$` 를 풀지 않게).
 * 대상(`--target`)을 주면 교차 빌드한다(예: bun-linux-x64-baseline, bun-windows-x64-baseline, bun-darwin-arm64).
 * 실행 파일 옆에 함께 배포하는 서드파티 목록(`THIRD_PARTY_NOTICES.md`)을 쓴다 — 빌드가 실제로 묶은 패키지만(`scripts/notices.ts`).
 */

export const SERVER_DIR = resolve(import.meta.dir, '..');
export const STATIC_SOURCE = resolve(SERVER_DIR, 'static');
const BUILD_DIR = join(SERVER_DIR, '.build');

/**
 * 실행 파일에 넣을 화면 파일. 화면 앱 빌드의 부산물(`app/.vite/` — 라이선스 목록)은 넣지 않는다(서드파티 목록으로 옮긴다).
 * 화면 앱(`app/index.html`)이 없으면 오류 — 화면 없는 실행 파일을 만들지 않는다.
 */
export function embeddedFiles(staticDir: string): string[] {
  const files = listFiles(staticDir).filter((f) => !f.startsWith(`${APP_DIR}/.vite/`));
  if (!files.includes(APP_INDEX)) {
    throw new Error(`화면 앱 빌드가 없습니다(${APP_INDEX}): web 에서 bun install · bun run build 를 먼저 실행하세요`);
  }
  return files;
}

/** 폴더 안의 파일(상대 경로, `/` 구분, 정렬). */
export function listFiles(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        return listFiles(root, path);
      }
      return e.isFile() ? [relative(root, path).split('\\').join('/')] : [];
    })
    .sort();
}

/**
 * 화면 파일 목록 모듈의 글. `fromDir` 은 이 모듈을 둘 폴더(가져오기 경로를 그 기준 상대 경로로 쓴다).
 * 경로는 JSON 글자로 넣는다(따옴표·역슬래시가 든 이름도 그대로).
 */
export function staticAssetsModule(staticDir: string, files: readonly string[], fromDir: string): string {
  const lines = ['// 생성됨(scripts/build.ts) — 고치지 말 것', ''];
  files.forEach((file, i) => {
    const spec = relative(fromDir, join(staticDir, file)).split('\\').join('/');
    lines.push(`import f${i} from ${JSON.stringify(spec.startsWith('.') ? spec : `./${spec}`)} with { type: 'file' };`);
  });
  lines.push('', 'export const STATIC_FILES: Readonly<Record<string, string>> = {');
  files.forEach((file, i) => lines.push(`  ${JSON.stringify(file)}: f${i},`));
  lines.push('};', '');
  return lines.join('\n');
}

const ENTRY = `// 생성됨(scripts/build.ts) — 고치지 말 것
import { registerEmbeddedStatic } from '@forgestead/agent-core/http/embedded-static.ts';
import { STATIC_FILES } from './static-assets.ts';

registerEmbeddedStatic(STATIC_FILES);
// 화면을 넣은 뒤에 앱을 시작한다(정적 import 는 이 모듈 본문보다 먼저 실행된다)
await import('../src/main.ts');
`;

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

async function main(): Promise<void> {
  const target = option('target');
  const outfile = resolve(SERVER_DIR, option('outfile') ?? 'dist/dev-agent');
  if (!statSync(STATIC_SOURCE, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`화면 폴더가 없습니다: ${STATIC_SOURCE}`);
  }
  const files = embeddedFiles(STATIC_SOURCE);
  rmSync(BUILD_DIR, { recursive: true, force: true });
  mkdirSync(BUILD_DIR, { recursive: true });
  writeFileSync(join(BUILD_DIR, 'static-assets.ts'), staticAssetsModule(STATIC_SOURCE, files, BUILD_DIR));
  writeFileSync(join(BUILD_DIR, 'entry.ts'), ENTRY);

  const result = await Bun.build({
    entrypoints: [join(BUILD_DIR, 'entry.ts')],
    metafile: true,
    compile: {
      ...(target === undefined ? {} : { target: target as Bun.Build.CompileTarget }),
      outfile,
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  if (!result.success) {
    for (const message of result.logs) {
      console.error(message);
    }
    throw new Error('빌드 실패');
  }
  const out = result.outputs[0]?.path ?? outfile;
  console.log(
    `${relative(process.cwd(), out)} (${target ?? '이 PC'}) — 화면 파일 ${files.length}개, ${(statSync(out).size / 1024 / 1024).toFixed(1)}MB`,
  );

  // 빌드 메타 정보는 버전에 따라 글(JSON) 또는 객체로 온다
  const meta = (typeof result.metafile === 'string' ? JSON.parse(result.metafile) : result.metafile) as
    { inputs?: Record<string, unknown> } | undefined;
  const inputs = Object.keys(meta?.inputs ?? {});
  if (inputs.length === 0) {
    throw new Error('빌드 메타 정보에 입력 파일이 없어 서드파티 목록을 만들 수 없습니다');
  }
  const pkg = JSON.parse(await Bun.file(join(SERVER_DIR, 'package.json')).text()) as { version: string };
  const notices = noticesText({
    appVersion: pkg.version,
    bunVersion: Bun.version,
    packages: uniqueNotices([
      ...bundledPackages(inputs, process.cwd()).map((dir) => packageNotice(dir)),
      ...webNotices(join(STATIC_SOURCE, APP_DIR)),
    ]),
    vendors: vendorNotices(STATIC_SOURCE),
  });
  const noticesFile = join(dirname(out), 'THIRD_PARTY_NOTICES.md');
  writeFileSync(noticesFile, notices);
  console.log(`${relative(process.cwd(), noticesFile)} — 서드파티 ${notices.match(/^## /gm)?.length ?? 0}건`);
}

if (import.meta.main) {
  await main();
}
