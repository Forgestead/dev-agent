#!/usr/bin/env bash
# 빌드한 실행 파일과 systemd 유닛(release/dev-agent.service)이 맞물리는지 본다 — CI 의 Linux 실행기용(sudo·systemd 필요).
#   1) 유닛으로 띄우면 상태 API 와 첫 화면이 답한다
#   2) 화면의 「재시작」(종료 코드 10) → systemd 가 다시 띄운다(새 프로세스)
#   3) 「종료」(종료 코드 0) → 다시 띄우지 않는다
# 사용법: release/check-systemd.sh <실행 파일>
set -euo pipefail

BIN=$(realpath "$1")
UNIT_SRC="$(dirname "$0")/dev-agent.service"
NAME=dev-agent-check
APP_HOME=/opt/$NAME
PORT=18777
BASE="http://127.0.0.1:$PORT"

cleanup() {
  sudo systemctl stop "$NAME" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$NAME.service"
  sudo systemctl daemon-reload || true
}
trap cleanup EXIT

fail() {
  echo "실패: $*"
  sudo journalctl -u "$NAME" --no-pager | tail -40 || true
  exit 1
}

wait_up() {
  for _ in $(seq 1 60); do
    curl -fsS -o /dev/null "$BASE/api/system/status" && return 0
    sleep 0.5
  done
  return 1
}

main_pid() { systemctl show -p MainPID --value "$NAME"; }

sudo mkdir -p "$APP_HOME"
sudo cp "$BIN" "$APP_HOME/dev-agent"
sudo chown -R "$(id -un)" "$APP_HOME"
# FORGESTEAD_PEERS=off: 확인용 인스턴스라 다른 플랫폼(research, video)에 알리지도 찾지도 않는다
printf 'ADMIN_PORT=%s\nFORGESTEAD_PEERS=off\n' "$PORT" > "$APP_HOME/.env"
sed -e "s#<SERVICE_USER>#$(id -un)#" -e "s#<APP_HOME>#$APP_HOME#g" -e "s#<TOOLS_PATH>#/usr/local/bin#" "$UNIT_SRC" \
  | sudo tee "/etc/systemd/system/$NAME.service" > /dev/null
# (출력을 변수로 받는다 — `… | grep -q` 는 pipefail 에서 앞 명령이 SIGPIPE 로 끝나 조용히 지나갈 수 있다)
left=$(grep -v '^#' "/etc/systemd/system/$NAME.service" | grep '<' || true)
[ -z "$left" ] || fail "채우지 않은 자리가 남았습니다: $left"
sudo systemctl daemon-reload
sudo systemctl start "$NAME"

# 1) 기동 — 상태와 첫 화면
wait_up || fail "유닛으로 띄운 앱이 답하지 않습니다"
# (출력을 변수로 받는다 — `curl | grep -q` 는 grep 이 먼저 끝나면 pipefail 로 실패할 수 있다)
status=$(curl -fsS "$BASE/api/system/status")
[[ $status == *'"supervised":true'* ]] || fail "DEV_AGENT_RUN_MODE=systemd 를 알아보지 못했습니다: $status"
page=$(curl -fsSL "$BASE/")
[[ $page == *'<html'* ]] || fail "첫 화면이 뜨지 않습니다"
first=$(main_pid)
echo "기동: pid $first"

# 2) 재시작 → 다시 뜬다
answer=$(curl -fsS -X POST "$BASE/api/system/restart")
[[ $answer == *'"ok":true'* ]] || fail "재시작 요청이 거부됐습니다: $answer"
for _ in $(seq 1 60); do
  pid=$(main_pid)
  if [ "$pid" != "0" ] && [ "$pid" != "$first" ] && curl -fsS -o /dev/null "$BASE/api/system/status"; then
    break
  fi
  sleep 0.5
done
second=$(main_pid)
[ "$second" != "$first" ] && [ "$second" != "0" ] || fail "재시작 뒤 다시 뜨지 않았습니다(pid $first → $second)"
echo "재시작: pid $first → $second"

# 3) 종료 → 다시 뜨지 않는다
answer=$(curl -fsS -X POST "$BASE/api/system/shutdown")
[[ $answer == *'"ok":true'* ]] || fail "종료 요청이 거부됐습니다: $answer"
for _ in $(seq 1 40); do
  [ "$(systemctl show -p ActiveState --value "$NAME")" = "inactive" ] && break
  sleep 0.5
done
sleep 7 # RestartSec(5초)보다 오래 기다려도 다시 뜨지 않아야 한다
state=$(systemctl show -p ActiveState --value "$NAME")
code=$(systemctl show -p ExecMainStatus --value "$NAME")
[ "$state" = "inactive" ] || fail "종료 뒤 상태가 $state 입니다(다시 떴다)"
[ "$code" = "0" ] || fail "종료 코드가 $code 입니다"
echo "종료: 상태 $state, 종료 코드 $code"
echo "systemd 유닛 확인 끝"
