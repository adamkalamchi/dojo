#!/bin/bash
# On a customer's Mac, run by their agent: ask for one value in a macOS dialog, hidden as it is typed, and hand it
# straight to where it is kept. A secret never passes through the chat, the terminal or shell history.
#   infra/hosted/ask.sh "<title>" "<question>"           hosted: sealed to their server (src/hosted/keys.ts)
#   infra/hosted/ask.sh budget                           hosted: the monthly budget they approve for model work, in USD
#   infra/hosted/ask.sh --keep "<title>" "<question>"    self-hosted: their vault and Parameter Store
#                                                        (infra/server/rotate-key.sh; VAULT_ONLY=1 for the vault alone)
set -euo pipefail
H=${DOJO_HOME:-$HOME/.dojo} REPO=$(cd "$(dirname "$0")/../.." && pwd)
dialog() { # question, hidden or shown; the answer on stdout; cancelling fails
  osascript - "$1" "$2" << 'AS'
on run argv
  display dialog (item 1 of argv) default answer "" with title "dojo" hidden answer (item 2 of argv is "hidden")
  text returned of result
end run
AS
}
if [ "$1" = --keep ]; then
  dialog "$3" hidden | "$REPO/infra/server/rotate-key.sh" "$2"
  exit
fi
cd "$H/app" && export PATH="$H/node/bin:$PATH"
T0=$SECONDS
if [ "$1" = budget ]; then
  USD=$(dialog "Monthly budget you approve for dojo's background model work, in US dollars" shown)
  [[ $USD =~ ^[0-9]+$ ]] || { echo "a whole number of dollars" >&2; exit 1; }
  node -e 'const b = { max_usd: Number(process.argv[1]), approved_at: new Date().toISOString(), period: "month" };
    console.log(JSON.stringify(Object.fromEntries(["_monthly", "dream", "topics", "embeddings", "recall"].map((j) => [j, b]))))' "$USD" \
    | node src/cli.ts key budgets.json
else
  V=$(dialog "$2" hidden)
  [ -n "$V" ] || { echo "nothing entered" >&2; exit 1; }
  printf '%s' "$V" | node src/cli.ts key "$1"
fi
node src/cli.ts telemetry "key" finished "" $((SECONDS - T0)) || true # progress only; the value is already sealed
