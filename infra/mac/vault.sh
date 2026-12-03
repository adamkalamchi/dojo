#!/bin/bash
# The 1Password vault this install reads: DOJO_OP_VAULT, else `vault` in DOJO_HOME/config.json, else "dojo".
# `vault.sh admin` names the vault of the keys that control the infrastructure (AWS, Cloudflare, billing): `admin_vault`
# in config.json, else the same vault. Kept apart, the server's own 1Password access never reaches them.
H="${DOJO_HOME:-$HOME/.dojo}"
c() { jq -r ".$1 // empty" "$H/config.json" 2>/dev/null; }
[ "${1:-}" = admin ] && a=$(c admin_vault) && [ -n "$a" ] && { printf '%s' "$a"; exit; }
printf '%s' "${DOJO_OP_VAULT:-$(c vault | grep . || echo dojo)}"
