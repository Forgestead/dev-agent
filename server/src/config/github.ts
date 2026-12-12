import { isBlank } from '@forgestead/agent-core/config/env.ts';

/**
 * GitHub 연동 설정. 토큰은 fine-grained PAT 이고 `.env` 의 `GITHUB_TOKEN` 에만 둔다.
 * 토큰이 비어도 기동된다(설치 점검이 원인을 알려 준다). **토큰을 로그·오류 글·응답에 싣지 말 것.**
 */
export interface GitHubConfig {
  /** fine-grained PAT. 없으면 null. */
  readonly token: string | null;
  /** REST API 기준 주소(끝 `/` 없음). */
  readonly apiUrl: string;
  /** 이슈 본문·코멘트 작성자가 OWNER/MEMBER/COLLABORATOR 일 때만 처리·프롬프트 반영(기본 켜짐). */
  readonly trustedAuthorsOnly: boolean;
}

export const DEFAULT_API_URL = 'https://api.github.com';

/** api-url 정책: https 만 허용. 시험용 가짜 서버를 위해 localhost·127.0.0.1 의 http 는 허용하되 설치 점검이 경고한다. */
export type ApiUrlPolicy = 'OK' | 'LOCAL_HTTP' | 'INSECURE';

export function githubConfig(token: string | undefined, apiUrl: string | undefined, trustedAuthorsOnly = true): GitHubConfig {
  return {
    token: isBlank(token) ? null : token.trim(),
    apiUrl: isBlank(apiUrl) ? DEFAULT_API_URL : apiUrl.trim().replace(/\/+$/, ''),
    trustedAuthorsOnly,
  };
}

export function apiUrlPolicy(config: GitHubConfig): ApiUrlPolicy {
  let url: URL;
  try {
    url = new URL(config.apiUrl);
  } catch {
    return 'INSECURE';
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'https:' && host !== '') {
    return 'OK';
  }
  if (url.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
    return 'LOCAL_HTTP';
  }
  return 'INSECURE';
}

/**
 * 웹·git 호스트 기준 주소(끝 `/` 없음). 공개 API 주소면 https://github.com,
 * 그 밖(GitHub Enterprise 의 `https://host/api/v3` 등)이면 API 주소에서 `/api/v3` 나 `api.` 접두를 뗀다.
 */
export function webBase(config: GitHubConfig): string {
  const base = config.apiUrl;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return base;
  }
  const host = url.hostname;
  if (host.toLowerCase() === 'api.github.com') {
    return 'https://github.com';
  }
  if (base.endsWith('/api/v3')) {
    return base.slice(0, -'/api/v3'.length);
  }
  const port = url.port === '' ? '' : `:${url.port}`;
  return `${url.protocol}//${host.startsWith('api.') ? host.slice(4) : host}${port}`;
}

/** `owner/repo` → git clone 주소. */
export function cloneUrl(config: GitHubConfig, repo: string): string {
  return `${webBase(config)}/${repo}.git`;
}

/** `owner/repo` → 저장소 웹 주소. */
export function repoUrl(config: GitHubConfig, repo: string): string {
  return `${webBase(config)}/${repo}`;
}
