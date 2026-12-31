// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// What the model test page says about a test (public/model-test.js). The page itself needs a browser.

import assert from "node:assert/strict";
import { test } from "node:test";

import { afterNoTexts, notRefusedTexts, stateText } from "../public/model-test.js";

const open = { state: "open", closes_at: "2027-02-03", time_over: false, answer: null, can: { listen: true } };
const text = (over) => stateText({ ...open, ...over }, (time) => `<${time}>`);

test("after a no the page never says that there is time until the day the person's own time ends", () => {
  for (const answer of ["no", "taken_back"]) {
    assert.equal(text({ answer }), "You can still change your answer to yes until we close this test. After a no we wait at least 24 hours "
      + "before we close it, unless it ends for another reason. After <2027-02-03>, your local time, you can no longer say yes.");
  }
  assert.match(text({}), /^You can answer until <2027-02-03>, your local time\. No answer counts as no\.$/);
  assert.match(text({ answer: "yes" }), /ends on <2027-02-03>.*You can take back your yes at any time/);
});

test("where a test stands: one sentence for each case, whatever was answered", () => {
  for (const answer of [null, "yes", "no"]) {
    assert.match(text({ answer, state: "stopped" }), /can no longer be heard/);
    assert.match(text({ answer, state: "not_published" }), /will not be published/);
    assert.match(text({ answer, state: "published" }), /was published/);
    assert.match(text({ answer, state: "withdrawn" }), /no longer offer/);
    assert.match(text({ answer, can: { listen: false } }), /something is wrong with its test/);
    assert.match(text({ answer, closes_at: null }), /have not started yet/);
    assert.match(text({ answer, time_over: true }), /ended on <2027-02-03>/);
  }
});

test("what happens to the recordings: true also for someone who is in another series, or took back \"include me\"", () => {
  const no = (over) => afterNoTexts({ can: { keep: false }, keep: true, in_other_series: false, ...over }).join(" ");
  assert.match(no({}), /^You chose to keep your recordings for later models\. The series of trainings of this model does not use them again\./);
  assert.match(no({}), /stay unused for long/);
  assert.match(no({ can: { keep: true } }), /^You can choose now or later/);
  assert.match(no({ keep: false }), /^We keep your recordings\./);
  assert.match(no({ in_other_series: true }), /another series of trainings, so that series may still use them/);
  assert.doesNotMatch(no({ in_other_series: true }), /unused/);

  const other = (tookBack, inOthers) => notRefusedTexts({ include_me_taken_back: tookBack, in_other_series: inOthers }).join(" ");
  assert.match(other(false, false), /^Nothing changes for your recordings\. A training that repeats this one may use them again/);
  assert.match(other(true, false), /^You took back your yes.* does not use them\. If your recordings stay unused for long/);
  assert.match(other(true, true), /^You took back your yes.* does not use them\. You have also included/);
  assert.doesNotMatch(other(true, false) + other(true, true), /may use them again/);
});
