#!/bin/bash
# Switch the service to the index rebuild.sh built (dojo_next). The index it replaces is kept under a
# dated name (dojo_prev_YYYYMMDDHHMM); undo by running this with FROM=<that name>. Old copies are dropped
# by hand once the owner confirms (each is rebuildable from the archive). Takes the service down for seconds.
#   infra/server/ssm.sh "$(cat infra/server/swap.sh)"
set -euo pipefail
FROM=${FROM:-dojo_next}
KEEP=dojo_prev_$(date -u +%Y%m%d%H%M)
cd /tmp
sudo -u postgres psql -Atc "select 1 from pg_database where datname = '$FROM'" | grep -q 1 || { echo "no $FROM"; exit 1; }
systemctl stop dojo
sudo -u postgres psql -q -c "select pg_terminate_backend(pid) from pg_stat_activity where datname in ('dojo', '$FROM') and pid <> pg_backend_pid()"
sudo -u postgres psql -q -c "alter database dojo rename to $KEEP" -c "alter database $FROM rename to dojo"
systemctl start dojo
for i in $(seq 1 30); do curl -fsS http://127.0.0.1:4370/health >/dev/null 2>&1 && break; sleep 2; done
systemctl is-active dojo
echo "previous index kept as $KEEP"
