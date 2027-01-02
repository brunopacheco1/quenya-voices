// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// What the model test page says about a test (public/model-test.js). The page itself needs a browser.

import assert from "node:assert/strict";
import { test } from "node:test";

import { use } from "../public/lib/i18n.js";
import { afterNoTexts, askText, menuLabel, notRefusedTexts, stateText, trainingText, waitingTests } from "../public/model-test.js";

const open = { state: "open", closes_at: "2027-02-03", time_over: false, answer: null, can: { listen: true } };
const text = (over) => stateText({ ...open, ...over }, (time) => `<${time}>`);

test("after a no the page says until when it can be changed to a yes: the person's own time", () => {
  for (const answer of ["no", "taken_back"]) {
    assert.equal(text({ answer }), "You can still change your answer to yes until <2027-02-03>, your local time, unless the test ends before "
      + "for another reason.");
    // they said it before we asked: no e-mail starts their days any more
    assert.equal(text({ answer, closes_at: null }), "You can still change your answer to yes until we close this test.");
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
    if (answer !== "no") assert.match(text({ answer, closes_at: null }), /have not started yet/);
    assert.match(text({ answer, time_over: true }), /ended on <2027-02-03>/);
  }
});

test("what happens to the recordings after a test: true also for someone who left the series, or whose recordings are paused", () => {
  const no = (over) => afterNoTexts({ can: { keep: false }, keep: true, paused: false, ...over }).join(" ");
  assert.match(no({}), /^You chose to keep your recordings for later models\. If we repeat the training of this model, we do not use them\. Another series/);
  assert.match(no({ can: { keep: true } }), /^You can choose now or later/);
  assert.match(no({ keep: false }), /^We keep your recordings\./);
  assert.match(no({ unanswered: true }), /^You told us that we can use your recordings again\./);
  assert.doesNotMatch(no({}), /no training uses/);
  assert.match(no({ paused: true }), /At the moment no training uses your recordings/);
  assert.doesNotMatch(no({ paused: true, can: { keep: true } }), /we keep them/, "not for ever: the 12 months run");
  assert.match(no({ paused: true, can: { keep: true } }), /If you keep them for later models, that also tells us that we can use them again\./);
  assert.doesNotMatch(no({ paused: true }) + no({ paused: true, can: { keep: true } }), /Another series of trainings may use them/);

  const other = (over) => notRefusedTexts({ left_out: false, paused: false, ...over }).join(" ");
  assert.match(other({}), /^Nothing changes for your recordings\. If we repeat the training of this model, we may use them again/);
  assert.match(other({ left_out: true }), /^You left your recordings out.* no training that repeats it uses them/);
  assert.match(other({ paused: true }), /^At the moment no training uses your recordings/);
  assert.match(other({ replaced: true }), /^We do not repeat the training of this model\. Another series of trainings may use your recordings/);
  assert.doesNotMatch(other({ replaced: true }) + other({ left_out: true }) + other({ paused: true }), /we may use them again without/);
});

test("which model tests wait for an answer: the one that closes soonest first, and the words for it", () => {
  const one = (name, over) => ({ test: name, ...open, can: { listen: true, no: true }, unclear: false, ...over });
  const later = one("later", { closes_at: "2027-02-10T00:00:00Z" });
  const soon = one("soon", { closes_at: "2027-02-03T00:00:00Z" });
  const notStarted = one("not started", { closes_at: null });
  const names = (tests) => waitingTests(tests).map(({ test: name }) => name);
  assert.deepEqual(names([notStarted, later, soon]), ["soon", "later", "not started"]);
  for (const over of [{ can: { listen: true, no: false } }, { can: { listen: false, no: true } }, { state: "stopped" }, { state: "not_published" }, { time_over: true },
    { unclear: true }]) assert.deepEqual(names([one("x", over)]), [], JSON.stringify(over));
  const ask = (tests) => askText(waitingTests(tests), (time) => `<${time.slice(0, 10)}>`);
  assert.equal(ask([soon]), "We need your answer by <2027-02-03>, your local time.");
  assert.equal(ask([later, soon, notStarted]), "We need your answer about 3 models. We need the first one by <2027-02-03>, your local time.");
  assert.match(ask([notStarted]), /^We need your answer\. Your days to answer have not started yet/);
});

test("where a series of trainings stands: nothing to do, left, left and undone no more, started, paused", () => {
  const training = { starts_at: "2027-01-18", started: false, left_out: false, chosen_at: null, paused: false, can: { leave: true, undo: false } };
  const text = (over) => trainingText({ ...training, ...over }, (time) => `<${time}>`);
  assert.equal(text({}), "The next training starts on <2027-01-18>, your local time, at the earliest. It may use your recordings. You do not have to do anything.");
  assert.match(text({ started: true }), /^The trainings of this series could start from <2027-01-18>.*You can still leave your recordings out/);
  assert.match(text({ left_out: true, chosen_at: "x", can: { undo: true } }), /^You left your recordings out of the next training\. You can undo this until <2027-01-18>/);
  assert.equal(text({ left_out: true, chosen_at: "x", started: true }), "You left your recordings out of this series of trainings.");
  assert.match(text({ left_out: true }), /cannot read the choice.*left out/);
  assert.match(text({ paused: true }), /At the moment no training uses your recordings/);
  assert.doesNotMatch(text({ paused: true }), /may use/);
});

test("the same texts in another language, with the values where that language puts them; what is not translated stays English", () => {
  const paused = "At the moment no training uses your recordings, because you did not answer in time in a model test. You can tell us that we "
    + "can use them again.";
  const when = (time) => `<${time.slice(0, 10)}>`;
  const tests = (count) => Array.from({ length: count }, () => ({ ...open, can: { listen: true, no: true } }));
  const training = { starts_at: "2027-01-18", started: false, left_out: false, chosen_at: null, paused: true, can: { leave: true, undo: false } };
  const english = menuLabel(true);
  use("pt", {
    "You can answer until {time}, your local time. No answer counts as no.": "Até {time} (estado).",
    "We need your answer about {count} models. We need the first one by {time}, your local time.": "Até {time}: {count} modelos.",
    "Model test (answer needed)": "Teste (menu)",
    "We keep your recordings.": "Gravações (depois do não).",
    "A new series of trainings starts on {time}, your local time, at the earliest.": "Série em {time}.",
    [paused]: "Pausa.",
  });
  try {
    assert.equal(stateText(open, when), "Até <2027-02-03> (estado).");
    assert.equal(askText(tests(2), when), "Até <2027-02-03>: 2 modelos.");
    assert.equal(menuLabel(true), "Teste (menu)");
    assert.equal(menuLabel(false), "Model test");
    assert.deepEqual(afterNoTexts({ can: { keep: false }, keep: false, paused: true }),
      ["Gravações (depois do não).", "If we repeat the training of this model, we do not use them.", "Pausa."]);
    assert.deepEqual(notRefusedTexts({ paused: true }), ["Pausa."]);
    assert.equal(trainingText(training, when), "Série em <2027-01-18>. Pausa.");
  } finally {
    use("en", {});
  }
  assert.equal(menuLabel(true), english);
  assert.deepEqual(notRefusedTexts({ paused: true }), [paused]);
});
