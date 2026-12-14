---
paths:
  - "server/src/http/system-routes.ts"
  - "server/src/boot/shutdown.ts"
  - "server/release/dev-agent.service"
  - "server/test/system-routes.test.ts"
  - "server/test/shutdown.test.ts"
---

# 재시작과 종료

화면의 「재시작」과 「종료」는 `http/system-routes.ts` 가 처리한다.

## 종료 코드

| 동작   | 종료 코드           | 그다음                                         |
|--------|---------------------|------------------------------------------------|
| 재시작 | 10 (`EXIT_RESTART`) | systemd 의 `Restart=on-failure` 가 다시 띄운다 |
| 종료   | 0                   | 다시 뜨지 않는다                               |

systemd 유닛 파일은 `release/dev-agent.service` 다.

## 재시작을 거부하는 경우

### 감시자가 없을 때

감시자는 systemd 다.
`DEV_AGENT_RUN_MODE=systemd` 일 때만 감시자가 있다고 본다.

`bun run dev` 로 띄웠거나 실행 파일을 직접 띄웠으면 감시자가 없다.

코드: core `platform/run-mode.ts`

### 작업 중인 세션이 있을 때

`force=true` 를 주면 강행한다.

작업 중으로 세는 세션은 작업 줄에서 돌고 있는 것뿐이다.
그래서 쉬고 있는 CI_WAIT, MERGE_WAIT 세션은 재시작을 막지 않는다.

코드: `busySessionIds`

## 재시작 뒤 이슈 세션

**재시작은 이슈 세션이 확인 대기나 CI_WAIT 일 때만 한다.**

확인 대기는 DESIGN_WAIT, REVIEW_WAIT, MERGE_WAIT 다.

다시 뜰 때 `services.start()` 가 세션을 아래처럼 처리한다.

| 재시작한 때의 상태                    | 다시 뜬 뒤                                      |
|---------------------------------------|-------------------------------------------------|
| ANALYZING, FIXING, VERIFYING, PUSHING | FAILED 로 닫는다                                |
| CI_WAIT, MERGE_WAIT                   | 그대로 잇는다                                   |
| PR_REVIEWING                          | CI 표시를 pending 으로 돌리고 CI_WAIT 로 옮긴다 |
| PR_FIXING                             | MERGE_WAIT 로 옮긴다                            |
| MERGING                               | MERGE_WAIT 로 옮긴다                            |

PR 단계는 PR 이 살아 있으므로 실패로 닫지 않는다.

### PR_REVIEWING

읽기 전용이라 남은 변경이 없다.

- 첫 확인이 병합, 닫힘, 남의 커밋 중 하나를 본 뒤에야 다시 리뷰한다.
- 판정을 이미 적은 head 는 다시 리뷰하지 않는다.

### PR_FIXING

올리지 않은 변경 목록을 까닭에 적는다.
작업트리는 지우지 않는다.

코드: `reasonRestart`

### MERGING

까닭을 `REASON_MERGE_UNKNOWN` 으로 적는다.
뜻은 「재시작으로 병합 결과를 모름」이다.

다음 확인이 병합됐는지 본다.
DB 의 병합 시도 기록과 같은 head 로 병합돼 있으면, 시도한 쪽이 병합한 것으로 적는다.

- `merge_attempt_kind` 가 auto 면 자동 병합이다.
- 아니면 사람이 누른 버튼이다.

병합 흐름은 `.claude/rules/issue-pr-automation.md` 에 있다.

### 세션 상태 확인

세션 상태는 `GET http://127.0.0.1:8777/api/issues` 로 확인한다.

## 끝내는 순서

1. 응답을 보내고 0.4초 기다린다.
2. `main` 이 플랫폼 알림 -> 서비스(메신저 수신 루프, 주기 작업) -> 서버 -> DB 순서로 정리한다.
3. 요청한 종료 코드로 끝낸다.

라우트는 `main` 이 넘긴 `exit` 만 부른다.
`exit` 는 `createServices` 밖에서 붙인다.

버튼을 여러 번 눌러도 한 번만 끝낸다.

### 정리가 실패했을 때

**정리가 실패하거나 멈춰도 요청한 코드로 끝낸다.**

- 단계마다 오류를 잡는다.
- 전체 상한은 15초다.
- 종료 API 와 종료 신호가 겹쳐도 한 번만 끝낸다.

이유는 Bun 에 있다.
Bun 은 처리되지 않은 거부가 있으면 코드 1 로 끝난다. 실측이다.
코드 0 인 「종료」가 1 로 끝나면 systemd 가 다시 띄운다.

코드: `boot/shutdown.ts` 의 `makeShutdown`
