/**
 * Telegram `/` 명령 메뉴(Java `TelegramCommands`, T-035): 명령 표 하나에서 ① `setMyCommands` 등록 목록 ② `/명령 → 한글 명령` 변환
 * ③ `/help` 답이 모두 나온다. 순수 함수만 둔다(HTTP·로그 없음). 변환 결과는 코어 라우터가 이미 아는 한글 문장이다.
 */

/**
 * SIMPLE: 인자 없이 고정 문장 / ARGS: 고정 접두 + 인자 / REPLY: 확인 대기 답(앞에 repo#n 가능) / STOP: 이슈 중단 [ref] /
 * FEEDBACK: 피드백 / HELP: 명령 목록.
 */
export type CommandKind = 'SIMPLE' | 'ARGS' | 'REPLY' | 'STOP' | 'FEEDBACK' | 'HELP';

/** 명령 한 줄: 이름(소문자), 메뉴 설명(한글 1~256자), 인자 표기(도움말용, 없으면 ''), 변환 방식, 한글 명령(HELP 는 null). */
export interface Command {
  readonly name: string;
  readonly description: string;
  readonly usage: string;
  readonly kind: CommandKind;
  readonly korean: string | null;
}

/** 변환 결과: 라우터로 넘길 글(forward) 또는 어댑터가 자기 대화로 답할 글(reply) 중 하나. */
export type CommandResult =
  { readonly forward: string; readonly reply?: undefined } | { readonly reply: string; readonly forward?: undefined };

const cmd = (name: string, description: string, usage: string, kind: CommandKind, korean: string | null): Command => ({
  name,
  description,
  usage,
  kind,
  korean,
});

/** 메뉴에 등록하는 명령 표(06 §4.2). */
export const TABLE: readonly Command[] = [
  cmd('scan', '라벨 이슈 즉시 스캔', '', 'SIMPLE', '이슈 스캔'),
  cmd('status', '이슈 진행 현황', '', 'SIMPLE', '이슈 상태'),
  cmd('list', '최근 이슈 세션 10건', '', 'SIMPLE', '이슈 목록'),
  cmd('issue', '이슈 하나 시작 (owner/repo#n 또는 URL)', ' <owner/repo#n · URL>', 'ARGS', '이슈'),
  cmd('ask', '리서치 질문 접수 (프로젝트: 질문)', ' <프로젝트>: <질문>', 'ARGS', '질문'),
  cmd('work', '작업 공간 요청·상태·허용/거부·중단', ' [작업 공간: 요청 | 상태 | 허용 | 거부 <이유> | 중단]', 'ARGS', '작업'),
  cmd('work_new', '작업 공간에 새 대화로 요청', ' <작업 공간>: <요청>', 'ARGS', '새작업'),
  cmd('go', '확인 대기 진행(승인)', ' [repo#n]', 'REPLY', '진행'),
  cmd('diff', '확인 대기 변경 내용 보기', ' [repo#n]', 'REPLY', 'diff'),
  cmd('verify', '리뷰 대기에서 검증만 다시', ' [repo#n]', 'REPLY', '검증'),
  cmd('feedback', '확인 대기 피드백 보내기', ' [repo#n] <글>', 'FEEDBACK', '피드백:'),
  cmd('stop', '이슈 세션 중단', ' [repo#n]', 'STOP', '이슈 중단'),
  cmd('projects', '대상 프로젝트 보기', '', 'SIMPLE', '이슈 프로젝트'),
  cmd('project_add', '대상 프로젝트 추가', ' <owner/repo>', 'ARGS', '이슈 프로젝트 추가'),
  cmd('project_remove', '대상 프로젝트 삭제', ' <owner/repo>', 'ARGS', '이슈 프로젝트 삭제'),
  cmd('help', '명령 목록', '', 'HELP', null),
];

export const UNKNOWN_REPLY = '알 수 없는 명령입니다. /help 로 명령 목록을 확인하세요.';
export const FEEDBACK_USAGE = '사용법: /feedback [repo#n] <글> — 확인 대기 중인 이슈에 피드백을 보냅니다.';

/** `/이름[@봇][ 인자…]` — 인자는 줄바꿈까지 그대로(Java 의 DOTALL). */
const SLASH = /^\/([A-Za-z0-9_]{1,32})(@\S+)?(?:\s+([\s\S]*))?$/;
const REF = /^[A-Za-z0-9_.\-/]*#\d+$/;

const forward = (text: string): CommandResult => ({ forward: text });
const reply = (text: string): CommandResult => ({ reply: text });

/** `setMyCommands` 의 commands 인자(이름·설명 쌍 목록). */
export function menu(): { command: string; description: string }[] {
  return TABLE.map((c) => ({ command: c.name, description: c.description }));
}

/** `/help`·`/start` 답: 표의 명령과 설명 목록. */
export function helpText(): string {
  let out = '사용 가능한 / 명령:\n';
  for (const c of TABLE) {
    out += `/${c.name}${c.usage} — ${c.description}\n`;
  }
  return `${out}한글 명령(이슈 스캔, 질문 …, 진행 등)도 그대로 쓸 수 있습니다.`;
}

/**
 * 본문이 `/` 로 시작하면 변환한다(아니면 null — 부르는 쪽이 원문 그대로 넘긴다).
 *
 * @param botUsername getMe 의 username(`@` 없이, 모르면 null) — `/명령@이름` 확인용
 */
export function translate(body: string | null | undefined, botUsername: string | null): CommandResult | null {
  if (body == null || !body.startsWith('/')) {
    return null;
  }
  const m = SLASH.exec(body);
  if (m === null) {
    return reply(UNKNOWN_REPLY);
  }
  const suffix = m[2];
  if (suffix !== undefined && (botUsername === null || suffix.slice(1).toLowerCase() !== botUsername.toLowerCase())) {
    return reply(UNKNOWN_REPLY);
  }
  const name = (m[1] ?? '').toLowerCase();
  const arg = (m[3] ?? '').trim();
  if (name === 'start') {
    return reply(helpText());
  }
  const c = TABLE.find((x) => x.name === name);
  return c === undefined ? reply(UNKNOWN_REPLY) : convert(c, arg);
}

function convert(c: Command, arg: string): CommandResult {
  const korean = c.korean ?? '';
  switch (c.kind) {
    case 'HELP':
      return reply(helpText());
    case 'SIMPLE':
      return forward(korean);
    case 'ARGS':
      return forward(arg === '' ? korean : `${korean} ${arg}`);
    case 'REPLY':
    case 'STOP':
      return withRef(c, korean, arg);
    case 'FEEDBACK':
      return feedback(korean, arg);
  }
}

/** 확인 대기 답·중단: 인자가 없거나 인자 전체가 repo#n 이어야 한다(그 밖의 글은 사용법 답 — 엉뚱한 세션을 건드리지 않게). */
function withRef(c: Command, korean: string, arg: string): CommandResult {
  if (arg === '') {
    return forward(korean);
  }
  if (!REF.test(arg)) {
    return reply(`사용법: /${c.name}${c.usage}`);
  }
  return forward(c.kind === 'STOP' ? `${korean} ${arg}` : `${arg} ${korean}`);
}

function feedback(korean: string, arg: string): CommandResult {
  if (arg === '') {
    return reply(FEEDBACK_USAGE);
  }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(arg);
  const first = m?.[1] ?? arg;
  if (REF.test(first)) {
    const rest = (m?.[2] ?? '').trim();
    return rest === '' ? reply(FEEDBACK_USAGE) : forward(`${first} ${korean} ${rest}`);
  }
  return forward(`${korean} ${arg}`);
}
