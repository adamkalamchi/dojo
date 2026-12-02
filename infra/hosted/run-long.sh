#!/bin/bash
# A long command on an instance through SSM, in pieces that fit the CI role's one-hour sessions.
#   infra/hosted/run-long.sh start <instance-id> '<command>'    prints the command id
#   infra/hosted/run-long.sh wait <instance-id> <command-id> <minutes>
# wait exits 0 when it succeeded, 1 when it failed, 2 when it is still running after <minutes>.
set -euo pipefail
if [ "$1" = start ]; then
  PARAMS=$(node -e 'console.log(JSON.stringify({commands: [process.argv[1]], executionTimeout: ["7200"]}))' "$3")
  exec aws ssm send-command --instance-ids "$2" --document-name AWS-RunShellScript --parameters "$PARAMS" \
    --query Command.CommandId --output text
fi
END=$(($(date +%s) + $4 * 60))
while [ "$(date +%s)" -lt $END ]; do
  sleep 30
  S=$(aws ssm get-command-invocation --command-id "$3" --instance-id "$2" --query Status --output text 2>/dev/null || echo Pending)
  case $S in Pending | InProgress | Delayed) continue ;; esac
  aws ssm get-command-invocation --command-id "$3" --instance-id "$2" --query '[StandardOutputContent, StandardErrorContent]' --output text | tail -60
  [ "$S" = Success ] && exit 0 || exit 1
done
exit 2
