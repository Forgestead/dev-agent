# Dev Agent - Claude 작업 가이드

Dev Agent 는 로컬에서 도는 에이전트 운용 플랫폼이다. GitHub 이슈 수정 에이전트, 메신저 봇(선택), 질의와 루틴,
작업 공간, 플랫폼 관리를 한 프로그램(실행 파일 `dev-agent`)에 담았다. 제품 이름은 Dev Agent 하나만 쓴다.

이 문서는 이 저장소에서 작업하는 Claude 와 사람이 먼저 알아야 할 것만 적는다.
기능과 화면은 `README.md`, 사용자용 설치 안내는 `server/release/INSTALL.md`, 주제별 규칙은 `.claude/rules/` 에 있다.

## 확인 명령

```bash
cd server && bun install --frozen-lockfile && bun run typecheck && bun run test
cd server && bun run test test/<파일>.test.ts
cd web && bun install --frozen-lockfile && bun run typecheck && bun run test && bun run build
cd server && bun run lint && cd ../web && bun run lint   # 포맷, 린트 검사. 고치기는 bun run format
```

- 시험은 `bun run test`(`bun test --no-env-file`)로 돌린다. 맨 `bun test` 는 `.env` 를 먼저 읽는다.
- Bun 은 `server/.bun-version` 의 판과 맞춘다. CI 도 그 판으로 돈다.
- 포맷, 린트 설정은 core `lint/` 한 벌이다(`server/eslint.config.ts`, `web/eslint.config.ts`). 화면 앱은 server 의 core 설치본을 읽는다.
- 엔진, 이슈, 질의, 플랫폼 관리, 작업 공간을 바꾸면 `cd server && bun run <이름>:smoke` 를 돌린다(실제 Claude, 토큰을 쓴다).
  이름은 `engine`, `issue`, `research`, `maintain`, `workspace` 다.

## 스택

- TypeScript, Bun, Hono. DB 는 홈 폴더의 SQLite 파일 하나다. 에이전트 엔진은 Claude Agent SDK 다.
- 목적은 설치형 제품의 품질이다. JDK 나 DB 서버 없이 실행 파일 하나로 설치하고 빠르게 기동한다.
- 화면은 화면 앱(`web/`, React, Vite) 하나다. 상세는 `.claude/rules/web.md` 에 있다.
- 계획과 작업 목록은 조직 프로젝트 「개발」(비공개)에 있다.

## LLM 호출

LLM 호출은 전부 Claude Agent SDK 로 이 PC 에 설치된 Claude Code 를 띄운다(`agent/claude/sdk-agent.ts`).
한 번 실행하는 부분은 core 실행기 `runClaudeOnce` 다. 단계 정책은 `.claude/rules/agent-engine.md` 에 있다.

- 구독 로그인이 기본이다. 환경에 `ANTHROPIC_API_KEY` 가 있으면 그것으로도 돈다. 플랫폼 설정에는 API 키가 없다.
- 코딩은 저장소 worktree 에서 세션을 만들거나 이어 쓴다(`resume`).

## 경로 표기

백엔드는 `server/`, 화면 앱은 `web/` 에 있다. 이 문서와 `.claude/rules/` 의 경로는 아래 기준으로 읽는다.

| 표기                               | 기준                                         |
|------------------------------------|----------------------------------------------|
| `static/…`                         | `server/static/…`                            |
| `test/…`, `scripts/…`, `release/…` | `server/` 아래                               |
| 그 밖의 `…/….ts`                   | `server/src/`                                |
| `web/…`                            | 화면 앱                                      |
| core `…`, core 규칙 `<이름>.md`    | 공통 코어의 `src/…`, `.claude/rules/<이름>.md` |

`server/static/` 에는 고정해 둔 vendor 와 화면 앱 빌드 결과 `app/` 이 있다.

## 공통 코어

- 분야와 무관한 기반은 `@forgestead/agent-core` 다. `server/package.json` 에 태그(`github:Forgestead/agent-core#v<판>`)로만
  받는다. 브랜치, 커밋 해시, 로컬 링크로 바꾸지 않는다. 설치본은 `server/node_modules/@forgestead/agent-core/` 다.
- core 를 이 저장소에서 고치지 않는다. 모자란 것은 core 저장소에서 판을 올린다.

## 포트와 어댑터

- 도메인 코어(issue, research, workspace, maintain, command, http, `messenger/messenger-service.ts`)는 포트만 의존한다.
  어댑터(`agent/claude/*`, 메신저 어댑터)를 직접 가져오지 않는다.
- 구현체는 조립(`boot/services.ts`) 한 곳이 고른다. 포트, 메신저 id, 상태 확인의 규칙은 `.claude/rules/server.md` 에 있다.

## 한눈에

| 구성               | 위치                                                                                                               |
|--------------------|--------------------------------------------------------------------------------------------------------------------|
| 메신저 명령        | `messenger/` `command/`                                                                                            |
| 이슈 에이전트      | `issue/`, `http/issue-routes.ts`                                                                                   |
| 에이전트 대시보드  | `web/src/screens/agent/`, `http/issue-routes.ts`(`/api/agent/*`, `/api/issues-merge`)                              |
| 질의(리서치)       | `research/`, `http/research-routes.ts`, `web/src/screens/research/`                                                |
| 루틴(예약 질의)    | `routine/`, `http/routine-routes.ts`                                                                               |
| 작업 공간          | `workspace/`, `http/workspace-routes.ts`, `web/src/screens/workspace/`                                             |
| 플랫폼 관리        | `maintain/`, `http/maintain-routes.ts`, `web/src/ui/Maintain.tsx`                                                  |
| 스킬/MCP/구성 묶음 | `skill/` `mcp/` `bundle/`, `http/skill-routes.ts`, `mcp-routes.ts`, `bundle-routes.ts`, `agent-settings-routes.ts` |
| 알림함             | `notify/`, `http/notification-routes.ts`, `web/src/lib/notices.ts`, `web/src/ui/TopBar.tsx`                        |
| 사용량/연동 카드   | `usage/`, `http/usage-routes.ts`, `platform-routes.ts`                                                             |
| 플랫폼 전환        | `config/peers.ts`, core `http/peer-routes.ts`, `web/src/ui/PlatformSwitcher.tsx`                                   |
| 기동/운영          | `main.ts` `boot/` `ops/` `importer/`, `http/system-routes.ts`, `doctor-routes.ts`                                  |
| 공통               | `http/`(라우트), `config/`(설정 키), `db/`(스키마, `open.ts`), `setting/`(`bot_setting`). 나머지는 core        |
| 화면 앱            | `web/`, `api/`(서버와 함께 쓰는 응답 타입/화면 목록), `http/screens.ts`                                            |
| React 화면         | `web/src/screens/`(`home/`, `agent/`, `research/`, `workspace/`, `Messenger.tsx`, `settings/`)                     |

## Git

이 저장소 자체를 고칠 때의 규칙은 `.claude/skills/git-workflow/SKILL.md` 에 있다.

## 버전

버전은 `server/package.json` 의 `version` 한 곳에 둔다. 사용자에게 보이는 변경을 커밋할 때 같이 올린다.
올리는 기준과 지나온 버전은 `.claude/rules/release.md` 의 「버전」에 있다.

## 함정

실측으로 확인한 것이다. 주제별 함정은 그 주제의 `.claude/rules/` 파일에 있다.

### 도구 금지

- 도구 금지는 `agent/claude/tools.ts` 의 `disallowedTools` 한 곳(T-023)이다. 금지가 허용보다 우선한다.
- 그래서 플랫폼 관리가 아닌 세션은 `*-tools` 설정에 curl 을 넣어도 막힌다. 로컬 API 는 플랫폼 관리 세션만 쓴다.
- 허용 목록의 파일 도구를 이름만 적으면(`Read`) 작업 폴더 밖도 읽히고 써진다(Claude Code 2.1.346).
  엔진의 `scopeFileTools` 가 묶는다. 세부는 `.claude/rules/agent-engine.md` 의 「읽기 범위」에 있다.

### heredoc 으로 소스 고치기

- Bash 도구의 heredoc 으로 Python, sed 를 돌려 소스의 문자열 리터럴에 `\n`, `\\` 를 쓰면 이스케이프가 한 단계 벗겨진다.
  따옴표 친 heredoc 이나 이중 백슬래시여도 같다. 작은따옴표가 든 `<<'EOF'` 는 "unexpected EOF" 로 깨진다.
- 문자열 리터럴이 든 줄은 Edit, Write 도구로 넣는다. 여러 파일을 고치는 스크립트는 Write 도구로 파일에 쓴 뒤 실행한다.

### 서브 에이전트의 작업트리 격리

- 서브 에이전트를 작업트리 격리로 띄우면 `.claude/worktrees/agent-*` 에 생기는 작업트리는 `main` 에서 시작한다.
  지시에 기준 커밋을 적어 그 커밋으로 맞추게 한다.
- 이 폴더는 `.gitignore` 에 있다. 없을 때 `git add -A` 가 그 작업트리들을 커밋에 넣었다. 커밋은 경로를 지정해 올린다.

### 규칙 문서의 글자

- `.claude/rules/` 는 금지 문자(가운데점, 긴 대시, 화살표)를 쓰지 않는다. 그래서 인용한 화면 글과 알림 글도 `,`, `-`, `->` 로
  바꿔 적었다. 코드에서 그 글을 찾을 때는 원래 글자로 찾는다.
