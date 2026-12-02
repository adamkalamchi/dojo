#!/bin/bash
# The 1Password vault this install reads: DOJO_OP_VAULT, else `vault` in DOJO_HOME/config.json, else "dojo".
H="${DOJO_HOME:-$HOME/.dojo}"
printf '%s' "${DOJO_OP_VAULT:-$(jq -r '.vault // empty' "$H/config.json" 2>/dev/null | grep . || echo dojo)}"
