import type { PortHealth } from '@forgestead/agent-core/platform/port-health.ts';

/**
 * 메신저 포트(Java `MessengerPort` 와 같은 규약). 코어(명령 라우터·알림)는 이 인터페이스만 알고, 실제 메신저(Telegram 등)는 어댑터
 * (`messenger/<이름>/`)가 구현한다. 조립(`boot/services.ts`)이 `PLATFORM_MESSENGER` 값으로 하나만 고른다 — 기능 코드에서 어댑터를
 * 직접 가져오지 말 것.
 *
 * 이 포트는 **사용자 자신의 대화 하나**만 다룬다: 자기 대화의 새 메시지 받기(`receiveSelf`)와 자기 대화로 보내기(`sendSelf`).
 * 방 목록 조회, 다른 방 읽기, 그룹·다른 사람에게 보내기는 없다.
 *
 * 규약
 * - 사용자·메시지 id 는 어댑터가 정하는 문자열이다(숫자, Slack `ts`, Discord snowflake 등 그대로). 코어는 같은지만 비교하고 크기·순서를
 *   해석하지 않는다. 64자 이하, `:` 는 쓰지 않는다.
 * - `sendSelf` 는 대상을 고르는 인자가 없다. 보낼 곳은 어댑터가 설정에서 아는 「자기 대화」 하나다.
 * - 실패는 예외(Promise 거부). 부르는 쪽이 `reset()` 뒤 다음 주기에 `connect()` 로 복구한다.
 * - **예외 글에 자격 증명·토큰이 든 주소를 넣지 않는다.** 코어는 예외 이름만 로그에 남기지만 어댑터 자신의 로그도 같아야 한다.
 * - 글·버튼 글자를 어댑터 로그에 남기지 않는다(길이만).
 */
export interface MessengerPort {
  /** 어댑터 이름(로그·화면 표시). 예: none, telegram */
  readonly provider: string;
  /** 연결 상태(즉시 응답 — 네트워크 호출 없이 어댑터가 아는 것만). */
  health(): PortHealth;
  /** 봇 계정 자신의 사용자 id(「내가 보낸 글」 판별). */
  selfId(): string;
  /** 세션 보장(없으면 인증). 이미 연결돼 있으면 아무 일도 하지 않는다. */
  connect(): Promise<void>;
  /** 세션 무효화 — 다음 `connect()` 에서 다시 인증. */
  reset(): void;
  /**
   * 자기 대화의 새 메시지를 받는다(사용자가 보낸 것만, 시간순). 수신 루프가 반복해서 부른다.
   * - **기다리는 호출이다**: 새 메시지가 없으면 최대 `timeoutMs` 동안 기다렸다 빈 결과를 준다(Telegram `getUpdates` 의 offset·timeout 에
   *   맞춘 규약). 새 메시지가 오면 바로 준다. `signal` 이 켜지면(종료) 기다림을 멈춘다.
   * - `cursor` 는 직전 결과의 `nextCursor`(처음이면 null — 처음 시작 정책은 어댑터가 정한다). 코어는 커서를 해석하지 않고
   *   `bot_setting.messenger_cursor.<provider>` 에 저장·전달만 한다.
   * - 자기가 보낸 글, 허용하지 않은 대화의 글을 거르는 것은 어댑터 책임이다(코어는 접두어로 거르지 않는다).
   * - 글마다 `cursorAfter`(그 글 바로 뒤의 커서)를 함께 준다 — 코어가 글을 처리하기 직전에 저장하므로 묶음 중간에 죽어도 처리하지
   *   않은 글은 다음 수신에서 다시 온다. `nextCursor` 는 묶음 끝 커서다. 글이 없어도 앞으로 보낼 수 있다.
   */
  receiveSelf(cursor: string | null, timeoutMs: number, signal?: AbortSignal): Promise<SelfInbox>;
  /**
   * 지금 자기 대화로 보낼 수 있는가(즉시 응답 — 네트워크 호출 없음). 자격 증명이나 보낼 대화가 아직 없으면(예: Telegram 의 페어링 전)
   * false — 코어는 알림을 보내지 않는다(보내면 매번 실패해 연동 상태가 down 으로 바뀐다). 받기는 따로다(페어링하려면 받아야 한다).
   */
  canSend(): boolean;
  /** 자기 대화로 글 전송. */
  sendSelf(text: string): Promise<void>;
  /** 버튼을 그릴 수 있는가. false 면 코어는 선택지를 만들지도 등록하지도 않고 글만 보낸다. */
  supportsChoices(): boolean;
  /** 글 + 버튼 줄들(한 줄 = 안쪽 목록). 버튼을 그리지 못하는 어댑터는 글만 보낸다. */
  sendSelfChoices(text: string, rows: readonly (readonly Choice[])[]): Promise<void>;
  /**
   * 「이 글에 답장으로 글을 받아 달라」는 요청. 답장은 `choiceId = inputId` 로 돌아온다. 못 하는 어댑터는 글만 보낸다.
   * 어댑터는 `/` 로 시작하는 답장을 입력으로 넘기지 않는다(명령으로 읽게 `choiceId` 를 붙이지 않는다).
   */
  promptSelf(text: string, inputId: string): Promise<void>;
  /** 그 글(메시지 id)의 버튼 줄을 지운다. 못 하는 어댑터는 아무 일도 하지 않는다. */
  clearChoices(messageId: string): Promise<void>;
}

/** 메신저 중립 수신 글. */
export interface IncomingMessage {
  /** 자기 대화 안에서 고유한 글 id(어댑터가 정하는 문자열). 버튼 눌림이면 버튼이 달린 글의 id. */
  readonly id: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly body: string;
  readonly sentAt: Date;
  /** 어댑터 원본(디버깅용, 없으면 null). 로그에 남기지 않는다. */
  readonly rawJson: string | null;
  /** 선택지 id — 버튼 눌림(body 는 빈 글)이면 버튼 id, 답장 입력이면 입력 id(body 는 답장 글). 일반 글이면 null. */
  readonly choiceId: string | null;
}

/** 받은 글 하나와 「이 글까지 처리했다」는 커서(null 불가 — 어댑터 규약). */
export interface SelfMessage {
  readonly message: IncomingMessage;
  readonly cursorAfter: string;
}

/** 자기 대화 수신 결과. */
export interface SelfInbox {
  readonly messages: readonly SelfMessage[];
  /** 다음 호출에 넘길 커서(어댑터가 정하는 문자열). */
  readonly nextCursor: string | null;
}

/** 버튼 하나. `id` 는 코어가 만든 불투명 문자열(16자 URL-safe)이고 어댑터는 버튼 데이터에 그대로 싣고 눌림을 `choiceId` 로 돌려준다. */
export interface Choice {
  readonly id: string;
  readonly label: string;
}

export const NO_MESSENGER = 'none';

/**
 * 메신저 없이 돌리는 어댑터(`PLATFORM_MESSENGER=none`, 기본). 받을 곳도 보낼 곳도 없다(전송은 버린다) — 확인·알림은 화면(알림함)으로만
 * 오간다. Java `NoMessengerAdapter` 와 같은 글.
 */
export const NO_MESSENGER_PORT: MessengerPort = {
  provider: NO_MESSENGER,
  health: () => ({
    provider: NO_MESSENGER,
    status: 'warn',
    summary: '메신저 미연결 — 알림·확인은 화면에서만. PLATFORM_MESSENGER=telegram 과 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 를 넣으면 연결',
    details: {},
  }),
  selfId: () => '0',
  connect: () => Promise.resolve(),
  reset: () => {},
  receiveSelf: (cursor) => Promise.resolve({ messages: [], nextCursor: cursor }),
  canSend: () => false,
  sendSelf: () => Promise.resolve(),
  supportsChoices: () => false,
  sendSelfChoices: () => Promise.resolve(),
  promptSelf: () => Promise.resolve(),
  clearChoices: () => Promise.resolve(),
};
