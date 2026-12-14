# Dev Agent - Claude 작업 가이드

**Dev Agent** 는 로컬에서 도는 에이전트 운용 플랫폼이다.
한 프로그램에 아래 다섯 가지를 담았다.

- GitHub 이슈 수정 에이전트
- 메신저 봇: 선택이고, `MessengerPort` 어댑터로 붙는다
- 질의와 루틴
- 작업 공간
- 플랫폼 관리

제품 이름은 Dev Agent 하나만 쓴다. 실행 파일 이름은 `dev-agent` 다.

이 문서는 이 저장소에서 작업하는 Claude 와 사람이 먼저 알아야 할 것만 적는다.
상세는 `README.md`, 사용자용 설치 안내는 `server/release/INSTALL.md` 에 있다.

## 스택

TypeScript, Bun, Hono 를 쓴다.
DB 는 SQLite 이고, 홈 폴더의 파일 하나다.
에이전트 엔진은 Claude Agent SDK 다.

목적은 설치형 제품의 품질이다.
JDK 나 DB 서버 없이 실행 파일 하나로 설치하고, 빠르게 기동한다.

화면은 화면 앱(`web/`, React/Vite) 하나다.
상단바, 탭 전환, 여섯 화면을 한 문서에 모두 그린다.
화면 상세는 `.claude/rules/web.md` 에 있다.

계획과 작업 목록은 조직 프로젝트 「개발」(비공개)에 있다.

## LLM 호출

**LLM 호출**은 전부 Claude Agent SDK 로 이 PC 에 설치된 **Claude Code** 를 띄운다.

구독 로그인이 기본이다.
환경에 `ANTHROPIC_API_KEY` 가 있으면 그것으로도 돈다.
플랫폼 설정에는 API 키가 없다.

코드: `agent/claude/sdk-agent.ts`

코딩은 저장소 worktree 에서 세션을 만들거나 이어 쓴다(`resume`).

## 경로 표기

백엔드는 `server/`, 화면 앱은 `web/` 에 있다.
이 문서와 `.claude/rules/` 의 경로는 아래 기준으로 읽는다.

| 표기                               | 기준                                         |
|------------------------------------|----------------------------------------------|
| `static/…`                         | `server/static/…`                            |
| `test/…`, `scripts/…`, `release/…` | `server/` 아래                               |
| 그 밖의 `…/….ts`                   | `server/src/`                                |
| `web/…`                            | 화면 앱                                      |
| core `…`, core 규칙 `<이름>.md`    | 공통 코어의 `src/…`, `.claude/rules/<이름>.md` |

`server/static/` 에는 고정해 둔 vendor 와 화면 앱 빌드 결과 `app/` 이 있다.

저장소 루트에 있는 것은 `web/`, `e2e/`, `.github/`, `docs/`, `.env.example` 이다.

## 포트-어댑터 구조

분야와 무관한 기반은 공통 코어 `@forgestead/agent-core`(태그 의존)다.
원본은 https://github.com/Forgestead/agent-core 이고, 설치본은 `server/node_modules/@forgestead/agent-core/` 다.

이 저장소에서 어댑터와 조립이 아닌 코드는 **도메인 코어**라 부른다.
issue/research/workspace/maintain/command/http, `messenger/messenger-service.ts` 같은 것이다.
공통 코어와 다른 것이다. 도메인 코어는 어댑터가 아니라 포트만 의존한다.

| 포트                                 | 하는 일                           |
|--------------------------------------|-----------------------------------|
| `messenger/port.ts`(`MessengerPort`) | 자기 대화 받기, 보내기, 선택 버튼 |
| `agent/coding-agent.ts`              | `CodingAgent`                     |

`MessengerPort` 에는 방 목록, 다른 방 읽기, 그룹 전송이 없다.
알림 유형 켜고 끄기는 도메인 코어의 `messenger/messenger-service.ts` 가 맡는다.

### 구현체와 조립

구현체는 아래에만 있다.

- 메신저 없음: `NO_MESSENGER_PORT`, 기본
- `messenger/telegram/`: Telegram 봇 1:1 대화
- `agent/claude/`: Agent SDK

**조립(`boot/services.ts`) 한 곳**이 `PLATFORM_MESSENGER` 값으로 구현체를 고른다.
코딩 에이전트 구현체는 하나뿐이라 `PLATFORM_CODING_AGENT` 는 읽지 않는다.

새 메신저나 코딩 에이전트는 포트를 구현하고 조립에서 고른다.

**도메인 코어(issue/research/workspace/maintain/command/http)에서 어댑터(`agent/claude/*`,
메신저 어댑터)를 직접 가져오지 말 것.**

### 메신저 id 와 커서

**메신저의 사용자/메시지 id 는 어댑터가 정하는 문자열**이다.
예는 Slack `ts`, Discord snowflake 다.
도메인 코어는 같은지만 비교한다.

`receiveSelf` 는 자기 대화의 새 글을 시간순으로 돌려주고, 글마다 `cursorAfter` 를 준다.
도메인 코어는 커서를 해석하지 않고 `bot_setting.messenger_cursor.<provider>` 에 저장만 한다.

### 상태 확인

모든 포트는 `health()` 를 구현해야 한다.
즉시 응답하고, 호출을 하지 않는다.

- 타입: core `platform/port-health.ts` 의 `PortHealth`, `CallStats`

코딩 에이전트 포트는 토큰을 쓰지 않는 `selfTest()` 도 구현한다.

이 결과는 설정 탭 「시스템」 구획의 "연동" 카드가 보여 준다.

- 코드: `http/platform-routes.ts`
- API: `GET /api/platform`, `POST /api/platform/test?port=`

구현체 전환과 자격증명은 화면에 두지 않는다. `.env` 를 고치고 재시작한다.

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

### 메신저 명령

자기 대화의 새 글을 받고(`command/receiver.ts`), 알림과 답을 보낸다.

첫 단어로 `이슈 …`, `질문 …`, `작업 …` 명령을 나눈다(`command/command-router.ts`).
버튼과 답장 입력은 `command/choice-router.ts` 가 받는다.

방 목록, 다른 방 읽기, 그룹 전송, 요약, 멘션, 문서 RAG 는 없다.

### 이슈 에이전트

라벨(`ai-fix`) 이슈를 아래 순서로 처리한다.

1. 분석
2. 설계 확인
3. 수정
4. 검증: 봇 검사 + 독립 리뷰, 자동 재수정
5. 리뷰 확인
6. 컨벤션 브랜치(`fix/12`) 푸시
7. Draft PR: 개발 브랜치로, hotfix 는 배포 브랜치로

설계 확인과 리뷰 확인은 설정으로 자동 통과할 수 있다.

PR 뒤 자동화를 켜면 아래 순서로 이어진다.

1. 일반 PR
2. CI 확인: 실패면 같은 세션이 고쳐 커밋을 더한다
3. PR 리뷰(`/code-review`): 중요 지적이면 같은 세션이 고친다
4. 병합 대기
5. 사람 병합: head SHA 를 확인한다
6. 이슈 닫기, 브랜치 정리

확인은 자기방에서 대화형으로 한다.

### 에이전트 대시보드

스테퍼, 실시간 활동 로그(SSE), 설계안, 변경요약, diff, PR 탭, 진행, 병합, 중단, 피드백을 보여 준다.

### 질의(리서치)

「리서치」 탭이나 `질문 batch: …` 로 받는다.
대상 프로젝트의 읽기 전용 worktree 에서 소스를 훑어 마크다운 문서로 답한다.
수정이나 빌드는 하지 않는다.

후속 질문은 같은 세션을 이어 쓴다.
이슈 작업 줄과 분리된 단일 실행 줄에서 돈다.

### 루틴(예약 질의)

요일과 시각마다 같은 질문을 질의에 접수한다. 1분마다 확인한다.

리서치 탭의 "예약"과 루틴 목록에서 다룬다.

### 작업 공간

「작업 공간」 탭(Alt+4)이다.
사용자가 등록한 폴더를 작업 디렉터리로 한 Claude 세션과 대화하며 파일을 고치고 명령을 실행한다.

이슈나 GitHub 없이 바로 쓰고, 코드 저장소가 아니어도 된다.
메신저에서는 `작업 …` 으로 쓴다.

### 플랫폼 관리

상단 렌치 버튼(Alt+M)의 채팅 창이다.
이 저장소를 작업 디렉터리로 한 Claude 세션이 플랫폼 자체를 다룬다.
버그 확인, 수정, 시험, 커밋, 스킬 등록을 한다.

푸시와 재시작은 창의 버튼으로 한다.

### 스킬/MCP/구성 묶음

설정 탭에서 다룬다.

- 단계별 지침(스킬)
- 사용자 정의 MCP 서버
- 에이전트 설정: 모델, 서브 에이전트, 팀 에이전트
- 구성 내보내기, 가져오기

이슈 에이전트의 프로젝트 설정과 이슈 자동화는 `http/issue-settings-routes.ts` 가 맡는다.

### 알림함

상단 종 버튼(Alt+N)이다. 메신저와 독립이다.
아래 둘을 합쳐 보여 준다.

- 화면 토스트 기록: localStorage
- 플랫폼 알림: 이슈, 질의, 작업 공간, 플랫폼 관리, 시스템. `notification` 테이블

### 사용량/연동 카드

토큰 사용량 기록, 구독 사용률(상단바 배터리), 한도 상태, 포트별 연동 상태를 보여 준다.

### 플랫폼 전환

상단바 브랜드 옆 단추의 메뉴다.
이 PC 에 떠 있는 Research Agent, Video Agent 로 옮겨 간다. 꺼진 제품은 고를 수 없다.

- API: `GET /api/platforms`, `GET /api/platforms/self`. 연동 카드의 `GET /api/platform` 과 다른 경로다.
- 뜰 때 `~/.forgestead/run/dev.json` 에 자기 주소를 적고, 끝낼 때 지운다.
- 시험, e2e, 스모크처럼 사람이 쓰지 않는 인스턴스는 `FORGESTEAD_PEERS=off` 로 띄운다.
- 상세: `.claude/rules/platform-switcher.md`

### 기동/운영

`.env` 틀, DB 열기, 조립을 한다.
설치 점검, 재시작, 종료를 맡는다.
옛 판 데이터 이전은 `--import` 로 한다.

### 화면 앱

React/Vite 다.
상단바, 플랫폼 전환 메뉴, 알림함, 토스트, 테마, 플랫폼 관리 창, 탭 셸과 여섯 화면을 그린다.

### React 화면

| 화면          | 단축키 | 보여 주는 것                                           |
|---------------|--------|--------------------------------------------------------|
| 「홈」        | Alt+1  | 전체 현황                                              |
| 「에이전트」  | Alt+2  | 이슈 세션 목록, 진행 단계, 확인, 활동 로그, 문서, Diff |
| 「리서치」    | Alt+3  | 새 질문, 루틴, 스레드, 결과, 실시간 활동 로그          |
| 「작업 공간」 | Alt+4  | 등록한 폴더의 대화, 확인 카드, 파일 패널, 되돌리기     |
| 「메신저」    | Alt+5  | 연결 상태, 알림 유형 켜기/끄기, 명령 안내              |
| 「설정」      | Alt+6  | 구획: 시스템, 에이전트, 대상 프로젝트, 스킬, MCP       |

「설정」의 시스템 구획에는 설치 점검, 구성 묶음, 재시작, 연동이 있다.

## Git 작업 규칙 (이 저장소)

이 저장소 자체를 고칠 때의 규칙은 `.claude/skills/git-workflow/SKILL.md` 에 있다.

## 버전

버전은 `server/package.json` 의 `version` 한 곳(major.minor.patch)에 둔다.
이 값이 상태 API(`/api/system/status`)를 거쳐 화면에 나온다.

- 상단바 배터리 왼쪽의 `v3.0.0`
- 설정 탭 시스템 카드

릴리스 태그도 이 번호다(`v<버전>`).

### 지나온 버전

1.x~2.x 는 Java 판, 3.0.0 부터 TypeScript 판(실행 파일 배포)이다.

3.0.0~3.1.6 은 태그와 릴리스 없이 지나간 전환 중 버전이다(PR #4~#24).
첫 `v3.*` 태그는 3.2.0 에 단다.

### 올리는 기준

| 자리      | 기준                                                                        |
|-----------|-----------------------------------------------------------------------------|
| **major** | 기존 설치가 그대로는 안 도는 변경: 설정 키/DB 스키마 비호환, 실행 방식 변경 |
| **minor** | 기능 추가: 화면/API/설정 추가, 하위 호환                                    |
| **patch** | 버그 수정, 문구, 내부 정리                                                  |

사용자에게 보이는 변경을 커밋할 때 같이 올린다.
문서만 고친 커밋은 그대로 둔다.

## 이 환경에서 확인된 함정 (다시 겪지 말 것)

### 봇이 보낸 글 거르기

봇이 보낸 글을 거르는 것은 어댑터 책임이다.
`MessengerPort.receiveSelf` 규약이고, 도메인 코어는 접두어로 거르지 않는다.

사용자 계정의 자기방을 쓰던 예전 메신저는 봇 메시지 접두어(`[이슈]`, `[질의]`, `[봇]` …)로 걸렀다.

Telegram 은 봇이 보낸 글을 돌려주지 않고, 보낸 이(`is_bot`/봇 id)로 거르므로 접두어를 보지 않는다.
접두어로 거르면 사용자가 붙여 넣은 글까지 버린다.

### 도구 금지

**도구 금지는 `server/src/agent/claude/tools.ts` 의 `disallowedTools` 한 곳**(T-023)이다.

금지가 허용보다 우선이다.
그래서 플랫폼 관리가 아닌 세션은 `*-tools` 설정에 curl 을 넣어도 막힌다.
로컬 API 는 플랫폼 관리 세션만 쓴다.

검증 리뷰어는 Edit/Write 류가 금지이고, 모든 세션은 `.env` 읽기가 금지다.

### Bash 패턴의 URL

Claude Code 허용 도구의 Bash 패턴에 **URL(`http://…:8777`)을 넣으면 ':' 때문에 매칭이 깨져 거부**된다.

`Bash(curl -s -G:*)` 처럼 접두만 쓴다.

### 한글 인자와 로컬 API

Windows 에서 Claude 의 Bash->curl **인자에 한글을 넣으면 서버가 깨진 바이트를 받는다**.
검색어는 heredoc 으로 stdin 에 넣는다(`--data-urlencode "q@-"`).
응답의 한글은 정상이다.

Claude Code WebFetch 는 localhost 를 거부하고, 세션에 따라 도구 자체가 없을 수 있다.
로컬 API 는 curl 로 부른다.

Git Bash `curl` 로 한글 폼을 보내면 깨진다. 테스트 클라이언트 문제다.
API 검증은 Python urllib 로 한다.

디버그 출력에서 `python -I` 로 한글을 print 하면 깨져 보인다.
바이트로 확인하거나, 파일로 저장해 UTF-8 로 읽는다.

### MCP 설정

MCP 설정의 `${ENV}` 는 Claude Code 가 치환한다.
토큰은 설정에 쓰지 말고 환경으로 넘긴다.

Windows 에서 npx 기반 MCP 는 `cmd /c npx …` 로 감싼다.

### 로컬 API 시간 재기

로컬 API 시간을 `localhost` 로 재면 IPv6 시도 때문에 2초가 더 붙는다.
서버는 127.0.0.1 에만 붙는다.

`127.0.0.1` 로 잴 것. 파일 조회 0.09초를 3.9초로 오판한 적이 있다.

### heredoc 으로 소스 고치기

Claude Code 의 Bash 도구에서 heredoc 으로 Python/sed 를 돌려
**소스의 문자열 리터럴에 `\n`, `\\` 를 써 넣으면 이스케이프가 한 단계 벗겨진다**.
실제 개행이나 단일 백슬래시가 소스에 들어간다.
따옴표 친 heredoc 이나 이중 백슬래시여도 같다. 여러 번 실측했다.

또 **작은따옴표가 든 따옴표 친 heredoc(`<<'EOF'`)은 "unexpected EOF" 로 깨진다**. 두 번 실측했다.

문자열 리터럴이 든 줄은 Edit/Write 도구로 넣는다.
여러 파일을 스크립트로 고칠 때는 스크립트를 Write 도구로 파일에 쓴 뒤 실행한다.

### 에이전트 작업 디렉터리

**에이전트 작업 디렉터리는 이 저장소 밖에 둔다**(`.env` 의 `ISSUE_WORK_DIR`).
기본 `work` 는 홈 기준이라, `bun run dev` 면 `server/work` 로 저장소 안이다.

저장소 안에 두면 Claude Code 가 상위 디렉터리의 이 CLAUDE.md 를 대상 저장소 세션에도 읽어 들인다.
토큰이 들고 무관한 규칙이 섞인다.
실측 후 옮겼고, 설치 점검의 workdir 항목이 알린다.

옮길 때는 아래 순서로 하면 기존 세션 이어 쓰기가 유지된다.

1. 플랫폼을 내린다.
2. 디렉터리를 옮긴다.
3. 기준 clone 마다 `git worktree repair <worktree 경로…>` 를 돌린다.
4. `~/.claude/projects/` 의 세션 폴더 이름(경로를 `-` 로 바꾼 것)도 새 경로에 맞춰 바꾼다.

이 문서의 `work/…` 표기는 이 작업 디렉터리 기준 상대 경로다.

### `/code-review` 를 SDK 로 부를 때

2.1.337 에서 실측했다.
엔진 문서(`.claude/rules/agent-engine.md`)의 PR 리뷰 항목과 함께 본다.

인자는 `<수준> <merge-base 전체 SHA>...HEAD` 다.
SHA 하나만 주면 그 커밋 자체를 리뷰한다.

medium 은 `git diff origin/HEAD...HEAD` 도 돌린다.
그래서 기준이 개발 브랜치면 **범위 밖 파일의 지적이 섞인다**.
low 는 준 범위만 읽는다.

`high` 는 쓰지 않는다.
diff 명령이 거부되자 범위 diff 를 읽지 않고 파일 내용으로 리뷰했다.

격리는 `settingSources: []` 여야 한다.
`['user']` 만 줘도 사용자 설정의 allow 규칙이 `dontAsk` 에서 통했다.
그래서 허용 목록에 없는 `git add -A` 가 돌았다.

허용 목록은 Read/Grep/Glob + 읽기 전용 git 으로 두고 넓히지 않는다.

- `cat`, `ls`, `wc`, `… | sort | uniq -c` 는 허용 없이도 읽기 전용으로 통과한다.
- `Bash(sort:*)`, `Bash(git branch:*)` 를 더하면 `sort -o 파일`, `git branch -m` 이 열린다.

`Read` 는 이름으로 허용하면 작업트리 밖(홈)도 읽는다.
리뷰 세션은 홈의 비밀 자리를 `Read(~/…)` 로 따로 금지한다.
권한 규칙의 `~/` 는 홈 기준, `//` 는 파일 시스템 루트 기준이다.

### 서브 에이전트의 작업트리 격리

Claude Code 서브 에이전트를 작업트리 격리로 띄우면 `.claude/worktrees/agent-*` 에 작업트리가 생긴다.
이 작업트리는 **`main` 에서 시작한다**. 작업 브랜치가 아니다.
지시에 기준 커밋을 적어 그 커밋으로 맞추게 한다.

이 폴더는 `.gitignore` 에 넣었다.
없을 때 `git add -A` 가 그 작업트리들을 저장소 안의 저장소로 커밋에 넣었다. 실측이다.

커밋할 때는 경로를 지정해 올린다.
