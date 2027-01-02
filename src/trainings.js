// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The notice before a new series of trainings. It asks for nothing: training rests on step 1 of the consent alone
// (consent.js). Everyone whose recordings the series may use hears of it by e-mail about training_notice_days before it
// starts, and can leave the recordings out of that one series. The tool announces a series (python -m
// quenya_tts.model_tests announce) and reads what people chose; this file sends the notice and keeps the choices. One
// writer for each object, and a choice is never overwritten:
//
//   trainings/<series>.json                               the tool: {series, opened_at, starts_at}, and ended_at once
//                                                         another series was announced. Nothing of the series is
//                                                         trained before starts_at
//   volunteers/<volunteer>/trainings/<series>/<stamp>.json   the site: {choice: "out" | "in", at, language,
//                                                         wording: in that language}; the newest counts
//   volunteers/<volunteer>/trainings/<series>/mails.json  the site's daily step: {notified_at}
// What is stored for a person is filled up to one size, so that the size does not show the choice (writePadded).
//
// A series uses the recordings of whoever got the notice at least training_notice_minimum_days before starts_at, did
// not leave them out, and whose recordings are not paused (pauseOf in answers.js). An "out" can come at any time, also
// after the start: no training prepared after it uses them, in this series or when it is repeated. It says nothing
// about other series. An "in" only undoes an "out", and only before the start.
//
// There is only one series at a time: the one announced last (lastOf; why_over in the tool). Every other one is over, and its
// record says so, so that it does not come back when that of the newer one is lost. The tool refuses to announce one while
// a model test is open.
//
// API, for whoever is signed in (worker.js passes these on to handleTrainings):
//   GET  /api/trainings            the series this person got a notice of, in a list, while it can still matter; the
//                                  wording in the language of ?language=
//   POST /api/trainings/<series>   {choice: "out" | "in", language: the one it was shown in}; e-mails a receipt
// Both need a consent that stands (standingConsent), not the current terms.

import { msg } from "../public/lib/i18n.js";
import {
  OUT_OF_DATE, addressOf, answersKept, endOf, error, forEach, formOf, invitationEnded, json, languageSent, newestAnswer, pauseOf,
  sendAnswerReceipt, standingConsent, storeAnswer, testsOf, validName,
} from "./answers.js";
import { oneAtATime } from "./background.js";
import { erasureOf, isAfter } from "./erasures.js";
import { isInvited } from "./invites.js";
import { languageFor, languageOf } from "./languages.js";
import { TRAINING_CHOICES, trainingNotice, trainingReceipt, trainingWording } from "./model-test-mails.js";
import { listAll, readJson, writePadded } from "./storage.js";
import site from "../site.json" with { type: "json" };

const LEAST_NOTICE_MS = site.training_notice_minimum_days * 24 * 60 * 60 * 1000;

const prefixOf = (volunteer, series) => `volunteers/${volunteer}/trainings/${series}/`;

// The record of a series, or null when it is missing or unclear: then nobody is notified and no choice is taken.
async function readTraining(env, series) {
  if (!validName(series)) return null;
  const training = await readJson(env, `trainings/${series}.json`);
  const [opened, starts] = [Date.parse(training?.opened_at), Date.parse(training?.starts_at)];
  return training?.series === series && opened < starts ? training : null;
}

const isAnnounced = (training, now) => Date.parse(training.opened_at) <= now;
const hasStarted = (training, now) => Date.parse(training.starts_at) <= now;

// Every series that was announced, newest first: {trainings, unclear: the names of the records that cannot be used}. Only
// one counts (lastOf). One that cannot be read is unclear too: it does not keep people from the others.
async function allTrainings(env, now) {
  const names = (await listAll(env, "trainings/")).map(({ key }) => /^trainings\/([^/]+)\.json$/.exec(key)?.[1]).filter(Boolean);
  const read = await Promise.all(names.map((name) => readTraining(env, name).catch(() => null)));
  return {
    trainings: read.filter((training) => training && isAnnounced(training, now))
      .sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at) || (a.series < b.series ? 1 : -1)),
    unclear: names.filter((_, i) => !read[i]),
  };
}

const ownSeries = (kept, series) => kept.trainings.find((one) => one.series === series) || { choices: [] };

// The choice of a person that counts for a series, or null: the newest one, where an "in" counts only from before the
// start. One that cannot be read counts as an "out". kept: what answersKept gave.
function choiceOf(kept, series, training, erasure) {
  const counts = (record) => record.unreadable || (isAfter(erasure, record.at)
    && !(record.choice === "in" && !(Date.parse(record.at) < Date.parse(training?.starts_at))));
  return newestAnswer(ownSeries(kept, series).choices.filter(counts), (record) => record.choice === "in");
}

const isOut = (choice) => choice !== null && choice.choice !== "in";

// Whether this person left their recordings out of a series.
export async function leftOut(env, volunteer, series, kept) {
  return isOut(choiceOf(kept, series, await readTraining(env, series).catch(() => null), await erasureOf(env, volunteer)));
}

// The one series that counts, in a list, or an empty list. trainings: as allTrainings gives them.
const lastOf = (trainings) => trainings.slice(0, 1).filter((training) => !training.ended_at);

// Whether a series is over because another one was announced after it.
export async function isReplaced(env, series, now) {
  const { trainings } = await allTrainings(env, now);
  return trainings.length > 0 && !lastOf(trainings).some((last) => last.series === series);
}

// The series that no training can use any more: one of their models was published.
async function publishedSeries(env) {
  const tests = (await listAll(env, "model-tests/")).map(({ key }) => /^model-tests\/(.+)-published\.json$/.exec(key)?.[1]).filter(Boolean);
  return Promise.all(tests.map(async (test) => (await readJson(env, `model-tests/${test}.json`).catch(() => null))?.series));
}

// Everything about one person that says what a series means for them.
async function standingOf(env, volunteer) {
  const kept = await answersKept(env, volunteer, { damaged: true });
  const tests = await testsOf(env, volunteer, kept, { damaged: true });
  return { kept, tests, erasure: await erasureOf(env, volunteer), paused: pauseOf(tests) !== null };
}

function view(training, { kept, erasure, paused }, now) {
  const { series, starts_at: starts } = training;
  const choice = choiceOf(kept, series, training, erasure);
  const started = hasStarted(training, now);
  const notified = ownSeries(kept, series).mails?.notified_at;
  const inTime = isAfter(erasure, notified) && Date.parse(notified) <= Date.parse(starts) - LEAST_NOTICE_MS;
  return {
    series,
    starts_at: starts,
    started,
    left_out: isOut(choice),
    chosen_at: choice?.at || null, // null beside left_out: their choice cannot be read
    paused,
    can: { leave: !isOut(choice), undo: choice?.choice === "out" && !started && inTime && !paused },
  };
}

// The series that was announced last, in a list, or an empty list when it is over for this person: a model of it was
// published, or they said no to one, took a yes back or let their time run out, so that no training that repeats it uses
// them. tests: what testsOf gave.
async function notOver(env, tests, now) {
  const over = new Set(await publishedSeries(env));
  for (const { invited, newest, silent } of tests) {
    if (silent !== null || (newest && newest.answer !== "yes")) over.add(invited?.series);
  }
  return lastOf((await allTrainings(env, now)).trainings).filter(({ series }) => !over.has(series));
}

// The series this person got a notice of, as the page shows it, in a list.
async function trainingsOf(env, volunteer, now) {
  if (!(await standingConsent(env, volunteer)) || await invitationEnded(env, volunteer)) return [];
  const standing = await standingOf(env, volunteer);
  return (await notOver(env, standing.tests, now)).filter(({ series }) => {
    const { mails, choices } = ownSeries(standing.kept, series);
    return (mails?.notified_at && isAfter(standing.erasure, mails.notified_at)) || choices.length;
  }).map((training) => view(training, standing, now));
}

// Stores a choice about a series. In the volunteer's turn. language: the one it was shown in; without it, the one of
// the account. Returns {refusal: [status, message]}, or {isNew, shown: the series as the person sees it now}, and for a
// new choice {receipt}, which the caller sends.
async function recordChoice(env, { volunteer, email }, series, form, now, { language = null } = {}) {
  const refuse = (status, message) => ({ refusal: [status, message] });
  const { trainings } = await allTrainings(env, now);
  const training = trainings.find((one) => one.series === series);
  if (!training) return refuse(404, msg("There is no such series of trainings."));
  // a page that was open since before: whoever leaves must not believe that they left the new one
  if (!lastOf(trainings).includes(training)) {
    return refuse(409, msg("This series of trainings is over, because we planned a newer one. This choice would not count for the newer one. If "
      + "that one may use your recordings, we e-mail you before it starts, and you can leave it then."));
  }
  const { choice } = form;
  if (typeof choice !== "string" || !Object.hasOwn(TRAINING_CHOICES, choice)) return refuse(400, "Say whether to leave your recordings out.");
  const consent = await standingConsent(env, volunteer);
  if (!consent) return refuse(403, msg("Accept the terms first."));
  const standing = await standingOf(env, volunteer);
  const before = view(training, standing, now);
  // the same choice again (a second click): nothing new to store or to confirm
  if (before.left_out === (choice === "out")) return { isNew: false, shown: before };
  if (choice === "in" && !before.can.undo) {
    return refuse(409, before.started
      ? msg("This series of trainings could start already, so you can no longer undo this. Before the next series we e-mail you again.")
      : standing.paused ? msg("Your recordings are not used at the moment. First say that we can use them again.")
        : msg("This cannot be undone here, so your recordings are left out of this series. Please write to us."));
  }
  const last = choiceOf(standing.kept, series, training, standing.erasure);
  const shownIn = language || await languageFor(env, volunteer, consent);
  const { told, choices } = trainingWording(shownIn);
  const record = await storeAnswer(env, prefixOf(volunteer, series), last, {
    choice, language: shownIn, wording: { told, choice: choices[choice] },
  }, now);
  const shown = view(training, await standingOf(env, volunteer), now);
  return { isNew: true, shown, receipt: trainingReceipt(email, record, { undoUntil: shown.can.undo ? training.starts_at : null }) };
}

// The series that admin.js can leave someone's recordings out of, whether or not they got the notice, as the page would
// show it, in a list: [{series, starts_at, left_out}], or [].
export async function seriesToLeave(env, volunteer, now = Date.now()) {
  const standing = await standingOf(env, volunteer);
  return (await notOver(env, standing.tests, now)).map((training) => view(training, standing, now));
}

// Leaves someone's recordings out of a series, as they can do it themselves on the site: for admin.js, when they ask by
// e-mail. In the language of their account, and in the volunteer's turn. Returns what recordChoice gives: the caller sends
// the receipt.
export async function leaveOut(env, who, series, now = Date.now()) {
  if ((await publishedSeries(env)).includes(series)) {
    return { refusal: [409, "This series of trainings is over, because a model of it was published."] };
  }
  return recordChoice(env, who, series, { choice: "out" }, now);
}

// The requests under /api/trainings, for worker.js. who: {volunteer, email} of whoever is signed in; rest: the path
// after /api/trainings. A POST must run in the volunteer's turn (handleApi in worker.js does that).
export async function handleTrainings(request, env, who, rest, now = Date.now()) {
  if (rest === "" && request.method === "GET") {
    const { told, none } = trainingWording(languageOf(request));
    return json({ trainings: await trainingsOf(env, who.volunteer, now), wording: { told, none } });
  }
  const series = /^\/([^/]+)$/.exec(rest)?.[1];
  if (series && request.method === "POST") {
    const form = await formOf(request);
    const language = languageSent(form);
    if (!language) return error(...OUT_OF_DATE);
    const done = await recordChoice(env, who, series, form, now, { language });
    if (done.refusal) return error(...done.refusal);
    if (done.isNew) sendAnswerReceipt(env, who.volunteer, done.receipt);
    return json(done.shown, done.isNew ? 201 : 200);
  }
  return series || rest === "" ? error(405, "Method not allowed.") : error(404, "Not found.");
}

// Whether a training could use this consent as it is (consent_problem in quenya_tts.volunteers decides).
const needsTerms = (consent) => consent.accepted?.train_and_test !== true
  || String(consent.consent_version) < site.consent_minimum_version;

// Whether someone gave no answer in their time, in a model test that is not over yet.
const isSilentSoFar = ({ invited, mails, closed, answers }, now) => Boolean(invited) && !answers.length && endOf(mails, closed) === null
  && Date.parse(mails?.closes_at) <= now;

// The daily step: one e-mail about the last series to everyone with accepted recordings who can sign in, whose recordings
// are not paused, and who has not left them out already. Nobody hears of it later than training_notice_minimum_days
// before the start: then the series does not use their recordings. The e-mail is noted once the mail server has taken it,
// so a restart does not send it again, and one that failed is tried again at the next run. Returns {notified}; the
// first failure is thrown at the end, so that server.js tells the admins.
export async function sendTrainingMails(env, now = Date.now()) {
  const done = { notified: 0 };
  const { trainings, unclear } = await allTrainings(env, now);
  const ahead = lastOf(trainings).filter((training) => Date.parse(training.starts_at) - now >= LEAST_NOTICE_MS);
  const accepted = ahead.length ? await listAll(env, "accepted/") : [];
  const volunteers = [...new Set(accepted.map(({ key }) => key.split("/")[1]))];
  const pairs = ahead.flatMap((training) => volunteers.map((volunteer) => ({ training, volunteer })));
  const failures = await forEach(pairs, "a volunteer could not be told about a training", ({ training, volunteer }) => (
    oneAtATime(`volunteer:${volunteer}`, async () => {
      const consent = await standingConsent(env, volunteer);
      if (!consent || await invitationEnded(env, volunteer)) return;
      const kept = await answersKept(env, volunteer); // what cannot be read is a failure: nobody is told on a guess
      const erasure = await erasureOf(env, volunteer);
      const notified = ownSeries(kept, training.series).mails?.notified_at;
      if ((notified && isAfter(erasure, notified)) || isOut(choiceOf(kept, training.series, training, erasure))) return;
      const tests = await testsOf(env, volunteer, kept);
      // nor whoever let their time run out in a test that is still open for others: the pause is noted when it ends
      if (pauseOf(tests) || tests.some((test) => isSilentSoFar(test, now))) return;
      const to = await addressOf(env, volunteer, consent);
      if (!(await isInvited(env, to))) return; // cannot sign in
      const language = await languageFor(env, volunteer, consent);
      await env.sendMail(trainingNotice(to, { startsAt: training.starts_at, needsTerms: needsTerms(consent), language }));
      await writePadded(env, `${prefixOf(volunteer, training.series)}mails.json`, { notified_at: new Date(now).toISOString() });
      done.notified += 1;
    })));
  if (unclear.length) {
    failures.push(Object.assign(new Error("trainings"), {
      code: `the record of a series of trainings is not complete or cannot be read (${unclear.join(", ")}), so nobody is told about `
        + "it. Delete nothing yet: this is tried again tomorrow. If it comes back, look at that record in the storage (trainings/). Only if it is "
        + "really damaged, delete it and announce a new series",
    }));
  }
  if (failures.length) throw failures[0];
  return done;
}
