#!/bin/bash
# On the server: run a command as the dojo service runs, with the unit's environment plus any VAR=value given.
#   infra/server/as-dojo.sh DOJO_SSM_SECRETS=1 /opt/node/bin/node src/cli.ts infer-topics
# systemctl quotes a value with special characters ("DATABASE_URL=postgresql:///dojo?host=..."). Splitting its
# output unquoted keeps the quote in the name, so DATABASE_URL is lost and the CLI quietly opens the old
# embedded database instead of Postgres; eval reads the quoting as systemd wrote it.
set -euo pipefail
eval "unit=($(systemctl show dojo -p Environment --value))"
cd /opt/dojo/current
exec sudo -u dojo env "${unit[@]}" AWS_REGION=us-east-1 "$@"
