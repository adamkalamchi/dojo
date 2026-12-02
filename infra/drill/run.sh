#!/bin/bash
# Run a local script on an instance through SSM and print what it printed (no SSH anywhere).
#   infra/drill/run.sh <instance-id> <script>
set -euo pipefail
B64=$(base64 < "$2" | tr -d '\n')
PARAMS=$(node -e 'console.log(JSON.stringify({commands: ["echo " + process.argv[1] + " | base64 -d | bash"]}))' "$B64")
CID=$(aws ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript --parameters "$PARAMS" \
  --query Command.CommandId --output text)
aws ssm wait command-executed --command-id "$CID" --instance-id "$1" || true
aws ssm get-command-invocation --command-id "$CID" --instance-id "$1" --query StandardOutputContent --output text
