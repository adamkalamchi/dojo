#!/bin/bash
# Replace an API key everywhere dojo reads it: asks for it hidden, checks it against the provider if a test URL
# is given, then writes the vault item and the server's Parameter Store copy and restarts the server.
#   infra/server/rotate-key.sh "xAI API key" https://api.x.ai/v1/models
#   infra/server/rotate-key.sh "Garden plan" <<'EOF' … EOF        (a multi-line value, piped whole)
#   HOST=api.example.com infra/server/rotate-key.sh "Example API key"   (a key the server relays, call_api)
# A new title creates the vault item. VAULT_ONLY=1 stores it in the vault alone (no server copy, no restart).
set -euo pipefail
cd "$(dirname "$0")"
TITLE=$1 TEST=${2:-}
# Typed hidden, or piped in whole (a heredoc keeps a multi-line value, such as a YAML setting, intact).
if [ -t 0 ]; then read -rs -p "New value for \"$TITLE\" (hidden): " KEY || [ -n "$KEY" ]; echo; else KEY=$(cat); fi
# op reads a piped stdin as an item template, so its stdin is closed below.
[ -n "$KEY" ] || { echo "nothing entered" >&2; exit 1; }
if [ -n "$TEST" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $KEY" "$TEST")
  [ "$code" = 200 ] || { echo "the provider refused it (HTTP $code); nothing saved" >&2; exit 1; }
  echo "accepted by the provider"
fi
export OP_SERVICE_ACCOUNT_TOKEN="${OP_SERVICE_ACCOUNT_TOKEN:-$(cat "$HOME/.dojo/op-token")}"
V=$(../mac/vault.sh) A=$(../mac/vault.sh admin) # rotate-key runs from its own folder
op item get "$TITLE" --vault "$A" < /dev/null > /dev/null 2>&1 && V=$A # an admin key is rotated where it lives
{ op item edit "$TITLE" --vault "$V" "credential=$KEY" </dev/null >/dev/null 2>&1 && echo "vault updated"; } \
  || { op item create --category "API Credential" --title "$TITLE" --vault "$V" "credential=$KEY" </dev/null >/dev/null && echo "vault item created"; }
# HOST=api.example.com (comma-separated for several): the server relays the key to those hosts alone (call_api,
# src/act/relay.ts), reading it from the vault, so it needs no server copy. --tags replaces the item's tags.
if [ -n "${HOST:-}" ]; then
  op item edit "$TITLE" --vault "$V" --tags relay "hostname=$HOST" </dev/null >/dev/null 2>&1 || { echo "tagging failed" >&2; exit 1; }
  echo "relayed to $HOST" && exit 0
fi
[ "${VAULT_ONLY:-}" = 1 ] && exit 0 # a key nothing on the server reads (research use) stays in the vault
# --value= keeps a value that starts with a dash (a private key's -----BEGIN) from reading as an option.
NAME="/dojo/secret/$(printf '%s' "$TITLE" | sed 's/[^A-Za-z0-9_.-]\{1,\}/_/g')"
printf '%s' "$KEY" | ./admin.sh sh -c 'aws ssm put-parameter --name "$1" --type SecureString --overwrite --value="$(cat)" >/dev/null' sh "$NAME" && echo "server copy updated ($NAME)"
./admin.sh ./ssm.sh 'systemctl restart dojo && sleep 5 && systemctl is-active dojo'
