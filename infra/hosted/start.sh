#!/bin/bash
# The one command a hosted customer's coding agent runs (README, "Get dojo"), on a Mac that may have nothing yet:
#   curl -fsSL https://raw.githubusercontent.com/adamkalamchi/dojo/stable/infra/hosted/start.sh | bash -s <name> <code>
# Room first, then everything missing at once: Apple's command line tools (for git) behind one macOS password dialog,
# installed in place rather than through their install window, which does not reliably appear for a command an agent
# runs. Then dojo cloned to where it runs from, and join.sh, which exits 75 while it waits: run this again.
set -euo pipefail
[ "$(uname)" = Darwin ] || { echo "dojo needs a Mac." >&2; exit 1; }
H=${DOJO_HOME:-$HOME/.dojo} NEED=5
FREE=$(df -g "$HOME" | awk 'NR == 2 { print $4 }')
[ "$FREE" -ge "$NEED" ] || { echo "dojo needs $NEED GB free on this Mac and it has $FREE GB." >&2; exit 1; }
if ! xcode-select -p > /dev/null 2>&1; then
  echo "Installing Apple's command line tools: enter your Mac password when macOS asks (a few minutes)."
  # This file makes softwareupdate list the tools, as their own install window would.
  touch /tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
  P=$(softwareupdate -l 2> /dev/null | sed -n 's/^\* Label: //p' | grep 'Command Line Tools' | sort -V | tail -1)
  [ -n "$P" ] || { echo "macOS offered no command line tools; run this again." >&2; exit 1; }
  osascript -e "do shell script \"softwareupdate -i '$P' --agree-to-license\" with administrator privileges" > /dev/null
  rm -f /tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
fi
mkdir -p "$H" && chmod 700 "$H"
[ -d "$H/app/.git" ] || git clone -q --branch stable https://github.com/adamkalamchi/dojo "$H/app"
exec "$H/app/infra/hosted/join.sh" "$@"
