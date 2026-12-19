---
paths:
  - "server/src/skill/**"
  - "server/src/mcp/**"
  - "server/src/bundle/**"
  - "server/src/http/skill-routes.ts"
  - "server/src/http/mcp-routes.ts"
  - "server/src/http/bundle-routes.ts"
  - "server/src/http/agent-settings-routes.ts"
  - "server/test/skill.test.ts"
  - "server/test/mcp-*.ts"
  - "server/test/bundle.test.ts"
  - "server/test/agent-settings-routes.test.ts"
---

# 스킬, MCP, 구성 묶음

이 문서는 에이전트에 붙이는 스킬과 MCP 서버, 그리고 구성을 옮기는 구성 묶음을 다룬다.
코드는 `skill/`, `mcp/`, `bundle/` 에 있다.

## 화면 API와 설정

라우트 파일마다 맡는 API 는 아래와 같다.

| 라우트 파일                | API                                                             |
|----------------------------|-----------------------------------------------------------------|
| `http/skill-routes.ts`     | `/api/skills`, `/api/skills/delete`, `/api/skills/defaults`     |
| `mcp-routes.ts`            | `/api/mcp-servers`, `/api/mcp-servers/delete`                   |
| `bundle-routes.ts`         | `/api/bundle/export`, `/import`                                 |
| `agent-settings-routes.ts` | `/api/agent-models`, `/api/agent-subagents`, `/api/agent-teams` |

설정은 `config/mcp.ts` 의 `MCP_ENABLED`, `MCP_AGENT_ENABLED` 다.

## 스킬

**스킬**은 `skill/skill-service.ts` 와 `agent_skill` 테이블이 맡는다.

- 엔진의 `skillNote` 는 `promptNote(단계 키, 작업 공간이 고른 이름)` 이다.
- 단계 키는 `skill/skill.ts` 의 `STAGES` 다.
  analyze/fix/verify/research/maintain/workspace/review 가 있다.

### 프롬프트에 싣기

- 본문이 1,500자 이하면 프롬프트에 그대로 싣는다. 이 상한은 `INLINE_MAX` 다.
- 넘으면 설명만 싣는다.
  그리고 작업 디렉터리 아래 `skills/<name>/SKILL.md` 를 읽게 한다.
- 그대로 싣는 합계 상한은 6,000자다. 이 상한은 `NOTE_MAX` 다.
- 리뷰 세션에는 `skillNote` 를 싣지 않는다.

### PR 리뷰 규칙: `review` 단계

**`review` 는 프롬프트에 실리는 지침이 아니다.**
`review` 는 PR 리뷰 규칙이다. 버전 표기는 3.6.0 이다.

1. `SkillService.reviewRules()` 가 단계에 `review` 를 **고른** 켜진 스킬을 모은다.
2. 각 본문을 `## <이름>` 아래에 잇는다.
3. 그 결과를 PR 리뷰의 맞춤 규칙 차례에 넘긴다.
   없으면 null 이고, 규칙 차례가 없다.

상한은 6,000자이고 스킬 경계에서 지킨다. 이 상한은 `REVIEW_RULES_MAX` 다.

- 이름순으로 통째로 들어가는 스킬까지만 싣는다.
- 넘치는 스킬부터는 싣지 않는다.
- 첫 스킬 하나가 상한을 넘을 때만 그것을 잘라 싣는다.
- 싣지 않은 스킬은 검토되지 않는다. 그 이름이 로그에 남는다.

단계를 비운 「전 단계」는 `DEFAULT_STAGES` 로 풀린다.
`DEFAULT_STAGES` 는 review 를 뺀 여섯이다.
그래서 일반 스킬과 옛 행은 리뷰 규칙이 아니다.

### 네이티브 스킬

Claude Code 의 네이티브 스킬은 쓰지 않는다. 구현체에 종속되기 때문이다.

- 예외는 PR 리뷰가 부르는 내장 `/code-review` 하나다.
- `/code-review` 가 없으면 내장 리뷰어로 대신한다.

### 지우기

지운 스킬 폴더는 내보낸 `SKILL.md` 만 지운다.
사용자가 둔 파일이 있으면 폴더는 남는다.

## 기본 스킬

**기본 스킬**은 `skill/default-skills.ts` 에 있다. regression-test, new-dependency 다.

- `seedDefaults()` 가 설치당 한 번 심는다. 기록은 `bot_setting.skills_seeded` 다.
- 심을 때는 `insertIfAbsent` 를 쓴다. upsert 로 심으면 사용자가 고친 것을 덮어쓴다.
- 심은 뒤로는 사용자 것이다.
  - 지운 스킬을 되살리지 않는다.
  - 본문을 고쳐 배포해도 기존 설치에는 반영되지 않는다.
- 화면 「기본 스킬 다시 넣기」는 `POST /api/skills/defaults` 다. 없는 것만 넣는다.

기본 스킬을 추가할 때의 기준:

- 기본 프롬프트와 겹치지 않기
- 단계 명시
- 특정 도구 전제 금지
- 짧게

검토 뒤 뺀 후보:

- 화면 캡처: 화면 검증 도구가 없다.
- DB 변경 안전: 분석 출력 틀과 중복된다.

## MCP

**MCP** 는 `mcp/mcp-service.ts` 와 `mcp_server` 테이블이 맡는다.
내장 서버는 없다. 같은 이름으로 등록해도 된다.

### 세션에 싣기

**설정 파일을 쓰지 않는다.**
SDK 가 `mcpServers` 를 객체로 받기 때문이다.
`forSession(고른 이름 | null)` 이 세션마다 그 객체를 만든다.

| 인자    | 싣는 서버              |
|---------|------------------------|
| null    | 에이전트 설정대로 전부 |
| 목록    | 그 서버만              |
| 빈 목록 | 싣지 않음              |

저장하면 다음 실행부터 적용된다. 재시작은 필요 없다.

### 비밀값 저장 금지

**비밀값 저장 금지.**

- 인증/토큰/키/secret/cookie 헤더는 값에 완성된 `${이름}` 자리표시자가 있어야 통과한다.
- `Bearer abc123${` 처럼 비밀이 든 값이 저장돼 구성 묶음으로 나가지 않게 하려는 것이다.
- stdio 서버에도 같은 검사를 한다.

### 자리표시자

**자리표시자 `${NAME}` 은 설정에 그대로 두고 값은 세션 환경으로만 준다.**

- SDK 는 설정을 `--mcp-config <JSON>` 으로 넘긴다.
- Claude Code 가 url/headers/command/args 의 `${VAR}` 를 자기 환경으로 푼다.
  `${VAR:-기본값}` 도 푼다.
- 환경에 없는 이름은 글자 그대로 남는다.
- 위 동작은 Claude Code 2.1.336 에서 실측했다.
- 그래서 명령행(ps)에는 자리표시자만 보인다.
  **설정 쪽에서 값을 풀어 넣지 말 것.**
- 명령(command)의 자리표시자도 값을 넘긴다.
- 값이 없으면 화면에 「env 없음」으로 보인다.

### 앱 비밀 키

앱 비밀 키는 자리표시자로 쓸 수 없다.

- 앱 비밀 키 목록: `SECRET_KEYS`
- 검사 코드: `isAllowedPlaceholder`
- 새로 저장하면 거부한다.
- 이미 저장된 서버는 값을 넘기지 않고 「env 없음」에 넣는다.

`${GH_TOKEN}` 은 앱 비밀이 아니라 받는다.
`GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` 도 같다.

다만 세션 종류에 따라 GitHub MCP 서버가 토큰을 받지 못한다.

| 세션                   | 세 토큰                                 |
|------------------------|-----------------------------------------|
| 이슈 에이전트, 질의    | 자격 차단이 MCP 값까지 지워 받지 못한다 |
| 작업 공간, 플랫폼 관리 | 받는다                                  |

자격 차단은 `.claude/rules/agent-engine.md` 의 자격 차단 항목에 있다.

### 주의: `.env` 의 환경 이름

엔진이 쓰는 core `claude/session-env.ts` 는 MCP 값을 세션 환경 위에 얹는다.

- 그래서 OS 에는 없고 `.env` 에만 있는 이름을 MCP 서버가 참조할 수 있다.
  예: `PATH`, `NODE_OPTIONS`
- 그러면 그 값이 Claude Code 의 환경까지 바꾼다.
- 관리자 설정의 범위라 막지 않았다.

## 구성 묶음

**구성 묶음**은 공유할 만한 구성을 내보내고 가져온다.
코드는 `bundle/bundle.ts` 의 `exportBundle`, `importBundle` 이다.

싣는 것은 아래뿐이다.

- 스킬
- 사용자 MCP
- 루틴
- 에이전트 설정
- 대상 프로젝트
- 프로젝트별 개발/배포 브랜치와 병합 방식

새 "공유할 만한 구성"이 생기면 내보내기/가져오기 양쪽에 더한다.

### 싣지 않는 것

- **계정/토큰/`.env` 값은 절대 넣지 않는다.**
- 이슈 자동화 설정: PR 뒤 자동화/리뷰/자동 병합 계열 `issue_*`
- 프로젝트 설정의 `autoMergeDeploy`
- 검사 명령: 가져오기가 곧 셸 명령 실행이 된다.

이슈 자동화 설정과 `autoMergeDeploy` 는 이렇게 다룬다.

- 내보내지도 받지도 않는다.
- 가져오기가 받는 쪽의 그 값을 지우지도 않는다.
- 자동 병합을 묶음 한 번으로 켜거나 풀 수 없게 하려는 것이다.
- `bundle` 시험이 이것을 확인한다.

### MCP 받기

- MCP 는 묶음이 쓰는 만큼만 받는다. `list`, `save` 다.
- 저장 검증을 그대로 탄다.
  그래서 비밀 헤더가 든 묶음은 거부된다.

### 대상 프로젝트와 프로젝트 설정

대상 프로젝트는 `IssueProjects.mergeProjects` 로 합친다(TC-026 R1).

프로젝트 설정은 개발/배포 브랜치와 병합 방식만 싣는다.

- 싣는 곳은 `settings.projectSettings` 다.
- 코드: `IssueProjects.branchSettings`

가져올 때는 대상 프로젝트를 합친 **뒤에** 프로젝트 설정을 받는다.
코드는 `mergeBranchSettings` 다.

- 대상 프로젝트이고 원격에 있는 브랜치만 받는다.
- 병합 방식은 merge/squash/rebase 만 받는다.
- 틀린 값이 하나라도 있으면 그 항목을 통째로 「거부」로 센다.

받은 브랜치가 바뀌면 항목마다 자동 병합의 정책 시각을 옮긴다.

- 「구성 묶음 가져오기 - …」로 알린다.
- 자동 병합은 `.claude/rules/issue-auto-merge.md` 에 있다.

### 에이전트 설정

- 모델/노력 값이 하나라도 틀리면 아무것도 바꾸지 않는다.
- 리뷰 모델/노력은 **정한 적이 있을 때만** 싣는다.
  - `AgentSettings.reviewOverride()` 로 본다. `bot_setting` 에 값이 있을 때다.
  - 정하지 않은 설치는 테스트 값을 따른다.
  - 그 실효값을 실으면 가져온 쪽에서 그 값이 굳는다.
    그러면 테스트 모델을 바꿔도 리뷰 모델이 따라가지 않는다.
- 리뷰 칸이 없는 묶음은 받는 쪽의 리뷰 값을 건드리지 않는다.
  그래서 이미 정해 둔 값을 「정하지 않음」으로 되돌리지는 못한다.

## 시험

**시험**은 아래 넷이다.

- `skill`
- `mcp-*`
- `bundle`
- `agent-settings-routes`

## MCP 설정의 함정

MCP 설정의 `${ENV}` 는 Claude Code 가 치환한다.
토큰은 설정에 쓰지 말고 환경으로 넘긴다.

Windows 에서 npx 기반 MCP 는 `cmd /c npx …` 로 감싼다.
