// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The speech goals of site.json (speech_targets), for the Progress page and the volunteer's home.

import { t } from "./i18n.js";

const wholeHours = (minutes) => minutes >= 60 && minutes % 60 === 0;

// "1 hour", "5 hours", or "45 min".
export function duration(minutes) {
  if (wholeHours(minutes)) return t.n("{count} hour", "{count} hours", minutes / 60);
  return t("{minutes} min", { minutes: Math.round(minutes) });
}

// The first goal not reached yet, or null when all are.
export function nextTarget(targets, acceptedMinutes) {
  return (targets || []).find((target) => acceptedMinutes < target.minutes) || null;
}

// One sentence about the next goal.
export function nextText(targets, acceptedMinutes) {
  const next = nextTarget(targets, acceptedMinutes);
  if (!next) return t("Every goal is reached. More speech still makes the voices better.");
  const values = { name: t.of(next.name), left: t.number(next.minutes - acceptedMinutes, 1) };
  if (wholeHours(next.minutes)) {
    return t.n("Next goal: {name} at {count} hour, {left} more minutes to go.", "Next goal: {name} at {count} hours, {left} more minutes to go.",
      next.minutes / 60, values);
  }
  return t("Next goal: {name} at {minutes} min, {left} more minutes to go.", { ...values, minutes: Math.round(next.minutes) });
}
