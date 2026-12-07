#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0

# Sets up the site on a fresh Ubuntu 24.04 machine, as root:
#   curl -fsSLO https://raw.githubusercontent.com/brunopacheco1/quenya-voices/v1.0.0/deploy/setup.sh
#   sudo bash setup.sh voices.pacheco.lu v1.0.0
# The version is a release tag: only what was released goes live, never whatever was merged last. (A branch
# name works too, for a test machine.)
# Then fill in /etc/quenya-voices.env and run: sudo systemctl restart quenya-voices
# Running it again is safe: it updates the code, Node.js and Caddy, and keeps the settings. Run it again with the
# current version about once a month even without a new release: that is how Node.js gets its security fixes.
set -euo pipefail

USAGE="usage: setup.sh <site address, e.g. voices.pacheco.lu> <version, e.g. v1.0.0>"
DOMAIN="${1:?$USAGE}"
REF="${2:?$USAGE}"
NODE_MAJOR=24
APP=/opt/quenya-voices

export DEBIAN_FRONTEND=noninteractive
apt-get -qq update
apt-get -qq install -y git python3 curl xz-utils ufw unattended-upgrades gnupg \
    debian-keyring debian-archive-keyring apt-transport-https > /dev/null

# Caddy from its own package repository (https://caddyserver.com/docs/install): Ubuntu 24.04's own package is
# version 2.6, years behind. Caddy is the part that faces the internet, so it should be the current one.
if [ ! -f /etc/apt/sources.list.d/caddy-stable.list ]; then
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
        | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt-get -qq update
fi
# --force-confold: keep quiet about /etc/caddy/Caddyfile, which this script writes below anyway
apt-get -qq install -y -o Dpkg::Options::=--force-confold caddy > /dev/null

# Security fixes install by themselves every day: Ubuntu's (the default of unattended-upgrades) and Caddy's.
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
cat > /etc/apt/apt.conf.d/52quenya-voices-caddy <<'CONF'
Unattended-Upgrade::Origins-Pattern { "origin=cloudsmith/caddy/stable"; };
CONF

# Node.js from nodejs.org, checked against its published SHA-256: the latest release of NODE_MAJOR, at every run.
tmp=$(mktemp -d)
base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
file=$(grep -o "node-v[0-9.]*-linux-x64.tar.xz" "$tmp/SHASUMS256.txt" | head -1)
latest=${file#node-}
latest=${latest%-linux-x64.tar.xz}
if [ "$(/usr/local/bin/node --version 2>/dev/null || true)" != "$latest" ]; then
    curl -fsSL "$base/$file" -o "$tmp/$file"
    (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
    # nothing of the release before may stay behind
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node
    tar -xJf "$tmp/$file" -C /usr/local --strip-components=1
    echo "Node.js $latest installed"
fi
rm -rf "$tmp"

id quenya &>/dev/null || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin quenya
if [ -d "$APP/.git" ]; then
    git -C "$APP" fetch -q --tags --force origin
else
    git clone -q https://github.com/brunopacheco1/quenya-voices.git "$APP"
fi
if git -C "$APP" rev-parse -q --verify "refs/tags/$REF^{commit}" > /dev/null; then
    git -C "$APP" checkout -q --detach "refs/tags/$REF"
else
    git -C "$APP" checkout -q --detach "origin/$REF"
fi
echo "Deploying $REF ($(git -C "$APP" rev-parse --short HEAD))"
cd "$APP"
# --ignore-scripts: no package runs code of its own while installing, as root
npm ci --omit=dev --no-audit --no-fund --ignore-scripts
python3 build.py --deploy
chown -R root:root "$APP"
chmod -R go-w "$APP"

if [ ! -f /etc/quenya-voices.env ]; then
    install -m 640 -o root -g quenya deploy/quenya-voices.env.example /etc/quenya-voices.env
    echo "Fill in /etc/quenya-voices.env, then: sudo systemctl restart quenya-voices"
fi
install -m 644 deploy/quenya-voices.service /etc/systemd/system/quenya-voices.service
sed "s/SITE_DOMAIN/$DOMAIN/" deploy/Caddyfile > /etc/caddy/Caddyfile

ufw allow OpenSSH > /dev/null
ufw allow http > /dev/null
ufw allow https > /dev/null
ufw --force enable > /dev/null

systemctl daemon-reload
systemctl enable -q quenya-voices caddy
systemctl restart quenya-voices caddy
echo "Done: https://$DOMAIN (DNS must point to this machine for the certificate)."
