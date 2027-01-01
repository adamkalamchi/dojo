#!/bin/bash
# Deploy the committed HEAD to the dojo server: tarball -> deploy bucket -> SSM -> restart.
# Needs admin AWS credentials in the environment. No SSH.
set -euo pipefail
RESTART=1; [ "${1:-}" = "--no-restart" ] && RESTART=0 # --no-restart: stage the release; the next start runs it
cd "$(git rev-parse --show-toplevel)"
[ -z "$(git status --porcelain)" ] || { echo "commit first: deploy ships HEAD only" >&2; exit 1; }
SHA=$(git rev-parse --short=12 HEAD)
BUCKET=${DOJO_DEPLOY_BUCKET:-$(terraform -chdir=infra/server output -raw deploy_bucket)} # CI passes these; a Mac reads terraform
IID=${DOJO_INSTANCE_ID:-$(terraform -chdir=infra/server output -raw instance_id)}
# A release already live is not shipped again: every restart drops the requests in flight.
LIVE=$(aws s3api head-object --bucket "$BUCKET" --key releases/core.tgz --query Metadata.sha --output text 2>/dev/null || true)
[ "$RESTART" = 1 ] && [ "$LIVE" = "$SHA" ] && { echo "$SHA is live already"; exit 0; }
TMP=$(mktemp -d)
git archive --format=tar.gz -o "$TMP/$SHA.tgz" HEAD
aws s3 cp --only-show-errors "$TMP/$SHA.tgz" "s3://$BUCKET/releases/$SHA.tgz"
rm -rf "$TMP"
URL=$(aws s3 presign "s3://$BUCKET/releases/$SHA.tgz" --expires-in 900)
# The owner's apps (docs/apps.md), if the owner's apps repo has shipped a bundle: installed with the release, so they start together.
APPS=$(aws s3api head-object --bucket "$BUCKET" --key releases/apps.tgz >/dev/null 2>&1 && aws s3 presign "s3://$BUCKET/releases/apps.tgz" --expires-in 900 || true)
SCRIPT=$(cat <<REMOTE
set -euo pipefail
R=/opt/dojo/releases/$SHA
rm -rf \$R && mkdir -p \$R
curl -fsS '$URL' | tar -xz -C \$R
cd \$R && PATH=/opt/node/bin:\$PATH npm ci --omit=dev --no-audit --no-fund --loglevel=error
# Python for the entity scorer and the embedding model: rebuilt only when er/requirements.txt changes.
if ! cmp -s \$R/er/requirements.txt /opt/dojo/py/requirements.txt 2>/dev/null; then
  rm -rf /opt/dojo/py && python3 -m venv /opt/dojo/py && /opt/dojo/py/bin/pip install -q -r \$R/er/requirements.txt && /opt/dojo/py/bin/python \$R/er/embed.py --fetch /opt/dojo/py/models && cp \$R/er/requirements.txt /opt/dojo/py/
fi
# The 1Password CLI, for the key relay: installed once, here, so a running server and a fresh one both get it.
command -v op >/dev/null || \$R/infra/server/op-install.sh
# Code is read-only to the service: everything it writes belongs in DOJO_HOME (configuration or data).
chown -R root:root \$R
# The machine's name (cloud-init would set it back to its IP name on reboot).
[ "\$(hostname)" = dojo-server ] || { hostnamectl set-hostname dojo-server; echo 'preserve_hostname: true' > /etc/cloud/cloud.cfg.d/99-dojo-hostname.cfg; }
ln -sfn \$R /opt/dojo/current
# HTTPS in front holds requests across the restart below (proxy.caddy); a box bootstrapped before the import gets it.
grep -q proxy.caddy /etc/caddy/Caddyfile || sed -i 's|reverse_proxy 127.0.0.1:4370|import /opt/dojo/current/infra/server/proxy.caddy|' /etc/caddy/Caddyfile
systemctl reload caddy
[ -z '$APPS' ] || \$R/infra/server/apps.sh install '$APPS'
# The service loads apps from beside the code (src/apps.ts).
D=/etc/systemd/system/dojo.service.d
[ -f \$D/apps.conf ] || { mkdir -p \$D && printf '[Service]\\nEnvironment=DOJO_APPS=/opt/dojo/apps\\n' > \$D/apps.conf && systemctl daemon-reload; }
# A fresh server (restore from nothing): code from this release, configuration from the archive bucket, data
# pulled and indexed by the service itself on its first ticks.
[ -f /var/lib/dojo/budgets.json ] || /opt/dojo/current/infra/server/as-dojo.sh /opt/node/bin/node src/cli.ts restore
if [ $RESTART = 1 ]; then
  SECONDS=0
  systemctl restart dojo
  # The deploy succeeds only once the service answers, and says how long that took: a slow start fails it visibly.
  for i in \$(seq 1 300); do curl -fsS http://127.0.0.1:4370/health >/dev/null 2>&1 && break; sleep 1; done
  curl -fsS http://127.0.0.1:4370/health >/dev/null || { echo "dojo did not answer within 5 minutes" >&2; exit 1; }
  echo "host: \$(hostname), answering \$SECONDS s after the restart began"
  # Each release carries its packages (200 MB): the live one, never listed here, and the two before it stay.
  cd /opt/dojo/releases && ls -t | { grep -vxF "\$(basename "\$(readlink /opt/dojo/current)")" || true; } | tail -n +3 | xargs -r rm -rf --
  echo "releases kept: \$(ls | wc -l); disk: \$(df -h --output=used,pcent / | tail -1)"
else echo staged; fi
REMOTE
)
DOJO_INSTANCE_ID=$IID infra/server/ssm.sh "$SCRIPT" # a failed deploy fails the run
# The release the apps are tested against (their CI reads it).
aws s3 cp --only-show-errors --metadata-directive REPLACE --metadata "sha=$SHA" "s3://$BUCKET/releases/$SHA.tgz" "s3://$BUCKET/releases/core.tgz"
