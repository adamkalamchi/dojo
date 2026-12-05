#!/bin/bash
# On a hosted customer's Mac, run by their agent when they leave (docs/dojo.md, "leaving"): their hosted dojo is deleted
# (the join service runs infra/hosted/leave.sh), then everything dojo put on this Mac: its launchd jobs, Dojo.app,
# its Claude Code hooks, ~/.dojo and the recovery file. Their Claude Code transcripts and their clone of this repo stay.
#   infra/hosted/leave-mac.sh         what goes, changing nothing: the agent shows them and asks
#   infra/hosted/leave-mac.sh --yes   once they agree
set -euo pipefail
shopt -s nullglob
H=${DOJO_HOME:-$HOME/.dojo} REPO=$(cd "$(dirname "$0")/../.." && pwd)
die() { echo "$1" >&2; exit 1; }
[ -f "$H/join.json" ] || die "this Mac has no hosted dojo ($H/join.json)"
S="$HOME/.claude/settings.json" A="$HOME/Library/LaunchAgents"
GONE=("$A"/ai.dojo.*.plist "$HOME/Applications/Dojo.app" "$H" "$HOME/Desktop"/dojo-recovery-*.txt)
HOOKS=$(jq 'any(.hooks[]?[]?.hooks[]?; .command | tostring | contains("dojo-hook.mjs"))' "$S" 2> /dev/null || echo false)

if [ "${1:-}" != --yes ]; then
  echo "Leaving ends their payment and deletes their hosted dojo at once and for good: server, disk, address, every copy in the bucket and"
  echo "their invitation; nobody can bring it back. Then it removes from this Mac:"
  for f in "${GONE[@]}"; do [ ! -e "$f" ] || echo "  $f"; done
  [ "$HOOKS" != true ] || echo "  dojo's hooks in $S"
  echo "Their Claude Code transcripts stay. To keep a copy first: cd $REPO && $H/node/bin/node src/cli.ts export <folder>"
  echo "Once they agree: $0 --yes"
  exit
fi
PORTAL=$("$REPO/infra/hosted/operator.sh" portal_link || echo "the billing portal")
R=$(jq '{id, claim}' "$H/join.json" | curl -sS -m 60 -X POST "$("$REPO/infra/hosted/operator.sh" join_url)leave" \
  -H 'content-type: application/json' -d @-) || die "the join service did not answer; nothing was removed: run this again"
jq -e .leaving <<< "$R" > /dev/null 2>&1 || die "nothing was removed: $(jq -r .error <<< "$R" 2> /dev/null || echo "$R")"
for f in "$A"/ai.dojo.*.plist; do
  launchctl bootout "gui/$(id -u)/$(basename "$f" .plist)" 2> /dev/null || true # not loaded: nothing to stop
done
if [ "$HOOKS" = true ]; then
  cp "$S" "$S.bak-dojo-$(date +%s)"
  jq '.hooks |= with_entries(.value |= map(.hooks |= map(select(.command | tostring | contains("dojo-hook.mjs") | not))
    | select(.hooks | length > 0)) | select(.value | length > 0)) | del(.env.DOJO_URL)' "$S" > "$S.new" && mv "$S.new" "$S"
fi
rm -rf "${GONE[@]}"
echo "Deleted $(jq -r .deleted <<< "$R"); this Mac no longer has dojo."
jq -e .cancelled <<< "$R" > /dev/null || echo "Their payment could not be cancelled here: cancel it at $PORTAL."
echo "Left to them: remove the dojo connector in Claude (Settings, Connectors)"
echo "and the dojo line from any cloud environment's setup script."
