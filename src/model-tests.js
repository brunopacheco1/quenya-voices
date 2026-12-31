// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Step 2 of the consent: before a model is published, everyone whose recordings trained it hears it read sentences
// they type (voice.js), and then says yes or no to that exact file. Without a yes from all of them it is not
// published. The tool opens a test (python -m quenya_tts.model_tests open), after both automatic tests passed for that
// file, and asks for the outcome again right before a publication. This file lets people listen and answer, and
// writes to them. One writer for each object, and an answer is never overwritten:
//
//   model-tests/<test>.json                the tool: {test, series, model_sha256, opened_at, volunteers: how many,
//                                          seconds, results}. It names nobody
//   model-tests/<test>-published.json, model-tests/<test>-closed.json    the tool: {at}
//   volunteers/<volunteer>/model-tests/<test>/
//     invited.json                         the tool: {test, series, model_sha256, opened_at}
//     heard.json                           the site: {at, model_sha256}, the first audio this person got
//     answers/<stamp>.json                 the site: {answer: "yes" | "no" | "taken_back", at, model_sha256, wording,
//                                          keep: true | null}; the newest counts. unanswered: true, with the answer
//                                          "no", for someone who did not answer in time and then chose to keep their
//                                          recordings: that is what the wording and the page say, never "you said no"
//     mails.json                           the site's daily step: {opened_at, reminders: [{day, at}], closes_at,
//                                          days_added, silence_told_at, closed_at, told_at, published_told_at,
//                                          take_down_told_at}. Two things do not wait for that step: closed_at when an
//                                          admin ends this person's invitation (endTestsOf), and take_down_told_at
// What is stored for a person is filled up to one size, so that the size does not show the answer (writePadded in
// storage.js, padded in the tool).
//
// The outcome is worked out from these every time (verdict), here and in the tool, and never stored. One thing about
// it is kept: closed_at in mails.json. The daily step writes it before it tells anyone that the model will not be
// published. From then on the outcome is no, whatever anybody answers later: what people were told stays true. After a
// no it waits until that no is 24 hours old, so that the person can still change it.
//
// One no closes the test for everyone. Whoever had not answered yet, and whose own time (closes_at) was not over by
// then, did not fail to answer (ranOut): a training that repeats this one may use their recordings again (Series in
// quenya_tts.model_tests), and no time runs against them (unusedSince in worker.js).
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
//
// API, for whoever is signed in (worker.js passes these on to handleModelTests):
//   GET  /api/model-tests                  the tests this person was invited to, newest first, with what they can do
//   POST /api/model-tests/<test>/read      {text}: the model reads it (a WAV file)
//   POST /api/model-tests/<test>/answer    {answer: "yes" | "no" | "taken_back", keep}; e-mails a receipt. Whoever never
//                                          answered can choose {answer: null, keep: true} once the test is over
// All need a consent that stands, not the current terms. Nothing says who else is in a test, how many, or what they
// answered. What is typed and the audio are never stored nor logged.

import { later, oneAtATime } from "./background.js";
import { oneMonthAfter } from "./consent.js";
import { erasureOf, isAfter } from "./erasures.js";
import { isInvited, listed } from "./invites.js";
import { tellAdmins } from "./mail.js";
import {
  KEEP, TEST_ANSWERS, TEST_INTRO, TEST_UNANSWERED, faultNotice, silentNotice, takeDownNotice, testClosedMail, testOpenMail,
  testPublishedMail, testReceipt, testReminderMail,
} from "./model-test-mails.js";
import { listAll, readJson, writePadded } from "./storage.js";
import {
  addressOf, error, forEach, formOf, inclusionOf, invitationEnded, json, newestAnswer, sendAnswerReceipt, standingConsent,
  storeAnswer, validName,
} from "./trainings.js";
import { MAX_TEXT, NOT_AVAILABLE, cleanText, isFault, messageFor, voiceOf } from "./voice.js";
import site from "../site.json" with { type: "json" };

const DAY_MS = 24 * 60 * 60 * 1000;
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

// When a test ended, as far as one person's mails.json and the tool's record of the end say it, or null while it runs.
const endOf = (mails, closed) => [mails?.closed_at, closed?.at].map((time) => Date.parse(time)).filter((time) => !Number.isNaN(time))
  .reduce((first, time) => (first === null ? time : Math.min(first, time)), null);

// Since when someone without an answer counts as having failed to answer (milliseconds): from the end of the test, if
// their own time was over by then. null: the test still runs, or it ended before that, or they were never asked.
export function ranOut(mails, closed) {
  const end = endOf(mails, closed);
  return end !== null && !Number.isNaN(Date.parse(mails?.opened_at)) && Date.parse(mails.closes_at) <= end ? end : null;
}

// Whether the test is over whatever people answer: the tool closed it, the daily step had begun to tell people, or
// someone in it is gone. An erasure deletes a person's invitation to the test, so fewer are found then.
const isStopped = ({ test, closed, people }) => Boolean(closed) || people.some((person) => person.mails?.closed_at)
  || people.length < test.volunteers || people.some(isGone);

function saidOf(person, test) {
  if (person.unreadable?.has("answers")) return null;
  const said = counted(newestAnswer(person.answers, "yes"), person, test);
  return said === "yes" && person.unreadable?.size ? null : said;
}

// Since when this person has not said yes (milliseconds): their first answer after the last yes. What they choose about
// their recordings later is a newer record, but no new no. null while the newest answer is a yes or there is none; NaN
// when the times cannot be read.
export function refusedAt(answers) {
  const newest = newestAnswer(answers, "yes");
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
  return Object.entries(results).every(([name, value]) => (name === "passed" ? value === true
    : name === "verdict" ? value === "pass" : sayPassed(value)));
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

// Where a person's recordings stand beside a model test: a function that gives {tookBack, inOthers} for a test's record.
// tookBack: they took back their yes to "include me" for its series, so that a training that repeats it leaves them out.
// inOthers: they are included in another series, asked at the same time or later, which may still use them. Not in one in
// which they gave no yes to a model: that one leaves them out as well (Series.problem in quenya_tts.model_tests).
async function standingOf(env, volunteer) {
  const place = `volunteers/${volunteer}/model-tests/`;
  const ids = [...new Set((await listAll(env, place)).map(({ key }) => key.slice(place.length).split("/")[0]))];
  const [inclusion, own] = await Promise.all([inclusionOf(env, volunteer), Promise.all(ids.map((id) => readPerson(env, volunteer, id)))]);
  const left = own.filter((person) => person?.invited && (person.answers.length ? newestAnswer(person.answers, "yes").answer !== "yes"
    : ranOut(person.mails, null) !== null)).map((person) => person.invited.series);
  return (test) => {
    const { taken_back: tookBack, others } = inclusion(test.series, test.opened_at);
    return { tookBack, inOthers: others.some((series) => !left.includes(series)) };
  };
}

const hasHeard = (person, test) => person.heard?.model_sha256 === test.model_sha256;

function view(entry, person, now, standing) {
  const { id, test, closed, people } = entry;
  const state = stateOf(entry);
  const newest = newestAnswer(person.answers, "yes");
  const live = state === "open" && isUsable(test, id) && person.invited.model_sha256 === test.model_sha256 && !people.some(isUnknown);
  const over = timeOver(person, now);
  const unclear = person.unreadable.size > 0;
  const failedToAnswer = !newest && !unclear && state === "not_published" && ranOut(person.mails, closed) !== null;
  const { tookBack, inOthers } = standing(test);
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
    include_me_taken_back: tookBack,
    in_other_series: inOthers,
    can: {
      listen: live,
      yes: live && hasHeard(person, test) && !over && !unclear && newest?.answer !== "yes",
      no: ["open", "stopped"].includes(state) && !newest,
      take_back: newest?.answer === "yes" || person.unreadable.has("answers"),
      // also for whoever failed to answer: the e-mail that says the test is over offers this choice
      keep: newest ? newest.answer !== "yes" && newest.keep !== true : failedToAnswer,
    },
  };
}

// The tests this person was invited to, newest first, each with `voice`: whether its model can be heard now ("ready",
// "starting", "off", "fault"; "none" without a test voice; null when there is nothing to hear).
export async function modelTestsOf(env, volunteer, now = Date.now()) {
  if (!(await standingConsent(env, volunteer))) return [];
  const place = `volunteers/${volunteer}/model-tests/`;
  const ids = (await listAll(env, place)).map(({ key }) => key.slice(place.length).split("/"))
    .filter(([, name]) => name === "invited.json").map(([id]) => id);
  const standing = ids.length ? await standingOf(env, volunteer) : null;
  const shown = await Promise.all(ids.map(async (id) => {
    // no record: the tool writes it last, so the test is not open yet. One that cannot be read does not hide the others
    const found = await readTest(env, id).catch(() => null);
    if (!found) return null;
    const people = await readPeople(env, id);
    const person = people.find((one) => one.volunteer === volunteer);
    if (!person || isUnknown(person) || !isAfter(person.erasure, person.invited.opened_at)) return null;
    const mine = view({ ...found, people }, person, now, standing);
    const voice = voiceOf(env);
    return { opened_at: found.test.opened_at, ...mine, voice: !mine.can.listen ? null : voice ? await voice.state(mine.model_sha256) : "none" };
  }));
  return shown.filter(Boolean).sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at));
}

// Every answer of a volunteer, to "include me" and in model tests, with what the site noted beside them: for My data
// (exportVolunteer in worker.js), and for the proof that is kept when an account is deleted. {trainings: [{series,
// answers, mails}], model_tests: [{test, invited, heard, answers, mails}]}, each object as stored.
export async function answersKept(env, volunteer) {
  const gather = async (folder, name) => {
    const place = `volunteers/${volunteer}/${folder}/`;
    const found = new Map();
    for (const { key } of await listAll(env, place)) {
      const [id, ...rest] = key.slice(place.length).split("/");
      if (!found.has(id)) found.set(id, { [name]: id, answers: [] });
      const file = rest.join("/");
      const record = await readJson(env, key);
      if (["invited.json", "heard.json", "mails.json"].includes(file)) found.get(id)[file.slice(0, -".json".length)] = record;
      else if (record) found.get(id).answers.push(record);
    }
    return [...found.values()];
  };
  return { trainings: await gather("trainings", "series"), model_tests: await gather("model-tests", "test") };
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

const NO_TEST = [404, "There is no such model test."];
const ENDED = [409, "This model can no longer be heard, and no yes is needed any more. We will write to you about it."];
const OVER = {
  stopped: ENDED,
  not_published: [409, "This test is over. This model will not be published."],
  published: [409, "This test is over. This model was published."],
  withdrawn: [409, "This test is over. We no longer offer this model."],
};
const UNCLEAR = [503, "This model cannot be heard at the moment, because something is wrong with its test. Your computer is fine. "
  + "Please write to us."];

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

// Stores an answer of a volunteer and e-mails the receipt to `email`. In the volunteer's turn. Returns
// {refusal: [status, message]}, or {entry, person, standing, isNew}, and for a new answer {record, receipt}. Also for admin.js:
// someone who cannot sign in any more can take back a yes by writing to us; it sends the receipt itself (send: false).
export async function recordAnswer(env, { volunteer, email }, id, form, now = Date.now(), { send = true } = {}) {
  const found = await find(env, volunteer, id);
  if (found.refusal) return found;
  const { test, person, state } = found;
  const newest = newestAnswer(person.answers, "yes");
  // Some answer of theirs cannot be read: it may have been a yes. A no and a yes taken back are stored all the same.
  const mayBeYes = person.unreadable.has("answers");
  let { answer } = form;
  // Only the choice to keep the recordings, from someone who did not answer in time: once the test is over their silence
  // counts as a no, and is stored as one with that choice and with what happened. Before that, it takes a no in so many
  // words. Whoever still had time when the test ended has nothing to choose.
  const unanswered = (answer === null || answer === "no") && form.keep === true && state === "not_published" && !newest && !mayBeYes
    && ranOut(person.mails, found.closed) !== null;
  if (unanswered) answer = "no";
  if (typeof answer !== "string" || !Object.hasOwn(TEST_ANSWERS, answer)) return { refusal: [400, "Answer yes or no, or take back your yes."] };
  if (![undefined, null, true, false].includes(form.keep)) return { refusal: [400, "Say whether we keep your recordings."] };
  const keep = answer !== "yes" && form.keep === true ? true : null;
  const standing = await standingOf(env, volunteer);
  const same = { entry: found, person, standing, isNew: false };

  if (answer === "yes") {
    if (OVER[state]) return { refusal: OVER[state] };
    if (!isUsable(test, id) || person.invited.model_sha256 !== test.model_sha256 || person.unreadable.size) return { refusal: UNCLEAR };
    if (saidOf(person, test) === "yes") return same;
    if (timeOver(person, now)) return { refusal: [409, "Your time to say yes is over. This model will not be published."] };
    if (!hasHeard(person, test)) return { refusal: [409, "Listen to the model first: you can say yes once you have heard it."] };
  } else if (newest && newest.answer !== "yes") {
    // They had not said yes already. New can only be the choice to keep the recordings, which stays once it is made.
    if (!keep || newest.keep === true) return same;
    answer = newest.answer;
  } else if (newest || (mayBeYes && (answer === "taken_back" || ["published", "withdrawn"].includes(state)))) {
    // A yes ends, also of a test that is over: a published model must then go. After the publication a no is that too.
    if (["published", "withdrawn"].includes(state)) answer = "taken_back";
  } else {
    if (answer === "taken_back") return { refusal: [409, "There is no yes of yours to take back."] };
    if (state !== "open" && state !== "stopped" && !unanswered) return { refusal: OVER[state] };
  }

  const record = await storeAnswer(env, `${placeOf(volunteer, id)}answers/`, newest, {
    answer,
    model_sha256: test.model_sha256,
    wording: { told: TEST_INTRO, answer: unanswered ? TEST_UNANSWERED : TEST_ANSWERS[answer], ...(keep ? { keep: KEEP } : {}) },
    keep,
    ...(unanswered ? { unanswered: true } : {}),
  }, now);
  person.answers.push(record);
  const receipt = testReceipt(email, record, {
    published: Boolean(found.published), closesAt: state === "open" ? person.mails?.closes_at : null, inOthers: standing(test).inOthers,
  });
  if (send) sendAnswerReceipt(env, volunteer, receipt);
  // A month runs now for a published model: the admins hear of it at once. What does not leave, the daily step sends.
  if (state === "published") {
    later(() => (person.unreadable.size ? toAdmins(env, takeDownNotice(id, iso(oneMonthAfter(now)))) // the daily step cannot
      : inTurn(env, volunteer, id, (fresh, note) => tellOfTakeDown(env, id, fresh, note, now))),
      "the admins could not be told at once that a published model must go");
  }
  // what they just said to this model changes nothing about the other series, so `standing` is still right
  return { entry: found, person, standing, isNew: true, record, receipt };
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
    return json({
      tests: await modelTestsOf(env, who.volunteer, now),
      wording: { told: TEST_INTRO, answers: TEST_ANSWERS, keep: KEEP },
      voice_not_available: NOT_AVAILABLE[1],
      max_text: MAX_TEXT,
    });
  }
  const [, id, what] = /^\/([^/]+)\/(read|answer)$/.exec(rest) || [];
  if (!id) return error(404, "Not found.");
  if (request.method !== "POST") return error(405, "Method not allowed.");
  const form = await formOf(request);
  if (what === "read") return readSentence(env, who, id, form, now);
  const done = await recordAnswer(env, who, id, form, now);
  return done.refusal ? error(...done.refusal) : json(view(done.entry, done.person, now, done.standing), done.isNew ? 201 : 200);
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
      const newest = newestAnswer(person.answers, "yes");
      if (newest?.answer === "yes" && person.mails?.opened_at && !person.mails.published_told_at && !person.ended) {
        await env.sendMail(testPublishedMail(await addressOf(env, person.volunteer, person.consent), {
          askedAt: person.mails.opened_at, publishedAt: published.at,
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
        + "its model is not published: close the test with the tool, and open a new one if people should be asked again",
    }));
  }

  // Someone's time may be over only because this step did not run, or the voice was not there: that is put right
  // before anything is decided, also when the outcome is a no already, because whoever's time is not over did not fail
  // to answer. Then nobody is asked or reminded any more, though (quiet): the test is about to be closed.
  if (!people.some((person) => person.mails?.closed_at)) {
    const quiet = stopped || people.some((person) => saidOf(person, test) === "no");
    // while it is unclear whether someone is still in the test nobody can listen: those days do not count either
    const state = people.some(isUnknown) ? "unclear" : voice ? await voice.state(test.model_sha256) : "none";
    let waiting = 0;
    await each(people, async (person, note) => {
      const answered = saidOf(person, test);
      if (person.ended || answered === "no") return;
      if (state !== "ready" && !(answered && person.mails?.opened_at)) waiting += 1;
      await keepTime(env, person, { note, answered, state, trouble, quiet, now, done });
    });
    if (waiting && !quiet && state !== "unclear") {
      failures.push(Object.assign(new Error("voice"), {
        code: `the test voice cannot be used (${state}), so nobody new is asked in a model test and the days of those who `
          + `have not answered stand still (people waiting: ${waiting}). Look at the second machine, and at MODEL_URL, `
          + "MODEL_TOKEN and MODEL_CERT",
      }));
    }
    ({ people, stopped, said } = await outcome());
    failures.push(...await forEach([people], "the admins could not be told how many are silent", () => tellOfSilence(env, id, test, people, now)));
  }

  // A no can still be changed for 24 hours. The test does not wait when it is over for another reason.
  const mayChange = !stopped && people.every((person) => (
    saidOf(person, test) === "no" ? now - refusedAt(person.answers) < DAY_MS : !timeOver(person, now) || saidOf(person, test) === "yes"));
  if (said === "no" && !mayChange) {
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
      const newest = newestAnswer(person.answers, "yes");
      // whoever was never asked and never answered hears nothing; whoever's invitation was ended was told then
      if (!(person.mails?.opened_at || newest) || person.mails?.told_at || person.ended) return;
      await env.sendMail(testClosedMail(await addressOf(env, person.volunteer, person.consent), {
        askedAt: person.mails?.opened_at || person.invited.opened_at,
        said: newest ? (newest.answer === "yes" ? "yes" : "no") : ranOut(person.mails, closed) === null ? "early" : "silent",
        keep: newest?.keep === true,
        ...(await standingOf(env, person.volunteer))(test),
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
  const whole = site.model_test_days * DAY_MS;
  const to = async () => {
    const address = await addressOf(env, person.volunteer, person.consent);
    if (await isInvited(env, address)) return address;
    throw Object.assign(new Error("invited"), { code: "someone in a model test can no longer sign in, so their yes cannot come" });
  };
  if (!mails?.opened_at) {
    if (state !== "ready" || quiet) return;
    const closes = iso(now + whole);
    await env.sendMail(testOpenMail(await to(), { closesAt: closes }));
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
  const day = REMINDER_DAYS.findLast((one) => left <= whole - one * DAY_MS);
  if (day && (!last || last.day < day)) {
    if (day === LAST_REMINDER) closes = Math.max(closes, now + whole - LAST_REMINDER * DAY_MS);
    // the time first: if the e-mail does not leave today, their days do not end meanwhile
    if (closes !== Date.parse(person.mails.closes_at)) await note({ closes_at: iso(closes) });
    if (quiet) return;
    await env.sendMail(testReminderMail(await to(), { closesAt: iso(closes) }));
    await note({ reminders: [...reminders, { day, at: iso(now) }] });
    done.reminded += 1;
  }
}

// Sends a notice to every admin. If none of them can be reached, that is a failure.
async function toAdmins(env, { subject, text }) {
  const failures = await forEach(listed(env.ADMINS), "an admin could not be told by e-mail", (to) => env.sendMail({ to, subject, text }));
  const admins = listed(env.ADMINS).length;
  if (!admins) throw Object.assign(new Error("admins"), { code: "no admin is named in ADMINS" });
  if (failures.length === admins) throw failures[0];
}

// On day 20 the admins hear how many have not answered: the number and nothing else. Counted is only who has had that
// long, not who was asked later. Nobody is the reason of more than one such note.
async function tellOfSilence(env, id, test, people, now) {
  if (verdict({ test, people }, now) !== "open") return;
  const silent = people.filter((person) => person.mails?.opened_at && !saidOf(person, test));
  const due = silent.filter((person) => !person.mails.silence_told_at
    && Date.parse(person.mails.closes_at) - now <= (site.model_test_days - SILENCE_DAY) * DAY_MS);
  if (!due.length) return;
  const count = due.length + silent.filter((person) => person.mails.silence_told_at).length;
  await toAdmins(env, silentNotice(id, count, SILENCE_DAY));
  for (const { volunteer } of due) await inTurn(env, volunteer, id, (_, note) => note({ silence_told_at: iso(now) }));
}
