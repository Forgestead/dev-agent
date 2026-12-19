import { describe, expect, test } from 'bun:test';

import { argLines, countsOf, isRemote, parseBundle, stdioOf, strip, visible } from '../src/screens/settings/bundle.ts';

describe('구성 묶음 확인 창의 판별(서버와 같은 기준)', () => {
  test('원격은 type 이 정확히 http·sse 일 때만 — 공백·대소문자는 정리, 그 밖(누락·배열·stdio)은 실행 명령', () => {
    expect([isRemote('http'), isRemote(' SSE\t'), isRemote(' http　')]).toEqual([true, true, true]);
    expect([isRemote('stdio'), isRemote(undefined), isRemote(['http']), isRemote('https'), isRemote('http ')]).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test('공백 떼기는 Java strip 과 같다(NBSP·U+2007·U+202F 는 남긴다)', () => {
    expect(strip('\u001c a 　')).toBe('a');
    expect(strip(' a ')).toBe(' a ');
  });

  test('실행 명령 목록: 객체·배열 둘 다, 인자는 줄마다 정리, 글이 아닌 값은 빈 글', () => {
    const json = {
      mcpServers: {
        a: { name: 'jira', type: 'http', url: 'http://x' },
        b: { name: 'local', type: 'stdio', command: ' node ', args: ' --flag \n\n  x.js ' },
        c: { name: 'odd', command: { x: 1 }, args: 3 },
      },
    };
    expect(stdioOf(json)).toEqual([
      { name: 'local', command: 'node', args: ['--flag', 'x.js'] },
      { name: 'odd', command: '', args: ['3'] },
    ]);
    expect(argLines('a\r\n b \n')).toEqual(['a', 'b']);
  });

  test('보이지 않는 문자는 \\uXXXX 로(개행은 그대로)', () => {
    expect(visible('a‮b\nc\u0007')).toBe('a\\u202Eb\nc\\u0007');
  });

  test('개수 요약과 파일 읽기', () => {
    expect(countsOf({ skills: [1], mcpServers: {}, settings: { a: 1 } })).toBe('스킬 1 · MCP 서버 0 · 루틴 0 · 에이전트 설정');
    expect(countsOf({ settings: [] })).toBe('스킬 0 · MCP 서버 0 · 루틴 0');
    expect(parseBundle('{')).toEqual({ ok: false, reason: 'JSON 파일을 읽지 못했습니다' });
    expect(parseBundle('[]')).toEqual({ ok: false, reason: '구성 묶음 파일이 아닙니다' });
    expect(parseBundle('{"format":"x"}').ok).toBe(false);
    expect(parseBundle('{"format":"dev-agent-bundle"}')).toEqual({ ok: true, json: { format: 'dev-agent-bundle' } });
  });
});
