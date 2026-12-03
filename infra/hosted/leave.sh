#!/bin/bash
# A customer leaves and nothing of theirs is kept: their data disk, server, address, alarms and
# budget, their Mac's S3 user, every version of every object in their place in the bucket (sealed archive,
# configuration, secrets, telemetry), their claim and invitation, their Parameter Store entries; their KMS key is
# scheduled for deletion in AWS's shortest window, 7 days. Run by the hosted workflow (leave, and a trial's teardown)
# with its Terraform set up. Prints what is left: no objects, and the key pending deletion.
#   infra/hosted/leave.sh <customer-id>
set -euo pipefail
C=$1 TF="terraform -chdir=$(dirname "$0")"
B=dojo-hosted-$(aws sts get-caller-identity --query Account --output text)
. "$(dirname "$0")/customers.sh"
K=$($TF output -json customers | jq -r --arg c "$C" '.[$c].kms_key // empty')
# The disk first: Terraform never destroys one (prevent_destroy), so only this explicit path does.
for v in $(aws ec2 describe-volumes --filters "Name=tag:dojo-customer,Values=$C" --query 'Volumes[].VolumeId' --output text); do
  aws ec2 detach-volume --volume-id "$v" --force > /dev/null 2>&1 || true # already detached: nothing to do
  aws ec2 wait volume-available --volume-ids "$v" && aws ec2 delete-volume --volume-id "$v"
done
edit_customers --arg c "$C" 'map(select(.id != $c))'
# Their servers first, Terraform's and any an interrupted apply left outside its state, which would keep the rest.
I=$(aws ec2 describe-instances --filters "Name=tag:dojo-customer,Values=$C" Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[].Instances[].InstanceId' --output text)
[ -z "$I" ] || { aws ec2 terminate-instances --instance-ids $I > /dev/null && aws ec2 wait instance-terminated --instance-ids $I; }
# The server, address, alarms, budget, the Mac's user and its keys go; Terraform schedules the KMS key's deletion.
$TF apply -input=false -auto-approve -lock-timeout=30m > /dev/null

# Every version of each object (the bucket keeps versions), a thousand at a time.
purge() {
  aws s3api list-object-versions --bucket "$B" --prefix "$1" --output json \
    | jq -c '[.Versions[]?, .DeleteMarkers[]?] | map({Key, VersionId}) | range(0; length; 1000) as $i | .[$i:$i + 1000] | {Objects: ., Quiet: true}' \
    | while read -r batch; do aws s3api delete-objects --bucket "$B" --delete "$batch" > /dev/null; done
}
purge "customers/$C/"
purge "claims/$C.json"
for k in $(aws s3 ls "s3://$B/invites/" | awk '{print $4}'); do
  if aws s3 cp --quiet "s3://$B/invites/$k" - | jq -e --arg c "$C" '.id == $c' > /dev/null; then
    echo "::add-mask::${k%.json}" && purge "invites/$k"
  fi
done
P=$(aws ssm describe-parameters --parameter-filters "Key=Name,Option=BeginsWith,Values=/dojo/hosted/$C/" --query 'Parameters[].Name' --output text)
[ -z "$P" ] || aws ssm delete-parameters --names $P > /dev/null

LEFT=$(aws s3api list-object-versions --bucket "$B" --prefix "customers/$C/" --output json | jq '[.Versions[]?, .DeleteMarkers[]?] | length')
echo "objects left in their place in the bucket, every version counted: $LEFT"
[ -z "$K" ] || echo "their key: $(aws kms describe-key --key-id "$K" --query KeyMetadata.KeyState --output text)"
[ "$LEFT" = 0 ]
