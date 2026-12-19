---
paths:
  - "server/scripts/build.ts"
  - "server/scripts/notices.ts"
  - "server/release/**"
  - ".github/workflows/release.yml"
  - "server/test/notices.test.ts"
  - "server/test/embedded-static.test.ts"
---

# 릴리스

릴리스는 실행 파일을 빌드해 GitHub 릴리스로 올리는 일이다.
코드는 아래에 있다.

- `scripts/build.ts`
- `scripts/notices.ts`
- `release/`
- `.github/workflows/release.yml`

## 빌드

빌드 명령은 `bun run build [--target=<Bun 대상>] [--outfile=…]` 다.

- `Bun.build({compile})` 를 같은 프로세스에서 부른다.
- Bun 을 자식으로 띄우지 않는다.
- 자동 `.env`/bunfig 읽기는 끈다.

### 화면 파일 넣기

**화면 파일을 실행 파일에 넣는다.**
화면 폴더는 `server/static` 이다. 코드에서는 `scripts/build.ts` 의 `STATIC_SOURCE` 다.

1. 화면 폴더의 파일마다 `import … with { type: 'file' }` 를 쓴 모듈을 만든다.
   모듈은 `.build/static-assets.ts` 이고 git 에서 뺀다.
2. 진입점 `.build/entry.ts` 를 만든다.
   진입점은 그 모듈을 `registerEmbeddedStatic` 으로 등록한 뒤 `main.ts` 를 동적으로 불러온다.
3. 진입점을 컴파일한다.

파일을 진입점으로 그냥 넘기면 Bun 이 HTML/JS 를 묶어 내용이 바뀐다. 실측한 일이다.

화면을 내주는 순서는 아래와 같다. 코드는 `http/app.ts` 다.

1. 화면 폴더. 소스 실행이거나 `DEV_AGENT_STATIC_DIR` 일 때다.
2. 넣은 화면. 코드는 core `http/embedded-static.ts` 다.
   - 목록에 있는 이름만 내준다.
   - ETag 는 내용 해시다.

넣을 때 지키는 것:

- **화면 앱 빌드가 없으면 실행 파일을 만들지 않는다.**
  - 화면 앱 빌드: `app/index.html`
  - 코드: `embeddedFiles`
- 빌드 부산물 `app/.vite/` 는 넣지 않는다.

### 제3자 고지

빌드는 실행 파일 옆에 `THIRD_PARTY_NOTICES.md` 를 쓴다.
들어가는 것은 아래와 같다.

- **빌드 메타 정보의 입력에서 실제로 묶은 패키지만**
  - 지금은 hono/drizzle-orm/claude-agent-sdk/@forgestead/agent-core 등이다.
  - 설치만 된 선택 의존성은 넣지 않는다.
  - 패키지에 NOTICE 파일이 있으면 라이선스 글 다음에 싣는다. Apache-2.0 4(d) 다. 지금은 공통 코어가 그렇다.
- 화면 앱이 묶은 패키지. React 등이다.
  - 화면 빌드가 남긴 `app/.vite/license.json` 에서 읽는다.
  - 코드: `webNotices`
- 화면에 넣은 외부 파일: `vendor/*` 의 LICENSE/VERSION.md
- Bun 런타임: 구성 요소 라이선스와 LGPL 소스 주소

새 의존성을 묶으면 저절로 들어간다.

## 대상

빌드 대상은 다섯이다.

| OS      | 아키텍처 | 비고                     |
|---------|----------|--------------------------|
| Linux   | x64      | `bun-linux-x64-baseline` |
| Linux   | arm64    |                          |
| macOS   | arm64    |                          |
| macOS   | x64      |                          |
| Windows | x64      | baseline                 |

- Linux x64 는 AVX2 없는 CPU 에서도 돈다.
- 다섯 다 이 PC 에서 교차 빌드된다. 실측했다.
- macOS 것은 ad-hoc 서명이 붙는다. 실측했다.
- 릴리스 파일 이름에는 버전을 붙이지 않는다. 예: `dev-agent-linux-x64`
  `releases/latest/download/…` 주소가 바뀌지 않게 하려는 것이다.

## 릴리스 워크플로

**릴리스 워크플로**는 `release.yml` 이다.
`v3.*` 태그에 돈다. v2.* 는 옛 판이다.
태그는 `tag.yml` 이 만든다. main 의 server CI 가 통과하고 그 버전의 태그가 없으면 태그와 릴리스(글은 병합한 PR)를
만들고 `release.yml` 을 그 태그로 부른다(`workflow_dispatch`, ref 가 태그면 아래 4 까지 한다).

1. 다섯 실행기가 각자 시험, 빌드, `--check` 를 한다.
   실행기는 ubuntu-latest/ubuntu-24.04-arm/macos-latest/macos-15-intel/windows-latest 다.
2. Linux x64 는 `release/check-systemd.sh` 로 유닛을 실제로 띄워 본다.
   - 화면을 본다.
   - 재시작: 코드 10 으로 끝나면 다시 뜨는지 본다.
   - 종료: 코드 0 으로 끝나면 안 뜨는지 본다.
3. 태그가 `server/package.json` 버전과 같아야 한다.
4. 릴리스가 없으면 **초안**으로 만들어 올린다(손으로 태그를 밀었을 때만 생긴다).
   노트는 사람이 PR 의 요약/변경/주의를 옮겨 적고 공개한다.

올리는 파일:

- 실행 파일 다섯
- `SHA256SUMS.txt`
- `INSTALL.md`
- `dev-agent.service`
- `THIRD_PARTY_NOTICES.md`
- `LICENSE.txt`, `NOTICE.txt`: 이 제품은 Apache-2.0 이라 배포할 때 함께 준다.

릴리스 파일을 바꾸는 PR 에서는 빌드/확인까지만 한다.
main 에서 손으로 돌릴 때(`workflow_dispatch`)도 같다.

## 설치 안내

설치 안내는 `release/INSTALL.md` 다. 사용자용이다.
다루는 것은 아래와 같다.

- 받기
- SHA256
- Claude Code 로그인
- 실행
- macOS 격리 표시
- Windows PC 보호
- 설정
- 옛 판에서 옮기기
- systemd
- 새 버전으로 바꾸기

## 서명과 공증

12-05 에 **서명/공증은 하지 않기로 했다**.

- 인증서 비용이 연 $400 안팎이다.
- 사용자가 Claude Code 를 쓰는 개발자라 첫 실행 한 단계는 안내로 넘긴다.

첫 실행 안내:

- macOS: `xattr -d com.apple.quarantine` 을 안내한다.
  또는 터미널에서 `curl` 로 받게 한다. 그러면 격리 표시가 붙지 않는다.
- Windows: 「추가 정보 -> 실행」을 안내한다.

나중에 서명한다면 알아 둘 것:

- 하드닝 런타임은 공증 조건이다. 옵션은 `--options runtime` 이다.
- 여기서 엔타이틀먼트 `com.apple.security.cs.allow-jit` 이 빠지면 앱은 뜬다.
  하지만 JIT 이 조용히 꺼져 약 17배 느려진다.
- 이 문제는 `--check` 로는 안 잡힌다.
- 실측: `bun:jsc` 의 `numberOfDFGCompiles` 가 1000000 이었다.
- 맨 실행 파일은 공증 티켓을 스테이플할 수 없다.

macOS/Windows 의 서비스 등록 파일은 아직 없다.

## 실행 파일 크기

**실행 파일 크기** 때문에 Claude Code 를 내장하지 않는다.

- Claude Code 실행 파일을 내장하면 456MB 가 된다.
- 그 파일 하나가 410MB 다. 실측했다.
- 대신 사용자가 설치한 Claude Code 를 가리킨다. 코드: `pathToClaudeCodeExecutable`
- 이렇게 하면 62~95MB 다.

## 버전

버전은 `server/package.json` 의 `version` 한 곳(major.minor.patch)에 둔다.
이 값이 상태 API(`/api/system/status`)를 거쳐 화면에 나온다.

- 상단바 배터리 왼쪽의 `v3.0.0`
- 설정 탭 시스템 카드

릴리스 태그도 이 번호다(`v<버전>`).

### 지나온 버전

1.x~2.x 는 Java 판, 3.0.0 부터 TypeScript 판(실행 파일 배포)이다.

3.0.0~3.1.6 은 태그와 릴리스 없이 지나간 전환 중 버전이다(PR #4~#24).
첫 `v3.*` 태그는 3.2.0 에 단다.

### 올리는 기준

| 자리      | 기준                                                                        |
|-----------|-----------------------------------------------------------------------------|
| **major** | 기존 설치가 그대로는 안 도는 변경: 설정 키/DB 스키마 비호환, 실행 방식 변경 |
| **minor** | 기능 추가: 화면/API/설정 추가, 하위 호환                                    |
| **patch** | 버그 수정, 문구, 내부 정리                                                  |

사용자에게 보이는 변경을 커밋할 때 같이 올린다.
문서만 고친 커밋은 그대로 둔다.
