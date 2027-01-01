#!/bin/bash
# Images no server can start from any more go, with the snapshots they were made of, which AWS bills for as long as they
# are there: everything older than the oldest approved release (the newest two lines of releases.json, main.tf), so also
# what a build that failed half way left. A newer build, whose release line stable does not have yet, stays. Run by the
# hosted workflow after each apply. A server whose own release is older (stopped for payment, say) needs no old image:
# Terraform makes it again from the newest approved one (main.tf, `ami`).
#   infra/hosted/prune.sh
set -euo pipefail
APPROVED=$(jq -c '[.[-2:][] | "dojo-hosted-" + .version]' "$(dirname "$0")/releases.json")
IMAGES=$(aws ec2 describe-images --owners self --filters 'Name=name,Values=dojo-hosted-*' --output json)
# The oldest approved image's snapshot; with any approved image missing, nothing is judged old.
S=$(jq -er --argjson a "$APPROVED" '[.Images[] | select(.Name | IN($a[]))] | sort_by(.CreationDate)
  | if length == ($a | length) and length > 0 then .[0].BlockDeviceMappings[0].Ebs.SnapshotId else empty end' <<< "$IMAGES") \
  || { echo "::warning::an approved image is missing: no old image was removed"; exit 0; }
# What the image example's builds upload (image/build.sh): never a backup, which carries another description.
SNAPSHOTS=$(aws ec2 describe-snapshots --owner-ids self --filters 'Name=description,Values=al2023-attestable-image-example*' --output json)
OLD=$(jq -r --arg s "$S" '(.Snapshots[] | select(.SnapshotId == $s).StartTime) as $cut | .Snapshots[] | select(.StartTime < $cut).SnapshotId' <<< "$SNAPSHOTS")
N=0
for s in $OLD; do
  for a in $(jq -r --arg s "$s" '.Images[] | select(.BlockDeviceMappings[0].Ebs.SnapshotId == $s).ImageId' <<< "$IMAGES"); do
    aws ec2 deregister-image --image-id "$a" > /dev/null
  done
  aws ec2 delete-snapshot --snapshot-id "$s" > /dev/null && N=$((N + 1))
done
echo "old images' snapshots removed: $N"
