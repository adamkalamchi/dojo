#!/bin/bash
# Run Terraform for the server with the vault's admin keys.
#   infra/server/tf.sh apply      (any terraform subcommand; init runs first)
set -euo pipefail
cd "$(dirname "$0")"
exec ./admin.sh sh -c 'terraform init -input=false >/dev/null && exec terraform "$@"' tf "$@"
