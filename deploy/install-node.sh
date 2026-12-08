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
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
version=$(sed -n 's/^FROM node:\([0-9][0-9.]*\)$/\1/p' "$here/node.Dockerfile")
if [ -z "$version" ]; then
    echo "Node.js: deploy/node.Dockerfile names no version (FROM node:1.2.3). Nothing was installed." >&2
    exit 1
fi
if [ "$(/usr/local/bin/node --version 2>/dev/null || true)" = "v$version" ]; then
    exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
base="https://nodejs.org/dist/v$version"
file="node-v$version-linux-x64.tar.xz"
curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
curl -fsSL "$base/SHASUMS256.txt.sig" -o "$tmp/SHASUMS256.txt.sig"
curl -fsSL "https://github.com/nodejs/release-keys/raw/HEAD/gpg/pubring.kbx" -o "$tmp/pubring.kbx"
if ! gpgv --keyring "$tmp/pubring.kbx" "$tmp/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt" 2> "$tmp/gpgv.log"; then
    cat "$tmp/gpgv.log" >&2
    echo "Node.js: the list of checksums is not signed by a Node.js release key. Nothing was installed." >&2
    exit 1
fi
if [ "${1:-}" = "--check" ]; then # everything but the download and the installation, to try this script
    grep " $file\$" "$tmp/SHASUMS256.txt"
    exit 0
fi
curl -fsSL "$base/$file" -o "$tmp/$file"
(cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c - > /dev/null)
# nothing of the release before may stay behind
rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node
tar -xJf "$tmp/$file" -C /usr/local --strip-components=1
echo "Node.js v$version installed"
