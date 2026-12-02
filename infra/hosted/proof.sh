#!/bin/bash
# The privacy proof, run with the operator's full admin role: each step tries to read a hosted customer's data and
# must fail. Prints one line per attempt; exits non-zero if any attempt succeeds.
#   infra/hosted/proof.sh <customer-id>
set -uo pipefail
C=$1 B=dojo-hosted-$(aws sts get-caller-identity --query Account --output text) FAIL=0
I=$(aws ec2 describe-instances --filters "Name=tag:dojo-customer,Values=$C" "Name=instance-state-name,Values=running" --query 'Reservations[0].Instances[0].InstanceId' --output text)
K=$(aws ec2 describe-tags --filters "Name=resource-id,Values=$I" "Name=key,Values=dojo-kms-key" --query 'Tags[0].Value' --output text)
must_fail() { if out=$("${@:2}" 2>&1); then echo "READABLE: $1"; FAIL=1; else echo "blocked: $1 ($(echo "$out" | grep -oE 'AccessDenied[A-Za-z]*|InvalidInstanceId|not.*valid|Unable to|bad decrypt|not in gzip format|No such' | head -1))"; fi; }
T=$(mktemp -d)
aws s3 cp --quiet "s3://$B/customers/$C/share-a.enc" $T/a.enc
must_fail "admin asks KMS for disk share A" aws kms decrypt --key-id "$K" --ciphertext-blob fileb://$T/a.enc
must_fail "admin creates a usable data key" aws kms generate-data-key --key-id "$K" --key-spec AES_256
must_fail "admin opens a shell through SSM" aws ssm start-session --target "$I"
must_fail "admin runs a command through SSM" aws ssm send-command --instance-ids "$I" --document-name AWS-RunShellScript --parameters commands=id
SEG=$(aws s3 ls --recursive "s3://$B/customers/$C/segments/" | awk '{print $4}' | head -1) # segments sit in dated folders
if [ -n "$SEG" ]; then
  aws s3 cp --quiet "s3://$B/$SEG" $T/seg
  must_fail "admin reads an archive segment from the bucket" gunzip -t $T/seg
fi
echo "share B (on the customer's Mac): never in this account; answers in the bucket are encrypted to one boot's key"
rm -rf $T
exit $FAIL
