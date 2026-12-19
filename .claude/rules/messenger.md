---
paths:
  - "server/src/messenger/**"
  - "server/src/command/**"
  - "server/src/http/messenger-routes.ts"
  - "server/test/messenger-*.ts"
  - "server/test/command-*.ts"
  - "server/test/telegram-*.ts"
---

# 메신저

메신저는 알림을 보내고 사용자 명령을 받는 통로다.
코드는 `messenger/`, `command/` 에 있다.

## 포트

포트는 `messenger/port.ts` 의 `MessengerPort` 다.

규약:

- 자기 대화 하나만 받고 보낸다.
- 커서는 어댑터가 정한다.
  도메인 코어는 `bot_setting.messenger_cursor.<provider>` 에 저장만 한다.
- 버튼/답장 입력을 받는다.
- 네트워크 호출은 비동기다.
- `receiveSelf` 는 `signal` 로 끊는다.
  끊기면 어댑터는 받은 커서 그대로 빈 결과를 낸다.

구현체:

- `NO_MESSENGER_PORT`: 기본값이다.
- `messenger/telegram/`: `TelegramMessenger` 다.

**조립만 `PLATFORM_MESSENGER` 로 구현체를 고른다.**

- 조립은 `boot/services.ts` 다.
- `PLATFORM_MESSENGER` 는 `config/platform.ts` 에 있다.
- 모르는 값이면 경고하고 none 으로 기동한다.

도메인 코어의 기능(이슈, 질의, 작업 공간 …)은 `MessengerService` 와 채널만 안다.
`MessengerService` 가 맡는 것:

- 알림 유형 끄기: `notifyOn`
- `notifySelf`
- 전송
- 연결 시험
- 수신 루프 상태

## 시작 알림

기동 끝에 시작 알림을 남긴다.

- 알림함: 「Dev Agent 시작됨」
- 메신저: 「[봇] 시작됨 - 시각」. 시스템 알림을 켰을 때만 보낸다.

**`--check` 는 메신저를 받지도 보내지도 않는다.**
코드는 `services.start({ messenger: false })` 다.
운영 중인 봇과 같은 토큰이 OS 환경에 있을 수 있기 때문이다.
그러면 getUpdates 를 다투거나 글을 읽음 처리한다.

## 도메인 코어

받은 글은 수신 루프에서 라우터로 넘어간다.
채널은 `command/channels.ts` 에 있다.

### 수신 루프

수신 루프는 `command/receiver.ts` 의 `MessengerReceiver` 다.

- 글마다 처리 직전에 커서를 저장한다.
- 오류는 백오프한다.
- 로그에는 오류 이름만 남긴다.
- 기동 마지막에 시작한다.
- `Services.stop()` 은 수신 루프가 끝나기를 기다린다.

### 명령 라우터

수신 루프는 글을 `command/command-router.ts` 로 넘긴다.
라우터는 첫 단어로 나눈다.

- `이슈 …`
- `질문 …`. `질의 …` 도 같다.
- `작업 …`
- `새작업 …`
- 그 밖은 확인 대기 답변이다.

답은 알림이 아니라 항상 보낸다.

### 선택 라우터

버튼/답장 입력은 `command/choice-router.ts` 가 받는다.
선택지는 `messenger/choices.ts` 의 `ChoiceRegistry` 에 둔다.
메모리에만 두므로 재시작하면 사라진다.

## Telegram

Telegram 어댑터는 `messenger/telegram/` 에 있다.

### 토큰

- **토큰은 주소에 들어간다.** 주소 모양은 `/bot<TOKEN>/…` 다.
- 그래서 오류 글, 로그, `health()` 에 토큰이 든 주소를 싣지 않는다.
- 시험마다 이것을 확인한다.

### 받기와 메뉴

- 커서가 없는 처음 시작에는 쌓인 글을 건너뛴다.
- `/` 메뉴는 허용 대화 하나에만 등록한다. 허용 대화는 `TELEGRAM_CHAT_ID` 다.
- 같은 때 들어온 `connect()` 는 하나로 합친다.
  getMe/메뉴 등록을 두 번 부르지 않게 하려는 것이다.
- 공백뿐인 전송 조각은 만들지 않는다.

### 페어링

허용 대화가 없으면 **페어링**을 한다.

- 받은 글을 명령으로 넘기지 않는다.
- 연동 카드의 요약에 두 가지를 보여 준다.
  - 코드: 봇에게 보낼 글이다.
  - 코드를 보낸 대화의 id
- 같은 안내를 `health().details.fix` 로도 준다.
  설치 점검의 메신저 항목이 이것을 고치는 방법으로 보여 준다.
- 그동안 포트의 `canSend()` 가 false 라 알림 채널은 보내지 않는다.
  - 보내면 매번 실패한다.
  - 그러면 연동 상태가 down 이 되고 안내를 가린다.

## 연동 상태

연동 상태의 실패 판정은 시각이 아니라 마지막 호출의 결과로 한다.
같은 밀리초에 실패 뒤 성공이 와도 「down」으로 남지 않게 하려는 것이다.
연동 상태의 코드는 `CallStats` 다.

## 시험

**시험**은 `messenger-*`, `command-*`, `telegram-*` 이다.

`test/messenger-e2e.test.ts` 는 아래를 함께 돌린다.

- 실제 조립
- 실제 HTTP 어댑터
- 수신 루프

상대는 이 시험이 띄우는 가짜 Bot API 서버다.
토큰이 없어도 되므로 CI 에서 돈다.

**실제 Telegram 으로는 돌려 보지 않았다.** 봇 토큰과 대화가 있어야 한다.

## 봇이 보낸 글 거르기

봇이 보낸 글을 거르는 것은 어댑터 책임이다.
`MessengerPort.receiveSelf` 규약이고, 도메인 코어는 접두어로 거르지 않는다.

사용자 계정의 자기방을 쓰던 예전 메신저는 봇 메시지 접두어(`[이슈]`, `[질의]`, `[봇]` …)로 걸렀다.

Telegram 은 봇이 보낸 글을 돌려주지 않고, 보낸 이(`is_bot`/봇 id)로 거르므로 접두어를 보지 않는다.
접두어로 거르면 사용자가 붙여 넣은 글까지 버린다.
