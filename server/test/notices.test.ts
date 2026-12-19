import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { bundledPackages, noticesText, packageNotice, uniqueNotices, vendorNotices } from '../scripts/notices.ts';

const root = mkdtempSync(join(tmpdir(), 'dev-agent-notices-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function pkg(dir: string, json: object, files: Record<string, string> = {}): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

describe('서드파티 목록', () => {
  test('빌드 입력에서 묶인 패키지 폴더만: 범위 이름·중첩·Windows 경로, 앱 소스는 빼고, 같은 패키지의 다른 판은 둘 다', () => {
    const got = bundledPackages(
      [
        'src/main.ts',
        'node_modules/hono/dist/index.js',
        'node_modules/hono/dist/router.js',
        'node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs',
        'node_modules/a/node_modules/b/index.js',
        'node_modules/b/index.js',
        'C:\\work\\server\\node_modules\\drizzle-orm\\index.js',
      ],
      '/work/server',
    );
    // 폴더는 실행한 OS 의 절대 경로(/ 구분 — Windows 면 드라이브 글자가 붙는다)
    const abs = (rel: string) => resolve('/work/server', rel).split('\\').join('/');
    expect(got.filter((d) => !d.includes('drizzle-orm'))).toEqual([
      abs('node_modules/@anthropic-ai/claude-agent-sdk'),
      abs('node_modules/a/node_modules/b'),
      abs('node_modules/b'),
      abs('node_modules/hono'),
    ]);
    expect(got.some((d) => d.endsWith('/node_modules/drizzle-orm'))).toBe(true);
  });

  test('패키지 알림: 라이선스(글·객체), 저장소 주소, 라이선스 파일(없으면 null)', () => {
    const a = packageNotice(
      pkg(
        join(root, 'a'),
        { name: 'a', version: '1.0.0', license: 'MIT', repository: { url: 'git+https://github.com/x/a.git' } },
        { 'LICENSE.md': 'MIT 글' },
      ),
    );
    expect(a).toEqual({ name: 'a', version: '1.0.0', license: 'MIT', homepage: 'https://github.com/x/a', text: 'MIT 글' });
    const b = packageNotice(
      pkg(join(root, 'b'), { name: 'b', version: '2.0.0', license: { type: 'Apache-2.0' }, homepage: 'https://b.dev' }),
      join(root, 'none'),
    );
    expect(b).toEqual({ name: 'b', version: '2.0.0', license: 'Apache-2.0', homepage: 'https://b.dev', text: null });
  });

  test('라이선스 파일이 없는 패키지는 넣어 둔 글(release/licenses)을 쓰고, 그것도 없으면 목록을 만들지 않는다', () => {
    const overrides = join(root, 'licenses');
    mkdirSync(overrides, { recursive: true });
    writeFileSync(join(overrides, '@x__c.txt'), 'Apache License 2.0 전문');
    const c = packageNotice(pkg(join(root, 'c'), { name: '@x/c', version: '1.0.0', license: 'Apache-2.0' }), overrides);
    expect(c.text).toBe('Apache License 2.0 전문');
    // 실제 묶이는 drizzle-orm 은 패키지에 LICENSE 가 없어 넣어 둔 글을 쓴다(Apache-2.0 은 글을 함께 주어야 한다)
    expect(packageNotice(resolve(import.meta.dir, '../node_modules/drizzle-orm')).text).toContain('Apache License');
    const missing = { name: 'm', version: '1.0.0', license: 'MIT', homepage: null, text: null };
    expect(() => noticesText({ appVersion: '3.0.0', bunVersion: '1.3.14', packages: [missing], vendors: [] })).toThrow(
      '라이선스 글이 없는 패키지: m 1.0.0(MIT)',
    );
    expect(uniqueNotices([c, c, { ...c, version: '2.0.0' }]).map((n) => n.version)).toEqual(['1.0.0', '2.0.0']);
  });

  test('패키지에 NOTICE 가 있으면 그 글도 싣는다(Apache-2.0 4(d)), 없으면 항목이 없다', () => {
    const n = packageNotice(
      pkg(
        join(root, 'n'),
        { name: 'n', version: '1.0.0', license: 'Apache-2.0' },
        { LICENSE: 'Apache 글', NOTICE: '\nN 고지\nCopyright 2026\n' },
      ),
    );
    expect(n).toEqual({
      name: 'n',
      version: '1.0.0',
      license: 'Apache-2.0',
      homepage: null,
      text: 'Apache 글',
      notice: 'N 고지\nCopyright 2026',
    });
    const txt = packageNotice(
      pkg(join(root, 'n2'), { name: 'n2', version: '1.0.0', license: 'Apache-2.0' }, { LICENSE: 'Apache 글', 'NOTICE.txt': 'N2 고지' }),
    );
    expect(txt.notice).toBe('N2 고지');
    const none = packageNotice(pkg(join(root, 'n3'), { name: 'n3', version: '1.0.0', license: 'MIT' }, { LICENSE: 'MIT 글' }));
    expect('notice' in none).toBe(false);
    // 실제 묶이는 공통 코어는 NOTICE 를 싣고 있다
    expect(packageNotice(resolve(import.meta.dir, '../node_modules/@forgestead/agent-core')).notice).toContain('Forgestead agent-core');
  });

  test('글: NOTICE 는 그 패키지의 라이선스 글 다음에 코드 블록으로', () => {
    const text = noticesText({
      appVersion: '3.0.0',
      bunVersion: '1.3.14',
      packages: [
        {
          name: '@x/core',
          version: '0.1.0',
          license: 'Apache-2.0',
          homepage: null,
          text: 'Apache License',
          notice: 'X core\nCopyright 2026',
        },
      ],
      vendors: [],
    });
    expect(text).toContain('## @x/core 0.1.0 — Apache-2.0\n\n```\nApache License\n```\n\nNOTICE:\n\n```\nX core\nCopyright 2026\n```');
    expect(text.match(/^## .*/gm)).toEqual(['## Bun 1.3.14 (런타임)', '## @x/core 0.1.0 — Apache-2.0']);
  });

  test('화면에 넣은 외부 파일: VERSION.md 의 이름·버전과 라이선스', () => {
    const dir = join(root, 'static', 'vendor', 'highlight');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'VERSION.md'), '# highlight.js (vendored)\n\n- version **11.12.0** (pinned)\n');
    writeFileSync(join(dir, 'LICENSE'), 'BSD 3-Clause');
    expect(vendorNotices(join(root, 'static'))).toEqual([{ name: 'highlight.js', version: '11.12.0', text: 'BSD 3-Clause' }]);
    expect(vendorNotices(join(root, 'nope'))).toEqual([]);
  });

  test('글: 런타임·패키지·화면 파일 순, 라이선스 글은 코드 블록(글 안에 ``` 가 있으면 더 긴 울타리)', () => {
    const text = noticesText({
      appVersion: '3.0.0',
      bunVersion: '1.3.14',
      packages: [
        { name: 'hono', version: '4.13.23', license: 'MIT', homepage: 'https://hono.dev', text: 'MIT\n```x```' },
        { name: 'drizzle-orm', version: '0.45.4', license: 'Apache-2.0', homepage: null, text: 'Apache License' },
      ],
      vendors: [{ name: 'highlight.js', version: '11.12.0', text: 'BSD' }],
    });
    expect(text).toContain('Dev Agent 3.0.0 실행 파일(모든 OS 용 같음)');
    expect(text).toContain('https://github.com/oven-sh/bun/blob/bun-v1.3.14/LICENSE.md');
    expect(text.match(/^## .*/gm)).toEqual([
      '## Bun 1.3.14 (런타임)',
      '## hono 4.13.23 — MIT',
      '## drizzle-orm 0.45.4 — Apache-2.0',
      '## highlight.js 11.12.0 (화면에 넣은 파일)',
    ]);
    expect(text).toContain('````\nMIT\n```x```\n````');
  });
});
