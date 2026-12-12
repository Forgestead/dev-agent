---
paths:
  - "server/src/notify/**"
  - "server/src/usage/**"
  - "server/src/http/notification-routes.ts"
  - "server/src/http/usage-routes.ts"
  - "server/src/http/platform-routes.ts"
  - "server/test/notifications.test.ts"
  - "server/test/usage*.test.ts"
  - "server/test/platform-routes.test.ts"
---

# 알림함, 사용량, 연동 카드

이 문서는 알림함, 메신저 알림 끄기, 연동 카드, 사용량을 다룬다.
코드는 아래에 있다.

- `notify/`
- `usage/`
- `http/notification-routes.ts`
- `usage-routes.ts`
- `platform-routes.ts`

## 알림함

**알림함의 방향: 메신저는 활용하되 의존하지 않는다.**

- 사용자가 알아야 할 일은 메신저 전송과 별개로 알림함에 남긴다.
- 남기는 함수는 `notify/notifications.ts` 의 `Notifications.add(kind, level, title, body, link)` 다.
- 실패해도 예외를 던지지 않는다.
- **새 기능이 자기방으로만 알리게 만들지 말 것.**

### 기록 지점

알림함에 남기는 곳은 아래와 같다.

- 이슈 안내문: `issue/notifier.ts` 에서 `addIssue` 를 부른다. 아래 "이슈 안내문" 절을 본다.
- 질의 끝: `research/service.ts`. 자기방 알림 여부와 무관하게 남긴다.
- 작업 공간/플랫폼 관리의 끝/확인 대기
- 루틴 접수 실패
- 시작/오류: `ops/alerts.ts` 의 `AlertService`
- 메신저 수신 루프 멈춤

### 이슈 안내문

- 첫 줄이 제목이다.
- 수준은 `issueLevel` 의 문구 규칙으로 정한다.
- 링크는 `issueLink` 가 `/agent#ref=<owner/repo#번호>` 로 만든다.
- 옛 기록의 `/agent.html#ref=…` 는 서버가 `/agent#ref=…` 로 넘긴다.
- 에이전트 화면이 링크를 세션으로 푼다. 코드는 `agent/view.ts` 의 `hashSession` 이다.

### 조회와 보관

- 알림함 조회는 메모리 목록을 그대로 준다. API 는 `/api/notifications` 다.
  - 메모리 목록은 최근 60건이다.
  - 알림을 추가할 때만 다시 읽는다.
- DB 에는 200건까지 남긴다. 코드는 `KEEP` 이다.
- 읽음은 서버가 모른다. 화면 쪽은 `.claude/rules/web.md` 의 알림함 항목에 있다.

## 메신저 알림 유형별 끄기

**메신저 알림 유형별 끄기**는 자기방 알림을 유형마다 끄는 기능이다.
대상은 플랫폼이 스스로 자기방에 보내는 알림이다.

보내는 방법은 둘 중 하나다.

- `messenger/messenger-service.ts` 의 `NOTICES` 유형을 달아 `notifySelf(kind, text)` 로 보낸다.
  유형은 issue/research/workspace/system 이다.
- 전송 전에 `notifyOn(kind)` 를 확인한다.

관련 위치:

| 무엇      | 어디                               |
|-----------|------------------------------------|
| 채널      | `command/channels.ts`              |
| 꺼짐 목록 | `bot_setting.messenger_notify_off` |
| 화면      | 메신저 탭 "메신저 알림" 카드       |
| API       | `/api/messenger-notify`            |

- 기본은 전부 켜짐이다.
- 꺼도 내용은 알림함에 남는다.
- 예전 설치에 저장된 `summary`, `mention` 꺼짐 값은 읽을 때 무시한다.

**새 자기방 알림을 `sendToSelf` 로 직접 보내지 말 것.** 사용자가 끌 수 없게 된다.

예외는 사용자가 메신저에서 친 명령의 답이다.

- 명령은 `이슈 …`, `질문 …`, `작업 …` 이다.
- 이 답은 알림이 아니므로 `sendToSelf` 그대로 보낸다. 항상 전송한다.

## 연동 카드

연동 카드는 포트의 `health()`, `selfTest()` 만 부른다.
연동 카드의 API 는 `/api/platform` 이다.

- 메신저는 `MessengerService` 를 통해 부른다.
- `NO_MESSENGER_STATUS` 는 시험용이다.

## 사용량

**사용량**은 Claude 호출의 사용량과 구독 사용률을 보여 준다.

- 코드는 `usage/usage-service.ts`, API 는 `GET /api/usage` 다.
- 응답의 `plan.source` 는 `api`, `sdk` 다.
- 요약은 10초 캐시한다.

### 기록과 집계

- 모든 Claude 호출이 `claude_usage` 에 기록된다.
  기록은 `usage/usage-log.ts` 의 `UsageLog` 가 한다.
- 집계는 `UsageLog.since` 로 한다.

### 용량 배우기

한도에 걸린 시점의 5시간 사용량을 용량으로 배운다.
배운 용량은 `usage_window_capacity` 다.

- 생성자가 `UsageLog.onLimit` 에 건다.
  그래서 첫 실행 전에 만든다.
- 직전 거부 이벤트가 5시간 창이 아닌 한도면 배우지 않는다. 7일/Opus 주간 한도가 그렇다.
  배우면 그 시점의 5시간 합계로 5시간 용량을 줄여 버린다.

### SDK 이벤트

- SDK 이벤트는 창마다 마지막 것을 따로 둔다.
  - 창은 `rateLimitType` 이다.
  - 코드: `UsageLog.planFor`
- 뒤에 온 7일 창 이벤트가 5시간 창의 사용률을 덮지 않게 하려는 것이다.

### 구독 사용률 고르는 순서

**구독 사용률은 아래 순서로 고른다.**

1. 구독 API
   - 주소: `https://api.anthropic.com/api/oauth/usage`
   - 머리글: `anthropic-beta: oauth-2025-04-20`
   - 인증 파일의 OAuth 토큰으로 부른다.
     인증 파일은 `USAGE_CREDENTIALS_FILE` 이고, 비우면 `~/.claude/.credentials.json` 이다.
   - Claude Code `/usage` 와 같은 소스다.
   - 3분 캐시한다. 캐시 시간은 `PLAN_TTL_MS` 다.
2. 그 앞 값과 SDK 의 `rate_limit_event` 중 나중 것
   - SDK 값은 5시간 창의 `utilization` 이다. 0~1 을 % 로 바꾼다.
3. 토큰 합계 추정치

### 저장과 버리기

- 마지막 구독 사용률은 `bot_setting.usage_plan_snapshot` 에 저장한다.
  재시작 직후 못 읽어도 이전 값을 쓴다.
- 받은 지 3분이 넘으면 `stale` 이다. 화면에는 「이전 값」으로 보인다.
- 아래 경우에는 버린다.
  - 리셋 시각이 지났다.
  - 리셋 시각을 모르는데 5시간이 넘었다.

### SDK 값

- macOS 는 Claude Code 가 토큰을 키체인에 두어 인증 파일이 없다.
  그래서 SDK 값이 실제 사용률을 보여 주는 길이다.
- `USAGE_PLAN_API=false` 여도 SDK 값은 쓴다. 이때 토큰을 읽지도 부르지도 않는다.
- SDK 의 `utilization` 단위는 0~1 이다.
  이 단위는 Claude Code 실행 파일의 스키마 설명에서 읽은 것이다. 실측하지 않았다.
- 사용률이 오지 않는 이벤트는 쓰지 않는다. 경고 문턱 아래의 `allowed` 이벤트다.

### 추정치

**추정치는 실제와 크게 다르다.**

- 추정치는 토큰 합계를 용량으로 나눈 값이다.
- 용량을 배우기 전에는 `USAGE_WINDOW_BUDGET` 으로 나눈다.
- 화면은 `~N% 추정` 으로 표시하고 경고색을 쓰지 않는다.
- 추정 27% 일 때 실제는 99% 남아 있었다.

### 한도 판정

**한도 판정에는 구독 사용률을 쓰지 않는다.**

- 추가 사용량으로 계속 쓰는 중에도 5시간 창은 100% 가 된다.
- `isLimited()` 는 여러 모듈이 동기로 부른다. 구독 사용률은 네트워크 호출이다.

### 토큰 다루기

토큰은 메모리에서만 쓴다.

- 구독 API 의 넘겨주는 응답은 따라가지 않는다.
  - 넘겨주는 응답은 3xx 다.
  - 설정: `redirect: 'manual'`
- 오류 글에는 고정 문구와 오류 이름만 싣는다.
- 인증 파일 경로도 싣지 않는다.
- 토큰은 절대 로그/응답에 싣지 않는다.
