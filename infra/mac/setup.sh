#!/bin/bash
# Set up this Mac as a dojo collector: captures Claude Code, Codex, Cursor and Apple data,
# pushes to the archive, points Claude Code at the cloud MCP, and follows GitHub on its own. Run from the repo:
#
#   infra/mac/setup.sh        (first run asks for the bucket and three values from the vault)
#
# Values come from the vault ("Dojo archive writer AWS ...", "Dojo MCP token"). They are written
# once to ~/.dojo/secrets.json (mode 600); later runs need no arguments. Nothing is deleted.
set -euo pipefail
[ "$(uname)" = Darwin ] || { echo "dojo needs a Mac: its collector reads the Mac's chat stores and Apple data, and its setup uses macOS tools." >&2; exit 1; }
cd "$(dirname "$0")/../.."
H="${DOJO_HOME:-$HOME/.dojo}"
NODE_VERSION=v25.8.2
mkdir -p "$H" && chmod 700 "$H"

# 0. Run from this Mac's own clone ($H/app), which follow.sh keeps at GitHub's main: the tree you edit is never live.
APP="$H/app"
if [ "$(pwd -P)" != "$(cd "$APP" 2>/dev/null && pwd -P)" ]; then
  B=$(jq -r '.branch // "main"' "$H/config.json" 2> /dev/null || echo main) # a customer's: stable (join.sh)
  [ -d "$APP/.git" ] || git clone -q --branch "$B" "$(git remote get-url origin)" "$APP"
  git -C "$APP" fetch -q origin "$B" && git -C "$APP" reset -q --hard FETCH_HEAD
  exec "$APP/infra/mac/setup.sh" "$@"
fi

ask() { local v; read -rs -p "$1: " v; echo >&2; printf '%s' "$v"; }

# 1. Secrets and bucket (first run only). Asked for here, hidden, so they stay out of shell history.
vault() { op item get "$1" --vault "$(infra/mac/vault.sh)" --fields credential --reveal 2>/dev/null; }
if [ ! -f "$H/secrets.json" ] && [ -z "${DOJO_AWS_ACCESS_KEY_ID:-}" ] && command -v op >/dev/null; then
  echo "Reading from 1Password (approve with Touch ID if asked)..."
  DOJO_AWS_ACCESS_KEY_ID=$(vault "Dojo archive writer AWS access key ID" || true)
  DOJO_AWS_SECRET_ACCESS_KEY=$(vault "Dojo archive writer AWS secret access key" || true)
  DOJO_TOKEN=$(vault "Dojo MCP token" || true)
  [ -n "$DOJO_AWS_ACCESS_KEY_ID" ] && [ -n "$DOJO_TOKEN" ] || { DOJO_AWS_ACCESS_KEY_ID=""; echo "1Password read failed; asking instead."; }
fi
if [ ! -f "$H/secrets.json" ] && [ -z "${DOJO_AWS_ACCESS_KEY_ID:-}" ]; then
  echo "Paste each value from 1Password (input is hidden):"
  DOJO_AWS_ACCESS_KEY_ID=$(ask "Dojo archive writer AWS access key ID")
  DOJO_AWS_SECRET_ACCESS_KEY=$(ask "Dojo archive writer AWS secret access key")
  DOJO_TOKEN=$(ask "Dojo MCP token")
fi
if [ ! -f "$H/config.json" ] && [ -z "${DOJO_S3_BUCKET:-}" ]; then read -r -p "Archive bucket name: " DOJO_S3_BUCKET; fi
if [ -n "${DOJO_AWS_ACCESS_KEY_ID:-}" ]; then
  case "$DOJO_AWS_ACCESS_KEY_ID$DOJO_AWS_SECRET_ACCESS_KEY$DOJO_TOKEN" in *…*|"") echo "a value is empty or a placeholder" >&2; exit 1;; esac
  umask 077
  printf '{"DOJO_AWS_ACCESS_KEY_ID":"%s","DOJO_AWS_SECRET_ACCESS_KEY":"%s","DOJO_TOKEN":"%s"}\n' \
    "$DOJO_AWS_ACCESS_KEY_ID" "$DOJO_AWS_SECRET_ACCESS_KEY" "${DOJO_TOKEN:-}" > "$H/secrets.json"
fi
[ -f "$H/secrets.json" ] || { echo "first run needs DOJO_AWS_ACCESS_KEY_ID, DOJO_AWS_SECRET_ACCESS_KEY and DOJO_TOKEN" >&2; exit 1; }
if [ ! -f "$H/config.json" ]; then
  [ -n "${DOJO_S3_BUCKET:-}" ] || { echo "first run needs DOJO_S3_BUCKET" >&2; exit 1; }
  printf '{ "s3": { "bucket": "%s", "region": "us-east-1" } }\n' "$DOJO_S3_BUCKET" > "$H/config.json"
fi

# 2. Pinned Node, checksum-verified (the collector does not depend on this Mac's Node)
ARCH=$(uname -m | sed 's/x86_64/x64/')
NAME="node-$NODE_VERSION-darwin-$ARCH"
if [ ! -x "$H/node/bin/node" ] || [ "$("$H/node/bin/node" -v)" != "$NODE_VERSION" ]; then
  TMP=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$NAME.tar.gz" -o "$TMP/n.tgz"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | grep " $NAME.tar.gz\$" | sed "s|$NAME.tar.gz|$TMP/n.tgz|" | shasum -a 256 -c -
  mkdir -p "$H/node" && tar -xzf "$TMP/n.tgz" -C "$H/node" --strip-components=1
  rm -r "$TMP"
fi
export PATH="$H/node/bin:$PATH"

# 3. Install and start the collector (Dojo.app, launchd), register the cloud MCP
npm ci --omit=dev --no-audit --no-fund --loglevel=error
node src/cli.ts install

# 3a. Follow GitHub: launchd runs follow.sh every 10 minutes (a push reaches this Mac on its own)
F="$HOME/Library/LaunchAgents/ai.dojo.follow.plist"
cat > "$F" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>ai.dojo.follow</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$PWD/infra/mac/follow.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH</string></dict>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$H/follow.log</string>
  <key>StandardErrorPath</key><string>$H/follow.log</string>
</dict></plist>
PLIST
launchctl bootout "gui/$(id -u)/ai.dojo.follow" 2>/dev/null || true
for _ in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$F" 2>/dev/null && break; sleep 1; done

# 4. Claude Code: keep transcripts (default deletes after 30 days); settings backed up first.
S="$HOME/.claude/settings.json"
mkdir -p "$HOME/.claude"
[ -f "$S" ] && cp "$S" "$S.bak-dojo-$(date +%s)"
node -e 'const f=process.argv[1],fs=require("fs");const s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};s.cleanupPeriodDays=36500;fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n")' "$S"
node src/cli.ts hooks --install "$S" # the memory hooks run from this clone, so they follow GitHub too

echo
echo "Done. Last step: System Settings > Privacy & Security > Full Disk Access > + > ~/Applications/Dojo.app"
echo "Then check: tail -f $H/serve.log  (updates: $H/follow.log)"
