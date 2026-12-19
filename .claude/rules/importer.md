---
paths:
  - "server/src/importer/**"
  - "server/test/importer*.test.ts"
  - "server/test/fixtures/java-2.8-schema.sql"
---

# 데이터 이전

데이터 이전은 옛 설치의 DB 를 새 판 DB 로 옮긴다.
코드는 `importer/` 에 있다.
명령은 `dev-agent --import <원본> [--replace]` 다.

- 옛 설치는 1.x~2.x 판이고 PostgreSQL 을 쓴다.
- 옮길 곳은 실행한 폴더의 `dev-agent.db` 다. 이 폴더를 홈이라 부른다.
- 옮기고 나면 끝낸다. 서버는 띄우지 않는다.

| 종료 코드 | 뜻                      |
|----------:|-------------------------|
|         0 | 옮김                    |
|         1 | 못 옮김. DB 는 그대로다 |

## 원본

원본은 `legacy-home.ts` 의 `resolveSource` 가 정한다.
원본으로 줄 수 있는 것은 두 가지다.

- 주소: `postgres://사용자@호스트:포트/DB`
  - 비밀번호는 주소 대신 `PGPASSWORD` 로 줄 수 있다.
- 옛 홈 폴더: 그 폴더 `.env` 를 본다.
  - `DB_URL` 이 있으면 그 DB 다. `DB_URL` 은 jdbc 주소다.
  - 이때 `DB_USERNAME`, `DB_PASSWORD` 도 쓴다.
  - `DB_URL` 이 없으면 내장 DB 다. 폴더는 `pgdata-embedded/` 다.
  - 내장 DB 포트는 `DB_EMBEDDED_PORT` 이고, 기본 54329 다.

**`DB_*` 는 옛 홈의 `.env` 에서만** 읽는다.
서버 배포는 DB_URL 을 기동 때 만들므로 주소로 준다.

## 내장 DB 띄우기

내장 DB 가 꺼져 있으면 잠깐 띄웠다가 내린다.

- 옛 홈의 zonky 바이너리를 쓴다: `pg-bin/PG-<해시>/bin/pg_ctl`
- 여럿이면 `PG_VERSION` 과 주 버전이 같은 것을 쓴다.
- 빈 포트와 127.0.0.1 에 띄운다.

내장 DB 가 이미 떠 있을 수도 있다.
옛 앱이 강제 종료돼 서버만 남은 경우다.
이때는 그대로 붙되 `data_directory` 가 그 폴더인지 확인한다.

**띄운 서버를 남기지 않는다.**

- 띄우기가 실패해도 내린다.
  pg_ctl 이 90초 기다리다 포기해도 서버는 긴 복구로 계속 뜨는 중일 수 있다.
- 중단 신호를 받으면 띄우기가 끝나기를 기다린 뒤 내린다.
  - 중단 신호는 Ctrl+C/SIGTERM 이다.
  - 그 뒤 130/143 으로 끝낸다.
  - pg_ctl 이 서버를 터미널에서 떼어 내서 신호가 서버에 닿지 않는다.
  - 기다리는 동안 본 흐름은 끝내지 않는다. 먼저 끝내면 서버가 남는다.

**`pg_ctl` 은 출력을 받지 않고 돌린다.**

- Windows 에서 `pg_ctl start` 가 띄운 서버가 파이프를 물려받을 수 있다.
  그러면 출력을 기다리는 동안 끝나지 않는다.
- 실패 이유는 서버 로그(`-l`)로 본다.

## 겹침 막기

- 이 홈의 화면 포트를 잡아 둔 채 옮긴다. 기동과 같은 「포트 -> DB」 순서다.
- 옛 홈을 받았으면 옛 앱의 `ADMIN_PORT` 가 열려 있을 때 멈춘다.
  실행 중인 DB 를 옮기면 그 뒤의 기록이 빠진다.
- 원본에 붙은 뒤에 이 홈의 DB 를 연다.
  붙지 못하면 빈 DB 파일도 남기지 않는다.

## 읽기

읽기는 `postgres.ts` 가 한다.
Bun.SQL 로 `REPEATABLE READ READ ONLY` 트랜잭션 하나에서 읽는다.

**주소의 부분(호스트/포트/DB/사용자)을 옵션으로도 준다.**

- Bun.SQL 은 `PGDATABASE` 를 주소의 DB 이름보다 앞세운다.
- 주소에 없는 부분은 `PGHOST`, `PGUSER` 에서 채운다.
- 주소에 DB 이름이 없으면 사용자 이름을 쓴다.
  pgjdbc/libpq 와 같다. `postgres` 가 아니다.

읽는 방식:

- 이어 읽기는 키 순서 묶음으로 한다. 한 묶음은 500행이다.
- 키 값은 글로 넘겨 원본 형식으로 `cast` 한다. BIGINT 는 글로 온다.
- 순번은 저장점 안에서 읽는다. 순번은 `pg_sequence_last_value` 로 읽는다.
  실패해도 트랜잭션이 깨지지 않게 하려는 것이다.

## 쓰기

쓰기는 `importer.ts`, `plan.ts` 가 한다.

### 옮길 테이블과 컬럼

- 옮길 테이블/컬럼은 **`db/schema.ts` 에서 읽는다**.
  - 읽는 방법은 Drizzle `getTableConfig` 다.
  - 그래서 컬럼을 더해도 이전기에서 할 일이 없다.
  - 원본에 없는 컬럼은 기본값이 된다.
- 새 테이블은 `plan.ts` 의 `ORDER` 에 넣는다. 빠지면 시험이 실패한다.
- 옮길 테이블 목록은 처음 쓸 때 만든다. 코드는 `targetTablesOf` 다.
  - 모듈을 불러올 때 만들면 문제가 생긴다.
  - 옮길 수 없는 형식의 컬럼이 생겼을 때 앱 기동이 실패한다.
- 초 단위 시각은 `timestamp_s` 다.
  스키마에서 `integer({mode:'timestamp'})` 로 쓴 컬럼이다.

### 멈추는 경우

- 원본에 `bot_setting` 이 없으면 멈춘다. 엉뚱한 DB/스키마라는 뜻이다.
  - 그냥 두면 0건을 「옮겼다」 한다.
  - `--replace` 면 지금 데이터를 지운다.
- 꼭 있어야 할 컬럼이 원본에 없으면 쓰기 전에 멈춘다.
- 이 홈의 DB 에 데이터가 있으면 멈춘다. `--replace` 면 바꾼다. 아래 `--replace` 절을 본다.

### 트랜잭션과 id

- 트랜잭션 하나로 쓴다.
  - 중간에 실패하면 시작 전 그대로다.
  - SQLite 가 스스로 되돌린 오류면 ROLLBACK 하지 않는다.
- id 는 그대로 옮긴다.
- 원본 순번이 더 앞서 있으면 그 번호까지 쓴 것으로 `sqlite_sequence` 에 적는다.

### 옛 이름과 값 바꾸기

옛 판이 기동 때 바꾸던 옛 이름/값을 옮기면서 바꾼다.

| 대상           | 옛 것          | 새 것          | 코드              |
|----------------|----------------|----------------|-------------------|
| 컬럼           | `issue_iid`    | `issue_number` | `RENAMED_COLUMNS` |
| 컬럼           | `mr_url`       | `pr_url`       | `RENAMED_COLUMNS` |
| 활동 로그 값   | `GITLAB`       | `REMOTE`       | `VALUE_CHANGES`   |
| 작업 공간 권한 | read/edit/full | ask/bypass     | `VALUE_CHANGES`   |

### `--replace`

`--replace` 면 사본을 뜬 뒤 바꾼다.

- 사본 이름은 `dev-agent.db.before-import-<시각>` 이다.
- 시각을 붙여 앞 사본을 덮지 않는다.
- 두 번 바꾸면 첫 사본에만 원래 데이터가 있다.
- 새 판을 한 번 띄웠으면 기본 스킬/시작 알림이 있다. 그래서 `--replace` 가 필요하다.

### 마무리

- 끝에 `bot_setting.imported_from` 을 남긴다. 담는 것은 원본과 시각이다.
- 옮긴 뒤에 난 오류는 실패로 알리지 않는다. 옮긴 뒤란 SQLite COMMIT 뒤다.
  - 원본 연결 닫기, 임시 서버 내리기에서 난 오류다.
  - 결과와 경고를 내고 0 으로 끝낸다.

### SQLite 문장

**여기서는 `sqlite.query()` 를 쓰지 않는다.** 대신 아래를 쓴다.

- **`prepare` + `finalize`**: `withStatement` 로 쓴다.
- `sqlite.run`

이유는 아래와 같다.

- 테이블마다 SQL 이 달라 Bun 의 문장 캐시를 넘긴다. 캐시는 20개다.
- 넘친 문장이 정리되지 않아 `close()` 가 "database is locked" 로 실패했다. 실측한 일이다.

## 설치 점검과의 연결

설치 점검의 DB 항목은 옮기지 않은 내장 DB 설치를 잡는다.

- 홈에 `pgdata-embedded/` 가 있는데 `imported_from` 이 없으면 warn 을 낸다.
- 안내 명령은 `dev-agent --import . --replace` 다.
- 내장 DB 를 쓰던 설치는 `.env` 에 옛 DB 키가 없다.
  그래서 옛 설정 키 항목이 잡지 못한다.
- `--replace` 인 이유: 설치 점검이 돈다는 것은 새 판이 이미 떠서 기본 데이터를 만들었다는 뜻이다.

옛 DB 키 안내에는 두 가지를 적었다. 안내는 `boot/legacy-env.ts` 에 있다.

- 옮기는 명령
- 「옮겼으면 이 줄을 지우라」

## 옮기지 않는 것

- `.env`: 키 이름이 같으니 옛 것을 그대로 둔다.
- 작업 디렉터리의 파일: 질의 첨부, 되돌리기 지점, worktree.
  `ISSUE_WORK_DIR` 를 같은 곳으로 두면 그대로 쓴다.
- 옛 DB 폴더: 지우지 않는다.

지금 판에 없는 테이블/컬럼은 보고서에 이름만 남긴다.

## 확인

단위 시험은 `importer*.test.ts` 다. 가짜 원본을 쓴다.

### 실제 PostgreSQL 시험

`importer-pg.test.ts` 는 실제 PostgreSQL 로 돈다.

- `SLOW_TESTS=1` 이고 실행 파일이 있을 때 돈다.
- 옛 홈을 흉내 내어 옛 판 스키마를 그대로 싣는다.
  스키마 파일은 `test/fixtures/java-2.8-schema.sql` 이다.
- 그 뒤 명령줄 `--import` 를 부른다.
- CI 의 Ubuntu/Windows 에서 돈다. macOS 실행기에는 PostgreSQL 이 없어 건너뛴다.

실행 파일은 아래에서 찾는다.

- `PG_BIN`
- `PGBIN`
- `pg_config`
- Homebrew
- `/usr/lib/postgresql/*/bin`

### 손 확인

macOS 에서 손으로 확인했다.
실제 옛 판 2.8.0 으로 만든 데이터를 옮겼다. 그 옛 판의 내장 PostgreSQL 은 16.4 다.
화면 API 가 옛 판과 같은 응답을 내는 것까지 확인했다.
