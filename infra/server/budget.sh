#!/bin/bash
# Approve a budget for a paid job on the server (the owner's decision, never an agent's):
#   infra/server/budget.sh eval 10 "summary model comparison"           one-time: spend from now on counts
#   infra/server/budget.sh dream 100 "summaries" month 3.3              monthly, paced to at most $3.30 a day
# Needs the admin keys (admin.sh).
set -euo pipefail
cd "$(dirname "$0")"
JOB=$1 USD=$2 NOTE=${3:-} PERIOD=${4:-} PER_DAY=${5:-}
NUM='^[0-9]+(\.[0-9]+)?$'
[[ "$JOB" =~ ^[a-z_-]+$ && "$USD" =~ $NUM && ( -z "$PERIOD" || "$PERIOD" == month ) && ( -z "$PER_DAY" || "$PER_DAY" =~ $NUM ) ]] \
  || { echo "usage: budget.sh <job> <usd> [note] [month [per_day]]" >&2; exit 1; }
./admin.sh ./ssm.sh "python3 - <<'PY'
import json, datetime, os
p = '/var/lib/dojo/budgets.json'
st = os.stat(p)  # SSM runs as root: the file keeps its owner and mode
b = json.load(open(p))
now = datetime.datetime.now(datetime.UTC).strftime('%Y-%m-%dT%H:%M:%SZ')
e = {'max_usd': $USD, 'approved_at': now[:10], 'note': '''${NOTE//\'/}'''}
e.update({'period': 'month'} if '$PERIOD' else {'since': now})
if '$PER_DAY': e['per_day'] = float('$PER_DAY')
b['$JOB'] = e
json.dump(b, open(p, 'w'), indent=2)
os.chown(p, st.st_uid, st.st_gid); os.chmod(p, st.st_mode)
print('$JOB budget:', b['$JOB'], '| caps:', b.get('_monthly'), b.get('_total'))
PY"
