// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The date in site.json (last_updated) is the version of the consent: when it changes, everyone is asked to
// accept again. So a change to the legal pages or to the consent statements must come with a new date. This test
// remembers the texts that belong to the date (test/legal-version.json) and fails when they differ.
//
// The others read the wording itself: the pages and the e-mails must say the same, and nothing from the time
// when one consent covered publishing too may come back.
//
// After changing the texts: set last_updated in site.json to the day of the release, then record them:
//   RECORD_LEGAL=1 node --test test/legal.test.js

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { test } from "node:test";

import { INTRO, STATEMENTS, introIn, invitationEndedMail, statementsIn } from "../src/consent.js";
import { PAUSED, TEST_INTRO, TRAINING_NONE, TRAINING_NOTICE, trainingNotice } from "../src/model-test-mails.js";
import { LEGAL_PAGES, messagesOf, pageOf } from "../lang/texts.js";
import site from "../site.json" with { type: "json" };

const LEGAL = new URL("../legal/", import.meta.url);
const RECORD = new URL("./legal-version.json", import.meta.url);
// The English pages. The folders beside them (legal/pt/) hold translations, which test/languages.test.js compares with these.
const PAGES = (await readdir(LEGAL, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();

async function textsHash() {
  const hash = createHash("sha256");
  for (const name of PAGES) hash.update(`${name}\n`).update(await readFile(new URL(name, LEGAL)));
  // The numbers and names the pages are filled with are part of what people accept. Which languages are offered is not:
  // another language changes nothing for those who agreed already.
  const { _comment, last_updated: date, speech_targets: targets, languages, ...shown } = site;
  hash.update(JSON.stringify({ INTRO, STATEMENTS, shown }));
  return hash.digest("hex");
}

// What people accept in another language: its legal pages, without the line that names the English page they were made from,
// the consent, and the words of site.json in them.
function translationHash(language) {
  const pages = LEGAL_PAGES.map((name) => [name, pageOf(language, name).replace(/^Translated from .*$/m, "")]);
  const words = Object.values(site).map((value) => messagesOf(language)[value]).filter(Boolean);
  return createHash("sha256").update(JSON.stringify([pages, introIn(language), statementsIn(language), words])).digest("hex");
}

test("the legal texts belong to the date in site.json: a change needs a new date", async () => {
  const sha256 = await textsHash();
  const translations = Object.fromEntries(site.languages.filter((language) => language !== "en").map((language) => [language, translationHash(language)]));
  if (process.env.RECORD_LEGAL) await writeFile(RECORD, `${JSON.stringify({ last_updated: site.last_updated, sha256, translations }, null, 2)}\n`);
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
  assert.deepEqual(recorded.translations, translations, "A translation of the legal pages or of the consent changed, or a language was switched on or off. If a "
    + "translation said something else than the English, set last_updated in site.json to the day of the release, so that everyone accepts "
    + "again. If not (spelling, style, a new language), keep the date. Then record them: RECORD_LEGAL=1 node --test test/legal.test.js");
  assert.match(site.consent_minimum_version, /^\d{4}-\d\d-\d\d$/);
  assert.ok(site.consent_minimum_version <= site.last_updated, "nobody could meet a minimum version later than the current one");
});

// A text as one line, without tags, and with the values of site.json filled in as build.py does.
const withoutTags = (text) => text.split("<").map((part, i) => (i ? part.slice(part.indexOf(">") + 1) : part)).join("");
const plain = (text) => withoutTags(text.replace(/<!--.*?-->/gs, " "))
  .replace(/\{\{(\w+)\}\}/g, (_, name) => site[name]).replace(/\s+/g, " ");
const read = async (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("the pages say the same as the e-mails, and nothing from the time when one consent covered publishing", async () => {
  const pages = PAGES.filter((name) => name.endsWith(".html")).map((name) => `legal/${name}`);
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
    assert.match(text, /We train on no volunteer's recordings and publish no model before the notice, the two automatic checks and step 2 work as described here\./);
    assert.doesNotMatch(text, /are built|have not used them|are new\.|\bToday\b|We will offer/);
  }
  // what the code does when someone leaves a series, and when somebody did not answer
  for (const text of [terms, privacy]) {
    assert.match(text, /You can leave your recordings out of a series( of trainings)? at any time, also after it has started, without deleting your account/);
    assert.match(text, /no training (at all )?uses your recordings until you tell us that we can use them again\. An answer about another model does not do that, unless you also choose to keep your recordings for later models\./);
    assert.match(text, /it does not count as a no that you have not answered/);
  }
  for (const told of [TEST_INTRO, PAUSED]) {
    assert.match(told.join(" "), /until you tell us that we can use them again\. An answer about another model does not do that, unless you also choose to keep your recordings for later models\./);
  }
  assert.match(privacy, /A no does not end the test: everyone keeps their time to listen and to answer\./);
  for (const [name, text] of Object.entries(texts)) assert.doesNotMatch(text, /24 hours/, name);
  assert.match(privacy, /Once a year we check whether the project still needs the recordings\. If it does not, we tell you and delete them\./);
  assert.match(privacy, new RegExp(`Nobody who got the notice later than ${site.training_notice_minimum_days} days before the start is in the series`));
  for (const text of [terms, privacy, ended]) assert.match(text, /for as long as it is published/);
  // a pause announces nothing new, and does not stop a test that was open before it
  for (const text of [privacy, plain(await read("README.md"))]) {
    assert.match(text, /no new series( is announced)?\. A model test that was already open runs to its end, unless (we|you) close it before, and this rule applies to it as usual\./);
  }
});

test("the two automatic checks: each text says what they ask, and that they cannot rule out an imitation", async () => {
  const pages = Object.fromEntries(await Promise.all(["privacy", "terms", "stats"].map(async (name) => [name, plain(await read(`legal/${name}.html`))])));
  const readme = plain(await read("README.md"));
  const texts = { ...pages, readme, step1: INTRO.join(" "), consent: STATEMENTS[1].text, step2: TEST_INTRO.join(" ") };
  for (const [name, text] of Object.entries(texts)) {
    assert.match(text, /\btwo automatic checks\b/i, name);
    // the larger test that this check replaced, with people who are not volunteers
    assert.doesNotMatch(text, /SLR83|never heard|outsider|voice tests?\b|automatic (voice )?tests|(test for imitation|imitation test)\b/i, name);
  }
  for (const name of ["privacy", "terms", "stats", "step1"]) {
    assert.match(texts[name], /must not imitate (you|any of them) much better than the model we started from/, name);
  }
  for (const name of ["privacy", "terms", "step1", "step2"]) {
    assert.match(texts[name], /omeone who has a sample of your voice may be able to imitate it with (a published|this) model, as with other tools\./, name);
  }
  // step 1 is kept short: there "even so" says it, and its first lines that the licence forbids it
  assert.match(texts.step1, /Its licence forbids imitating real people\..*Even so, someone who has a sample of your voice/);
  for (const name of ["privacy", "terms", "step2"]) assert.match(texts[name], /The licence forbids it, and the .*?checks? cannot rule it out\./, name);
  assert.match(pages.privacy, /We never compare one volunteer's voice with another's\./);
});

test("two consents and no third: the notice before a training is never called a question, an answer or a yes", async () => {
  const files = ["README.md", "CONTRIBUTING.md", "admin.js", "mirror.js", "server.js", "site.json", "public/index.html", "public/app.js", "public/model-test.js",
    "public/stats.js", ...PAGES.map((name) => `legal/${name}`), ...(await readdir(new URL("../src/", import.meta.url))).map((name) => `src/${name}`)];
  for (const name of files) assert.doesNotMatch(await read(name), /include[- _]me\b|third consent|three consents/i, name);
  for (const name of ["README.md", "legal/terms.html", "legal/privacy.html"]) assert.match(plain(await read(name)), /\btwo consents\b/, name);
  // step 1 says what happens before a training, and that a repeated one sends no e-mail
  assert.ok(INTRO.some((text) => text.endsWith(`About ${site.training_notice_days} days before a new series of trainings we e-mail you. You do not have to do `
    + "anything, and you can leave your recordings out of that series. A series can include repeated trainings, without a new e-mail.")));
  // nothing is asked before a later training, so the consent itself and the Privacy Notice say that it is covered
  assert.match(STATEMENTS[1].text, /This covers later trainings too, also after a model is published, until I withdraw\./);
  assert.match(plain(await read("legal/privacy.html")), /agreed to in step 1, which covers every later series too, also after a model is published, until you withdraw\./);
  const notice = [...TRAINING_NOTICE, TRAINING_NONE, trainingNotice("ana@example.org", { startsAt: "2027-01-18T06:00:00.000Z" }).text].join("\n");
  assert.match(notice, /You do not have to do anything\./);
  assert.match(notice, /The training rests on what you agreed to in step 1\./);
  assert.doesNotMatch(notice.replaceAll("say yes or no to it in step 2", ""), /\byes\b|\?|\bconsent|\bquestion about|\banswer|\bask you\b|\bmay we\b/i);
});
