#!/bin/bash
# Run a shell command on the dojo server over SSM and print its status and output; fails unless it succeeded. No SSH.
#   infra/server/ssm.sh 'journalctl -u dojo -n 20 -o cat'
# Needs admin AWS credentials in the environment.
set -euo pipefail
export AWS_PAGER="" # print and exit, never open less
# The server by its Name tag, so any clone can reach it (no Terraform state needed).
IID=${DOJO_INSTANCE_ID:-$(aws ec2 describe-instances --filters Name=tag:Name,Values=dojo-server,dojo Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].InstanceId' --output text)}
B64=$(printf '%s' "$1" | base64 | tr -d '\n')
PARAMS=$(node -e 'console.log(JSON.stringify({commands: ["echo " + process.argv[1] + " | base64 -d | bash"], executionTimeout: ["3600"]}))' "$B64")
CID=$(aws ssm send-command --instance-ids "$IID" --document-name AWS-RunShellScript --parameters "$PARAMS" --query Command.CommandId --output text)
# AWS's waiter gives up after about 100 seconds; a long command (a whole-tree review) runs up to its hour.
for _ in $(seq 1 360); do
  case $(aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query Status --output text 2> /dev/null || echo Pending) in
    Pending | InProgress | Delayed) sleep 10 ;;
    *) break ;;
  esac
done
OUT=$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query '[Status, StandardOutputContent, StandardErrorContent]' --output text)
echo "$OUT"
[[ $OUT == Success* ]]
