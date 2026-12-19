import { tmpdir } from 'node:os';

import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { DEFAULT_MAINTAIN_TOOLS } from '../src/config/maintain.ts';

const load = (env: Record<string, string> = {}) => loadConfig(env, new Map(), tmpdir()).maintain;

describe('플랫폼 관리 설정', () => {
  test('기본값: 켜짐, 저장소는 찾아서, 2시간·300턴, 답변 4만 자, 기본 도구', () => {
    expect(load()).toEqual({
      enabled: true,
      repoDir: null,
      model: null,
      effort: null,
      timeoutMs: 7_200_000,
      maxTurns: 300,
      tools: DEFAULT_MAINTAIN_TOOLS,
      maxAnswerChars: 40_000,
    });
    // 저장소 루트에서 TypeScript 백엔드를 확인하는 명령이 있다. git push 는 넣지 않는다(엔진도 금지한다)
    expect(DEFAULT_MAINTAIN_TOOLS).toContain('Bash(bun test --no-env-file --cwd server:*)');
    // 화면 앱(web/)도 확인·다시 빌드할 수 있다
    expect(DEFAULT_MAINTAIN_TOOLS).toContain('Bash(bun test --no-env-file --cwd web:*)');
    expect(DEFAULT_MAINTAIN_TOOLS).toContain('Bash(bun run --no-env-file --cwd web build:*)');
    // .env 를 읽는 형태(--no-env-file 없음)나 bun 을 통째로 허용하는 규칙은 없다 — 토큰이 세션에 들어온다
    expect(DEFAULT_MAINTAIN_TOOLS.filter((t) => t.startsWith('Bash(bun') && !t.includes('--no-env-file'))).toEqual([]);
    expect(DEFAULT_MAINTAIN_TOOLS).not.toContain('Bash(bun --no-env-file --cwd server:*)');
    // `bun --cwd <폴더> test` 는 시험 실행기가 아니라 package.json 의 test 스크립트를 돌린다 — 시험은 실행기를 바로 부른다
    expect(DEFAULT_MAINTAIN_TOOLS.filter((t) => /--cwd \w+ test/.test(t))).toEqual([]);
    expect(DEFAULT_MAINTAIN_TOOLS.some((t) => t.includes('push'))).toBe(false);
  });

  test('값을 읽는다. 0 은 기본값, 도구는 쉼표 목록', () => {
    expect(
      load({
        MAINTAIN_ENABLED: 'false',
        MAINTAIN_REPO_DIR: ' /src/dev-agent ',
        MAINTAIN_MODEL: 'opus',
        MAINTAIN_EFFORT: 'high',
        MAINTAIN_TIMEOUT_MS: '0',
        MAINTAIN_MAX_TURNS: '40',
        MAINTAIN_TOOLS: 'Read, Bash(git status:*) ,',
        MAINTAIN_MAX_ANSWER_CHARS: '1000',
      }),
    ).toEqual({
      enabled: false,
      repoDir: '/src/dev-agent',
      model: 'opus',
      effort: 'high',
      timeoutMs: 7_200_000,
      maxTurns: 40,
      tools: ['Read', 'Bash(git status:*)'],
      maxAnswerChars: 1000,
    });
  });

  test('읽을 수 없는 값은 기본값을 쓴다(기동을 멈추지 않는다)', () => {
    expect(load({ MAINTAIN_MAX_TURNS: 'many', MAINTAIN_ENABLED: 'maybe' })).toMatchObject({ maxTurns: 300, enabled: true });
  });
});
