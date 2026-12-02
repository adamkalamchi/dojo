#!/bin/bash
# Watch the drill box until it has indexed every segment the archive held when the watch began, or give up.
#   ROLE=<role arn> infra/drill/watch.sh <instance-id> <minutes>
set -euo pipefail
# The role's sessions last an hour, so each pass takes a new one with the job's GitHub identity.
fresh() {
  local t
  t=$(curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -r .value)
  eval "$(aws sts assume-role-with-web-identity --role-arn "$ROLE" --role-session-name drill --web-identity-token "$t" \
    --output json | jq -r '.Credentials | "export AWS_ACCESS_KEY_ID=\(.AccessKeyId) AWS_SECRET_ACCESS_KEY=\(.SecretAccessKey) AWS_SESSION_TOKEN=\(.SessionToken)"')"
}
fresh
WANT=$(aws s3 ls --recursive "s3://dojo-archive-$(aws sts get-caller-identity --query Account --output text)/segments/" | grep -c '\.jsonl\.gz$')
echo "segments in the archive: $WANT"
for i in $(seq 0 5 "$2"); do
  ((i)) && sleep 300 && fresh
  OUT=$(infra/drill/run.sh "$1" infra/drill/check.sh || true)
  echo "$(date -u +%H:%M), $i min"
  echo "$OUT"
  N=$(echo "$OUT" | sed -n 's/^segments indexed: \([0-9]*\)$/\1/p')
  if ((${N:-0} >= WANT)); then
    echo "CAUGHT UP: all $WANT segments indexed"
    exit 0
  fi
done
echo "NOT CAUGHT UP after $2 min"
exit 1
