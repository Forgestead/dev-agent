import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config/config.ts';
import { type AppDatabase, openMemoryDatabase } from '../src/db/open.ts';
import { createHandler } from '../src/http/app.ts';
import { skillRoutes } from '../src/http/skill-routes.ts';
import { Settings } from '../src/setting/settings.ts';
import { DEFAULT_SKILLS } from '../src/skill/default-skills.ts';
import { appliesTo, DEFAULT_STAGES, INLINE_MAX, NOTE_MAX, stageList, STAGES, validate } from '../src/skill/skill.ts';
import { REVIEW_RULES_MAX, SEEDED_KEY, SkillService } from '../src/skill/skill-service.ts';
import { SkillStore } from '../src/skill/skill-store.ts';

/** Java `SkillServiceTest` 를 옮긴 것 + 저장소·파일 정리·화면 API. */

let tmp: string;
let database: AppDatabase;
let settings: Settings;
let store: SkillStore;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dev-agent-skill-'));
  database = openMemoryDatabase();
  settings = new Settings(database.db);
  store = new SkillStore(database.db);
});
afterEach(() => {
  database.close();
  rmSync(tmp, { recursive: true, force: true });
});

function service(): SkillService {
  const s = new SkillService(store, settings, join(tmp, 'skills'));
  s.start();
  return s;
}

/** 기본 스킬을 심지 않은 채 시작한다(시험할 스킬만 두려고). */
function bare(): SkillService {
  settings.set(SEEDED_KEY, '1');
  return service();
}

describe('스킬', () => {
  test('이름·설명·본문을 검증하고 정리한다', () => {
    expect(() => validate({ name: 'Bad Name', description: 'd', body: 'b' })).toThrow(InputError);
    expect(() => validate({ name: 'ok-name', description: ' ', body: 'b' })).toThrow('설명을 입력하세요');
    expect(() => validate({ name: 'ok-name', description: 'd', body: ' ' })).toThrow('본문(지침)을 입력하세요.');
    expect(() => validate({ name: 'ok-name', description: 'd'.repeat(301), body: 'b' })).toThrow('설명은 300자 이내로 쓰세요.');
    expect(() => validate({ name: 'ok-name', description: 'd', body: 'b'.repeat(40_001) })).toThrow('본문이 너무 깁니다(40000자 이내).');
    expect(
      validate({ name: ' commit-convention ', description: '커밋 메시지를  쓸 때', body: '  본문  ', stages: 'fix, nope ,verify' }),
    ).toEqual({
      name: 'commit-convention',
      description: '커밋 메시지를 쓸 때',
      body: '본문',
      stages: 'fix,verify',
      enabled: true,
    });
    // 단계를 비우면 전 단계
    expect(validate({ name: 'all', description: 'd', body: 'b' }).stages).toBe('analyze,fix,verify,research,maintain,workspace');
  });

  test('단계에 맞는 스킬만 싣고, 짧은 본문은 그대로·긴 본문은 파일 참조', () => {
    const svc = bare();
    svc.save({ name: 'short-fix', description: '수정할 때', body: '짧은 지침', stages: 'fix' });
    svc.save({ name: 'long-all', description: '항상', body: '가'.repeat(INLINE_MAX + 1) });
    svc.save({ name: 'off', description: '꺼짐', body: 'x', stages: 'fix', enabled: false });

    const fix = svc.promptNote('fix');
    expect(fix).toContain('### 스킬: short-fix\n언제: 수정할 때\n짧은 지침');
    expect(fix).toContain(
      `### 스킬: long-all\n언제: 항상\n지침 전문은 길어서 파일에 있습니다. 이 스킬이 필요하면 먼저 Read 로 읽으세요: ${svc.file('long-all').replaceAll('\\', '/')}`,
    );
    expect(fix).not.toContain('가'.repeat(50));
    expect(fix).not.toContain('스킬: off');

    const research = svc.promptNote('research');
    expect(research).not.toContain('short-fix'); // fix 전용
    expect(research).toContain('long-all'); // 단계 미지정 = 전 단계

    expect(readFileSync(svc.file('long-all'), 'utf8')).toStartWith('---\nname: long-all\ndescription: 항상\n---\n\n');
    database.close();
    database = openMemoryDatabase();
    store = new SkillStore(database.db);
    settings = new Settings(database.db);
    expect(bare().promptNote('fix')).toBe('');
  });

  test('인라인 합계 상한을 넘는 스킬은 파일 참조로 돌린다', () => {
    const svc = bare();
    for (const n of ['a1', 'a2', 'a3', 'a4', 'a5']) {
      svc.save({ name: n, description: 'd', body: 'x'.repeat(INLINE_MAX), stages: 'fix' });
    }
    const note = svc.promptNote('fix');
    expect(note.length).toBeLessThan(NOTE_MAX + 2000);
    expect(note).toContain('a5\n언제: d\n지침 전문은 길어서 파일에 있습니다.');
  });

  test('PR 리뷰 규칙(review)은 고른 스킬만이다: 단계를 비운 「전 단계」와 옛 행에는 들지 않는다', () => {
    // 비우면 review 를 뺀 여섯
    expect(stageList('')).toEqual([...DEFAULT_STAGES]);
    expect(stageList(null)).toEqual(['analyze', 'fix', 'verify', 'research', 'maintain', 'workspace']);
    expect(DEFAULT_STAGES).not.toContain('review');
    expect(STAGES).toContain('review');
    // 모르는 키만 적은 것도 비운 것과 같다
    expect(stageList('nope')).not.toContain('review');
    // 고르면 든다
    expect(stageList('review')).toEqual(['review']);
    expect(stageList('fix, REVIEW')).toEqual(['fix', 'review']);
    expect(validate({ name: 'rule', description: 'd', body: 'b', stages: 'review,verify' }).stages).toBe('review,verify');

    const on = { enabled: true };
    expect(appliesTo({ ...on, stages: null }, 'review')).toBe(false);
    expect(appliesTo({ ...on, stages: '' }, 'review')).toBe(false);
    // 3.6.0 전에 「전 단계」로 저장된 행(여섯 단계가 명시돼 있다)
    expect(appliesTo({ ...on, stages: 'analyze,fix,verify,research,maintain,workspace' }, 'review')).toBe(false);
    expect(appliesTo({ ...on, stages: 'review' }, 'review')).toBe(true);
    expect(appliesTo({ enabled: false, stages: 'review' }, 'review')).toBe(false);
    // 리뷰 규칙으로만 고른 스킬은 다른 단계의 프롬프트에 실리지 않는다
    expect(appliesTo({ ...on, stages: 'review' }, 'fix')).toBe(false);
  });

  test('reviewRules: review 를 고른 켜진 스킬의 본문을 이름 아래에 잇는다. 없으면 null', () => {
    const svc = bare();
    expect(svc.reviewRules()).toBeNull();
    svc.save({ name: 'all-stages', description: '항상', body: '일반 지침' });
    svc.save({ name: 'commit-rule', description: '커밋', body: '커밋 규칙', stages: 'fix' });
    // 일반 스킬만 있으면 리뷰 규칙이 없다
    expect(svc.reviewRules()).toBeNull();

    svc.save({ name: 'no-nan', description: 'NaN 금지', body: '  내보내는 함수는 NaN 을 돌려주지 않는다.\n', stages: 'review' });
    svc.save({ name: 'api-shape', description: '응답 모양', body: '응답에는 ok 가 있어야 한다.', stages: 'verify,review' });
    svc.save({ name: 'off-rule', description: '꺼짐', body: '꺼 둔 규칙', stages: 'review', enabled: false });
    expect(svc.reviewRules()).toBe('## api-shape\n응답에는 ok 가 있어야 한다.\n\n## no-nan\n내보내는 함수는 NaN 을 돌려주지 않는다.');

    // 리뷰 규칙은 리뷰 세션의 스킬 안내가 아니다 — 다른 단계의 프롬프트에도 고른 단계에만 실린다
    expect(svc.promptNote('fix')).not.toContain('no-nan');
    expect(svc.promptNote('verify')).toContain('api-shape');

    svc.delete('api-shape');
    svc.delete('no-nan');
    expect(svc.reviewRules()).toBeNull();
  });

  test('리뷰 규칙이 있던 것을 고치거나 끄거나 지우면 알린다(자동 병합 정책), 없다가 생기거나 다른 스킬이 바뀐 것은 아니다', () => {
    const svc = bare();
    const changed: string[] = [];
    svc.setOnReviewRulesChange((what) => changed.push(what));
    svc.save({ name: 'no-nan', description: 'NaN 금지', body: 'NaN 을 돌려주지 않는다.', stages: 'review' });
    svc.save({ name: 'commit-rule', description: '커밋', body: '커밋 규칙', stages: 'fix' });
    svc.save({ name: 'no-nan', description: '설명만 바꿈', body: 'NaN 을 돌려주지 않는다.', stages: 'review' });
    svc.delete('commit-rule');
    expect(changed).toEqual([]);

    svc.save({ name: 'no-nan', description: 'NaN 금지', body: 'NaN 을 돌려주지 않는다(느슨하게).', stages: 'review' });
    svc.save({ name: 'no-nan', description: 'NaN 금지', body: 'NaN 을 돌려주지 않는다(느슨하게).', stages: 'review', enabled: false });
    svc.save({ name: 'no-nan', description: 'NaN 금지', body: 'NaN 을 돌려주지 않는다.', stages: 'review' });
    svc.delete('no-nan');
    expect(changed).toEqual(["PR 리뷰 규칙 스킬 'no-nan' 저장", "PR 리뷰 규칙 스킬 'no-nan' 저장", "PR 리뷰 규칙 스킬 'no-nan' 삭제"]);
  });

  test('리뷰 규칙을 하나 더 더한 것은 알리지 않는다 — 더한 규칙이 상한을 채워 앞의 규칙을 밀어내면 알린다(PR #33 리뷰)', () => {
    const svc = bare();
    const changed: string[] = [];
    svc.setOnReviewRulesChange((what) => changed.push(what));
    svc.save({ name: 'r2', description: 'd', body: '나'.repeat(3000), stages: 'review' });
    svc.save({ name: 'r3', description: 'd', body: '다', stages: 'review' });
    expect(changed).toEqual([]);

    // 이름순으로 앞에 서는 r1 이 r2 를 밀어낸다(r1 + r2 가 상한을 넘는다) → r2 가 리뷰에서 빠진다
    svc.save({ name: 'r1', description: 'd', body: '가'.repeat(3500), stages: 'review' });
    expect(changed).toEqual(["PR 리뷰 규칙 스킬 'r1' 저장"]);
  });

  test('reviewRules: 상한(6,000자)은 스킬 경계에서 지킨다 — 통째로 들어가는 스킬까지만 싣는다(문장 중간에서 자르지 않는다)', () => {
    const svc = bare();
    svc.save({ name: 'r1', description: 'd', body: '가'.repeat(3000), stages: 'review' });
    svc.save({ name: 'r2', description: 'd', body: `${'나'.repeat(3500)} 단, 시험 코드는 예외다.`, stages: 'review' });
    svc.save({ name: 'r3', description: 'd', body: '다', stages: 'review' });
    // r2 는 통째로 들어가지 않는다 → r1 까지만. 뒤의 짧은 r3 로 건너뛰지 않는다(무엇이 빠졌는지 알기 쉽게)
    expect(svc.reviewRules()).toBe(`## r1\n${'가'.repeat(3000)}`);

    // 딱 맞게 들어가면 싣는다(스킬 사이의 빈 줄까지 센다)
    svc.delete('r2');
    svc.delete('r3');
    const head = '## r1\n'.length + 3000 + 2 + '## r2\n'.length;
    svc.save({ name: 'r2', description: 'd', body: '나'.repeat(REVIEW_RULES_MAX - head), stages: 'review' });
    expect(svc.reviewRules()).toHaveLength(REVIEW_RULES_MAX);
    expect(svc.reviewRules()).toEndWith('나나');
    svc.save({ name: 'r2', description: 'd', body: '나'.repeat(REVIEW_RULES_MAX - head + 1), stages: 'review' });
    expect(svc.reviewRules()).toBe(`## r1\n${'가'.repeat(3000)}`);
  });

  test('reviewRules: 첫 스킬 하나가 상한을 넘으면 그것만 잘라 싣는다', () => {
    const svc = bare();
    svc.save({ name: 'r1', description: 'd', body: '가'.repeat(7000), stages: 'review' });
    svc.save({ name: 'r2', description: 'd', body: '나', stages: 'review' });
    const rules = svc.reviewRules()!;
    expect(rules).toHaveLength(REVIEW_RULES_MAX);
    expect(rules).toStartWith('## r1\n가가');
    expect(rules).not.toContain('r2');
  });

  test('작업 공간에서 이름으로 고른 스킬도 꺼 두면 싣지 않는다(꺼짐은 단계 적용과 같은 규칙)', () => {
    const svc = bare();
    svc.save({ name: 'commit-convention', description: '커밋할 때', body: '지침', stages: 'fix' });
    svc.save({ name: 'paper-style', description: '논문 쓸 때', body: '지침', stages: 'fix', enabled: false });
    const note = svc.promptNote('workspace', ['commit-convention', 'paper-style']);
    expect(note).toContain('스킬: commit-convention');
    expect(note).not.toContain('paper-style');
  });

  test('기본 스킬은 검증을 통과하고, 짧고, 단계가 정해져 있다', () => {
    expect(DEFAULT_SKILLS.length).toBeGreaterThan(0);
    let total = 0;
    for (const s of DEFAULT_SKILLS) {
      const v = validate(s);
      expect(v.body.length).toBeLessThanOrEqual(INLINE_MAX);
      expect(appliesTo(v, 'maintain')).toBe(false); // 플랫폼 관리 세션에 실리면 안 된다
      expect(appliesTo(v, 'research')).toBe(false);
      total += v.body.length;
    }
    expect(total).toBeLessThanOrEqual(NOTE_MAX / 2);
  });

  test('기본 스킬은 설치당 한 번만 심는다(지운 것을 되살리지 않고, 고친 것을 덮어쓰지 않는다)', () => {
    const first = service();
    expect(first.list().map((s) => s.name)).toEqual(['new-dependency', 'regression-test']);
    expect(settings.get(SEEDED_KEY)).toBe('1');

    first.delete('new-dependency');
    first.save({ name: 'regression-test', description: '고친 설명', body: '고친 본문', stages: 'fix' });
    const again = service(); // 다음 기동
    expect(again.list().map((s) => [s.name, s.description])).toEqual([['regression-test', '고친 설명']]);

    // 화면의 「기본 스킬 다시 넣기」는 표시와 무관하게 없는 것만
    expect(again.restoreDefaults()).toBe(1);
    expect(again.list().map((s) => [s.name, s.description])).toEqual([
      ['new-dependency', DEFAULT_SKILLS[1]!.description!],
      ['regression-test', '고친 설명'],
    ]);
    expect(again.restoreDefaults()).toBe(0);
  });

  test('지운 스킬의 파일은 지운다(사용자가 둔 다른 파일이 있으면 폴더는 남긴다)', () => {
    const svc = bare();
    svc.save({ name: 'gone', description: 'd', body: 'b' });
    svc.save({ name: 'kept-dir', description: 'd', body: 'b' });
    writeFileSync(join(tmp, 'skills', 'kept-dir', 'notes.txt'), '내 메모');
    expect(svc.delete('gone')).toBe(true);
    expect(svc.delete('kept-dir')).toBe(true);
    expect(svc.delete('nope')).toBe(false);
    expect(existsSync(join(tmp, 'skills', 'gone'))).toBe(false);
    expect(existsSync(join(tmp, 'skills', 'kept-dir', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(tmp, 'skills', 'kept-dir', 'notes.txt'))).toBe(true);
  });

  test('다른 인스턴스(같은 작업 디렉터리를 쓰는 Java 앱·--check)의 스킬 파일은 지우지 않는다', () => {
    mkdirSync(join(tmp, 'skills', 'java-only'), { recursive: true });
    writeFileSync(join(tmp, 'skills', 'java-only', 'SKILL.md'), '다른 인스턴스의 긴 스킬');
    const svc = bare(); // 기동
    svc.save({ name: 'mine', description: 'd', body: 'b' });
    svc.delete('mine');
    expect(existsSync(join(tmp, 'skills', 'java-only', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(tmp, 'skills', 'mine'))).toBe(false);
  });

  test('파일을 내보내지 못해도 프롬프트 주입은 계속한다', () => {
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, 'skills'), '폴더가 아니라 파일'); // 폴더를 만들 수 없다
    const svc = bare();
    svc.save({ name: 'a-skill', description: 'd', body: '지침', stages: 'fix' });
    expect(svc.promptNote('fix')).toContain('지침');
  });
});

describe('스킬 화면 API', () => {
  const config = loadConfig({}, new Map(), tmpdir());
  const BASE = `http://127.0.0.1:${config.port}`;

  async function call(method: string, path: string, form?: Record<string, string>): Promise<{ status: number; body: any }> {
    const init: RequestInit = { method };
    if (form !== undefined) {
      init.body = new URLSearchParams(form).toString();
      init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    }
    const res = await createHandler(config, { routes: [skillRoutes(svc)] })(new Request(BASE + path, init));
    return { status: res.status, body: await res.json() };
  }
  let svc: SkillService;

  test('목록·저장·삭제·기본 스킬 다시 넣기(Java 와 같은 응답)', async () => {
    svc = bare();
    expect(
      (await call('POST', '/api/skills', { name: ' my-skill ', description: '설명', body: '본문', stages: 'fix,verify', enabled: 'false' }))
        .body,
    ).toEqual({
      ok: true,
      result: "스킬 'my-skill' 저장 — 다음 실행부터 반영",
    });
    const list = (await call('GET', '/api/skills')).body;
    // 고를 수 있는 단계에는 PR 리뷰 규칙(review)도 있다. 단계를 비운 저장은 review 를 뺀 여섯으로 풀린다
    expect(list.stages).toEqual(['analyze', 'fix', 'verify', 'research', 'maintain', 'workspace', 'review']);
    expect(list.skills).toEqual([
      {
        name: 'my-skill',
        description: '설명',
        body: '본문',
        stages: ['fix', 'verify'],
        enabled: false,
        chars: 2,
        updatedAt: expect.any(String),
      },
    ]);
    expect((await call('POST', '/api/skills', { name: 'Bad', description: 'd', body: 'b' })).body).toEqual({
      ok: false,
      result: '이름은 영소문자·숫자·하이픈 2~47자여야 합니다(예: commit-convention).',
    });
    expect((await call('POST', '/api/skills', { name: 'x-y', description: 'd' })).status).toBe(400);
    expect((await call('POST', '/api/skills/defaults')).body).toEqual({ ok: true, result: '기본 스킬 2개를 다시 넣었습니다' });
    expect((await call('POST', '/api/skills/defaults')).body).toEqual({
      ok: true,
      result: '기본 스킬이 이미 모두 있습니다(고친 내용은 그대로 둡니다)',
    });
    expect((await call('POST', '/api/skills/delete', { name: 'my-skill' })).body).toEqual({ ok: true, result: "스킬 'my-skill' 삭제" });
    expect((await call('POST', '/api/skills/delete', { name: 'my-skill' })).body).toEqual({
      ok: false,
      result: "'my-skill' 스킬이 없습니다",
    });
  });
});
