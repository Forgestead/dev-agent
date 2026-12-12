import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { HOME_PATH, SCREENS, screenOf } from '../src/api/screens.ts';

const API_DIR = join(import.meta.dir, '../src/api');
const IMPORT_SPEC = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;
/** 공통 코어의 응답 타입 폴더 — 이 폴더처럼 타입만 있는 파일이다. */
const CORE_API = /^@forgestead\/agent-core\/api\/[\w-]+\.ts$/;

function specsOf(src: string): string[] {
  return [...src.matchAll(IMPORT_SPEC)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

/** `import type {…} from` 나 `export type {…} from` 로만 쓰였는지 — 그래야 화면 빌드가 지운다. */
function typeOnly(src: string, spec: string): boolean {
  const all = src.split(`'${spec}'`).length - 1;
  const typed = [...src.matchAll(/\b(?:import|export)\s+type\s+\{[^}]*\}\s+from\s+'([^']+)'/g)].filter((m) => m[1] === spec).length;
  return all > 0 && all === typed;
}

describe('화면과 함께 쓰는 API 계약(src/api)', () => {
  // 화면 빌드(web/)가 이 폴더의 파일을 그대로 묶는다 — 서버 모듈(Bun·DB·Hono)을 가져오면 화면 빌드에 딸려 들어간다
  test('같은 폴더의 파일과 공통 코어의 응답 타입(타입만) 말고는 아무것도 가져오지 않는다', () => {
    const files = readdirSync(API_DIR).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const f of files) {
      const src = readFileSync(join(API_DIR, f), 'utf8');
      for (const spec of specsOf(src)) {
        if (/^\.\/[\w-]+\.ts$/.test(spec)) {
          continue;
        }
        if (!CORE_API.test(spec) || !typeOnly(src, spec)) {
          bad.push(`${f}: ${spec}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test('가져오는 공통 코어의 응답 타입 파일도 아무것도 가져오지 않는다', () => {
    const core = new Set<string>();
    for (const f of readdirSync(API_DIR).filter((name) => name.endsWith('.ts'))) {
      for (const spec of specsOf(readFileSync(join(API_DIR, f), 'utf8'))) {
        if (CORE_API.test(spec)) {
          core.add(spec);
        }
      }
    }
    expect(core.size).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const spec of core) {
      const imports = specsOf(readFileSync(Bun.resolveSync(spec, API_DIR), 'utf8'));
      if (imports.length > 0) {
        bad.push(`${spec}: ${imports.join(', ')}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('화면 목록', () => {
  test('화면 주소·옛 주소·단축키가 겹치지 않는다', () => {
    for (const key of ['id', 'path', 'key'] as const) {
      expect(new Set(SCREENS.map((s) => s[key])).size).toBe(SCREENS.length);
    }
    // 화면 주소와 옛 주소를 모두 모아도 겹치지 않는다(옛 주소가 다른 화면의 주소를 가리면 그 화면으로 갈 수 없다)
    const all = SCREENS.flatMap((s) => [s.path, ...s.pages]);
    expect(new Set(all).size).toBe(all.length);
    expect(SCREENS.some((s) => s.path === HOME_PATH)).toBe(true);
  });

  test('옛 플랫폼 주소는 설정 화면으로 읽는다', () => {
    expect(screenOf('/settings')?.id).toBe('settings');
    expect(screenOf('/platform')?.id).toBe('settings');
    expect(screenOf('/platform.html')?.id).toBe('settings');
  });

  test('화면 주소·옛 문서 주소·첫 화면을 같은 화면으로 읽는다', () => {
    expect(screenOf('/agent')?.id).toBe('agent');
    expect(screenOf('/agent.html')?.id).toBe('agent');
    expect(screenOf('/')?.id).toBe('home');
    expect(screenOf('/agent/x')).toBeNull();
    expect(screenOf('/api/agent')).toBeNull();
  });

  // 알림함·메신저 글의 링크는 화면 주소(`/agent#…`)로 만든다. 옛 문서 주소(`/agent.html#…`)는 예전 기록을 위해 서버가 넘길 뿐이다
  test('서버 코드·스크립트는 옛 문서 주소로 링크를 만들지 않는다(넘기는 곳만 안다)', () => {
    const allowed = new Set(['src/api/screens.ts', 'src/http/screens.ts']);
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // `/platform` 은 `/api/platform`·`../platform/x.ts`·`src/platform/` 같은 줄에도 글자로 들어 있다 — 앞(`/api`)과 뒤(이어지는 경로·확장자)에 경계를 둔다.
    // 앞에 낱말 글자를 막지 않는다: 호스트·포트를 박은 주소(`http://127.0.0.1:8777/platform`)도 잡아야 한다
    const old = new RegExp(SCREENS.flatMap((s) => s.pages).map((p) => `(?<!/api)${escape(p)}(?![\\w/.-])`).join('|'));
    for (const hit of ["'http://127.0.0.1:8777/platform'", "'http://localhost:8777/agent.html#s=1'", '`${base}/platform`', "'/platform.html'"]) {
      expect(old.test(hit)).toBe(true);
    }
    for (const miss of ["api('/api/platform')", "from '../platform/port-health.ts'", "'src/platform/os.ts'", "'./platform-routes.ts'"]) {
      expect(old.test(miss)).toBe(false);
    }
    // 주석은 보지 않는다(옛 주소를 설명하는 글) — 코드 줄만
    const comment = /^\s*(\/\/|\/\*|\*)/;
    const offenders: string[] = [];
    for (const dir of ['src', 'scripts']) {
      for (const f of readdirSync(join(import.meta.dir, '..', dir), { recursive: true, encoding: 'utf8' })) {
        const rel = `${dir}/${f.replaceAll('\\', '/')}`;
        if (!rel.endsWith('.ts') || allowed.has(rel)) {
          continue;
        }
        const lines = readFileSync(join(import.meta.dir, '..', rel), 'utf8').split('\n');
        if (lines.some((line) => !comment.test(line) && old.test(line))) {
          offenders.push(rel);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
