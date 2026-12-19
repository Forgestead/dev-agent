import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, test } from 'bun:test';

/** `Bun.serve(` 를 부르는 글(사이 공백 무관). */
const SERVE = /\bBun\s*\.\s*serve\s*\(/;

// 서버는 core `http/listen.ts` 의 listen 으로만 띄운다(Bun 의 기본 유휴 제한을 끄는 곳이 거기다 — core 규칙 http.md).
// listen 자체의 시험은 core 에 있다. 여기서는 dev 의 소스가 Bun.serve 를 직접 부르지 않는지 본다.
describe('포트 잡기', () => {
  test('서버는 listen 으로만 띄운다(Bun.serve 를 직접 부르는 곳이 없다)', () => {
    expect(SERVE.test('Bun.serve({ port })')).toBe(true);
    expect(SERVE.test('Bun . serve (opts)')).toBe(true);
    const server = join(import.meta.dir, '..');
    const files = ['src', 'scripts'].flatMap((dir) =>
      readdirSync(join(server, dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(server, dir, f)),
    );
    expect(files.length).toBeGreaterThan(20);
    const direct = files.filter((f) => SERVE.test(readFileSync(f, 'utf8'))).map((f) => relative(server, f).split(sep).join('/'));
    expect(direct).toEqual([]);
  });
});
