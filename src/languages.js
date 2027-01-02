// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The languages on the server: for the texts people agree to, and for the e-mails (public/lib/i18n.js says how texts are
// translated).
//
// Which language someone gets:
// - What they agree to or answer: the language of the page that showed it. The page sends it along, and it is stored with
//   the wording. Their receipt is in that language too.
// - Every other e-mail: the language kept with their account (volunteers/<volunteer>/seen.json, see auth.js), else the
//   one they accepted the terms in, else English.
// - The e-mail with a sign-in code: the language of the page that asked for it. It is stored nowhere.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { LANGUAGES, translator } from "../public/lib/i18n.js";
import { readJson } from "./storage.js";

const fileOf = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

// The languages people can choose, English first: build.py writes this list from site.json.
export const OFFERED = fileOf("public/lang/index.json").offered;

const made = new Map();

// The texts in this language (translator in i18n.js). A language that is not offered gives English.
export function textsIn(language) {
  const wanted = isOffered(language) ? language : "en";
  if (!made.has(wanted)) made.set(wanted, translator(wanted, wanted === "en" ? {} : fileOf(`lang/${wanted}.json`)));
  return made.get(wanted);
}

export const isOffered = (language) => typeof language === "string" && Object.hasOwn(LANGUAGES, language) && OFFERED.includes(language);

// The language a request asks for with ?language=, or English.
export function languageOf(request) {
  const asked = new URL(request.url).searchParams.get("language");
  return isOffered(asked) ? asked : "en";
}

// Names a wording exactly. The page gets it with the words and sends it back with a yes: so a page that was open while a
// release corrected them does not store words its reader never saw.
export const wordingId = (wording) => createHash("sha256").update(JSON.stringify(wording)).digest("hex").slice(0, 16);

// The language to write to someone in. consent: theirs, if the caller has it already. It never fails: an e-mail or an
// answer does not wait for this, and rather comes in another language.
export async function languageFor(env, volunteer, consent = null) {
  const seen = await readJson(env, `volunteers/${volunteer}/seen.json`).catch(() => null);
  return [seen?.language, consent?.language].find(isOffered) || "en";
}
