#!/bin/bash
# Size Postgres and the dojo process to the machine. Safe to re-run after any resize:
#   infra/server/ssm.sh "$(cat infra/server/tune.sh)"
set -euo pipefail
MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
cd /tmp
sudo -u postgres psql -q <<SQL
alter system set shared_buffers = '$((MB / 4))MB';
alter system set effective_cache_size = '$((MB * 3 / 4))MB';
alter system set maintenance_work_mem = '2GB';
alter system set work_mem = '64MB';
alter system set random_page_cost = 1.1;
alter system set max_parallel_maintenance_workers = 2;
alter system set max_connections = 100;
SQL
# Postgres minor releases (security and bug fixes) install with the OS security updates; a major version
# is a deliberate move. Majors never come through: only the installed postgresql-16 packages update.
cat > /etc/apt/apt.conf.d/51dojo-postgres <<'APT'
Unattended-Upgrade::Origins-Pattern { "origin=apt.postgresql.org,archive=${distro_codename}-pgdg"; };
Unattended-Upgrade::Package-Blacklist { "postgresql$"; "postgresql-1[7-9]"; "postgresql-2[0-9]"; };
APT
# Search reloads its index into memory after restarts and heavy nightly scans (src/index/warm.ts).
sudo -u postgres psql -q -d dojo -c 'create extension if not exists pg_prewarm'
HEAP=$((MB / 8)); [ "$HEAP" -gt 6144 ] && HEAP=6144
sed -i "s/--max-old-space-size=[0-9]*/--max-old-space-size=$HEAP/" /etc/systemd/system/dojo.service
systemctl daemon-reload
systemctl restart postgresql
systemctl restart dojo
echo "tuned for ${MB} MB: shared_buffers $((MB / 4))MB, node heap ${HEAP}MB"
