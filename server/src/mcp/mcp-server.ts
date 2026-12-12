import { isSecretKey } from '@forgestead/agent-core/platform/child-env.ts';
import { InputError } from '@forgestead/agent-core/platform/input-error.ts';

/**
 * 사용자가 화면(설정 탭)에서 등록한 MCP 서버와 그 규칙. Java `McpServer`·`McpConfigService.validate` 와 같은 규칙이다.
 *
 * 비밀값은 저장하지 않는다 — 주소·헤더·인자·명령에는 `${ENV_NAME}` 자리표시자만 쓰고 실제 값은 `.env` 에 둔다.
 * 세션에는 자리표시자를 그대로 넘기고 값은 세션 환경으로만 준다: Claude Code 가 자기 환경에서 푼다
 * (실측 2.1.336, SDK 가 넘기는 `--mcp-config <JSON>`: url·headers·command·args 모두 풀고, 환경에 없는 이름은 글자 그대로 남긴다.
 * `${이름:-기본값}` 도 풀지만 여기서는 받지 않는다). 그래서 명령행(프로세스 목록)에는 자리표시자만 보인다.
 */

export const TYPES: readonly string[] = ['http', 'sse', 'stdio'];

/** 이름은 도구 접두어(`mcp__<이름>__`)로 쓰인다. */
const NAME = /^[a-z0-9][a-z0-9-]{1,30}$/;
const TOOL = /^[A-Za-z0-9_.-]+$/;
/** 자리표시자로 쓸 수 있는 이름: 대문자·숫자·밑줄의 환경변수 이름만(점이 든 Spring 속성명·소문자 거부). */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** 이 낱말이 든 헤더(소문자로 비교)는 값에 비밀을 직접 쓰지 못한다. */
const SECRET_HEADER_WORDS: readonly string[] = ['authorization', 'token', 'key', 'secret', 'cookie'];

export interface McpServer {
  /** 도구 접두어 `mcp__<name>__`. */
  readonly name: string;
  /** http | sse | stdio */
  readonly type: string;
  /** http·sse 주소. */
  readonly url: string | null;
  /** stdio 실행 파일. */
  readonly command: string | null;
  /** stdio 인자(한 줄에 하나). */
  readonly args: string | null;
  /** http·sse 헤더(`Key: Value` 한 줄에 하나). */
  readonly headers: string | null;
  /** 허용 도구 이름(쉼표·공백·줄바꿈 구분). 비우면 서버 단위 허용. */
  readonly tools: string | null;
  /** 모델에게 줄 한 줄 안내(무엇을 조회하는 서버인지). */
  readonly description: string | null;
  readonly enabled: boolean;
  readonly updatedAt: Date;
}

/** 저장할 값(검증을 거친 모양). */
export type McpServerValues = Omit<McpServer, 'updatedAt'>;

/** 저장 요청(화면·구성 묶음의 입력 그대로). */
export interface McpServerInput {
  readonly name?: string | null;
  readonly type?: string | null;
  readonly url?: string | null;
  readonly command?: string | null;
  readonly args?: string | null;
  readonly headers?: string | null;
  readonly tools?: string | null;
  readonly description?: string | null;
  readonly enabled?: boolean;
}

/** 세션에 넘기는 서버 설정 한 건(SDK `mcpServers` 의 값). 비밀값 자리에는 `${ENV}` 자리표시자가 그대로 있다. */
export type McpServerConfig =
  | { readonly type: 'stdio'; readonly command: string; readonly args: readonly string[] }
  | { readonly type: 'http' | 'sse'; readonly url: string; readonly headers?: Readonly<Record<string, string>> };

function lines(s: string | null | undefined): string[] {
  return (s ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

export function argList(s: Pick<McpServer, 'args'>): string[] {
  return lines(s.args);
}

/** 헤더(`Key: Value` 줄). 같은 이름이 또 나오면 뒤의 값. */
export function headerMap(s: Pick<McpServer, 'headers'>): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of lines(s.headers)) {
    const i = l.indexOf(':');
    if (i > 0) {
      out.set(l.slice(0, i).trim(), l.slice(i + 1).trim());
    }
  }
  return out;
}

export function toolList(s: Pick<McpServer, 'tools'>): string[] {
  return (s.tools ?? '')
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter((t) => t !== '');
}

/** 허용 목록 항목: 도구를 지정했으면 도구별(`mcp__서버__도구`), 아니면 서버 단위(`mcp__서버`). */
export function allowedTools(s: Pick<McpServer, 'name' | 'tools'>): string[] {
  const tools = toolList(s);
  return tools.length === 0 ? [`mcp__${s.name}`] : tools.map((t) => `mcp__${s.name}__${t}`);
}

/** 글 안의 `${NAME}` 자리표시자 이름들(처음 나온 순서, 겹치지 않게). 닫는 `}` 가 없는 `${` 부터는 보지 않는다. */
export function placeholderNames(text: string | null | undefined): string[] {
  const out: string[] = [];
  if (text == null) {
    return out;
  }
  let i = 0;
  while ((i = text.indexOf('${', i)) >= 0) {
    const e = text.indexOf('}', i);
    if (e < 0) {
      break;
    }
    const name = text.slice(i + 2, e).trim();
    if (name !== '' && !out.includes(name)) {
      out.push(name);
    }
    i = e + 1;
  }
  return out;
}

/**
 * 서버 설정에서 자리표시자가 풀리는 곳(주소·헤더·인자·명령)의 자리표시자 이름들.
 * Java 는 검증에만 명령을 보고 값 넘기기·「env 없음」 표시에서는 뺐다 — Claude Code 는 명령의 자리표시자도 푼다(실측).
 */
export function placeholdersOf(s: Pick<McpServer, 'url' | 'headers' | 'args' | 'command'>): string[] {
  return placeholderNames([s.url, s.headers, s.args, s.command].filter((x) => x != null).join('\n'));
}

/** 이 이름의 `${…}` 를 세션 환경으로 풀어 줘도 되는지: 환경변수 형식이고 앱 비밀 키(`SECRET_KEYS`)가 아니어야 한다. */
export function isAllowedPlaceholder(name: string): boolean {
  return ENV_NAME.test(name) && !isSecretKey(name);
}

function optional(s: string | null | undefined): string | null {
  return s == null || s.trim() === '' ? null : s.trim();
}

/**
 * 입력을 검증해 저장할 모양으로(공백 정리, 빈 글은 null, 유형은 소문자). 받을 수 없으면 {@link InputError}(Java 와 같은 글).
 * 비밀값 규칙: 인증·토큰·키류 헤더 값에는 반드시 `${ENV_NAME}` 자리표시자를 쓴다(실제 값은 `.env` 에만).
 */
export function validate(input: McpServerInput): McpServerValues {
  const v: McpServerValues = {
    name: (input.name ?? '').trim(),
    type: (input.type ?? '').trim().toLowerCase(),
    url: optional(input.url),
    command: optional(input.command),
    args: optional(input.args),
    headers: optional(input.headers),
    tools: optional(input.tools),
    description: optional(input.description),
    enabled: input.enabled ?? true,
  };
  for (const p of placeholdersOf(v)) {
    if (!isAllowedPlaceholder(p)) {
      throw new InputError(
        `자리표시자 '\${${p}}' 는 쓸 수 없습니다. 대문자·숫자·밑줄 이름의 환경변수만 쓸 수 있고, 앱 자신의 비밀(DB·GitHub 토큰 등)은 참조할 수 없습니다.`,
      );
    }
  }
  if (!NAME.test(v.name)) {
    throw new InputError('이름은 영소문자·숫자·하이픈 2~31자여야 합니다(도구 접두어 mcp__<이름>__ 로 쓰입니다).');
  }
  if (!TYPES.includes(v.type)) {
    throw new InputError('유형은 http, sse, stdio 중 하나여야 합니다.');
  }
  if (v.type === 'stdio') {
    if (v.command === null) {
      throw new InputError('stdio 서버는 실행 명령이 필요합니다(Windows 의 npx 는 명령 cmd, 인자 /c npx … 로).');
    }
  } else if (!(v.url !== null && (v.url.startsWith('http://') || v.url.startsWith('https://')))) {
    throw new InputError('URL 은 http:// 또는 https:// 로 시작해야 합니다.');
  }
  // 헤더는 유형과 무관하게 본다(stdio 로 바꾼 서버에 남은 헤더도 저장되고 구성 묶음으로 나간다).
  // 값에 완성된 자리표시자가 있어야 한다 — Java 는 `${` 가 들었는지만 봐서 `abc123${` 같은 값이 통과한다
  for (const [key, value] of headerMap(v)) {
    const k = key.toLowerCase();
    if (SECRET_HEADER_WORDS.some((w) => k.includes(w)) && placeholderNames(value).length === 0) {
      throw new InputError(`헤더 '${key}' 의 값에는 비밀값을 직접 쓰지 말고 \${ENV_NAME} 자리표시자를 쓰세요(실제 값은 .env).`);
    }
  }
  for (const t of toolList(v)) {
    if (!TOOL.test(t)) {
      throw new InputError(`도구 이름 '${t}' 에 쓸 수 없는 문자가 있습니다.`);
    }
  }
  return v;
}

/** 세션에 넘길 설정 한 건(Java `customNode` 와 같은 모양 + stdio 에도 `type`). 자리표시자는 풀지 않는다. */
export function serverConfig(s: McpServerValues): McpServerConfig {
  if (s.type === 'stdio') {
    return { type: 'stdio', command: (s.command ?? '').trim(), args: argList(s) };
  }
  const headers = Object.fromEntries(headerMap(s));
  return {
    type: s.type === 'sse' ? 'sse' : 'http',
    url: (s.url ?? '').trim(),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/** 모델에게 주는 MCP 도구 안내(시스템 프롬프트에 붙는다). Java `usageHint` 와 같은 글 — 설명의 줄바꿈만 한 칸으로 편다. */
export function usageHint(servers: readonly Pick<McpServer, 'name' | 'description'>[]): string {
  let out = `관리자가 등록한 MCP 도구를 쓸 수 있습니다: ${servers.map((s) => s.name).join(', ')}.\n`;
  for (const s of servers) {
    const d = (s.description ?? '').trim();
    out += `- ${s.name}: ${d === '' ? '관리자가 등록한 MCP 서버' : d.replace(/\s+/g, ' ')}\n`;
  }
  return `${out}도구 결과는 요약해서 전달하고, 조회에 실패하면 어떤 도구가 왜 실패했는지 한 줄로 적으세요.`;
}
