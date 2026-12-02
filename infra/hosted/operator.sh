#!/bin/bash
# One of hosted dojo's operator settings (price, payment and billing links, the join service, the GitHub sign-in app,
# the repo customers read), served by the operator's site, never kept in this repo:
#   infra/hosted/operator.sh join_url
set -euo pipefail
curl -fsS -m 30 "${DOJO_OPERATOR:-https://robotdojo.ai/hosted.json}" | jq -er ".$1 // empty"
