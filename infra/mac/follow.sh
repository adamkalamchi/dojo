#!/bin/bash
# Keep this Mac's dojo, and the owner's apps, at GitHub's main, so a push reaches every machine within 10 minutes. launchd runs
# this (setup.sh installs it) on the service's own clone, which nobody edits: fetch, reset, reinstall
# packages when the lock moved, restart the service. Homebrew's auto-update works the same way.
#   infra/mac/follow.sh [clone]      (default: the clone this script is in)
set -euo pipefail
cd "${1:-$(dirname "$0")/../..}"
SERVICE="${DOJO_SERVICE-ai.dojo.serve}"
NPM_CI="${DOJO_NPM_CI:-npm ci --omit=dev --no-audit --no-fund --loglevel=error}"
export GIT_TERMINAL_PROMPT=0 # a repo this Mac cannot read is skipped, never asked about
H="${DOJO_HOME:-$HOME/.dojo}"
# An app's long job (named in the apps repo's `busy` file, a process pattern) is never cut short: try again next time.
BUSY="${DOJO_BUSY-$(cat "${DOJO_APPS:-$H/apps}/busy" 2> /dev/null || true)}"
[ -n "$BUSY" ] && pgrep -f "$BUSY" >/dev/null && exit 0
B="${DOJO_BRANCH:-$(jq -r '.branch // "main"' "$H/config.json" 2> /dev/null || echo main)}" # a customer's: stable
fetch() { git -C "$1" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch -q origin "${2:-main}"; } # a stalled network gives up in a minute
fetch . "$B"
old=$(git rev-parse HEAD) new=$(git rev-parse FETCH_HEAD) moved=
# Only history that extends what runs here: a rewritten main (a force-push) is refused, and this clone keeps its own.
# A refusal is kept in follow-stuck from its first day, so the collector can tell the owner (watchFollow); following again clears it.
git merge-base --is-ancestor "$old" "$new" || {
  [ -f "$H/follow-stuck" ] || date -u +%FT%TZ > "$H/follow-stuck"
  echo "$(date -u +%FT%TZ) refused ${new:0:12}: main's history was rewritten" >&2; exit 1
}
rm -f "$H/follow-stuck"
if [ "$old" != "$new" ]; then
  git reset -q --hard "$new"
  if [ -n "$(git diff --name-only "$old" "$new" -- package-lock.json)" ] && ! $NPM_CI; then
    git reset -q --hard "$old"; $NPM_CI --offline || true # back to the old code and its packages (npm ci emptied them); the next run retries
    echo "$(date -u +%FT%TZ) packages failed for ${new:0:12}; still on ${old:0:12}" >&2; exit 1
  fi
  echo "$(date -u +%FT%TZ) updated to ${new:0:12}"
  [ -f "$HOME/.claude/settings.json" ] && node src/cli.ts hooks --install "$HOME/.claude/settings.json" >/dev/null || true # hooks and guardrails follow main too
  moved=1
fi
# This person's apps (docs/apps.md) follow their own private repo, beside core: `apps_repo` in their configuration.
A="${DOJO_APPS:-$H/apps}" R="${DOJO_APPS_REPO:-$(jq -r '.apps_repo // empty' "$H/config.json" 2> /dev/null || true)}" # no configuration: no apps
if [ ! -d "$A/.git" ] && [ -n "$R" ] && git ls-remote -q "$R" main >/dev/null 2>&1 && git clone -q --branch main "$R" "$A"; then
  ln -sfn "$PWD" "$A/core" && moved=1
  echo "$(date -u +%FT%TZ) apps from $R"
elif [ -d "$A/.git" ] && fetch "$A" && [ "$(git -C "$A" rev-parse HEAD)" != "$(git -C "$A" rev-parse FETCH_HEAD)" ]; then
  git -C "$A" reset -q --hard FETCH_HEAD && moved=1
  echo "$(date -u +%FT%TZ) apps updated to $(git -C "$A" rev-parse --short=12 HEAD)"
fi
# Their packages beside core's, then what they need on this Mac beyond packages (a Python tool, say), they install themselves.
[ -z "$moved" ] || [ ! -d "$A/.git" ] || infra/apps-deps.sh "$A" --omit=dev || echo "$(date -u +%FT%TZ) apps packages failed" >&2
[ -z "$moved" ] || [ ! -x "$A/setup.sh" ] || "$A/setup.sh" || echo "$(date -u +%FT%TZ) apps setup failed" >&2
[ -z "$moved" ] || [ -z "$SERVICE" ] || launchctl kickstart -k "gui/$(id -u)/$SERVICE"
