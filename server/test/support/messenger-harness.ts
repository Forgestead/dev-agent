import { log } from '@forgestead/agent-core/log.ts';
import type { PortHealth } from '@forgestead/agent-core/platform/port-health.ts';
import { spyOn } from 'bun:test';

import { issueChannel } from '../../src/command/channels.ts';
import { ChoiceRouter } from '../../src/command/choice-router.ts';
import { CommandRouter, MessengerMenus } from '../../src/command/command-router.ts';
import { type AppDatabase, openMemoryDatabase } from '../../src/db/open.ts';
import type { IssueAgentService, ReplyOutcome } from '../../src/issue/agent-service.ts';
import type { Issue } from '../../src/issue/github-client.ts';
import { IssueNotifier, type WaitTarget } from '../../src/issue/notifier.ts';
import { ChoiceRegistry } from '../../src/messenger/choices.ts';
import { MessengerService } from '../../src/messenger/messenger-service.ts';
import type { Choice, IncomingMessage, MessengerPort, SelfInbox } from '../../src/messenger/port.ts';
import type { ResearchService } from '../../src/research/service.ts';
import { Settings } from '../../src/setting/settings.ts';
import type { WorkspaceService } from '../../src/workspace/service.ts';

/**
 * 메신저 코어 시험 틀(Java `FakeMessengerPort`·`ChoiceFakePort` 와 Mockito 가짜를 옮긴 것).
 * 포트·이슈·질의·작업 공간은 가짜, 메신저 서비스·선택지 등록부·명령/선택지 라우터·이슈 알림·설정(메모리 DB)은 진짜다.
 */

/** 수신 글 하나. 버튼 눌림이면 `body` 는 빈 글, `choiceId` 는 버튼 id. */
export function incoming(id: string, body: string, choiceId: string | null = null): IncomingMessage {
  return { id, senderId: 'U1', senderName: '나', body, sentAt: new Date(), rawJson: null, choiceId };
}

export interface WithChoices {
  readonly text: string;
  readonly rows: readonly (readonly Choice[])[];
}

export interface Prompt {
  readonly text: string;
  readonly inputId: string;
}

/**
 * 수신 규약을 지키는 가짜 어댑터: 커서(정수 문자열) 뒤의 글만 돌려주고, 보낸 글·버튼 달린 글·답장 요청·버튼 지우기를 따로 쌓는다.
 * Java 의 두 가짜(`FakeMessengerPort` — 버튼 없음, `ChoiceFakePort` — 버튼 있음)를 `supports` 하나로 합쳤다.
 */
export class FakeMessengerPort implements MessengerPort {
  provider = 'fake';
  supports = false;
  readonly sent: string[] = [];
  readonly choiceSends: WithChoices[] = [];
  readonly prompts: Prompt[] = [];
  readonly cleared: string[] = [];
  resets = 0;
  receives = 0;
  /** 수신을 바꿔 끼운다(실패·재수신 흉내). null 이면 쌓인 글 중 커서 뒤의 것(`inboxAfter`). */
  receive: ((cursor: string | null, timeoutMs: number, signal?: AbortSignal) => SelfInbox | Promise<SelfInbox>) | null = null;
  /** reset 뒤에 부른다(실패 흉내). */
  afterReset: (() => void) | null = null;
  readonly #inbox: IncomingMessage[] = [];

  /** 사용자가 보낸 글을 쌓는다(글 id = 순번). */
  userSays(...texts: string[]): void {
    for (const text of texts) {
      this.#inbox.push(incoming(String(this.#inbox.length + 1), text));
    }
  }

  /** 버튼 눌림·답장 입력 같은 글을 그대로 쌓는다. */
  push(...messages: IncomingMessage[]): void {
    this.#inbox.push(...messages);
  }

  /** 커서 뒤의 글(글마다 `cursorAfter` = 순번), 묶음 끝 커서 = 쌓인 글 수. */
  inboxAfter(cursor: string | null): SelfInbox {
    const from = cursor === null ? 0 : Number(cursor);
    return {
      messages: this.#inbox.slice(from).map((message, i) => ({ message, cursorAfter: String(from + i + 1) })),
      nextCursor: String(this.#inbox.length),
    };
  }

  health(): PortHealth {
    return { provider: 'fake', status: 'ok', summary: 'ok', details: { adapter: 'fake' } };
  }

  selfId(): string {
    return 'U440';
  }

  async connect(): Promise<void> {}

  reset(): void {
    this.resets++;
    this.afterReset?.();
  }

  async receiveSelf(cursor: string | null, timeoutMs: number, signal?: AbortSignal): Promise<SelfInbox> {
    this.receives++;
    return this.receive === null ? this.inboxAfter(cursor) : this.receive(cursor, timeoutMs, signal);
  }

  /** 보낼 수 있는가(페어링 전 흉내는 false). */
  sendable = true;

  canSend(): boolean {
    return this.sendable;
  }

  async sendSelf(text: string): Promise<void> {
    this.sent.push(text);
  }

  supportsChoices(): boolean {
    return this.supports;
  }

  async sendSelfChoices(text: string, rows: readonly (readonly Choice[])[]): Promise<void> {
    this.choiceSends.push({ text, rows });
  }

  async promptSelf(text: string, inputId: string): Promise<void> {
    this.prompts.push({ text, inputId });
  }

  async clearChoices(messageId: string): Promise<void> {
    this.cleared.push(messageId);
  }

  /** 선택지·답장 요청·지우기 호출 수 합(버튼을 못 그리면 0 이어야 한다). */
  choiceCalls(): number {
    return this.choiceSends.length + this.prompts.length + this.cleared.length;
  }
}

/** 버튼을 그리는 가짜 어댑터(Java `ChoiceFakePort`). */
export class ChoiceFakePort extends FakeMessengerPort {
  override supports = true;
}

type IssuesPort = Pick<IssueAgentService, 'command' | 'deliverReply' | 'replyFromChoice' | 'staleWaitState' | 'openIssuesForPick'>;

/** 확인 대기 답변의 열쇠(세션|상태|세대|답). */
export function replyKey(sessionId: number, state: string, generation: number, reply: string): string {
  return `${sessionId}|${state}|${generation}|${reply}`;
}

/** 이슈 에이전트 가짜: 부른 것을 기록하고, 미리 넣어 둔 답을 돌려준다(없으면 Java Mockito 의 기본값에 해당하는 값). */
export class FakeIssues implements IssuesPort {
  /** `command` 에 넘어온 인자 */
  readonly commands: string[] = [];
  /** `deliverReply` 에 넘어온 글 */
  readonly replies: string[] = [];
  /** `replyFromChoice` 호출(`replyKey`) */
  readonly choiceReplies: string[] = [];
  /** `replyFromChoice` 에 실려 온 병합 head(호출마다 — 없으면 null) */
  readonly mergeShas: (string | null)[] = [];
  /** `openIssuesForPick` 호출 */
  readonly picks: (readonly [string, number])[] = [];
  /** 명령 인자 → 답(Error 면 던진다) */
  readonly answers = new Map<string, string | Error>();
  /** 답변 글 → 결과(없으면 NO_WAITING) */
  readonly outcomes = new Map<string, ReplyOutcome>();
  /** `replyKey` → 지금 상태(지난 버튼). 없으면 null(전달함) */
  readonly staleReplies = new Map<string, string>();
  /** `세션|상태|세대` → 지금 상태(지난 버튼). 없으면 null */
  readonly staleWaits = new Map<string, string>();
  /** 프로젝트 → 열린 이슈(Error 면 던진다) */
  readonly openIssues = new Map<string, Issue[] | Error>();

  async command(rest: string | null): Promise<string> {
    const key = rest ?? '';
    this.commands.push(key);
    const answer = this.answers.get(key);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer ?? 'null';
  }

  deliverReply(text: string | null): ReplyOutcome {
    const body = text ?? '';
    this.replies.push(body);
    return this.outcomes.get(body) ?? 'NO_WAITING';
  }

  replyFromChoice(
    sessionId: number,
    expectedState: string,
    expectedGeneration: number,
    reply: string,
    mergeSha: string | null = null,
  ): string | null {
    const key = replyKey(sessionId, expectedState, expectedGeneration, reply);
    this.choiceReplies.push(key);
    this.mergeShas.push(mergeSha);
    return this.staleReplies.get(key) ?? null;
  }

  staleWaitState(sessionId: number, expectedState: string, expectedGeneration: number): string | null {
    return this.staleWaits.get(`${sessionId}|${expectedState}|${expectedGeneration}`) ?? null;
  }

  async openIssuesForPick(project: string, limit: number): Promise<Issue[]> {
    this.picks.push([project, limit]);
    const open = this.openIssues.get(project) ?? [];
    if (open instanceof Error) {
      throw open;
    }
    return open;
  }
}

/** 질의 가짜. */
export class FakeResearch implements Pick<ResearchService, 'submitFromMessenger'> {
  readonly submits: string[] = [];
  readonly answers = new Map<string, string | Error>();

  async submitFromMessenger(text: string | null | undefined): Promise<string> {
    const key = text ?? '';
    this.submits.push(key);
    const answer = this.answers.get(key);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer ?? 'null';
  }
}

/** 작업 공간 가짜. 답의 열쇠는 `글|fresh`. */
export class FakeWorkspaces implements Pick<WorkspaceService, 'messengerCommand'> {
  readonly calls: (readonly [string, boolean])[] = [];
  readonly answers = new Map<string, string | Error>();

  messengerCommand(text: string | null | undefined, fresh: boolean): string {
    const key = text ?? '';
    this.calls.push([key, fresh]);
    const answer = this.answers.get(`${key}|${fresh}`);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer ?? 'null';
  }
}

/** 열린 이슈 한 건(목록용). */
export function issue(iid: number, title: string | null): Issue {
  return {
    iid,
    title: title as string,
    description: '',
    webUrl: '',
    labels: [],
    author: 'u',
    authorAssociation: 'OWNER',
    createdAt: '',
    state: 'open',
  };
}

export interface MessengerHarness {
  readonly db: AppDatabase;
  readonly settings: Settings;
  readonly port: FakeMessengerPort;
  readonly messenger: MessengerService;
  readonly registry: ChoiceRegistry;
  readonly issues: FakeIssues;
  readonly research: FakeResearch;
  readonly workspaces: FakeWorkspaces;
  /** 알림함에 남은 이슈 안내문(`addIssue`) */
  readonly box: string[];
  readonly notifier: IssueNotifier;
  readonly menus: MessengerMenus;
  readonly router: CommandRouter;
  readonly choices: ChoiceRouter;
  /** 대상 프로젝트(메뉴가 부를 때마다 읽는다 — 바꿔 끼울 수 있다) */
  projects: string[];
  /** 등록부 시계(밀리초). */
  now: number;
  /** 확인 대기 알림(전송이 끝날 때까지 기다린다). */
  sendWait(text: string, wait: WaitTarget): Promise<void>;
  close(): void;
}

/**
 * 메신저 코어 한 벌. `menus: false` 면 명령 라우터에 고르기 메뉴를 붙이지 않는다(Java 의 옛 3인자 생성자).
 * `port` 를 주지 않으면 버튼을 그리는 가짜(`ChoiceFakePort`).
 */
export function messengerHarness(options: { port?: FakeMessengerPort; menus?: boolean } = {}): MessengerHarness {
  const db = openMemoryDatabase();
  const settings = new Settings(db.db);
  const port = options.port ?? new ChoiceFakePort();
  const messenger = new MessengerService(port, settings);
  const issues = new FakeIssues();
  const research = new FakeResearch();
  const workspaces = new FakeWorkspaces();
  const box: string[] = [];
  const h = { projects: [] as string[], now: 1_000_000 } as MessengerHarness;
  const registry = new ChoiceRegistry(() => h.now);
  const notifier = new IssueNotifier({
    issue: { maxMessageChars: 0 }, // Java 시험의 깊은 가짜(0) → 분할 상한은 최소값 500
    notifications: { addIssue: (text) => box.push(text ?? '') },
    alerts: { alert: () => {} },
    usage: { limitUntilText: () => null },
    channel: issueChannel(messenger, registry),
  });
  const menus = new MessengerMenus(messenger, registry, () => h.projects);
  const router = new CommandRouter({ messenger, issues, research, workspaces, menus: options.menus === false ? null : menus });
  const choices = new ChoiceRouter({ messenger, registry, issues, research });
  return Object.assign(h, {
    db,
    settings,
    port,
    messenger,
    registry,
    issues,
    research,
    workspaces,
    box,
    notifier,
    menus,
    router,
    choices,
    async sendWait(text: string, wait: WaitTarget) {
      notifier.sendWait(text, wait);
      await notifier.flush();
    },
    close: () => db.close(),
  });
}

/** 로그 줄을 모은다(출력은 막지 않는다). 끝나면 `restore()`. */
export function captureLogs(): { lines(): string[]; restore(): void } {
  const spies = [spyOn(log, 'info'), spyOn(log, 'warn'), spyOn(log, 'error')];
  const read = () => spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' ')));
  let saved: string[] | null = null; // mockRestore 가 기록을 지우므로 되돌리기 전에 떠 둔다
  return {
    lines: () => saved ?? read(),
    restore: () => {
      saved = read();
      for (const s of spies) {
        s.mockRestore();
      }
    },
  };
}
