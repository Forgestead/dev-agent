---
paths:
  - "server/src/ops/**"
  - "server/src/http/doctor-routes.ts"
  - "server/test/doctor*.test.ts"
  - "server/test/github-check.test.ts"
---

# 설치 점검

설치 점검은 설치 상태를 항목별로 재서 알려 준다.
코드는 아래 파일에 있다.

- `ops/doctor.ts`
- `ops/github-check.ts`
- `http/doctor-routes.ts`

## API

`GET /api/system/doctor` 로 부른다. 토큰은 없다.
결과는 60초 캐시한다. 캐시 시간은 `DOCTOR_TTL_MS` 다.

응답 필드는 아래와 같다.

- `status`
- `fail`
- `warn`
- `total`
- `checks`
- `envFile`

항목 하나의 필드는 아래와 같다.

- `key`
- `name`
- `status`
- `detail`
- `hint?`
  - 고칠 것이 없으면 `hint` 키를 넣지 않는다.
  - 화면이 `hint` 키로 한 줄 접기를 정한다.

항목 순서는 runtime/db/agent/login/git/messenger/github/review/legacyEnv/workdir/readScope/node 다.
Windows 는 bash 가 더 있다.

## 항목

항목마다 보는 것은 아래와 같다.

| 항목          | 보는 것                                      |
|---------------|----------------------------------------------|
| 실행 환경     | Bun 버전                                     |
| DB            | 내장 SQLite. 파일까지 실제로 닿는지 본다     |
| 로그인 파일   | `USAGE_CREDENTIALS_FILE`                     |
| 옛 설정 키    | `boot/legacy-env.ts`                         |
| 코딩 에이전트 | 포트의 `selfTest()`                          |
| PR 리뷰       | 포트의 `reviewSupport()`                     |
| 작업 디렉터리 | 그 폴더 자신과 위 폴더에 CLAUDE.md 가 있는지 |
| 세션 읽기 범위 | 작업 자리가 세션이 읽지 못하는 폴더 안인지  |
| GitHub        | 아래 "GitHub 항목의 CI 읽기 권한" 절 참고    |

항목별로 덧붙일 것:

- PR 리뷰 항목의 코드는 `reviewCheck` 다.
- 코딩 에이전트 항목은 `claude --version` 을 돌린다. `agent/claude/*` 를 가져오지 않는다.
- 작업 디렉터리 항목의 이유는 `CLAUDE.md` 의 "이 환경에서 확인된 함정" 절에 있다.
- 세션 읽기 범위 항목의 코드는 `readScopeCheck` 다(3.8.2).
  - 작업 자리는 홈, 작업 디렉터리, 플랫폼 관리 저장소, 작업 공간 폴더다. 조립이 `workPlaces` 로 넘긴다.
  - 막는 폴더는 `~/.forgestead` 와 `FORGESTEAD_RUN_DIR` 다. 엔진의 금지와 같은 자리다.
  - 그 안이면 세션이 자기 작업 폴더를 못 읽는다. 금지가 허용보다 앞서기 때문이다. 기동 로그에도 경고한다.
  - 화면 글의 홈 경로는 `~` 로 줄인다. 계정 이름을 싣지 않는다.
- 저장소마다 401 이어도 재발급 안내는 한 번만 한다.
- Git 설치 안내는 OS 마다 다르다.

### PR 리뷰 항목

PR 리뷰 항목은 먼저 의존 `reviewWanted()` 를 본다.
`reviewWanted()` 는 `issue/automation.ts` 의 `prReviewWanted` 다.
아래가 모두 참이어야 true 다.

- 이슈 에이전트 켬: `ISSUE_ENABLED`
- PR 만들기: `ISSUE_CREATE_PR`
- PR 뒤 자동화
- 수준이 off 가 아님

`reviewWanted()` 가 false 면 `reviewSupport()` 를 **부르지 않는다**.

| 경우                       | 상태 | 설명                                |
|----------------------------|------|-------------------------------------|
| `reviewWanted()` 가 false  | off  | 「PR 뒤 자동화의 리뷰가 꺼져 있음」 |
| `reviewSupport()` 가 true  | ok   | 「/code-review 사용 가능」          |
| `reviewSupport()` 가 false | warn | 「없음 — 내장 리뷰어로 대신합니다」 |
| `reviewSupport()` 가 null  | warn | 「확인하지 못함」                   |

포트 상태의 두 버전을 비교한다.

- `details.cliVersion`: `selfTest()` 가 답한 버전도 구현체가 기억한다.
- `details.expectedCliVersion`: SDK 의 짝 버전이다. 감지기의 기준이다.

두 버전의 **major/minor 가 다르면** 설명에 알린다.
Claude Code 는 스스로 자주 올라가서 patch 는 거의 늘 다르다.
그래서 같은 `2.1.x` 안의 차이는 알리지 않는다.
`--version` 은 코딩 에이전트 항목과 함께 한 번만 돌린다.

### GitHub 항목의 CI 읽기 권한

PR 뒤 자동화를 켰으면 CI 읽기 권한을 탐침한다.
탐침 대상은 읽기에 성공한 첫 대상 저장소 하나다.
코드는 `ops/github-check.ts` 의 `ciPermissions`, `CI_PROBES` 다.

- 탐침하는 권한은 Actions, Commit statuses, Checks 다.
- 403/404 면 읽지 못하는 것으로 보고 warn 을 낸다.
- 한도나 연결 실패는 권한 부족으로 치지 않는다.

안내 문구는 권한마다 다르다.

- Actions, Commit statuses: 「더하세요」로 안내한다.
  응답의 `X-Accepted-GitHub-Permissions` 권한 이름을 괄호에 단다.
- Checks: 「더하세요」 대신 `CHECKS_HINT` 로 안내한다.
  GitHub 문서 기준으로 **Checks 는 fine-grained PAT 에 고를 권한이 없다**.
  그래서 `CI_PROBES` 에서 `grantable: false` 다.

`CHECKS_HINT` 가 안내하는 내용:

- 더할 수 없다.
- 읽지 못하면 세션을 사람에게 넘긴다.
- classic 토큰의 `repo` 범위는 읽는다.

2026-12-07 실측 결과:

- `repo` 범위의 OAuth 토큰은 비공개 저장소에서 셋 다 읽혔다.
  쓴 토큰은 `gh auth token` 이다.
- 이때 설명은 「CI 읽기 권한 확인됨(Actions · Commit statuses · Checks)」이다.
- fine-grained PAT 의 응답은 아직 실측 전이다.

## 재는 방식

- 항목은 함께 잰다.
- 도구 실행은 core `platform/capture.ts` 로 한다. `cleanEnv` 를 쓰고 상한은 10초다.
- 재는 중에 온 요청은 같은 결과를 기다린다.

**짧은 명령의 상한은 `capture` 로 건다.**

- 자식만 죽이고 출력 파이프가 닫히기를 기다리면 끝나지 않을 수 있다.
  래퍼가 띄운 손자가 파이프를 붙잡는 동안이다.
- 손자의 예: Windows 의 `Git\cmd\git.exe`, Volta 심, 셸 스크립트.
- 실측: 300ms 상한에 20초가 걸렸다.
- `capture` 는 상한에서 바로 돌아오고 자손까지 죽인다.

## 새 외부 의존

- **새 외부 의존을 더하면 `Doctor` 의 항목 목록에 항목과 "고치는 방법" 한 줄을 더한다.**
  외부 의존은 도구나 서버를 말한다.
- `/api/system/status` 는 화면이 자주 부르므로 외부 호출을 하지 않는다.
