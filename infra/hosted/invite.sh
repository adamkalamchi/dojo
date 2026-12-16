#!/bin/bash
# The owner invites a test user who pays nothing, from the owner's Mac with the admin keys (never a run log, which
# customers can read). It prints the invite code to send them; they set up as a paying customer does, with the code in
# place of their checkout id (README, "Get dojo"). The code claims one server, once; the bucket keeps only its hash.
#   infra/server/admin.sh infra/hosted/invite.sh <email>
set -euo pipefail
T=$(mktemp -d) && trap 'rm -rf "$T"' EXIT
EMAIL=$1 jq -n '{invite: {email: env.EMAIL}}' > "$T/in.json"
aws lambda invoke --region us-east-1 --function-name dojo-hosted-join --cli-binary-format raw-in-base64-out \
  --payload "file://$T/in.json" "$T/out.json" > /dev/null
jq -er '.code // error(.error)' "$T/out.json"
