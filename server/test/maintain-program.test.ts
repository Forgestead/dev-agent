import { realPath, sameFile } from '@forgestead/agent-core/platform/real-path.ts';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { coreSourceDir, DEV_SOURCE_DIR, devProgram, sourceDirs } from '../src/maintain/program.ts';

const root = realPath(mkdtempSync(join(tmpdir(), 'dev-agent-program-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** 폴더에 소스 파일 하나를 두고 고친 시각을 정한다(초). */
function source(dir: string, sec: number): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'a.ts');
  writeFileSync(file, '');
  utimesSync(file, sec, sec);
  return file;
}

describe('소스 실행에서 볼 폴더', () => {
  test('dev 의 server/src 와 공통 코어의 src 둘이다', () => {
    const dirs = sourceDirs();
    expect(dirs).toHaveLength(2);
    // dev: 이 시험 폴더 옆의 src(진입점 main.ts 가 있는 곳)
    expect(sameFile(dirs[0]!, join(import.meta.dir, '..', 'src'))).toBe(true);
    expect(existsSync(join(dirs[0]!, 'main.ts'))).toBe(true);
    expect(dirs[0]).toBe(DEV_SOURCE_DIR);
    // core: 모듈 해석으로 찾은 패키지의 src(링크를 푼 실제 경로)
    const resolved = dirname(Bun.resolveSync('@forgestead/agent-core/platform/running-build.ts', import.meta.dir));
    expect(sameFile(dirs[1]!, join(resolved, '..'))).toBe(true);
    expect(existsSync(join(dirs[1]!, 'platform', 'running-build.ts'))).toBe(true);
    expect(dirs[1]).toBe(realPath(dirs[1]!));
    expect(dirs[1]).toBe(coreSourceDir());
  });

  test('core 는 모듈 해석으로 찾는다 — node_modules 가 링크(bun link)여도 실제 폴더', () => {
    // 가짜 패키지: <root>/linked/node_modules/@forgestead/agent-core → <root>/real-core
    const real = join(root, 'real-core');
    source(join(real, 'src'), 1_000);
    writeFileSync(join(real, 'src', 'log.ts'), '');
    writeFileSync(join(real, 'package.json'), JSON.stringify({ name: '@forgestead/agent-core', exports: { './*': './src/*' } }));
    const scope = join(root, 'linked', 'node_modules', '@forgestead');
    mkdirSync(scope, { recursive: true });
    // Windows 는 관리자 권한 없이 만들 수 있는 junction 으로(다른 OS 는 이 종류를 무시하고 심볼릭 링크)
    symlinkSync(real, join(scope, 'agent-core'), 'junction');
    const from = join(root, 'linked', 'src');
    mkdirSync(from, { recursive: true });
    expect(sameFile(coreSourceDir(from), join(real, 'src'))).toBe(true);
    expect(coreSourceDir(from)).toBe(realPath(join(real, 'src')));
  });
});

describe('「재시작 적용」 판단(소스 실행)', () => {
  test('core 폴더의 파일 시각만 새로워져도 바뀐 것으로 본다', () => {
    const dev = join(root, 'dev-src');
    const core = join(root, 'core-src');
    source(dev, 1_000);
    const coreFile = source(core, 2_000);
    const program = devProgram({ dirs: () => [dev, core], compiled: false });
    // 둘 다 띄우기 전 시각: 가장 새 시각은 둘 중 큰 값이고, 바뀌지 않았다
    expect(program.builtAt()).toBe(2_000_000);
    expect(program.changed()).toBe(false);
    // bun install 로 core 판만 바뀌었다(받은 파일의 시각은 받은 때)
    const now = Date.now() / 1000;
    utimesSync(coreFile, now, now);
    expect(program.builtAt()).toBeGreaterThan(program.startedAt);
    expect(program.changed()).toBe(true);
  });

  test('dev 폴더만 새로워져도 바뀐 것으로 본다', () => {
    const dev = join(root, 'dev-only');
    const core = join(root, 'core-only');
    const devFile = source(dev, 1_000);
    source(core, 1_000);
    const program = devProgram({ dirs: () => [dev, core], compiled: false });
    expect(program.changed()).toBe(false);
    const now = Date.now() / 1000;
    utimesSync(devFile, now, now);
    expect(program.changed()).toBe(true);
  });

  test('한쪽 폴더를 읽지 못하면 다른 쪽 시각으로, 둘 다 못 읽으면 알 수 없음(null)', () => {
    const dev = join(root, 'dev-alone');
    source(dev, 3_000);
    expect(devProgram({ dirs: () => [dev, join(root, 'nope')], compiled: false }).builtAt()).toBe(3_000_000);
    const none = devProgram({ dirs: () => [join(root, 'nope1'), join(root, 'nope2')], compiled: false });
    expect(none.builtAt()).toBeNull();
    expect(none.changed()).toBe(false);
  });

  test('소스 폴더는 볼 때마다 다시 푼다(bun link 로 잇던 core 를 bun install 로 되돌려도 새 폴더를 본다)', () => {
    const dev = join(root, 'dev-late');
    const linked = join(root, 'core-linked');
    const installed = join(root, 'core-installed');
    source(dev, 1_000);
    source(linked, 1_000);
    const installedFile = source(installed, 1_000);
    let core = linked;
    let asked = 0;
    const program = devProgram({
      dirs: () => {
        asked += 1;
        return [dev, core];
      },
      compiled: false,
    });
    // 만들 때는 풀지 않는다(core 를 못 풀어도 기동은 된다 — 상태를 볼 때 푼다)
    expect(asked).toBe(0);
    expect(program.changed()).toBe(false);
    // core 가 다른 폴더로 풀리게 됐고(bun install), 그 폴더의 파일은 띄운 뒤의 것이다
    core = installed;
    const now = Date.now() / 1000;
    utimesSync(installedFile, now, now);
    expect(program.changed()).toBe(true);
    expect(program.builtAt()).toBeGreaterThan(program.startedAt);
    expect(asked).toBe(3);
  });

  test('실행 파일로 돌면 폴더를 찾지 않고 core 의 판단(실행 파일이 바뀌었는가)을 그대로 쓴다', () => {
    let asked = 0;
    const program = devProgram({
      dirs: () => {
        asked += 1;
        return [];
      },
      compiled: true,
    });
    program.builtAt();
    program.changed();
    expect(asked).toBe(0);
  });
});
