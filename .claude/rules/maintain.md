---
paths:
  - "server/src/maintain/**"
  - "server/src/http/maintain-routes.ts"
  - "server/test/maintain*.test.ts"
  - "server/scripts/maintain-smoke.ts"
---

# 플랫폼 관리 (`maintain/`)

## 목적

플랫폼 자체를 고치려고 터미널에서 Claude Code 를 켜던 일을 화면 안으로 옮긴 것이다.

`MaintainService` 가 **이 소스 저장소를 작업 디렉터리로** 세션을 돌린다.
세션은 수정 단계, 출처 `maintain` 이다.
그래서 이 저장소의 CLAUDE.md 가 그 세션에도 읽힌다.

- worktree 가 없다. 그래서 한 번에 한 요청만 돈다.
- 대화마다 세션 하나를 이어 쓴다. 대화는 `maintain_turn.thread_id` 다.
- 이벤트 버스를 함께 쓴다. 세션 id 는 20억 + 차례 id 다.
- 화면 API 는 `http/maintain-routes.ts` 다.
- 설정은 `config/maintain.ts` 에 있고, 이름은 `MAINTAIN_*` 다.

## push 와 재시작

**세션은 push/재시작을 하지 않는다.**

- 재시작: 세션은 플랫폼의 자식 프로세스라 재시작하면 같이 죽는다.
  - 다시 뜰 때 진행 중 요청은 실패로 닫는다.
  - 꺼진 채 기동해도 닫는다.
  - 이어 하려면 「이어서 진행해 줘」로 같은 세션을 재개한다.
- push: 사람이 본 뒤 올린다.

엔진은 출처가 `maintain` 이면 아래처럼 한다.

- 코드: `agent/claude/tools.ts`.
- `git push` 를 막는다.
- 로컬 API 일부의 호출을 막는다. 목록은 `MAINTAIN_DENIED_APIS` 다.
- 사용자 MCP 를 싣지 않는다.

창의 버튼은 아래를 부른다.

| 버튼            | 부르는 것                |
|-----------------|--------------------------|
| 「푸시」        | `MaintainService.push()` |
| 「재시작 적용」 | `/api/system/restart`    |

- 「푸시」는 `git push -u origin <현재 브랜치>` 를 돌린다. 강제는 없다.
- 「재시작 적용」의 `busy` 에는 플랫폼 관리 요청이 포함된다.

## 켜지는 조건

소스 저장소로 판별되면 켜진다.

- 코드: `maintain/maintain.ts` 의 `isSourceRepo`.
- 판별 기준은 `.git` 과 `server/src/main.ts` 가 있는 것이다.
- `MAINTAIN_REPO_DIR` 가 비면 **홈과 그 위 폴더**에서 찾는다.
  `bun run dev` 는 `server/` 에서 돌기 때문이다.
- 실행 파일만 받은 설치는 꺼지고 버튼도 숨는다.
- 켜졌는지는 `GET /api/maintain` 의 `enabled` 로 본다.

## 허용 도구

허용 도구는 `MAINTAIN_TOOLS` 다.
기본 허용 도구에 아래 명령 **여섯만** 더했다.

```bash
bun test --no-env-file --cwd server
bun test --no-env-file --cwd web
bun run --no-env-file --cwd server typecheck
bun run --no-env-file --cwd server build
bun run --no-env-file --cwd web typecheck
bun run --no-env-file --cwd web build
```

- 화면 앱을 다시 빌드하면 떠 있는 플랫폼이 다음 요청부터 새 화면을 내준다.
- 파일 도구는 저장소와 임시 파일 자리 `<작업 디렉터리>/maintain-tmp` 안만 읽고 쓴다(3.8.2).
  - 스킬 본문 같은 임시 파일은 그 자리에 쓴다. 프롬프트가 경로를 알려 준다. 3.8.1 까지는 사용자 임시 폴더였다.
  - 서비스가 요청마다 그 폴더를 만들고 `writeDirs` 로 넘긴다. 조립의 `scratchDir` 다.
- 세션은 저장소 루트에서 돈다.
  명령 앞에 `cd` 를 붙이면 허용 규칙의 접두가 달라져 거부된다.

### `--no-env-file`

**`--no-env-file` 없이 bun 을 허용하지 말 것.**

Bun 은 실행한 폴더의 `.env` 를 읽는다.
그래서 아래 명령으로 토큰이 세션에 들어온다. PR #10 리뷰에서 실측했다.

```bash
bun --cwd server -e 'console.log(process.env.GITHUB_TOKEN)'
```

`bun run` 에 붙여도 스크립트 안에서 다시 띄운 bun 은 `.env` 를 읽는다.

`bun --no-env-file --cwd server test` 는 시험 실행기를 돌리지 않는다.
package.json 의 `test` 스크립트를 돌린다. PR #23 검수에서 실측했다.

- 그래서 시험은 실행기를 바로 부른다.
- 두 `test` 스크립트에도 `--no-env-file` 을 붙였다.
- `test/child-env.test.ts` 가 이를 확인한다.

## 금지 목록의 한계

**금지 목록 `MAINTAIN_DENIED_APIS` 는 명령 글자를 맞추는 것이라 완전하지 않다.**
아래 방법으로 빠져나갈 수 있다.

- 퍼센트 인코딩. `/api/mcp%2Dservers` 를 Hono 가 풀어 라우팅한다.
- `/./` 조각. curl 이 보내기 전에 정리한다.
- Origin 머리글 붙이기.

플랫폼 관리 세션은 소스를 고치고 시험을 돌리는 세션이라 원래 임의 코드를 돌릴 수 있다.
막아야 할 것을 세션 출처로 서버에서 가리는 방법은 아직 없다.

## 프롬프트

프롬프트는 `maintain/prompts.ts` 에 있고, 아래처럼 안내한다.

- 떠 있는 플랫폼은 `server/` 를 Bun 으로 실행한 것이다.
- `server/` 확인 명령:
  - `bun test --no-env-file --cwd server`
  - `bun run --no-env-file --cwd server typecheck`
- 화면 앱 확인 명령:
  - `bun test --no-env-file --cwd web`
  - `bun run --no-env-file --cwd web typecheck`
  - 그 뒤 `bun run --no-env-file --cwd web build`.
    떠 있는 플랫폼이 다음 요청부터 새 화면을 내준다.

## 「재시작 적용」 판정

「재시작 적용」을 띄울지는 `/api/maintain/status` 의 두 값으로 정한다.

- 값: `builtAt`, `restartNeeded`.
- 코드: `maintain/program.ts` 의 `devProgram`. 실행 파일이면 core `platform/running-build.ts` 의 `thisProgram` 그대로다.

아래 둘을 모두 만족하면 띄운다.

1. 감시자가 있다. 기준은 `DEV_AGENT_RUN_MODE=systemd` 다.
   없으면 「재시작」이 거부되니 띄우지 않는다.
2. 띄운 뒤 프로그램이 바뀌었다.

프로그램이 바뀌었는지는 실행 방식에 따라 다르게 본다.

| 실행 방식      | 바뀌었다고 보는 경우                                       |
|----------------|------------------------------------------------------------|
| 실행 파일로 돎 | 그 파일의 번호, 크기, 고친 시각이 띄울 때와 다르다         |
| 소스로 돎      | 두 폴더(아래)에서 가장 늦게 고친 파일이 띄운 뒤에 고쳐졌다 |

- 실행 파일은 시각만 보면 안 된다.
  `mv`, `cp -p` 로 넣은 옛 시각의 새 파일을 놓친다.
- 프로그램은 `main.ts` 맨 앞(DB 열기 전)에서 한 번 만들어 기동으로 넘긴다(3.7.2).
  만들 때 실행 파일 id 를 잡으니, 늦게 만들거나 부를 때마다 만들면 그 사이 넣은 새 파일을 놓친다.
- 소스로 돌 때 보는 폴더는 dev `server/src` 와 공통 코어의 `src` 둘이다. core 판만 바뀌어도 다시 띄워야 한다.
  - core 폴더는 `node_modules` 경로를 박지 않고 모듈 해석으로 찾아 링크를 푼다. `bun link` 여도 맞다.
- 보는 파일은 두 폴더의 코드와 글로 불러오는 파일(`.ts`, `.sql`, `.template`, `.json`)이다.

## git 과 Origin 확인

- 상태 조회 git 은 `GIT_OPTIONAL_LOCKS=0` 으로 돌린다.
  세션의 git 작업과 인덱스 잠금을 다투지 않게 하려는 것이다.
- 이슈 에이전트의 실행 차단 설정 `HARDENING` 은 쓰지 않는다.
  사용자의 저장소이고, 푸시가 사용자의 훅과 ssh 를 써야 하기 때문이다.
- 상태를 바꾸는 API 는 공통 Origin 확인을 받는다.
  - 대상: `POST /api/maintain`, `…/:id/abort`, `/push`.
  - 이유: 요청이 코드 수정 세션으로 이어진다.
    다른 사이트 페이지가 지시를 밀어 넣지 못하게 한다.

## 스킬

- 스킬 단계 키는 `maintain` 이다.
- 예전에 "전 단계"로 저장된 스킬은 네 단계가 명시돼 있다.
  그래서 플랫폼 관리 세션에는 실리지 않는다.
- 이것은 의도된 동작이다. 대상 프로젝트용 지침이 섞이지 않게 하려는 것이다.

## 지킬 동작

**지킬 동작**이다.

- 이 프로세스가 돌리지 않는 진행 중 요청은 중단하면 바로 닫는다.
- 시작 전 요청도 중단하면 바로 닫는다.
- 중단한 요청의 답도 길이 상한으로 자른다.

## 시험

**시험**은 `maintain` 이다. 실제 git 저장소와 bare 원격을 쓴다.

## `bun run maintain:smoke`

**`bun run maintain:smoke`** 는 임시 소스 저장소에서 실제로 돌린다.
임시 소스 저장소는 작은 git 저장소와 bare 원격이다.
엔진의 출처 규칙이나 스킬 주입을 고쳤으면 돌린다.

확인하는 것:

- haiku 로 고치고 커밋한다.
- 세션의 `git push` 가 막히는지.
- 플랫폼 관리 단계 스킬이 실려 지켜지는지.
- 창의 「푸시」 버튼.
- 중단.

토큰을 쓰므로 CI 에는 없다. 1~3분 걸린다.

## 한글 인자와 로컬 API

Windows 에서 Claude 의 Bash->curl **인자에 한글을 넣으면 서버가 깨진 바이트를 받는다**.
검색어는 heredoc 으로 stdin 에 넣는다(`--data-urlencode "q@-"`).
응답의 한글은 정상이다.

Claude Code WebFetch 는 localhost 를 거부하고, 세션에 따라 도구 자체가 없을 수 있다.
로컬 API 는 curl 로 부른다.

Git Bash `curl` 로 한글 폼을 보내면 깨진다. 테스트 클라이언트 문제다.
API 검증은 Python urllib 로 한다.

디버그 출력에서 `python -I` 로 한글을 print 하면 깨져 보인다.
바이트로 확인하거나, 파일로 저장해 UTF-8 로 읽는다.

로컬 API 시간 재기:

로컬 API 시간을 `localhost` 로 재면 IPv6 시도 때문에 2초가 더 붙는다.
서버는 127.0.0.1 에만 붙는다.

`127.0.0.1` 로 잴 것. 파일 조회 0.09초를 3.9초로 오판한 적이 있다.
