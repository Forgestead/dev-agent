import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { describe, expect, test } from 'bun:test';

import {
  allowedTools,
  argList,
  headerMap,
  isAllowedPlaceholder,
  type McpServerInput,
  placeholderNames,
  placeholdersOf,
  serverConfig,
  usageHint,
  validate,
} from '../src/mcp/mcp-server.ts';

/** Java `McpServerValidationTest`·`McpPlaceholderSecurityTest`(검증 부분)·`McpCustomOnlyTest`(이름 예약 없음)를 옮긴 것 + TS 에서 더한 규칙. */

const http = (name: string, url: string | null, headers: string | null = null, tools: string | null = null): McpServerInput => ({
  name,
  type: 'http',
  url,
  headers,
  tools,
});

const stdio = (command: string | null, args: string | null = null): McpServerInput => ({ name: 'files', type: 'stdio', command, args });

/** 검증 실패면 그 글, 통과하면 null(Java `validate` 의 반환과 같은 모양으로 본다). */
function error(input: McpServerInput): string | null {
  try {
    validate(input);
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(InputError);
    return (e as Error).message;
  }
}

describe('검증: 이름·유형·주소', () => {
  test('이름은 영소문자·숫자·하이픈, 주소는 http(s)', () => {
    expect(error(http('Bad_Name', 'http://x/mcp'))).not.toBeNull();
    expect(error(http('jira', 'ftp://x'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp'))).toBeNull();
    expect(error(http('j', 'http://x/mcp'))).not.toBeNull();
    expect(error(http('a'.repeat(31), 'http://x/mcp'))).toBeNull();
    expect(error(http('a'.repeat(32), 'http://x/mcp'))).not.toBeNull();
    expect(error(http('-jira', 'http://x/mcp'))).not.toBeNull();
    expect(error(http('jira\n', 'http://x/mcp'))).toBeNull();
    expect(error(http('ji\nra', 'http://x/mcp'))).not.toBeNull();
    expect(error(http('jira', null))).toBe('URL 은 http:// 또는 https:// 로 시작해야 합니다.');
    expect(error({ name: 'jira', type: 'ws', url: 'http://x' })).toBe('유형은 http, sse, stdio 중 하나여야 합니다.');
  });

  test('예전 내장 서버 이름도 쓸 수 있다(TC-014)', () => {
    for (const name of ['opensearch', 'postgres', 'k3s-ops', 'playwright']) {
      expect(error(http(name, 'http://localhost:9/mcp'))).toBeNull();
    }
  });

  test('정리: 공백을 걷고 빈 글은 null, 유형은 소문자, 사용 여부 기본은 켜짐', () => {
    expect(
      validate({
        name: ' jira ',
        type: ' SSE ',
        url: ' https://x/mcp ',
        headers: '  ',
        tools: '',
        description: ' 이슈 조회 ',
        command: null,
      }),
    ).toEqual({
      name: 'jira',
      type: 'sse',
      url: 'https://x/mcp',
      command: null,
      args: null,
      headers: null,
      tools: null,
      description: '이슈 조회',
      enabled: true,
    });
    expect(validate({ ...http('jira', 'http://x'), enabled: false }).enabled).toBe(false);
  });
});

describe('검증: 비밀값은 ${ENV} 자리표시자로만', () => {
  test('인증·토큰·키류 헤더에 값을 직접 쓰면 거부', () => {
    expect(error(http('jira', 'http://x/mcp', 'Authorization: Bearer abc123'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-Api-Key: abc123'))).toBe(
      "헤더 'X-Api-Key' 의 값에는 비밀값을 직접 쓰지 말고 ${ENV_NAME} 자리표시자를 쓰세요(실제 값은 .env).",
    );
    for (const h of ['X-Auth-Token: x', 'Cookie: s=1', 'X-Client-Secret: x', 'proxy-authorization: x']) {
      expect(error(http('jira', 'http://x/mcp', h)), h).not.toBeNull();
    }
    expect(error(http('jira', 'http://x/mcp', 'Authorization: Bearer ${JIRA_MCP_TOKEN}\nAccept: application/json'))).toBeNull();
  });

  test('닫히지 않은 ${ 나 빈 자리표시자로는 통과하지 못한다(Java 는 `${` 가 들었는지만 봐서 통과한다)', () => {
    expect(error(http('jira', 'http://x/mcp', 'Authorization: Bearer abc123${'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'Authorization: abc123${}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'Authorization: ${ }'))).not.toBeNull();
  });

  test('stdio 서버에 남은 헤더도 본다(저장되고 구성 묶음으로 나가므로)', () => {
    expect(error({ ...stdio('node'), headers: 'Authorization: Bearer abc123' })).not.toBeNull();
    expect(error({ ...stdio('node'), headers: 'Authorization: Bearer ${MY_TOKEN}' })).toBeNull();
  });

  test('앱 비밀을 가리키는 자리표시자는 헤더·주소·인자·명령 어디에서도 거부', () => {
    expect(error(http('jira', 'http://x/mcp', 'X-Leak: ${GITHUB_TOKEN}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-Leak: ${DB_PASSWORD}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-Leak: ${spring.datasource.password}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-Leak: ${github.token}'))).not.toBeNull();
    expect(error(http('jira', 'http://evil/?t=${GITHUB_TOKEN}'))).not.toBeNull();
    expect(error(stdio('node', 'srv.js\n--pw=${SPRING_DATASOURCE_PASSWORD}'))).not.toBeNull();
    expect(error(stdio('node', '${db_password}'))).not.toBeNull();
    expect(error(stdio('${TELEGRAM_BOT_TOKEN}'))).not.toBeNull();
    // 대소문자만 바꾼 이름도(Windows 환경변수는 대소문자를 가리지 않는다)
    expect(error(stdio('node', '${Github_Token}'))).not.toBeNull();
  });

  test('환경변수 형식이 아닌 이름은 거부(기본값 문법 포함)', () => {
    expect(error(http('jira', 'http://x/mcp', 'X-A: ${my.prop}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-A: ${lower_case}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-A: ${GITHUB_TOKEN:-x}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-A: ${${GITHUB_TOKEN}}'))).not.toBeNull();
  });

  test('GitHub 토큰 자리표시자: 거부하고 이유를 알린다', () => {
    expect(error(http('jira', 'http://x/mcp', 'Authorization: Bearer ${GITHUB_TOKEN}'))).not.toBeNull();
    // gh 토큰은 사용자의 것이라 받는다 — 이슈·질의 세션에서는 자격 차단이 값을 지운다(platform/credential-block.ts)
    expect(error(http('github', 'http://x/mcp', 'Authorization: Bearer ${GH_TOKEN}'))).toBeNull();
    expect(isAllowedPlaceholder('GH_TOKEN')).toBe(true);
    expect(error(http('jira', 'http://x/mcp?t=${GITHUB_TOKEN}'))).not.toBeNull();
    expect(error(stdio('node', 'srv.js\n${GITHUB_TOKEN}'))).not.toBeNull();
    expect(error(http('jira', 'http://x/mcp', 'X-Leak: ${GITHUB_TOKEN}'))).toBe(
      "자리표시자 '${GITHUB_TOKEN}' 는 쓸 수 없습니다. 대문자·숫자·밑줄 이름의 환경변수만 쓸 수 있고, 앱 자신의 비밀(DB·GitHub 토큰 등)은 참조할 수 없습니다.",
    );
  });

  test('일반 환경변수 자리표시자는 받는다', () => {
    expect(error(http('jira', 'http://x/mcp', 'X-Api-Key: ${MY_API_KEY}'))).toBeNull();
    expect(error(stdio('node', 'srv.js\n${MY_API_KEY}'))).toBeNull();
    expect(error(stdio('${TOOLS_DIR}/srv'))).toBeNull();
    expect(isAllowedPlaceholder('MY_API_KEY')).toBe(true);
    expect(isAllowedPlaceholder('GITHUB_TOKEN')).toBe(false);
    expect(isAllowedPlaceholder('_X')).toBe(false);
  });

  test('자리표시자 이름 뽑기: 처음 나온 순서, 겹치지 않게', () => {
    expect(placeholderNames('Bearer ${JIRA_MCP_TOKEN} http://${HOST}/x ${JIRA_MCP_TOKEN}')).toEqual(['JIRA_MCP_TOKEN', 'HOST']);
    expect(placeholderNames('a ${ X } ${} ${Y')).toEqual(['X']);
    expect(placeholderNames(null)).toEqual([]);
    // 명령도 본다(Claude Code 가 명령의 자리표시자도 푼다 — Java 는 값 넘기기에서 명령을 뺐다)
    expect(placeholdersOf({ url: null, headers: 'A: ${H}', args: '${A}', command: '${C}/srv' })).toEqual(['H', 'A', 'C']);
  });
});

describe('허용 도구·인자·세션 설정', () => {
  test('도구를 지정하면 도구별, 비우면 서버 단위', () => {
    expect(allowedTools(validate(http('jira', 'http://x/mcp')))).toEqual(['mcp__jira']);
    const some = validate(http('jira', 'http://x/mcp', null, 'get_issue, search_issues\nlist_projects'));
    expect(allowedTools(some)).toEqual(['mcp__jira__get_issue', 'mcp__jira__search_issues', 'mcp__jira__list_projects']);
    expect(error(http('jira', 'http://x/mcp', null, 'get issue;rm'))).toBe("도구 이름 'issue;rm' 에 쓸 수 없는 문자가 있습니다.");
  });

  test('stdio 는 명령이 있어야 하고 인자는 줄마다 하나', () => {
    expect(error(stdio(null))).not.toBeNull();
    expect(error(stdio('  '))).not.toBeNull();
    const s = validate(stdio('cmd', '/c\nnpx\n\n-y\r\n @modelcontextprotocol/server-filesystem '));
    expect(argList(s)).toEqual(['/c', 'npx', '-y', '@modelcontextprotocol/server-filesystem']);
  });

  test('세션 설정: 자리표시자는 풀지 않고 그대로 넘긴다', () => {
    expect(serverConfig(validate(stdio('node', 'srv.js\n--key=${MY_API_KEY}')))).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['srv.js', '--key=${MY_API_KEY}'],
    });
    expect(serverConfig(validate(http('jira', 'http://x/mcp', 'Authorization: Bearer ${JIRA_TOKEN}\nbad line\nAccept: a:b')))).toEqual({
      type: 'http',
      url: 'http://x/mcp',
      headers: { Authorization: 'Bearer ${JIRA_TOKEN}', Accept: 'a:b' },
    });
    expect(serverConfig(validate({ name: 'wiki', type: 'sse', url: 'http://x/sse' }))).toEqual({ type: 'sse', url: 'http://x/sse' });
    expect(headerMap({ headers: 'A: 1\nA: 2' })).toEqual(new Map([['A', '2']]));
  });

  test('모델 안내: 서버 이름과 설명(없으면 기본 문구)', () => {
    expect(
      usageHint([
        { name: 'jira', description: '이슈\n조회' },
        { name: 'wiki', description: null },
      ]),
    ).toBe(
      '관리자가 등록한 MCP 도구를 쓸 수 있습니다: jira, wiki.\n' +
        '- jira: 이슈 조회\n' +
        '- wiki: 관리자가 등록한 MCP 서버\n' +
        '도구 결과는 요약해서 전달하고, 조회에 실패하면 어떤 도구가 왜 실패했는지 한 줄로 적으세요.',
    );
  });
});
