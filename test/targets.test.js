// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import site from "../site.json" with { type: "json" };
import { t, use } from "../public/lib/i18n.js";
import { duration, nextTarget, nextText } from "../public/lib/targets.js";
import { trainingText } from "../public/stats.js";

test("the goals in site.json start at the training minimum and grow", () => {
  const minutes = site.speech_targets.map((target) => target.minutes);
  assert.equal(minutes[0], site.minimum_training_minutes);
  assert.deepEqual(minutes, [...minutes].sort((a, b) => a - b));
  assert.equal(new Set(minutes).size, minutes.length);
  for (const target of site.speech_targets) assert.ok(target.name && target.about);
});

test("goals read as hours or minutes, and the next one is the first not reached", () => {
  assert.equal(duration(60), "1 hour");
  assert.equal(duration(600), "10 hours");
  assert.equal(duration(45), "45 min");
  const targets = [{ minutes: 60, name: "A" }, { minutes: 300, name: "B" }];
  assert.equal(nextTarget(targets, 0).name, "A");
  assert.equal(nextTarget(targets, 60).name, "B");
  assert.equal(nextTarget(targets, 300), null);
  assert.equal(nextText(targets, 12.5), "Next goal: A at 1 hour, 47.5 more minutes to go.");
  assert.match(nextText(targets, 400), /Every goal is reached/);
  assert.equal(nextText(targets, 60), "Next goal: B at 5 hours, 240.0 more minutes to go.");
  assert.equal(nextText([{ minutes: 45, name: "C" }], 12), "Next goal: C at 45 min, 33.0 more minutes to go.");
});

test("numbers are rounded as they always were, and never grouped", () => {
  for (const value of [0, 0.05, 1.15, 12.35, 47.5, 599.95, 1234.5]) assert.equal(t.number(value, 1), value.toFixed(1));
});

test("goals and the Progress page in another language: names, numbers, dates and plurals too", () => {
  use("pt", {
    A: "Um", "{count} hours": { one: "{count} hora", other: "{count} horas" },
    "Next goal: {name} at {count} hours, {left} more minutes to go.": { one: "{name}, {count} hora: {left}", other: "{name}, {count} horas: {left}" },
    "The minimum was reached on {reached}. The first training starts no earlier than {start}.": "{reached}; {start}",
  });
  try {
    assert.deepEqual([duration(60), duration(300)], ["1 hora", "5 horas"]);
    assert.equal(nextText([{ minutes: 60, name: "A" }], 12.5), "Um, 1 hora: 47,5");
    assert.equal(nextText([{ minutes: 300, name: "A" }], 12.5), "Um, 5 horas: 287,5");
    assert.equal(trainingText({ minimum_reached_at: "2027-02-01T12:00:00Z", earliest_training_at: "2027-03-20T12:00:00Z" }, new Date("2027-03-10T12:00:00Z")),
      "1º de fevereiro de 2027; 20 de março de 2027");
  } finally {
    use("en", {});
  }
});

test("the Progress page says what a training still waits for, and never that it may start without asking", () => {
  const now = new Date("2027-03-10T12:00:00Z");
  const reached = { minimum_reached_at: "2027-02-01T12:00:00Z" };
  assert.match(trainingText({ minimum_reached_at: null }, now), /^No training yet: it waits for the first goal\./);
  assert.equal(trainingText({ ...reached, earliest_training_at: "2027-03-20T12:00:00Z" }, now),
    "The minimum was reached on 1 February 2027. The first training starts no earlier than 20 March 2027.");
  assert.equal(trainingText({ ...reached, earliest_training_at: "2027-03-03T12:00:00Z" }, now),
    "The minimum was reached on 1 February 2027, and the waiting time is over. Before a new series of trainings "
    + "starts, we tell each volunteer by e-mail, and they can leave their recordings out of it.");
});
