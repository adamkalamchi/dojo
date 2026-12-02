#!/bin/bash
# Set one of the owner's own settings in Parameter Store (/dojo/secret/Dojo_owner_settings), the one place dojo reads
# them from (src/config.ts, owner()); they never go in the repo. The value is JSON (a list, an object) or plain text,
# piped in or typed hidden; an empty value removes the key.
#   infra/server/owner-settings.sh deploySubject
#   infra/server/owner-settings.sh drop_chats <<< '["^\\s*reply ok\\s*$"]'
set -euo pipefail
cd "$(dirname "$0")"
KEY=$1 NAME=/dojo/secret/Dojo_owner_settings
if [ -t 0 ]; then read -rs -p "Value for $KEY (hidden; empty removes it): " V; echo; else V=$(cat); fi
CUR=$(./admin.sh aws ssm get-parameter --name "$NAME" --with-decryption --query Parameter.Value --output text 2>/dev/null || echo '{}')
NEW=$(jq -c --arg k "$KEY" --arg v "$V" 'if $v == "" then del(.[$k]) else .[$k] = ($v | try fromjson catch $v) end' <<< "$CUR")
printf '%s' "$NEW" | ./admin.sh sh -c 'aws ssm put-parameter --name "$1" --type SecureString --overwrite --value="$(cat)" >/dev/null' sh "$NAME"
echo "saved; keys: $(jq -r 'keys | join(", ")' <<< "$NEW")"
