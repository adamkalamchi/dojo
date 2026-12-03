#!/bin/bash
# On a hosted customer's Mac, run by their coding agent (README, "Get dojo"): their server, and dojo installed here.
#   infra/hosted/join.sh <name>              the first time; <name> becomes their server's address
#   infra/hosted/join.sh <recovery-file>     a new Mac, in place of a lost one
# It proves who they are with their GitHub account (one the operator did not invite signs up): they sign in to dojo's GitHub app with no scopes
# (GitHub's device flow, a code they enter at github.com), a token that shows their username and reaches nothing else;
# the join service asks GitHub whose it is and keeps nothing. It claims the name, and waits while their server is made.
# Their S3 keys come from the join service to this Mac alone. Then the collector (which also unlocks their server),
# following releases and the Claude Code hooks (infra/mac/setup.sh). Run it again until it says it is done: it carries
# on where it stopped, and exits 75 while it waits (the GitHub sign-in, their server being made, its first unlock).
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
  CID=$("$REPO/infra/hosted/operator.sh" github_client_id) || die "the operator has not set up dojo's GitHub sign-in yet"
  hub() { curl -sS -m 30 -X POST -H 'accept: application/json' "https://github.com/login/$1" -d "client_id=$CID" "${@:2}"; }
  [ "$(jq -r '.until // 0' "$H/device.json" 2> /dev/null || echo 0)" -gt "$(date +%s)" ] \
    || hub device/code -d scope= | jq --argjson now "$(date +%s)" '. + {until: ($now + .expires_in)}' > "$H/device.json"
  D=$(cat "$H/device.json") GH=
  echo "Prove who you are on GitHub (dojo sees only your username): open $(jq -r .verification_uri <<< "$D") and enter $(jq -r .user_code <<< "$D")"
  for _ in $(seq 1 15); do
    sleep $(($(jq -r .interval <<< "$D") + 1))
    GH=$(hub oauth/access_token -d "device_code=$(jq -r .device_code <<< "$D")" -d grant_type=urn:ietf:params:oauth:grant-type:device_code | jq -r '.access_token // empty')
    [ -z "$GH" ] || break
  done
  [ -n "$GH" ] || { echo "Waiting for the GitHub code to be entered: run this again once it is."; exit 75; }
  rm -f "$H/device.json"
  CLAIM=$(openssl rand -hex 32)
  R=$(GH=$GH NAME=$1 CLAIM=$CLAIM jq -n '{github_token: env.GH, name: env.NAME, claim: env.CLAIM}' | post claim)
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
printf 'ID=%s\nBUCKET=%s\nURL=%s\nCLAIM=%s\nSHARE=%s\n' "$ID" "$BUCKET" "$URL" "$(jq -r .claim "$H/join.json")" \
  "$(s DOJO_SHARE_B)" > "$RECOVERY"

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

# 5. A sign-up pays last: their server waits stopped until the GitHub account they signed in with subscribes, on the
# payment page this opens (named for that account), and is deleted with all of theirs if a day passes unpaid.
R=$(jq '{id, claim}' "$H/join.json" | post paid)
if L=$(jq -er .pay <<< "$R" 2> /dev/null); then
  PAY="$("$REPO/infra/hosted/operator.sh" payment_link)?client_reference_id=$L"
  echo "Subscribe (\$$("$REPO/infra/hosted/operator.sh" price_usd_month) a month) at $PAY to start your server, then run this again."
  open "$PAY" || true # the link is printed above for one who opens it by hand
  exit 75
fi
jq -e .paid <<< "$R" > /dev/null 2>&1 || die "$(jq -r '.error // "the join service did not answer; run this again"' <<< "$R" 2> /dev/null)"

# 6. The first session waits for the first pin: their hooks send nothing to a server whose TLS key this Mac has not
# taken from its attested unlock (hooks/dojo-hook.mjs).
for _ in $(seq 1 9); do jq -e '.known[0]' "$H/pins.json" > /dev/null 2>&1 && break; sleep 10; done
jq -e '.known[0]' "$H/pins.json" > /dev/null 2>&1 || { echo "Your server is still unlocking: run this again in a few minutes."; exit 75; }
echo
echo "Done: $URL unlocks within a few minutes, once this Mac answers it."
echo "Your recovery file is $RECOVERY. Put it in your password manager now and delete it from the Desktop:"
echo "without it, a lost Mac means your data cannot be opened. Never send it to anyone, the operator included."
echo "Next: start a new Claude Code session; dojo's memory is in it, and it names the next setup step."
