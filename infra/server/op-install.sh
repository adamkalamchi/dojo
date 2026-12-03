#!/bin/bash
# 1Password CLI from 1Password's own apt repository (their Linux install steps), for the key relay (src/act/relay.ts),
# which reads the opted-in keys with the server's read-only service account. deploy.sh runs it when `op` is missing.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
A=$(dpkg --print-architecture) P=AC2D62742012EA22
curl -fsS https://downloads.1password.com/linux/keys/1password.asc | gpg --dearmor --yes -o /usr/share/keyrings/1password-archive-keyring.gpg
echo "deb [arch=$A signed-by=/usr/share/keyrings/1password-archive-keyring.gpg] https://downloads.1password.com/linux/debian/$A stable main" > /etc/apt/sources.list.d/1password.list
mkdir -p /etc/debsig/policies/$P /usr/share/debsig/keyrings/$P
curl -fsS https://downloads.1password.com/linux/debian/debsig/1password.pol > /etc/debsig/policies/$P/1password.pol
curl -fsS https://downloads.1password.com/linux/keys/1password.asc | gpg --dearmor --yes -o /usr/share/debsig/keyrings/$P/debsig.gpg
apt-get update -qq && apt-get install -y -qq 1password-cli
op --version
