#!/bin/bash
# On a hosted customer's Mac, run by their agent once they accept the size it recommended (src/hosted/setup.ts,
# offerNews): the join service moves their subscription to that size's price, then their server (infra/hosted/resize.sh),
# which restarts it once while this Mac answers.
#   infra/hosted/resize-mac.sh
set -euo pipefail
H=${DOJO_HOME:-$HOME/.dojo} REPO=$(cd "$(dirname "$0")/../.." && pwd)
die() { echo "$1" >&2; exit 1; }
[ -f "$H/join.json" ] || die "this Mac has no hosted dojo ($H/join.json)"
R=$(jq '{id, claim}' "$H/join.json" | curl -sS -m 60 -X POST "$("$REPO/infra/hosted/operator.sh" join_url)resize" \
  -H 'content-type: application/json' -d @-) || die "the join service did not answer; nothing changed: run this again"
jq -e .resizing <<< "$R" > /dev/null 2>&1 || die "nothing changed: $(jq -r .error <<< "$R" 2> /dev/null || echo "$R")"
echo "Moving to the new size now, \$$(jq -r .usd <<< "$R") a month; the server restarts once, in about two minutes, while this Mac is on."
