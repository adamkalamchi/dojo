#!/bin/bash
# The owner's personal apps (docs/apps.md): the apps repo's CI uploads its bundle to releases/apps.tgz with the deploy
# role, then runs this to install it beside the code and restart the service. A core deploy installs it too.
#   infra/server/apps.sh                  (CI: DOJO_DEPLOY_BUCKET and DOJO_INSTANCE_ID set)
#   infra/server/apps.sh install <url>    (on the server, as root)
set -euo pipefail
A=/opt/dojo/apps
if [ "${1:-}" = install ]; then
  # Root-owned like the code; it runs on the code and the packages of the release that is current.
  rm -rf $A.new && mkdir -p $A.new && curl -fsS "$2" | tar -xz -C $A.new
  ln -s /opt/dojo/current $A.new/core && PATH=/opt/node/bin:$PATH /opt/dojo/current/infra/apps-deps.sh $A.new --omit=dev
  chown -R root:root $A.new
  rm -rf $A.old && { [ ! -e $A ] || mv $A $A.old; } && mv $A.new $A && rm -rf $A.old
  exit 0
fi
URL=$(aws s3 presign "s3://$DOJO_DEPLOY_BUCKET/releases/apps.tgz" --expires-in 900)
"$(dirname "$0")/ssm.sh" "set -e; /opt/dojo/current/infra/server/apps.sh install '$URL'; systemctl restart dojo
for i in \$(seq 1 30); do curl -fsS http://127.0.0.1:4370/health 2>/dev/null && break; sleep 2; done; systemctl is-active dojo"
