#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0

# Installs the Node.js version named in deploy/node.Dockerfile from nodejs.org into /usr/local, as root, if it is
# not there yet. setup.sh runs it at every deploy: the server runs the version that was tested and released, and
# changes it only with a release.
#
# The download is checked twice: the list of checksums must be signed by one of the Node.js release keys (taken
# from github.com/nodejs/release-keys, so not from the server the download comes from), and the download must match
# its checksum in that list. If anything fails, nothing is installed and the Node.js already there stays.
#
# The keys are those of the people who sign releases now (no retired key), as that repository had them at the
# commit named in KEYS below: a fixed version, so that a change to that repository changes nothing here until
# someone has looked at it. When a release is signed with a key that is newer than this, the check fails, here
# and in the tests of the pull request that names the release (.github/workflows/test.yml runs this script with
# --check): read https://github.com/nodejs/release-keys/commits/main, and put the newest commit here.
set -euo pipefail

KEYS=481637f813e912c4aa3622d7964ab426c97b8e8d # of 1 September 2026

here=$(cd "$(dirname "$0")" && pwd)
version=$(sed -n 's/^FROM node:\([0-9][0-9.]*\)$/\1/p' "$here/node.Dockerfile")
if [ -z "$version" ]; then
    echo "Node.js: deploy/node.Dockerfile names no version (FROM node:1.2.3). Nothing was installed." >&2
    exit 1
fi
# --check: everything but the download and the installation, to try this script (the tests do)
if [ "${1:-}" != "--check" ] && [ "$(/usr/local/bin/node --version 2>/dev/null || true)" = "v$version" ]; then
    exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
base="https://nodejs.org/dist/v$version"
file="node-v$version-linux-x64.tar.xz"
curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
curl -fsSL "$base/SHASUMS256.txt.sig" -o "$tmp/SHASUMS256.txt.sig"
curl -fsSL "https://github.com/nodejs/release-keys/raw/$KEYS/gpg-only-active-keys/pubring.kbx" -o "$tmp/pubring.kbx"
if ! gpgv --keyring "$tmp/pubring.kbx" "$tmp/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt" 2> "$tmp/gpgv.log"; then
    cat "$tmp/gpgv.log" >&2
    echo "Node.js: the list of checksums of v$version is not signed by a release key this script knows" >&2
    echo "(deploy/install-node.sh, KEYS). Nothing was installed." >&2
    exit 1
fi
if [ "${1:-}" = "--check" ]; then
    grep " $file\$" "$tmp/SHASUMS256.txt"
    exit 0
fi
curl -fsSL "$base/$file" -o "$tmp/$file"
(cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c - > /dev/null)
# nothing of the release before may stay behind
rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node
tar -xJf "$tmp/$file" -C /usr/local --strip-components=1
echo "Node.js v$version installed"
