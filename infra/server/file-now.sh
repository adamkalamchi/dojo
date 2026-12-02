# Run on the server (via ssm.sh): file every unfiled thread now, as the service would, and report the count.
/opt/dojo/current/infra/server/as-dojo.sh DOJO_SSM_SECRETS=1 /opt/node/bin/node src/cli.ts infer-topics 2>&1 | tail -3
journalctl -u dojo --since "-1 hour" -o cat | grep -E "filed|understand" | tail -3
