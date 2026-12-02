#!/bin/bash
# On the drill box: how far it is from a working dojo. Configuration, archive and index, one line each.
set -uo pipefail
H=/var/lib/dojo
echo "node: $(/opt/node/bin/node --version 2>/dev/null || echo 'not yet')"
echo "configuration: $(cd $H 2>/dev/null && ls *.json 2>/dev/null | tr '\n' ' ')" # whatever core and the apps restored (src/archive/configs.ts)
echo "segments pulled: $(find $H/archive/segments -type f 2>/dev/null | wc -l)"
echo "segments indexed: $(sudo -u dojo psql -h /var/run/postgresql -tAc 'select count(*) from derived_segments' dojo 2>&1 | tail -1)"
echo "turns indexed: $(sudo -u dojo psql -h /var/run/postgresql -tAc 'select count(*) from turns' dojo 2>&1 | tail -1)"
echo "last tick: $(journalctl -u dojo -o cat --since -10min | grep -E 'tick|OFFSITE' | tail -1)"
echo "health: $(curl -fsS http://127.0.0.1:4370/health 2>/dev/null || echo down)"
# A real question through MCP; only the number of hits is printed, so no record reaches the CI log.
Q='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"dojo"}}}'
A=$(curl -sS -H "authorization: Bearer $(cat $H/token 2>/dev/null)" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -d "$Q" http://127.0.0.1:4370/mcp 2>&1)
echo "search hits: $(echo "$A" | grep -o 'session=' | wc -l)"
echo "$A" | grep -q 'session=' || echo "search said: $(echo "$A" | head -c 300)" # no hits: an error, not a record
echo "service: $(systemctl is-active dojo), $(systemctl show dojo -p NRestarts --value) restarts"
echo "last failure:" # the lines before the latest exit: the error that ended it
journalctl -u dojo -o cat | tac | grep -A14 -m1 'Main process exited' | tac | cut -c1-200
