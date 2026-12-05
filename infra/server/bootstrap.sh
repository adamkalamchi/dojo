#!/bin/bash
# First boot of the dojo server (Terraform templatefile: domain, archive).
# App code arrives later via deploy.sh; until then the service restarts and waits.
set -euxo pipefail
hostnamectl set-hostname dojo-server && echo 'preserve_hostname: true' > /etc/cloud/cloud.cfg.d/99-dojo-hostname.cfg
export DEBIAN_FRONTEND=noninteractive
NODE_VERSION=v25.8.2

# PostgreSQL's own apt repository: Ubuntu's pgvector (0.6) has no half-precision vectors
install -d /usr/share/postgresql-common/pgdg
curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo $VERSION_CODENAME)-pgdg main" > /etc/apt/sources.list.d/pgdg.list
apt-get update
apt-get install -y postgresql-16 postgresql-16-pgvector caddy xz-utils curl libatomic1 python3-venv unattended-upgrades

# The 1Password CLI arrives with the first deploy (deploy.sh, op-install.sh), so a running server gets it the same way.

# 2 GB swap: headroom for full rebuilds on a 2 GB box
if [ ! -f /swapfile ]; then fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab; fi

# Node, pinned and checksum-verified
cd /tmp
curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-arm64.tar.xz"
curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | grep "node-$NODE_VERSION-linux-arm64.tar.xz" | sha256sum -c -
mkdir -p /opt/node && tar -xJf "node-$NODE_VERSION-linux-arm64.tar.xz" -C /opt/node --strip-components=1

# App user and data
id dojo || useradd --system --home /var/lib/dojo --create-home --shell /usr/sbin/nologin dojo
mkdir -p /opt/dojo/releases && chown -R dojo:dojo /opt/dojo /var/lib/dojo

# Postgres: local socket, peer auth as the dojo user
sudo -u postgres psql -tc "select 1 from pg_roles where rolname = 'dojo'" | grep -q 1 || sudo -u postgres createuser dojo
sudo -u postgres psql -tc "select 1 from pg_database where datname = 'dojo'" | grep -q 1 || sudo -u postgres createdb -O dojo dojo

cat > /etc/systemd/system/dojo.service <<UNIT
[Unit]
Description=dojo memory server
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=dojo
WorkingDirectory=/opt/dojo/current
Environment=DOJO_HOME=/var/lib/dojo
Environment=DATABASE_URL=postgresql:///dojo?host=/var/run/postgresql
Environment=DOJO_S3_BUCKET=${archive}
Environment=DOJO_TOKEN_PARAM=/dojo/token
Environment=DOJO_TICK_MS=60000
Environment=DOJO_API_SOURCES=1
Environment=DOJO_APPLE=0
Environment=DOJO_DREAM=1
Environment=NODE_OPTIONS=--max-old-space-size=4096
ExecStart=/opt/node/bin/node src/cli.ts serve
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/caddy/Caddyfile <<CADDY
${domain} {
  import /opt/dojo/current/infra/server/proxy.caddy
}
CADDY

systemctl daemon-reload
systemctl enable dojo
systemctl restart caddy
