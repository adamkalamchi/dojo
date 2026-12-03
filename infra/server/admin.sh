#!/bin/bash
# Run any command with the admin AWS and Cloudflare keys read from the 1Password admin vault (vault.sh admin).
#   infra/server/admin.sh infra/server/ssm.sh 'journalctl -u dojo -n 20 -o cat'
set -euo pipefail
export OP_SERVICE_ACCOUNT_TOKEN="${OP_SERVICE_ACCOUNT_TOKEN:-$(cat "$HOME/.dojo/op-token")}"
V=$("$(dirname "$0")/../mac/vault.sh" admin)
v() { op read "op://$V/$1/credential"; }
AWS_ACCESS_KEY_ID=$(v "AWS access key ID") # one per line, so any failed read stops here
AWS_SECRET_ACCESS_KEY=$(v "AWS secret access key")
CLOUDFLARE_API_TOKEN=$(v "Cloudflare API token")
TF_VAR_cloudflare_zone_id=$(v "Cloudflare zone ID")
TF_VAR_domain=$(v "Dojo domain")
TF_VAR_cloudflare_api_token=$CLOUDFLARE_API_TOKEN
TF_CLI_ARGS_init="-backend-config=bucket=$(v "Terraform state bucket")" # Terraform's state: the install's own bucket
export TF_CLI_ARGS_init AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN TF_VAR_cloudflare_api_token TF_VAR_cloudflare_zone_id TF_VAR_domain AWS_REGION=us-east-1
exec "$@"
