// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The date in site.json (last_updated) is the version of the consent: when it changes, everyone is asked to
// accept again. So a change to the legal pages or to the consent statements must come with a new date. This test
// remembers the texts that belong to the date (test/legal-version.json) and fails when they differ.
//
// After changing the texts: set last_updated in site.json to the day of the release, then record them:
//   RECORD_LEGAL=1 node --test test/legal.test.js

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { test } from "node:test";

import { INTRO, STATEMENTS } from "../src/consent.js";
import site from "../site.json" with { type: "json" };

const LEGAL = new URL("../legal/", import.meta.url);
const RECORD = new URL("./legal-version.json", import.meta.url);

async function textsHash() {
  const hash = createHash("sha256");
  for (const name of (await readdir(LEGAL)).sort()) hash.update(`${name}\n`).update(await readFile(new URL(name, LEGAL)));
  // the numbers and names the pages are filled with are part of what people accept
  const { _comment, last_updated: date, speech_targets: targets, ...shown } = site;
  hash.update(JSON.stringify({ INTRO, STATEMENTS, shown }));
  return hash.digest("hex");
}

test("the legal texts belong to the date in site.json: a change needs a new date", async () => {
  const sha256 = await textsHash();
  if (process.env.RECORD_LEGAL) await writeFile(RECORD, `${JSON.stringify({ last_updated: site.last_updated, sha256 }, null, 2)}\n`);
  const recorded = JSON.parse(await readFile(RECORD, "utf8"));
  if (recorded.sha256 !== sha256) {
    assert.notEqual(site.last_updated, recorded.last_updated,
      "The legal pages, the consent statements or the values they show changed, but last_updated in site.json did "
      + "not: nobody would be asked to accept the new texts. Set it to the day of the release.");
    assert.fail("The legal texts changed and site.json has a new date. Record them as that version: "
      + "RECORD_LEGAL=1 node --test test/legal.test.js");
  }
  assert.equal(recorded.last_updated, site.last_updated,
    "last_updated in site.json changed although the texts did not. Record the date if that is meant: "
    + "RECORD_LEGAL=1 node --test test/legal.test.js");
  assert.match(site.consent_minimum_version, /^\d{4}-\d\d-\d\d$/);
  assert.ok(site.consent_minimum_version <= site.last_updated, "nobody could meet a minimum version later than the current one");
});
