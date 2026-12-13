# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0
"""
Prepares the site's static files. npm run dev and npm test run this first (package.json); deploy/setup.sh runs it on the server.

- public/script.tsv: the recording script from Quenya-TTS with an ipa column from its quenya_g2p, for the
  pronunciation hint.
- public/privacy.html, cookies.html, terms.html, stats.html: legal/*.html with the values of site.json filled in.

    python3 build.py            # needs only the Python standard library
    python3 build.py --deploy   # deploy/setup.sh: stops if site.json still lacks a contact e-mail or backup_provider

The script and quenya_g2p come from Quenya-TTS at the commit QUENYA_TTS_REF, downloaded once into
.cache/ and checked against the SHA-256 of each file in QUENYA_TTS_FILES. To use a local Quenya-TTS checkout
instead (offline, or to try a new script; not checked), set QUENYA_TTS_DIR.
Changing QUENYA_TTS_REF changes the lines volunteers record: line ids must stay stable once people record.
The training tools label each take from their own copy of the script, so this commit must hold the script they use.
"""

import csv
import hashlib
import json
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))

QUENYA_TTS_REPO = "brunopacheco1/Quenya-TTS"
QUENYA_TTS_REF = "8b1d6a3523a04e6ab1bdf51b2c31ce13226836fe"
# The files this site needs from that commit, each with its SHA-256. build.py runs quenya_g2p (on the server, as
# root), so it runs only what was checked here: a download that differs is refused. When QUENYA_TTS_REF changes,
# read the new files, then put their checksums here (sha256sum <file>).
QUENYA_TTS_FILES = {
    "recording/script.tsv": "37abc92c677780cc6724b6e54ba1434d5774be5036d8d89d5388a31cd1583c3b",
    "quenya_g2p/__init__.py": "bc6d51bd23a941be24002571e2d8d3c81e2299c27cd3ff5eecf99c3899420827",
    "quenya_g2p/rules.py": "3cb696e12930f6dc380d473da7e90fa030289398a0153c67140745f7dd09c99c",
}


def quenya_tts():
    """The folder holding the Quenya-TTS files this site needs."""
    local = os.environ.get("QUENYA_TTS_DIR")
    if local:
        return os.path.abspath(os.path.expanduser(local))
    folder = os.path.join(HERE, ".cache", "quenya-tts", QUENYA_TTS_REF)
    for name, expected in QUENYA_TTS_FILES.items():
        target = os.path.join(folder, name)
        if os.path.exists(target):
            with open(target, "rb") as f:
                data = f.read()
        else:
            url = f"https://raw.githubusercontent.com/{QUENYA_TTS_REPO}/{QUENYA_TTS_REF}/{name}"
            print(f"downloading {url}")
            with urllib.request.urlopen(url, timeout=60) as response:
                data = response.read()
        # checked at every build, the copy kept in .cache/ too
        found = hashlib.sha256(data).hexdigest()
        if found != expected:
            sys.exit(f"{name} of Quenya-TTS {QUENYA_TTS_REF} has SHA-256 {found}, not the {expected} in build.py: "
                     "not used. If QUENYA_TTS_REF changed, update QUENYA_TTS_FILES; otherwise delete .cache/ and try again.")
        if not os.path.exists(target):
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target + ".part", "wb") as f:
                f.write(data)
            os.replace(target + ".part", target)
    return folder


def build_script():
    folder = quenya_tts()
    sys.path.insert(0, folder)
    from quenya_g2p import to_ipa

    source = os.path.join(folder, "recording", "script.tsv")
    target = os.path.join(HERE, "public", "script.tsv")
    with open(source, encoding="utf8", newline="") as f:
        rows = list(csv.DictReader(f, delimiter="\t"))
    columns = list(rows[0].keys()) + ["ipa"]
    with open(target, "w", encoding="utf8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=columns, delimiter="\t", lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({**row, "ipa": to_ipa(row["text"])})
    print(f"{len(rows)} lines -> public/script.tsv")


MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
          "November", "December"]


def fill(template, site):
    def value(match):
        key = match.group(1)
        if key not in site:
            raise KeyError(f"site.json has no {key!r}")
        return str(site[key]) if site[key] != "" else f"[{key} not set in site.json]"
    return re.sub(r"\{\{(\w+)\}\}", value, template)


def build_legal(deploy=False):
    with open(os.path.join(HERE, "site.json"), encoding="utf8") as f:
        site = json.load(f)
    if not site.get("contact_email"):
        if deploy:
            sys.exit("contact_email is empty in site.json: the Privacy Notice needs it before the site goes live.")
        print("WARNING: contact_email is empty in site.json; fill it in before inviting anyone.", file=sys.stderr)
    if not site.get("backup_provider"):
        if deploy:
            sys.exit("backup_provider is empty in site.json: the Privacy Notice must name who keeps the second copy "
                     "of the storage (see README: Setting it up).")
        print("WARNING: backup_provider is empty in site.json; fill it in before inviting anyone.", file=sys.stderr)
    # the date of the legal pages as British English writes it: "7 December 2026"
    year, month, day = (int(part) for part in site["last_updated"].split("-"))
    site["last_updated_long"] = f"{day} {MONTHS[month - 1]} {year}"
    for name in sorted(os.listdir(os.path.join(HERE, "legal"))):
        with open(os.path.join(HERE, "legal", name), encoding="utf8") as f:
            page = fill(f.read(), site)
        with open(os.path.join(HERE, "public", name), "w", encoding="utf8") as f:
            f.write(page)
        print(f"legal/{name} -> public/{name}")


if __name__ == "__main__":
    build_script()
    build_legal(deploy="--deploy" in sys.argv[1:])
