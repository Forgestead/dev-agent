---
paths:
  - "server/src/issue/**"
  - "server/src/http/issue-routes.ts"
  - "server/src/http/issue-settings-routes.ts"
  - "server/test/issue-*.ts"
  - "server/test/project-settings.test.ts"
  - "server/test/support/issue-harness.ts"
  - "server/scripts/issue-smoke.ts"
---

# 이슈 에이전트 (`issue/`)

GitHub 이슈를 받아 분석, 수정, 검증, 푸시까지 하는 상태 기계다.

## 상태 흐름

세션은 아래 순서로 상태를 옮긴다.

```text
기본:         NEW -> ANALYZING -> DESIGN_WAIT -> FIXING -> VERIFYING -> REVIEW_WAIT -> PUSHING -> DONE
선분석:       NEW -> PREPARING -> READY
PR 뒤 자동화: PUSHING -> CI_WAIT <-> PR_FIXING -> MERGE_WAIT -> MERGING -> DONE
CI 통과 뒤:   CI_WAIT -> PR_REVIEWING -> MERGE_WAIT 또는 PR_FIXING
```

- 선분석의 READY 는 앞 건이 끝난 뒤 제시한다.
- PR 뒤 자동화는 그 기능을 켠 세션만 탄다.
  - 문서: `.claude/rules/issue-pr-automation.md`
- PR_REVIEWING 은 PR 리뷰다. 리뷰 지적이 있으면 PR_FIXING 에서 고친다.
  - 버전: 3.6.0
  - 문서: `.claude/rules/issue-pr-review.md`

### 동시 처리 칸

동시 처리 칸은 CI_WAIT, MERGE_WAIT 만 쥐지 않는다.
PR_REVIEWING, PR_FIXING, MERGING 은 칸을 쥔다.

- 코드: `session.ts` 의 `holdsSlot`

### 상태 묶음

| 묶음             | 상태                                 |
|------------------|--------------------------------------|
| `WAITING`        | DESIGN_WAIT, REVIEW_WAIT, MERGE_WAIT |
| `PR_STATES`      | PR 뒤 다섯                           |
| `PR_POLL_STATES` | `PR_STATES` 에서 MERGING 을 뺀 넷    |

`PR_POLL_STATES` 는 확인 주기가 읽고 PR 작업트리를 쓰는 상태다.

- 코드: `#prWorktree`

## 구성

상태 기계는 `agent-service.ts` 의 `IssueAgentService` 다.
상태, 전이, 문구, 대화를 처리한다.
나머지는 협력 객체다.

| 파일               | 맡은 일                          |
|--------------------|----------------------------------|
| `work-queue.ts`    | 작업 줄                          |
| `session-store.ts` | `issue_session`                  |
| `session.ts`       | 상태 묶음, 판정                  |
| `event-bus.ts`     | 활동 로그, 구독                  |
| `projects.ts`      | 대상 프로젝트                    |
| `references.ts`    | 참고 저장소                      |
| `notifier.ts`      | 자기방, 알림함                   |
| `verify.ts`        | 검사 명령, 리뷰어 프롬프트, 판정 |
| `automation.ts`    | 이슈 자동화 설정                 |
| `review-store.ts`  | `pr_review`                      |
| `stats.ts`         | 이슈 자동화 통계, 읽기 전용 질의 |
| `scheduler.ts`     | 스캔, 확인 재촉, PR 확인         |

`github-client.ts`, `git-runner.ts`, `prompts.ts` 도 협력 객체다.

### 순수 함수 파일

아래 네 파일은 순수 함수만 둔다.

#### `ci.ts`

- PR 상태 GraphQL 질의
- 응답 풀기
- rollup 판정
- 워크플로 판정
- CI 기록: `CiDetail`

#### `texts.ts`

- 답변 해석
- 작업 유형
- 커밋 제목
- 절 추출
- 병합 대기 까닭과 알림 글
- 리뷰의 경로 판정
- PR 코멘트에 싣는 글

#### `review.ts`

- 리뷰 판정: `judgeReview`
- 같은 지적 판별: `sameFinding`
- PR 코멘트 글

#### `merge-gate.ts`

- 자동 병합 관문 판정: `judgeGate`
- 위험 경로: `normalizeRiskPattern`
- 범위 모양: `parseRangeShape`
- 관문 까닭과 알림 줄

### 코드를 둘 곳

- 새 순수 함수: `texts.ts`
- 상태 전이: 서비스
- 화면 API: `http/issue-routes.ts`
- 조립: `boot/services.ts`

## 겹침을 다루는 규칙

DB 연산은 `bun:sqlite` 로 하고, 동기다.
그래서 `await` 없는 구간에는 다른 작업이 끼어들 수 없다.
겹침은 git, GitHub, 에이전트, 검사를 기다리는 `await` 뒤에만 생긴다.

**`await` 뒤에는 세션을 다시 읽거나 조건부 쓰기로 쓴다.**
조건부 쓰기는 `claimState`, `updateIf`, `restartIfFinished` 다.

### 작업 줄 (`WorkQueue`)

| 메서드                           | 동작                                                       |
|----------------------------------|------------------------------------------------------------|
| `submitFor(세션 id)`             | 같은 세션은 순서대로, 다른 세션은 `ISSUE_CONCURRENCY` 까지 |
| `submitSerial('issue-prefetch')` | 선분석 한 줄                                               |
| `submitSerial('pr-local-check')` | CI 없는 PR 의 로컬 검사 한 줄                              |
| `submit`                         | 바로                                                       |

- `ISSUE_CONCURRENCY` 의 기본값은 2다.
- `submitFor` 에 `{ slot: false }` 를 주면 같은 세션 순서만 지키고 칸을 기다리지 않는다.

## git 은 저장소마다 차례로

`GitRunner` 는 기준 clone 을 건드리는 작업을 하나씩 돌린다.
열쇠는 기준 clone 경로다.
이슈 세션 여럿과 질의가 같은 clone 을 쓰기 때문이다.

- 코드: `#serial`

차례를 지키는 작업은 아래와 같다.

- `prepare`, `prepareReference`, `cleanup`
- `referenceChanges`, `resetReference`, `commitAndPush`
- PR 단계의 아래 작업
  - `prepareFromBranch`, `commitFollowUp`, `pushFollowUp`
  - `syncToRemote`, `fetchBase`
  - `checkTree`, `rangeShape`

실측에서, 처음 준비가 겹치면 clone 이 같은 폴더에 두 번 돌아 실패했다.

차례를 지키는 메서드 안에서 다른 차례 메서드를 부르지 않는다.
같은 열쇠면 서로 기다려 멈춘다.
안에서는 `#cleanup`, `#commitAndPush` 같은 잠금 없는 쪽을 부른다.

### 남은 문제

질의가 참고 worktree 를 읽는 동안, 같은 저장소와 브랜치의 이슈 참고 준비가
그 worktree 를 새 커밋으로 옮길 수 있다.
그러면 읽는 중인 파일이 바뀐다.
차례는 git 명령 단위이기 때문이다.

## 메모리와 DB 에 두는 것

### 메모리

메모리에만 있는 것은 다시 띄우면 사라진다.

| 메모리에만 있는 것                                    | 코드               |
|-------------------------------------------------------|--------------------|
| 확인 대기 세대                                        | `#waitGenerations` |
| 중단 요청 표시                                        |                    |
| 한도로 멈춘 세션의 자동 재개 목록                     | `#limitPaused`     |
| 재촉 시각                                             |                    |
| PR 확인 시각                                          | `#lastPrCheck`     |
| 확인 중 표시                                          | `#checking`        |
| 같은 읽기 오류를 한 번만 남기는 기록                  |                    |
| 병합 대기 묶음 재촉 시각                              | `#lastDigestAt`    |
| 돌고 있는 PR 리뷰 세션의 id                           | `#reviewSessions`  |
| 병합 대기에서 통과였다가 다시 돌기 시작한 head        | `#rerunAfterPass`  |
| 자동 병합 관문이 UNKNOWN 을 다시 읽으려고 기다리는 것 | `#gateWaits`       |

몇 가지는 덧붙일 것이 있다.

- 확인 대기 세대: 피드백 처리 뒤 같은 대기 상태로 돌아왔을 때, 그 전에 접수된 「진행」을 버린다.
- PR 확인 시각: 다시 띄우면 첫 확인이 MERGE_WAIT 도 곧바로 읽는다.
- `#rerunAfterPass`: 다시 띄우면 그 한 번의 「통과 -> 실패」 재알림은 조용히 지나간다.
- `#gateWaits`: 중단이 깨운다.

### DB

아래는 DB 에 있다.

- 병합 시도: `merge_attempt_sha`, `merge_attempt_at`, `merge_attempt_kind`
- 관문 평가: `merge_gate`
- PR 을 올린 시각: `pr_opened_at`
- 병합 대기에 들어간 시각: `merge_wait_since`

## 대상과 시작

이슈는 자동이나 수동으로 시작한다.

- 자동: 대상 프로젝트의 열린 이슈 중 라벨 `ai-fix`(`ISSUE_LABEL`)가 붙은 것.
  - 스캔은 2분 주기다(`ISSUE_SCAN_INTERVAL_MS`).
  - `이슈 스캔` 명령은 즉시 스캔한다.
  - 에이전트 화면 「가져오기」도 즉시 스캔한다. API 는 `/api/issues-command?cmd=스캔` 이다.
- 수동: 자기방에 `이슈 owner/repo#12` 또는 이슈 URL 을 보낸다.

### 대상 프로젝트 바꾸기

- 설정 탭 「대상 프로젝트」 구획의 「GitHub에서 고르기」(T-029)
  - `GET /api/issues-repos`, `POST /api/issues-projects/set`
  - 상한은 50개다(`MAX_PROJECTS`).
- 같은 구획의 칩
- `이슈 프로젝트 추가|삭제 owner/repo` 명령

`bot_setting.projects` 가 초기값 `ISSUE_PROJECTS` 보다 우선한다.
재시작은 필요 없다.

### 개발 브랜치 찾기

프로젝트를 추가하면 스캔을 걸기 전에 개발 브랜치를 찾아 적어 둔다.
화면, 명령, 일괄 저장, 구성 묶음 어느 쪽으로 추가해도 같다.

- 코드: `IssueProjects.#detectDevBranch`, `DEV_BRANCH_CANDIDATES`
- `develop`, `dev` 순서로 찾는다.
- 기본 브랜치에 닿거나 못 찾으면 적지 않는다.
- GitHub 실패는 경고만 한다.

저장소 정보 `project()` 는 10분 기억한다(`PROJECT_CACHE_MS`).
다시 읽기가 실패하면 지난 값을 쓴다.

## 동시 처리와 상한

### 답변 대상

확인 대기 세션이 2건 이상이면 자기방 답변 앞에 대상이 필수다.
대상은 `shop#1`, `#7` 꼴이다.
코드는 `splitSessionRef` 다.

- 대기가 둘 이상인데 대상이 없는 답은 어느 세션에도 보내지 않고 대상을 요청한다(`deliverReply`).
  - 진행, 중단, 피드백, 병합 모두 같다.
  - 병합 대기 알림에 답한 「중단」이 함께 기다리던 설계/리뷰 확인 세션을 닫거나
    재설계를 돌리지 않게 하려는 것이다.
- 병합 대기 알림은 세 답 모두 대상을 붙여 안내한다(`mergeWaitText`).
  「병합 shop#1」, 「shop#1 피드백: …」, 「shop#1 중단」 꼴이다.
- 대기가 하나면 대상 없는 답을 그 세션으로 보낸다.
- 참조가 있으면 대기가 하나여도 떼고 읽는다.
  「병합 shop#1」 꼴은 `normalizeMergeReply` 가 「shop#1 병합」으로 돌린다.

### 에이전트 실행 상한

상한은 단계마다 다르다.

| 단계   | 상한             | 환경 변수                          |
|--------|------------------|------------------------------------|
| 분석   | 60분, 80턴       | `ISSUE_AGENT_TIMEOUT_MS`           |
| 개발   | **4시간, 600턴** | `ISSUE_AGENT_FIX_TIMEOUT_MS`       |
| 리뷰어 | 60분             | `ISSUE_VERIFY_REVIEWER_TIMEOUT_MS` |
| 무응답 | 45분             | `ISSUE_AGENT_IDLE_TIMEOUT_MS`      |

- 무응답 상한은 출력이 없으면 중단한다. 긴 빌드가 20분을 넘겨 끊긴 실측이 있다.
- 초과하면 `AgentTimeoutError` 다.
- 개발 단계에서 초과하면 `#interruptedToReview` 가 변경을 보존한 채 REVIEW_WAIT 로 넘긴다.
  「피드백: 이어서 진행」으로 같은 세션을 잇는다.
- Bash 도구 상한은 단계 상한에 맞추고, 최대 50분이다.

## 사용량 한도 (`UsageLimitError`)

단계마다 한도에 걸렸을 때 하는 일이 다르다.

| 단계   | 한도에 걸리면                    |
|--------|----------------------------------|
| 분석   | NEW 로 되돌린다                  |
| 수정   | `#interruptedToReview` 로 넘긴다 |
| 리뷰어 | 생략한다                         |

- 수정 단계에서 변경이 없으면 DESIGN_WAIT 로 간다.
  변경이 있으면 리셋 뒤 자동으로 「이어서 진행」한다.
- 리뷰어를 생략하면 판정 없이 리뷰 확인으로 가고, 리셋 뒤 검증을 다시 돌린다.
- `#startNextIfIdle` 과 선분석은 `usage.isLimited()` 동안 보류한다.
- 자기방 알림은 한 번만 보낸다(`notifier.ts` 의 `notifyLimit`).
- `usage.isLimited()` 는 실행 중에 받은 한도 신호만 본다.
  구독 사용률은 화면 표시에만 쓴다.
  - 문서: `.claude/rules/notify-usage.md` 의 사용량 항목

## 참고 저장소

다른 서비스 코드를 참고하는 마이그레이션 이슈용이다.

1. 이슈 본문의 `## 참고 저장소` 절에서 `owner/repo` 를 뽑는다.
   - 코드: `texts.ts` 의 `parseReferenceRepos`
   - 브랜치는 `@branch`, `**branch**`, `branch 브랜치` 꼴로 붙일 수 있다.
2. 분석이나 수정을 시작할 때 `references.ts` 의 `ensureReferences` 가 worktree 를 만든다.
   - `GitRunner.prepareReference` 로 만드는 detached worktree 다.
   - 경로는 `work/<grp__repo>__ref/<branch>` 다.
3. 시스템 프롬프트에 그 경로와 읽기 전용임을 안내한다(`referenceNote`).
   - 그 worktree 만 작업트리 밖에서 읽게 연다. `referenceDirs` 를 요청의 `readDirs` 로 넘긴다(3.8.2).
4. 매 실행 뒤 `guardReferences` 가 변경을 되돌리고 ERROR 이벤트를 남긴다.

## 저장소와 작업트리

- 프로젝트마다 기준 clone 을 하나 둔다: `work/<grp__repo>`.
- 세션마다 worktree 를 둔다: `work/<grp__repo>__wt/issue-<n>`. 종료 시 제거한다.
- PR 뒤 자동화 세션은 PR 을 올린 뒤에도 worktree 를 둔다. PR 수정이 쓰기 때문이다.
  지워졌으면 `prepareFromBranch` 로 PR 브랜치에서 다시 만든다.
- 로컬 검사는 옆의 임시 worktree `issue-<n>__check` 에서 돈다. `cleanup` 이 함께 지운다.
- git 은 모든 호출에 `-c core.longpaths=true` 를 붙인다.
  깊은 경로 저장소가 Windows 260자 제한으로 checkout 에 실패하던 문제 때문이다.

## 브랜치와 커밋 컨벤션

브랜치 이름은 `{feature|fix|refactor|doc|hotfix}/{이슈번호}` 다.
유형은 설계의 `## 작업 유형` 으로 정한다.
피드백 `작업 유형: …` 로 바꿀 수 있다.

### 갈라지는 브랜치와 PR 대상

작업은 아래 브랜치에서 갈라지고, 같은 브랜치로 PR 을 올린다.

| 작업      | 브랜치          |
|-----------|-----------------|
| 보통 작업 | **개발 브랜치** |
| hotfix    | **배포 브랜치** |

개발 브랜치는 프로젝트 설정 값이다. 없으면 저장소 기본 브랜치다.
코드는 `IssueProjects.devBranch` 다.

배포 브랜치 `deployBranch` 는 아래 순서로 정한다.

1. 설정 값
2. 기본 브랜치가 `main`, `master` 면 그것
3. 아니면 `main`, `master`, 기본 브랜치 순서

- 코드: `DEPLOY_BRANCH_CANDIDATES`
- 찾은 값은 10분 기억한다.
- 기본 브랜치가 master 인 저장소에 옛 main 이 남아 있어도 배포 브랜치는 master 다.

PR 종류는 PR 뒤 자동화에 따라 다르다.

- 자동화가 꺼진 세션은 Draft PR 을 올린다. 제목은 `Draft: …` 다.
- 자동화를 켠 세션은 일반 PR 을 올린다.

### 세션 기준 브랜치

세션 기준은 `issue_session.base_branch` 에 적는다.

- 분석을 시작할 때 개발 브랜치로 정한다(`#analyzeCore`).
  끝까지 그 값을 쓴다. 진행 중에 설정을 바꿔도 그대로다.
- hotfix 는 유형이 정해진 뒤 첫 수정 때 배포 브랜치로 작업트리를 다시 받는다.
  - 코드: `#fix` 의 `#plannedBase`
  - 다시 받는 것은 hotfix 이거나 기준이 비었을 때뿐이다.
  - 보통 작업은 분석 뒤 저장소 기본 브랜치가 바뀌어도 다시 받지 않는다.
- hotfix 수정이 한도로 변경 없이 설계 확인으로 돌아가면 기준을 비운다.
  유형을 바꿔 다시 진행할 때 맞는 기준에서 받게 하려는 것이다.
- PR 대상은 `base_branch` 다(`#push`).

### 이슈 닫기

- 커밋 메시지의 `Resolves #번호` 는 GitHub 이 기본 브랜치로 병합될 때만 이슈를 닫는다.
- 그래서 PR 뒤 자동화 세션은 PR 이 병합되면 봇이 이슈를 닫는다(`#afterMerge`).
  - 이슈에 「`<기준 브랜치>` 에 병합됨」 코멘트를 단 뒤 닫는다.
  - 봇의 병합이든, 사람이 GitHub 에서 한 병합이든 같다.
- 자동화가 꺼진 세션의 개발 브랜치 PR 은 병합해도 이슈가 열린 채 남는다. 사람이 닫는다.

### 커밋과 푸시

- 커밋 첫 줄은 `feat|fix|docs|…: 제목` 꼴이다.
- 푸시는 컨벤션 접두어 브랜치에만 한다.
- 기준 브랜치에는 푸시하지 않는다. 강제 푸시도 없다.
- 같은 이름 브랜치가 있으면 `-ai` 를 붙이고, 그것도 있으면 `-ai-r<MMddHHmm>` 을 붙인다.

## 검증 (VERIFYING)

봇이 직접 검사를 돌리고, 독립 리뷰어가 PASS/FAIL 을 낸다.

### 봇 검사

봇 검사는 `verify.ts` 의 `VerifyService` 가 돌린다.

- 바뀐 `.js` 는 `node --check` 로 검사한다.
- 바뀐 JSP 는 검사 도구가 없어 SKIP 이다.
- 빌드 명령은 아래 순서로 고른다.
  1. 프로젝트 설정의 검사 명령
     - 코드: `verifyCommand`, `VerifyService` 의 `projectCommand` 옵션
  2. `.env` 의 `ISSUE_VERIFY_COMMANDS`(`envCommand`)
  3. pom 이면 `mvn -o -q compile`
  4. gradle 이면 `gradlew compileJava`

모든 검사는 자격 차단 환경에서 돈다.

- 문서: `.claude/rules/agent-engine.md` 의 자격 차단 항목

### 독립 리뷰어

- 독립 리뷰어는 새 Claude 세션이고, 읽기 전용이다. PASS/FAIL 을 낸다.
- FAIL 이면 같은 수정 세션에 자동 재수정을 시킨다. 최대 2회다(`ISSUE_VERIFY_MAX_RETRIES`).
- 그래도 FAIL 이면 실패 내역과 함께 REVIEW_WAIT 로 간다.
- 결과는 `issue_session.verify_result` 에 적는다. 에이전트 화면 검증 탭에 보인다.

## PR 전 확인 자동

설계 확인과 리뷰 확인을 사람에게 묻지 않고 넘기는 설정이다.

- 코드: `issue/automation.ts` 의 `IssueAutomation`
- 저장: `bot_setting` 의 `issue_auto_design`, `issue_auto_review`
  - 값 `true` 만 켜짐이다. 기본은 꺼짐이다.
  - `.env` 키는 없다.
- 화면: 「설정 -> 이슈 자동화」
- API: `/api/issue-automation`

### 설계 확인 자동

설계안에 `## 확인 필요` 절이 **있고**, 그 절이 비었거나 「없음」일 때만 자동으로 넘긴다.

- 판정은 `texts.ts` 의 `designNeedsNoConfirm` 이 한다.
- `section()` 은 쓰지 않는다. 절이 없으면 글 전체를 주기 때문이다.
- hotfix 와 재설계(`#reviseDesign`)는 제외한다.
- 분석과 선분석 제시에만 적용한다.
  - 분석: `#analyze`
  - 선분석 제시: `#present` 에서 부르는 `#presentAuto`

**DESIGN_WAIT 를 거치지 않고** ANALYZING 이나 READY 에서 바로 FIXING 으로 간다.

- DESIGN_WAIT 를 거치면 확인 대기 세대가 오르고, 답변 버튼이 달린 대기 알림이 남는다.
- 거치지 않으므로 대기 세대가 오르지 않고, 그동안 답변을 받지 않는다.
- 설계안은 버튼 없는 info 알림 「설계안(자동 진행) …」으로 알린다.
- 수정 시작 알림은 「설계 승인 -」 대신 「설계 확인 자동 -」이다.

중단과 겹칠 때는 아래처럼 한다.

- 분석 중에 온 중단은 안내를 보내기 **전에** 본다. 중단 표시와 DB 상태를 본다.
  중단된 세션은 「바로 수정을 시작합니다」를 받지 않는다.
- 선분석 제시에서는 READY 에서 FIXING 으로 가는 조건부 쓰기가 대기열 즉시 중단과 겨룬다.

### 리뷰 확인 자동

`#verify` 에서 아래 셋이 모두 맞을 때만 `#autoPush` 로 올린다.

1. 봇 검사가 OK 다.
2. 실제로 돌아 통과한 검사가 하나 이상이다(`verify.ts` 의 `anyCheckPassed`).
   - 건너뜀과 「실행 불가」는 세지 않는다.
   - `node` 가 없어 JS 검사를 못 돌리면 그 검사도 건너뜀이다.
3. 리뷰어가 `PASS` 다.

아래는 사람이 본다.

- 리뷰어 `UNKNOWN`
- 리뷰어 꺼짐, 검증 꺼짐
- `#afterFix` 의 판정 없는 리뷰 대기
- 검사가 모두 건너뜀.
  이때는 「봇 검사가 돌지 않아 자동으로 올리지 않았습니다」를 달고 리뷰 확인으로 간다.

`#autoPush` 는 info 요약 「수정 완료(자동 진행) …」을 보낸 뒤 `#push` 한다.

**모든 검증 회차에 같다.**
아래 검증도 통과와 PASS 면 묻지 않고 올린다.
켜 둔 설정과 같게 하려는 의도된 동작이다.

- 자동 재수정 뒤의 검증
- 피드백 수정 뒤의 검증
- 사람이 리뷰 확인에서 시킨 「검증」
- 한도가 풀려 자동으로 다시 돈 검증(`#limitPaused` VERIFY)

그 밖의 경우는 아래와 같다.

- 올릴 변경이 없으면(`hasChanges`) 요약을 보내지 않고 리뷰 확인으로 간다.
- 그 사이 온 중단은 아래 두 곳이 본다.
  - `#autoPush`: 변경 확인 뒤
  - `#push`: 커밋/푸시 전
- 푸시가 실패하면 평소처럼 리뷰 확인 대기로 돌아간다.

## 프로젝트 설정

프로젝트마다 브랜치, 검사 명령, 병합 방식을 정한다.

- 코드: `issue/project-settings.ts`
- 저장: `bot_setting.project_settings`
  - 프로젝트 경로마다 JSON 을 둔다:
    `{devBranch?, deployBranch?, verifyCommand?, mergeMethod?, autoMergeDeploy?}`
  - `autoMergeDeploy` 는 켰을 때만 `true` 로 남는다.
- 경로 비교는 `trimProjectPath`, `sameProject` 로 한다.
- 대상에서 빼도 설정은 남는다.

### 쓰기

설정을 쓰는 곳은 `IssueProjects.saveSettings`, `#detectDevBranch`, `mergeBranchSettings` 뿐이다.

`saveSettings` 는 아래처럼 쓴다.

- 대상 프로젝트만 받는다.
- 브랜치는 저장된 값과 다를 때만 이름을 검사하고 원격에 있는지 확인한다.
  화면은 칸을 모두 보낸다. 그래서 이렇게 해야 GitHub 가 안 될 때도 검사 명령만 바꿀 수 있다.
- 검사 명령은 한 줄, 500자까지다(`VERIFY_COMMAND_MAX`).
- 보내지 않은 값은 그대로 두고, 빈 값은 지운다.

### 조회

조회 `settingsView` 는 아래를 준다.

- 저장값
- 지금 쓰는 값
- `develop`/`dev` 제안(`suggestDev`). 개발 브랜치를 정하지 않았을 때만 준다.
- `.env` 의 검사 명령
- 3.7.0 의 `autoMergeDeploy`, `devBranchSaved`, `deployGuessed`
  - `devBranchSaved`: 개발 브랜치를 사람이 정했는가
  - `deployGuessed`: 배포 브랜치가 추측한 값인가

### 병합 방식 (`mergeMethod`)

- 값은 merge, squash, rebase 중 하나다.
- 화면의 auto 나 빈 값은 저장값을 지운다.
  그러면 저장소가 허용하는 것 중 merge, squash, rebase 순서로 고른다(`pickMethod`).
- 사람 병합과 자동 병합이 쓴다.
- 구성 묶음에 실린다(`branchSettings`).

### 「배포 브랜치로도 자동 병합」 (`autoMergeDeploy`)

3.7.0 에서 더했고, 기본은 꺼짐이다.

- 켜면 자동 병합 관문의 「자동 병합 대상」 항목이 두 가지를 보지 않는다.
  - 개발 브랜치를 정했는지
  - 개발 브랜치가 배포 브랜치와 다른지
  - 코드: `IssueProjects.autoMergeDeploy`, `branchBasis`
- 관문은 `.claude/rules/issue-auto-merge.md` 에 있다.
- 이 칸은 `fromPage` 만 받고 구성 묶음에 싣지 않는다.
  `ProjectBranchSettings` 밖의 칸이다.

### 정책 시각

관문에 닿는 변경은 저장하는 곳과 무관하게 정책 시각을 옮긴다(`setOnPolicyChange`).
개발 브랜치, 배포 브랜치, 검사 명령 변경과 `autoMergeDeploy` 켬이 여기에 든다.

### API 와 시험

- 화면 API 는 `GET|POST /api/project-settings` 다(`http/issue-settings-routes.ts`).
- 이슈 자동화 API 도 같은 파일에 있다.
- 둘 다 `MAINTAIN_DENIED_APIS` 다.
- 시험은 아래와 같다.
  - `project-settings`, `issue-projects`
  - `issue-branch-rules`, `issue-automation`
  - `issue-automation-settings`, `issue-settings-routes`

화면은 e2e 로 시험한다.

| TC     | 내용                                    |
|--------|-----------------------------------------|
| TC-045 | 이슈 자동화                             |
| TC-046 | 프로젝트 설정 칸                        |
| TC-049 | PR 뒤 자동화, 숫자 두 칸, 병합 방식     |
| TC-052 | 자동 병합 절                            |
| TC-053 | 「배포 브랜치로도 자동 병합」 체크 상자 |

## 확인 대기 답변

자기방 답변은 명령과 `피드백: …` 만 인정한다(`texts.ts` 의 `parseSelfReply`).

- 명령은 진행, 승인, 중단, diff, 상태다.
- 스티커, 잡담 같은 그 외의 글은 무시한다.
- 화면 입력은 접두어 없이 전부 피드백이다.

### 「진행」과 함께 보낸 글

「진행」과 함께 입력칸 글을 보내면 상태마다 다르게 처리한다.
입력칸 글은 `/api/issues-reply` 의 `note` 다.

| 상태        | 처리                                                          |
|-------------|---------------------------------------------------------------|
| DESIGN_WAIT | 설계대로 고치되, 그 글을 수정 프롬프트에 추가 지시로 덧붙인다 |
| REVIEW_WAIT | **푸시하지 않고** 그 내용부터 고친다                          |

- REVIEW_WAIT 에서 그렇게 하는 이유: 반영 안 된 요청을 둔 채 올리지 않기 위해서다.
- 자기방 「진행」은 코멘트를 받지 않는다.
- MERGE_WAIT 는 PR 뒤 자동화의 답 규칙을 따른다(`.claude/rules/issue-pr-automation.md`).
  `parseSelfReply` 가 병합 낱말 `MERGE` 를 받는다.

### 화면의 병합 대기 피드백

화면의 병합 대기 피드백도 `/api/issues-reply` 로 보낸다.

- 화면은 답의 「전달했습니다」로 성공을 판단한다.
  - 코드: `web/src/screens/agent/view.ts` 의 `replyDelivered`
- `replyDelivered` 는 에이전트 화면과 홈 카드가 함께 쓴다.
- 「전달했습니다」가 없으면 오류 토스트를 띄우고 입력을 남긴다.
- 이 문구를 바꾸면 화면도 함께 바꾼다.

## 화면에서 등록과 시작

### 「새 이슈」

- `POST /api/issues-create` 가 `IssueAgentService.createIssue` 를 부른다.
  그다음 `GitHubClient.createIssue` 를 부른다.
- 대상 프로젝트만 받는다.
- `start=true` 면 스캔 라벨을 붙여 만든 뒤 바로 큐에 넣는다.

### 「이슈 목록」

화면은 `web/src/screens/agent/IssueList.tsx` 다.
창을 열 때만 조회한다.

- `GET /api/issues-list` 는 대상이 아닌 내 소유 저장소도 조회한다.
  - 칸: `target`, `archived`, 항목 `blocked`
  - 저장소 목록은 `IssueProjects.repoList` 가 60초 캐시한다.
- `POST /api/issues-start` 는 아래 순서로 돈다. 코드는 `startIssue` 다.
  1. 검사한다: 보관, 이슈 없음, 닫힘, PR, 신뢰 작성자, 진행 중.
  2. 통과하면 `addProjectChecked(path, false)` 로 대상에 추가한다.
  3. 이슈를 수동으로 시작한다.
  4. 스캔을 건다.

이 순서인 이유는 스캔이 먼저 집으면 시작이 「이미 진행 중」으로 실패하기 때문이다.

- 닫힌 이슈 재실행은 `이슈 owner/repo#n` 명령으로만 한다.
- 이 API 들은 플랫폼 관리 세션이 부르지 못한다(`MAINTAIN_DENIED_APIS`).

## 모델, 서브 에이전트, 팀 에이전트

### 모델

설정 탭 「에이전트」 구획에서 단계마다 모델을 따로 고른다.

| 화면 이름 | 단계    |
|-----------|---------|
| 기획      | ANALYZE |
| 개발      | FIX     |
| 테스트    | VERIFY  |

- 코드는 `setting/agent-settings.ts`, API 는 `/api/agent-models` 다.
- DB 값이 우선이다. `.env` 값은 초기값이다.
- 허용 모델은 fable, opus, sonnet, haiku 다.
- 쓸 수 없는 모델은 엔진이 opus 로 다시 돌린다(`.claude/rules/agent-engine.md`).
- 실행 중 모델은 `runInfo()`, overview `running` 을 거쳐 대시보드 아바타에 보인다.

### 서브 에이전트와 팀 에이전트

토글은 `bot_setting` 의 `agent_subagents`, `agent_teams` 다.
둘 다 기본 허용이다.

- 끄면 해당 도구를 금지한다.
- 팀을 끄면 세션 환경에 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0` 도 넣는다.
- **env 0 만으로는 팀 도구가 안 사라진다.**
  사용자 settings.json 의 env 가 1 이라 그쪽이 우선한다. 실측 결과다.
  그래서 실제 효과는 도구 금지에서 나온다.
- 한 이슈에서 토큰이 급증한 건은 팀 기능이 켜진 채 Agent 15회, SendMessage 4회를 부른 것이었다.

## 수정 단계의 도구

수정 단계에서 Claude 가 쓸 수 있는 것은 아래와 같다.

- 파일 편집
- 지정 명령
  - 설정: `ISSUE_AGENT_FIX_TOOLS`
  - 예: `gradlew`, `mvn`, `npm test`
- 사용자 정의 MCP 도구

git commit/push 는 Claude 가 아니라 봇이 한다.

## 메신저

자기방 보내기는 `notifier.ts` 의 `SelfChannel` 이다.
확인 대기 알림에는 `WaitTarget{세션, 상태, 세대}` 가 실린다.

- 조립이 `SelfChannel` 에 `command/channels.ts` 의 `issueChannel` 을 끼운다.
  - `issueChannel` 은 유형 `issue` 끄기를 따른다.
  - 확인 대기 알림의 마지막 조각에 답변 버튼을 붙인다.
- 받은 글은 명령 라우터가 `deliverReply`, `command` 로 넘긴다.
- 버튼은 선택지 라우터가 `replyFromChoice`, `staleWaitState`, `openIssuesForPick` 으로 넘긴다.
  라우터는 `.claude/rules/messenger.md` 에 있다.

### 병합 대기 알림

병합 대기 알림의 `WaitTarget` 에는 아래가 더 실린다.

- `sha`: 보여 준 head
- `base`
- `blocked`: mergeState 가 BLOCKED 인가

버튼은 [병합], [피드백], [중단]이다.
병합 대기에는 [진행] 을 등록하지 않는다.

[병합] 을 누르면 확인 글을 띄운다.
이 버튼의 코드는 `WAIT_MERGE` 다.

- 확인 글은 「(대상) (SHA 7자) 를 (기준 브랜치) 에 병합할까요?」다.
- 확인 글의 버튼은 [병합], [취소]다.
  - [병합]: `WAIT_MERGE_CONFIRM`
  - [취소]: `WAIT_MERGE_CANCEL`
- 30분(`MENU_TTL_MS`) 동안 한 번만 받고, 먼저 누른 쪽만 받는다.
- 확인은 `replyFromChoice(…, '병합', sha)` 로 넘긴다.
  대기 세대와 SHA 가 그대로일 때만 병합한다.
- 메신저 글 「병합」의 확인 카드 `WaitTarget.confirmMerge` 도 같은 [병합]/[취소] 짝이다.

예외는 아래와 같다.

- BLOCKED 면 [병합] 없이 [피드백], [중단]만 단다. 병합은 알림 글의 PR 링크로 GitHub 에서 한다.
- 확인 카드도 이슈 알림이다. 그래서 유형 `issue` 를 끄면 가지 않는다.
- 버튼을 못 다는 메신저면 카드 대신 「…화면의 「병합」 버튼으로 병합하세요」 안내를 보낸다.
  확인 없이 병합하지 않는다.

## 지킬 동작

PR #7 리뷰 등에서 고친 것이다.

### 공통

검증과 리뷰 확인에서 지킬 것은 아래와 같다.

- 리뷰 확인 알림의 「리뷰어 근거」는 검증 결과의 `## 근거` 절에서 찾는다.
- 검증 중 중단하면 돌던 검사 명령을 바로 죽인다.
- 독립 리뷰어가 상한을 넘기거나 오류로 끝나면 판정 없이 리뷰 확인으로 올린다.
  세션을 실패로 닫으면 끝난 수정이 작업트리째 지워지기 때문이다.
- 「검증만 다시」 판별(`texts.ts` 의 `isVerifyOnly`)은 아래 글을 피드백으로 본다.
  - 잘못을 짚는 말(틀렸, 빠졌, 버그 …)이 든 글
  - 「피드백:」 을 붙인 글
  - 이유: 「검증 로직이 틀렸어요」를 검증 재실행으로 읽어 피드백을 버리지 않기 위해서다.

푸시에서 지킬 것은 아래와 같다.

- 푸시가 실패하면 방금 만든 커밋을 풀어 변경을 작업트리에 돌려놓는다.
  커밋이 남으면 「진행」으로 다시 시도해도 "푸시할 내용이 없습니다" 가 된다.
- 푸시 단계에서 중단하면 요약을 만드는 세션을 끝내고 커밋/푸시 전에 멈춘다.
  이미 푸시한 뒤라면 PR 과 코멘트까지 마친다.

재시작과 스캔에서 지킬 것은 아래와 같다.

- 끝난 세션을 다시 시작할 때 검증 회차, 결과, 작업 유형, 기준 브랜치도 비운다.
  회차가 남으면 새 실행의 자동 재수정이 돌지 않는다.
- 스캔 라벨이 비어 있어도 주기가 큐의 세션을 시작한다.
  한도로 되돌아간 세션이 멈추지 않게 하려는 것이다.

GitHub 와 git 결과를 읽을 때 지킬 것은 아래와 같다.

- GitHub 응답은 2xx 만 성공이다. 이름이 바뀐 저장소의 301 을 결과로 읽지 않는다.
- 바뀐 파일 목록은 `git status -z` 로 읽는다. 한글 이름 파일이 검사에서 빠지지 않게 하려는 것이다.

### PR 단계

3.5.0 리뷰/검수에서 정한 것이다.

알림 글은 아래처럼 쓴다.

- PR_FIXING 의 첫 알림 줄에 「실패」를 넣지 않는다.
  `issueLevel` 이 err 로 읽기 때문이다. 실패한 체크 이름은 둘째 줄에 둔다.

칸과 작업트리는 아래처럼 다룬다.

- 칸 고르기(`#startNextIfIdle`) 안과 기동 정리 안에서는 `#toMergeWait` 를 `{ next: false }` 로 부른다.
  되부름과 칸 넘침을 막는다.
- `#prWorktree` 는 await 뒤 상태를 다시 읽는다.
  끝났거나 중단된 세션이면 다시 만든 작업트리를 치운다.
- GitHub 쪽 병합이나 닫힘의 끝맺음은 자리를 기다리는 피드백 수정 뒤에 줄 서지 않는다.
  그 수정은 버리고 활동 로그에 남긴다.

봇 커밋 기록은 아래처럼 다룬다. C7(가), 3.7.0 에서 정했다.

- 봇의 뒤따르는 커밋은 푸시 **전에** `pushed_shas` 에 적는다.
- 푸시가 실패해도 빼지 않는다.
- 푸시한 뒤 중단이나 끝맺음이 들어왔으면 상태는 바꾸지 않고 그 SHA 만 남는다.
- 남의 커밋을 `head_sha` 로 받아들일 때는 `pushed_shas` 에 넣지 않는다.
  사람의 피드백으로 받아들인 head 만 더한다.

병합과 중단은 아래처럼 다룬다.

- 사람 병합의 중단 확인은 `mergePullRequest` 바로 앞에서 한다.
  그 앞의 `mergeOptions` 를 기다리는 사이 중단이 왔으면 병합 요청을 보내지 않는다.
- 중단 표시는 병합과 PR 수정의 모든 끝에서 지운다(finally).
  - 남은 표시가 다음 피드백 수정을 「중단됨」으로 읽게 하지 않으려는 것이다.
  - 병합 중에 온 중단이 병합으로 끝났으면, 표시는 DONE 으로 옮긴 뒤에 지운다.
- 병합 결과를 모르면(응답 없음, 재시작) 세션을 닫지 않는다.
  닫으면 끝난 세션이 되어 병합된 PR 을 더 보지 않는다.

### PR 리뷰

3.6.0 계획 검수에서 정한 것이다.

같은 head 를 다시 다루지 않는다.

- 이미 리뷰한 head 와 사람이 병합을 시도한 head 는 리뷰하지도, 자동 수정하지도 않는다.
  `.claude/rules/issue-pr-review.md` 의 「같은 head 를 다시 리뷰하지 않는다」를 따른다.
  - 리뷰를 시작하는 길을 더할 때는 `#passWithoutReview` 를 지나게 한다.
  - PR 에 봇 커밋을 더하는 길(CI 수정, 리뷰 지적 수정)을 더할 때는 `#mergeTried` 를 지나게 한다.
  - 사람이 시킨 피드백 수정만 예외다.

리뷰의 실패는 아래처럼 다룬다.

- 시간 초과, 오류 같은 리뷰의 실패는 CI_WAIT 로 되돌리지 않는다. 되돌리면 1분마다 재리뷰한다.
- 사용량 한도만 CI_WAIT 로 되돌린다.

병합 대기의 통과 계열 까닭(`isPassedReason`)은 아래처럼 다룬다.

- 판정이 여전히 통과면 고쳐 쓰지 않는다(`#mergeWaitCi`).
- `isCiReason` 에서 빼지도 않는다. 빼면 늦은 실패를 다시 알리지 못한다.
- 「그대로 둔다」를 표시(`ci_state`)로 가르지 않는다.
  표시가 success 여도 까닭이 「읽지 못함」이면 통과로 고쳐 쓴다.
- CI 에서 나오지 않은 까닭도 통과에서 실패로 뒤집히면 대기 세대를 올려 다시 알린다.
  앞 알림의 병합 버튼이 실패한 PR 에 먹지 않게 하려는 것이다.

리뷰 중 경합은 아래처럼 막는다.

- 리뷰 중에 상태를 가져가는 길(중단, 끝맺음, 남의 커밋)을 더하면 `#killReview` 도 부른다.
- `#prReviewSteps` 에 `await` 를 더하면 그 뒤에 `#stillReviewing` 을 본다.

PR 코멘트와 알림은 아래처럼 쓴다.

- PR 코멘트에 모델이 쓴 글을 실을 때는 `commentSafe`, `commentPath` 를 거친다.
  두 함수는 무름과 비밀 꼴 가리기를 한다.
  원문(`raw`)과 시나리오는 화면에만 싣는다.
- 리뷰 관련 알림의 첫 줄에 「실패」, 「중단」, 「한도」를 넣지 않는다.
  병합 대기 알림은 첫 줄 머리 「병합 대기」가 수준을 정한다.

### 자동 병합

3.7.0 계획 검수에서 정한 것이다.

관문은 한 곳에서만 연다.

- 관문은 리뷰 통과 가지(`#afterReviewPass`) 한 곳에서만 연다.
- 병합 대기를 거친 세션(`merge_manual`), 병합을 시도한 head, 이미 평가한 head 는 다시 열지 않는다.
- 자동 병합으로 가는 길을 더하면 관문 전체(`#mergeGate`)를 지나게 한다.

판정에 쓸 것을 읽지 못하면(예외, 모름, 깨진 저장값) 걸림이다.

- 기본값으로 대신 채우지 않는다. 위험 경로, 멈춘 목록, 정책 시각 모두 같다.
- 관문의 예외는 「관문 평가 오류」 보류이지 병합이 아니다.

관문 안의 경합은 아래처럼 막는다.

- `#mergeGate` 에 `await` 를 더하면 그 뒤에 `#stillGating` 을 본다.
- 판정과 전이는 await 없는 한 구간에서 새로 읽은 객체에 쓴다.
  쓰는 것은 `merge_gate`, 시도 기록, MERGING 이다.
- 기다림을 더하면 중단이 깨울 수 있게 한다(`#gateWaits`).
- 자동 병합 요청 바로 앞에서 모드, 자동화, 멈춤을 다시 본다(`#autoMergeWithdrawn`).

자동 병합의 실패(409, 응답 모름, 거부, 예외)는 늘 병합 대기로 보낸다.

- CI_WAIT 로 돌려 다시 병합하지 않는다.
- 결과를 모를 때만 시도 기록을 둔다.

설정과 멈춤은 아래처럼 다룬다.

- 관문을 약하게 만드는 쓰기를 더하면 정책 시각을 옮기고 알린다(`mergePolicyLog`).
- 자동 병합 설정 쓰기를 더하면 `fromPage` 만 받고 구성 묶음에 넣지 않는다.
- 멈춤은 `merge_kind` 를 처음 `unexpected` 로 적는 자리 한 곳에서만 건다. 모드 on 일 때만이다.
- 깨진 멈춘 목록은 덮어쓰지 않는다. 덮어쓰면 그동안의 「모두 보류」가 풀린다.

알림 글은 아래처럼 쓴다.

- 관문 줄과 항목 이름은 알림의 둘째 줄부터 둔다. 첫 줄의 낱말이 알림 수준을 바꾸기 때문이다.
- detail 에는 고정 문구와 값만 싣는다.
  절대 경로, GitHub 의 오류 문구, 검사 명령의 글은 싣지 않는다.

## 시험

### 하네스

상태 기계는 `test/support/issue-harness.ts` 의 `harness()` 로 돌린다.

- 진짜: 저장소, 이벤트, 알림함, 대상 프로젝트(메모리 DB)
- 가짜: GitHub, git, 에이전트, 검사

겹침은 가짜의 Promise 를 밖에서 풀어 주는 식으로 만든다.
쓰는 곳은 `FakeGit.before` 와 `FakeAgent.script` 의 함수 단계다.

### 시험 파일

| 대상                                          | 시험                                                        |
|-----------------------------------------------|-------------------------------------------------------------|
| 중단, 시작, 답변 전달                         | `issue-abort-queued`, `issue-start`, `issue-reply-delivery` |
| PR 리뷰                                       | `issue-pr-review`                                           |
| 리뷰의 순수 함수                              | `issue-review`, `issue-review-store`                        |
| PR 뒤 흐름                                    | `issue-pr-flow`                                             |
| CI 판정의 순수 함수                           | `issue-ci`                                                  |
| PR 수정 프롬프트                              | `issue-prompts`                                             |
| GitHub 호출                                   | `github-client`                                             |
| 자동 병합, 3.7.0                              | `issue-auto-merge`                                          |
| 관문의 순수 함수                              | `issue-merge-gate`                                          |
| 통계                                          | `issue-stats`                                               |
| 설정 쓰기                                     | `issue-automation-settings`, `issue-settings-routes`        |
| 묶음이 자동 병합 계열을 싣지도 받지도 않는 것 | `bundle`                                                    |
| 기다림                                        | `sleep`                                                     |

### 시험별 가짜와 경우

시험마다 쓰는 가짜와 다루는 경우는 아래와 같다.

#### `issue-pr-review`

쓰는 가짜와 하네스 값은 아래와 같다.

- `FakeAgent.reviewScript`, `reviewRequests`
- 하네스의 `reviews`, `rules`
- `FakeGit` 의 `rangeFiles`, `rangeLines`
- `FakeGit` 의 `treeHead`, `pushCleans`

`pushCleans` 는 푸시가 작업트리를 비우게 켠다. 리뷰는 깨끗한 작업트리만 리뷰하기 때문이다.

아래 경우도 여기서 본다.

- 병합을 시도한 커밋. 리뷰와 자동 수정을 하지 않는다.
- 병합 대기의 늦은 통과
- 병합 대기의 늦은 실패

#### `issue-pr-flow`

리뷰 수준을 off 로 둔다. 도우미는 `toCiWait`, `toMergeWait` 다.

- `FakeGitHub` 의 `setPr`, `mergeResults`
- `FakeGitHub` 의 `beforeMerge`, `beforeMergeOptions`
- `FakeGitHub` 의 `logs`
- `FakeGit` 의 `syncResult`, `lastSha`
- `FakeGit` 의 `ciRun`, `fakeSha`

C7(가)의 재기동과 푸시 실패도 여기서 본다.

#### `issue-auto-merge`

`harness({ autoMerge })` 로 돌린다.
기본이 off 라 앞 시험들은 그대로 돈다.
null 이면 설정을 적지 않아 기본값 observe 가 된다.

- `FakeGit.shapeValue` 는 범위 모양이다. 없으면 `rangeFiles`, `rangeLines` 로 만든다.
- `FakeGitHub.setPr` 의 `baseRef` 를 쓴다.
- 하네스의 `sleeps` 는 관문의 UNKNOWN 기다림이다.
  기다리지 않고 `calls` 에 적는다. `hook` 으로 사이에 끼어든다.

다루는 경우는 아래 등이다.

- 관문과 요청 사이의 설정 변경
- 두 세션 동시 통과와 하루 상한
- 몸통 예외
- 409 뒤 다른 head 로 병합
- 재기동의 MERGING(auto)
- 옛 행
- 자정 경계
- UNKNOWN 기다림 중의 중단

#### 그 밖의 시험

- `github-client`
  - `pullStatus`, `requiredChecks`, `jobLogTail`
  - `mergePullRequest`, `branchPath`
- `issue-merge-gate`: 위험 경로 꼴, 범위 모양, 항목별 판정.
- `issue-settings-routes`: `fromPage`, 거부 답, 정책 시각.

## `bun run issue:smoke`

임시 폴더에서 이슈 두 건을 실제로 돌리는 시험이다.

- 진짜: 조립, HTTP API, 상태 기계, git, Claude Code(haiku), PR 확인 주기
- 가짜: GitHub API, 원격 저장소(bare)
  - 가짜 GitHub API 범위: REST, GraphQL, CI 결과, 작업 로그

토큰을 쓰므로 CI 에는 없다.
PR 확인이 1분 주기라 3~8분 걸린다.
리뷰 지적 경로가 돌면 더 걸린다.
병합 대기까지의 상한은 20분이다.

### 첫 이슈

자동화를 끈 채 스캔부터 푸시, Draft PR 까지 돈다.

### 둘째 이슈

「PR 뒤 자동화」를 켜고 아래 순서로 돈다.

1. Draft 가 아닌 PR 을 올린다.
2. CI 를 확인한다. CI 가 실패한다.
3. 같은 세션이 커밋을 더해 CI 를 고친다.
4. CI 가 통과한다.
5. PR 리뷰를 돈다. 실제 `/code-review` 를 수준 low 로 돌린다.
   - 통과하면 병합 대기로 간다.
   - 지적하면 리뷰 지적 반영, CI, 리뷰를 더 돈다. CI 수정이 한 번 더 돌 수 있다.
   - 끝까지 지적해 상한이나 반박으로 사람에게 넘어간 실행도 통과로 본다.
   - haiku 의 판정은 실행마다 달라 셋 다 받는다.
6. 병합 대기. 재시작해도 남는지, 리뷰를 다시 돌리지 않는지 본다.
7. 화면의 「병합」. Origin 없는 요청과 다른 SHA 를 거부하는지 본다.
8. 이슈 닫기, 브랜치 지우기, 작업트리 정리까지 간다.

### 기본 실행의 관문 확인

기본 실행은 자동 병합 관찰 모드 observe 로 돈다. 설정의 기본값이다.
리뷰가 통과하면 아래를 본다.

- 관문 기록(`merge_gate`)이 이 head 의 것이고 항목이 일곱인가
- 병합하지 않았는가. 시도 기록이 없어야 한다.
- 「자동 병합 대상」이 「개발 브랜치를 프로젝트 설정에 정하세요」로 걸렸는가
  - 가짜 저장소에는 `main` 하나뿐이라 걸려야 한다.
  - 걸렸다면 관문이 실제 값을 읽었다는 표시다.

### 리뷰에서 보는 것

- `pr_review` 행이 온전히 돈 리뷰의 것인가.
  온전히 돈 리뷰는 `/code-review` 또는 엔진이 대신 돌린 내장 리뷰어다.
- PR 코멘트가 회차마다 하나이고, 원문, 시나리오, 이 PC 의 경로가 없는가.
- 같은 head 를 두 번 리뷰하지 않는가.

### 옵션

#### `--auto`

**`--auto` 를 붙이면 사람 없이 병합까지 간다**(3.7.0).
리뷰를 켠 실행에만 쓴다. `--no-review` 와 함께면 뜻이 없어 무시한다.

1. Origin 을 붙인 화면 API 요청으로 두 가지를 켠다.
   - 자동 병합 모드 on
   - 그 저장소의 「배포 브랜치로도 자동 병합」
2. Origin 없는 같은 요청이 거부되는지 본다.
3. 리뷰가 통과하면 관문을 지나 병합 대기 없이 DONE 이 되는지 본다.
   `merge_kind` 는 auto, 관문의 head 로 병합 방식 merge, 시도 종류 auto 여야 한다.

- 실행마다 다른 항목(리뷰, 위험 규칙)에만 걸렸으면 보류를 받고 사람 병합으로 잇는다.
  예: 리뷰의 거부, 내장 리뷰어로 대신함, 모델이 더한 위험 경로 파일.
- 관문, 자동 병합, C7 을 고쳤으면 기본 실행과 `--auto` 를 모두 돌린다.

#### `--no-review`

리뷰 수준을 off 로 두고 돈다.
CI 통과가 곧 병합 대기다.
리뷰 엔진을 고치지 않았을 때의 회귀 확인용이다.

#### `--rule`

**`--rule` 을 붙이면 「리뷰 지적 -> 수정 -> CI -> 리뷰」 경로가 실제로 돈다.**

- 둘째 이슈의 변경이 어기기 쉬운 PR 리뷰 규칙 스킬을 등록한다. 단계는 `review` 다.
  그러면 규칙 차례가 지적한다.
- 평소 실행은 변경이 작아 리뷰가 처음부터 통과한다. 그래서 이 경로를 보지 못한다.
- 리뷰 지적 수정, 규칙 차례, 리뷰 프롬프트를 고쳤으면 `--rule` 로 돌린다. 3~4분 걸린다.

#### `--serve`

끝난 뒤 서버를 띄워 둔다.
돌린 결과를 에이전트 화면에서 볼 수 있다.
스테퍼, 활동 로그, 검증, Diff 가 보인다.

### 가짜 GitHub 와 가짜 CI

- 가짜 GitHub 의 PR 번호는 101 부터다.
  이슈 번호와 겹치면 이슈 코멘트와 PR 코멘트가 같은 경로로 오기 때문이다.
- **가짜 CI 의 규칙은 저장소에 적지 않는다.**
  - 바꾼 `.js` 파일 첫 줄에 머리글을 요구한다. 머리글의 꼬리는 실행마다 다르다.
  - 이 규칙은 실패 로그에만 적는다.
  - 이유: 저장소에서 읽을 수 있는 규칙은 haiku 가 미리 지켰다.
    CHANGELOG 항목, 워크플로에 적힌 lint 규칙이 그랬다.
    그래서 처음 head 가 통과했고 CI 수정 경로가 돌지 않았다. 두 번 실측했다.

## 실제 GitHub 실측

### PR 뒤 자동화 (2026-12-07, v3.6.0/3.6.1)

환경은 아래와 같다.

- 무료 요금제 조직의 비공개 시험 저장소. 개발 브랜치는 `develop`.
- PR 마다 도는 Actions 워크플로 하나. 필수 체크와 브랜치 보호는 없음.
- 리뷰 수준 low, haiku.

아래 경로가 끝까지 돌았다. 병합 대기까지 2~3분 걸렸다.

1. 이슈 등록(스캔 라벨)
2. Draft 가 아닌 PR
3. 실제 Actions 의 실패를 읽고 같은 세션이 고쳐 커밋을 더함. 작업 로그 끝을 받아 원인을 맞혔다.
4. CI 통과
5. `/code-review` 리뷰와 PR 코멘트
6. 병합 대기
7. 화면의 「병합」. Origin 없는 요청과 다른 SHA 는 거부했다.
8. 이슈 코멘트, 닫기
9. 브랜치 지우기

그 밖에 본 것은 아래와 같다.

- PR 브랜치에 사람이 더한 커밋은 재기동 직후의 첫 확인이 「다른 커밋이 들어옴」으로 잡았다.
- GitHub 에서 직접 한 병합은 병합 대기의 10분 확인이 `human_github` 로 끝맺었다.
  이슈 닫기와 브랜치 지우기도 했다.
- 병합 대기의 「중단」은 PR 에 중단 코멘트를 남기고 PR, 브랜치, 이슈를 그대로 뒀다.
- 이 실측이 찾은 것: 규칙 API 의 요금제 403(3.6.1).
  `.claude/rules/issue-pr-automation.md` 의 「CI 가 있는지」 항목에 있다.

### 자동 병합 (2026-12-07, v3.7.0/3.7.1)

같은 시험 저장소, haiku 로 돌렸다.
개발 브랜치 `develop` 을 저장했고, 배포 브랜치는 `main` 이다.

1. 관찰: 관문 일곱 항목을 기록하고 병합하지 않았다.
   - 이때 low `/code-review` 의 pathspec 오류를 거부로 세어 「리뷰 통과」에 걸렸다.
   - 오류는 `':!__tests__'` 가 git `Unimplemented pathspec magic '_'` 를 낸 것이다.
     리뷰어는 다른 꼴로 다시 읽었다.
   - 3.7.1 부터 거부만 센다.
   - 화면의 「병합」은 `human_button` 으로 적혔다.
2. 켬 + medium: `/code-review` 가 `origin/HEAD...HEAD` 만 읽었다. 기본 브랜치 `main` 기준이다.
   - 그래서 내장 리뷰어로 넘어갔고, 관문은 「내장 리뷰어의 통과」로 보류했다.
   - 의도된 동작이다. 켬에는 low 를 권한다.
3. 켬 + low(3.7.1): 관문 일곱 항목을 통과했다.
   - 봇이 관문이 본 head 로 병합했다.
   - 이때 `auto` 였고, `mergeStateStatus` 는 `CLEAN` 이었다.
   - 이어서 이슈 코멘트, 닫기, 브랜치 지우기까지 했다.
   - 이슈 등록부터 병합까지 90초 걸렸다.
4. 켬에서 CI_WAIT 중에 GitHub 에서 직접 병합했다.
   - `unexpected` 로 끝맺고, 그 저장소의 자동 병합을 멈추고, ⚠️ 알림을 보냈다.
   - 「다시 켜기」는 Origin 없는 요청을 거부했다. 화면 요청은 받아 정책 시각을 올렸다.

- 정책 시각은 모드, 켬/medium, low/재개 변경에서 차례로 올랐다.
- 30일 통계는 아래를 셌다.
  - auto 1
  - human_button 2
  - unexpected 1
  - 관찰 보류 1: review

### 아직 보지 않은 것

- 필수 체크나 브랜치 보호가 있는 저장소(`BLOCKED`, `BEHIND`)
- 병합 요청의 405/409/422
  자동 병합의 409와 결과 모름도 포함한다.
- fine-grained PAT
- 리뷰가 지적하는 경로
- CI 가 없는 저장소의 검사 명령 경로
- GHES

실제 GitHub 에서 돌려 볼 때는 아래를 지킨다.

- **새로 만든 비공개 시험 저장소 하나만** 대상 프로젝트로 둔다. 스캔 라벨도 그 저장소 전용 이름으로 한다.
- 끝나면 인스턴스를 내리고 토큰이 든 `.env` 를 지운다.

## 에이전트 작업 디렉터리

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
