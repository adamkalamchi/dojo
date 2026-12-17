#!/bin/bash
# Resizes one hosted customer's server, on the join service's decision (join/rules.mjs, from their
# content-free health) or the owner's: another machine size, or a larger disk (disks only grow). Run by the hosted
# workflow (resize, and a trial) with the Terraform role.
#   infra/hosted/resize.sh <customer-id> <m7g.medium|m7g.large|m7g.xlarge|disk size in GB>
# A disk grows online: the volume is enlarged and the server grows into it (image dojo-grow) while it serves. A machine
# size needs a restart, which starts only right after their Mac says it is answering (src/hosted/unlock.ts), so the
# server unlocks about two minutes later instead of sitting locked; with the Mac away, nothing changes and the next
# hour's decision tries again. Each change goes in their customers.json entry (so apply keeps it), in their telemetry
# (resize events, which the owner counts with telemetry.sh) and in telemetry/resize.json, from which their agent tells
# them in chat what changed and why, and that their price does not change (src/hosted/setup.ts, resizeNews).
set -euo pipefail
C=$1 SIZE=$2 B=dojo-hosted-$(aws sts get-caller-identity --query Account --output text)
P=customers/$C/telemetry LADDER='["m7g.medium", "m7g.large", "m7g.xlarge"]' # join/rules.mjs, TYPES
! aws s3 cp --quiet "s3://$B/customers.json" - | jq -e --arg c "$C" 'any(.[]; .id == $c and .suspended)' > /dev/null \
  || { echo "stopped for payment (join/billing.mjs): it stays stopped" >&2; exit 1; }
tag() { aws ec2 describe-tags --filters "Name=resource-id,Values=$I" "Name=key,Values=$1" --query 'Tags[0].Value' --output text; }
I=$(aws ec2 describe-instances --filters "Name=tag:dojo-customer,Values=$C" Name=instance-state-name,Values=running \
  --query 'Reservations[0].Instances[0].[InstanceId]' --output text)
[[ $I == i-* ]] || { echo "no running server for this customer" >&2; exit 1; }
D=$(tag dojo-domain) TYPE=$(aws ec2 describe-instances --instance-ids "$I" --query 'Reservations[0].Instances[0].InstanceType' --output text)
read -r VOL GB <<< "$(aws ec2 describe-volumes --filters "Name=tag:dojo-customer,Values=$C" --query 'Volumes[0].[VolumeId,Size]' --output text)"
now() { date -u +%FT%T.%3NZ; }
serving() { curl -fsS -m 5 -o /dev/null "https://$D/health"; }

# Their customers.json entry keeps the new size, so the next apply agrees with it instead of undoing it.
. "$(dirname "$0")/customers.sh"
entry() { edit_customers --arg c "$C" --argjson f "$1" 'map(if .id == $c then . + $f else . end)'; }
# A resize event (counted by the owner) and, once it is done, resize.json (told to them by their agent).
note() {
  local j && j=$(jq -c --arg at "$(now)" '{at: $at, from: "operator", step: "resize"} + .' <<< "$1")
  aws s3 cp --quiet - "s3://$B/$P/$(jq -r .at <<< "$j")-operator.json" --content-type application/json <<< "$j"
  [ "$(jq -r .status <<< "$j")" != finished ] || aws s3 cp --quiet - "s3://$B/$P/resize.json" --content-type application/json <<< "$j"
  echo "telemetry: $j"
}
# Events the server sent since a moment (their keys start with the time they were sent).
since() { aws s3 ls "s3://$B/$P/" | awk -v t="$1" '$4 > t && $4 ~ /-server\.json$/ {print $4}' | while read -r k; do aws s3 cp --quiet "s3://$B/$P/$k" -; done; }

if [[ $SIZE =~ ^[0-9]+$ ]]; then
  [ "$SIZE" -gt "$GB" ] || { echo "disks only grow: it is $GB GB" >&2; exit 1; }
  T0=$(now) S0=$SECONDS FAILED=0
  aws ec2 modify-volume --volume-id "$VOL" --size "$SIZE" > /dev/null
  entry "{\"disk_gb\": $SIZE}"
  # It keeps serving: /health every ten seconds until the server reports it grew into the volume (at most 20 minutes).
  until since "$T0" | jq -e 'select(.step == "disk" and .status == "grown")' > /dev/null; do
    [ $((SECONDS - S0)) -lt 1200 ] || { echo "the server has not grown into the volume after 20 minutes" >&2; exit 1; }
    serving || FAILED=$((FAILED + 1))
    sleep 10
  done
  echo "disk $GB -> $SIZE GB, grown into online after $((SECONDS - S0))s; health checks that failed meanwhile: $FAILED"
  note "{\"status\": \"finished\", \"up\": true, \"reason\": \"disk\", \"disk_gb_from\": $GB, \"disk_gb_to\": $SIZE, \"health_failures\": $FAILED}"
  exit 0
fi

jq -e --arg s "$SIZE" 'index($s) != null' <<< "$LADDER" > /dev/null || { echo "$SIZE is not one of $LADDER" >&2; exit 1; }
[ "$SIZE" != "$TYPE" ] || { echo "already $TYPE"; exit 0; }
UP=$(jq --arg a "$TYPE" --arg b "$SIZE" 'index($b) > index($a)' <<< "$LADDER")
# Their Mac must be answering now: wait (up to six minutes; it says so every minute) for word newer than this moment.
T0=$(date -u +%s)
for _ in $(seq 1 36); do
  M=$(aws s3api head-object --bucket "$B" --key "$P/mac-answering.json" --query LastModified --output text 2> /dev/null || true)
  [ -n "$M" ] && [ "$(date -d "$M" +%s)" -ge "$T0" ] && break
  M= && sleep 10
done
if [ -z "$M" ]; then
  note "{\"status\": \"deferred\", \"error\": \"mac-away\", \"type_from\": \"$TYPE\", \"type_to\": \"$SIZE\"}"
  echo "their Mac is not answering, so the server stays as it is; the next decision tries again"
  exit 0
fi
echo "their Mac answered at $M: restarting $TYPE -> $SIZE now"
# Whatever fails from here, it goes back to the size it had and starts: never left stopped, or on a size that does not
# serve. A runner that dies in between leaves it stopped for the join service's watch, which starts it (watch.mjs).
back() {
  echo "$1: back to $TYPE" >&2
  aws ec2 stop-instances --instance-ids "$I" > /dev/null
  aws ec2 wait instance-stopped --instance-ids "$I" || true # still stopping: the start below then fails, loudly
  aws ec2 modify-instance-attribute --instance-id "$I" --instance-type "{\"Value\": \"$TYPE\"}"
  aws ec2 start-instances --instance-ids "$I" > /dev/null
  entry "{\"type\": \"$TYPE\"}"
  note "{\"status\": \"failed\", \"error\": \"$1\", \"type_from\": \"$TYPE\", \"type_to\": \"$SIZE\"}"
  exit 1
}
S0=$SECONDS
aws ec2 stop-instances --instance-ids "$I" > /dev/null
aws ec2 wait instance-stopped --instance-ids "$I" \
  && aws ec2 modify-instance-attribute --instance-id "$I" --instance-type "{\"Value\": \"$SIZE\"}" \
  && aws ec2 start-instances --instance-ids "$I" > /dev/null || back start
entry "{\"type\": \"$SIZE\"}"
until serving; do
  [ $((SECONDS - S0)) -lt 1200 ] || back not-serving-after-20-minutes
  sleep 5
done
# How long it sat locked: from its request for share B to serving.
ASK=$(aws s3api list-objects-v2 --bucket "$B" --prefix "customers/$C/unlock/$I-" --query 'sort_by(Contents, &LastModified)[-1].LastModified' --output text)
LOCKED=$(($(date -u +%s) - $(date -d "$ASK" +%s)))
echo "$TYPE -> $SIZE: serving again $((SECONDS - S0))s after the stop began, ${LOCKED}s after it asked its Mac to unlock"
note "{\"status\": \"finished\", \"up\": $UP, \"reason\": \"$([ $UP = true ] && echo up || echo down)\", \"type_from\": \"$TYPE\", \"type_to\": \"$SIZE\", \"seconds\": $((SECONDS - S0)), \"locked_seconds\": $LOCKED}"
