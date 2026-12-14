#!/usr/bin/env bash
# Starts the app for QA on port 8778 in an isolated home directory (04 section 8).
# Runs the TypeScript backend (server/) from source with Bun (build the web app first: web/ bun run build). QA_BIN=<built executable> runs that instead
# (for example server/dist/dev-agent after `bun run build` in server/).
# QA_HOME: run directory (default e2e/.qa-home — never inside e2e/test-results: Playwright wipes that folder on start,
# DB included, while the app is running).
# The DB (dev-agent.db) and the folders keyed by its row ids are wiped on every start.
# QA_SEED=1 is the issue-integration run: it seeds issue sessions (seed/issue-sessions.ts) and turns the issue agent on
# (no token, GitHub at an unreachable local address). T-033·T-041 need it; core and T-034 need an empty DB with the
# issue agent off (empty states, "no targets" — docs/04 §8), so run them apart:
#   start-app.sh            → npx playwright test core tasks/T-034
#   QA_SEED=1 start-app.sh  → npx playwright test tasks/T-033 tasks/T-041
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
HOME_DIR=${QA_HOME:-$REPO/e2e/.qa-home}
PORT=8778
command -v bun > /dev/null || { echo "bun not found (https://bun.sh)"; exit 2; }
if [ -n "${QA_BIN:-}" ]; then
  if [ ! -x "$QA_BIN" ]; then
    echo "QA_BIN is not an executable: $QA_BIN"
    exit 2
  fi
  # absolute before the cd below (a relative path would be looked up inside the QA home)
  QA_BIN="$(cd "$(dirname "$QA_BIN")" && pwd)/$(basename "$QA_BIN")"
fi
# The screens are the web app (web/) — its build sits in server/static/app (QA_BIN carries its own copy).
if [ -z "${QA_BIN:-}" ] && [ ! -f "$REPO/server/static/app/index.html" ]; then
  echo "web app not built: (cd web && bun install && bun run build)"
  exit 2
fi
# Refuse when something already listens: wiping the DB under a live instance breaks it.
# Decided by a TCP connect, not an HTTP response, so an unresponsive instance is refused too.
# (No `timeout`: macOS has none — and a closed local port fails at once.)
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  echo "port $PORT in use — run stop-app.sh first"
  exit 3
fi
mkdir -p "$HOME_DIR"
HOME_DIR=$(cd "$HOME_DIR" && pwd)
rm -f "$HOME_DIR"/dev-agent.db "$HOME_DIR"/dev-agent.db-wal "$HOME_DIR"/dev-agent.db-shm "$HOME_DIR"/dev-agent.db.before-*
# Folders keyed by row ids (attachments, revert points, clones): a fresh DB numbers rows from 1 again.
rm -rf "$HOME_DIR/work" "$HOME_DIR/research-attach" "$HOME_DIR/workspace-ckpt"
# Issue sessions and events the task specs need (one review-wait session with a PR for T-041 …).
if [ "${QA_SEED:-}" = "1" ]; then
  (cd "$REPO/e2e" && bun --no-env-file seed/issue-sessions.ts "$HOME_DIR")
fi
cd "$HOME_DIR"
# Nothing from the developer's shell may reach the QA app: every setting the app reads is cleared first
# (tokens, messenger, supervisor, credentials file, timeouts …), then only the QA values below are set.
for v in $(compgen -e | grep -E '^(ADMIN_PORT|ACCESS_|CLAUDE_|DEV_AGENT_|GITHUB_|ISSUE_|MAINTAIN_|MCP_|PLATFORM_|RESEARCH_|TELEGRAM_|USAGE_|WORKSPACE_|ANTHROPIC_|FORGESTEAD_)'); do
  unset "$v"
done
export ADMIN_PORT=$PORT MAINTAIN_ENABLED=false
# A QA instance is not the user's Dev Agent: it neither announces itself to Research/Video Agent nor looks for them
# (the platform switcher shows them as off; specs that need a running one stub GET /api/platforms).
export FORGESTEAD_PEERS=off
# One fake target project so the routine screens work without GitHub (adding a project through the UI needs a real GitHub).
export ISSUE_PROJECTS=qa-group/qa-sample
# Never call the real GitHub: an address nothing listens on (local http is allowed for tests).
export GITHUB_API_URL=http://127.0.0.1:9
if [ "${QA_SEED:-}" = "1" ]; then
  # Issue-integration run: the agent is on without a token, so the screens show the token hint, not "agent off".
  export ISSUE_ENABLED=true
fi
# The home directory is redirected so the test app (and any Claude Code state it reads or writes under it)
# stays isolated from the real user's home.
mkdir -p "$HOME_DIR/home"
export HOME="$HOME_DIR/home" USERPROFILE="$HOME_DIR/home"
if [ -n "${QA_BIN:-}" ]; then
  exec "$QA_BIN"
fi
exec bun --no-env-file run "$REPO/server/src/main.ts"
