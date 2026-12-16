#!/bin/bash
# On a hosted customer's Mac, run by their coding agent (README, "Get dojo"): their server, and dojo installed here.
#   infra/hosted/join.sh <name> <checkout>   the first time; <name> becomes their server's address, <checkout> is the
#                                            id the page after payment shows (or the operator's invite code)
#   infra/hosted/join.sh <recovery-file>     a new Mac, in place of a lost one
# They paid first: the join service asks Stripe that the checkout is paid, spends it once, claims the name, and this
# waits while their server is made. Their S3 keys come from the join service to this Mac alone. Then the collector
# (which also unlocks their server), following releases and the Claude Code hooks (infra/mac/setup.sh). Run it again
# until it says it is done: it carries on where it stopped, and exits 75 while it waits (their server being made, its
# first unlock).
# Writes the recovery file: the share that opens their data, which never leaves this Mac except sealed to their
# attested server. Without it a lost Mac means their data cannot be opened, so they keep it; the operator never sees it.
set -euo pipefail
H=${DOJO_HOME:-$HOME/.dojo} REPO=$(cd "$(dirname "$0")/../.." && pwd)
die() { echo "$1" >&2; exit 1; }
[ "$(uname)" = Darwin ] || die "dojo needs a Mac: its collector reads the Mac's chat stores and Apple data, and its setup uses macOS tools."
command -v jq > /dev/null || die "jq is missing: macOS 15 and later have it; on an older Mac, brew install jq"
JOIN=$("$REPO/infra/hosted/operator.sh" join_url) || die "the operator's settings did not load; run this again"
mkdir -p "$H" && chmod 700 "$H" && umask 077
post() { curl -sS -m 60 -X POST "$JOIN$1" -H 'content-type: application/json' -d @-; }

# 1. Who they are and which server is theirs, kept in join.json (a recovery file holds the same, and the share).
if [ $# = 1 ] && [ -f "$1" ]; then
  field() { sed -n "s/^$1=//p" "$REC"; }
  REC=$1 && export ID=$(field ID) BUCKET=$(field BUCKET) URL=$(field URL) CLAIM=$(field CLAIM) SHARE=$(field SHARE)
  [ -n "$SHARE" ] || die "$REC is not a dojo recovery file"
  jq -n '{id: env.ID, bucket: env.BUCKET, url: env.URL, claim: env.CLAIM}' > "$H/join.json"
  jq -n '{DOJO_SHARE_B: env.SHARE}' > "$H/secrets.json" # a new Mac makes a new dojo key (step 2), so an old one is spent
elif [ ! -f "$H/join.json" ]; then
  [[ ${1:-} =~ ^[a-z][a-z0-9-]{1,22}[a-z0-9]$ ]] || die "a name is 3 to 24 lowercase letters, digits or hyphens, starting with a letter"
  [ -n "${2:-}" ] || die "after the name comes the code the page after payment shows (or the operator's invite code)"
  CLAIM=$(openssl rand -hex 32)
  R=$(PASS=$2 NAME=$1 CLAIM=$CLAIM jq -n '{checkout: env.PASS, name: env.NAME, claim: env.CLAIM}' | post claim)
  jq -e .id <<< "$R" > /dev/null || die "$(jq -r '.error // "the join service did not answer; run this again"' <<< "$R" 2> /dev/null)"
  CLAIM=$CLAIM jq '. + {claim: env.CLAIM}' <<< "$R" > "$H/join.json"
fi
ID=$(jq -r .id "$H/join.json") URL=$(jq -r .url "$H/join.json") BUCKET=$(jq -r .bucket "$H/join.json")
# A customer follows the stable release line (SPEC.md, Layers), which their attested image is built from.
printf '{"s3":{"bucket":"%s","prefix":"customers/%s/","region":"us-east-1"},"url":"%s","branch":"stable"}\n' "$BUCKET" "$ID" "$URL" > "$H/config.json"

# 2. The Mac's S3 keys, once the server exists, with the product's Google sign-in app (a desktop client; not a secret).
if ! jq -e .DOJO_AWS_ACCESS_KEY_ID "$H/secrets.json" > /dev/null 2>&1; then
  echo "Making your server $URL (about ten minutes)..."
  for _ in $(seq 1 45); do
    R=$(jq '{id, claim}' "$H/join.json" | post keys) && jq -e .key_id <<< "$R" > /dev/null && break
    jq -e .error <<< "$R" > /dev/null 2>&1 && die "$(jq -r .error <<< "$R")"
    sleep 10
  done
  jq -e .key_id <<< "$R" > /dev/null 2>&1 || { echo "Still being made: run this again to keep waiting."; exit 75; }
  # A fresh token, and a fresh share unless a recovery file brought theirs; values go through the environment, never argv.
  [ -f "$H/secrets.json" ] || echo '{}' > "$H/secrets.json"
  R=$R S=$(openssl rand -hex 32) T=$(openssl rand -hex 32) jq '(env.R | fromjson) as $r | {DOJO_SHARE_B: env.S, DOJO_TOKEN: env.T}
    + . + {DOJO_AWS_ACCESS_KEY_ID: $r.key_id, DOJO_AWS_SECRET_ACCESS_KEY: $r.key_secret}
    + if $r.google.id then {GOOGLE_CLIENT_ID: $r.google.id, GOOGLE_CLIENT_SECRET: $r.google.secret} else {} end' \
    "$H/secrets.json" > "$H/secrets.new" && mv "$H/secrets.new" "$H/secrets.json"
fi
s() { jq -r ".$1 // empty" "$H/secrets.json"; }
RECOVERY="$HOME/Desktop/dojo-recovery-$ID.txt"
# Once: they move it to their password manager, and a later run must not put it back on the Desktop.
[ -f "$H/recovery-written" ] || {
  printf 'ID=%s\nBUCKET=%s\nURL=%s\nCLAIM=%s\nSHARE=%s\n' "$ID" "$BUCKET" "$URL" "$(jq -r .claim "$H/join.json")" \
    "$(s DOJO_SHARE_B)" > "$RECOVERY" && touch "$H/recovery-written"
}

# 3. The collector (which also answers the server's unlock requests), following releases, and the Claude Code hooks.
# 4. What the server needs from this Mac goes to it sealed under the share (src/hosted/keys.ts).
if [ ! -f "$H/installed" ]; then
  T0=$SECONDS
  "$REPO/infra/mac/setup.sh"
  cd "$H/app" && export PATH="$H/node/bin:$PATH"
  s DOJO_TOKEN | node src/cli.ts key token
  [ -z "$(s GOOGLE_CLIENT_ID)" ] || { s GOOGLE_CLIENT_ID | node src/cli.ts key "Google OAuth client ID"; s GOOGLE_CLIENT_SECRET | node src/cli.ts key "Google OAuth client secret"; }
  node src/cli.ts telemetry install finished "" $((SECONDS - T0)) || true # progress only; setup is done either way
  touch "$H/installed"
fi

# 5. The first session waits for the first pin: their hooks send nothing to a server whose TLS key this Mac has not
# taken from its attested unlock (hooks/dojo-hook.mjs).
for _ in $(seq 1 9); do jq -e '.known[0]' "$H/pins.json" > /dev/null 2>&1 && break; sleep 10; done
jq -e '.known[0]' "$H/pins.json" > /dev/null 2>&1 || { echo "Your server is still unlocking: run this again in a few minutes."; exit 75; }
echo
echo "Done: $URL unlocks within a few minutes, once this Mac answers it."
echo "Your recovery file is $RECOVERY. Put it in your password manager now and delete it from the Desktop:"
echo "without it, a lost Mac means your data cannot be opened. Never send it to anyone, the operator included."
echo "Next: archive this session, start a new one and paste: Continue setting up my dojo."
