# SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
# SPDX-License-Identifier: Apache-2.0
"""
Prepares the site's static files. npm run dev and npm test run this first (package.json); deploy/setup.sh runs it on the server.

- public/script.tsv: the recording script from Quenya-TTS with an ipa column from its quenya_g2p, for the
  pronunciation hint.
- public/privacy.html, cookies.html, terms.html, stats.html: legal/*.html with the values of site.json filled in.
- for each other language that is offered ("languages" in site.json): public/<language>/*.html from legal/<language>/,
  and public/lang/<language>.json from lang/. public/lang/index.json says which languages these are.

    python3 build.py                   # needs only the Python standard library
    python3 build.py --deploy          # deploy/setup.sh: stops if site.json still lacks a contact e-mail or backup_provider
    python3 build.py --all-languages   # npm run dev and npm test: offers also the languages that are not switched on yet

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
import shutil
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


# For each language: its tag and name as in public/lib/i18n.js, and how it writes a date.
LANGUAGES = {
    "en": ("en-GB", "English", "{day} {month} {year}", ["January", "February", "March", "April", "May", "June", "July",
           "August", "September", "October", "November", "December"]),
    "pt": ("pt-BR", "Português (Brasil)", "{day} de {month} de {year}", ["janeiro", "fevereiro", "março", "abril", "maio",
           "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"]),
    "fr": ("fr", "Français", "{day} {month} {year}", ["janvier", "février", "mars", "avril", "mai", "juin", "juillet",
           "août", "septembre", "octobre", "novembre", "décembre"]),
    "de": ("de", "Deutsch", "{day}. {month} {year}", ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli",
           "August", "September", "Oktober", "November", "Dezember"]),
}


def fill(template, site, messages):
    """The page with the values of site.json. Those that are words are given in its language, if lang/ has them."""
    def value(match):
        key = match.group(1)
        if key not in site:
            raise KeyError(f"site.json has no {key!r}")
        if site[key] == "" and key != "languages":
            return f"[{key} not set in site.json]"
        return messages.get(str(site[key])) or str(site[key])
    return re.sub(r"\{\{(\w+)\}\}", value, template)


def long_date(date, language):
    year, month, day = (int(part) for part in date.split("-"))
    _, _, form, months = LANGUAGES[language]
    first = {"pt": "1º", "fr": "1er"}.get(language, 1)
    return form.format(day=first if day == 1 else day, month=months[month - 1], year=year)


def language_links(name, language, offered):
    """The same page in the other languages, for the top of a legal page; nothing if there is only English."""
    if len(offered) < 2:
        return ""
    root = "" if language == "en" else "../"
    links = []
    for other in offered:
        tag, own_name = LANGUAGES[other][:2]
        if other == language:
            links.append(f'<span aria-current="true">{own_name}</span>')
        else:
            path = f"{root}{name}" if other == "en" else f"{root}{other}/{name}"
            links.append(f'<a href="{path}" lang="{tag}" hreflang="{tag}">{own_name}</a>')
    return f'<p class="languages">{" · ".join(links)}</p>'


def offered_languages(site, every=False):
    offered = list(LANGUAGES) if every else [language for language in LANGUAGES if language in site["languages"]]
    return [language for language in offered
            if language == "en" or os.path.exists(os.path.join(HERE, "lang", f"{language}.json"))]


def build_legal(deploy=False, every=False):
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
    offered = offered_languages(site, every)
    missing = [language for language in site["languages"] if language not in offered]
    if missing:
        sys.exit(f"site.json offers {', '.join(missing)}, but lang/ has no such file.")
    # what an earlier build left of a language that is offered no more
    for language in LANGUAGES:
        if language != "en":
            shutil.rmtree(os.path.join(HERE, "public", language), ignore_errors=True)
    shutil.rmtree(os.path.join(HERE, "public", "lang"), ignore_errors=True)
    os.makedirs(os.path.join(HERE, "public", "lang"))
    with open(os.path.join(HERE, "public", "lang", "index.json"), "w", encoding="utf8") as f:
        json.dump({"offered": offered}, f)
    for language in offered:
        messages = {}
        folder = "legal" if language == "en" else f"legal/{language}"
        target = "public" if language == "en" else f"public/{language}"
        if language != "en":
            shutil.copyfile(os.path.join(HERE, "lang", f"{language}.json"), os.path.join(HERE, "public", "lang", f"{language}.json"))
            with open(os.path.join(HERE, "lang", f"{language}.json"), encoding="utf8") as f:
                messages = json.load(f)
            os.makedirs(os.path.join(HERE, target))
        for name in sorted(name for name in os.listdir(os.path.join(HERE, "legal")) if name.endswith(".html")):
            source = os.path.join(HERE, folder, name)
            if not os.path.exists(source):
                if language in site["languages"]:
                    sys.exit(f"site.json offers {language}, but {folder}/{name} is missing.")
                print(f"WARNING: {folder}/{name} is missing.", file=sys.stderr)
                continue
            values = {**site, "last_updated_long": long_date(site["last_updated"], language),
                      "languages": language_links(name, language, offered),
                      "home": "./?lang=en" if language == "en" else f"../?lang={language}"}
            with open(source, encoding="utf8") as f:
                page = fill(f.read(), values, messages)
            with open(os.path.join(HERE, target, name), "w", encoding="utf8") as f:
                f.write(page)
            print(f"{folder}/{name} -> {target}/{name}")


if __name__ == "__main__":
    build_script()
    build_legal(deploy="--deploy" in sys.argv[1:], every="--all-languages" in sys.argv[1:])
