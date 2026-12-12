import { log } from '@forgestead/agent-core/log.ts';

import type { UsageLimitError } from '../agent/coding-agent.ts';
import type { IssueConfig } from '../config/issue.ts';
import type { Notifications } from '../notify/notifications.ts';
import type { Alerts } from '../ops/alerts.ts';

/**
 * 이슈 에이전트의 알림: 알림함에 남기고, 메신저의 자기 대화로 보낸다(긴 글은 나눠서).
 * 사용량 한도 알림은 한도 창마다 한 번만.
 *
 * 메신저는 활용하되 의존하지 않는다 — 알림함에는 항상 남고, 메신저 전송은 켜져 있을 때만 한다.
 * 전송은 순서대로 뒤에서 한다: 부르는 쪽(상태 기계)은 기다리지 않고, 전송 실패는 로그로만 남는다
 * (상태 전이는 이미 DB 에 저장돼 있다).
 */

const PFX = '[이슈] ';

/** 확인 대기 알림이 가리키는 세션. 메신저가 버튼을 그릴 수 있으면 이것으로 답변 버튼을 만든다. */
export interface WaitTarget {
  readonly sessionId: number;
  /** `group/repo#12` */
  readonly ref: string;
  /** 알림 시점의 대기 상태(DESIGN_WAIT / REVIEW_WAIT / MERGE_WAIT) */
  readonly state: string;
  /** 그 시점의 대기 세대(지난 버튼을 가리는 데 쓴다) */
  readonly generation: number;
  /** 병합 대기: 보여 준 head(전체 SHA) — 메신저 병합 확인 글에 7자로 싣는다 */
  readonly sha?: string | null;
  /** 병합 대기: PR 의 대상 브랜치 */
  readonly base?: string | null;
  /** 병합 대기: GitHub 규칙이 막음(BLOCKED) — 병합 버튼을 그리지 않는다 */
  readonly blocked?: boolean;
  /**
   * 메신저 글 「병합」의 확인 카드(N1): 대기 버튼 대신 [병합]/[취소] 만 단다 — [병합]은 `sha` 를 실어 보내고 서비스가 지금 head 와 비교한다.
   * 버튼을 못 그리는 메신저면 화면에서 병합하라고 덧붙인다.
   */
  readonly confirmMerge?: boolean;
}

/**
 * 메신저의 자기 대화. 조립이 `command/channels.ts` 의 `issueChannel` 을 끼운다(알림 유형 켜기·끄기, 연결, 버튼 등록은 그쪽 일이다).
 */
export interface SelfChannel {
  /** 이슈 알림을 메신저로 보내는가(사용자가 끄면 false). */
  enabled(): boolean;
  /** 자기 대화로 보낸다. `wait` 가 있고 버튼을 그릴 수 있으면 답변 버튼을 붙인다. */
  send(text: string, wait: WaitTarget | null): void | Promise<void>;
}

/** 메신저 없음. */
export const NO_CHANNEL: SelfChannel = {
  enabled: () => false,
  send: () => {},
};

export interface IssueNotifierDeps {
  readonly issue: Pick<IssueConfig, 'maxMessageChars'>;
  readonly notifications: Pick<Notifications, 'addIssue'>;
  readonly alerts: Alerts;
  readonly usage: { limitUntilText(): string | null };
  readonly channel?: SelfChannel;
}

export class IssueNotifier {
  readonly #deps: IssueNotifierDeps;
  readonly #channel: SelfChannel;
  /** 마지막으로 알린 한도의 리셋 시각(같은 한도 창에 한 번만). */
  #limitNotified: number | null = null;
  #sending: Promise<void> = Promise.resolve();

  constructor(deps: IssueNotifierDeps) {
    this.#deps = deps;
    this.#channel = deps.channel ?? NO_CHANNEL;
  }

  /** 사용량 한도 알림(같은 리셋 시각에 대해 한 번만). 새 분석은 리셋까지 미뤄진다. */
  notifyLimit(e: UsageLimitError): void {
    if (e.until.getTime() === this.#limitNotified) {
      return;
    }
    this.#limitNotified = e.until.getTime();
    const until = this.#deps.usage.limitUntilText();
    this.sendSelf(
      `${PFX}⚠ Claude 사용량 한도에 도달했습니다 (리셋 ${until}). 그때까지 새 분석을 시작하지 않습니다. ` +
        '진행 중이던 수정은 변경을 보존한 채 리뷰 대기로 넘깁니다(리셋 후 「피드백: 이어서 진행」). 큐의 이슈는 리셋 후 자동으로 이어집니다.',
    );
    this.#deps.alerts.alert(`Claude 사용량 한도 (리셋 ${until})`, e);
  }

  /** 알림함에 남기고 자기 대화로 보낸다(길면 나눠서). */
  sendSelf(text: string): void {
    this.#send(text, null);
  }

  /**
   * 확인 대기 알림: `sendSelf` 와 같되, 메신저가 버튼을 그릴 수 있으면 답변 버튼을 붙인다.
   * 긴 글을 나누면 버튼은 마지막 조각에만 붙는다.
   */
  sendWait(text: string, wait: WaitTarget): void {
    this.#send(text, wait);
  }

  /**
   * 메신저 글 「병합」의 확인 카드(`wait.confirmMerge`, N1). 알림함에는 남기지 않는다 — 메신저에서 친 글의 답이고, 화면은 자기 「병합」 버튼을 쓴다.
   */
  sendConfirm(text: string, wait: WaitTarget): void {
    this.#send(text, { ...wait, confirmMerge: true }, false);
  }

  /** 지금까지 맡긴 전송이 끝나기를 기다린다(테스트·종료용). */
  flush(): Promise<void> {
    return this.#sending;
  }

  #send(text: string, wait: WaitTarget | null, inbox = true): void {
    if (inbox) {
      this.#deps.notifications.addIssue(text); // 화면 알림함(메신저와 무관하게 남는다)
    }
    if (!this.#channel.enabled()) {
      return; // 메신저 알림을 껐다: 확인·진행은 에이전트 화면과 알림함에서
    }
    const parts = splitMessage(text, this.#deps.issue.maxMessageChars);
    parts.forEach((part, i) => {
      const body = i > 0 && !part.startsWith(PFX) ? `${PFX}(계속 ${i + 1}/${parts.length})\n${part}` : part;
      const last = i === parts.length - 1;
      this.#sending = this.#sending.then(async () => {
        try {
          await this.#channel.send(body, last ? wait : null);
        } catch (e) {
          // 오류 이름만: 어댑터 오류 글에는 자격 증명이 든 주소가 있을 수 있다(메신저 코어와 같은 규칙)
          log.warn(`이슈 에이전트 자기방 전송 실패: ${e instanceof Error ? e.name : typeof e}`);
        }
      });
    });
  }
}

/** 긴 글을 `max`(최소 500)자 안쪽의 줄 경계에서 나눈다. 줄 경계가 앞쪽 절반 안에만 있으면 글자 수로 자른다. */
export function splitMessage(text: string, maxChars: number): string[] {
  const max = Math.max(500, maxChars);
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) {
      cut = max;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  parts.push(rest);
  return parts;
}
