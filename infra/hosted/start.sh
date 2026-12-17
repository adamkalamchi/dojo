#!/bin/bash
# The one command a hosted customer's coding agent runs (README, "Get dojo"), on a Mac that may have nothing yet:
#   curl -fsSL https://github.com/adamkalamchi/dojo/raw/stable/infra/hosted/start.sh | bash -s <name> <code>
# Room first, then dojo downloaded to where it runs from (infra/mac/fetch.sh: no git, so no developer tools), and
# join.sh, which exits 75 while it waits: run this again.
set -euo pipefail
[ "$(uname)" = Darwin ] || { echo "dojo needs a Mac." >&2; exit 1; }
# macOS 15 brings jq, which dojo's scripts read JSON with; an older Mac would need developer tools to add it.
V=$(SYSTEM_VERSION_COMPAT=0 sw_vers -productVersion) # the compatibility setting would report 10.16
[ "${V%%.*}" -ge 15 ] 2> /dev/null || { echo "dojo needs macOS 15 or later and this Mac has $V: update in System Settings, General, Software Update, then run this again (a Mac that cannot update to 15 cannot run dojo)." >&2; exit 1; }
H=${DOJO_HOME:-$HOME/.dojo} NEED=2
FREE=$(df -g "$HOME" | awk 'NR == 2 { print $4 }')
[ "$FREE" -ge "$NEED" ] || { echo "dojo needs $NEED GB free on this Mac and it has $FREE GB." >&2; exit 1; }
mkdir -p "$H" && chmod 700 "$H"
[ -f "$H/app/.commit" ] || curl -fsSL https://github.com/adamkalamchi/dojo/raw/stable/infra/mac/fetch.sh | bash -s "$H/app" stable
exec "$H/app/infra/hosted/join.sh" "$@"
