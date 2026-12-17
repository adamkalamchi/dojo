#!/bin/bash
# The owner's view of every hosted customer, from the owner's Mac with the admin keys (never in a run log, which customers can
# read): who each server belongs to and its newest content-free events (setup steps, timings, error kinds, release,
# record counts, machine load), each server's size changes (resizes up and down, from resize.sh), then invitations not
# yet claimed and the join service's refusals and failures. Their scrubbed setup chats (src/hosted/setup-share.ts) are
# text, so they are not printed: --setup saves every customer's into a folder, one file a chat.
#   infra/server/admin.sh infra/hosted/telemetry.sh [events per customer, default 8]
#   infra/server/admin.sh infra/hosted/telemetry.sh --setup <folder>
set -euo pipefail
B=dojo-hosted-$(aws sts get-caller-identity --query Account --output text) N=${1:-8}
if [ "$N" = --setup ]; then
  for id in $(aws s3 cp --quiet "s3://$B/customers.json" - | jq -r '.[].id'); do
    aws s3 cp --quiet --recursive "s3://$B/customers/$id/telemetry/" "$2/$id/" --exclude '*' --include 'setup-chat-*.json'
  done
  exit
fi
show() { aws s3 ls "s3://$B/$1" | awk '$4 !~ /^setup-chat-/ {print $4}' | tail -n "$N" | while read -r k; do aws s3 cp --quiet "s3://$B/$1$k" -; echo; done; }
INVITES=$(aws s3 ls "s3://$B/invites/" | awk '{print $4}' | while read -r k; do aws s3 cp --quiet "s3://$B/invites/$k" -; done | jq -s .)
for id in $(aws s3 cp --quiet "s3://$B/customers.json" - | jq -r '.[].id'); do
  echo "== $id: $(jq -r --arg id "$id" '.[] | select(.id == $id) | "\(.email) (\(.by))"' <<< "$INVITES")"
  show "customers/$id/telemetry/"
  aws s3 ls "s3://$B/customers/$id/telemetry/" | awk '$4 ~ /-operator\.json$/ {print $4}' \
    | while read -r k; do aws s3 cp --quiet "s3://$B/customers/$id/telemetry/$k" -; echo; done \
    | jq -sr 'map(select(.status == "finished")) | "size changes: \(map(select(.up)) | length) up, \(map(select(.up | not)) | length) down"'
done
echo "== invited, not joined yet"
jq -r '.[] | select(.id == null) | "\(.email) (\(.by)) since \(.invited_at)"' <<< "$INVITES"
echo "== the join service's refusals and failures, last day (its own log: the kind, never who)"
aws logs filter-log-events --log-group-name /aws/lambda/dojo-hosted-join --start-time $(($(date +%s) - 86400))000 \
  --filter-pattern '?refused ?ERROR' --query 'events[].message' --output text | tr '\t' '\n' | tail -n "$N"
