#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0

# Sets up the site on a fresh Ubuntu 24.04 machine, as root:
#   curl -fsSLO https://raw.githubusercontent.com/brunopacheco1/quenya-voices/v1.0.0/deploy/setup.sh
#   sudo bash setup.sh voices.pacheco.lu v1.0.0
# The version is a release tag: only what was released goes live, never whatever was merged last. (A branch
# name works too, for a test machine.)
# Then fill in /etc/quenya-voices.env and run: sudo systemctl restart quenya-voices
# Running it again is safe: it updates the code, Node.js and Caddy, and keeps the settings. Node.js is the
# version the release names (deploy/node.Dockerfile): it changes with a release, like everything else.
set -euo pipefail

USAGE="usage: setup.sh <site address, e.g. voices.pacheco.lu> <version, e.g. v1.0.0>"
DOMAIN="${1:?$USAGE}"
REF="${2:?$USAGE}"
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
# Node.js from nodejs.org, its signature and checksum checked: the version this release names.
bash deploy/install-node.sh
# --ignore-scripts: no package runs code of its own while installing, as root
npm ci --omit=dev --no-audit --no-fund --ignore-scripts
python3 build.py --deploy
chown -R root:root "$APP"
chmod -R go-w "$APP"

if [ ! -f /etc/quenya-voices.env ]; then
    install -m 640 -o root -g quenya deploy/quenya-voices.env.example /etc/quenya-voices.env
    echo "Fill in /etc/quenya-voices.env, then: sudo systemctl restart quenya-voices"
fi
if [ ! -f /etc/quenya-voices-mirror.env ]; then
    install -m 600 -o root -g root deploy/quenya-voices-mirror.env.example /etc/quenya-voices-mirror.env
    echo "Fill in /etc/quenya-voices-mirror.env too: without it there is no second copy of the storage."
fi
install -m 644 deploy/quenya-voices.service deploy/quenya-voices-mirror.service deploy/quenya-voices-mirror.timer \
    /etc/systemd/system/
# The new Caddyfile replaces the one in use only if Caddy can read it: a mistake in it stops here, with the site
# still running on the old one.
sed "s/SITE_DOMAIN/$DOMAIN/" deploy/Caddyfile > /etc/caddy/Caddyfile.new
if ! caddy adapt --adapter caddyfile --config /etc/caddy/Caddyfile.new > /dev/null; then
    echo "Caddy cannot read the new Caddyfile (/etc/caddy/Caddyfile.new). Nothing was restarted." >&2
    exit 1
fi
mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile

ufw allow OpenSSH > /dev/null
ufw allow http > /dev/null
ufw allow https > /dev/null
ufw --force enable > /dev/null

systemctl daemon-reload
systemctl enable -q quenya-voices caddy
systemctl enable -q --now quenya-voices-mirror.timer
systemctl restart quenya-voices caddy
echo "Done: https://$DOMAIN (DNS must point to this machine for the certificate)."
