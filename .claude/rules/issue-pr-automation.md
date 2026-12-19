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

# 이슈 에이전트: PR 뒤 자동화

**PR 뒤 자동화**는 PR 을 올린 뒤 CI 를 지켜보고, 고치고, 병합까지 잇는 기능이다.

- 버전: 3.5.0
- 코드: `issue/automation.ts` 의 `IssueAutomation`
- PR 리뷰: `.claude/rules/issue-pr-review.md`
- 자동 병합: `.claude/rules/issue-auto-merge.md`

## 설정

설정은 `bot_setting` 에 둔다.

| 키                     | 기본 | 범위   | 비고                         |
|------------------------|-----:|--------|------------------------------|
| `issue_pr_automation`  | 꺼짐 |        | 값 `true` 만 켜짐            |
| `issue_ci_timeout_min` |   60 | 5~1440 |                              |
| `issue_ci_fix_max`     |    2 | 0~10   | 0 이면 CI 실패는 늘 사람에게 |
| `issue_delete_branch`  |   켬 |        | 값 `false` 만 꺼짐           |

- `.env` 키는 없다. 구성 묶음에도 넣지 않는다.
- 화면은 「설정 -> 이슈 자동화」다.
- API 는 `POST /api/issue-automation` 이다.
  - `which=pr|deleteBranch` 에는 `on` 을 준다.
  - `which=ciTimeoutMin|ciFixMax` 에는 `value` 를 준다.
  - 정수가 아니면 400 이다.
  - 범위 밖이면 저장하지 않고 `ok:false` 를 돌려준다.

## 열

`issue_session` 에 마이그레이션으로 열을 더한다.

- `0001_pr_flow`
  - `pr_number`, `head_sha`, `pushed_shas`
  - `pushed_shas` 의 기본은 `'[]'` 다.
  - `pr_automation`, `ci_state`, `ci_since`, `ci_detail`, `ci_fix_rounds`
  - `merge_manual`, `wait_reason`, `merged_at`, `merge_sha`, `merge_kind`

0002 부터의 마이그레이션은 아래와 같다.

- `0002_pr_merge_attempt`
  - `merge_attempt_sha`, `merge_attempt_at`, `merge_wait_since`
- `0003_pr_review`
  - `review_fix_rounds` 와 새 테이블 `pr_review`
  - 자세한 것은 `.claude/rules/issue-pr-review.md` 에 있다.
- `0004_auto_merge`
  - `merge_gate`, `merge_attempt_kind`, `pr_opened_at`
  - `pr_review.denials`
  - 자세한 것은 `.claude/rules/issue-auto-merge.md` 에 있다.

열의 값은 아래와 같다.

- `ci_state`: pending/success/failure/local_success/local_failure/timeout/no_run/none
- `merge_kind`: auto/human_button/human_github/unexpected
  - 값 목록은 `MERGE_KINDS` 다.
  - auto 는 3.7.0 의 자동 병합이다.
- `merge_manual`: MERGE_WAIT 에 한 번이라도 갔다는 표시다.
  - 자동 병합 관문의 「자동 병합 대상」 항목이 읽는다. 켜져 있으면 걸린다.

## PR 올리기

PUSHING 에 들어갈 때 설정을 세션에 떠 둔다.

- `pr_automation` = `prAutomationOn()` = `ISSUE_CREATE_PR` && 설정
- 진행 중에 설정을 바꿔도 그 세션은 그대로다.

### 켜진 세션

1. Draft 가 아닌 PR 을 올린다.
   - `GitHubClient.openPullRequest` 가 올리고 번호를 돌려준다.
2. 전체 head SHA 를 `head_sha` 와 `pushed_shas` 에 남긴다.
   - `pushed_shas` 는 봇이 올린 SHA 목록이다. 남이 넣은 커밋을 가르는 기준이다.
3. 작업트리를 둔 채 `#toCiWait` 로 CI_WAIT 에 간다.

PR 을 만든 뒤의 일이다.

- `pr_opened_at` 을 한 번 적는다.
  - 자동 병합 관문의 정책 시각과 견주는 값이다.
  - 관문은 `.claude/rules/issue-auto-merge.md` 에 있다.
- PR 본문 끝과 PR 올림 알림의 안내는 자동 병합 모드를 따른다.
  - on: 「CI 와 리뷰를 확인하고 조건을 모두 지나면 봇이 병합합니다(아니면 병합 대기로 알립니다).」
  - off/observe: 3.6.x 의 글이다. 병합 대기로 알리고 사람이 병합한다.

### 꺼진 세션

- 지금처럼 Draft PR 을 올리고 DONE 으로 간다.

### `pr_automation` 을 끄는 경우

- PR 을 만들지 못하면 끄고 DONE 으로 끝낸다. 지켜볼 PR 이 없다.
  - 만들지 못함: 실패, 번호를 못 읽음
- 푸시가 실패해 리뷰 확인으로 돌아갈 때도 끈다.
  - PR 이 없는 세션이 화면에서 PR 단계로 보이지 않게 하려는 것이다.
  - 다시 올릴 때 그때의 설정을 뜬다.

### 설정을 나중에 끈 경우

- 이미 PR 단계인 세션은 계속 확인하되 고치지 않는다.
- CI 결과가 통과든 실패든 나오면 한 번 사람에게 넘긴다.
  - 까닭은 `REASON_AUTOMATION_OFF` 「PR 뒤 자동화 꺼짐」이다.
  - 이 까닭은 CI 까닭이 아니다. 그 뒤의 결과 변화로 고쳐 쓰지 않는다.

## 확인

`checkPrs` 가 PR 단계 세션을 주기적으로 확인한다.

### 주기

- `IssueScheduler` 의 `repeat('PR 확인')` 이 부른다.
- 첫 20초 뒤, 60초마다 돈다.
  - 코드: `PR_CHECK_MS`
- MERGE_WAIT 는 10분마다 본다.

### 읽는 것

- `PR_POLL_STATES` 세션마다 `queue.submit` 으로 GraphQL 을 한 번 부른다.
  - 부르는 것은 `GitHubClient.pullStatus` 다.
  - 쿼리와 풀이는 `ci.ts` 의 `PULL_STATUS_QUERY`, `parsePullStatusPage` 다.
  - 체크 contexts 는 5쪽까지 읽는다.
- 병합, 닫힘, head, `mergeStateStatus`, rollup 을 읽는다.
- CheckRun 은 `checkSuite{status workflowRun{id}}` 도 읽는다.
  - CI 판정의 `suiteRunning` 에 쓴다.

GraphQL 부분 오류와 쪽 넘김은 아래처럼 다룬다.

- 응답에 `errors` 가 있어도 PR 자체가 읽혔으면 던지지 않는다.
  - PR 자체: `state`, `headRefOid`
  - 첫 오류 글을 `PullStatus.checksError` 에 싣는다.
  - 병합, 닫힘, head 는 그대로 본다. 체크 판정만 믿지 않는다.
- 쪽을 넘기는 사이 head 가 바뀌면 던진다.
  - 두 커밋의 체크를 섞지 않는다. 다음 주기에 다시 읽는다.

### 판정 순서

판정은 `#evaluate` 가 이 순서로 한다.

1. 병합
2. 닫힘. PR_FIXING 은 여기까지 본다.
3. head 비교. PR_REVIEWING 은 여기까지 본다.
   - 리뷰 중에는 병합, 닫힘, 남의 커밋만 본다.
4. 체크를 읽지 못한 응답: `checksError`, `#checksUnreadable`
   - 판정하지 않고 CI 기록도 건드리지 않는다.
   - CI_WAIT 에서 같은 head 로 10분 넘게 이어지면 MERGE_WAIT 로 간다.
   - 10분은 `NO_RUN_MS`, 까닭은 `reasonChecksUnreadable` 이다.
5. MERGE_WAIT 세션은 `#mergeWaitCi`: 아래 「병합 대기의 CI 다시 보기」
6. DIRTY
7. CI

### 결과 쓰기와 읽기 실패

결과는 `#apply` 가 쓴다.

- 다시 읽기, 상태와 `head_sha` 비교, 전이를 await 없는 한 구간에서 한다.
- 그 사이 바뀌었으면 버린다.
- 같은 세션은 한 번에 하나만 확인한다. 코드는 `#checking` 이다.
- `ci_detail` 은 바뀌었을 때만 쓴다. `updated_at` 이 1분마다 바뀌지 않게 하려는 것이다.

읽기가 실패하면 세션을 그대로 둔다. 같은 오류는 한 번만 남긴다.
실패가 `issue_ci_timeout_min` 넘게 이어지면 아래처럼 한다.

- 예: 토큰 만료, 저장소 이동 …
- 코드: `#readKeepsFailing`
- CI_WAIT 는 MERGE_WAIT 로 간다. 까닭은 `reasonReadFailed` 다.
- MERGE_WAIT 는 상태를 두고 한 번 알린다.
  - 그동안 GitHub 쪽 병합과 닫힘을 알아채지 못한다.
- 다시 읽히면 시간을 다시 잰다.

## 병합 대기의 CI 다시 보기

MERGE_WAIT 세션의 확인은 `#mergeWaitCi` 가 맡는다.

- 체크와 mergeState 를 새로 적는다.
- CI 에서 나온 표시와 까닭을 지금 체크로 다시 정한다.
  - 표시: `ci_state`
  - CI 까닭인지는 `isCiReason` 이 본다.
- 수정을 시작하거나 병합 대기를 떠나지는 않는다.

### CI 까닭의 변화

- 통과와 실패 사이로 뒤집히면 같은 상태로 다시 들어가 대기 세대를 올린다.
  - 한 번 다시 알린다. 까닭은 `reasonCiChanged` 다.
  - 앞 판정을 보고 누른 버튼이 나가지 않게 하려는 것이다.
- 도는 중이거나 실패한 체크 이름만 바뀐 것은 조용히 고친다.
- 병합을 시도한 커밋의 실패 까닭은 그 꼴 그대로 실패한 체크 이름만 고친다.
  - 코드: `isTriedFailedReason`

### 통과로 알린 까닭

**통과로 알린 까닭**도 CI 까닭이다.
코드는 `texts.ts` 의 `PASSED_REASONS`, `isPassedReason` 이다.

- 「CI, 리뷰 통과」
- 「리뷰 꺼짐」
- 「CI 통과(늦게 끝남) - 리뷰 안 함」
- 「CI 통과 - 병합을 시도한 커밋이라 …」

그래서 늦게 끝난 작업이 실패하면 다시 알린다.
판정이 통과이고 까닭이 통과로 알린 까닭이면 그대로 둔다. 「CI, 리뷰 통과」가 덮이지 않게 한다.

### 그 밖의 CI 까닭이 통과로 읽힐 때

**그 밖의 CI 까닭이 통과로 읽히면 고쳐 쓰고 한 번 알린다. 표시가 이미 success 여도 그렇다.**

- 그 밖의 CI 까닭: 실패, 도는 중, 시간 초과, 체크/PR 상태를 읽지 못함
- 예: 통과 상태로 리뷰 차례를 기다리던 세션이 「읽지 못함」으로 병합 대기에 왔다가 다시 읽힌 경우
- 그대로 두면 「CI 결과를 읽지 못했습니다」가 남는다.

이때의 까닭은 `#latePassReason` 이 정한다.

- 이 head 의 리뷰 행이 있으면 그 판정대로 적는다.
  - 예: 「CI, 리뷰 통과」, 「리뷰 지적 n건 - 이미 리뷰한 커밋」 …
- 없으면 `REASON_CI_PASSED` 「CI 통과(늦게 끝남) - 리뷰 안 함, 사람 확인」이다.
  - 병합 대기에서는 리뷰를 돌리지 않으므로 리뷰하지 않았다고 적는다.

### CI 에서 나오지 않은 까닭

**CI 에서 나오지 않은 까닭**은 CI 가 바뀌어도 글을 그대로 둔다.
다른 커밋, 반박, 리뷰를 건너뜀, 리뷰 지적 같은 것이다.

- 리뷰를 건너뜀: 설정 파일, 크기, 빈 범위, 작업트리, 리뷰 실패
- 리뷰 지적: 반복, 상한 …

다만 **통과에서 실패로 뒤집히면** 까닭 그대로 같은 상태로 다시 들어가 대기 세대를 올린다.

- 뒤집힘은 둘이다: 통과에서 실패, 통과에서 다시 도는 중을 거쳐 실패.
  - 뒤쪽의 기억 `#rerunAfterPass` 는 메모리에만 있다.
- 알림 둘째 줄에 `ciTurnedFailedNote` 를 실어 한 번 다시 알린다.
  - 「⚠️ 앞 알림 뒤 CI 가 실패로 바뀌었습니다: … - 앞 알림의 병합 버튼은 더 받지 않습니다.」
  - 「CI: 통과」가 실린 앞 알림의 [병합] 버튼과 확인 카드가 실패한 PR 에 먹지 않게 한다.

아래는 표시만 조용히 고친다.

- 통과한 적 없이 도는 중에서 실패로 간 것. 충돌로 넘어온 세션 등이다.
- 이미 실패인 표시
- 실패에서 통과로 간 것

## head 비교

GitHub 의 head 를 `head_sha`, `pushed_shas` 와 견준다.

| GitHub 의 head                               | 판단                      | 행선지        |
|----------------------------------------------|---------------------------|---------------|
| `head_sha` 와 다르고 `pushed_shas` 에도 없음 | 남의 커밋                 | MERGE_WAIT    |
| `pushed_shas` 에서 `head_sha` 보다 뒤에 적힘 | 봇의 뒤따르는 커밋(C7)    | `botHead`     |
| 봇이 앞에 올린 SHA 거나 빈 값                | 새 푸시가 아직 반영 안 됨 | 판정하지 않음 |

### 남의 커밋

- 까닭 `reasonForeign` 으로 MERGE_WAIT 에 간다.
- `head_sha` 를 바꾸고 새 head 의 체크로 `ci_detail` 을 적은 뒤 MERGE_WAIT 로 간다.
- MERGE_WAIT 였으면 같은 상태로 다시 들어간다. 대기 세대가 올라 앞 버튼은 먹지 않는다.

### 봇의 뒤따르는 커밋

- `pushed_shas` 에서 `head_sha` 보다 **뒤에 적힌** SHA 다.
- PR_FIXING 이 푸시 전에 SHA 를 적어 두므로 생긴다. 아래 「커밋과 푸시」에 있다.
  - 푸시한 뒤 `head_sha` 를 옮기기 전에 재기동한 경우
  - 푸시 응답만 잃은 경우
- CI_WAIT, MERGE_WAIT 에서만 `botHead` 로 처리한다.
  - `head_sha` 를 옮기고 CI 를 처음부터(pending) 본다.
- MERGE_WAIT 였으면 CI_WAIT 로 돌아가지 않는다.
  - 같은 상태로 다시 들어가 대기 세대를 올린다.
  - `reasonBotHeadMoved` 「봇의 커밋(sha7)이 올라가 있음 - CI 를 다시 봅니다」로 다시 알린다.
  - 이것은 CI 까닭이다. 다음 확인이 이 head 의 체크로 고쳐 쓴다.

### 아직 반영 안 된 푸시

- GitHub 이 새 푸시를 아직 반영하지 않은 것으로 보고 판정하지 않는다.
- 10분 넘게 이어지면 MERGE_WAIT 로 간다.
  - 10분은 `NO_RUN_MS`, 까닭은 `reasonHeadBehind` 다.

화면과 알림은 `ci_detail.headSha` 가 지금 head 와 다르면 그 체크를 보여 주지 않는다.

## CI 유무

`#ciPresence` 가 이 PR 에 CI 가 있는지 본다.
head 마다 답을 얻을 때까지 묻고, 답은 `ci_detail.presence` 에 적는다.
아래 순서로 보고, 모두 없으면 「없음」이다.

1. 필수 체크: `requiredChecks`
2. 이 PR 에서 도는 워크플로: `ci.ts` 의 `workflowsApplying`
3. 다른 CI 파일: `OTHER_CI_FILES`
   - Jenkinsfile, `.circleci/config.yml`, `.travis.yml`, `azure-pipelines.yml`

### 필수 체크

- rulesets `rules/branches/<branch>` 를 쪽을 넘겨 읽고, 고전 보호도 읽는다.
- 읽지 못하면 던진다. 그러면 「있음」이다.
- 「규칙 없음」으로 읽는 것은 둘뿐이다.
  - 규칙 API 가 없는 GHES 의 404
  - 규칙을 둘 수 없는 요금제의 403: `planLacksRules`
- 무료 요금제의 비공개 저장소는 아래 글을 낸다. 실측한 것이다.
  - `Upgrade to GitHub Pro or make this repository public to enable this feature.`
  - 이것을 읽지 못함으로 보면 그 저장소는 CI 유무를 끝내 기록하지 못한다.
  - 그러면 검사 명령으로 가는 길이 막힌다.

### 이 PR 에서 도는 워크플로

보는 워크플로는 셋이다.

- head 의 `pull_request`: base 로 거른다.
- head 의 `push`: PR 브랜치로 거른다.
  - 태그만 받는 것은 뺀다.
  - paths 는 PR 전체 diff 로 어림한다.
- base 의 `pull_request_target`

거르기와 빼기는 아래와 같다.

- 꺼진 워크플로만 뺀다.
  - 코드: `disabledWorkflows`. 쪽 끝까지 읽는다.
  - 못 읽으면 아무것도 빼지 않는다.
- 그래서 이 PR 이 처음 더한 워크플로도 「있음」이고, 읽지 못한 YAML 도 「있음」이다.
- `branches`, `paths` 거르기는 `Bun.Glob` 으로 본다.
  - 코드: `matchList`
  - GitHub 의 문법과 뜻이 갈리는 패턴은 「모름」이다. 모름은 「돈다」로 읽는다.
  - 예: `?`, `+`, `{}`, `**.js` 처럼 조각을 통째로 차지하지 않는 `**` …
- 워크플로 YAML 이 100개를 넘으면 `filesAt` 이 일부만 주지 않고 던진다.
  - 100개는 `MAX_REF_FILES` 다.
  - 확인 실패이므로 「있음」이다.

### 확인 실패와 그 밖

- 확인이 실패하면 그 판정만 「있음」으로 보고 기록하지 않는다.
  - 이 「있음」은 `PRESENCE_UNKNOWN` 이다.
  - 못 읽었는데 「없음」이면 로컬 검사의 통과로 보일 수 있다.
  - 다음 확인이 다시 묻는다. 한 번의 502 가 그 head 내내 굳지 않게 한다.
- 브랜치 이름이 든 REST 경로는 `branchPath` 로 만든다.
  - `/` 는 두고 조각마다 인코딩한다. GitHub 문서에 `%2F` 를 쓰라는 곳이 없다.
- 판정 앞에서 `fetchBase` 로 `origin/<base>` 를 받는다.
  - 실패하면 이번 판정만 건너뛰고 다음 확인에서 다시 한다.
  - CI 상한을 넘게 이어지면 사람에게 넘긴다.

## CI 판정

`ci.ts` 의 `rollupVerdict` 가 판정한다.
필수 체크가 있으면 그것만 보고, 없으면 전부 본다.

**통과한 체크라도 그 워크플로 실행이 끝나지 않았으면 pending 이다.**
코드는 `suiteRunning` 이다.

- Actions 는 작업이 시작될 때 체크를 만든다.
- 그래서 `needs:` 로 이어진 뒤 작업의 체크가 아직 없는 틈에는 「있는 체크가 모두 통과」로 보인다.
- 워크플로 실행이 딸린 suite 만 본다. 앱의 suite 는 QUEUED 로 남기도 한다.

판정별 행선지다.

| 판정                                   | 행선지                | 까닭              |
|----------------------------------------|-----------------------|-------------------|
| DIRTY                                  | MERGE_WAIT            | `REASON_DIRTY`    |
| failure                                | 로그를 받고 수정 차례 |                   |
| failure 가 모두 취소/낡음              | MERGE_WAIT            | `reasonCancelled` |
| success                                | 리뷰 차례             |                   |
| pending 이 `issue_ci_timeout_min` 넘음 | MERGE_WAIT            | 시간 초과         |
| CI 가 있는데 체크가 10분 안에 안 생김  | MERGE_WAIT            | `REASON_NO_RUN`   |

- DIRTY 는 판정보다 먼저 본다.
- success 의 리뷰 차례는 `#onPass` 다.

### DIRTY

- 봇의 충돌 해결은 3.8.0 의 4b 몫이다.
- 글은 「…(봇의 충돌 해결은 다음 판)」이다.

### failure

실패한 Actions 체크 앞 셋의 로그 끝 200줄을 받는다. 코드는 `jobLogTail` 이다.

- 작업 id 는 체크 주소 `…/job/<id>` 에서 먼저 읽는다. 코드는 `jobIdOf` 다.
- GraphQL `databaseId` 는 32비트다.
- 302 로 받은 서명 주소는 https 만 받는다. 시험은 127.0.0.1 http 다.
- **토큰 없이** 받는다. 끝 2MB 만 받는다.
- 받는 양이 64MB 를 넘으면 로그 없음이다. 거기까지의 끝은 로그의 끝이 아니다.

로그를 받은 뒤는 아래와 같다.

- 그다음 수정 차례다.
  - 같은 head, 같은 실패 이름이면 앞에서 받은 로그를 그대로 쓴다.
- 실패가 모두 취소나 낡음이면 고칠 코드가 없다.
  - 취소는 CANCELLED, 낡음은 STALE 이다.
  - 코드: `ci.ts` 의 `cancelledOnly`
  - 회차를 쓰지 않고 MERGE_WAIT 로 간다.

### success

- 통과 상태로 CI_WAIT 에 머물다 칸이 나면 PR_REVIEWING 으로 간다.
  - 리뷰는 `.claude/rules/issue-pr-review.md` 에 있다.
- 리뷰 수준이 off 면 MERGE_WAIT `REASON_REVIEW_OFF` 「CI 통과 - 리뷰 꺼짐, 사람 확인」으로 간다.

## CI 가 없을 때의 로컬 검사

**CI 가 없으면** 2분 유예 뒤 **명시한 검사 명령만** 로컬에서 돌린다.

- 2분 유예: `NO_CI_GRACE_MS`
- 명령은 프로젝트 설정 `verifyCommand`, 그다음 `.env` 의 `ISSUE_VERIFY_COMMANDS` 다.
  - `VerifyService.configuredCommand` 가 읽는다.
  - 빌드 도구 자동 감지는 쓰지 않는다.
- 로컬 검사 줄에서 한 번에 하나씩 돈다.
  - 줄: `submitSerial('pr-local-check')`

### 순서

1. `fetchBase` 로 기준 브랜치를 받는다.
2. `mergeTreeConflicts` 로 충돌을 본다.
3. 임시 검사 작업트리 `checkTree` 에서 명령을 돌린다.

`checkTree` 는 PR head 에 `origin/<base>` 를 커밋 없이 합친 detached worktree 다.
`conflicted` 는 합치지 못한 경로가 남은 진짜 충돌뿐이다. 다른 실패는 던진다.

### 결과

| 결과                  | 행선지     | 까닭                      |
|-----------------------|------------|---------------------------|
| 명령이 없음           | MERGE_WAIT | `REASON_NO_CHECKS`        |
| 통과                  | 리뷰 차례  |                           |
| 통과, 리뷰 수준 off   | MERGE_WAIT | `REASON_LOCAL_REVIEW_OFF` |
| 실패                  | 수정 차례  |                           |
| 명령이 시작조차 못 함 | MERGE_WAIT | `reasonLocalNotRun`       |
| 판정이 예외로 끝남    | MERGE_WAIT | `reasonCheckError`        |

- 통과는 CI 통과와 같이 리뷰 차례로 간다. `ci_state` 는 local_success 다.
- 시작조차 못 함은 셸을 띄우지 못한 경우다. 검사의 「실행 불가 - 건너뜀」이다.
  - 실패로 읽지 않는다. 돌지도 않은 명령을 고치라며 수정 회차를 쓰지 않게 한다.
- 판정 예외는 작업트리나 검사 준비 등에서 난다.
  - 코드: `#judgeFailed`
  - 활동 로그에 ERROR 를 한 번 남긴다.
  - CI_WAIT 에 1분마다 오류만 쌓이며 남지 않게 한다.

## PR_FIXING

`#prFix` 가 PR 에 수정 커밋을 올린다. 일감 `PrFixJob` 은 셋이다.

| 일감     | 뜻                         |
|----------|----------------------------|
| `ci`     | CI 실패                    |
| `review` | 리뷰 지적(그 리뷰 행의 id) |
| `human`  | 사람 피드백                |

### 집기

- CI 실패 세션은 칸이 나면 NEW/READY 보다 먼저 집는다. 오래된 순이다.
  - 코드: `#startNextIfIdle`
  - 그다음이 PR 리뷰다.
- 회차는 집을 때 `ci_fix_rounds` 로 센다.
  - 상한이면 MERGE_WAIT `reasonFixMax` 로 간다.

### 순서

1. 작업트리를 준비한다. 없으면 PR 브랜치에서 다시 만든다.
2. `GitRunner.syncToRemote` 로 원격과 맞춘다: 아래 「원격과 맞춤」
3. 같은 수정 세션을 잇는다.
   - 없으면 새 세션을 띄우고 범위 diff 2만 자를 준다.
   - 코드: `isSessionMissing`
4. 바뀐 것이 없으면 `## 반박` 과 함께 MERGE_WAIT `reasonRebuttal` 로 간다.
5. 앞 회차가 남긴 변경을 처리한다: 아래 「앞 회차가 남긴 변경」
6. 봇 검사를 돌린다. 실패면 「PR 검사 반영」으로 한 번 더 돌린다.
7. 커밋하고 푸시한다: 아래 「커밋과 푸시」
8. 새 head 로 CI_WAIT 에 간다.
   - `#toCiWait` 는 이미 적힌 SHA 를 겹쳐 적지 않는다.

### 원격과 맞춤

- CI 수정은 ff 만 한다.
  - 안 올린 변경이 있거나 갈라졌으면 MERGE_WAIT `reasonSyncFailed` 로 간다.
- 맞춘 뒤 남의 커밋이 보이면 MERGE_WAIT 로 간다.

사람 피드백은 아래처럼 한다.

- 작업트리가 지금 head 위면 안 올린 변경을 그대로 잇는다.
- 아니면 `known` 을 넘겨 hard 로 맞춘다.
  - `known` 은 지금 head 와 `pushed_shas` 다.
- 원격 머리가 `known` 밖이면 아무것도 건드리지 않고 `foreign` 이다.
  - MERGE_WAIT 「다른 커밋이 PR 에 또 들어옴」으로 간다.
- 버린 변경은 활동 로그와 프롬프트에 남긴다.
- 사람의 피드백은 지금 보이는 head 를 받아들인 것으로 보고 `pushed_shas` 에 더한다.

### 앞 회차가 남긴 변경

앞 회차가 남긴 안 올린 변경이 있으면 회차 전후의 작업트리 diff 를 견준다.

- 이번 회차에 바꾼 것이 없고 `## 반박` 을 적었으면 남은 변경을 「반영」으로 올리지 않는다.
  - MERGE_WAIT 로 간다. 까닭은 `reasonRebuttalLeft` 다.
  - 반박과 남은 파일을 싣는다.
- 반박이 없으면 「이어서 진행」으로 보고 올린다.
  - 프롬프트에 남은 파일을 알린다. 코드는 `leftoverNote` 다.

### 커밋과 푸시

**C7(가)** 의 순서다.

1. `GitRunner.commitFollowUp` 이 같은 브랜치에 커밋을 만든다.
2. `#stillFixing` 으로 다시 읽은 새 객체에 그 SHA 를 `pushed_shas` 에 **먼저** 적는다.
3. `pushFollowUp` 으로 푸시한다. 강제 푸시는 없다.

푸시가 실패하면 커밋을 풀어 변경을 작업트리에 돌려놓는다.
적은 SHA 는 빼지 않는다. 원격이 받았는데 응답만 잃었으면 그 head 를 봇의 것으로 읽어야 한다.
`commitAndPushFollowUp` 은 둘을 잇는 감싸개로 남았다.

### 실행 이름

실행 이름은 활동 로그에 `▶ <이름> 시작` 으로 남는다. 화면 스테퍼가 CI 칸으로 묶는다.

- 「CI 수정 N회차」
- 「리뷰 지적 반영 N회차」
- 「PR 피드백 반영」
- 「PR 검사 반영」

### 실패와 다시 읽기

- 실패해도 실패로 닫지 않고 MERGE_WAIT 로 간다. 까닭은 `wait_reason` 에 적는다.
  - 시간 초과, 오류, 한도
  - 커밋 실패 `reasonCommitFailed`, 푸시 실패 `reasonPushFailed`
- 모든 `await` 뒤에 `#stillFixing` 으로 다시 읽는다.
  - 중단이나 GitHub 쪽 끝맺음이 상태를 가져간다.
  - 자리를 기다리던 수정은 차례가 오면 버린다.

## MERGE_WAIT 의 답

`#mergeWaitReply` 가 MERGE_WAIT 세션에 온 답을 처리한다.

| 답                | 처리                       |
|-------------------|----------------------------|
| 「병합」          | 보여 준 head SHA 로만 병합 |
| 「진행」/「검증」 | 병합이 아니므로 받지 않음  |
| 그 밖의 글        | 피드백으로 PR_FIXING       |

병합, 상태, diff, 중단 답은 칸을 기다리지 않는다.
`submitFor(…, { slot: false })` 로 넣는다.

### 병합

「병합」으로 읽는 글은 `병합`, `머지`, `merge` 다. 목록은 `texts.ts` 의 `MERGE` 다.
**병합은 보여 준 head SHA 로만 한다.**

- 메신저 글 「병합」은 바로 병합하지 않는다.
  - `notifier.sendConfirm` 으로 지금 head 를 실은 확인 카드를 보낸다.
  - 알림함에는 남기지 않는다.
  - 카드의 [병합]이 그 SHA 를 실어 온다.
- 화면은 `POST /api/issues-merge {sessionId, sha}` 를 부른다.
  - 코드: `mergeFromPage`
  - MERGE_WAIT 이고 SHA 가 지금 head 일 때만 병합한다. 아니면 `ok:false` 다.
  - 이 라우트는 `fromPage` 만 받는다.
  - Origin 없는 호출은 200 `{ok:false, result:'병합은 화면의 「병합」 버튼으로만 합니다.'}` 이다.
  - `MAINTAIN_DENIED_APIS` 에도 있다.
- 화면 입력칸의 「병합」은 버튼 안내와 함께 거부한다.
  - 입력칸: `injectReply`

### 진행과 검증

「진행」/「검증」은 병합이 아니다.

- 화면은 `MERGE_WAIT_INPUT_ONLY` 를 돌려준다.
  - 「전달했습니다」가 없어 화면이 오류로 보이고 입력을 남긴다.
- 메신저는 받지 않는다. 값은 `IGNORED` 다.
  - 메신저의 답 꼴과 화면 버튼을 함께 안내한다.
  - 코드: `#refuseInMergeWait`

### 피드백

- 그 밖의 글은 피드백으로 보고 PR_FIXING 으로 간다.
- 사람이 부른 수정이라 `feedbackRounds` 만 올린다. 자동 회차는 세지 않는다.
- 칸을 기다린다.

### diff

- diff 는 범위 diff `origin/<base>...<head>` 다.
  - 코드: `rangeDiff`
  - `diffFor` 가 `{diff, head, missing}` 를 준다.
- PR 단계에서 head 커밋이 기준 clone 에 없을 수 있다.
  - 남의 커밋인 경우다. PR 확인은 GitHub API 만 읽는다.
  - 그러면 `fetchBase(기준 clone, 브랜치)` 로 PR 브랜치를 받아 다시 해 본다.
  - 그래도 없으면 `missing` 이다. 봇의 첫 커밋 diff 로 대신하지 않는다.
- 끝난 세션만 첫 커밋으로 물러선다.

## 사람 병합

`#humanMerge` 가 사람의 병합 요청을 처리한다.

- Claude 를 쓰지 않으므로 사용량 한도와 무관하다.
- 몸통은 자동 병합과 함께 쓰는 `#mergeCore(id, sha, {kind: 'human', from: MERGE_WAIT, method})` 다.
  - 자동 병합은 `.claude/rules/issue-auto-merge.md` 에 있다.

### 순서

1. MERGING 으로 옮긴다.
2. `pickMethod` 로 병합 방식을 고른다.
   - 프로젝트 설정 `mergeMethod` 가 먼저다.
   - 그다음 저장소가 허용하는 것 중 merge, squash, rebase 순이다.
3. 다시 읽어 중단이면 병합 요청을 보내지 않고 닫는다.
4. 시도 SHA, 시각, 종류를 DB 에 남긴다.
   - `merge_attempt_sha`, `merge_attempt_at`, `merge_attempt_kind='human'`
5. 그 SHA 로 `mergePullRequest` 를 부른다.
   - 사이에 들어온 커밋은 GitHub 이 409 로 거부한다.

시도 기록이 있으면 응답을 못 받거나 재시작해도 그 head 로 병합된 것을 보고 `human_button` 으로 적는다.
시도 기록 셋은 `clearAttempt` 하나로 지운다.

### 결과

| 결과                                | 처리                       |
|-------------------------------------|----------------------------|
| 병합 안 됨, 다시 읽으니 병합돼 있음 | 끝맺음                     |
| 409(HEAD_CHANGED)                   | 시도 기록을 지우고 CI_WAIT |
| 응답 모름                           | CI_WAIT, 시도 기록은 남음  |
| 405/422/403                         | MERGE_WAIT                 |
| 예상하지 못한 예외                  | MERGE_WAIT                 |

- 응답 모름은 5xx, 연결 끊김이다.
- 405/422/403 의 까닭은 `reasonMergeFailed`, 예상하지 못한 예외의 까닭은 `reasonMergeError` 다.

결과별 보충이다.

- 다시 읽어 병합돼 있으면 병합 종류를 이렇게 적는다.
  - 병합된 head 가 시도한 SHA 면 `human_button` 이다.
  - 아니면 `#mergeKindOf` 로 정한다.
    그 사이 들어온 커밋째 GitHub 에서 병합된 것을 버튼의 병합으로 적지 않는다.
- CI_WAIT 로 갈 때는 ⚠️ 알림을 보낸다. 다음 확인이 다시 본다.
- 응답 모름은 시도 기록이 남는다.
  - 같은 head 면 CI 가 통과든 실패든 리뷰와 자동 수정 없이 병합 대기로 돌아온다.
  - `.claude/rules/issue-pr-review.md` 의 `#mergeTried` 다.
- 405/422/403 은 GitHub 의 문구를 까닭에 싣는다.
  - 405 면 「병합 방식(설정 -> 대상 프로젝트), 브랜치 보호, 승인 조건을 확인하세요」를 단다.
  - 다른 방식으로 저절로 다시 시도하지 않는다.
- 어떻게 끝나든 중단 표시를 지운다. `#mergeGuarded` 의 finally 다.

## 병합 뒤

`#afterMerge` 가 끝맺는다. 봇, 사람, GitHub 쪽 병합 모두 여기로 온다.

1. 이슈에 「`<기준 브랜치>` 에 병합됨 (#PR, SHA7)」 코멘트를 달고 닫는다.
2. 브랜치를 지운다.
   - `issue_delete_branch` 이고 저장소의 `delete_branch_on_merge` 가 꺼졌을 때만 지운다.
   - 켜졌으면 GitHub 이 지운다.
3. 작업트리를 정리한다.
4. DONE 으로 간다.
   - `merged_at`, `merge_sha`, `merge_kind`

끝맺음의 실패와 재기동은 아래처럼 다룬다.

- 각 바깥 호출의 실패는 ERROR 이벤트만 남기고 DONE 으로 간다.
- 끝맺다가 재기동으로 끊긴 세션도 다시 여기로 온다.
  - 흐름: MERGING, 재기동, 병합 대기, 다음 확인이 다시 여기로
  - 이미 적은 `merge_kind` 와 시각을 둔다. 이슈 코멘트를 다시 달지 않는다.
  - `#mergeKindOf` 도 적힌 판정을 먼저 쓴다. `unexpected` 가 `human_github` 로 덮이지 않게 한다.
- 기준이 개발 브랜치가 아니면 완료 알림에 「개발 브랜치에도 반영이 필요한지」를 단다.
  - 예: hotfix

## GitHub 쪽 끝맺음

`#githubEnded` 는 확인이 GitHub 쪽 병합이나 닫힘을 본 경우를 처리한다.
병합을 보면 `#mergeKindOf` 로 종류를 정한다.

| 경우                                                | 병합 종류                                |
|-----------------------------------------------------|------------------------------------------|
| 시도 기록과 같은 head, `merge_attempt_kind` 가 auto | `auto`                                   |
| 위와 같지만 병합 시각이 시도 뒤 2분보다 늦음        | 그동안 사람이 GitHub 에서 한 병합으로 봄 |
| 시도 기록과 같은 head, human/NULL(옛 행)            | `human_button`                           |
| MERGE_WAIT 였음                                     | `human_github`                           |
| CI_WAIT/PR_FIXING/PR_REVIEWING 이었음               | `unexpected`                             |

- 병합 시각은 GitHub 의 `PullStatus.mergedAt` 이다. 2분은 `AUTO_ATTEMPT_WINDOW_MS` 다.
  - 늦으면 응답을 못 받은 자동 병합이 아니라고 본다(PR #33 리뷰).
- `unexpected` 는 ⚠️ 「예상하지 못한 병합」이다.
  - 자동 병합 모드가 on 이면 그 저장소의 자동 병합을 멈춘다.
  - 자동 병합은 `.claude/rules/issue-auto-merge.md` 에 있다.
- 상태를 동기로 MERGING 으로 바꾼 뒤 끝맺음을 그 세션 줄에 넣는다.
  - 넣을 때 `slot:false` 다.
  - 돌던 작업이 없으면 바로 한다.
  - 칸을 기다리던 피드백 수정 뒤에 밀리지 않는다. 그 수정은 차례가 오면 버린다.
- 병합 없이 닫혔으면 ABORTED 로 간다. 브랜치는 남긴다.

## 중단

중단은 `#requestAbortPr` 가 받고 `#abortPr` 가 한다.

### 순서

1. ABORTED 로 먼저 옮긴다.
2. PR 에 「:robot: 자동 처리 중단 (까닭) - PR, 브랜치는 그대로 둡니다.」 코멘트를 단다.
3. 작업트리만 지운다. 원격에 맞추지 않고, 이슈는 닫지 않는다.
4. 「중단됨 … PR, 브랜치는 남겼습니다: (PR 주소) / 다시 시작: 이슈 …」 글을 낸다.

### 상황별 때

| 상황                       | 중단하는 때                               |
|----------------------------|-------------------------------------------|
| 돌고 있는 작업이 없음      | 줄을 기다리지 않고 바로                   |
| 이 세션의 작업이 돌고 있음 | 표시하고 Claude 를 끝내, 작업이 물러난 뒤 |
| MERGING                    | 표시만 하고, 병합 호출이 끝난 뒤          |
| 푸시 직후                  | `#push` 가 CI_WAIT 로 옮긴 바로 뒤        |

- 돌고 있는 작업이 없는 경우: CI_WAIT, MERGE_WAIT, 자리를 기다리는 피드백
- 작업이 돌고 있으면 `submitFor(#abort, { slot: false })` 로 넣는다.
- 푸시 직후는 PUSHING 과 CI_WAIT 사이다.

MERGING 이면 「병합 호출 중입니다. 호출이 끝나면 병합되지 않았을 때만 중단합니다.」로 답한다.
병합 호출이 끝난 뒤는 아래와 같다.

- 병합됐으면 DONE 이다. 활동 로그에 「중단 요청이 늦어 이미 병합됨」을 남긴다.
- GitHub 이 거부했으면 ABORTED 다.
- 응답을 못 받은 UNKNOWN 이면 다시 읽는다. 「아직 병합 전」이어도 중단을 적용하지 않는다.
  - GitHub 이 늦게 병합을 끝낼 수 있어서다. 시도 기록을 둔다.
- 그 뒤 ⚠️ 알림을 보내고 CI_WAIT 로 간다.
  - 코드: `#abortNotApplied`

## 재촉

병합 대기는 대기마다 재촉하지 않는다. 하루 한 번 묶어서 알린다.

- 코드: `#mergeDigest`
- 대상은 `merge_wait_since` 부터 6시간 넘게 기다린 것이다.
- `ISSUE_WAIT_REMIND_MS=0` 이면 묶음 알림이 없다.
- 알림함 수준은 wait 다.
- `merge_wait_since` 는 병합 대기에 들어갈 때만 적는다.
  - `#toMergeWait` 로 들어갈 때, 남의 커밋으로 다시 들어갈 때다.
  - `updated_at` 은 10분 확인이 바꾼다.
