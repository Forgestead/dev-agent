import { isSafeApiUrl, type TelegramConfig } from '../../config/telegram.ts';
import { type TelegramApi, TelegramApiError } from './api.ts';

/** 실패 글에 싣는 Telegram description 의 최대 글자 수. */
export const MAX_DESCRIPTION_CHARS = 200;
/** 응답 본문 상한(바이트). 넘으면 실패(메모리 보호). */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/**
 * 주소 경로에 그대로 넣어도 되는 토큰 글자(BotFather 토큰은 `숫자:영숫자_-`). 그 밖의 글자(공백·줄바꿈·`/`·`?`·`#`)가 든 토큰은
 * 보내지 않는다 — fetch 는 그런 주소를 고쳐서(공백 인코딩·줄바꿈 제거) 그대로 보내고, `/`·`?` 는 경로의 뜻을 바꾼다.
 */
const TOKEN_FORMAT = /^[A-Za-z0-9:_-]+$/;
/** 원인 오류의 `code` 를 글에 실어도 되는 모양(Bun 의 `ConnectionRefused` 같은 이름만). */
const CODE_FORMAT = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export interface TelegramHttpApiOptions {
  /** 시험용: fetch 를 바꿔 끼운다. */
  readonly fetch?: typeof fetch;
  /** 시험용: 응답 크기 상한을 줄인다. */
  readonly maxResponseBytes?: number;
}

/**
 * fetch 로 Bot API 를 부른다(POST JSON, Java `TelegramHttpApi`). 토큰은 주소 경로에만 쓰이고 오류 글·로그에 싣지 않는다 —
 * 실패는 메서드 이름·상태·description(200자)·원인 오류의 이름만으로 {@link TelegramApiError} 를 던진다(`cause` 없음).
 * 호출마다 상한(`timeoutMs`)이 요청 시작부터 본문 끝까지를 묶는다. 넘겨주는 응답(3xx)은 따라가지 않는다(실패로 본다).
 */
export class TelegramHttpApi implements TelegramApi {
  readonly #token: string;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #maxResponseBytes: number;

  constructor(config: TelegramConfig, options: TelegramHttpApiOptions = {}) {
    this.#token = config.botToken ?? '';
    this.#base = config.apiUrl;
    this.#fetch = options.fetch ?? fetch;
    this.#maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  }

  async call(method: string, params: Readonly<Record<string, unknown>>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!isSafeApiUrl(this.#base)) {
      throw fail(method, 'api-url 은 https 만 허용합니다', 0, 0);
    }
    if (!TOKEN_FORMAT.test(this.#token)) {
      throw fail(method, '토큰 형식이 올바르지 않습니다(TELEGRAM_BOT_TOKEN)', 0, 0);
    }
    if (signal?.aborted) {
      throw fail(method, '중단됨', 0, 0);
    }
    // 호출마다 따로 끊는 장치: 상한 타이머와 바깥 signal 이 이것을 켠다. 끝나면 둘 다 떼어 낸다 — 수신 루프의 signal 은 오래 살아
    // 있으므로 호출마다 듣는 것을 남기지 않는다.
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        abort.abort();
      },
      Math.max(1, timeoutMs),
    );
    // unref 하지 않는다: 끝나면 지우고, Windows 의 Bun 은 unref 한 타이머만 남은 기다림을 풀지 않았다(platform/deadline.ts)
    const onAbort = () => abort.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let headersReceived = false;
    let status = 0;
    let bytes: Uint8Array | null;
    try {
      const response = await this.#fetch(`${this.#base}/bot${this.#token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        redirect: 'manual',
        signal: abort.signal,
      });
      headersReceived = true;
      status = response.status;
      bytes = await readCapped(response, this.#maxResponseBytes);
    } catch (e) {
      // 오류 글·cause 를 쓰지 않는다 — 이름만(fetch 오류에는 토큰이 든 주소가 실릴 수 있다)
      if (signal?.aborted) {
        throw fail(method, '중단됨', 0, 0);
      }
      if (timedOut) {
        throw fail(method, headersReceived ? '응답 본문 시간 초과' : '연결 실패(TimeoutError)', 0, 0);
      }
      throw fail(method, `연결 실패(${errorName(e)})`, 0, 0);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (bytes === null) {
      throw fail(method, `응답이 너무 큽니다(HTTP ${status})`, status, 0);
    }
    return this.#parse(method, status, bytes);
  }

  #parse(method: string, status: number, bytes: Uint8Array): unknown {
    let root: unknown = null;
    try {
      root = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      root = null;
    }
    const r = typeof root === 'object' && root !== null && !Array.isArray(root) ? (root as Record<string, unknown>) : null;
    if (status === 200 && r !== null && r.ok === true) {
      return r.result ?? null;
    }
    const desc = typeof r?.description === 'string' ? r.description : '';
    const parameters = r?.parameters;
    const retry = typeof parameters === 'object' && parameters !== null ? (parameters as Record<string, unknown>).retry_after : undefined;
    const retryAfter = typeof retry === 'number' && Number.isSafeInteger(retry) && retry > 0 ? retry : 0;
    throw fail(method, `HTTP ${status}${desc.trim() === '' ? '' : ` ${this.#clean(desc)}`}`, status, retryAfter);
  }

  /** description 에서 토큰을 가리고 자른다. */
  #clean(desc: string): string {
    const s = this.#token === '' ? desc : desc.replaceAll(this.#token, '***');
    return s.length <= MAX_DESCRIPTION_CHARS ? s : `${s.slice(0, MAX_DESCRIPTION_CHARS)}…`;
  }
}

function fail(method: string, what: string, status: number, retryAfterSeconds: number): TelegramApiError {
  return new TelegramApiError(`Telegram ${method} 실패: ${what}`, status, retryAfterSeconds);
}

/** 원인 오류의 이름(+ 이름 모양의 `code`). 오류 글은 쓰지 않는다. */
function errorName(e: unknown): string {
  if (!(e instanceof Error)) {
    return 'Error';
  }
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' && CODE_FORMAT.test(code) && code !== e.name ? `${e.name}: ${code}` : e.name;
}

/** 본문을 상한까지만 읽는다. 상한을 넘으면 읽기를 멈추고(연결을 닫는다) null. */
async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  if (response.body === null) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
