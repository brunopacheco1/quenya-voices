// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The consent in the language it was read in: the record holds the version, the language and the wording the page showed,
// and the proof that stays after a deletion holds them too. These tests go through the languages that are offered, so they
// hold with English alone and with any other.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONSENT_VERSION, INTRO, STATEMENTS, consentCurrent, consentProof, consentRecord, introIn, receiptMail, statementsIn, termsIn,
} from "../src/consent.js";
import { OFFERED, isOffered, textsIn } from "../src/languages.js";
import { consentForm } from "./consents.js";
import site from "../site.json" with { type: "json" };

const EMAIL = "ana@example.org";
const NOW = new Date("2027-01-05T10:00:00.000Z");
const form = (fields = {}) => ({ ...consentForm("Ana"), version: CONSENT_VERSION, language: "en", ...fields });
const record = (fields, previous) => consentRecord(form(fields), EMAIL, previous, NOW);

test("terms of another version, or of none, are not accepted: the page must be reloaded", () => {
  for (const version of ["2026-12-19", "", null, undefined, 20270101]) {
    assert.deepEqual(record({ version }), {
      error: "The terms have changed since you opened this page. Reload the page, then read them again.", status: 409,
    }, String(version));
  }
  assert.equal(consentRecord(null, EMAIL).status, 409, "no form at all");
});

test("a language that is not offered is refused, and nothing is stored in English instead", () => {
  for (const language of ["xx", "EN", "pt-BR", "", "constructor", "../en", 1, ["en"], {}]) {
    assert.equal(isOffered(language), false);
    assert.deepEqual(record({ language }), { error: "This page is out of date. Reload it, then try again.", status: 409 }, String(language));
  }
});

test("what is wrong with the form itself is said without a status of its own", () => {
  for (const language of OFFERED) {
    assert.deepEqual(record({ language, accepted: { own_voice: true, terms: true } }), { error: "To record, tick every box." });
    assert.deepEqual(record({ language, accepted: undefined }), { error: "To record, tick every box." });
    assert.deepEqual(record({ language, credit_name: "x".repeat(81) }), { error: "The name is too long (80 characters at most)." });
  }
});

test("a page that was open while a release corrected a word under the same date must be reloaded", () => {
  for (const language of OFFERED) {
    const shown = termsIn(language);
    assert.equal(record({ language, wording_id: shown.wording_id }).language, language);
    assert.equal(record({ language, wording_id: "0123456789abcdef" }).status, 409);
  }
  assert.equal(new Set(OFFERED.map((language) => termsIn(language).wording_id)).size, OFFERED.length);
});

test("the record keeps the language with the wording that was shown in it", () => {
  assert.ok(OFFERED.includes("en"));
  for (const language of OFFERED) {
    const stored = record({ language });
    assert.equal(stored.language, language);
    assert.equal(stored.consent_version, CONSENT_VERSION);
    assert.deepEqual(stored.intro, introIn(language));
    assert.deepEqual(stored.statements, statementsIn(language).map((statement) => ({ ...statement, agreed: true })));
    assert.ok(consentCurrent(stored), "a consent counts the same in every language");
    // the same boxes in every language, and no text left in English
    assert.deepEqual(stored.statements.map(({ id }) => id), STATEMENTS.map(({ id }) => id));
    assert.equal(stored.intro.length, INTRO.length);
    if (language !== "en" && site.languages.includes(language)) { // one that is not switched on yet may have gaps
      stored.intro.forEach((text, i) => assert.notEqual(text, INTRO[i]));
      stored.statements.forEach(({ text }, i) => assert.notEqual(text, STATEMENTS[i].text));
    }
  }
});

test("a form that names no language is one in English", () => {
  const stored = record({ language: undefined });
  assert.equal(stored.language, "en");
  assert.deepEqual(stored.intro, INTRO);
});

test("the receipt is in the language of the record, and links to the pages in it", () => {
  for (const language of OFFERED) {
    const t = textsIn(language);
    const stored = record({ language });
    const receipt = receiptMail(stored, "https://voices.example");
    assert.equal(receipt.subject, t("Quenya Voices: your receipt"));
    assert.ok(receipt.text.includes(t.when(stored.accepted_at)));
    assert.ok(receipt.text.includes(`https://voices.example/${t.page("terms.html")}`));
    assert.ok(receipt.text.includes(`- ${stored.statements[0].text}\n`));
  }
  // from before the site had other languages
  const { language, ...older } = record();
  assert.deepEqual(receiptMail(older, "https://voices.example"), receiptMail(record(), "https://voices.example"));
});

test("an earlier consent keeps its language in the list, and one that never named it gets none", () => {
  for (const language of OFFERED) {
    const first = { ...record({ language }), consent_version: "2026-12-30" };
    const { language: left, ...older } = first;
    const [entry] = record({}, first).earlier;
    assert.equal(entry.language, language);
    assert.equal(entry.consent_version, "2026-12-30");
    assert.ok(!("language" in record({}, older).earlier[0]));
    // and it stays when the terms change once more
    const second = { ...record({}, first), consent_version: "2026-12-31" };
    assert.deepEqual(record({}, second).earlier.map((one) => one.language), [language, "en"]);
  }
});

test("the proof that stays after a deletion keeps the language with the wording, and no name or address", () => {
  for (const language of OFFERED) {
    const stored = record({ language });
    const proof = consentProof(stored);
    assert.equal(proof.language, language);
    assert.deepEqual([proof.intro, proof.statements], [stored.intro, stored.statements]);
    assert.ok(!("email" in proof) && !("credit_name" in proof));
    const { language: left, ...older } = stored;
    assert.ok(!("language" in consentProof(older)));
  }
});
