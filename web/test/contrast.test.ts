import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

/**
 * 글자 색 토큰의 대비(WCAG 2.x AA, 본문 4.5:1). `ui.css` 의 두 테마 블록에서 토큰을 읽어, 글자가 놓이는 모든 바탕에서 잰다.
 * research, video 의 토큰 블록과 같은 값을 쓴다(세 제품 공통 항목).
 */

const CSS = readFileSync(join(import.meta.dir, '../src/styles/ui.css'), 'utf8');
const BACKGROUNDS = ['--bg', '--bg2', '--surface', '--surface2', '--raised'];
const TEXTS = ['--text', '--text2', '--muted'];
const AA = 4.5;

/** `selector {` 다음 첫 블록의 `--이름: #rrggbb` 값들. */
function tokens(selector: string): Map<string, string> {
  const start = CSS.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = CSS.slice(start, CSS.indexOf('}', start));
  return new Map([...body.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1]!, m[2]!.toLowerCase()]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe('글자 대비 WCAG AA', () => {
  test('대비 계산이 기준 값과 맞는다', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  for (const [theme, selector] of [
    ['어두운 테마', ':root'],
    ['밝은 테마', ':root[data-theme="light"]'],
  ] as const) {
    test(`${theme}: 글자 토큰이 모든 바탕에서 ${AA}:1 이상이다`, () => {
      const t = tokens(selector);
      const low: string[] = [];
      for (const text of TEXTS) {
        for (const bg of BACKGROUNDS) {
          const ratio = contrast(t.get(text)!, t.get(bg)!);
          if (ratio < AA) {
            low.push(`${text} on ${bg}: ${ratio.toFixed(2)}`);
          }
        }
      }
      expect(low).toEqual([]);
    });
  }
});
