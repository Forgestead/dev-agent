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

# 이슈 에이전트: PR 뒤 자동화의 자동 병합

자동 병합은 3.7.0 에서 더했다.
리뷰를 통과한 PR 을 관문으로 평가하고, 모드가 on 이고 모두 통과하면 봇이 병합한다.

## 코드 위치

자동 병합 코드는 네 곳에 있다.

- `issue/merge-gate.ts`: 순수 함수.
  - 위험 경로
  - 범위 모양
  - 관문 판정
  - 까닭
  - 알림 줄
- `agent-service.ts`: 아래 메서드.
  - `#afterReviewPass`
  - `#mergeGate`
  - `#autoMerge`
  - `#mergeCore`
- `issue/automation.ts`: 설정.
- `issue/stats.ts`: 통계.

## 설정

설정은 `bot_setting` 의 키 일곱과 프로젝트 설정의 `autoMergeDeploy` 다.

| 키                        | 값                                         | 기본값      |
|---------------------------|--------------------------------------------|-------------|
| `issue_auto_merge`        | off/observe/on                             | **observe** |
| `issue_merge_daily_cap`   | 0~100                                      | 10          |
| `issue_max_diff_lines`    | 1~20000                                    | 500         |
| `issue_max_diff_files`    | 1~500                                      | 30          |
| `issue_risk_paths`        | 사용자가 **더하는** 위험 경로 줄           | 빈 글       |
| `issue_auto_merge_paused` | 멈춘 저장소 JSON `[{project, at, reason}]` |             |
| `issue_merge_policy_at`   | 정책 시각, 밀리초 글                       |             |

값을 읽는 규칙은 아래와 같다.

- `issue_auto_merge` 에 모르는 글이 있으면 기본값으로 본다.
- `issue_merge_daily_cap` 이 0 이면 관문은 평가하지만 병합하지 않는다.
- 숫자 셋은 하루 상한, 줄 수, 파일 수다. 비었으면 기본값을 쓴다.
  - 손으로 고친 이상한 값이면 가장 엄한 값인 `min` 을 쓴다.
  - 코드: `gateNum`. 출처: PR #33 리뷰.
- 위험 경로의 고정 목록 `RISK_PATHS_BUILTIN` 은 코드에 있고 지울 수 없다.
- `.env` 키는 없다.
- 구성 묶음에 넣지 않는다. 내보내지도, 받지도, 지우지도 않는다.

### 쓰기

`POST /api/issue-automation` 은 `which` 와 `value` 를 받는다.
`which` 마다 받는 값과 잘못된 값의 처리는 아래와 같다.

- `autoMerge`: off/observe/on 을 받는다. 그 밖은 400 이다.
- `mergeDailyCap`, `maxDiffLines`, `maxDiffFiles`: 정수를 받는다.
  - 정수가 아니면 400 이다.
  - 범위 밖이면 저장하지 않고 `ok:false` 다.
- `riskPaths`: 글 전체를 받는다.
  - 빈 글은 사용자 줄이 없다는 뜻이다.
  - 한 줄이라도 받을 수 없으면 아무것도 저장하지 않는다.
    답은 `ok:false` 「위험 경로를 저장하지 않았습니다(n번째 줄): …」 다.
  - 끝에 `/` 가 없는 줄이 있으면 답에 「그 이름의 파일에만 맞습니다」를 붙인다.
- `mergeResume`: `project` 를 준다.
  - 멈춘 저장소가 아니거나 멈춘 목록이 깨졌으면 `ok:false` 다.

프로젝트 설정은 `POST /api/project-settings` 의 `autoMergeDeploy=true|false` 로 쓴다.

- 빈 값은 보내지 않은 것이다. 그 밖의 값은 400 이다.
- 켰을 때만 저장값에 남는다.
- 화면은 체크 상자를 바꿨을 때만 이 값을 싣는다.

### 화면에서만 받기

**두 경로 모두 `fromPage` 만 받는다.**
아니면 200 과 아래 답을 준다.
이 답의 이름은 `AUTO_MERGE_PAGE_ONLY` 다.

```text
{ok:false, result:'자동 병합 설정은 화면에서만 바꿉니다.'}
```

- 형이 틀린 입력의 400 이 이보다 먼저다.
- 프로젝트 설정은 `autoMergeDeploy` 가 실린 요청 전체를 거부한다.
- 브랜치나 검사 명령만 바꾸는 요청은 Origin 없이도 지금처럼 받는다.
- 두 경로는 `MAINTAIN_DENIED_APIS` 에도 든다.
  - 시험: `agent-tools`.

### 조회

`GET /api/issue-automation` 은 아래를 더 준다.

- 모드와 숫자 셋
- `riskPaths`, `riskPathsBuiltin`, `mergePaused`
- `autoMergeNote`

`autoMergeNote` 는 자동 병합이 돌지 않거나 모든 PR 을 보류하는 까닭 한 줄이다.
`automation.ts` 의 `autoMergeNote` 가 만든다.
모드가 off 면 null 이다.
아래 순서로 먼저 걸리는 것을 적는다.

1. `ISSUE_ENABLED`
2. `ISSUE_CREATE_PR`
3. PR 뒤 자동화
4. 리뷰 수준 off
5. 위험 경로 저장값 깨짐
6. 멈춘 목록 깨짐
7. 정책 시각 깨짐
8. on 인데 하루 상한 0

모드가 off 가 아닐 때 PR 뒤 자동화를 끄거나 리뷰 수준을 off 로 저장하면,
답에 「 - 자동 병합 관문도 돌지 않습니다」를 붙인다.

## 정책 시각

정책 시각은 관문을 약하게 만든 마지막 시각이다.
저장 키는 `issue_merge_policy_at` 다.
관문은 `pr_opened_at` 이 이 시각보다 뒤인 세션만 받는다.
그래서 자기 PR 을 위해 설정을 풀어도 그 PR 은 사람에게 간다.

- 적힌 적이 없으면 null 이다. 이때는 걸지 않는다.
- 손으로 고친 이상한 값은 무한대로 본다. 이때는 모두 걸린다.

### 기록과 알림

관문을 약하게 만든 저장마다 `mergePolicyLog` 의 `weakened` 가 `touchPolicy(now)` 를 먼저 쓰고 알린다.
알림은 두 곳으로 간다.

- 알림함: system/warn.
  - 제목은 「자동 병합 설정이 바뀜: 무엇 -> 무엇」.
  - 본문은 「이 시각 전에 PR 을 올린 세션은 자동 병합하지 않고 사람에게 넘깁니다.」.
  - 링크는 `/settings#s=automation` 이다.
    프로젝트 설정이면 `#s=projects&p=…` 다.
- 메신저: `[봇] …`.
  - 시스템 알림 유형이고, 600자다.

글에는 고정 문구와 값만 싣는다.

- 싣는 값: 모드, 수, 저장소, 브랜치 이름.
- 싣지 않는 것: 검사 명령의 글, 토큰, 경로.

### 약하게 만드는 것

아래 변경이 정책 시각을 옮긴다.

- 모드를 on 이 아닌 값에서 on 으로 바꿈.
- 숫자 셋을 올림.
- 사용자 위험 경로 줄이 빠짐.
  - 받을 수 없던 저장값을 고친 것도 든다.
  - 코드: `setRiskPaths` 의 `removed`, `repaired`.
- `mergeResume`.
- 프로젝트 설정의 일부 변경. 아래 「프로젝트 설정 변경」에 적었다.
- 리뷰 수준을 medium 에서 low 로, off 에서 low/medium 으로 바꿈. 아래 「리뷰 수준」에 적었다.
- PR 리뷰 모델/노력의 실효값이 약해짐. 아래 「리뷰 모델과 노력」에 적었다.
- PR 리뷰 규칙이 하나라도 그대로 남지 않음. 아래 「리뷰 규칙」에 적었다.

끄는 쪽은 시각을 옮기지 않는다.
모드 내림, 숫자 내림, `autoMergeDeploy` 끔이 여기에 든다.

### 프로젝트 설정 변경

프로젝트 설정에서는 아래 변경이 관문을 약하게 만든다.
코드: `projects.ts` 의 `projectPolicyChanges`.

- 개발/배포 브랜치 변경.
- **검사 명령 정함/바꿈/지움.**
  검사 명령은 CI 없는 PR 의 「검사 명령 통과」를 만든다. 계획에 없던 것이다.
- `autoMergeDeploy` 켬.

어디서 저장하든 `IssueProjects.setOnPolicyChange` 가 부른다.
저장하는 곳은 아래 둘이다.

- 화면 API. Origin 없는 요청도 든다.
- 구성 묶음 가져오기. 알림 머리는 「구성 묶음 가져오기 - 」다.

프로젝트를 더할 때의 개발 브랜치 자동 감지는 시각만 옮기고 알리지 않는다.

### 리뷰 수준

리뷰 수준을 medium 에서 low 로, off 에서 low/medium 으로 바꾸면 약해진다.
쓰기 요청은 `which=reviewLevel` 이다.

- off 에서 올리면 off 동안 CI 를 기다리던 세션도 관문을 받게 된다.
- medium -> off -> low 로 나눠 바꿔도 오른다.
  - 출처: PR #33 리뷰.
- off 로 내리는 것은 관문이 돌지 않아 약해지지 않는다.

### 리뷰 모델과 노력

PR 리뷰 모델/노력의 실효값이 약해지면 걸린다.
코드: `AgentSettings.setOnReviewWeakened`, `reviewWeakened`.

- 모델 급이 내려가면 약해진다. 급은 fable/opus > sonnet > haiku 다.
- 목록에 없는 모델로 바뀌어도 약해진다.
- 노력이 낮아지면 약해진다.
- 리뷰 칸을 정하지 않았으면 테스트 모델을 따른다. 그래서 테스트 모델을 바꿔도 걸린다.
- 화면 저장과 구성 묶음 가져오기에서 걸린다.
- 알림 링크는 `#s=agent` 다.

### 리뷰 규칙

PR 리뷰 규칙이 하나라도 그대로 남지 않으면 걸린다.
코드: `SkillService.setOnReviewRulesChange`.

- 규칙은 `SkillService.reviewRules()` 에 싣던 절이다. 절은 `## 이름` 과 본문이다.
- 고침, 끔, 지움, 단계 뺌이 걸린다.
- 새 규칙이 상한 6,000자를 채워 앞의 규칙을 밀어내도 걸린다.
- 규칙을 새로 더하기만 한 것은 걸리지 않는다.
- 화면 저장/삭제와 구성 묶음 가져오기에서 걸린다.
- 알림 링크는 `#s=skills` 다.

## 관문을 여는 때

관문은 리뷰 통과 가지 한 곳에서만 연다.
코드: `#prReview` -> `#afterReviewPass`.

| 경우              | 처리                  | 까닭                    |
|-------------------|-----------------------|-------------------------|
| PR 뒤 자동화 꺼짐 | 평가 없이 병합 대기   | `REASON_AUTOMATION_OFF` |
| 모드 off          | 평가 없이 병합 대기   | `REASON_REVIEW_PASSED`  |
| 그 밖의 길        | 관문을 다시 열지 않음 |                         |

「PR 뒤 자동화 꺼짐」은 설정이나 세션에서 꺼진 것이다.
코드: `#gateSkipped`.

그 밖의 길은 이렇다.

- 이미 리뷰한 head 로 돌아옴.
- 늦은 통과.
- 병합 대기를 거침.
- 병합을 시도함.

이때는 `#reviewedReason` 이 적힌 `merge_gate` 로 까닭만 다시 만든다.
기록이 없으면 「관문 평가 없음」으로 보류한다.

### 관문의 예외

관문 전체를 감싸 예외를 잡는다.
PR 상태를 읽지 못한 것도 예외에 든다.
예외는 「관문 평가 오류」로 보류한다.

- on 은 `reasonGateHeld`, observe 는 `reasonObserveHold` 로 적는다.
- 「리뷰가 온전히 돌지 않음」으로 적지 않는다.
- 이때는 `merge_gate` 를 쓰지 않는다.

## 관문 순서

`#mergeGate` 는 세 단계로 돈다.

### 1단계: 느린 것 읽기

느린 것을 먼저 읽는다.

- 범위 모양: `GitRunner.rangeShape(dir, mb)`.
- 개발/배포 브랜치: `IssueProjects.branchBasis`.
- 이슈: `github.issue`.
- 병합 방식: `mergeOptions` + `pickMethod`.

범위 모양은 리뷰 전 확인이 고정한 merge-base 로 아래를 읽는다.

- `--raw -z --no-renames`
- `--numstat -z`
- diff 바이트 수

2MB 에서 끊고 null 을 준다. 이 한도는 `RANGE_BYTES_MAX` 다.
`IssueProjects.branchBasis` 는 `{dev, devSaved, deploy, deployGuessed}` 를 준다.

- 읽기 실패는 그 항목의 걸림이다. 오류 종류 이름만 남긴다.
- await 뒤마다 `#stillGating` 으로 리뷰 중이고 같은 head 인지 본다.
  아니면 아무것도 쓰지 않고 물러난다.

### 2단계: `pullStatus` 읽기

**맨 마지막에 `pullStatus` 를 읽는다.**

- mergeState 가 UNKNOWN 이면 10초 뒤 다시 읽는다. 두 번까지 한다.
  - 10초는 `GATE_UNKNOWN_WAIT_MS` 다.
- 판정은 마지막 응답 하나로 한다.
- 기다림은 `#gateWaits` 의 AbortController 다. 중단이나 `#killReview` 가 깨운다.
- `sleep` 은 의존으로 받는 core `platform/sleep.ts` 다. 보통 타이머이고, 끊기면 조용히 풀린다.

### 3단계: 판정과 쓰기

await 없는 한 구간에서 판정하고 쓴다.

- 다시 읽어 리뷰 중이고 같은 head 인지 본다.
- 응답이 이미 병합/닫힘이면 `#githubEnded` 로 간다.
  PR_REVIEWING 에서 본 병합은 `unexpected` 다.
- `#gateSkipped` 를 한 번 더 본다.
- 동기 항목을 여기서 읽어 `judgeGate` 를 부른다.
  - 동기 항목: 모드, `merge_manual`, 병합 시도, 정책 시각, 멈춤, 하루 수.
- `merge_gate` 와 전이를 함께 쓴다.
- on 이고 모두 통과면 시도 기록을 적고 MERGING 으로 옮긴다.
  그다음 `#autoMerge` 를 부른다.
  - 시도 기록: `merge_attempt_sha`, `_at`, `_kind='auto'`.
- 아니면 `#toMergeWait(gateWaitReason(…))` 로 간다.

병합 요청에는 관문이 본 head SHA 를 보낸다.
그 사이에 든 커밋은 GitHub 이 409 로 거부한다.

## 관문 항목

`judgeGate` 는 앞에서 걸려도 일곱 항목을 모두 본다. 관찰 통계가 항목별로 세기 때문이다.
detail 에는 고정 문구와 아래 값만 싣는다.

- 브랜치
- 수
- SHA 7자
- 체크 이름
- 경로, 앞 다섯

| 번호 | key      | 이름               |
|-----:|----------|--------------------|
|    1 | `target` | 「자동 병합 대상」 |
|    2 | `same`   | 「같은 변경」      |
|    3 | `ci`     | 「CI 통과」        |
|    4 | `review` | 「리뷰 통과」      |
|    5 | `risk`   | 「위험 규칙」      |
|    6 | `state`  | 「병합 가능 상태」 |
|    7 | `brake`  | 「브레이크」       |

### ① `target` 「자동 병합 대상」

아래를 모두 만족해야 통과한다.

- 아래 셋이 같다.
  - PR 의 base. 코드: `PullStatus.baseRef`.
  - 세션 `base_branch`.
  - 지금의 개발 브랜치.
- `autoMergeDeploy` 가 꺼졌으면 개발 브랜치가 프로젝트 설정에 **저장돼 있고** 배포 브랜치와 다르다.
  - 추측이나 기본 브랜치면 「개발 브랜치를 프로젝트 설정에 정하세요」로 걸린다.
- 아직 대상 프로젝트다. 코드: `targetProject`.
  - 대상에서 뺀 저장소의 진행 중인 PR 은 걸린다.
  - 출처: PR #33 리뷰.
- hotfix 가 아니다.
- `merge_manual` 이 아니다. 「병합 대기를 거친 세션」이라는 뜻이다.
- `#mergeTried` 가 아니다.
- 이슈가 열려 있다. 읽지 못하면 걸린다. 라벨은 보지 않는다.
- `pr_opened_at` 이 있고 정책 시각보다 뒤다.

### ② `same` 「같은 변경」

- head 가 `pushed_shas` 에 있다.
- `ci_detail.headSha` 가 head 이고 `ci_state` 가 success/local_success 다.
- 이 head 의 리뷰 행이 pass 다.
- 응답이 OPEN 이고 병합되지 않았다.
- 응답의 head 가 head 와 같다.

### ③ `ci` 「CI 통과」

- `checksError` 면 걸린다.
- 필수 체크로 본 `rollupVerdict` 가 success 다.
  - 필수 체크는 `ci_detail.presence` 다.
- 체크가 하나도 없으면 `ci_state` 가 local_success 일 때만 통과한다.
  - 검사 명령 통과 뒤 체크가 생겨 도는 중이면 걸린다.

### ④ `review` 「리뷰 통과」

- pass 다.
- `engine === 'code-review'` 다.
  - 내장 리뷰어의 통과는 걸린다. 관찰 통계로 본 뒤 푼다.
  - 켬에는 준 범위만 읽는 low 를 권한다.
- `denials === 0` 이다.
  - 권한 거부만 본다.
  - 돌았다가 실패한 명령은 보지 않는다. 이 명령은 `toolErrors` 다.
  - 버전: 3.7.1.
- low 면 범위에 시험 파일이 없다.

실제 GitHub 실측(2026-12-07)에서 본 일은 아래와 같다.
개발 브랜치 `develop` 로 가는 PR 에서 medium `/code-review` 가 `git diff origin/HEAD...HEAD` 만 읽었다.
이 diff 는 기본 브랜치 `main` 기준이다. 범위 diff 는 읽지 않았다.
그래서 내장 리뷰어로 넘어갔고 관문은 보류했다.

### ⑤ `risk` 「위험 규칙」

아래 중 하나라도 있으면 걸린다.

- 이진 파일.
- 서브모듈(gitlink).
- 심볼릭 링크.
- 모드 변경. 새 실행 파일도 든다.
- 줄 수 > `maxDiffLines`.
- 파일 수 > `maxDiffFiles`.
- diff 바이트 > `maxDiffLines × 200`, 또는 2MB 넘침.
  - 200 은 `BYTES_PER_LINE` 이다.
  - 한 줄짜리 큰 파일을 잡으려는 것이다.
- 위험 경로 규칙을 읽지 못함.
- 위험 경로에 맞는 파일.

### ⑥ `state` 「병합 가능 상태」

- `mergeStateStatus` 가 CLEAN/HAS_HOOKS 일 때만 통과한다.
  - 코드: `MERGEABLE_STATES`.
- BEHIND/BLOCKED/DIRTY/UNSTABLE/UNKNOWN/null 은 걸린다.
- BEHIND 따라잡기와 DIRTY 충돌 해결은 4b 에서 한다.
  - 버전: 3.8.0.

### ⑦ `brake` 「브레이크」

- 멈춘 목록이 깨졌거나 이 저장소가 멈췄으면 걸린다.
- 오늘 자동 병합 수가 하루 상한 이상이면 걸린다.

오늘 자동 병합 수는 아래 둘을 더한 것이다.
코드: `#todayAutoMerges`.

- 이 PC 시간대의 자정 뒤 `merge_kind='auto'` 로 DONE 된 세션.
- 결과를 아직 모르는 다른 세션의 자동 병합 시도.
  - 시도 종류 auto 로 MERGING 인 세션.
  - 오늘 시도해 응답을 받지 못하고(UNKNOWN) 시도 기록을 남긴 채 PR 단계에 있는 세션.
    GitHub 이 늦게 병합할 수 있기 때문이다.

## 위험 경로

위험 경로 줄은 `normalizeRiskPattern` 으로 읽는다.
저장 때와 판정 때 같은 함수를 쓴다.

### 줄 읽는 법

- 줄마다 앞뒤 공백을 뗀다. 빈 줄과 `#` 줄은 무시한다.
- `/` 로 시작하면 저장소 루트 기준이다. 앞 `/` 를 뗀다.
- `/` 로 시작하지 않으면 `**/` 를 붙인다.
- 끝이 `/` 면 `**` 를 붙여 폴더째 맞춘다.
- 소문자로 견준다.
- `*` 는 점 파일에도 맞는다.
- 끝에 `/` 가 없는 이름은 그 이름의 **파일**에만 맞는다.

### 거부하는 줄

아래 줄이 있으면 저장하지 않고 줄 번호를 알린다.

- `!` 로 시작하는 줄. 빼기는 없고 더하기만 있다.
- `?`, `+`, `\`.
- `{}`, `[]`.
- 빈 조각, `.` 조각, `..` 조각.
- 조각을 통째로 차지하지 않는 `**`.
- 200자 초과. 한도는 `RISK_PATTERN_MAX_CHARS` 다.
- 100줄 초과. 한도는 `RISK_LINES_MAX` 다.

옛 값이나 손으로 고친 값처럼, 저장된 줄이 규칙에 맞지 않을 수 있다.
그러면 관문은 그 항목을 걸림으로 본다.
한 줄만 빼고 보면 그 줄이 지키던 경로가 조용히 빠지기 때문이다.

### 고정 목록

- DB: 마이그레이션, `*.sql`, `db/schema*`.
- CI 와 훅.
- 빌드/작업 실행기.
- 시험 실행기, 번들러, 린트 설정.
  - `vite.config*` 도 든다. Vitest 가 그 안의 `test` 블록을 읽는다.
  - 출처: PR #33 리뷰.
- 여러 생태계의 의존성과 lock.
- 에이전트 지침: `CLAUDE.md`, `AGENTS.md`, `.claude/**`.
- 비밀과 키: `.env*`, `*.pem` 등.
- 배포 설정: Dockerfile, compose, tf, k8s, helm 등.

`scripts/**` 는 넣지 않았다. 걸리는 PR 이 너무 많다.

## 까닭

까닭 글은 `texts.ts` 에 있다.
첫 줄에 항목 이름이나 detail 을 넣지 않는다.

### 관문 판정의 까닭

- observe 통과: `REASON_OBSERVE_WOULD_MERGE`
  「CI, 리뷰 통과 - 관찰 모드: 자동이었다면 병합, 사람 확인」
- observe 걸림: `reasonObserveHold(이름들)`
  「… 관찰 모드: 자동이었다면 보류(…), 사람 확인」
- on 걸림: `reasonGateHeld(이름들)`, 이름은 다섯까지
  「CI, 리뷰 통과 - 자동 병합 보류(…), 사람 확인」

### 시도와 관련된 까닭

- 자동 병합을 시도한 커밋: `REASON_AUTO_TRIED_PASSED`
  「CI 통과 - 자동 병합을 시도한 커밋이라 다시 하지 않음, 사람 확인」
  - 검사 명령 쪽은 `REASON_LOCAL_…` 다.
  - 시도 기록이 지금 head 일 때만 `#reviewedReason` 이 적는다.
- 켬인데 관문을 모두 지난 기록으로 까닭을 다시 만들 때: `gateWaitReason` 이
  「자동 병합 보류(관문은 지났으나 병합하지 않음)」로 적는다.
  - 요청 직전 설정 철회나 GitHub 거부로 시도 기록이 지워진 경우다.
  - 「시도했다」고 적지 않는다.
  - 출처: PR #33 리뷰.

### 통과 계열과 병합 대기 알림

위의 까닭은 모두 통과 계열이다.
그래서 병합 대기 중의 늦은 CI 실패를 다시 알린다.
코드: `isPassedReason` 의 `PASSED_PREFIXES`.

병합 대기 알림은 둘째 줄부터 관문 줄을 싣는다.
코드: `#announceMergeWait`, `gateLines`.

- 통과 계열 까닭이고, 관문의 head 가 지금 head 일 때만 싣는다.
- 예: 「자동 병합 관문(관찰 모드): 자동이었다면 보류」 + 「,  위험 규칙 - 위험 경로: package.json」.

## 병합 몸통

`#mergeCore` 는 자동 병합과 사람 병합이 함께 쓴다.

1. 사람 병합인데, 응답을 못 받은 자동 병합의 시도 기록(auto)이 남아 있으면 먼저 PR 을 한 번 읽는다.
   - 이미 병합돼 있으면 요청을 보내지 않고 그 병합으로 끝맺는다.
   - 코드: `#mergeKindOf`.
   - 이유: 시도 기록을 사람 것으로 덮은 뒤 405 를 받으면,
     자동 병합이 사람의 버튼으로 적히고 하루 상한에서 빠졌다.
   - 출처: PR #33 리뷰.
2. 다시 읽어 중단이면 보내지 않고 `#abortPr` 로 간다.
3. 자동이면 요청 바로 앞에서 모드 on, PR 뒤 자동화, 멈춤을 한 번 더 본다.
   - 코드: `#autoMergeWithdrawn`.
   - 바뀌었으면 시도 기록을 지우고 `reasonGateHeld(['설정이 바뀜'])` 로 보류한다.
4. `mergePullRequest(sha, method)` 를 부른다.
5. 병합됐으면 `#afterMerge(kind 'auto')` 로 간다.

실패하면 PR 을 다시 읽는다.
병합돼 있으면 `#mergeKindOf` 로 종류를 정한다.

- 시도한 head 면 auto 다.
- 아니면 출발이 PR_REVIEWING 이라 `unexpected` 다.

### 자동 병합의 실패

**자동 병합의 실패는 늘 사람에게 간다.**
사람 병합의 409/응답 모름처럼 CI_WAIT 로 돌리지 않는다.
계획과 다르게 정한 것이다.

| 결과           | 시도 기록 | 까닭                        |
|----------------|-----------|-----------------------------|
| 응답 모름      | 둔다      | `REASON_AUTO_MERGE_UNKNOWN` |
| 409            | 지운다    | `REASON_AUTO_MERGE_HEAD`    |
| 405/422/403 등 | 지운다    | `reasonAutoMergeFailed`     |

결과마다 까닭 글은 아래와 같다.

- 응답 모름은 MERGE_WAIT 로 간다. 까닭은 「자동 병합의 결과를 모름 - 사람 확인」이다.
  - 다음 확인이 그 head 로 병합된 것을 보면 `auto` 로 적는다.
- 409 의 까닭은 「자동 병합 직전에 PR 이 바뀜 - 사람 확인」이다.
- 405/422/403 등의 까닭은 「자동 병합을 GitHub 이 거부함(상태: 문구) - 사람 확인」이다.
  - 405 면 「(병합 방식, 브랜치 보호, 승인 조건)」을 붙인다.

`#autoMerge` 는 예상하지 못한 예외를 MERGE_WAIT 로 보낸다.

- 까닭은 `reasonAutoMergeError` 다.
  「자동 병합 처리 중 오류: … - 사람 확인(병합됐는지는 다음 확인이 봅니다)」
- 시도 기록은 둔다.
- 중단 표시는 finally 에서 지운다. MERGING 에 갇히지 않게 하려는 것이다.

### 그 밖

- 완료 알림은 「완료 <대상> 자동 병합 -> <기준> (sha7)」 하나다. 시작 알림은 없다.
- Claude 를 쓰지 않으니 사용량 한도와 무관하다.
- 재기동 때의 MERGING 은 사람 병합과 같이 `REASON_MERGE_UNKNOWN` 으로 병합 대기에 둔다.
  - 끝맺음의 종류는 시도 종류가 정한다.
  - 재시작 처리는 `.claude/rules/restart.md` 에 있다.

## 예상하지 못한 병합의 멈춤

`#afterMerge` 가 `merge_kind` 를 처음 `unexpected` 로 적는 자리 한 곳에서 처리한다.
코드: `#pauseAfterUnexpected`.

모드가 on 이면:

- 그 저장소를 `issue_auto_merge_paused` 에 넣는다.
  - 코드: `pauseMerge`.
  - 같은 저장소는 한 항목이다. 코드: `sameProject`.
  - 목록이 깨져 있으면 덮어쓰지 않는다. 덮어쓰면 깨진 동안의 모두 보류가 풀린다.
- 알림 끝에 아래 글을 단다.
  「⚠️ 이 저장소의 자동 병합을 멈췄습니다 - 사람이 직접 병합했다면 설정 -> 이슈 자동화에서 다시 켜면 됩니다.」

off/observe 는 경고만 하고 멈추지 않는다.
계획 9-5 가 3-5 를 고쳤다.

- 끝맺음 재진입은 다시 걸지 않는다.
- 푸는 것은 화면의 「다시 켜기」다. 코드: `mergeResume`.
  - 정책 시각을 옮기므로, 그 전에 PR 을 올린 세션은 사람에게 간다.

## 통계

`GET /api/issue-automation/stats?days=` 가 준다.
코드는 `issue/stats.ts` 의 `automationStats` 이고, 읽기만 한다.

- `days` 는 1~365 다. 숫자가 아니면 30 이다.
- 대상은 `pr_opened_at` 이 기간 안인 PR 뒤 자동화 세션 최근 500행이다.

| 필드      | 내용                                      |
|-----------|-------------------------------------------|
| `prs`     | 세션의 PR                                 |
| `merged`  | auto/humanButton/humanGithub/unexpected   |
| `observe` | 관찰 모드 평가(아래)                      |
| `reviews` | 그 세션들의 `pr_review`(아래)             |
| `waiting` | 지금 MERGE_WAIT 인 세션의 까닭 묶음(아래) |

`observe`:

- 최상위 평가의 mode 가 observe 인 세션만 센다.
- `merge_gate.first` 가 있으면 그것으로, 없으면 지금 평가로 센다.
- `wouldMerge`.
- `humanMerged`: `wouldMerge` 중 사람이 병합한 수.
  - 사람 병합은 human_button/human_github/unexpected 다.
- `wouldHold`.
- `held` 는 걸린 항목 key 별로 센다.

`reviews` 는 그 세션들의 `pr_review` 에서 아래를 준다.

- 회차
- 범위 안 important
- 그 밖
- 고침
- 반박

`waiting`:

- 기간과 무관하게 **지금** MERGE_WAIT 인 세션 전부를 본다.
- 까닭을 첫 구절로 묶어 상위 10 을 준다.
- 괄호를 벗기고 첫 「 - 」/「:」/「(」에서 자른다. 숫자는 N 으로 바꾼다.
- 첫 구절이 「…통과」면 둘째 구절의 쉼표 앞까지 남긴다.
  - 「CI, 리뷰 통과 - 자동 병합 꺼짐 / 관찰 모드: 자동이었다면 병합, 보류 / 자동 병합 보류」가
    한 묶음이 되지 않게 하려는 것이다.

## 열

마이그레이션 `0004_auto_merge` 가 더한 열이다.

| 열                                 | 내용                                        |
|------------------------------------|---------------------------------------------|
| `issue_session.merge_gate`         | 관문 평가 JSON `MergeGateView`              |
| `issue_session.merge_attempt_kind` | auto/human. NULL 은 옛 행이고 사람으로 본다 |
| `issue_session.pr_opened_at`       | PR 을 올린 시각                             |
| `pr_review.denials`                | 거부 수. 관문 항목 ④, 남는 위험 ⑪           |

`MergeGateView` 의 모양은 아래와 같다.

```text
{headSha, mode, wouldMerge, items[{key, name, ok, detail}], at, first?}
```

- `first` 는 다시 평가했을 때만 붙는다.
- `first` 는 앞 평가의 `first` 에서 `{headSha, wouldMerge, at}` 를 잇는다.
  - 앞 평가에 `first` 가 없으면 앞 평가 자신에서 잇는다.
- 읽기는 `parseMergeGate` 가 한다.

그 밖:

- 끝난 세션을 다시 시작하면 세션의 세 열을 비운다. 코드: `restartIfFinished`.
- 목록(overview)의 가벼운 보기는 `mergeGate` 를 null 로 준다.
  - 코드: `recentLight`.
  - 관문은 세션 상세에만 있다. 홈 카드에는 관문이 없다.

## C7(가)

C7(가)는 `.claude/rules/issue-pr-automation.md` 의 PR_FIXING/head 비교에 적었다.
관문의 「같은 변경」이 `pushed_shas` 를 믿는다.
그래서 봇의 커밋을 푸시 **전에** 적는다.

## 남는 위험

### ① 리뷰 주입

- diff 나 파일 안의 글로 리뷰어를 속이면 on 에서는 그대로 병합된다. 관문은 리뷰의 판정을 믿는다.
- 그래서 on 은 관찰 통계를 본 뒤에 켠다.
- 모드는 설치 전체에 하나다.
  - 저장소별로 좁히는 길은 「자동 병합 대상」 항목뿐이다. 개발 브랜치를 정한 저장소만 대상이 된다.
- 실제 GitHub 에서 본 것: 보호 규칙 없는 시험 저장소의 관찰, 켬, 예상하지 못한 병합의 멈춤.
  - 2026-12-07 실측이다. `.claude/rules/issue-agent.md` 의 「실제 GitHub 실측」에 있다.
- 아직 보지 않은 것: 병합 응답(405/409/422), BLOCKED, BEHIND.
  - `issue:smoke --auto` 는 가짜 GitHub 이다.
- C7 은 가짜 git 으로만 시험했다.

### ② CLEAN 의 뜻

`CLEAN` 은 GitHub 이 합칠 수 있다는 뜻이다.
지금의 기준 브랜치와 합친 코드로 CI 가 돌았다는 뜻이 아니다.

### ③ 스크립트

검사 명령이나 워크플로가 부르는 스크립트는 위험 경로로 다 잡지 못한다.
`scripts/**` 등이 그렇다.

### ④ 이슈 라벨

이슈 라벨은 보지 않는다. 라벨을 떼도 열린 이슈면 대상이다.

### ⑤ 정책 시각이 보지 않는 변경

- `.env` 의 `ISSUE_VERIFY_COMMANDS`. 재시작으로 바뀐다.
  - 그 전에 올린 PR 도 새 설정으로 관문을 지난다.
- 프로젝트를 더할 때의 개발 브랜치 자동 감지는 시각을 옮기고, 알리지 않는다.
  - 그래서 다른 저장소의 그 전 PR 까지 보류된다. 정책 시각이 설치에 하나라서다.
  - 보류 쪽으로만 틀린다.
- PR 뒤 자동화, 리뷰 수준, CI, 리뷰 상한 쓰기는 `fromPage` 를 보지 않는다.
  - 3.6.x 그대로다.

### ⑥ `autoMergeDeploy` 켬

`autoMergeDeploy` 를 켜면 개발 브랜치를 정했는지도 보지 않는다. 이 값은 `devSaved` 다.
그래서 개발 브랜치를 정하지 않은 저장소는 기본 브랜치로 올린 PR 이 자동 병합된다.
기본 브랜치는 배포 브랜치일 수 있다. 화면 안내가 이를 알린다.

### ⑦ 깨진 멈춘 목록

멈춘 목록이 깨지면 화면에서 고칠 수 없다.
멈춘 목록은 `issue_auto_merge_paused` 다.

- `mergeResume` 이 덮어쓰지 않는다.
- `bot_setting` 을 손으로 고치거나 지운다.
- 그동안 관문은 모든 PR 을 보류한다.

### ⑧ 하루 수 질의

하루 수는 평가마다 DONE/PR 단계 세션 전부를 읽는다.
코드: `findInStates`.
세션이 많아지면 전용 질의가 필요하다.

### ⑨ 통계의 알려진 차이

- `first` 에 항목이 없다. 그래서 `held` 는 첫 평가가 곧 지금 평가인 세션만 센다.
- 관찰 수는 최상위 mode 가 observe 인 세션만 센다. 나중에 on 으로 다시 평가된 세션은 빠진다.
- 관문 평가 오류는 `merge_gate` 가 없어 빠진다.
- 자동 병합이 결과를 모른 채 끝난 head 를 사람이 시도 뒤 2분 안에 GitHub 에서 병합하면 `auto` 로 적힌다.
  - 2분 뒤면 `human_github` 다.
  - 이 PC 와 GitHub 의 시계가 2분 넘게 어긋나면 이 갈림이 틀린다.
- 끝난 세션을 다시 시작하면 그 세션의 병합 기록이 통계와 오늘 수에서 빠진다.

### ⑩ 「화면에서만」은 보안 경계가 아님

- 「화면에서만」은 Origin 머리글로 가리는 것이다. 코드: `fromPage`.
  - 같은 PC 의 프로그램은 머리글을 꾸밀 수 있다.
- 세션의 `curl` 을 막는 금지 목록도 명령 글자를 맞추는 것이다.
  - 금지 목록: `MAINTAIN_DENIED_APIS`/curl 금지.
  - `.claude/rules/maintain.md` 에 있다.

### ⑪ `denials` 의 도구 오류

리뷰 행의 `denials` 는 권한 거부와 **도구 오류**를 함께 센다.
`ReportFindings` 거부만 뺀다.
코드: `review-detect.ts` 의 `countDenials`.

- 실측: `engine:smoke review`, 2026-12-07.
  - low `/code-review` 가 시험 파일을 빼려고 pathspec `':!__tests__'` 를 썼다.
  - 이것이 git 에서 실패한 뒤 다른 꼴로 diff 를 다시 읽어도 1 이 되어 리뷰 항목이 걸렸다.
- 병합 쪽이 아니라 보류 쪽 흔들림이라 그대로 둔다.
- 관찰 통계의 `review` 보류 수로 얼마나 잦은지 본 뒤, 권한 거부만 세도록 좁힐지 정한다.

### ⑫ 기준 브랜치 되감기

관문은 리뷰 전 확인이 고정한 merge-base 로 위험과 크기를 본다.
그 뒤 기준 브랜치가 강제 푸시로 되감기면, GitHub 의 병합에는 관문이 보지 않은 커밋이 함께 들어간다.
드물다. 출처는 PR #33 리뷰다.

### ⑬ 시험 경로

「시험 경로」는 관문의 리뷰 항목과 low 에서 medium 올리기가 쓴다.
코드: `isTestPath`.

- `/code-review` low 가 실제로 빼는 목록을 몰라 넓게 잡았다.
  - `__mocks__`, `__snapshots__`, `*.snap` 까지 든다.
- 그래도 low 가 빼는 파일이 목록 밖이면 관문은 low 가 그 파일을 읽었다고 본다.
