#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0

# Sets up the site on a fresh Ubuntu 24.04 machine, as root:
#   curl -fsSLO https://raw.githubusercontent.com/brunopacheco1/quenya-voices/v1.0.0/deploy/setup.sh
#   sudo bash setup.sh voices.pacheco.lu v1.0.0 [commit]
# The version is a release tag, and only a tag: only what was released goes live, never whatever was merged
# last, and never a branch that happens to have the name.
#
# The commit is the one the tag must point to (the full 40 characters). Give it: a tag can be moved by whoever
# controls the repository on GitHub, and everything below runs as root. With the commit as you know it from
# your own checkout (git rev-parse v1.0.0^{commit}), a tag that was moved stops the deploy before anything of
# it runs. For the same reason, fetch this file by that commit rather than by the tag (replace v1.0.0 in the
# address above). Without it, the commit that goes live is printed for you to compare.
#
# Then fill in /etc/quenya-voices.env and run: sudo systemctl restart quenya-voices
# Running it again is safe: it updates the code, Node.js and Caddy, and keeps the settings. Node.js is the
# version the release names (deploy/node.Dockerfile): it changes with a release, like everything else.
set -euo pipefail

USAGE="usage: setup.sh <site address, e.g. voices.pacheco.lu> <release tag, e.g. v1.0.0> [the commit it must point to]"
DOMAIN="${1:?$USAGE}"
REF="${2:?$USAGE}"
COMMIT="${3:-}"
APP=/opt/quenya-voices
if ! [[ "$REF" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Not a release tag (like v1.0.0): $REF" >&2
    exit 1
fi
if [ -n "$COMMIT" ] && ! [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Not a full commit id (40 characters, 0-9 and a-f): $COMMIT" >&2
    exit 1
fi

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
# Some fixes (the kernel's, mostly) only take effect after a restart of the machine: it then restarts by itself,
# at 05:30 by its own clock (UTC on Gcore's images), well after the nightly copy of the storage, which starts
# at 03:00. The site is back within a minute; an upload at that very moment would have to be
# done again.
cat > /etc/apt/apt.conf.d/53quenya-voices-reboot <<'CONF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "05:30";
CONF

id quenya &>/dev/null || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin quenya
if [ -d "$APP/.git" ]; then
    git -C "$APP" fetch -q --tags --force origin
else
    git clone -q https://github.com/brunopacheco1/quenya-voices.git "$APP"
fi
# Nothing of the new version has run yet, and nothing does if the tag is not what it should be.
if ! FOUND=$(git -C "$APP" rev-parse -q --verify "refs/tags/$REF^{commit}"); then
    echo "There is no release tag $REF in the repository. The site was not changed." >&2
    exit 1
fi
if [ -n "$COMMIT" ] && [ "$FOUND" != "$COMMIT" ]; then
    echo "The tag $REF points to commit $FOUND on GitHub, not to $COMMIT as expected." >&2
    echo "Someone moved the tag, or the commit you gave is another release's. The site was not changed." >&2
    exit 1
fi
git -C "$APP" checkout -q --detach "$FOUND"
if [ -n "$COMMIT" ]; then
    echo "Deploying $REF, commit $FOUND, as expected"
else
    echo "Deploying $REF, commit $FOUND: compare it with the release you made"
fi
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

# Does the site answer? Not on a first set-up, where its settings are still to be filled in.
if grep -q '^STORAGE_KEY=..' /etc/quenya-voices.env; then
    for _ in $(seq 30); do
        if curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:8787/api/public/stats; then
            echo "Done: https://$DOMAIN is running $REF (DNS must point to this machine for the certificate)."
            exit 0
        fi
        sleep 2
    done
    echo "The site does not answer after the update. Its last lines (journalctl -u quenya-voices):" >&2
    journalctl -u quenya-voices -n 15 --no-pager >&2 || true
    exit 1
fi
echo "Done: the site starts once /etc/quenya-voices.env is filled in (https://$DOMAIN; DNS must point to this machine for the certificate)."
