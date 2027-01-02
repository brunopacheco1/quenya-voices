// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The public progress page: totals only, no names. build.py makes one page for each language (legal/stats.html): its lang
// attribute says which texts to load.

import { LANGUAGES, t, use } from "./lib/i18n.js";
import { messagesIn } from "./lib/language.js";
import { duration, nextTarget, nextText } from "./lib/targets.js";

const $ = (id) => document.getElementById(id);

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

function showTargets(stats) {
  $("targets").replaceChildren(...(stats.targets || []).map((target) => {
    const reached = stats.accepted_minutes >= target.minutes;
    return element("li", { className: reached ? "reached" : "" },
      element("b", { textContent: t("{duration}: {name}", { duration: duration(target.minutes), name: t.of(target.name) }) }),
      element("span", { className: "muted", textContent: ` · ${reached ? t("reached")
        : t("{minutes} min to go", { minutes: t.number(target.minutes - stats.accepted_minutes, 1) })}` }),
      element("br"),
      t.of(target.about));
  }));
}

export function trainingText(stats, now = new Date()) {
  // how much is still missing is in the next goal, just above
  if (!stats.minimum_reached_at) return t("No training yet: it waits for the first goal. Nothing has been used for training.");
  const reached = t.date(stats.minimum_reached_at);
  return new Date(stats.earliest_training_at) > now
    ? t("The minimum was reached on {reached}. The first training starts no earlier than {start}.",
      { reached, start: t.date(stats.earliest_training_at) })
    : t("The minimum was reached on {reached}, and the waiting time is over. Before a new series of trainings "
      + "starts, we tell each volunteer by e-mail, and they can leave their recordings out of it.", { reached });
}

// The language of this page. If its texts cannot be had, what the script writes is in English.
async function useLanguageOfPage() {
  const language = document.documentElement.lang.split("-")[0];
  if (Object.hasOwn(LANGUAGES, language)) await messagesIn(language).then((messages) => use(language, messages), () => {});
}

async function main() {
  await useLanguageOfPage();
  try {
    const response = await fetch("/api/public/stats");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const stats = await response.json();
    $("minutes").textContent = t.number(stats.accepted_minutes, 1);
    const goal = nextTarget(stats.targets, stats.accepted_minutes) || stats.targets?.at(-1);
    $("progress").max = goal?.minutes || stats.minimum_minutes;
    $("progress").value = Math.min(stats.accepted_minutes, $("progress").max);
    $("next").textContent = nextText(stats.targets, stats.accepted_minutes);
    showTargets(stats);
    $("volunteers").textContent = t.n("{count} volunteer with accepted recordings.",
      "{count} volunteers with accepted recordings.", stats.volunteers);
    $("training").textContent = trainingText(stats);
  } catch (err) {
    $("training").textContent = t("The totals could not be loaded ({problem}).", { problem: err.message });
  }
}

if (typeof document !== "undefined") main();
