// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Step 2 of the consent: before a model is published, everyone whose recordings trained it hears it read sentences
// they type (voice.js), and then says yes or no to that exact file. Without a yes from all of them it is not
// published. The tool opens a test (python -m quenya_tts.model_tests open), after both automatic checks passed for that
// file, and asks for the outcome again right before a publication. This file lets people listen and answer, and
// writes to them. One writer for each object, and an answer is never overwritten:
//
//   model-tests/<test>.json                the tool: {test, series, model_sha256, opened_at, volunteers: how many,
//                                          seconds, results}. It names nobody
//   model-tests/<test>-published.json, model-tests/<test>-closed.json    the tool: {at}
//   volunteers/<volunteer>/model-tests/<test>/
//     invited.json                         the tool: {test, series, model_sha256, opened_at}
//     heard.json                           the site: {at, model_sha256}, the first audio this person got
//     answers/<stamp>.json                 the site: {answer: "yes" | "no" | "taken_back", at, model_sha256, language,
//                                          wording: in that language, keep: true | null}; the newest counts.
//                                          unanswered: true, with the answer "no" and keep, for someone who did not
//                                          answer in time and then said that we can use their recordings
//                                          again: that is what the wording and the page say, never "you said no"
//     mails.json                           the site's daily step: {opened_at, reminders: [{day, at}], closes_at,
//                                          days_added, silence_told_at, time_over_at, closed_at, told_at,
//                                          published_told_at, take_down_told_at}. Two things do not wait for that step: closed_at when an
//                                          admin ends this person's invitation (endTestsOf), and take_down_told_at
// What is stored for a person is filled up to one size, so that the size does not show the answer (writePadded in
// storage.js, padded in the tool).
//
// The outcome is worked out from these every time (verdict), here and in the tool, and never stored. One thing about
// it is kept: closed_at in mails.json. The daily step writes it before it tells anyone that the model will not be
// published. From then on the outcome is no, whatever anybody answers later: what people were told stays true.
//
// A no, a yes taken back or someone's silence does not end the test. It goes on for everyone as if nothing had happened
// until nobody has time left (endsAt), so whoever said no can change it to yes until their own time is over. It closes at the
// latest LONGEST_MS after its opening: an e-mail that fails, a voice that stays off or a damaged record cannot keep it open
// for ever once the outcome is no, and whoever still had time then did not fail to answer. Only a deleted
// account, an ended invitation or the tool ends a test at once (isStopped). Whoever had not answered yet, and whose own
// time (closes_at) was not over by then, did not fail to answer (ranOut in answers.js): a training that repeats this one
// may use their recordings again (Series in quenya_tts.model_tests). Whoever did fail to answer has their recordings
// paused (pauseOf in answers.js): no training uses them until they say that we can, which they can do at any time, also
// long after the test. An answer about another model does not say that; choosing to keep the recordings after a no or a
// yes taken back does.
//
// What is stored about one person may be damaged. Then the others can still answer, take back a yes and get their
// e-mails; that person counts as unclear, which never gives a yes, and the admins hear of it every day. If it is not
// even clear whether that person still has an account, nobody hears the model (isUnknown).
//
// A person's days run from the moment the mail server took the e-mail that asks them, never from an earlier one,
// and a delay on our side does not count against them:
// - Without a test voice that is ready, that e-mail does not leave, and no days start.
// - For whoever has not answered, a day is added to their time for each day on which the daily step finds the voice
//   not ready, or a reading had failed through our fault since the step before (kept in memory only, so a restart
//   forgets such a failure; the voice being down is found again). Also right before a test is closed.
// - Nobody's time ends sooner than a week after their last reminder.
// - Time that is over stays over, also while the test goes on for others: the daily step notes it (time_over_at).
//
// API, for whoever is signed in (worker.js passes these on to handleModelTests):
//   GET  /api/model-tests                  the tests this person was invited to, newest first, with what they can do;
//                                          and paused: {test}, when their recordings are, or null. The wording is
//                                          in the language of ?language=
//   POST /api/model-tests/<test>/read      {text}: the model reads it (a WAV file)
//   POST /api/model-tests/<test>/answer    {answer: "yes" | "no" | "taken_back", keep, language: the one it was
//                                          shown in, wording_id: the id that came with the wording}; e-mails a receipt. {answer: null, keep: true} ends a
//                                          pause that began with this test
// All need a consent that stands, not the current terms. Nothing says who else is in a test, how many, or what they
// answered. What is typed and the audio are never stored nor logged.

import { msg } from "../public/lib/i18n.js";
import {
  OUT_OF_DATE, addressOf, answersKept, endOf, error, forEach, formOf, invitationEnded, json, languageSent, newestAnswer, pauseOf, ranOut,
  sendAnswerReceipt, standingConsent, storeAnswer, testsOf, validName,
} from "./answers.js";
import { later, oneAtATime } from "./background.js";
import { oneMonthAfter } from "./consent.js";
import { erasureOf, isAfter } from "./erasures.js";
import { isInvited, listed } from "./invites.js";
import { languageFor, languageOf, textsIn, wordingId } from "./languages.js";
import { tellAdmins } from "./mail.js";
import {
  TEST_ANSWERS, faultNotice, silentNotice, takeDownNotice, testClosedMail, testOpenMail, testPublishedMail, testReceipt, testReminderMail,
  testWording, useAgainReceipt,
} from "./model-test-mails.js";
import { listAll, readJson, writePadded } from "./storage.js";
import { isReplaced, leftOut } from "./trainings.js";
import { MAX_TEXT, NOT_AVAILABLE, cleanText, isFault, messageFor, voiceOf } from "./voice.js";
import site from "../site.json" with { type: "json" };

const DAY_MS = 24 * 60 * 60 * 1000;
const WHOLE_MS = site.model_test_days * DAY_MS;
const LONGEST_MS = 2 * WHOLE_MS;
// Days after the e-mail that asks: the reminders, and the note to the admins on how many are silent.
const REMINDER_DAYS = [14, 23];
const LAST_REMINDER = REMINDER_DAYS.at(-1);
const SILENCE_DAY = 20;
const SHA256 = /^[0-9a-f]{64}$/;

// ---- The outcome ----

// What an answer record says to this model: "yes" only for this very file, and in time.
function counted(record, person, test) {
  if (record?.answer !== "yes") return record ? "no" : null;
  const [at, closes] = [Date.parse(record.at), Date.parse(person.mails?.closes_at)];
  const inTime = !Number.isNaN(at) && !(at >= closes); // the days may not have started yet
  return record.model_sha256 === test.model_sha256 && person.invited?.model_sha256 === test.model_sha256 && inTime ? "yes" : null;
}

// unreadable: what is stored about a person but cannot be read (readPerson); the tool refuses a test with anything like
// that. Whether it is unclear if this person can still say yes to anything:
const isUnknown = ({ unreadable }) => ["consent", "erasure", "ended", "invited"].some((what) => unreadable?.has(what));

// Whether no yes of this person can count any more: the account was deleted (also when they came back since), or
// their invitation to the site was ended.
function isGone(person) {
  const { consent, erasure, ended, invited } = person;
  if (isUnknown(person)) return Boolean(ended);
  return !consent || Boolean(ended) || !isAfter(erasure, consent.accepted_at) || !isAfter(erasure, invited.opened_at);
}

const timeOver = (person, now) => !person.unreadable?.size && Date.parse(person.mails?.closes_at) <= now;

// When this person's own time ends (milliseconds). Whoever was never asked, or whose record cannot be read, has the days of
// the test itself, from its opening: so one address that fails cannot keep a test open for ever.
function endsAt(person, test) {
  const closes = Date.parse(person.mails?.closes_at);
  return Number.isNaN(closes) ? Date.parse(test.opened_at) + WHOLE_MS : closes;
}

// Whether the test is over whatever people answer: the tool closed it, the daily step had begun to tell people, or
// someone in it is gone. An erasure deletes a person's invitation to the test, so fewer are found then.
const isStopped = ({ test, closed, people }) => Boolean(closed) || people.some((person) => person.mails?.closed_at)
  || people.length < test.volunteers || people.some(isGone);

function saidOf(person, test) {
  if (person.unreadable?.has("answers")) return null;
  const said = counted(newestAnswer(person.answers), person, test);
  return said === "yes" && person.unreadable?.size ? null : said;
}

// Since when this person has not said yes (milliseconds): their first answer after the last yes. What they choose about
// their recordings later is a newer record, but no new no. null while the newest answer is a yes or there is none; NaN
// when the times cannot be read.
export function refusedAt(answers) {
  const newest = newestAnswer(answers);
  if (!newest || newest.answer === "yes") return null;
  const times = (records) => records.map((record) => Date.parse(record.at)).filter((time) => !Number.isNaN(time));
  const lastYes = Math.max(...times(answers.filter((record) => record.answer === "yes")));
  const since = times(answers.filter((record) => record.answer !== "yes")).filter((time) => time >= lastYes);
  return since.length ? Math.min(...since) : NaN;
}

// The outcome of a test: "yes" (it may be published), "no" (it never will be) or "open". Pure, and the same as in
// quenya_tts.model_tests: both run test/model-test-cases.json. test: the tool's record; closed: that of its end, or
// null; people: whoever has an invited.json, as [{consent, erasure, ended, invited, mails, answers}], each as stored
// or null. now: milliseconds. Whatever is missing or unclear never gives a yes.
export function verdict({ test, closed = null, people }, now) {
  if (isStopped({ test, closed, people })) return "no";
  const said = people.map((person) => saidOf(person, test));
  if (said.includes("no")) return "no";
  if (people.some((person, i) => said[i] !== "yes" && timeOver(person, now))) return "no";
  const complete = Number.isInteger(test.volunteers) && test.volunteers > 0 && people.length === test.volunteers
    && SHA256.test(test.model_sha256);
  return complete && people.every((person, i) => said[i] === "yes" && timeOver(person, now)) ? "yes" : "open";
}

// ---- Reading what is stored ----

const placeOf = (volunteer, id) => `volunteers/${volunteer}/model-tests/${id}/`;

// Nothing in the results may say that the model did not pass. The tool looks at the numbers themselves before it
// opens a test; this only refuses a record that contradicts itself.
function sayPassed(results) {
  if (!results || typeof results !== "object") return true;
  return Object.entries(results).every(([name, value]) => (name === "passed" ? value === true : sayPassed(value)));
}

// Whether people may listen and say yes under this record: everything the tool writes is there and in order.
const isUsable = (test, id) => test?.test === id && SHA256.test(test.model_sha256) && !Number.isNaN(Date.parse(test.opened_at))
  && Number.isInteger(test.volunteers) && test.volunteers > 0
  && Boolean(test.results) && typeof test.results === "object" && Object.keys(test.results).length > 0 && sayPassed(test.results);

// {id, test, published, closed}, or null when there is no such test.
async function readTest(env, id) {
  if (!validName(id) || /-(published|closed)$/.test(id)) return null;
  const [test, published, closed] = await Promise.all(["", "-published", "-closed"]
    .map((end) => readJson(env, `model-tests/${id}${end}.json`)));
  return test && { id, test, published, closed };
}

// The volunteers invited to a test. All the names under volunteers/ are listed: the test's own record holds no ids.
async function invitedTo(env, id) {
  const end = `/model-tests/${id}/invited.json`;
  return (await listAll(env, "volunteers/")).map(({ key }) => key).filter((key) => key.endsWith(end))
    .map((key) => key.split("/")[1]);
}

// Everything stored about one person in a test (as verdict takes it, and heard), or null when they are not invited. What
// cannot be read is null, and named in `unreadable`. (heard.json is not: without it they listen once more.)
async function readPerson(env, volunteer, id) {
  const place = placeOf(volunteer, id);
  const unreadable = new Set();
  const read = (what, reading) => reading.catch(() => {
    unreadable.add(what);
    return null;
  });
  const invited = await read("invited", readJson(env, `${place}invited.json`));
  if (!invited && !unreadable.size) return null;
  const allAnswers = async () => Promise.all((await listAll(env, `${place}answers/`)).map(({ key }) => readJson(env, key)));
  const [consent, erasure, ended, heard, mails, answers] = await Promise.all([
    read("consent", readJson(env, `volunteers/${volunteer}/consent.json`)), read("erasure", erasureOf(env, volunteer)),
    read("ended", invitationEnded(env, volunteer)), readJson(env, `${place}heard.json`).catch(() => null),
    read("mails", readJson(env, `${place}mails.json`)), read("answers", allAnswers()),
  ]);
  return { volunteer, consent, erasure, ended, invited, heard, mails, answers: (answers || []).filter(Boolean), unreadable };
}

const readPeople = async (env, id) => (await Promise.all((await invitedTo(env, id))
  .map((volunteer) => readPerson(env, volunteer, id)))).filter(Boolean);

// ---- What one person sees and may do ----

// Where a test stands for the people in it. "stopped": it is over, and the daily step has not told them yet.
function stateOf({ test, published, closed, people }) {
  if (published) return closed ? "withdrawn" : "published";
  if (closed || people.some((person) => person.mails?.closed_at)) return "not_published";
  return isStopped({ test, closed, people }) ? "stopped" : "open";
}

// Where a person's recordings stand beside the model tests: {paused: as pauseOf gives it, leftOut: a function that says
// whether they left their recordings out of a series}.
async function standingOf(env, volunteer) {
  const kept = await answersKept(env, volunteer, { damaged: true });
  return { paused: pauseOf(await testsOf(env, volunteer, kept, { damaged: true })), leftOut: (series) => leftOut(env, volunteer, series, kept) };
}

const hasHeard = (person, test) => person.heard?.model_sha256 === test.model_sha256;

async function view(env, entry, person, now, standing) {
  const { id, test, closed, people } = entry;
  const state = stateOf(entry);
  const newest = newestAnswer(person.answers);
  const live = state === "open" && isUsable(test, id) && person.invited.model_sha256 === test.model_sha256 && !people.some(isUnknown);
  const over = timeOver(person, now);
  const unclear = person.unreadable.size > 0;
  const failedToAnswer = !newest && !unclear && state === "not_published" && ranOut(person.mails, closed) !== null;
  return {
    test: id,
    state,
    model_sha256: test.model_sha256,
    asked_at: person.mails?.opened_at || null, // null: the e-mail that starts their days has not left yet
    closes_at: person.mails?.closes_at || null,
    time_over: over,
    heard_at: hasHeard(person, test) ? person.heard.at : null,
    answer: newest?.answer || null,
    answered_at: newest?.at || null,
    keep: newest?.keep === true,
    // they did not answer in time, which counts as no
    unanswered: failedToAnswer || newest?.unanswered === true,
    unclear, // something stored about their part of this test cannot be read
    left_out: await standing.leftOut(test.series), // of the series of trainings of this model
    replaced: await isReplaced(env, test.series, now), // that series is over, because a newer one was announced
    paused: standing.paused !== null, // their recordings, because of this test or another one
    can: {
      listen: live,
      yes: live && hasHeard(person, test) && !over && !unclear && newest?.answer !== "yes",
      no: ["open", "stopped"].includes(state) && !newest,
      take_back: newest?.answer === "yes" || person.unreadable.has("answers"),
      keep: Boolean(newest) && newest.answer !== "yes" && newest.keep !== true,
      use_again: standing.paused?.tests.includes(id) === true,
    },
  };
}

// {tests: those this person was invited to, newest first, each with `voice`: whether its model can be heard now ("ready",
// "starting", "off", "fault"; "none" without a test voice; null when there is nothing to hear), paused: {test}, the one
// that their recordings are paused because of, or null}
async function modelTestsOf(env, volunteer, now) {
  if (!(await standingConsent(env, volunteer))) return { tests: [], paused: null };
  const place = `volunteers/${volunteer}/model-tests/`;
  const ids = (await listAll(env, place)).map(({ key }) => key.slice(place.length).split("/"))
    .filter(([, name]) => name === "invited.json").map(([id]) => id);
  const standing = await standingOf(env, volunteer);
  const shown = await Promise.all(ids.map(async (id) => {
    // no record: the tool writes it last, so the test is not open yet. One that cannot be read does not hide the others
    const found = await readTest(env, id).catch(() => null);
    if (!found) return null;
    const people = await readPeople(env, id);
    const person = people.find((one) => one.volunteer === volunteer);
    if (!person || isUnknown(person) || !isAfter(person.erasure, person.invited.opened_at)) return null;
    const mine = await view(env, { ...found, people }, person, now, standing);
    const voice = voiceOf(env);
    return { opened_at: found.test.opened_at, ...mine, voice: !mine.can.listen ? null : voice ? await voice.state(mine.model_sha256) : "none" };
  }));
  return {
    tests: shown.filter(Boolean).sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at)),
    paused: standing.paused && { test: standing.paused.tests[0] },
  };
}

// Ends every model test of this volunteer whose model is not published, for good, as the daily step does once the
// outcome is no: for when an admin ends their invitation and keeps their data. Otherwise a new invitation before the
// next daily step would bring the test back, and with it a yes that we had told them no longer counts. In the
// volunteer's turn. The others in the test hear of it at the next daily step.
export async function endTestsOf(env, volunteer, now = Date.now()) {
  const place = `volunteers/${volunteer}/model-tests/`;
  const ids = (await listAll(env, place)).map(({ key }) => key.slice(place.length).split("/"))
    .filter(([, name]) => name === "invited.json").map(([id]) => id);
  for (const id of ids) {
    if (await env.TAKES.get(`model-tests/${id}-published.json`)) continue;
    const key = `${placeOf(volunteer, id)}mails.json`;
    const mails = await readJson(env, key);
    if (!mails?.closed_at) await writePadded(env, key, { ...mails, closed_at: iso(now) });
  }
}

// ---- Listening ----

const NO_TEST = [404, msg("There is no such model test.")];
const ENDED = [409, msg("This model can no longer be heard, and no yes is needed any more. We will write to you about it.")];
const OVER = {
  stopped: ENDED,
  not_published: [409, msg("This test is over. This model will not be published.")],
  published: [409, msg("This test is over. This model was published.")],
  withdrawn: [409, msg("This test is over. We no longer offer this model.")],
};
const UNCLEAR = [503, msg("This model cannot be heard at the moment, because something is wrong with its test. Your computer is fine. "
  + "Please write to us.")];

// {test, person, state} for someone who asks for a test, or {refusal: [status, message]}.
async function find(env, volunteer, id) {
  const entry = await readTest(env, id);
  if (!entry) return { refusal: NO_TEST };
  const people = await readPeople(env, id);
  const person = people.find((one) => one.volunteer === volunteer);
  if (person && isUnknown(person)) throw new Error("storage: what is stored about a volunteer in a model test cannot be read");
  if (!person || !person.consent || !isAfter(person.erasure, person.consent.accepted_at)
    || !isAfter(person.erasure, person.invited.opened_at)) return { refusal: NO_TEST };
  return { ...entry, people, person, state: stateOf({ ...entry, people }) };
}

async function findToListen(env, volunteer, id) {
  const found = await find(env, volunteer, id);
  if (found.refusal) return found;
  if (OVER[found.state]) return { refusal: OVER[found.state] };
  const { test, person, people } = found;
  return isUsable(test, id) && person.invited.model_sha256 === test.model_sha256 && !people.some(isUnknown) ? found : { refusal: UNCLEAR };
}

const toldOfFault = new WeakMap(); // env -> when the admins last heard of a fault

function tellOfFault(env, err, now) {
  if (now - (toldOfFault.get(env) ?? -Infinity) < DAY_MS) return;
  toldOfFault.set(env, now);
  const { subject, text } = faultNotice(err.code);
  later(() => tellAdmins(env, env.sendMail, subject, text), "the admins could not be told of a fault of the test voice");
}

// Whether a request is one for a sentence. It must NOT run in the volunteer's turn (handleApi in worker.js): it can
// wait for more than a minute, and it takes that turn itself, once there is audio.
export const isReading = (pathname) => /^\/api\/model-tests\/[^/]+\/read$/.test(pathname);

async function readSentence(env, { volunteer }, id, form, now) {
  const found = await findToListen(env, volunteer, id);
  if (found.refusal) return error(...found.refusal);
  const voice = voiceOf(env);
  if (!voice) return error(...NOT_AVAILABLE);
  const { text, error: problem } = cleanText(form.text);
  if (problem) return error(422, problem);
  let audio;
  try {
    audio = await voice.read(volunteer, found.test.model_sha256, text);
  } catch (err) {
    if (isFault(err)) tellOfFault(env, err, now);
    const response = error(...messageFor(err));
    if (err.seconds) response.headers.set("Retry-After", String(err.seconds));
    return response;
  }
  return oneAtATime(`volunteer:${volunteer}`, async () => {
    // Much may have happened meanwhile: this account or another one in the test may be gone. Then nobody hears it.
    const still = await findToListen(env, volunteer, id);
    if (still.refusal) return error(...still.refusal);
    // Written before the audio leaves: the site cannot see whether it was played. If this fails, nothing is sent.
    if (!hasHeard(still.person, still.test)) {
      await writePadded(env, `${placeOf(volunteer, id)}heard.json`, { at: new Date().toISOString(), model_sha256: still.test.model_sha256 });
    }
    return new Response(audio, {
      headers: { "Content-Type": "audio/wav", "Content-Length": String(audio.byteLength), "Cache-Control": "no-store" },
    });
  });
}

// ---- Answering ----

// Ends the pause of someone's recordings: they say that we can use them again. Stored as an answer in the test they were
// silent in, with what happened. It is no yes to its model, and that test need not be there any more. language: the one
// it was shown in. In the volunteer's turn. Returns {refusal: [status, message]}, or {}.
async function recordUseAgain(env, { volunteer, email }, id, language, now) {
  if (!validName(id) || !(await standingConsent(env, volunteer))) return { refusal: NO_TEST };
  const { paused } = await standingOf(env, volunteer);
  if (!paused?.tests.includes(id)) return { refusal: [409, msg("There is nothing to change: your recordings are not paused because of this test.")] };
  const { paused: told, unanswered, useAgain } = testWording(language);
  // later than the silence, also when the clock was set back: only then does it end the pause
  const record = await storeAnswer(env, `${placeOf(volunteer, id)}answers/`, { at: iso(paused.last) }, {
    answer: "no",
    model_sha256: (await readJson(env, `model-tests/${id}.json`))?.model_sha256 ?? null,
    language,
    wording: { told, answer: unanswered, keep: useAgain },
    keep: true,
    unanswered: true,
  }, now);
  sendAnswerReceipt(env, volunteer, useAgainReceipt(email, record));
  return {};
}

// Stores an answer of a volunteer and e-mails the receipt to `email`. In the volunteer's turn. Returns
// {refusal: [status, message]}, or {entry, person, isNew}, and for a new answer {record, receipt}. Also for admin.js:
// someone who cannot sign in any more can take back a yes by writing to us; it sends the receipt itself (send: false).
// language: the one the answer was shown in; without it (admin.js), the one of the account.
export async function recordAnswer(env, { volunteer, email }, id, form, now = Date.now(), { send = true, language = null } = {}) {
  const found = await find(env, volunteer, id);
  if (found.refusal) return found;
  const { test, person, state } = found;
  const newest = newestAnswer(person.answers);
  // Some answer of theirs cannot be read: it may have been a yes. A no and a yes taken back are stored all the same.
  const mayBeYes = person.unreadable.has("answers");
  let { answer } = form;
  if (typeof answer !== "string" || !Object.hasOwn(TEST_ANSWERS, answer)) return { refusal: [400, "Answer yes or no, or take back your yes."] };
  if (![undefined, null, true, false].includes(form.keep)) return { refusal: [400, "Say whether we keep your recordings."] };
  const keep = answer !== "yes" && form.keep === true ? true : null;
  const same = { entry: found, person, isNew: false };
  const clear = isUsable(test, id) && person.invited.model_sha256 === test.model_sha256 && !person.unreadable.size;

  if (answer === "yes") {
    if (OVER[state]) return { refusal: OVER[state] };
    if (!clear) return { refusal: UNCLEAR };
    if (saidOf(person, test) === "yes") return same;
    if (timeOver(person, now)) return { refusal: [409, msg("Your time to say yes is over. This model will not be published.")] };
    if (!hasHeard(person, test)) return { refusal: [409, msg("Listen to the model first: you can say yes once you have heard it.")] };
  } else if (newest && newest.answer !== "yes") {
    // They had not said yes already. New can only be the choice to keep the recordings, which stays once it is made.
    if (!keep || newest.keep === true) return same;
    answer = newest.answer;
  } else if (newest || (mayBeYes && (answer === "taken_back" || ["published", "withdrawn"].includes(state)))) {
    // A yes ends, also of a test that is over: a published model must then go. After the publication a no is that too.
    if (["published", "withdrawn"].includes(state)) answer = "taken_back";
  } else {
    if (answer === "taken_back") return { refusal: [409, msg("There is no yes of yours to take back.")] };
    if (state !== "open" && state !== "stopped") return { refusal: OVER[state] };
  }

  const shownIn = language || await languageFor(env, volunteer, person.consent);
  const wording = testWording(shownIn);
  const record = await storeAnswer(env, `${placeOf(volunteer, id)}answers/`, newest, {
    answer,
    model_sha256: test.model_sha256,
    language: shownIn,
    wording: { told: wording.told, answer: wording.answers[answer], ...(keep ? { keep: wording.keep } : {}) },
    keep,
  }, now);
  person.answers.push(record);
  const receipt = testReceipt(email, record, {
    published: Boolean(found.published), canChange: state === "open" && clear && !timeOver(person, now), closesAt: person.mails?.closes_at,
    paused: (await standingOf(env, volunteer)).paused !== null, // also after this answer
  });
  if (send) sendAnswerReceipt(env, volunteer, receipt);
  // A month runs now for a published model: the admins hear of it at once. What does not leave, the daily step sends.
  if (state === "published") {
    later(() => (person.unreadable.size ? toAdmins(env, takeDownNotice(id, iso(oneMonthAfter(now)))) // the daily step cannot
      : inTurn(env, volunteer, id, (fresh, note) => tellOfTakeDown(env, id, fresh, note, now))),
      "the admins could not be told at once that a published model must go");
  }
  return { entry: found, person, isNew: true, record, receipt };
}

// Tells the admins by when a published model must go, once for each person who took back their yes. The month runs from
// that moment, not from a later choice about their recordings.
async function tellOfTakeDown(env, id, person, note, now) {
  const since = refusedAt(person.answers);
  if (since === null || person.mails?.take_down_told_at) return;
  await toAdmins(env, takeDownNotice(id, iso(oneMonthAfter(Number.isNaN(since) ? now : since))));
  await note({ take_down_told_at: iso(now) });
}

// The requests under /api/model-tests, for worker.js. who: {volunteer, email} of whoever is signed in; rest: the path
// after /api/model-tests. An answer must run in the volunteer's turn, and a reading must not (isReading).
export async function handleModelTests(request, env, who, rest, now = Date.now()) {
  if (rest === "") {
    if (request.method !== "GET") return error(405, "Method not allowed.");
    const language = languageOf(request);
    const wording = testWording(language);
    return json({
      ...await modelTestsOf(env, who.volunteer, now),
      wording: { ...wording, id: wordingId(wording) },
      voice_not_available: textsIn(language).of(NOT_AVAILABLE[1]),
      max_text: MAX_TEXT,
    });
  }
  const [, id, what] = /^\/([^/]+)\/(read|answer)$/.exec(rest) || [];
  if (!id) return error(404, "Not found.");
  if (request.method !== "POST") return error(405, "Method not allowed.");
  const form = await formOf(request);
  if (what === "read") return readSentence(env, who, id, form, now);
  const language = languageSent(form);
  if (!language) return error(...OUT_OF_DATE);
  // Whatever allows something needs the words as they are now. A no and a yes taken back never wait for a reload.
  const allows = form.answer === "yes" || form.keep === true;
  if (allows && form.wording_id !== undefined && form.wording_id !== wordingId(testWording(language))) return error(...OUT_OF_DATE);
  if (form.answer === null && form.keep === true) {
    const { refusal } = await recordUseAgain(env, who, id, language, now);
    return refusal ? error(...refusal) : json({ paused: null }, 201);
  }
  const done = await recordAnswer(env, who, id, form, now, { language });
  if (done.refusal) return error(...done.refusal);
  return json(await view(env, done.entry, done.person, now, await standingOf(env, who.volunteer)), done.isNew ? 201 : 200);
}

// ---- The daily step ----

const iso = (time) => new Date(time).toISOString();

// Everything the site does by itself for the model tests: it asks, reminds, tells the admins how many are silent, and
// tells people what became of a model. Each e-mail is noted in mails.json once the mail server has taken it, so a
// restart does not send it again, and one that failed is tried again at the next run. Returns {asked, reminded,
// closed, published}: how many people were written to. The first failure is thrown at the end, so that
// server.js tells the admins.
export async function sendModelTestMails(env, now = Date.now()) {
  const done = { asked: 0, reminded: 0, closed: 0, published: 0 };
  const voice = voiceOf(env);
  const trouble = voice ? voice.takeTrouble() : false;
  const ids = (await listAll(env, "model-tests/")).map(({ key }) => /^model-tests\/([^/]+)\.json$/.exec(key)?.[1])
    .filter((id) => id && !/-(published|closed)$/.test(id));
  const failures = await forEach(ids, "a model test could not be looked after", async (id) => {
    const entry = await readTest(env, id);
    if (!entry || !isUsable(entry.test, id)) {
      throw Object.assign(new Error("test"), { code: "the record of a model test is not complete, so nobody can listen or answer: open a new test" });
    }
    const failed = await lookAfter(env, entry, { now, voice, trouble, done });
    if (failed.length) throw failed[0];
  });
  if (failures.length) throw failures[0];
  return done;
}

// Runs fn(person, note) in the turn of a volunteer, with what is stored about them read afresh. note(changes) adds
// to their mails.json. Not for someone whose account is gone: nothing may be written under it any more.
function inTurn(env, volunteer, id, fn) {
  return oneAtATime(`volunteer:${volunteer}`, async () => {
    const person = await readPerson(env, volunteer, id);
    if (person?.unreadable.size) throw new Error("storage: what is stored about a volunteer in a model test cannot be read");
    if (!person || isGone({ ...person, ended: null })) return;
    await fn(person, async (changes) => {
      person.mails = { ...person.mails, ...changes };
      await writePadded(env, `${placeOf(volunteer, id)}mails.json`, person.mails);
    });
  });
}

async function lookAfter(env, entry, { now, voice, trouble, done }) {
  const { id, test, published, closed } = entry;
  const failures = [];
  const each = async (people, fn) => {
    failures.push(...await forEach(people, "a volunteer in a model test could not be written to", ({ volunteer }) => inTurn(env, volunteer, id, fn)));
  };
  const outcome = async () => {
    const people = await readPeople(env, id);
    return { people, stopped: isStopped({ test, closed, people }), said: verdict({ test, closed, people }, now) };
  };

  let { people, stopped, said } = await outcome();

  if (published) {
    if (closed) return failures; // taken down: there is nothing left to say
    await each(people, async (person, note) => {
      await tellOfTakeDown(env, id, person, note, now);
      const newest = newestAnswer(person.answers);
      if (newest?.answer === "yes" && person.mails?.opened_at && !person.mails.published_told_at && !person.ended) {
        await env.sendMail(testPublishedMail(await addressOf(env, person.volunteer, person.consent), {
          askedAt: person.mails.opened_at, publishedAt: published.at,
          language: await languageFor(env, person.volunteer, person.consent),
        }));
        await note({ published_told_at: iso(now) });
        done.published += 1;
      }
    });
    return failures;
  }

  // Not one invitation is left: every account is gone, or the storage was restored (restore in mirror.js). Then there is
  // nobody to write to, and only the admins can hear of it.
  if (!people.length && !closed) {
    failures.push(Object.assign(new Error("invited"), {
      code: `nobody who was invited to the model test "${id}" is found any more (deleted accounts, or a restored storage), so `
        + "its model is not published: close the test with the tool. The same model cannot be tested again: that takes a new training",
    }));
  }

  // Someone's time may be over only because this step did not run, or the voice was not there: that is put right
  // before anything is decided, also when the test was stopped, because whoever's time is not over did not fail to
  // answer. Then nobody is asked or reminded any more, though: the test is about to be closed. A no changes nothing here.
  if (!people.some((person) => person.mails?.closed_at)) {
    // while it is unclear whether someone is still in the test nobody can listen: those days do not count either
    const state = people.some(isUnknown) ? "unclear" : voice ? await voice.state(test.model_sha256) : "none";
    let waiting = 0;
    await each(people, async (person, note) => {
      const answered = saidOf(person, test);
      if (person.ended || answered === "no" || person.mails?.time_over_at) return;
      if (state !== "ready" && !(answered && person.mails?.opened_at)) waiting += 1;
      await keepTime(env, person, { note, answered, state, trouble, quiet: stopped, now, done });
    });
    if (waiting && !stopped && state !== "unclear") {
      failures.push(Object.assign(new Error("voice"), {
        code: `the test voice cannot be used (${state}), so nobody new is asked in a model test and the days of those who `
          + `have not answered stand still (people waiting: ${waiting}). Look at the second machine, and at MODEL_URL, `
          + "MODEL_TOKEN and MODEL_CERT",
      }));
    }
    ({ people, stopped, said } = await outcome());
    failures.push(...await forEach([people], "the admins could not be told how many are silent", () => tellOfSilence(env, { id, test, closed, people }, now)));
  }

  // The test waits until nobody has time left, unless it was stopped, but not for ever.
  const isLongOver = Date.parse(test.opened_at) + LONGEST_MS <= now;
  if (said === "no" && (stopped || isLongOver || people.every((person) => endsAt(person, test) <= now))) {
    // Everybody's record first, then the e-mails: once anyone may have been told, no later answer changes it. One record
    // is enough for that, so whoever's cannot be written does not keep the news from the others. If the test had ended
    // before (an ended invitation, the tool), that is the time that counts. A deleted account ended it at a moment that
    // is not noted anywhere, since the step before this one: then it counts from a day ago. From that moment nobody could
    // answer any more, so whoever's time ended in between did not fail to.
    const ends = people.map((person) => endOf(person.mails, closed)).concat(endOf(null, closed)).filter((time) => time !== null);
    const accountGone = people.length < test.volunteers || people.some((person) => isGone({ ...person, ended: null }));
    const end = iso(Math.min(accountGone ? Math.max(now - DAY_MS, Date.parse(test.opened_at)) : now, ...ends));
    await each(people, async (person, note) => {
      if (!person.mails?.closed_at) await note({ closed_at: end });
    });
    ({ people } = await outcome());
    if (!people.some((person) => person.mails?.closed_at)) return failures; // tried again at the next run
    await each(people, async (person, note) => {
      const newest = newestAnswer(person.answers);
      // whoever was never asked and never answered hears nothing; whoever's invitation was ended was told then
      if (!(person.mails?.opened_at || newest) || person.mails?.told_at || person.ended) return;
      const standing = await standingOf(env, person.volunteer);
      await env.sendMail(testClosedMail(await addressOf(env, person.volunteer, person.consent), {
        askedAt: person.mails?.opened_at || person.invited.opened_at,
        said: newest ? (newest.answer === "yes" ? "yes" : "no") : ranOut(person.mails, closed) === null ? "early" : "silent",
        keep: newest?.keep === true,
        leftOut: await standing.leftOut(test.series),
        paused: standing.paused !== null,
        replaced: await isReplaced(env, test.series, now),
        language: await languageFor(env, person.volunteer, person.consent),
      }));
      await note({ told_at: iso(now) });
      done.closed += 1;
    });
  }
  return failures;
}

// One person's days: starts them with the e-mail that asks, adds the days that were lost on our side, and reminds.
// quiet: only the time is put right, and no e-mail leaves.
async function keepTime(env, person, { note, answered, state, trouble, quiet, now, done }) {
  const { mails } = person;
  const to = async () => {
    const address = await addressOf(env, person.volunteer, person.consent);
    if (await isInvited(env, address)) return address;
    throw Object.assign(new Error("invited"), { code: "someone in a model test can no longer sign in, so their yes cannot come" });
  };
  const language = () => languageFor(env, person.volunteer, person.consent);
  if (!mails?.opened_at) {
    if (state !== "ready" || quiet) return;
    const closes = iso(now + WHOLE_MS);
    await env.sendMail(testOpenMail(await to(), { closesAt: closes, language: await language() }));
    await note({ opened_at: iso(now), reminders: [], closes_at: closes });
    done.asked += 1;
    return;
  }
  if (answered) return;
  let closes = Date.parse(mails.closes_at);
  const today = iso(now).slice(0, 10);
  const added = mails.days_added || [];
  if ((state !== "ready" || trouble) && !added.includes(today)) { // once a day, however often the site is started
    closes = Math.max(closes, now) + DAY_MS;
    await note({ closes_at: iso(closes), days_added: [...added, today] });
  }
  if (state !== "ready") return; // no reminder to listen to a voice that is not there
  const reminders = mails.reminders || [];
  const last = reminders.at(-1);
  const left = closes - now;
  const day = REMINDER_DAYS.findLast((one) => left <= WHOLE_MS - one * DAY_MS);
  if (day && (!last || last.day < day)) {
    if (day === LAST_REMINDER) closes = Math.max(closes, now + WHOLE_MS - LAST_REMINDER * DAY_MS);
    // the time first: if the e-mail does not leave today, their days do not end meanwhile
    if (closes !== Date.parse(person.mails.closes_at)) await note({ closes_at: iso(closes) });
    if (quiet) return;
    await env.sendMail(testReminderMail(await to(), { closesAt: iso(closes), language: await language() }));
    await note({ reminders: [...reminders, { day, at: iso(now) }] });
    done.reminded += 1;
  } else if (closes <= now) {
    await note({ time_over_at: iso(now) });
  }
}

// Sends a notice to every admin. If none of them can be reached, that is a failure.
async function toAdmins(env, { subject, text }) {
  const failures = await forEach(listed(env.ADMINS), "an admin could not be told by e-mail", (to) => env.sendMail({ to, subject, text }));
  const admins = listed(env.ADMINS).length;
  if (!admins) throw Object.assign(new Error("admins"), { code: "no admin is named in ADMINS" });
  if (failures.length === admins) throw failures[0];
}

// On day 20 the admins hear how many have not answered: the number and nothing else, also when somebody said no. Counted
// is only who has had that long, not who was asked later. Nobody is the reason of more than one such note.
async function tellOfSilence(env, { id, test, closed, people }, now) {
  if (isStopped({ test, closed, people })) return; // no reminder comes any more
  const silent = people.filter((person) => person.mails?.opened_at && !saidOf(person, test) && (person.mails.silence_told_at
    || Date.parse(person.mails.closes_at) - now <= (site.model_test_days - SILENCE_DAY) * DAY_MS));
  // whoever's time is over is counted, but is no reason for a note: it says that one more reminder comes
  const due = silent.filter((person) => !person.mails.silence_told_at && !timeOver(person, now));
  if (!due.length) return;
  await toAdmins(env, silentNotice(id, silent.length, SILENCE_DAY));
  for (const { volunteer } of due) await inTurn(env, volunteer, id, (_, note) => note({ silence_told_at: iso(now) }));
}
