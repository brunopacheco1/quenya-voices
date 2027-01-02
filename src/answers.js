// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// What the notice before a series of trainings (trainings.js) and the model test (model-tests.js) share: reading and
// storing what people said, the receipts, and whether someone's recordings are paused. An answer or a choice is always
// a new object, and never overwritten.

import { errorOf, msg } from "../public/lib/i18n.js";
import { volunteerOf } from "./addresses.js";
import { later, withRetries } from "./background.js";
import { erasureOf, isAfter } from "./erasures.js";
import { isOffered } from "./languages.js";
import { listAll, readJson, writePadded } from "./storage.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RETRY_MS = [60 * 1000, 10 * 60 * 1000];

// The name of a series or of a model test, as the tool may give it: part of an object's name.
export const validName = (name) => typeof name === "string" && NAME.test(name);

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// message: a text, or msg() with values. The page translates it.
export const error = (status, message, extra = {}) => json({ ...errorOf(message), ...extra }, status);

export async function formOf(request) {
  try {
    return (await request.json()) || {};
  } catch {
    return {};
  }
}

// The language of the page that sent an answer or a choice: what is stored has the words that were shown. A form without
// one is from a page in English. null when the site does not offer that language: then it is refused with OUT_OF_DATE.
export function languageSent({ language = "en" }) {
  return isOffered(language) ? language : null;
}
export const OUT_OF_DATE = [409, msg("This page is out of date. Reload it, then try again.")];

// The consent of a volunteer as it stands, or null: the same rule as standingConsent in worker.js.
export async function standingConsent(env, volunteer) {
  const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
  return consent && isAfter(await erasureOf(env, volunteer), consent.accepted_at) ? consent : null;
}

export const invitationEnded = (env, volunteer) => readJson(env, `volunteers/${volunteer}/ended.json`);

// The address the site may write to for this account: the one its consent names, if that address leads to it. If
// not, a change of address is unfinished (removeInactive in worker.js says how that is put right): nobody is
// e-mailed on a guess, and the admins hear of it.
export async function addressOf(env, volunteer, consent) {
  if (consent.email && await volunteerOf(env, consent.email) === volunteer) return consent.email;
  throw new Error("storage: the address in a consent does not lead to its account");
}

const isYes = (record) => record.answer === "yes";

// The newest of these records, or null. One without a readable time counts as the newest of all, and of two with the
// same time the one that allows less. allows(record): whether it allows something; a yes to a model does.
export function newestAnswer(records, allows = isYes) {
  const time = (record) => {
    const at = Date.parse(record.at);
    return Number.isNaN(at) ? Infinity : at;
  };
  return records.reduce((best, record) => {
    if (!best || time(record) > time(best)) return record;
    return time(record) === time(best) && allows(best) ? record : best;
  }, null);
}

// Stores an answer or a choice under `prefix` as a new object, named after its time. It is always later than the ones
// before it, also when the clock was set back. Inside the volunteer's turn. Returns the record.
export async function storeAnswer(env, prefix, previous, record, now) {
  const last = previous ? Date.parse(previous.at) : NaN;
  let at = Math.max(now, Number.isNaN(last) ? 0 : last + 1);
  let key;
  for (;; at += 1) {
    key = `${prefix}${new Date(at).toISOString().replace(/[:.]/g, "-")}.json`;
    if (!(await env.TAKES.get(key))) break;
  }
  const stored = { ...record, at: new Date(at).toISOString() };
  await writePadded(env, key, stored);
  return stored;
}

// A receipt is sent after the reply, like the one of a consent (sendReceipt in worker.js), and not once the account is
// gone.
export function sendAnswerReceipt(env, volunteer, receipt) {
  const send = async () => {
    if (await standingConsent(env, volunteer)) await env.sendMail(receipt);
  };
  later(() => withRetries(send, env.receiptRetryMs || RETRY_MS), "the receipt of an answer could not be sent");
}

// What may be logged of an error (see forLog in server.js): never its message, unless it is one of ours.
export const codeOf = (err) => (/^storage: /.test(err?.message || "") ? err.message : err?.code || err?.name || "error");

// Tries fn for each item, one after the other; one that fails does not hold back the others. Returns the failures.
export async function forEach(items, what, fn) {
  const failures = [];
  for (const item of items) {
    try {
      await fn(item);
    } catch (err) {
      console.error(`${what}: ${codeOf(err)}`);
      failures.push(err);
    }
  }
  return failures;
}

// ---- Everything one person said ----

// Every choice about a series of trainings and every answer in a model test, with what the site noted beside them: for
// My data (exportVolunteer in worker.js), for the proof that is kept when an account is deleted, and for the rules
// below. {trainings: [{series, choices, mails}], model_tests: [{test, invited, heard, answers, mails}]}, each object as
// stored. What cannot be read is an error; with damaged: true it is given as {unreadable: true}, so that the pages can
// still show the rest.
export async function answersKept(env, volunteer, { damaged = false } = {}) {
  const read = (key) => (damaged ? readJson(env, key).catch(() => ({ unreadable: true })) : readJson(env, key));
  const gather = async (folder, name, said) => {
    const place = `volunteers/${volunteer}/${folder}/`;
    const found = new Map();
    for (const { key } of await listAll(env, place)) {
      const [id, ...rest] = key.slice(place.length).split("/");
      if (!found.has(id)) found.set(id, { [name]: id, [said]: [] });
      const file = rest.join("/");
      const record = await read(key);
      if (["invited.json", "heard.json", "mails.json"].includes(file)) found.get(id)[file.slice(0, -".json".length)] = record;
      else if (record) found.get(id)[said].push(record);
    }
    return [...found.values()];
  };
  return { trainings: await gather("trainings", "series", "choices"), model_tests: await gather("model-tests", "test", "answers") };
}

// When a test ended, as far as one person's mails.json and the tool's record of the end say it, or null while it runs.
export const endOf = (mails, closed) => [mails?.closed_at, closed?.at].map((time) => Date.parse(time)).filter((time) => !Number.isNaN(time))
  .reduce((first, time) => (first === null ? time : Math.min(first, time)), null);

// Since when someone without an answer counts as having failed to answer (milliseconds): from the end of the test, if
// their own time was over by then. null: the test still runs, or it ended before that, or they were never asked.
export function ranOut(mails, closed) {
  const end = endOf(mails, closed);
  return end !== null && !Number.isNaN(Date.parse(mails?.opened_at)) && Date.parse(mails.closes_at) <= end ? end : null;
}

// The model tests a person was asked in or answered, and what they said: [{test, invited, mails, closed: the tool's record
// of the end, answers, newest: the one that counts, silent: since when they failed to answer (ranOut), or null}]. kept:
// what answersKept gave. damaged: as there.
export async function testsOf(env, volunteer, kept, { damaged = false } = {}) {
  const erasure = await erasureOf(env, volunteer);
  return Promise.all(kept.model_tests.map(async ({ test, invited, answers, mails }) => {
    const closed = await readJson(env, `model-tests/${test}-closed.json`).catch((err) => (damaged ? null : Promise.reject(err)));
    // what is from before a deletion of the account is over with it, also while the storage still holds it
    const own = answers.filter((record) => record.unreadable || isAfter(erasure, record.at));
    // a restore takes the invitation away (mirror.js): from then on they could not answer any more, so only an end that
    // the site had noted before it counts
    const silent = !own.length && isAfter(erasure, mails?.opened_at) ? ranOut(mails, invited ? closed : null) : null;
    return { test, invited, mails, closed, answers: own, newest: newestAnswer(own), silent };
  }));
}

// Whether an answer also says that we can use the person's recordings: "Use my recordings again" (recordUseAgain in
// model-tests.js), or the choice to keep them for later models after a no or a yes taken back. What they say about the
// model itself, a yes included, says nothing about that.
const allowsUse = (record) => record.keep === true && record.answer !== "yes";

// Whether someone's recordings are paused: they let their own time run out in a model test, and have not said since that
// we can use them (allowsUse). Until then no training uses the recordings and no notice goes to them. The same rule as
// is_paused in quenya_tts.model_tests: both run test/pause-cases.json. tests: what testsOf gave. Returns null, or {since,
// last: when the first and the last of these silences began (milliseconds), tests: those they were silent in, the newest
// first}.
export function pauseOf(tests) {
  const allowed = tests.flatMap(({ answers }) => answers.filter(allowsUse).map((record) => Date.parse(record.at)))
    .filter((time) => !Number.isNaN(time)).reduce((last, time) => Math.max(last, time), -Infinity);
  const standing = tests.filter(({ silent }) => silent !== null && silent >= allowed).sort((a, b) => b.silent - a.silent);
  return standing.length ? { since: standing.at(-1).silent, last: standing[0].silent, tests: standing.map(({ test }) => test) } : null;
}
