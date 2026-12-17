#!/bin/bash
# The owner's view of every hosted customer, from the owner's Mac with the admin keys (never in a run log, which customers can
# read): who each server belongs to and its newest content-free events (setup steps, timings, error kinds, release,
# record counts, machine load), each server's size changes (resizes up and down, from resize.sh), then invitations not
# yet claimed and the join service's refusals and failures. Last, each customer's two setup chats as their server sent
# them (scrubbed, src/hosted/setup-share.ts), every turn at its time on this Mac's clock.
#   infra/server/admin.sh infra/hosted/telemetry.sh [events per customer, default 8]
set -euo pipefail
B=dojo-hosted-$(aws sts get-caller-identity --query Account --output text) N=${1:-8}
keys() { aws s3 ls "s3://$B/$1" || true; } # an empty place lists nothing, which is no failure
show() { keys "$1" | awk '$4 ~ /^[0-9]/ {print $4}' | tail -n "$N" | while read -r k; do aws s3 cp --quiet "s3://$B/$1$k" -; echo; done; }
INVITES=$(keys invites/ | awk '{print $4}' | while read -r k; do aws s3 cp --quiet "s3://$B/invites/$k" -; done | jq -s .)
for id in $(aws s3 cp --quiet "s3://$B/customers.json" - | jq -r '.[].id'); do
  echo "== $id: $(jq -r --arg id "$id" '.[] | select(.id == $id) | "\(.email) (\(.by))"' <<< "$INVITES")"
  show "customers/$id/telemetry/"
  keys "customers/$id/telemetry/" | awk '$4 ~ /-operator\.json$/ {print $4}' \
    | while read -r k; do aws s3 cp --quiet "s3://$B/customers/$id/telemetry/$k" -; echo; done \
    | jq -sr 'map(select(.status == "finished")) | "size changes: \(map(select(.up)) | length) up, \(map(select(.up | not)) | length) down"'
done
echo "== invited, not joined yet"
jq -r '.[] | select(.id == null) | "\(.email) (\(.by)) since \(.invited_at)"' <<< "$INVITES"
echo "== the join service's refusals and failures, last day (its own log: the kind, never who)"
aws logs filter-log-events --log-group-name /aws/lambda/dojo-hosted-join --start-time $(($(date +%s) - 86400))000 \
  --filter-pattern '?refused ?ERROR' --query 'events[].message' --output text | tr '\t' '\n' | tail -n "$N"
# Each time as it reads here: Postgres writes an offset (+00:00), which jq's fromdate does not take.
LOCAL='def local: if . == null then "(no time)" else capture("^(?<t>[^.+Z]{19})[.0-9]*(?<z>Z|[+-][0-9:]{5})$") | (.t + "Z" | fromdate)
  - (if .z == "Z" then 0 else (if .z[0:1] == "-" then -1 else 1 end) * ((.z[1:3] | tonumber) * 3600 + (.z[4:6] | tonumber) * 60) end)
  | strflocaltime("%b %e %H:%M %Z") end;'
for id in $(aws s3 cp --quiet "s3://$B/customers.json" - | jq -r '.[].id'); do
  for n in 1 2; do
    aws s3 cp --quiet "s3://$B/customers/$id/telemetry/setup-chat-$n.json" - 2> /dev/null \
      | id=$id jq -r "$LOCAL"' "== \(env.id) setup chat \(.chat), sent \(.at | local)", (.turns[] | "\(.at | local) \(.role): \(.text)\n")' || true
  done
done
