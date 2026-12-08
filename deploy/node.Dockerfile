# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0

# The Node.js version the site runs on. The site does not run in Docker: this file exists because a FROM line is
# the one way of naming a Node.js version that Dependabot keeps up to date (.github/dependabot.yml). When a new
# release of this major version is out, Dependabot opens a pull request that changes the line below; the tests
# then run on that version (.github/workflows/test.yml). Merging, releasing and deploying it installs it on the
# server (deploy/install-node.sh). A new major version is a change you make here yourself, before the current one
# reaches its end of life (https://nodejs.org/en/about/previous-releases).
FROM node:24.23.0
