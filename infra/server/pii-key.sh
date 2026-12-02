#!/bin/bash
# Make the key for hashing private names, once (Parameter Store /dojo/secret/PII_hash_key), then publish the first list.
# The key never leaves AWS; anyone with the list but not the key learns nothing.
set -euo pipefail
cd "$(dirname "$0")"
./admin.sh sh -c 'aws ssm get-parameter --name /dojo/secret/PII_hash_key >/dev/null 2>&1 || aws ssm put-parameter --name /dojo/secret/PII_hash_key --type SecureString --value "$(openssl rand -hex 32)" >/dev/null'
echo "key ready"
./admin.sh ./ssm.sh '/opt/dojo/current/infra/server/as-dojo.sh DOJO_SSM_SECRETS=1 /opt/node/bin/node src/cli.ts private-names'
