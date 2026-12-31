// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The date in site.json (last_updated) is the version of the consent: when it changes, everyone is asked to
// accept again. So a change to the legal pages or to the consent statements must come with a new date. This test
// remembers the texts that belong to the date (test/legal-version.json) and fails when they differ.
//
// The second test reads the wording itself: the pages and the e-mails must say the same, and nothing from the time
// when one consent covered publishing too may come back.
//
// After changing the texts: set last_updated in site.json to the day of the release, then record them:
//   RECORD_LEGAL=1 node --test test/legal.test.js

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { test } from "node:test";

import { INTRO, STATEMENTS, invitationEndedMail } from "../src/consent.js";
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

// A text as one line, without tags, and with the values of site.json filled in as build.py does.
const withoutTags = (text) => text.split("<").map((part, i) => (i ? part.slice(part.indexOf(">") + 1) : part)).join("");
const plain = (text) => withoutTags(text.replace(/<!--.*?-->/gs, " "))
  .replace(/\{\{(\w+)\}\}/g, (_, name) => site[name]).replace(/\s+/g, " ");
const read = async (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("the pages say the same as the e-mails, and nothing from the time when one consent covered publishing", async () => {
  const pages = (await readdir(LEGAL)).filter((name) => name.endsWith(".html")).map((name) => `legal/${name}`);
  const texts = Object.fromEntries(await Promise.all([...pages, "public/index.html", "public/app.js"]
    .map(async (path) => [path, plain(await read(path))])));
  texts.invitationEndedMail = plain(invitationEndedMail("ana@example.org").text);
  for (const [name, text] of Object.entries(texts)) {
    assert.doesNotMatch(text, /may still be published|open_model|before anyone listens|stay in use|art\. 9\(2\)\(e\)/i, name);
  }
  const { "legal/terms.html": terms, "legal/privacy.html": privacy, "legal/stats.html": progress, invitationEndedMail: ended } = texts;
  // an ended invitation: no unpublished model with that person goes out, and the rule for unused recordings runs
  assert.match(terms, /can no longer sign in, even if they had said yes before/);
  assert.match(privacy, /can no longer sign in, a model that is not published yet is not published, even if they had said yes to it before/);
  assert.match(ended, /is not published yet, we do not publish it, even if you had said yes to it/);
  for (const text of [terms, privacy, ended]) {
    assert.match(text, /recordings (that are kept )?are unused/i);
    assert.match(text, new RegExp(`${site.unused_recordings_months} months`));
    assert.match(text, /want (them|your recordings) kept/);
  }
  // a rule that stays true while the project moves on: every change to these pages makes everyone accept again
  for (const text of [terms, privacy, progress]) {
    assert.match(text, /We train on no volunteer's recordings and publish no model before "include me", the test for imitation and step 2 work as described here\./);
    assert.doesNotMatch(text, /are built|have not used them|are new\.|\bToday\b|We will offer/);
  }
  // what the code does when a yes is taken back, and when somebody did not answer
  for (const text of [terms, privacy]) {
    assert.match(text, /take back (that yes at any time|your yes to "include me" at any time), also after the question has closed, without deleting your account/i);
    assert.match(text, /it does not count as a no that you have not answered/);
  }
  assert.match(privacy, /After a no we wait at least 24 hours before we close it/);
  assert.match(privacy, /count from your newest choice/);
  assert.match(privacy, new RegExp(`at least ${site.include_me_minimum_days} days before it closes, or not at all`));
  for (const text of [terms, privacy, ended]) assert.match(text, /for as long as it is published/);
  // the outsiders of the test for imitation: what the tools do with that data set outside the training machine, too
  assert.match(privacy, /To choose the speakers, we need archives of the data set once on our own computer, and delete them right after\./);
  assert.match(privacy, /we keep a public list, for as long as the test uses it: the codes that the data set gives the chosen speakers, and the file names and checksums/);
  assert.doesNotMatch(privacy, /We keep only totals/);
  // a pause asks nothing new, and does not stop what was asked before it
  for (const text of [privacy, plain(await read("README.md"))]) {
    assert.match(text, /A question that was already open runs to its end(\. So does a model test, unless we|, and so does a model test unless you) close it before\. (This|The) rule applies to both as usual\./);
    assert.doesNotMatch(text, /covers nobody new|nobody new is covered/);
  }
  assert.match(privacy, /Then that other series may still use them, and the months do not count\./);
});
