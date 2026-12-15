---
paths:
  - "server/src/research/**"
  - "server/src/routine/**"
  - "server/src/http/research-routes.ts"
  - "server/src/http/routine-routes.ts"
  - "server/test/research-*.ts"
  - "server/test/routine.test.ts"
  - "server/test/support/research-harness.ts"
  - "server/scripts/research-smoke.ts"
---

# 질의/루틴 (`research/`, `routine/`)

## 구성

질의는 `research/`, 루틴은 `routine/` 에 있다.

| 파일                  | 맡은 일                     |
|-----------------------|-----------------------------|
| `research/service.ts` | `ResearchService`           |
| `job-store.ts`        | `research_job` 테이블       |
| `job.ts`              | 상태, 화면용 모양 `jobView` |
| `attachments.ts`      | 첨부 이미지                 |
| `prompts.ts`          | 프롬프트                    |
| `texts.ts`            | 순수 함수                   |
| `scheduler.ts`        | 주기 작업                   |

`ResearchService` 가 맡는 일:

- 접수, 실행, 2차 검증.
- 중단, 첨부 정리, 조회.

루틴 파일:

- `routine/routine.ts`: 순수 함수.
  `isDue`, `nextRun`, `normalize` 가 있다.
- `routine-store.ts`
- `routine-service.ts`

화면 API 와 설정:

- 화면 API 는 `http/research-routes.ts`, `http/routine-routes.ts` 다.
- 고정 경로는 `/api/research/:id` 보다 먼저 건다.
  고정 경로는 `options`, `branches`, `attach` 다.
- 설정은 `config/research.ts` 에 있고, 이름은 `RESEARCH_*` 다.

## 이슈 에이전트와 함께 쓰는 것

조립은 `boot/services.ts` 에서 한다. 아래를 이슈 에이전트와 함께 쓴다.

- GitHub 연결.
- `GitRunner.prepareReference`: 읽기 전용 worktree.
- 대상 프로젝트 `IssueProjects`.
- 이벤트 버스.
  세션 id 는 `EVENT_BASE` 10억 + 질의 id 다. 대시보드 SSE 와 같다.

켜지는 조건은 `RESEARCH_ENABLED` 와 `ISSUE_ENABLED` 가 둘 다 켜진 것이다.

## 실행

- 실행은 한 번에 하나다. `kick()` 이 Promise 줄에 잇는다.
- 첫 질문은 새 세션을 쓴다.
- 후속 질문은 같은 세션을 이어 쓴다. 코드: `research_job.root_id`.
- 첨부는 작업 디렉터리 아래 `research-attach/` 에 둔다.
  작업 디렉터리는 `ISSUE_WORK_DIR` 다.

## 브랜치 선택

**브랜치 선택**은 `research_job.projects` 항목에 적는다.

- 항목 모양은 `owner/repo` 또는 `owner/repo@branch` 다.
- 첫 `@` 를 기준으로 나눈다. 코드: `texts.ts` 의 `splitEntry`.
- 접수 때 `normalizeProjects` 가 브랜치가 있는지 확인한다.
  기본 브랜치는 표기를 생략한다.
- 같은 프로젝트의 다른 브랜치를 함께 넣을 수 있다.
  worktree 가 브랜치별로 `work/<grp__repo>__ref/<branch>` 에 생긴다.
- 화면은 `GET /api/research/branches?project=` 로 선택지를 채운다.
  기본 브랜치를 맨 앞에 두고, 100개까지다.
- 화면에서 프로젝트 항목을 표시할 때는 `shortEntry` 를 쓴다.
  `/` 로 자르면 브랜치 이름의 `/` 때문에 깨진다.

## 2차 검증

**2차 검증**은 독립 검증자가 결과 문서를 다시 확인하는 단계다.

- 코드: `#verifyAndRevise`.
- 기본으로 켜져 있다. 설정은 `RESEARCH_VERIFY` 다.
- 질의마다 `verify` 파라미터로 정한다.
- 검증자는 새 세션, 테스트 모델, `prompts.ts` 의 `verifierPrompt` 로 돈다.

순서:

1. 검증자가 수치 재계산, 누락, 과잉, 근거 표본을 확인한다.
2. 검증자가 `## 판정 PASS|FAIL` 을 적는다. 코드: `parseVerdict`.
3. FAIL 이면 `## 문제` 를 작성 세션에 돌려 1회 수정한다.
4. 결과를 `verify_state` 와 `verify_md` 에 적는다.
   `verify_state` 값은 PASS, FIXED, FAIL, SKIPPED 다.

검증 실행이 실패해도 원 문서는 살린다.

## 이슈 초안

**이슈 초안**은 `research_job.kind` 로 정한다.

- 값은 `doc` 또는 `issue` 다. 기본은 `doc` 이다.
- 항목마다 따로다. 후속 질문이 물려받지 않는다.
- 루틴과 메신저 접수는 `doc` 고정이다.

`issue` 면 프롬프트가 아래처럼 바뀐다.

- `issueDraftPrompt` 가 출력 틀만 이슈 본문으로 바꾼다.
  본문은 `# 제목` 과 배경, 현재 동작, 요구 사항, 수정 방향, 확인 방법, 참고로 이뤄진다.
- 검증 지적 반영은 `reviseIssuePrompt` 가 한다.
  본문에 검증 메모가 섞이지 않게 하려는 것이다.

화면의 「이슈로 등록」은 첫 `# ` 줄을 제목으로 잘라 `/api/issues-create` 로 보낸다.

- **자동 등록은 하지 않는다.** 사람이 확인한다.
- 등록했는지는 서버가 모른다. 화면이 localStorage `research.issued` 에 적는다.

## 이미지 첨부

**이미지 첨부**는 `attachments.ts` 의 `ResearchAttachments` 가 맡는다.

1. 화면이 `POST /api/research/attach` 로 올린다. 본문은 파일 바이트다.
2. 서버가 `research-attach/tmp/<uuid>.<확장자>` 에 받아 둔다.
3. 접수 때 `attachments` 를 받는다. 임시 이름을 쉼표로 이은 것이다.
4. 파일을 `research-attach/<질의 id>/<순번>.<확장자>` 로 옮긴다.
   옮긴 목록은 `research_job.attachments` 에 적는다.

모델에게는 **절대 경로를 프롬프트에 적어 Read 도구로 열게** 한다.

- 코드: `promptNote`.
- 실측으로 동작을 확인했다.
- 첨부 폴더는 작업 디렉터리 밖이다. 스레드의 이 질의까지의 `research-attach/<id>` 를 모두 `readDirs` 로 넘겨 연다(3.8.2).
  - 후속 질문은 뿌리 세션을 이어 쓰므로 앞 질문의 첨부 경로가 세션 맥락에 남는다. 「그 스크린샷 다시 봐」가 읽혀야 한다.
  - 코드: `readDir`. 나머지 저장소의 worktree 도 같은 칸으로 넘긴다.
- 코딩 에이전트 포트에 이미지 입력을 따로 두지 않았다.

제한:

- 형식은 내용 앞머리로 판별한다. png, jpg, gif, webp 만 받는다.
- 10MB, 6장까지다.
- 파일 이름은 서버가 정한다. 올린 쪽의 이름과 경로는 믿지 않는다.
- 항목마다 따로라 후속 질문이 물려받지 않는다.
- 루틴과 메신저 접수에는 첨부가 없다.

## 메신저

- 조립이 `ResearchChannel` 에 `researchChannel` 을 끼운다. 유형은 `research` 다.
- `질문 …` 명령은 명령 라우터가 `submitFromMessenger` 로 넘긴다.
- 메신저로 접수한 질문은 끝나면 자기방에 `[질의]` 알림을 보낸다.
- 알림함 기록은 메신저와 무관하게 남는다. 종류는 `research` 다.

## 주기 작업

주기 작업은 `research/scheduler.ts` 에 있다.

| 작업        | 주기                   |
|-------------|------------------------|
| 질의 대기열 | 1분                    |
| 첨부 정리   | 기동 3분 뒤, 6시간마다 |
| 루틴        | 기동 45초 뒤, 1분마다  |

질의 대기열은 사용량 한도가 풀리면 다시 시작한다.

## 루틴

**루틴**을 돌릴지는 `routine.ts` 의 `isDue` 가 정한다. 아래를 모두 만족해야 돈다.

- 오늘이 대상 요일이다.
- 예약 시각이 지났다.
- 그 시각 이후 실행된 적도, 수정된 적도 없다.

수정 시각을 보는 이유는 오후에 만든 09:00 루틴이 바로 돌지 않게 하려는 것이다.

- 놓친 실행은 같은 날 안에 켜지면 한 번 따라잡는다.
- 날이 바뀌면 놓친 실행은 건너뛴다.
- 루틴 시각은 **이 PC 의 시간대**로 읽는다.

## 지킬 동작

**지킬 동작**은 PR #8 리뷰 등에서 고친 것이다.

### 사용량 한도

실행 중에 사용량 한도에 닿으면 아래 순서로 처리한다.

1. 질의를 NEW 로 되돌린다.
2. 실행 줄을 멈춘다.
3. 주기 작업이 다시 시작한다.

곧바로 다음을 집으면 한도 기록이 늦을 때 같은 질의를 되풀이할 수 있다.

### 중단과 기동

- 중단하면 2차 검증 세션도 끝낸다. 지적 반영 세션은 띄우지 않는다.
- 현황의 `running` 은 검증 중에도 나온다. 이때는 검증자 세션의 모델이다.
- 꺼진 채 기동해도 실행 중이던 질의를 실패로 닫는다.
- 이 프로세스가 돌리지 않는 RUNNING 질의는 중단하면 바로 닫는다.

### 첨부

- 첨부 올리기는 알려 준 크기가 10MB 를 넘으면 본문을 읽기 전에 거른다.
- 첨부를 옮기지 못하면 방금 넣은 질의를 지운다.
  오류를 돌려준 뒤 질의가 첨부 없이 돌지 않게 하려는 것이다.

### 세션이 없는 후속 질문

이어 쓸 세션이 없는 후속 질문은 새 세션으로 처음부터 묻는다.
첫 질문이 저장소 준비 실패 등으로 Claude 에 닿지 못한 경우다.

- 새 세션은 첫 질문에 적는다.
- 세션이 없는지는 포트의 `isSessionMissing` 으로 판별한다.

### 루틴

루틴의 예약 실행이 접수에 실패하면 알림함에 남긴다.

## 시험

**시험**은 `test/support/research-harness.ts` 의 `researchHarness()` 를 쓴다.

- 진짜: 질의 저장소, 이벤트, 알림함, 대상 프로젝트, 첨부.
- 가짜: GitHub, git, 에이전트만.
  이슈의 `FakeGitHub`, `FakeGit`, `FakeAgent` 를 함께 쓴다.

시험 파일:

- `research-service`
- `research-texts`
- `routine`

루틴 시험은 시각을 `new Date(연, 월, 일, …)` 로 만든다. 이 PC 의 시간대 기준이다.
그래서 어느 시간대에서도 같게 돈다.

## `bun run research:smoke`

**`bun run research:smoke`** 는 임시 폴더에서 질의를 실제로 돌린다.
질의 흐름을 고쳤으면 돌린다. 질의 흐름은 서비스, 프롬프트, 조립이다.

확인하는 것:

- 첫 질문과 2차 검증.
- 후속 질문의 세션 이어 쓰기.
- 다른 브랜치.
- `.md` 내려받기.
- 루틴 즉시 실행.

진짜와 가짜:

- 진짜: 조립, HTTP API, git, Claude Code. Claude Code 는 haiku 로 돈다.
- 가짜: GitHub API 와 원격 저장소만. 원격 저장소는 bare 다.

토큰을 쓰므로 CI 에는 없다. 2~5분 걸린다.
`--serve` 를 주면 끝난 뒤 리서치 화면을 볼 수 있다.
