# dev-agent 를 agent-core v0.1.0 위로 옮기기 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** dev-agent `server/src` 에서 `@forgestead/agent-core` 로 옮겨진 파일을 지우고, core 를 태그 의존으로 가져다 쓴다.
동작은 바꾸지 않는다.

**Architecture:** 설계 문서(agent-core `docs/specs/2026-12-12-core-split-and-early-platforms.md`) 3.1 의 파일을 지우고
import 를 `@forgestead/agent-core/<core 경로>` 로 바꾼다. 일반화된 함수는 dev 값으로 부른다(대부분 core 기본값이 dev 값).
dev 에만 남는 것(스키마·마이그레이션 묶음, `CodingAgent` 포트, 화면 응답 타입 `PortEntry`·`PlatformInfo`)은 dev 파일에 두고
core 의 타입·클래스를 다시 내보낸다(`instanceof` 와 모듈 상태가 하나로 유지되게).

**Tech Stack:** TypeScript, Bun 1.3.14, Hono, SQLite(drizzle 0.45.4), Claude Agent SDK 0.3.336, `@forgestead/agent-core` v0.1.0.

## Global Constraints

- 의존: `"@forgestead/agent-core": "github:Forgestead/agent-core#v0.1.0"`(태그). 브랜치·커밋 해시·`link:` 를 커밋하지 않는다.
- core 를 고치지 않는다. 결함은 오케스트레이터에게 알리고, 급하지 않으면 dev 쪽에서 얇게 감싼다.
- 동작을 바꾸지 않는다. `RunStream` 의 `toolDetail` 같은 core 의 새 선택 옵션은 켜지 않는다.
- 버전(`server/package.json` 의 `version`)은 올리지 않는다.
- 모듈 상태가 있는 core 파일(`log.ts`, `platform/child-env.ts`, `http/embedded-static.ts`, `platform/credential-block.ts`)은
  dev 사본 없이 core 하나만 쓴다.
- 문자열 리터럴이 든 코드는 Write/Edit 도구로 쓴다. 여러 파일 고치기는 스크립트를 파일로 쓴 뒤 돌린다.
- 커밋은 한국어 Conventional Commits, `Co-Authored-By`·`Generated with` 줄 없음. 경로를 지정해 올린다.

## 설계 완료 조건 -> 담당 작업

| 설계 4장 dev 완료 조건                                                                  | 작업            |
|------------------------------------------------------------------------------------------|-----------------|
| `server/src` 에 3.1 의 파일이 남아 있지 않고, 그 경로를 가져오는 import 가 없다          | 1, 2, 3         |
| `bun test`(SLOW_TESTS=1 포함), `bun run typecheck`, `bun run build`, `dist/dev-agent --check` | 2, 3, 4, 7 |
| 화면 앱 `bun test`, `typecheck`, `build` 통과                                            | 2, 7            |
| CI(server 3 OS, web, e2e, release 빌드) 통과, CI 가 `github:` 의존을 받는다             | 5, 8            |
| `bun run engine:smoke` 한 번 통과                                                       | 7               |
| `CLAUDE.md`, `README.md`, `.claude/rules/` 에 지운 경로를 가리키는 곳이 없다, 검증 명령 통과 | 6           |
| `/code-review` 결과 표를 PR 코멘트로                                                     | 대기(오케스트레이터) |
| (4장 본문) 옮긴 시험은 지우고 dev 에만 있는 것을 보던 시험은 남긴다                      | 3               |
| (4장 본문) CLAUDE.md 구조 설명에 core 의존 한 줄                                         | 6               |
| (4장 본문) 개발 보드에 「dev 엔진을 core 실행기로 옮기기」 항목                          | 오케스트레이터가 처리함 |

## 지울 파일 (`server/src` 기준)

- `platform/` 13개 전부: `capture`, `child-env`, `credential-block`, `deadline`, `input-error`, `os`, `port-health`,
  `process-tree`, `real-path`, `run-mode`, `running-build`, `schedule`, `sleep`
- `log.ts`, `config/env.ts`, `db/migrate.ts`, `db/database.ts`
- `http/listen.ts`, `http/access-control.ts`, `http/params.ts`, `http/sse.ts`, `http/static.ts`, `http/embedded-static.ts`
- `usage/limit-text.ts`
- `agent/claude/stream.ts`, `agent/claude/locator.ts`, `agent/claude/probe.ts`, `agent/claude/session-env.ts`

## 남기고 고칠 파일

| 파일                         | 바뀌는 것                                                                                      |
|------------------------------|------------------------------------------------------------------------------------------------|
| `db/open.ts`(새로)           | dev 스키마·마이그레이션으로 core `openDatabase`·`openMemoryDatabase` 를 부르는 얇은 묶음, `Db`·`AppDatabase` 타입 |
| `agent/coding-agent.ts`      | 옮긴 타입·오류(`ActivityKind` … `UsageLimitError`)를 core `claude/types.ts` 에서 가져와 다시 내보냄 |
| `api/platform.ts`            | `PortEntry`·`PlatformInfo` 만 두고 `HealthStatus`·`PortHealth`·`TestResult` 는 core 에서 다시 내보냄 |
| `config/config.ts`           | `AccessConfig`·`accessConfig` 를 core `http/access-control.ts` 것으로                          |
| `maintain/program.ts`(새로)  | `devProgram`: 소스 실행이면 dev `server/src` 와 core `src` 를 함께 본다(PR 검수 뒤 고침). `maintain/service.ts` 가 부른다 |
| `scripts/build.ts`           | 만든 시작 모듈이 core `http/embedded-static.ts` 의 `registerEmbeddedStatic` 을 부름             |
| `scripts/db-generate.ts`     | 만든 `migrations/index.ts` 가 core `db/migrate.ts` 의 `Migration` 타입을 가져옴                 |
| `scripts/notices.ts`         | 묶인 패키지의 `NOTICE` 파일을 서드파티 목록에 싣는다(core 는 Apache-2.0 + NOTICE)               |
| `e2e/seed/issue-sessions.ts` | `db/open.ts` 를 가져옴                                                                         |
| `.github/workflows/*.yml`    | 화면 앱(`@api/platform.ts` 가 core 타입을 다시 내보냄)보다 서버 의존 설치를 먼저, release 경로 조건 |

---

### Task 1: 의존 추가와 dev 묶음 파일

**Files:**
- Modify: `server/package.json`, `server/bun.lock`
- Create: `server/src/db/open.ts`
- Modify: `server/src/agent/coding-agent.ts`, `server/src/api/platform.ts`, `server/src/config/config.ts`

**Interfaces:**
- Produces: `db/open.ts` 의 `type Schema = typeof schema`, `type Db = CoreDb<Schema>`, `type AppDatabase = CoreAppDatabase<Schema>`,
  `openDatabase(home: string): AppDatabase`, `openMemoryDatabase(): AppDatabase`

- [ ] **Step 1:** `server/package.json` 의 `dependencies` 에 `"@forgestead/agent-core": "github:Forgestead/agent-core#v0.1.0"`,
  core 의 peer `"@modelcontextprotocol/sdk": "^1.29.0"` 을 더하고 `bun install` 로 `bun.lock` 을 갱신한다.
  peer 셋(SDK `0.3.336`, drizzle-orm `0.45.4`, hono `^4.10.0`)은 이미 같은 번호다.
- [ ] **Step 2:** `db/open.ts` 를 쓴다.

```ts
import {
  type AppDatabase as CoreAppDatabase,
  type Db as CoreDb,
  openDatabase as openCoreDatabase,
  openMemoryDatabase as openCoreMemoryDatabase,
} from '@forgestead/agent-core/db/database.ts';

import { MIGRATIONS } from './migrations/index.ts';
import * as schema from './schema.ts';

export type Schema = typeof schema;
export type Db = CoreDb<Schema>;
export type AppDatabase = CoreAppDatabase<Schema>;

export function openDatabase(home: string): AppDatabase {
  return openCoreDatabase(home, { schema, migrations: MIGRATIONS });
}

export function openMemoryDatabase(): AppDatabase {
  return openCoreMemoryDatabase({ schema, migrations: MIGRATIONS });
}
```

- [ ] **Step 3:** `agent/coding-agent.ts` 에서 옮긴 정의를 지우고 아래로 바꾼다(남는 것: `Stage`, `Access`, `Overrides`,
  `RunRequest`, `RunInfo`, `tokensText`, 리뷰 타입, `CodingAgent`).

```ts
import {
  type ActivityKind, AgentError, AgentTimeoutError, type AskDecision, type AskHandler, inputTotal, isSessionMissing,
  type Listener, type Permission, type RunResult, UsageLimitError,
} from '@forgestead/agent-core/claude/types.ts';

export {
  type ActivityKind, AgentError, AgentTimeoutError, type AskDecision, type AskHandler, inputTotal, isSessionMissing,
  type Listener, type Permission, type RunResult, UsageLimitError,
};
```

- [ ] **Step 4:** `api/platform.ts` 는 `PortEntry`, `PlatformInfo` 만 두고
  `export type { HealthStatus, PortHealth, TestResult } from '@forgestead/agent-core/api/platform.ts';` 로 바꾼다.
- [ ] **Step 5:** `config/config.ts` 의 `AccessConfig` 인터페이스·`accessConfig` 함수를 지우고 core 것을 가져온다.
- [ ] **Step 6:** 이 시점에는 지운 파일이 없으므로 `bun run typecheck` 가 통과해야 한다. 통과하면 커밋.

```bash
git add server/package.json server/bun.lock server/src/db/open.ts server/src/agent/coding-agent.ts \
  server/src/api/platform.ts server/src/config/config.ts
git commit -m "build(server): agent-core v0.1.0 의존과 dev 묶음 파일 추가"
```

### Task 2: 옮긴 파일 지우기와 import 바꾸기

**Files:**
- Delete: 위 「지울 파일」 전부
- Modify: `server/src/**`, `server/scripts/**`, `server/test/**`(import 만), `e2e/seed/issue-sessions.ts`, `server/src/db/migrations/index.ts`

- [ ] **Step 1 (실패 확인):** 지울 파일을 `git rm` 하고 `bun run typecheck` 를 돌린다. 지운 경로를 찾지 못하는 오류가 난다.
- [ ] **Step 2:** import 바꾸기 스크립트(작업 폴더 밖 scratchpad 에 Write 도구로 쓴다)를 돌린다. 규칙:
  - 상대 경로 import 를 파일 위치로 풀어 `server/src/<옮긴 경로>` 면 `@forgestead/agent-core/<core 경로>` 로 바꾼다
    (`agent/claude/<x>.ts` -> `claude/<x>.ts`, 나머지는 같은 경로).
  - `db/database.ts` 는 `db/open.ts`(상대 경로)로 바꾼다. 거기 없는 이름(`DB_FILE` 등)은 손으로 core 에서 가져온다.
  - `http/app.ts` 의 `Handler` 는 그대로 둔다(core `listen` 의 `Handler` 와 모양이 맞다).
- [ ] **Step 3:** 손으로 고칠 곳.
  - `maintain/service.ts`: 처음에는 `thisProgram(resolve(import.meta.dir, '..'))` 로 dev `server/src` 만 넘겼다.
    소스 실행에서 core 판만 바뀐 것을 놓친다는 PR 검수 지적으로 `maintain/program.ts` 의 `devProgram` 으로 바꿨다.
  - `importer/cli.ts`: `DB_FILE` 은 core `db/database.ts` 에서.
  - `scripts/build.ts`: 시작 모듈 글의 `'../src/http/embedded-static.ts'` -> `'@forgestead/agent-core/http/embedded-static.ts'`.
  - `scripts/db-generate.ts` 와 `src/db/migrations/index.ts`: `Migration` 타입을 `@forgestead/agent-core/db/migrate.ts` 에서.
- [ ] **Step 4:** `bun run typecheck`, `bun test` 가 통과한다(옮긴 시험도 core 를 가리키므로 아직 돈다).
  `grep -rnE "from '[^']*(platform/|/log\.ts|config/env\.ts|db/(migrate|database)\.ts|http/(listen|access-control|params|sse|static|embedded-static)\.ts|usage/limit-text\.ts|claude/(stream|locator|probe|session-env)\.ts)'" server/src server/scripts server/test e2e`
  가 core 경로만 낸다.
- [ ] **Step 5:** 커밋 `refactor(server): 옮긴 공통 부품을 지우고 agent-core 에서 가져오기`.

### Task 3: 옮긴 시험 정리

사례 이름으로 core `test/` 와 대조했다(scratchpad 의 `test-names.ts`). core 에 같은 이름이 있고 옮긴 모듈을 바로 시험하는 사례만
지운다. dev 의 조립(`createHandler`, `ClaudeSdkAgent`, `VerifyService`, `db/open.ts`, 빌드 스크립트)을 거치는 사례와 core 에
같은 이름이 없는 사례는 남긴다.

| dev 시험 파일               | 처리                                                                                                          |
|-----------------------------|---------------------------------------------------------------------------------------------------------------|
| `access-control.test.ts`    | 지움(15개, 모두 core 에 같은 이름)                                                                            |
| `capture.test.ts`           | 지움(3개, core)                                                                                               |
| `deadline.test.ts`          | 지움(3개, core)                                                                                               |
| `listen.test.ts`            | 4개 지움(core). 그중 `Bun.serve` 훑기 1개는 core 것이 core 소스만 훑어서, PR 검수 뒤 dev 소스를 훑게 되살림 |
| `log.test.ts`               | 지움(16개, core)                                                                                              |
| `params.test.ts`            | 지움(4개, core)                                                                                               |
| `real-path.test.ts`         | 지움(7개, core)                                                                                               |
| `running-build.test.ts`     | 지움(3개, core)                                                                                               |
| `sleep.test.ts`             | 지움(4개, core)                                                                                               |
| `platform.test.ts`          | 지움(11개, core)                                                                                              |
| `child-env.test.ts`         | `cleanEnv`·`isSecretKey` 단위 5개 지움. 「앱 설정의 비밀 키를 목록이 덮는다」(dev 는 core 기본 목록에 기댄다), 훑기 3개(`child-env` 사용, 스크립트의 `.env` 자동 읽기 끄기, 자식 Bun 의 `--no-env-file`), 표기 판별 1개 남김 |
| `credential-block.test.ts`  | core 와 같은 5개 지움. `VerifyService` 사례 1개 남김                                                           |
| `embedded-static.test.ts`   | `serveEmbedded` 단위 3개 지움. `createHandler` 를 거치는 1개, 빌드 스크립트 4개, 빌드한 실행 파일 1개 남김       |
| `db.test.ts`                | 「닫기」 3개, 「마이그레이션」 8개 지움. 「스키마」 7개, 「마이그레이션 목록」 3개, `db/open.ts` 를 거치는 「DB 파일」 1개 남김 |
| `usage.test.ts`             | 「한도 안내 문구」 3개 지움(core `limit-text.test.ts`). 사용량 기록 7개 남김                                   |
| `config.test.ts`            | 「.env 읽기」 6개, 「실행 방식」 4개 지움. 「쉼표 목록」은 이름이 다르지만 세 검사가 core 「쉼표 목록과 빈 값」(더 넓은 검사)에 그대로 있어 지움. 「설정」 4개 남김 |
| `api-contract.test.ts`      | 「같은 폴더의 파일 말고는 아무것도 가져오지 않는다」를 두 사례로 바꿈: core 응답 타입은 타입으로만 가져온다, 그 core 파일은 아무것도 가져오지 않는다 |
| `agent-tools.test.ts`       | 「Claude Code 실행 파일 찾기」 3개 지움(core `locator.test.ts`). 나머지 남김                                   |
| `issue-event-bus.test.ts`   | 「SSE 응답」 4개 지움(core `sse.test.ts`). 이벤트 버스 7개 남김                                               |
| `agent-port.test.ts`        | 모두 남김(core 와 같은 이름 없음)                                                                              |
| `app.test.ts`, `agent-engine.test.ts` | 모두 남김(dev `createHandler`·`ClaudeSdkAgent` 를 거친다)                                            |

- [ ] **Step 1:** 위 표대로 지우고, 남은 파일의 쓰지 않게 된 import·도우미를 지운다.
- [ ] **Step 2:** `bun run typecheck`, `SLOW_TESTS=1 bun test` 통과. 시험 수 변화를 적어 둔다.
- [ ] **Step 3:** 커밋 `test(server): core 로 옮긴 시험을 지우고 dev 조립을 보는 사례만 남기기`.

### Task 4: 서드파티 목록에 NOTICE 싣기

core 는 Apache-2.0 이고 `NOTICE` 가 있다. Apache-2.0 4(d) 는 NOTICE 의 내용을 함께 주라고 한다.

- [ ] **Step 1 (실패하는 시험):** `test/notices.test.ts`(없으면 새로)에 사례를 더한다: 패키지 폴더에 `NOTICE` 가 있으면
  `packageNotice(dir).notice` 가 그 글이고, `noticesText` 출력에 들어간다. 없으면 `notice` 항목이 없고 출력에도 없다.
- [ ] **Step 2:** `bun test test/notices.test.ts` 실패 확인.
- [ ] **Step 3:** `PackageNotice` 에 선택 속성 `readonly notice?: string` 을 더하고(없으면 항목을 두지 않아 기존 `toEqual` 시험이
  그대로 통한다), `packageNotice` 가 `NOTICE(.md|.txt)?` 를 읽고, `noticesText` 가 라이선스 글 뒤에 `NOTICE` 글을 코드 블록으로
  싣는다. 화면 패키지(`webNotices`)에는 이 항목이 없다.
- [ ] **Step 4:** 시험 통과, `bun run build` 뒤 `dist/THIRD_PARTY_NOTICES.md` 에 `## @forgestead/agent-core 0.1.0` 과 NOTICE 글.
- [ ] **Step 5:** 커밋 `build(server): 서드파티 목록에 묶인 패키지의 NOTICE 싣기`.

### Task 5: CI

- [ ] **Step 1:** `server.yml` 서버 작업과 `release.yml` 빌드 작업에서 `의존성 설치`(server)를 `화면 앱 빌드`보다 앞에 둔다.
  `web` 작업은 `server/` 에서도 `bun install --frozen-lockfile` 을 돌린다(화면 타입 검사가 `../server/src/api` 를 읽고,
  `api/platform.ts` 가 core 타입을 다시 내보낸다).
- [ ] **Step 2:** `release.yml` 의 PR 경로 조건에서 지운 파일(`server/src/log.ts`, `server/src/http/embedded-static.ts`,
  `server/src/platform/run-mode.ts`)을 빼고 dev 에 남는 것만 둔다(core 판은 `server/package.json`·`server/bun.lock` 이 덮는다).
- [ ] **Step 3:** 커밋 `ci: 서버 의존(공통 코어)을 화면 앱 빌드 전에 받기`.

### Task 6: 문서

- [ ] **Step 1:** `grep -rnE '<지운 경로 정규식>' CLAUDE.md README.md .claude server/release` 로 찾는다.
- [ ] **Step 2:** `CLAUDE.md`: 「포트-어댑터 구조」에 「분야와 무관한 기반은 `@forgestead/agent-core`(태그 의존)」 한 줄,
  지운 경로(`platform/port-health.ts`)를 core 경로로, 줄 수는 늘리지 않는다.
- [ ] **Step 3:** `.claude/rules/server.md`, `agent-engine.md` 등: 옮긴 함정 설명은 줄이고 「core 규칙 `<주제>.md`」로
  core 규칙 파일을 가리킨다(이 표기는 CLAUDE.md 「경로 표기」에 정의: 설치본 `server/node_modules/@forgestead/agent-core/`,
  원본 https://github.com/Forgestead/agent-core). 남은 dev 몫(조립, 스키마, `ClaudeSdkAgent`)은 그대로.
- [ ] **Step 4:** 고친 파일마다 `claude-md-rules.md` 의 검증 명령(줄 수, 120자, 금지 문자, `git diff --check`)을 돌린다.
  다시 grep 해 0건.
- [ ] **Step 5:** 커밋 `docs: agent-core 로 옮긴 부품의 경로와 함정을 core 문서로 가리키기`.

### Task 7: 확인

- [ ] `server/`: `SLOW_TESTS=1 bun test`, `bun run typecheck`, `bun run build`, `dist/dev-agent --check`.
- [ ] `web/`: `bun test`, `bun run typecheck`, `bun run build`.
- [ ] e2e 두 묶음(`e2e/scripts/run-group.sh`).
- [ ] `bun run engine:smoke` 한 번(실제 Claude, haiku, 임시 폴더).
- [ ] 화면을 띄워 Playwright 로 여섯 화면을 열고 스크린샷을 남긴다.

### Task 8: PR 과 CI

- [ ] `git push -u origin refactor/use-agent-core`, `gh pr create --base main`(PR 템플릿의 절).
- [ ] CI(server 3 OS, web, e2e, release 빌드)가 통과할 때까지 커밋을 더해 고친다.
- [ ] 완료 조건 표를 다시 대조하고 보고서를 쓴다.
