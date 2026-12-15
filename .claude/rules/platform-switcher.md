---
paths:
  - "server/src/config/peers.ts"
  - "server/src/api/peers.ts"
  - "server/src/main.ts"
  - "server/test/peers.test.ts"
  - "web/src/ui/PlatformSwitcher.tsx"
  - "web/src/ui/platform-switch.ts"
  - "web/test/platform-switch.test.ts"
  - "e2e/core/platform-switcher.spec.ts"
  - "e2e/scripts/start-app.sh"
---

# 플랫폼 전환 메뉴

상단바 브랜드 옆의 「플랫폼 전환」 단추다. 이 PC 에 떠 있는 Research Agent, Video Agent 로 옮겨 간다.
세 제품이 같은 모양의 메뉴를 쓴다.
찾는 규칙(알림 파일, pid, 확인 호출)은 core 규칙 `peers.md` 에 있다.

## 서버

- `config/peers.ts` 의 `peersConfig` 가 `FORGESTEAD_RUN_DIR`, `FORGESTEAD_PEERS` 를 읽는다. 세 제품이 같이 쓰는 키다.
- `boot/services.ts` 가 core `peerRoutes` 를 단다. 경로는 `GET /api/platforms`, `GET /api/platforms/self` 다.
  연동 카드의 `GET /api/platform` 과 다른 경로다.
- `main.ts` 는 `listener.serve` 뒤에 `announcePlatform` 을 부른다. 알림에는 실제로 연 포트를 적는다.
- 끝낼 때 `close()` 를 부르는 곳은 둘이다. 정리 단계의 첫 항목 「플랫폼 알림」과 `process.on('exit')` 다.
  - 정리 단계는 SIGINT, SIGTERM, 재시작, 종료 API 에서 돈다.
  - SIGHUP(터미널 창 닫기) 처리기는 달지 않는다. 달면 nohup 의 무시 설정을 덮어써 nohup 으로 띄운 서버가 꺼진다(3.8.0 회귀, 실측).
  - nohup 없이 터미널을 닫아 끝나면 알림 파일이 남는다. 다른 제품은 죽은 pid 로 꺼짐 처리하고, 다음 기동이 덮어쓴다.
- `--check` 는 `peers.enabled` 를 false 로 바꿔 띄운다. `test/peers.test.ts` 가 알림 폴더가 생기지 않는지 본다.

## 사람이 쓰지 않는 인스턴스

시험, e2e, 스모크, 확인용 인스턴스는 `FORGESTEAD_PEERS=off` 로 띄운다.
사용자의 알림 `~/.forgestead/run/dev.json` 을 덮어쓰지 않고, 다른 제품의 메뉴에 보이지 않게 하려는 것이다.

- 넣은 곳은 아래와 같다.
  - `e2e/scripts/start-app.sh`, `.github/workflows/e2e.yml`
  - `scripts/` 의 스모크 넷, `release/check-systemd.sh`
  - `createServices` 를 부르는 시험, 실행 파일을 띄우는 `test/embedded-static.test.ts`
- 알림 파일을 보는 시험은 `FORGESTEAD_RUN_DIR` 를 0700 임시 폴더로 준다. 예: `test/peers.test.ts`.
- 앱을 띄우는 시험이나 스크립트를 새로 만들면 둘 중 하나를 넣는다.
- `start-app.sh` 와 `test/peers.test.ts` 는 셸의 `FORGESTEAD_*` 를 지우고 띄운다.

Claude 세션(이슈, 질의, 작업 공간, 플랫폼 관리)의 환경에는 이 키를 넣지 않는다.
세션이 도는 대상 저장소의 시험에 값이 새어 들어가기 때문이다.
세션이 dev 를 하나 더 띄워도 먼저 뜬 것의 알림을 덮어쓰지 않는다. core 의 규칙이다.

## 화면

- `ui/PlatformSwitcher.tsx` 가 그린다. 줄의 모양은 `ui/platform-switch.ts` 의 `switchView` 가 정한다.
- 목록은 메뉴를 열 때마다 한 번 부른다. 주기 조회는 없다. 서버가 응답을 2초 동안 둔다.
  - 열린 동안 창이 다시 보이거나(`visibilitychange`) 초점을 얻으면(`focus`) 한 번 다시 부른다. 0.5초 안의 둘은 하나다.
- 알림함, 플랫폼 관리 창이 열리거나 화면(`active`)을 옮기면 메뉴를 닫는다. 메뉴를 열면 알림함을 닫는다.
  - 초점이 줄에 있으면 창이 열리기 전에 단추로 옮겨 둔다. 모달 창은 열 때의 초점을 닫을 때 돌려준다.
    숨은 줄이면 초점이 문서 처음으로 떨어졌다(Alt+M). 상단바의 효과가 `Maintain` 보다 먼저 돌아서 된다.
- 응답은 `isPlatformsResponse` 로 모양을 본 뒤 그린다. 모양이 다르면 불러오기 실패로 본다.
  `discovery` 는 없거나(core 0.1.2 서버) boolean 이어야 한다.
- 응답의 `discovery` 가 `false` 면(서버가 `FORGESTEAD_PEERS=off`) `psnote warn` 안내 `DISCOVERY_OFF_NOTE` 를 보이고,
  다른 줄은 `unknown`, 점 `off`, 상태 글 `DISCOVERY_OFF_TEXT` 로 그린다. 꺼짐 글(`OFF_TEXT`)은 「실행하면 옮겨 갈 수
  있다」고 잘못 안내하므로 쓰지 않는다. 칸이 없으면 켜짐으로 본다(`=== false` 로만 본다). research, video 와 같은 규칙이다.
- 떠 있는 다른 제품만 `href` 가 있는 링크다. 다른 출처라 셸의 링크 가로채기가 건드리지 않는다.
- 이 PC 에서 연 화면인지는 `isLocalPage` 가 정한다. 세 제품이 같은 규칙이다.
  - 호스트가 `127.0.0.1` 또는 `localhost` 이고, 응답의 `current` 줄 `port` 가 화면 포트와 같아야 한다.
  - 화면 포트는 `pageAddress` 가 `location.port` 에서 읽는다. 빈 글이면 https 는 443, 그 밖은 80 이다.
  - `current` 줄이 없거나 `port` 가 null 이면 이 PC 가 아니라고 본다.
  - 부르는 중이거나 실패했으면 호스트 이름만 본다. 어차피 다른 줄은 비활성이다.
  - 아니면 다른 제품을 모두 비활성으로 두고 `REMOTE_NOTE` 를 보인다. 응답의 주소는 서버가 도는 PC 의 127.0.0.1 이다.
- 화면 개발 서버(`web/` 의 `bun run dev`, 5173)로 연 화면은 포트가 달라 옮겨 갈 수 없다. 의도한 동작이다.
- 같은 포트 번호로 SSH 포워딩한 화면은 가려내지 못한다. 브라우저는 같은 PC 인지 물어볼 길이 없다.
- 주소는 `switchHref` 가 정한다.
  - `localhost` 로 열었으면 `http://localhost:<port>/` 다.
  - `127.0.0.1` 로 열었으면 응답의 `url` 이다.
- 비활성 줄은 `aria-disabled="true"` 이고 초점은 받는다. 화면 읽기에서 꺼진 제품도 들리게 하려는 것이다.
- 지금 줄의 id 는 `SELF_ID` 다. 목록을 못 받았을 때도 「지금」 줄을 그린다.
- 메뉴의 글은 두 테마, 모든 줄 상태에서 4.5:1 이상이다. 앱 토큰은 바꾸지 않고 메뉴 안에서만 맞춘다.
  - 보조 글(라벨, 상태)은 `--ps-muted` 다. 앱의 `--muted` 에 본문색을 20% 섞었다. `--muted` 그대로면 3.8~4.0 이었다.
  - 칠한 줄(초점, hover)의 보조 글은 `--text2` 다. 「지금」 꼬리표와 실패 안내는 accent, err 에 본문색을 25% 섞는다.
  - 꺼진 줄의 이름과 점은 비활성이라 흐리게 둔다. 대비 기준에서 빠진다.
- 600px 이하에서는 메뉴가 알림함처럼 상단바 아래에 화면 폭으로 열린다.
- 601~720px 에서는 탭 이름을 숨기고 아이콘만 둔다. 전환 단추가 더해져 그 폭에서 상단바가 넘쳤다.
  - 상단바에 무엇을 더하면 360~1100px 을 1px 간격으로 훑어 `scrollWidth <= innerWidth` 를 본다.

## 시험

- `web/test/platform-switch.test.ts`: `switchView`, `isLocalPage`, `pageAddress`, `switchHref`, `isPlatformsResponse`.
- `test/peers.test.ts`: 설정 키, 라우트, 실제 기동의 알림 쓰기와 재시작 때 지우기.
  - nohup 으로 띄운 서버가 SIGHUP 뒤에도 살아 있고 알림이 남는지 본다. Windows 는 건너뛴다.
- e2e TC-055 는 `e2e/core/platform-switcher.spec.ts` 다. 390px, 660px 넘침도 본다.
  - Alt+M 초점 시험은 QA 인스턴스가 플랫폼 관리를 꺼 두므로 `/api/maintain`, `/api/maintain/status` 를 목으로 준다.
  - 글자 대비 시험은 계산된 색과 칠한 바탕으로 잰다. 코드: `menuContrast`.
  - QA 인스턴스는 찾기를 꺼 두므로 떠 있는 제품은 `page.route` 로 목 응답을 준다. 목 응답에는 `discovery` 가 없다(켜짐).
  - 목 응답 없이 연 메뉴는 「찾기 꺼짐」 안내와 「찾지 않음」 줄을 본다. 대비 시험도 그 안내를 잰다.
  - 목 응답의 주소는 열지 않는다. 그 포트에 실제 제품이 떠 있을 수 있다.
- 메뉴 스크린샷은 여는 움직임(130ms)이 끝난 뒤에 찍는다. 바로 찍으면 메뉴가 반투명으로 찍힌다. 실측이다.
  - 코드: `settled`.
- 실제로 떠 있는 제품을 볼 때는 임시 `FORGESTEAD_RUN_DIR` 로 dev 를 띄우고 가짜 제품을 함께 띄운다.
  - 가짜 제품은 그 폴더에 `research.json` 을 쓰고 `GET /api/platforms/self` 에 `{ id: 'research' }` 로 답하는 작은 서버다.
  - 알림의 pid 는 살아 있는 것이어야 한다. 죽은 pid 의 알림은 꺼짐으로 보인다.
