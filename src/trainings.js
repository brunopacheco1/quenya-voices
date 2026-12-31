// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// "Include me": before a new series of trainings, everyone with accepted recordings is asked by e-mail whether to
// include them. Only the recordings of those whose newest answer is "in" are used, and an "in" counts only from before
// the question closed. An "out" counts whenever it was given: a yes can be taken back at any time, and every training
// prepared after that leaves the person out. No answer means no. The tool opens a question (python -m
// quenya_tts.model_tests ask) and reads the answers; this file asks, reminds once, and keeps the answers. One writer
// for each object, and an answer is never overwritten:
//
//   trainings/<series>.json                               the tool: {series, opened_at, closes_at}
//   volunteers/<volunteer>/trainings/<series>/<stamp>.json   the site: {answer: "in" | "out", at, wording}; the
//                                                         newest counts
//   volunteers/<volunteer>/trainings/<series>/mails.json  the site's daily step: {asked_at, reminded_at?}
// What is stored for a person is filled up to one size, so that the size does not show the answer (writePadded).
//
// API, for whoever is signed in (worker.js passes these on to handleTrainings):
//   GET  /api/trainings            the questions this person was asked or can answer now, newest first
//   POST /api/trainings/<series>   {answer: "in" | "out"}; e-mails a receipt. Once the question is closed, only an
//                                  "out" to the question of the person's newest answer, when that is an "in"
// Answering needs a consent that stands (standingConsent), not the current terms.
//
// Also here: what model-tests.js needs in the same form.

import { volunteerOf } from "./addresses.js";
import { later, oneAtATime, withRetries } from "./background.js";
import { erasureOf, isAfter } from "./erasures.js";
import { isInvited } from "./invites.js";
import {
  TRAINING_ANSWERS, TRAINING_QUESTION, TRAINING_TAKE_BACK, TRAINING_TAKEN_BACK, trainingMail, trainingReceipt,
} from "./model-test-mails.js";
import { listAll, readJson, writePadded } from "./storage.js";
import site from "../site.json" with { type: "json" };

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RETRY_MS = [60 * 1000, 10 * 60 * 1000];
// Whoever would have less time than this between the e-mail and the closing of a question is not asked by e-mail, and
// silence after less time than this says nothing (unusedSince in worker.js).
export const LEAST_TIME_MS = site.include_me_minimum_days * 24 * 60 * 60 * 1000;

// ---- Shared with model-tests.js ----

// The name of a series or of a model test, as the tool may give it: part of an object's name.
export const validName = (name) => typeof name === "string" && NAME.test(name);

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export const error = (status, message, extra = {}) => json({ error: message, ...extra }, status);

export async function formOf(request) {
  try {
    return (await request.json()) || {};
  } catch {
    return {};
  }
}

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

// The newest of these answers, or null. One without a readable time counts as the newest of all, and of two with the
// same time the one that is not `yes`: when in doubt, it is not a yes.
export function newestAnswer(answers, yes) {
  const time = (record) => {
    const at = Date.parse(record.at);
    return Number.isNaN(at) ? Infinity : at;
  };
  return answers.reduce((best, record) => {
    if (!best || time(record) > time(best)) return record;
    return time(record) === time(best) && best.answer === yes ? record : best;
  }, null);
}

// Stores an answer under `prefix` as a new object, named after its time. It is always later than the ones before it,
// also when the clock was set back. Inside the volunteer's turn. Returns the record.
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

// The receipt of an answer is sent after the reply, like the one of a consent (sendReceipt in worker.js), and not
// once the account is gone.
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

// ---- The question ----

const prefixOf = (volunteer, series) => `volunteers/${volunteer}/trainings/${series}/`;

// The question of a series, or null when its record is missing or unclear: then nobody is asked and no answer is
// taken.
async function readTraining(env, series) {
  if (!validName(series)) return null;
  const training = await readJson(env, `trainings/${series}.json`);
  const [opened, closes] = [Date.parse(training?.opened_at), Date.parse(training?.closes_at)];
  return training?.series === series && opened < closes ? training : null;
}

const isOpen = (training, now) => Date.parse(training.opened_at) <= now && now < Date.parse(training.closes_at);

// Every question: {trainings, unclear: how many records cannot be used}.
// One that cannot be read is unclear too: it does not keep people from the other questions.
async function allTrainings(env) {
  const names = (await listAll(env, "trainings/")).map(({ key }) => /^trainings\/([^/]+)\.json$/.exec(key)?.[1]).filter(Boolean);
  const read = await Promise.all(names.map((name) => readTraining(env, name).catch(() => null)));
  return { trainings: read.filter(Boolean), unclear: read.filter((training) => !training).length };
}

// An answer that cannot be read is given as {unreadable: true}: it counts as the newest (newestAnswer), and as no yes.
async function answersOf(env, volunteer, series) {
  const prefix = prefixOf(volunteer, series);
  const keys = (await listAll(env, prefix)).map(({ key }) => key).filter((key) => key !== `${prefix}mails.json`);
  if (!keys.length) return [];
  const erasure = await erasureOf(env, volunteer);
  // an answer from before a deletion is over with it, also while the storage still holds it (erasures.js)
  return (await Promise.all(keys.map((key) => readJson(env, key).catch(() => ({ unreadable: true })))))
    .filter((record) => record && (record.unreadable || isAfter(erasure, record.at)));
}

// What counts of one person's answers to "include me": {<series>: a record, or null}. The same rules as training_answer
// in quenya_tts.model_tests. In each series the newest answer counts, where a yes counts only from before the question
// closed and a no whenever it was given. And a no takes back every older yes to other series too: then that no is given,
// with elsewhere: true. questions: [{series, closes_at, answers}], all that this person answered.
export function standingAnswers(questions) {
  const own = questions.map(({ series, closes_at: closesAt, answers }) => {
    const closes = Date.parse(closesAt);
    return [series, newestAnswer(answers.filter(({ answer, at }) => answer !== "in" || Number.isNaN(closes) || Date.parse(at) < closes), "in")];
  });
  const outs = own.map(([, record]) => record).filter((record) => record && record.answer !== "in" && !record.unreadable);
  return Object.fromEntries(own.map(([series, record]) => {
    const newest = record?.answer === "in" ? newestAnswer([...outs, record], "in") : record;
    return [series, newest === record ? record : { ...newest, elsewhere: true }];
  }));
}

const mayBeIn = (record) => record?.answer === "in" || record?.unreadable === true;

// {trainings, answered: as standingAnswers, latest: the series of the person's newest answer, or undefined}
async function questionsOf(env, volunteer) {
  const { trainings } = await allTrainings(env);
  const answered = standingAnswers(await Promise.all(trainings.map(async ({ series, closes_at }) => (
    { series, closes_at, answers: await answersOf(env, volunteer, series) }))));
  const own = Object.values(answered).filter((record) => record && !record.elsewhere);
  const newest = newestAnswer(own, "in");
  return { trainings, answered, latest: Object.keys(answered).find((series) => newest && answered[series] === newest) };
}

// What a person's answers to "include me" mean for what we tell them after a model test: a function that says, for the
// series of the test (asked: when its question opened, if its own record does not say), {
//   taken_back: they took back their yes to that series, so that a training that repeats it leaves them out,
//   others: the other series, asked at the same time or later, that they are included in: these may still use their
//           recordings, and then the recordings are not unused (as in unusedSince in worker.js)}.
// An answer that cannot be read is not said to be taken back.
export async function inclusionOf(env, volunteer) {
  const { trainings, answered } = await questionsOf(env, volunteer);
  const askedAt = Object.fromEntries(trainings.map(({ series, opened_at: opened }) => [series, Date.parse(opened)]));
  return (series, asked) => ({
    taken_back: Boolean(answered[series]) && !mayBeIn(answered[series]),
    others: Object.keys(answered).filter((other) => other !== series && answered[other]?.answer === "in"
      && askedAt[other] >= (askedAt[series] ?? Date.parse(asked))),
  });
}

const hasAccepted = async (env, volunteer) => (await env.TAKES.list({ prefix: `accepted/${volunteer}/` })).objects.length > 0;

const view = (training, newest, now, latest) => ({
  series: training.series,
  opened_at: training.opened_at,
  closes_at: training.closes_at,
  open: isOpen(training, now),
  answer: newest?.answer || null,
  answered_at: newest?.at || null,
  answered_elsewhere: newest?.elsewhere === true, // a no to another question took back the yes to this one
  // the question is closed, and only the way out of a yes is left. It stands beside the newest one, and counts for all
  can_take_back: !isOpen(training, now) && mayBeIn(newest) && training.series === latest,
});

// The questions for this person: those open now, if they have accepted recordings, and those they answered.
export async function trainingsOf(env, volunteer, now = Date.now()) {
  if (!(await standingConsent(env, volunteer))) return [];
  const eligible = await hasAccepted(env, volunteer) && !(await invitationEnded(env, volunteer));
  const { trainings, answered, latest } = await questionsOf(env, volunteer);
  return trainings.filter((training) => answered[training.series] || (eligible && isOpen(training, now)))
    .map((training) => view(training, answered[training.series], now, latest)).sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at));
}

// Stores an answer to "include me". In the volunteer's turn. Returns {refusal: [status, message]}, or {isNew, shown: the
// question as the person sees it now}, and for a new answer {receipt}, which the caller sends.
async function recordInclusion(env, { volunteer, email }, series, form, now) {
  const refuse = (status, message) => ({ refusal: [status, message] });
  const training = await readTraining(env, series);
  if (!training || now < Date.parse(training.opened_at)) return refuse(404, "There is no such question.");
  if (typeof form.answer !== "string" || !Object.hasOwn(TRAINING_ANSWERS, form.answer)) return refuse(400, "Answer yes or no.");
  if (!(await standingConsent(env, volunteer))) return refuse(403, "Accept the terms first.");
  const { answered, latest } = await questionsOf(env, volunteer);
  const newest = answered[series];
  // the same answer again (a second click): nothing new to store or to confirm
  if (newest?.answer === form.answer) return { isNew: false, shown: view(training, newest, now, latest) };
  const open = isOpen(training, now);
  // a yes ends whenever its owner says so, whatever else is the case
  const takesBack = form.answer === "out" && mayBeIn(newest);
  if (!open && takesBack && series !== latest) {
    return refuse(409, "You have said yes to a later series of trainings too. Take back that yes: it then counts for this one as well.");
  }
  if (!open && !takesBack) {
    return refuse(409, "This question is closed. Your recordings are not part of this series of trainings, and we ask you again before "
      + "the next one.");
  }
  if (!takesBack && (await invitationEnded(env, volunteer) || !(await hasAccepted(env, volunteer)))) {
    return refuse(409, "You have no accepted recordings that a training could use, so there is nothing to include yet.");
  }
  const last = answered[latest] || null; // the new answer must be later than all the others, also with a clock set back
  const record = await storeAnswer(env, prefixOf(volunteer, series), last, {
    answer: form.answer,
    wording: open ? { told: TRAINING_QUESTION, answer: TRAINING_ANSWERS[form.answer] }
      : { told: TRAINING_TAKE_BACK, answer: TRAINING_TAKEN_BACK },
  }, now);
  return {
    isNew: true,
    shown: view(training, record, now, series),
    receipt: trainingReceipt(email, record, { closesAt: open ? training.closes_at : null }),
  };
}

// The series of a person's newest yes to "include me", if it still counts, or null: the one to take back, because that
// counts for all the earlier ones too. {series, at: when they said it, or null when the answer cannot be read}
export async function standingInclusion(env, volunteer) {
  const { answered, latest } = await questionsOf(env, volunteer);
  return latest && mayBeIn(answered[latest]) ? { series: latest, at: answered[latest].at || null } : null;
}

// Takes back someone's yes to "include me" for them, as they can do it themselves on the site: for admin.js, when they
// ask by e-mail. In the volunteer's turn. Returns null when there is no yes, {refusal: [status, message]}, or {series,
// receipt}: the caller sends the receipt.
export async function takeBackInclusion(env, who, now = Date.now()) {
  const standing = await standingInclusion(env, who.volunteer);
  if (!standing) return null;
  return { series: standing.series, ...await recordInclusion(env, who, standing.series, { answer: "out" }, now) };
}

async function answerTraining(env, who, series, form, now) {
  const done = await recordInclusion(env, who, series, form, now);
  if (done.refusal) return error(...done.refusal);
  if (done.isNew) sendAnswerReceipt(env, who.volunteer, done.receipt);
  return json(done.shown, done.isNew ? 201 : 200);
}

// The requests under /api/trainings, for worker.js. who: {volunteer, email} of whoever is signed in; rest: the path
// after /api/trainings. A POST must run in the volunteer's turn (handleApi in worker.js does that).
export async function handleTrainings(request, env, who, rest, now = Date.now()) {
  if (rest === "" && request.method === "GET") {
    return json({
      trainings: await trainingsOf(env, who.volunteer, now),
      wording: { told: TRAINING_QUESTION, answers: TRAINING_ANSWERS, take_back: TRAINING_TAKE_BACK, taken_back: TRAINING_TAKEN_BACK },
    });
  }
  const series = /^\/([^/]+)$/.exec(rest)?.[1];
  if (series && request.method === "POST") return answerTraining(env, who, series, await formOf(request), now);
  return series || rest === "" ? error(405, "Method not allowed.") : error(404, "Not found.");
}

// Whether a training could use this consent as it is (consent_problem in quenya_tts.volunteers decides).
const needsTerms = (consent) => consent.accepted?.train_and_test !== true
  || String(consent.consent_version) < site.consent_minimum_version;

// The daily step: asks everyone with accepted recordings who can sign in, and reminds once, half-way to the closing
// day, whoever has not answered. Nobody is asked so late that they would have less than LEAST_TIME_MS to answer: they
// can still answer on the site, and silence then says nothing. Each e-mail is noted once the mail server has taken it,
// so a restart does not send it again, and one that failed is tried again at the next run. Returns {asked, reminded};
// the first failure is thrown at the end, so that server.js tells the admins.
export async function sendTrainingMails(env, now = Date.now()) {
  const done = { asked: 0, reminded: 0 };
  const { trainings, unclear } = await allTrainings(env);
  const open = trainings.filter((training) => isOpen(training, now));
  const accepted = open.length ? await listAll(env, "accepted/") : [];
  const volunteers = [...new Set(accepted.map(({ key }) => key.split("/")[1]))];
  const pairs = open.flatMap((training) => volunteers.map((volunteer) => ({ training, volunteer })));
  const failures = await forEach(pairs, "a volunteer could not be asked about a training", ({ training, volunteer }) => (
    oneAtATime(`volunteer:${volunteer}`, async () => {
      const consent = await standingConsent(env, volunteer);
      if (!consent || await invitationEnded(env, volunteer)) return;
      const answers = await answersOf(env, volunteer, training.series);
      if (answers.some((record) => record.unreadable)) throw new Error("storage: an answer to \"include me\" cannot be read");
      if (answers.length) return;
      const key = `${prefixOf(volunteer, training.series)}mails.json`;
      const mails = (await readJson(env, key)) || {};
      const middle = (Date.parse(mails.asked_at) + Date.parse(training.closes_at)) / 2;
      const reminder = Boolean(mails.asked_at);
      if (reminder ? mails.reminded_at || now < middle : Date.parse(training.closes_at) - now < LEAST_TIME_MS) return;
      const to = await addressOf(env, volunteer, consent);
      if (!(await isInvited(env, to))) return; // cannot sign in to answer
      await env.sendMail(trainingMail(to, { closesAt: training.closes_at, needsTerms: needsTerms(consent), reminder }));
      const stamp = new Date(now).toISOString();
      await writePadded(env, key, reminder ? { ...mails, reminded_at: stamp } : { asked_at: stamp });
      done[reminder ? "reminded" : "asked"] += 1;
    })));
  if (unclear) {
    failures.push(Object.assign(new Error("trainings"), {
      code: "the record of a question before a series of trainings is not complete or cannot be read, so nobody is asked: ask again with a new series",
    }));
  }
  if (failures.length) throw failures[0];
  return done;
}
