// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The notice before a training and step 2 of the consent as parts of the site: the requests, the copy of someone's data, what an
// erasure deletes and keeps, the daily clean-up with the rule for unused recordings, admin.js, a new invitation, a
// change of address and a restore. What trainings.js and model-tests.js do by themselves: model-tests.test.js.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run } from "../admin.js";
import { tidy } from "../server.js";
import { tieAddress, volunteerOf } from "../src/addresses.js";
import { idle } from "../src/background.js";
import { erasureMail, erasureNotice, unusedMail } from "../src/consent.js";
import { changeInvite } from "../src/invites.js";
import { OFFERED } from "../src/languages.js";
import { mirror, restore } from "../src/mirror.js";
import { testReceipt, testWording, trainingReceipt, trainingWording } from "../src/model-test-mails.js";
import { sendModelTestMails, verdict } from "../src/model-tests.js";
import { Encrypted, OVERHEAD, PADDED_TO, erasureMarkKey, erasureMarkTime, importKey, readJson } from "../src/storage.js";
import worker, { changeAddress, finishErasures, removeInactive, removeUnused } from "../src/worker.js";
import site from "../site.json" with { type: "json" };
import { TICKED, consentForm } from "./consents.js";
import { standIn } from "./voice-stand-in.js";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2027-01-04T06:00:00.000Z");
const day = (n) => START + n * DAY;
const iso = (time) => new Date(time).toISOString();
const MODEL = "a".repeat(64);
// what the tool writes about the two automatic checks
const RESULTS = {
  comparison: { passed: true, highest_similarity: 0.1, model_audio_highest_similarity: 0.2, threshold: 0.25 },
  imitation: { passed: true, largest_gain: 0.01, limit: 0.15 },
};
const PEOPLE = { ana: "a1".repeat(8), bea: "b2".repeat(8), cis: "c3".repeat(8) };
const address = (name) => `${name}@example.org`;

// A bucket in memory, as an S3 storage shows it.
class Bucket {
  constructor() { this.objects = new Map(); }
  async put(key, value, { customMetadata = {}, plainMetadata = {} } = {}) {
    this.objects.set(key, { bytes: Buffer.from(value), customMetadata: { ...customMetadata, ...plainMetadata } });
  }
  async get(key) {
    const found = this.objects.get(key);
    return found ? { size: found.bytes.length, body: found.bytes, customMetadata: found.customMetadata, json: async () => JSON.parse(found.bytes) } : null;
  }
  async delete(keys) { for (const key of [keys].flat()) this.objects.delete(key); }
  async list({ prefix = "" }) {
    return { truncated: false, objects: this.keys(prefix).map((key) => {
      const { bytes, customMetadata } = this.objects.get(key);
      return { key, size: bytes.length, etag: createHash("md5").update(bytes).digest("hex"), customMetadata };
    }) };
  }
  keys(prefix = "") { return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort(); }
}

// A site where ana, bea and cis are invited and have accepted recordings. The clock stands at day 0 and is moved with
// at(n). as(name) makes requests as that person, through the whole API.
async function setup(t, { voice = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = {
    STORAGE_KEY: Buffer.alloc(32, 9).toString("base64"),
    ADMINS: "boss@example.org",
    REVIEWERS: "",
    TAKES: new Bucket(),
    mails: [],
    sendMail: async (mail) => { env.mails.push(mail); },
    receiptRetryMs: [],
    voiceTimes: { pollMs: 5 },
    ASSETS: { fetch: async () => new Response("id\ttext\tsource\tgloss\ns01_001\tAlla!\tbook\t\n") },
  };
  for (const how of ["error", "log"]) t.mock.method(console, how, () => {});
  let service = null;
  if (voice) {
    const folder = await mkdtemp(join(tmpdir(), "qv-"));
    service = await standIn({ unix: join(folder, "v.sock"), model: MODEL });
    env.MODEL_URL = service.url;
    t.after(async () => {
      await service.close();
      await rm(folder, { recursive: true });
    });
  }
  const at = (n) => t.mock.timers.setTime(day(n));
  const put = (key, value) => env.TAKES.put(key, JSON.stringify(value));
  const get = (key) => readJson(env, key); // as the site reads it
  const join_ = async (name, when = day(-40)) => {
    const volunteer = PEOPLE[name];
    await put(`volunteers/${volunteer}/consent.json`, {
      email: address(name), credit_name: `Credit ${name}`, licence: "training-only", consent_version: site.last_updated,
      accepted_at: iso(when), accepted: TICKED, intro: [], statements: [], earlier: [],
    });
    await put(`recordings/${volunteer}/r1234567/recording.json`, { id: "r1234567", session: 1, status: "accepted", created_at: iso(when), history: [] });
    await env.TAKES.put(`accepted/${volunteer}/r1234567`, "", { customMetadata: { seconds: "60" } });
  };
  for (const name of Object.keys(PEOPLE)) {
    await tieAddress(env, address(name), PEOPLE[name], day(-50));
    await changeInvite(env, address(name), true, day(-50));
    await join_(name);
  }
  const as = (name) => async (path, json, method = json === undefined ? "GET" : "POST") => {
    env.DEV_EMAIL = address(name);
    return worker.fetch(new Request(`http://localhost:8787${path}`, { method, ...(json === undefined ? {} : { body: JSON.stringify(json) }) }), env);
  };
  const place = (name, rest = "") => `volunteers/${PEOPLE[name]}/${rest}`;
  // what the tool writes
  const announce = (series, from, to) => put(`trainings/${series}.json`, { series, opened_at: iso(day(from)), starts_at: iso(day(to)) });
  const open = async (id, from, names = Object.keys(PEOPLE)) => {
    for (const name of names) {
      await put(place(name, `model-tests/${id}/invited.json`), { test: id, series: "s1", model_sha256: MODEL, opened_at: iso(day(from)) });
    }
    await put(`model-tests/${id}.json`, { test: id, series: "s1", model_sha256: MODEL, opened_at: iso(day(from)), volunteers: names.length,
      seconds: 180, results: RESULTS });
  };
  const publish = (id, n) => put(`model-tests/${id}-published.json`, { at: iso(day(n)) });
  // the outcome as the tool works it out, from what is stored
  const outcome = async (id, now = Date.now()) => {
    const invited = env.TAKES.keys("volunteers/").filter((key) => key.endsWith(`/model-tests/${id}/invited.json`));
    const people = await Promise.all(invited.map(async (key) => {
      const [, volunteer] = key.split("/");
      const folder = key.slice(0, -"invited.json".length);
      return {
        consent: await get(`volunteers/${volunteer}/consent.json`), erasure: await get(`erasures/${volunteer}.json`),
        ended: await get(`volunteers/${volunteer}/ended.json`), invited: await get(key), mails: await get(`${folder}mails.json`),
        answers: await Promise.all(env.TAKES.keys(`${folder}answers/`).map(get)),
      };
    }));
    return verdict({ test: await get(`model-tests/${id}.json`), closed: await get(`model-tests/${id}-closed.json`), people }, now);
  };
  const outbox = async () => {
    await idle();
    return env.mails.splice(0);
  };
  const answer = async (name, id, said, more = {}) => (await as(name)(`/api/model-tests/${id}/answer`, { answer: said, ...more })).status;
  const choose = async (name, series, choice = "out") => (await as(name)(`/api/trainings/${series}`, { choice })).status;
  return { env, service, at, put, get, as, place, announce, open, publish, outcome, outbox, answer, choose, join: join_ };
}

const to = (mails) => mails.map((mail) => mail.to).sort();
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test("the whole way through the site: told of a training, heard, yes, published, taken back; all of it in the export", async (t) => {
  const { env, service, at, as, announce, open, publish, outcome, outbox, answer, choose } = await setup(t, { voice: true });
  await announce("s1", 0, 14);
  assert.deepEqual(await tidy(env), []);
  assert.deepEqual(to(await outbox()), Object.keys(PEOPLE).map(address));
  assert.equal((await (await as("ana")("/api/trainings")).json()).trainings[0].left_out, false);
  assert.equal(await choose("ana", "s1", "out"), 201);
  at(1);
  assert.equal(await choose("ana", "s1", "in"), 201);

  at(20);
  await open("t1", 20);
  assert.deepEqual(await tidy(env), []);
  await outbox();
  assert.equal(await answer("ana", "t1", "yes"), 409, "not before she has heard it");
  // a reading does not hold up what else she does: it takes her turn only once there is audio
  service.faults = { delay: 150 };
  const reading = as("ana")("/api/model-tests/t1/read", { text: "Elen síla" });
  while (!service.requests) await pause(2);
  let read = false;
  reading.then(() => { read = true; });
  assert.equal((await as("ana")("/api/me/name", { credit_name: "Ana" })).status, 200);
  assert.equal(read, false);
  const wav = await reading;
  assert.equal(wav.status, 200);
  assert.equal(wav.headers.get("Content-Type"), "audio/wav");
  assert.equal(await answer("ana", "t1", "yes"), 201);
  service.faults = {};
  for (const name of ["bea", "cis"]) {
    assert.equal((await as(name)("/api/model-tests/t1/read", { text: "Aiya" })).status, 200);
    assert.equal(await answer(name, "t1", "yes"), 201);
  }
  assert.equal(await outcome("t1"), "open", "all said yes, but the days are not over");
  at(51);
  assert.equal(await outcome("t1"), "yes");
  await publish("t1", 51);
  await tidy(env);
  assert.match((await outbox()).find((mail) => mail.to === "ana@example.org" && /was published/.test(mail.text)).text, /HOW TO TAKE BACK YOUR YES/);

  at(70);
  const [shown] = (await (await as("ana")("/api/model-tests")).json()).tests;
  assert.deepEqual([shown.state, shown.answer, shown.can.take_back], ["published", "yes", true]);
  assert.equal(await answer("ana", "t1", "taken_back"), 201);
  const mails = await outbox();
  assert.deepEqual(to(mails), ["ana@example.org", "boss@example.org"]);
  assert.match(mails.find((mail) => mail.to === "boss@example.org").text, /Stop offering this model by 15 April 2027/, "15 March and a month");

  const data = await (await as("ana")("/api/me/export")).json();
  assert.deepEqual(data.trainings.map(({ series, mails, choices }) => [series, mails.notified_at, choices.map((one) => one.choice)]), [["s1", iso(START), ["out", "in"]]]);
  const [kept] = data.model_tests;
  assert.deepEqual(kept.answers.map((one) => [one.answer, one.at, one.model_sha256]), [["yes", iso(day(20)), MODEL], ["taken_back", iso(day(70)), MODEL]]);
  assert.ok(kept.answers.every((one) => one.wording.told.length && one.wording.answer), "with what she was shown");
  assert.equal(kept.heard.at, iso(day(20)));
  assert.doesNotMatch(JSON.stringify(data), /b2b2|bea@|cis@|Elen|síla/, "nothing of the others, nothing she typed");
});

test("the new requests need a sign-in, and nobody can make them from another site", async (t) => {
  const { env, as } = await setup(t);
  for (const [path, method] of [["/api/trainings", "GET"], ["/api/model-tests", "GET"], ["/api/trainings/s1", "POST"],
    ["/api/model-tests/t1/read", "POST"], ["/api/model-tests/t1/answer", "POST"]]) {
    const stranger = await worker.fetch(new Request(`https://voices.example.org${path}`, { method }), env);
    assert.equal(stranger.status, 401, path);
    if (method === "GET") continue;
    env.DEV_EMAIL = "ana@example.org";
    const elsewhere = await worker.fetch(new Request(`http://localhost:8787${path}`, { method, headers: { Origin: "https://evil.pacheco.lu" }, body: "{}" }), env);
    assert.equal(elsewhere.status, 403, path);
  }
  assert.equal((await as("ana")("/api/trainingsx")).status, 404);
});

test("the proof kept after an erasure holds the answers about models, not the choices about trainings, and no address", async (t) => {
  const { env, at, get, as, place, announce, open, outbox, answer, choose } = await setup(t, { voice: true });
  await announce("s1", 0, 14);
  await choose("ana", "s1");
  await open("t1", 20);
  at(20);
  await as("ana")("/api/model-tests/t1/read", { text: "Aiya" });
  await answer("ana", "t1", "yes");
  at(21);
  await answer("ana", "t1", "taken_back", { keep: true });
  await outbox();
  // the storage keeps some of her files at first
  const remove = env.TAKES.delete.bind(env.TAKES);
  env.TAKES.delete = async (keys) => {
    if ([keys].flat().some((key) => key.includes("/model-tests/"))) {
      await remove([keys].flat().filter((key) => key.includes("/answers/2027-01-24")));
      throw new Error("storage: DELETE failed with HTTP 503");
    }
    return remove(keys);
  };
  at(22);
  assert.equal((await (await as("ana")("/api/me", { confirm: "delete" }, "DELETE")).json()).pending, true);
  const record = await get(`erasures/${PEOPLE.ana}.json`);
  const [proof] = record.consent.model_tests;
  assert.equal(record.consent.model_tests.length, 1);
  assert.deepEqual([proof.test, proof.heard_at], ["t1", iso(day(20))]);
  assert.deepEqual(proof.answers.map((one) => [one.answer, one.at, one.model_sha256, one.keep]),
    [["yes", iso(day(20)), MODEL, null], ["taken_back", iso(day(21)), MODEL, true]]);
  assert.ok(proof.answers.every((one) => one.wording.told.length && one.wording.answer));
  assert.doesNotMatch(JSON.stringify(record), /out of this series|"out"|ana@|Credit/);
  assert.match((await outbox()).find((mail) => mail.to === "ana@example.org").text,
    /- With that record, what you had agreed to and what you had answered about models in step 2, and when\. A reviewer had accepted/);

  // tried again when one answer is gone already: the proof still has both
  assert.ok(env.TAKES.keys(place("ana", "model-tests/")).length);
  env.TAKES.delete = remove;
  await as("ana")("/api/me", { confirm: "delete" }, "DELETE");
  assert.deepEqual((await get(`erasures/${PEOPLE.ana}.json`)).consent, record.consent);
  assert.deepEqual(env.TAKES.keys().filter((key) => key.includes(PEOPLE.ana)), [`erasures/${PEOPLE.ana}.json`]);
  assert.doesNotMatch(erasureMail("x@example.org", { erased_at: iso(START), proof_kept: true, reason: "withdrawn" }).text, /step 2, and when/);
});

test("what an interrupted erasure left of the answers goes, also for someone who came back and for a reviewer", async (t) => {
  for (const back of ["a new consent", "a new invitation", "a reviewer", "the daily clean-up of someone back"]) {
    await t.test(back, async (sub) => {
      const { env, at, put, get, as, place, announce, open, outbox, choose, join: accept } = await setup(sub);
      await announce("s1", 0, 14);
      await put(place("ana", "trainings/s1/mails.json"), { notified_at: iso(day(0)) });
      await choose("ana", "s1");
      await open("t1", 1);
      await put(place("ana", "model-tests/t1/mails.json"), { opened_at: iso(day(1)), reminders: [{ day: 14, at: iso(day(2)) }], closes_at: iso(day(31)) });
      await put(place("ana", "model-tests/t1/heard.json"), { at: iso(day(1)), model_sha256: MODEL });
      await put(place("ana", "ended.json"), { ended_at: iso(day(1)) });
      await put(place("ana", "unused.json"), { warned_at: iso(day(1)) });
      at(3);
      const old = env.TAKES.keys(place("ana")).filter((key) => !key.endsWith("consent.json"));
      assert.equal(old.length, 7);
      // the record is written, and the storage refuses everything after it
      await put(`erasures/${PEOPLE.ana}.json`, { volunteer: PEOPLE.ana, erased_at: iso(day(3)), reason: "withdrawn" });
      at(4);
      if (back === "a reviewer") env.REVIEWERS = address("ana");
      else await changeInvite(env, address("ana"), true);
      if (back === "a new consent") {
        assert.equal((await as("ana")("/api/consent", consentForm())).status, 201);
        assert.deepEqual(env.TAKES.keys(place("ana")).filter((key) => old.includes(key)), [], "at once, with the new consent");
      } else {
        if (back === "the daily clean-up of someone back") await accept("ana", day(4));
        await put(place("ana", "seen.json"), { month: "2027-01" });
        // she leaves the same series again: that is newer than the record
        const fresh = place("ana", `trainings/s1/${iso(day(4) + 1000).replace(/[:.]/g, "-")}.json`);
        await put(fresh, { choice: "out", at: iso(day(4) + 1000) });
        await open("t2", 5, ["ana"]);
        const kept = [fresh, place("ana", "model-tests/t2/invited.json"), place("ana", "seen.json")];
        at(6);
        assert.equal((await finishErasures(env)).finished, 1);
        const left = env.TAKES.keys(place("ana"));
        assert.deepEqual(left.filter((key) => old.includes(key)), []);
        for (const key of kept) assert.ok(left.includes(key), key);
        assert.equal((await finishErasures(env)).finished, 0);
      }
      assert.equal((await get(`erasures/${PEOPLE.ana}.json`)).erased_at, iso(day(3)));
      await outbox();
    });
  }
});

test("a second erasure keeps only the answers of its own time; each proof goes 12 months after its account, unless a model was published", async (t) => {
  const { env, at, put, get, as, place, open, publish, outbox, answer, join: accept } = await setup(t);
  const erase = () => as("ana")("/api/me", { confirm: "delete" }, "DELETE");
  await open("t1", 0);
  at(1);
  await answer("ana", "t1", "no");
  at(2);
  await erase();
  at(100);
  await changeInvite(env, address("ana"), true);
  await accept("ana", day(100));
  // an answer from her first time that the storage had not let go
  await put(place("ana", "model-tests/t1/answers/x.json"), { answer: "no", at: iso(day(1)) });
  await open("t2", 101);
  at(102);
  await answer("ana", "t2", "no");
  at(103);
  await erase();
  await outbox();
  const key = `erasures/${PEOPLE.ana}.json`;
  const record = await get(key);
  assert.deepEqual(record.consent.model_tests.map((one) => one.test), ["t2"]);
  assert.deepEqual(record.earlier.map((one) => one.consent.model_tests.map((x) => x.test)), [["t1"]]);

  at(400);
  // the first proof is over; the record stays for the second one, and the second copy sees nothing new in its mark
  await finishErasures(env, day(2 + 364));
  assert.deepEqual(await get(key), record);
  assert.deepEqual(await finishErasures(env, day(2 + 365)), { finished: 0, markers: 0 });
  const { earlier, ...rest } = record;
  assert.deepEqual(await get(key), rest);
  const mark = (await env.TAKES.get(key)).customMetadata.erased;
  assert.equal(await erasureMarkTime(await erasureMarkKey(env), PEOPLE.ana, mark), day(103));
  // a model she had answered about was published: then the proof has no fixed end
  await publish("t2", 104);
  assert.deepEqual(await finishErasures(env, day(3000)), { finished: 0, markers: 0 });
  assert.deepEqual(await get(key), rest);
  await env.TAKES.delete("model-tests/t2-published.json");
  assert.deepEqual(await finishErasures(env, day(103 + 365)), { finished: 0, markers: 0 });
  assert.deepEqual(await finishErasures(env, day(103 + 366)), { finished: 0, markers: 1 });
  assert.deepEqual(env.TAKES.keys().filter((name) => name.includes(PEOPLE.ana)), []);
  assert.equal(await volunteerOf(env, address("ana")), null, "and the address leads nowhere any more");
  // a time that cannot be read keeps the proof
  await put(key, { ...rest, erased_at: "?", written_at: iso(day(103)) });
  assert.deepEqual(await finishErasures(env, day(3000)), { finished: 0, markers: 0 });
});

test("unused recordings: who is covered, and from which day", async (t) => {
  const { env, at, put, get, as, place, announce, open, publish, outbox, answer, choose } = await setup(t);
  // the day of the warning, or null when none comes within three years
  const warnedOn = async (name) => {
    await outbox(); // receipts
    const before = new Map(env.TAKES.objects);
    let found = null;
    for (let n = 300; n < 1100 && !found; n++) {
      await removeUnused(env, day(n));
      const mail = (await outbox()).find((one) => one.to === address(name));
      if (mail) found = [n, /unused since (.*?)\. We keep/.exec(mail.text)[1]];
    }
    env.TAKES.objects = before;
    return found;
  };
  const again = () => { for (const key of env.TAKES.keys()) if (/trainings\/|model-tests\/|ended|unused/.test(key)) env.TAKES.objects.delete(key); };
  const inTest = (id, mails) => put(place("ana", `model-tests/${id}/mails.json`), mails);
  const over = { opened_at: iso(day(20)), closes_at: iso(day(50)), closed_at: iso(day(50)) };

  // who left a series of trainings, or only got the notice
  await announce("s1", 0, 14);
  await put(place("ana", "trainings/s1/mails.json"), { notified_at: iso(day(0)) });
  assert.equal(await warnedOn("ana"), null);
  assert.equal(await choose("ana", "s1", "out"), 201);
  assert.equal(await warnedOn("ana"), null, "she left the series");

  // in a test
  await open("t1", 20);
  await inTest("t1", { opened_at: over.opened_at, closes_at: over.closes_at });
  assert.equal(await warnedOn("ana"), null, "not closed yet");
  await inTest("t1", { closed_at: iso(day(30)) });
  assert.equal(await warnedOn("ana"), null, "closed before she was ever asked");
  await inTest("t1", { ...over, closed_at: iso(day(30)) });
  assert.equal(await warnedOn("ana"), null, "somebody else said no before her time was over");
  await inTest("t1", { ...over, closed_at: iso(day(51)) });
  await put("model-tests/t1-closed.json", { at: iso(day(49)) });
  assert.equal(await warnedOn("ana"), null, "the tool closed it before the site noted it");
  await env.TAKES.delete("model-tests/t1-closed.json");
  await inTest("t1", over);
  assert.deepEqual(await warnedOn("ana"), [415, "23 February 2027"], "silent: from the day it closed");
  at(55);
  const silent = new Map(env.TAKES.objects);
  assert.equal(await answer("ana", "t1", "no"), 409, "the test is over");
  assert.equal(await answer("ana", "t1", null), 400);
  assert.equal(await answer("ana", "t1", null, { keep: true }), 201, "but she can say that we can use them again");
  assert.equal(await warnedOn("ana"), null, "and then no time runs");
  // a restore leaves out her invitation to the test (mirror.js): what the site had noted before it still counts
  env.TAKES.objects = new Map(silent);
  await env.TAKES.delete(place("ana", "model-tests/t1/invited.json"));
  assert.deepEqual(await warnedOn("ana"), [415, "23 February 2027"]);
  await inTest("t1", { opened_at: over.opened_at, closes_at: over.closes_at });
  await put("model-tests/t1-closed.json", { at: iso(day(60)) });
  assert.equal(await warnedOn("ana"), null, "but not an end after the restore: she could not answer any more");

  // a no, a yes taken back and a yes are no reason, whatever she chose about her recordings
  for (const [said, keep] of [["no", null], ["no", true], ["taken_back", null], ["yes", null]]) {
    env.TAKES.objects = new Map(silent);
    await put(place("ana", "model-tests/t1/answers/x.json"), { answer: said, at: iso(day(25)), keep });
    assert.equal(await warnedOn("ana"), null, said);
  }

  // silent, and then an answer in another test that is over: the months run on from the silence, until she says that we
  // can use the recordings again
  for (const [said, keep, warned] of [["no", null, true], ["taken_back", null, true], ["no", true, false], ["taken_back", true, false]]) {
    env.TAKES.objects = new Map(silent);
    await open("t2", 60, ["ana"]);
    await inTest("t2", { opened_at: iso(day(60)), closes_at: iso(day(90)), closed_at: iso(day(90)) });
    await put(place("ana", "model-tests/t2/answers/x.json"), { answer: said, at: iso(day(70)), keep });
    assert.deepEqual(await warnedOn("ana"), warned ? [415, "23 February 2027"] : null, `${said}, ${keep}`);
  }

  // nobody while they are in a test that is open, or while their yes stands for a published model
  env.TAKES.objects = new Map(silent);
  await open("t2", 400, ["ana"]);
  assert.equal(await warnedOn("ana"), null, "in another test");
  await put(place("ana", "model-tests/t2/answers/x.json"), { answer: "yes", at: iso(day(40)), model_sha256: MODEL });
  await publish("t2", 401);
  assert.equal(await warnedOn("ana"), null, "her yes stands");
  await put("model-tests/t2-closed.json", { at: iso(day(600)) });
  assert.deepEqual(await warnedOn("ana"), [415, "23 February 2027"], "the model was taken down");

  // an ended invitation
  again();
  at(0);
  await put(place("ana", "ended.json"), { ended_at: iso(day(200)) });
  assert.equal(await warnedOn("ana"), null, "she is still invited: the end of the invitation did not get to its end");
  await changeInvite(env, address("ana"), false);
  assert.deepEqual(await warnedOn("ana"), [566, "23 July 2027"]);

  // records that cannot be read as they should start nothing; what is from before a deletion is over
  again();
  await changeInvite(env, address("ana"), true);
  await open("t1", 20);
  await inTest("t1", { ...over, closes_at: "?" });
  assert.equal(await warnedOn("ana"), null);
  await inTest("t1", over);
  await put(place("ana", "consent.json"), { ...(await get(place("ana", "consent.json"))), accepted_at: iso(day(70)) });
  await put(`erasures/${PEOPLE.ana}.json`, { volunteer: PEOPLE.ana, erased_at: iso(day(60)), reason: "withdrawn" });
  assert.equal(await warnedOn("ana"), null);
  assert.equal(await warnedOn("bea"), null, "and nobody else");
  assert.equal((await as("ana")("/api/model-tests")).status, 200);
});

// Everybody was silent in a test that closed at day 14.
const allSilent = async ({ put, place, open }) => {
  await open("t1", -16);
  for (const name of Object.keys(PEOPLE)) {
    await put(place(name, "model-tests/t1/mails.json"), { opened_at: iso(day(-16)), closes_at: iso(day(14)), closed_at: iso(day(14)) });
  }
};

test("unused recordings: warned once, erased 30 days later with reason unused; the receipt and the notice say so", async (t) => {
  const site_ = await setup(t);
  const { env, get, place, put, outbox } = site_;
  await allSilent(site_);
  await env.TAKES.delete(place("cis", "model-tests/t1/mails.json"));
  // the e-mail to ana does not leave: nothing starts for her, and bea is not held back
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "ana@example.org" ? Promise.reject(Object.assign(new Error("ana@example.org"), { code: "EDOWN" })) : sendMail(mail));
  await put("model-tests/t1-closed.json", { at: iso(day(14)) });
  await assert.rejects(removeUnused(env, day(379)), { code: "EDOWN" });
  env.sendMail = sendMail;
  assert.deepEqual(to(await outbox()), ["bea@example.org"]);
  assert.equal(await get(place("ana", "unused.json")), null);
  assert.deepEqual(await removeUnused(env, day(380)), { warned: 1, erased: 0 });
  const [warning] = await outbox();
  assert.match(warning.text, /^Your recordings for Quenya Voices have been unused since 18 January 2027\. We keep unused recordings for 12 months/);
  assert.match(warning.text, /because you did not answer in time in a model test/);
  assert.match(warning.text, /Sign in before 18 February 2028 and choose "Use my recordings again": https:\/\/voices\.pacheco\.lu\/#my-data\n/);
  assert.match(warning.text, /Or write to privacy@pacheco\.lu before 18 February 2028 and say that you want them kept/);
  assert.match(warning.text, /Signing in alone does not change this\./);
  assert.deepEqual(await removeUnused(env, day(408)), { warned: 0, erased: 0 });
  // bea signs in: that does not stop it
  await put(place("bea", "seen.json"), { month: "2028-02" });
  assert.deepEqual(await removeUnused(env, day(409)), { warned: 0, erased: 1 });
  const mails = await outbox();
  assert.deepEqual(to(mails), ["bea@example.org", "boss@example.org"]);
  const receipt = mails.find((mail) => mail.to === "bea@example.org").text;
  assert.match(receipt, /was deleted, because your recordings stayed unused for 12 months and after the warning we sent you\./);
  assert.match(receipt, /it stays published, because you did not withdraw your consent/);
  assert.match(receipt, /IF YOU THINK THIS WAS A MISTAKE/);
  assert.match(mails.find((mail) => mail.to === "boss@example.org").text, /its recordings had stayed unused for 12 months, and the warning went unanswered\./);
  const record = await get(`erasures/${PEOPLE.bea}.json`);
  assert.equal(record.reason, "unused");
  assert.ok(record.consent);
  assert.deepEqual(env.TAKES.keys().filter((key) => key.includes(PEOPLE.bea)), [`erasures/${PEOPLE.bea}.json`]);

  // the storage refused part of it: the clean-up finishes it and gives the same reason
  await put(place("bea", "model-tests/t1/mails.json"), { opened_at: iso(day(-16)) });
  await changeInvite(env, address("bea"), true, day(300));
  assert.equal((await finishErasures(env, day(410))).finished, 1);
  assert.match((await outbox()).find((mail) => mail.to === "bea@example.org").text, /because your recordings stayed unused for 12 months/);
  // a warning nobody followed for two months is sent again
  assert.deepEqual(await removeUnused(env, day(380 + 61)), { warned: 1, erased: 0 });
  assert.equal(erasureNotice({ notify: true, reason: "unused", erased_at: iso(START) }).text.includes("undefined"), false);
});

test("unused recordings: \"Use my recordings again\" ends it, and admin.js keep starts the 12 months again", async (t) => {
  const site_ = await setup(t);
  const { env, at, get, place, outbox, answer } = site_;
  await allSilent(site_);
  assert.equal((await removeUnused(env, day(380))).warned, 3);
  await outbox();
  at(406);
  assert.equal(await answer("ana", "t1", null, { keep: true }), 201);
  assert.match(await run(env, ["keep", address("bea")]), /noted, like a sign-in this month.*unused recordings goes out after the time/);
  assert.deepEqual(await get(place("bea", "unused.json")), { kept_at: iso(day(406)) });
  assert.deepEqual(await removeUnused(env, day(411)), { warned: 0, erased: 1 });
  assert.ok(await get(`erasures/${PEOPLE.cis}.json`));
  await outbox();
  assert.deepEqual(await removeUnused(env, day(406 + 364)), { warned: 0, erased: 0 });
  assert.deepEqual(await removeUnused(env, day(406 + 366)), { warned: 1, erased: 0 }, "12 months after she asked to keep them");
  const [mail] = await outbox();
  assert.equal(mail.to, "bea@example.org");
  assert.match(mail.text, /unused since 14 February 2028/);
  assert.match(await run(env, ["show", address("bea")]), /0 choices about trainings, 0 answers about models$/);

  const ended = unusedMail("a@example.org", { since: iso(START), eraseOn: iso(day(400)), canSignIn: false }).text;
  assert.match(ended, /because your invitation was ended[^]*You cannot sign in, so write to/);
  assert.doesNotMatch(ended, /Use my recordings again|Signing in alone|undefined|null|NaN|Invalid/);
});

test("the daily step closes the model tests before it sends the notice: whoever's time has just run out does not get it", async (t) => {
  const site_ = await setup(t, { voice: true });
  const { env, announce, open, outbox } = site_;
  await open("t1", 0);
  for (const n of [0, 14, 23]) await sendModelTestMails(env, day(n));
  await announce("s2", 29.5, 43.5);
  await outbox();
  assert.deepEqual(await tidy(env, day(30)), []);
  const mails = await outbox();
  assert.equal(mails.filter((mail) => /This model will not be published/.test(mail.text)).length, 3);
  assert.equal(mails.filter((mail) => /This is a notice/.test(mail.text)).length, 0);
});

test("one warning at a time: about an unused account, or about unused recordings", async (t) => {
  const { env, put, get, place, outbox } = await setup(t);
  await changeInvite(env, address("ana"), false);
  await put(place("ana", "ended.json"), { ended_at: iso(day(735)) });
  // the year of the ended invitation is over while a warning about the unused account runs
  await put(place("ana", "seen.json"), { warned_at: iso(day(1095)) });
  assert.deepEqual(await removeUnused(env, day(1101)), { warned: 0, erased: 0 });
  // and the other way round
  await put(place("ana", "seen.json"), {});
  assert.deepEqual(await removeUnused(env, day(1101)), { warned: 1, erased: 0 });
  await outbox();
  assert.equal((await removeInactive(env, day(1105))).warned, 2);
  assert.deepEqual(to(await outbox()), ["bea@example.org", "cis@example.org"]);
  assert.equal((await get(place("ana", "seen.json"))).warned_at, undefined);
  assert.deepEqual(await removeUnused(env, day(1131)), { warned: 0, erased: 1 });
});

test("an ended invitation ends the model tests of that person for good: a new one does not bring back their yes", async (t) => {
  const { env, at, put, get, as, place, open, publish, outcome, outbox, answer } = await setup(t, { voice: true });
  env.ADMINS = "boss@example.org";
  for (const id of ["t1", "t2"]) await open(id, 0);
  await sendModelTestMails(env);
  for (const id of ["t1", "t2"]) {
    for (const name of Object.keys(PEOPLE)) {
      await as(name)(`/api/model-tests/${id}/read`, { text: "Aiya" });
      assert.equal(await answer(name, id, "yes"), 201);
    }
  }
  at(31);
  assert.equal(await outcome("t1"), "yes");
  await publish("t2", 31);
  await outbox();
  const boss = as("boss");
  assert.equal((await boss("/api/admin/invites", { email: address("ana"), data: "keep" }, "DELETE")).status, 200);
  assert.equal(await outcome("t1"), "no");
  assert.equal((await boss("/api/admin/invites", { email: address("ana") })).status, 200);
  assert.equal(await get(place("ana", "ended.json")), null);
  assert.equal(await outcome("t1"), "no", "also before the daily step has seen it");
  assert.equal((await get(place("ana", "model-tests/t2/mails.json"))).closed_at, undefined, "a published one is left alone");
  await outbox();
  await sendModelTestMails(env);
  const closed = (await outbox()).filter((mail) => /will not be published/.test(mail.text));
  assert.deepEqual(to(closed), Object.keys(PEOPLE).map(address));
  assert.equal(await answer("ana", "t1", "yes"), 409);
  assert.deepEqual((await (await as("ana")("/api/model-tests")).json()).tests.map((one) => [one.test, one.state, one.can.take_back]).sort(),
    [["t1", "not_published", true], ["t2", "published", true]]);

  // a note of an ended invitation from before the newest one (a restore, or a deletion the storage refused) goes
  await put(place("ana", "ended.json"), { ended_at: iso(day(30)) });
  await removeUnused(env);
  assert.equal(await get(place("ana", "ended.json")), null);
  await put(place("ana", "ended.json"), { ended_at: iso(day(32)) });
  await removeUnused(env);
  assert.ok(await get(place("ana", "ended.json")), "a newer one stays");
});

test("admin.js take-back: lists the yeses, takes one back for someone who cannot sign in, and tells who must know", async (t) => {
  const { env, at, get, as, place, open, publish, outcome, outbox, answer } = await setup(t, { voice: true });
  for (const id of ["t1", "t2"]) {
    await open(id, 0);
    await as("ana")(`/api/model-tests/${id}/read`, { text: "Aiya" });
    await answer("ana", id, "yes");
  }
  await changeInvite(env, address("ana"), false);
  await publish("t2", 31);
  await outbox();
  at(40);
  assert.match(await run(env, ["take-back", address("ana")]), /yes in the model test t1 \(2027-01-04T.*\); yes in the model test t2 .*\nNothing was changed\./);
  assert.match(await run(env, ["take-back", address("ana"), "t1"]), /Nothing was changed/);
  assert.match(await run(env, ["take-back", address("bea")]), /there is no yes to a model/);
  assert.match(await run(env, ["take-back", address("bea"), "t1", "--yes"]), /nothing was changed\. There is no yes of yours to take back/);
  assert.match(await run(env, ["take-back", address("ana"), "t9", "--yes"]), /nothing was changed\. There is no such model test/);
  assert.match(await run(env, ["take-back", "nobody@example.org", "t1", "--yes"]), /There is no account with this address/);
  await assert.rejects(run(env, ["take-back", address("ana"), "t1", "--yse"]), /has no option --yse/);
  await assert.rejects(run(env, ["take-back", address("ana"), "t1", "t2", "--yes"]), /has no option t2/);
  assert.deepEqual(await outbox(), []);

  assert.match(await run(env, ["take-back", address("ana"), "t1", "--yes"]), /taken back\. This model is not published without a new yes of theirs\. A receipt was e-mailed to them\.$/);
  assert.deepEqual(to(await outbox()), ["ana@example.org"], "one receipt");
  assert.equal(await outcome("t1"), "no");
  assert.match(await run(env, ["take-back", address("ana"), "t1", "--yes"]), /nothing was changed\. Their newest answer in the model test t1 is not a yes/);
  assert.match(await run(env, ["take-back", address("ana"), "t2", "--yes", "--no-receipt"]), /stop offering it by 2027-03-13\..*No receipt was sent/);
  const notices = await outbox();
  assert.deepEqual(to(notices), ["boss@example.org"]);
  assert.match(notices[0].text, /Stop offering this model by 13 March 2027/);
  assert.equal((await get(env.TAKES.keys(place("ana", "model-tests/t2/answers/")).at(-1))).answer, "taken_back");
});

test("admin.js leave-out: for someone who asks by e-mail, out of one series, and apart from a yes to a model", async (t) => {
  const { env, at, as, place, announce, open, outbox, answer } = await setup(t, { voice: true });
  assert.match(await run(env, ["leave-out", address("ana"), "--yes"]), /nothing was changed\. No series of trainings that could use their recordings is running or planned\./);
  await announce("s1", 0, 14);
  await tidy(env);
  await open("t1", 20);
  at(20);
  await as("ana")("/api/model-tests/t1/read", { text: "Aiya" });
  await answer("ana", "t1", "yes");
  await announce("s2", 18, 32);
  await announce("s3", 25, 39); // not announced yet
  await outbox();
  assert.match(await run(env, ["leave-out", address("ana")]), /: series s2, from 2027-02-05T\S+\.\nNothing was changed\. .* series s2, add --yes/);
  assert.match(await run(env, ["leave-out", "nobody@example.org", "--yes"]), /There is no account with this address/);
  await assert.rejects(run(env, ["leave-out", address("ana"), "s1", "s2", "--yes"]), /has no option s2/);
  for (const name of ["s3", "s9"]) assert.match(await run(env, ["leave-out", address("ana"), name, "--yes"]), /nothing was changed\. There is no such series/);
  const stored = () => env.TAKES.keys(place("ana", "trainings/")).filter((key) => !key.endsWith("mails.json"));
  assert.deepEqual([stored(), await outbox()], [[], []]);

  // she cannot sign in any more, and asks by e-mail
  await changeInvite(env, address("ana"), false);
  assert.match(await run(env, ["leave-out", address("ana"), "--yes"]), /left out of the series s2\. .*This is for that series only: before the next one they get a new notice\. A receipt was e-mailed to them\.$/);
  const mails = await outbox();
  assert.deepEqual(to(mails), ["ana@example.org"], "one receipt");
  assert.match(mails[0].text, /you left your recordings out of a series of trainings/);
  assert.equal(stored().length, 1);
  assert.equal((await readJson(env, stored()[0])).choice, "out");
  const { trainings } = await (await as("ana")("/api/trainings")).json();
  assert.deepEqual(trainings.map((one) => [one.series, one.left_out]), [["s2", true]], "only the last one");
  assert.equal((await (await as("ana")("/api/model-tests")).json()).tests[0].answer, "yes", "the yes to the model stands");
  assert.match(await run(env, ["leave-out", address("ana"), "--yes"]), /nothing was changed\. Their recordings are left out of the series s2 already/);
  assert.match(await run(env, ["leave-out", address("bea"), "--yes", "--no-receipt"]), /No receipt was sent: tell them yourself\.$/);
  assert.deepEqual(await outbox(), []);
  // there is only one series at a time: the one before is over
  for (const name of ["s1", "nonsense"]) {
    assert.match(await run(env, ["leave-out", address("cis"), name]), new RegExp(`series s2, .*\\nNothing was changed\\. The series ${name} is over, or there is none of that name\\.$`));
  }
  assert.match(await run(env, ["leave-out", address("cis"), "s1", "--yes"]), /nothing was changed\. This series of trainings is over, because we planned a newer one\./);
});

test("admin.js leave-out: never a series that is over, and then no receipt either", async (t) => {
  const { env, at, put, place, announce, open, publish, outbox, answer } = await setup(t, { voice: true });
  await announce("s1", 0, 14);
  await open("t1", 20);
  at(20);
  assert.equal(await answer("bea", "t1", "no"), 201);
  await outbox();
  assert.match(await run(env, ["leave-out", address("bea"), "--yes"]), /nothing was changed\. No series .*running or planned\. .*run this again once it is announced\.$/, "no repeat uses hers");
  await publish("t1", 51);
  at(60);
  assert.match(await run(env, ["leave-out", address("ana"), "--yes"]), /nothing was changed\. No series .*running or planned\./);
  assert.match(await run(env, ["leave-out", address("ana"), "s1", "--yes"]), /nothing was changed\. This series of trainings is over, because a model of it was published\./);
  assert.deepEqual([await outbox(), env.TAKES.keys(place("ana", "trainings/"))], [[], []]);
  await announce("s2", 60, 74);
  assert.match(await run(env, ["leave-out", address("ana"), "--yes"]), /left out of the series s2\. /);
});

test("admin.js take-back and leave-out: what is stored, and the receipt, are in the language of the account", async (t) => {
  for (const language of OFFERED) {
    await t.test(language, async (sub) => {
      const { env, at, put, get, as, place, announce, open, outbox, answer } = await setup(sub, { voice: true });
      await put(place("ana", "seen.json"), { month: "2027-01", language });
      await open("t1", 0);
      await as("ana")("/api/model-tests/t1/read", { text: "Aiya" });
      await answer("ana", "t1", "yes"); // on a page in English
      await announce("s2", 1, 15);
      at(1);
      await outbox();
      assert.match(await run(env, ["take-back", address("ana"), "t1", "--yes"]), /A receipt was e-mailed to them\.$/);
      const back = await get(env.TAKES.keys(place("ana", "model-tests/t1/answers/")).at(-1));
      assert.deepEqual([back.language, back.wording.answer], [language, testWording(language).answers.taken_back]);
      assert.deepEqual(await outbox(), [testReceipt(address("ana"), back, { canChange: true })]);
      assert.match(await run(env, ["leave-out", address("bea"), "--yes"]), /A receipt was e-mailed to them\.$/);
      const [inEnglish] = await Promise.all(env.TAKES.keys(place("bea", "trainings/s2/")).map(get));
      assert.equal(inEnglish.language, "en", "without one that is kept");
      await outbox();
      await put(place("cis", "seen.json"), { month: "2027-01", language });
      await run(env, ["leave-out", address("cis"), "--yes"]);
      const [left] = await Promise.all(env.TAKES.keys(place("cis", "trainings/s2/")).map(get));
      assert.deepEqual([left.language, left.wording.choice], [language, trainingWording(language).choices.out]);
      assert.deepEqual(await outbox(), [trainingReceipt(address("cis"), left)]);
    });
  }
});

test("a reviewer taken out of the settings: inviting them and ending that invitation notes the day, as the README says", async (t) => {
  const { env, get, as, place } = await setup(t);
  await changeInvite(env, address("ana"), false);
  env.REVIEWERS = address("ana");
  const boss = (method, form) => as("boss")("/api/admin/invites", { email: address("ana"), ...form }, method);
  assert.equal((await boss("DELETE", { data: "keep" })).status, 200);
  assert.equal(await get(place("ana", "ended.json")), null, "while the settings name them they can sign in");
  env.REVIEWERS = "";
  assert.equal((await boss("POST")).status, 200);
  assert.equal((await boss("DELETE")).status, 409, "it asks what happens to their data");
  assert.equal((await boss("DELETE", { data: "keep" })).status, 200);
  assert.ok((await get(place("ana", "ended.json"))).ended_at);
});

test("the size of what is stored says nothing: every answer, and every note beside one, is as long as the others", async (t) => {
  const { env, at, put, as, place, announce, publish, outbox, answer, choose } = await setup(t, { voice: true });
  const raw = env.TAKES;
  env.TAKES = new Encrypted(raw, await importKey(env.STORAGE_KEY));
  for (const key of raw.keys()) {
    const { bytes, customMetadata } = raw.objects.get(key);
    await env.TAKES.put(key, bytes, { customMetadata });
  }
  const invite = async (id, series, n) => {
    for (const name of Object.keys(PEOPLE)) await put(place(name, `model-tests/${id}/invited.json`), { test: id, series, model_sha256: MODEL, opened_at: iso(day(n)) });
    await put(`model-tests/${id}.json`, { test: id, series, model_sha256: MODEL, opened_at: iso(day(n)), volunteers: 3, seconds: 9, results: { x: { passed: true } } });
  };
  const read = (name, id) => as(name)(`/api/model-tests/${id}/read`, { text: "Aiya" });
  // left, and undone
  await announce("s1", 0, 14);
  assert.deepEqual(await tidy(env), []);
  assert.equal(await choose("ana", "s1", "out"), 201);
  assert.equal(await choose("ana", "s1", "in"), 201);
  at(20);
  // yes, no, no and keep, a yes taken back, silence and then "use them again"
  await invite("t1", "s1", 20);
  await invite("t2", "s1", 20);
  await sendModelTestMails(env);
  await read("ana", "t1");
  assert.equal(await answer("ana", "t1", "yes"), 201);
  assert.equal(await answer("bea", "t1", "no"), 201);
  assert.equal(await answer("bea", "t1", "no", { keep: true }), 201);
  await read("ana", "t2");
  assert.equal(await answer("ana", "t2", "yes"), 201);
  assert.equal(await answer("ana", "t2", "taken_back", { keep: true }), 201);
  await publish("t2", 20);
  for (const n of [34, 43, 50]) {
    at(n);
    await sendModelTestMails(env);
  }
  await invite("t3", "s1", 50);
  for (const n of [50, 64, 73, 80]) {
    at(n);
    await sendModelTestMails(env);
  }
  assert.equal(await answer("cis", "t3", null, { keep: true }), 201);
  // an admin ends an invitation in the middle of a test
  await invite("t4", "s1", 80);
  assert.equal((await as("boss")("/api/admin/invites", { email: address("bea"), data: "keep" }, "DELETE")).status, 200);
  assert.ok(raw.keys(place("bea", "model-tests/t4/")).some((key) => key.endsWith("mails.json")));
  await outbox();

  const keys = raw.keys("volunteers/").filter((key) => /\/(trainings|model-tests)\//.test(key) && !key.endsWith("invited.json"));
  const words = new Set();
  for (const key of keys) {
    assert.equal(raw.objects.get(key).bytes.length, PADDED_TO + OVERHEAD, key);
    const { pad, ...record } = await (await env.TAKES.get(key)).json();
    assert.match(pad, /^ +$/);
    words.add(key.endsWith("mails.json") ? "mails" : key.endsWith("heard.json") ? "heard" : record.choice || `${record.answer} ${record.keep ?? ""} ${record.unanswered ?? ""}`);
    // room for a translation, which is longer than the English
    assert.ok(JSON.stringify(record, null, 2).length * 1.5 < PADDED_TO, `${key}: make PADDED_TO bigger`);
  }
  assert.equal(words.size, 9, [...words].join("; "));

  // and it is nowhere to be seen: not in the copy of someone's data, not in the answers of the site, not in the proof
  for (const path of ["/api/me/export", "/api/trainings", "/api/model-tests"]) assert.doesNotMatch(await (await as("ana")(path)).text(), /"pad"/, path);
  await as("ana")("/api/me", { confirm: "delete" }, "DELETE");
  await outbox();
  const proof = await (await env.TAKES.get(`erasures/${PEOPLE.ana}.json`)).text();
  assert.match(proof, /"taken_back"/);
  assert.doesNotMatch(proof, /"pad"/);
});

test("the longest answer and choice in every language stay below the size that all are filled up to", async (t) => {
  for (const language of OFFERED) {
    await t.test(language, async (sub) => {
      const { env, at, put, as, place, announce, open } = await setup(sub, { voice: true });
      const send = async (name, path, form) => assert.equal((await as(name)(path, { ...form, language })).status, 201, `${name} ${path}`);
      // cis let her time run out in an earlier test
      await open("t0", -39, ["cis"]);
      await put(place("cis", "model-tests/t0/mails.json"), { opened_at: iso(day(-39)), closes_at: iso(day(-9)), closed_at: iso(day(-8)), told_at: iso(day(-8)) });
      await put("model-tests/t0-closed.json", { at: iso(day(-8)) });
      await announce("s1", 0, 14);
      await tidy(env);
      for (const choice of ["out", "in"]) await send("ana", "/api/trainings/s1", { choice });
      await send("cis", "/api/model-tests/t0/answer", { answer: null, keep: true });
      at(1);
      await open("t1", 1);
      await as("ana")("/api/model-tests/t1/read", { text: "Aiya" });
      await send("ana", "/api/model-tests/t1/answer", { answer: "yes" });
      await send("ana", "/api/model-tests/t1/answer", { answer: "taken_back", keep: true });
      await send("bea", "/api/model-tests/t1/answer", { answer: "no", keep: true });
      const said = env.TAKES.keys("volunteers/").filter((key) => /\/(trainings\/s1|answers)\/2[^/]+$/.test(key));
      assert.equal(said.length, 6);
      for (const key of said) {
        const { bytes } = env.TAKES.objects.get(key);
        const record = JSON.parse(bytes);
        assert.equal(record.language, language);
        const own = bytes.length - record.pad.length;
        assert.ok(own < PADDED_TO && bytes.length === PADDED_TO, `${key} has ${own} bytes: make PADDED_TO bigger, here and in Quenya-TTS`);
      }
    });
  }
});

test("a change of address: the answers stay with the account, and what follows goes to the new address", async (t) => {
  const { env, at, announce, open, outcome, outbox, as, choose } = await setup(t, { voice: true });
  await announce("s1", 0, 14);
  await choose("ana", "s1");
  await open("t1", 1);
  at(1);
  await sendModelTestMails(env);
  await as("ana")("/api/model-tests/t1/read", { text: "Aiya" });
  await as("ana")("/api/model-tests/t1/answer", { answer: "yes" });
  await outbox();
  assert.equal((await changeAddress(env, address("ana"), address("anna"))).volunteer, PEOPLE.ana);
  const [shown] = (await (await as("anna")("/api/model-tests")).json()).tests;
  assert.deepEqual([shown.answer, shown.can.take_back], ["yes", true]);
  assert.equal((await (await as("anna")("/api/trainings")).json()).trainings[0].left_out, true);
  assert.equal(await outcome("t1"), "open");
  assert.equal((await as("anna")("/api/model-tests/t1/answer", { answer: "taken_back" })).status, 201);
  assert.deepEqual(to(await outbox()), ["anna@example.org"]);
  for (const n of [15, 24]) await sendModelTestMails(env, day(n));
  await outbox();
  await sendModelTestMails(env, day(31));
  assert.deepEqual(to(await outbox()), ["anna@example.org", "bea@example.org", "cis@example.org"]);
  assert.deepEqual((await (await as("ana")("/api/model-tests")).json()).tests, [], "the old address starts as someone new");
});

test("a restore never brings back a yes: a no given after the last copy may be lost", async (t) => {
  const { env, at, get, as, open, publish, outcome, outbox, answer, place } = await setup(t, { voice: true });
  for (const id of ["t1", "t2"]) await open(id, 0);
  await sendModelTestMails(env);
  for (const id of ["t1", "t2"]) {
    for (const name of Object.keys(PEOPLE)) {
      await as(name)(`/api/model-tests/${id}/read`, { text: "Aiya" });
      await answer(name, id, "yes");
    }
  }
  at(29);
  const copy = new Bucket();
  await publish("t2", 29);
  await mirror(env.TAKES, copy, { markKey: await erasureMarkKey(env) });
  const answers = env.TAKES.keys(place("bea", "model-tests/t1/answers/"));
  assert.equal(await answer("bea", "t1", "taken_back"), 201);
  await outbox();
  at(31);
  const whole = env.TAKES;
  assert.equal(await outcome("t1"), "no");

  // part of the storage is lost, with that answer: the invitations are still there, and the yes before it counts again
  const partly = () => {
    env.TAKES = new Bucket();
    env.TAKES.objects = new Map([...whole.objects].filter(([key]) => !key.startsWith(place("bea", "model-tests/t1/answers/")) || answers.includes(key)));
  };
  partly();
  assert.equal(await outcome("t1"), "yes", "nothing shows that an answer is gone");
  await restore(env.TAKES, copy, { keepTests: true });
  assert.equal(await outcome("t1"), "yes", "with --keep-tests the maintainer answers for it");
  assert.equal((await restore(env.TAKES, copy, { check: true })).deleted, 3);
  assert.equal(await outcome("t1"), "yes", "--check changes nothing");

  for (const lose of [partly, () => { env.TAKES = new Bucket(); }]) {
    lose();
    const looked = await restore(env.TAKES, copy, { check: true });
    assert.deepEqual(looked.tests_ended, ["t1"]);
    assert.deepEqual(await restore(env.TAKES, copy), looked);
    assert.equal(await outcome("t1"), "no");
    assert.equal(await outcome("t2"), "yes", "a published one stays whole");
    const shown = (await (await as("ana")("/api/model-tests")).json()).tests;
    assert.deepEqual(shown.map((one) => [one.test, one.can.take_back]), [["t2", true]]);
    assert.equal(await answer("bea", "t1", "yes"), 404, "nobody can say yes to it any more");
    const kept = (await (await as("ana")("/api/me/export")).json()).model_tests.find((one) => one.test === "t1");
    assert.deepEqual(kept.answers.map((one) => one.answer), ["yes"], "her answer is still hers to see");
    await assert.rejects(sendModelTestMails(env), (err) => /nobody who was invited to the model test "t1" is found any more/.test(err.code));
    await outbox();
  }
  // and the proof that is kept when she deletes her account has it
  assert.equal((await as("ana")("/api/me", { confirm: "delete" }, "DELETE")).status, 200);
  const proof = (await get(`erasures/${PEOPLE.ana}.json`)).consent.model_tests;
  assert.deepEqual(proof.map((one) => [one.test, one.answers.map((said) => said.answer)]), [["t1", ["yes"]], ["t2", ["yes"]]]);
});

test("after a restore nobody counts as told of a series: that someone left it after the last copy may be lost", async (t) => {
  const { env, at, get, as, place, announce, outbox, choose } = await setup(t);
  await announce("s1", 0, 14);
  await tidy(env);
  assert.equal(await choose("bea", "s1", "out"), 201);
  const copy = new Bucket();
  await mirror(env.TAKES, copy, { markKey: await erasureMarkKey(env) });
  const before = new Set(env.TAKES.keys());
  at(1);
  assert.equal(await choose("ana", "s1", "out"), 201);
  await outbox();
  const whole = env.TAKES;
  const seriesOf = async (name) => (await (await as(name)("/api/trainings")).json()).trainings;

  // part of the storage is lost, and with it that ana left: the notice and the series are still there
  const partly = () => {
    env.TAKES = new Bucket();
    env.TAKES.objects = new Map([...whole.objects].filter(([key]) => !key.startsWith(place("ana", "trainings/")) || before.has(key)));
  };
  partly();
  assert.equal((await seriesOf("ana"))[0].left_out, false, "nothing shows that a choice is gone");
  await restore(env.TAKES, copy, { keepTests: true });
  assert.ok(await get("trainings/s1.json"), "with --keep-tests the maintainer answers for it");

  for (const lose of [partly, () => { env.TAKES = new Bucket(); }]) {
    lose();
    assert.equal((await restore(env.TAKES, copy)).series_void, 1);
    assert.equal(await get("trainings/s1.json"), null);
    // nobody is told of it, nobody sees it, and there is nothing to choose: no training can use it (read_series in the tool)
    assert.deepEqual(await tidy(env), []);
    assert.deepEqual(await outbox(), []);
    for (const name of Object.keys(PEOPLE)) {
      assert.deepEqual(await seriesOf(name), [], name);
      assert.ok((await get(place(name, "trainings/s1/mails.json"))).notified_at, "what was sent is still on record");
    }
    assert.equal(await choose("ana", "s1", "out"), 404);
    assert.match(await run(env, ["leave-out", address("ana")]), /No series of trainings that could use their recordings is running or planned/);
    // what bea chose is still hers to see
    const data = await (await as("bea")("/api/me/export")).json();
    assert.deepEqual(data.trainings.map((one) => [one.series, one.choices.map((said) => said.choice)]), [["s1", ["out"]]]);
  }
  // a new series starts afresh, for everyone
  at(2);
  await announce("s2", 2, 16);
  assert.deepEqual(await tidy(env), []);
  assert.deepEqual(to(await outbox()), Object.keys(PEOPLE).map(address));
  // deleting an account takes the choices with it
  assert.equal((await as("bea")("/api/me", { confirm: "delete" }, "DELETE")).status, 200);
  assert.deepEqual(env.TAKES.keys(place("bea")), []);
});
