// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The notice before a training (src/trainings.js) and step 2 of the consent (src/model-tests.js), with a storage in memory and a
// service that answers with a tone. What the tool writes is written here by hand.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { tieAddress } from "../src/addresses.js";
import { answersKept, pauseOf, testsOf } from "../src/answers.js";
import { idle, oneAtATime } from "../src/background.js";
import { changeInvite } from "../src/invites.js";
import { OFFERED, textsIn, wordingId } from "../src/languages.js";
import {
  PAGES, testClosedMail, testOpenMail, testPublishedMail, testReceipt, testReminderMail, testWording, trainingNotice, trainingReceipt,
  trainingWording, useAgainReceipt,
} from "../src/model-test-mails.js";
import { handleModelTests, isReading, recordAnswer, sendModelTestMails, verdict } from "../src/model-tests.js";
import { readJson } from "../src/storage.js";
import { handleTrainings, sendTrainingMails } from "../src/trainings.js";
import { voiceOf } from "../src/voice.js";
import site from "../site.json" with { type: "json" };
import { TICKED } from "./consents.js";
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

class Memory {
  constructor() { this.objects = new Map(); }
  async put(key, value) { this.objects.set(key, value); }
  async get(key) {
    const value = this.objects.get(key);
    return value === undefined ? null : { json: async () => JSON.parse(value) };
  }
  async delete(keys) { for (const key of [keys].flat()) this.objects.delete(key); }
  async list({ prefix }) {
    return { objects: [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => ({ key })), truncated: false };
  }
}

// A site where ana, bea and cis have accepted recordings.
async function setup(t, { voice = true, faults = {} } = {}) {
  const env = {
    STORAGE_KEY: Buffer.alloc(32, 9).toString("base64"),
    ADMINS: "admin@example.org",
    TAKES: new Memory(),
    mails: [],
    sendMail: async (mail) => { env.mails.push(mail); },
    receiptRetryMs: [],
    voiceTimes: { pollMs: 5 },
  };
  const logged = [];
  for (const how of ["error", "log", "warn"]) t.mock.method(console, how, (...said) => logged.push(said.join(" ")));
  let service = null;
  if (voice) {
    const folder = await mkdtemp(join(tmpdir(), "qv-"));
    service = await standIn({ unix: join(folder, "v.sock"), model: MODEL, ...faults });
    env.MODEL_URL = service.url;
    t.after(async () => {
      await service.close();
      await rm(folder, { recursive: true });
    });
  }
  const put = (key, value) => env.TAKES.put(key, JSON.stringify(value));
  const get = (key) => readJson(env, key); // as the site reads it
  for (const [name, volunteer] of Object.entries(PEOPLE)) {
    await tieAddress(env, address(name), volunteer);
    await changeInvite(env, address(name), true, day(-60));
    await put(`volunteers/${volunteer}/consent.json`, {
      email: address(name), credit_name: `Credit ${name}`, consent_version: site.last_updated, accepted_at: iso(day(-3)), accepted: TICKED,
    });
    await put(`accepted/${volunteer}/r1234567`, "");
  }
  // what worker.js does with a request: a change runs in the volunteer's turn, a reading does not
  const call = (name, path, json, now = day(1)) => {
    const who = { volunteer: PEOPLE[name], email: address(name) };
    const request = new Request(`http://localhost${path}`, json === undefined ? {} : { method: "POST", body: JSON.stringify(json) });
    const { pathname } = new URL(request.url);
    const run = path.startsWith("/api/trainings")
      ? () => handleTrainings(request, env, who, pathname.slice("/api/trainings".length), now)
      : () => handleModelTests(request, env, who, pathname.slice("/api/model-tests".length), now);
    return json === undefined || isReading(path) ? run() : oneAtATime(`volunteer:${who.volunteer}`, run);
  };
  const place = (name) => `volunteers/${PEOPLE[name]}/model-tests/t1`;
  const invite = async (over = {}) => {
    for (const name of Object.keys(PEOPLE)) {
      await put(`${place(name)}/invited.json`, { test: "t1", series: "s1", model_sha256: MODEL, opened_at: iso(day(-1)) });
    }
    await put("model-tests/t1.json", {
      test: "t1", series: "s1", model_sha256: MODEL, opened_at: iso(day(-1)), volunteers: 3, seconds: 4000, results: RESULTS, ...over,
    });
  };
  const mine = async (name, now) => (await (await call(name, "/api/model-tests", undefined, now)).json()).tests[0];
  const listen = (name, text = "Aiya", now = undefined) => call(name, "/api/model-tests/t1/read", { text }, now);
  const answer = (name, said, now, more = {}) => call(name, "/api/model-tests/t1/answer", { answer: said, ...more }, now);
  const outbox = async () => {
    await idle();
    return env.mails.splice(0);
  };
  return { env, service, logged, put, get, call, place, invite, mine, listen, answer, outbox };
}

const to = (mails) => mails.map((mail) => mail.to).sort();
const everybody = Object.keys(PEOPLE).map(address);

test("the outcome of a model test, case by case, the same as in Quenya-TTS", async () => {
  const bytes = await readFile(new URL("./model-test-cases.json", import.meta.url));
  // Quenya-TTS has the same file (tests/model-test-cases.json). After a change: copy it there, and put the new sum
  // here and there.
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "1a330da64bea99c4d0453ff34f03b02ff071d1057ae10c6b8c604123a79e46e4");
  const { cases } = JSON.parse(bytes);
  assert.ok(cases.length >= 15);
  for (const one of cases) {
    const before = JSON.stringify(one);
    assert.equal(verdict(one, Date.parse(one.now)), one.verdict, one.name);
    assert.equal(verdict({ ...one, people: one.people.toReversed() }, Date.parse(one.now)), one.verdict, `${one.name} (other order)`);
    assert.equal(JSON.stringify(one), before, "nothing is changed");
  }
});

test("whose recordings are paused, case by case, the same as in Quenya-TTS", async () => {
  const bytes = await readFile(new URL("./pause-cases.json", import.meta.url));
  // Quenya-TTS has the same file (tests/pause-cases.json). After a change: copy it there, and put the new sum here and there.
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "ebc461c7b096d4bf192a5bd1f5f123677ee638f45f27066dcab93efa309499af");
  const { cases } = JSON.parse(bytes);
  assert.deepEqual(new Set(cases.map((one) => one.paused)), new Set([true, false]));
  for (const { name, paused, paused_in_tools: tools, erasure, tests } of cases) {
    assert.ok(tools === undefined || (tools && !paused), `${name}: the tools may only be stricter`);
    for (const turned of [false, true]) {
      const env = { TAKES: new Memory() };
      const put = (key, value) => (value === null ? null : env.TAKES.put(key, JSON.stringify(value)));
      await put(`erasures/${PEOPLE.ana}.json`, erasure);
      for (const [id, { invited, mails, closed, answers }] of Object.entries(tests)) {
        const own = `volunteers/${PEOPLE.ana}/model-tests/${id}`;
        await put(`${own}/invited.json`, invited);
        await put(`${own}/mails.json`, mails);
        await put(`model-tests/${id}-closed.json`, closed);
        for (const [i, one] of (turned ? answers.toReversed() : answers).entries()) await put(`${own}/answers/${i}.json`, one);
      }
      assert.equal(pauseOf(await testsOf(env, PEOPLE.ana, await answersKept(env, PEOPLE.ana))) !== null, paused, name);
    }
  }
});

test("a test from the first e-mail to the end: asked, reminded twice, the admins told a number, then the closing", async (t) => {
  const { env, get, place, invite, listen, answer, outbox } = await setup(t);
  await invite();
  assert.deepEqual(await sendModelTestMails(env, START), { asked: 3, reminded: 0, closed: 0, published: 0 });
  const asked = await outbox();
  assert.deepEqual(to(asked), everybody);
  assert.match(asked[0].text, /before 3 February 2027 at 06:00 UTC: https:\/\/voices\.pacheco\.lu\/#model-test/);
  assert.match(asked[0].text, /stop offering the model within one month\. Audio we published with it stays published, and nobody can take back the copies/);
  assert.deepEqual(await get(`${place("ana")}/mails.json`), { opened_at: iso(START), reminders: [], closes_at: iso(day(30)) });
  await sendModelTestMails(env, START + 1000);
  assert.deepEqual(await outbox(), [], "a restart does not ask again");

  for (const name of ["ana", "bea"]) {
    assert.equal((await listen(name)).status, 200);
    assert.equal((await answer(name, "yes", day(2))).status, 201);
  }
  await outbox();
  const sent = {};
  for (let n = 3; n <= 31; n++) {
    await sendModelTestMails(env, day(n));
    await sendModelTestMails(env, day(n) + 1000); // started again on the same day
    const mails = await outbox();
    if (mails.length) sent[n] = mails;
  }
  assert.deepEqual(Object.keys(sent), ["14", "20", "23", "30"]);
  for (const n of [14, 23]) {
    assert.deepEqual(to(sent[n]), ["cis@example.org"], "only who has not answered");
    assert.match(sent[n][0].text, /before 3 February 2027 at 06:00 UTC/);
  }
  assert.deepEqual(to(sent[20]), ["admin@example.org"]);
  assert.match(sent[20][0].text, /1 volunteer has not answered after 20 days/);
  assert.doesNotMatch(sent[20][0].text, /cis|c3c3/i);
  assert.deepEqual(to(sent[30]), everybody);
  for (const mail of sent[30]) {
    assert.match(mail.text, /^This model will not be published\. It is the one we asked you about on 4 January 2027\./);
    assert.doesNotMatch(mail.text, /someone|anyone|one of|said no|ana|bea|cis|Credit|a1a1|volunteer/i, "neutral: no reason, no names");
    assert.doesNotMatch(mail.text.split("YOUR RECORDINGS")[0], /did not answer/);
  }
  const [forAna, , forCis] = ["ana", "bea", "cis"].map((name) => sent[30].find((mail) => mail.to === address(name)).text);
  assert.match(forAna, /Nothing changes for your recordings/);
  assert.match(forCis, /counts as no\.\nWe do not use your recordings at the moment\.[^]*You can choose here: https:\S+#model-test/);
  assert.equal(forAna.split("YOUR RECORDINGS")[0], forCis.split("YOUR RECORDINGS")[0], "the news is the same for all");
});

test("everyone says yes: nothing is said before the days are over, and a yes never closes a test", async (t) => {
  const { env, get, place, invite, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  for (const name of Object.keys(PEOPLE)) {
    await listen(name);
    await answer(name, "yes", day(1));
  }
  await outbox();
  for (const n of [14, 20, 23, 30, 31]) await sendModelTestMails(env, day(n));
  assert.deepEqual(await outbox(), []);
  assert.equal((await get(`${place("ana")}/mails.json`)).closed_at, undefined);
});

test("a yes only after listening, a no at any time; every answer is a new object, with a receipt", async (t) => {
  const { env, get, call, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await outbox();
  const before = await mine("ana");
  assert.deepEqual(before.can, { listen: true, yes: false, no: true, take_back: false, keep: false, use_again: false });
  assert.equal(before.voice, "ready");
  const early = await answer("ana", "yes", day(1));
  assert.equal(early.status, 409);
  assert.match((await early.json()).error, /Listen to the model first/);

  const heard = await listen("ana", "Elen síla");
  assert.equal(heard.headers.get("Content-Type"), "audio/wav");
  assert.equal(heard.headers.get("Cache-Control"), "no-store");
  assert.equal(Buffer.from(await heard.arrayBuffer()).subarray(0, 4).toString(), "RIFF");
  const first = await get(`${place("ana")}/heard.json`);
  assert.deepEqual(Object.keys(first), ["at", "model_sha256"]);
  await listen("ana", "Elen síla");
  assert.deepEqual(await get(`${place("ana")}/heard.json`), first, "only the first time is kept");

  const said = await answer("ana", "yes", day(1), { keep: true });
  assert.equal(said.status, 201);
  assert.deepEqual((await said.json()).can, { listen: true, yes: false, no: false, take_back: true, keep: false, use_again: false });
  assert.equal((await answer("ana", "yes", day(2))).status, 200, "a second click");
  assert.equal((await answer("ana", "taken_back", day(3))).status, 201);
  assert.equal((await answer("ana", "yes", day(4))).status, 201, "and yes again, in time");
  // the clock was set back: the newest answer is still the newest
  assert.equal((await answer("ana", "no", day(1), { keep: true })).status, 201);
  const [kept] = (await answersKept(env, PEOPLE.ana)).model_tests;
  assert.deepEqual(kept.answers.map((one) => one.answer), ["yes", "taken_back", "yes", "no"]);
  assert.deepEqual(kept.answers.map((one) => one.keep), [null, null, null, true]);
  assert.ok(kept.answers.every((one) => one.model_sha256 === MODEL && one.wording.told.length && one.wording.answer));
  assert.deepEqual(Object.keys(kept).sort(), ["answers", "heard", "invited", "mails", "test"]);

  const receipts = await outbox();
  assert.equal(receipts.length, 4, "one for every answer, none for a second click");
  assert.ok(receipts.every((mail) => mail.to === "ana@example.org" && mail.subject === "Quenya Voices: your receipt"));
  assert.match(receipts[0].text, new RegExp(`HOW TO TAKE BACK YOUR YES[^]*#model-test[^]*within one month`));
  assert.ok(receipts[0].text.includes(MODEL), "it names the exact file");
  assert.match(receipts[1].text, /I take back my yes to this model\.[^]*we do not publish this model/);
  assert.match(receipts[3].text, /No\. I do not want[^]*You chose to keep your recordings for later models/);

  // bea says no without listening, and chooses later
  assert.equal((await answer("bea", "no", day(1))).status, 201);
  assert.equal((await answer("bea", "no", day(1))).status, 200);
  assert.equal((await mine("bea")).can.keep, true);
  assert.equal((await answer("bea", "no", day(2), { keep: true })).status, 201);
  assert.equal((await answer("bea", "no", day(3))).status, 200, "a choice made is not lost");
  assert.equal((await mine("bea")).keep, true);
  for (const [form, status] of [[{}, 400], [{ answer: "maybe" }, 400], [{ answer: "toString" }, 400], [{ answer: "no", keep: "all" }, 400], [{ answer: "taken_back" }, 409],
    [{ answer: ["yes"] }, 400], [{ answer: ["no"] }, 400]]) {
    assert.equal((await call("cis", "/api/model-tests/t1/answer", form)).status, status, JSON.stringify(form));
  }
});

test("what is typed and the audio are never stored nor logged, also when the reading fails", async (t) => {
  const { env, service, logged, invite, listen } = await setup(t);
  await invite();
  const sentence = "Sinomë maruvan";
  for (const faults of [{}, { crash: true }, { cutOff: true }, { noLabel: true }]) {
    service.faults = faults;
    const response = await listen("ana", sentence);
    if (!response.ok) assert.ok(!(await response.text()).includes("Sinom"));
  }
  assert.equal((await listen("ana", `${sentence} 7`)).status, 422);
  await idle();
  const everything = JSON.stringify([[...env.TAKES.objects], env.mails, logged]);
  assert.ok(!everything.includes("Sinom") && !everything.includes("maruvan"));
  assert.ok(![...env.TAKES.objects.values()].some((value) => typeof value !== "string" || value.includes("RIFF")));
});

test("audio of another model is refused, does not count as heard, and the admins hear of it once a day", async (t) => {
  const { env, service, get, place, invite, listen, answer, outbox } = await setup(t);
  await invite();
  service.faults = { playsModel: "b".repeat(64) };
  for (let i = 0; i < 2; i++) assert.equal((await listen("ana")).status, 502);
  assert.equal(await get(`${place("ana")}/heard.json`), null);
  assert.equal((await answer("ana", "yes", day(1))).status, 409);
  const mails = await outbox();
  assert.deepEqual(to(mails), ["admin@example.org"]);
  assert.match(mails[0].text, /\(wrong_model\)/);
});

test("nothing tells one person about the others", async (t) => {
  const { env, call, invite, answer } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await answer("bea", "no", day(1));
  const shown = await (await call("ana", "/api/model-tests")).text();
  assert.doesNotMatch(shown, /b2b2|bea|cis|"volunteers"|results|seconds/);
  assert.equal(JSON.parse(shown).tests[0].state, "open", "that someone said no is not shown either");
  assert.equal((await call("ana", "/api/model-tests/t1/answer", { answer: "no" })).status, 201);
});

test("without a test voice nobody is asked, and lost days are given back, once a day", async (t) => {
  const { env, service, get, place, invite, mine, listen, outbox } = await setup(t);
  await invite();
  const url = env.MODEL_URL;
  const off = { ...env, MODEL_URL: "" };
  await assert.rejects(sendModelTestMails(off, START), (err) => /cannot be used \(none\).*people waiting: 3/.test(err.code));
  assert.deepEqual(await outbox(), []);
  const { status } = await handleModelTests(new Request("http://localhost/", { method: "POST", body: '{"text":"Aiya"}' }), off, { volunteer: PEOPLE.ana }, "/t1/read");
  assert.equal(status, 503);
  assert.equal(env.MODEL_URL, url);

  await sendModelTestMails(env, day(1));
  assert.equal((await outbox()).length, 3, "asked once the voice is there: the 30 days start now");
  service.faults = { starting: true };
  for (const time of [day(5), day(5) + 1000, day(6)]) await assert.rejects(sendModelTestMails(env, time), /voice/);
  const mails = await get(`${place("ana")}/mails.json`);
  assert.equal(mails.closes_at, iso(day(33)), "two days, not three: the site was started twice on one of them");
  assert.deepEqual(mails.days_added, ["2027-01-09", "2027-01-10"]);
  assert.equal((await mine("ana")).closes_at, iso(day(33)));

  // up again when the site looks, but a reading had failed in between
  assert.equal((await listen("ana")).status, 503);
  service.faults = {};
  await sendModelTestMails(env, day(7));
  await sendModelTestMails(env, day(8));
  assert.equal((await get(`${place("ana")}/mails.json`)).closes_at, iso(day(34)));

  // still down when the time would end: it does not end
  service.faults = { starting: true };
  await assert.rejects(sendModelTestMails(env, day(40)), /voice/);
  assert.equal((await get(`${place("ana")}/mails.json`)).closes_at, iso(day(41)));
  assert.deepEqual(to(await outbox()), ["admin@example.org"], "and nobody is reminded to listen to nothing");
});

test("a site that did not run gives a week after the last reminder", async (t) => {
  const { env, get, place, invite, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await outbox();
  await sendModelTestMails(env, day(45));
  const mails = await outbox();
  assert.deepEqual(to(mails.filter((mail) => mail.to !== "admin@example.org")), everybody, "one reminder each, not two");
  assert.match(mails[0].text, /before 25 February 2027/);
  assert.equal((await get(`${place("ana")}/mails.json`)).closes_at, iso(day(52)));
  await sendModelTestMails(env, day(51));
  assert.deepEqual(await outbox(), []);
  assert.equal((await sendModelTestMails(env, day(52))).closed, 3);
});

test("an e-mail that does not leave starts no days, holds back nobody else, and is tried again", async (t) => {
  const { env, get, place, invite, outbox } = await setup(t);
  await invite();
  const { sendMail } = env;
  env.sendMail = async (mail) => {
    if (mail.to === "bea@example.org") throw Object.assign(new Error("mailbox of bea@example.org"), { code: "EENVELOPE" });
    return sendMail(mail);
  };
  await assert.rejects(sendModelTestMails(env, START), { code: "EENVELOPE" });
  assert.deepEqual(to(await outbox()), ["ana@example.org", "cis@example.org"]);
  assert.equal(await get(`${place("bea")}/mails.json`), null);
  env.sendMail = sendMail;
  await sendModelTestMails(env, day(1));
  assert.deepEqual(to(await outbox()), ["bea@example.org"]);
  assert.equal((await get(`${place("bea")}/mails.json`)).closes_at, iso(day(31)));
});

test("once people are told that it is over, no later yes brings it back", async (t) => {
  const { env, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  for (const name of Object.keys(PEOPLE)) await listen(name);
  await answer("ana", "yes", day(1));
  await answer("bea", "no", day(1));
  await outbox();
  for (const n of [14, 23]) await sendModelTestMails(env, day(n));
  await outbox();
  // the mail server fails for everybody but ana
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "ana@example.org" ? sendMail(mail) : Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })));
  await assert.rejects(sendModelTestMails(env, day(30)), { code: "EDOWN" });
  assert.deepEqual(to(await outbox()), ["ana@example.org"]);
  for (const name of ["bea", "cis"]) {
    const late = await answer(name, "yes", day(30));
    assert.equal(late.status, 409);
    assert.match((await late.json()).error, /This model will not be published/);
    assert.equal((await listen(name)).status, 409);
    assert.ok((await get(`${place(name)}/mails.json`)).closed_at);
  }
  assert.equal((await mine("cis")).state, "not_published");
  assert.equal((await mine("cis")).voice, null);
  assert.equal((await answer("bea", "no", day(30), { keep: true })).status, 201, "the choice about the recordings stays open");
  env.sendMail = sendMail;
  await outbox();
  await sendModelTestMails(env, day(31));
  assert.deepEqual(to(await outbox()), ["bea@example.org", "cis@example.org"], "whoever had not been told");
});

test("a no does not end the test: everyone is reminded and can answer until nobody has time left, and it can be changed until then", async (t) => {
  const { env, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  for (const name of ["ana", "bea"]) await listen(name);
  await outbox();
  await answer("bea", "no", day(2));
  const [receipt] = await outbox();
  assert.match(receipt.text, /you can still say yes until 3 February 2027 at 06:00 UTC, unless the test ends before for another reason\./);
  const sent = {};
  for (let n = 3; n <= 29; n++) {
    await sendModelTestMails(env, day(n));
    const mails = await outbox();
    if (mails.length) sent[n] = mails;
  }
  assert.deepEqual(Object.keys(sent), ["14", "20", "23"]);
  for (const n of [14, 23]) {
    assert.deepEqual(to(sent[n]), ["ana@example.org", "cis@example.org"]);
    for (const { text } of sent[n]) assert.doesNotMatch(text, /said no|someone|bea/i, "nobody is told of the no");
  }
  assert.deepEqual(to(sent[20]), ["admin@example.org"]);
  assert.match(sent[20][0].text, /2 volunteers have not answered after 20 days/);
  assert.equal((await mine("ana", day(29))).state, "open");
  assert.equal((await listen("ana")).status, 200);
  assert.equal((await answer("ana", "yes", day(29))).status, 201);
  // bea changes her mind, and back, and once more
  for (const [said, n] of [["yes", 29.1], ["taken_back", 29.2], ["yes", 29.9], ["no", 29.95]]) assert.equal((await answer("bea", said, day(n))).status, 201, said);
  const late = await answer("bea", "yes", day(30));
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /Your time to say yes is over/);
  await outbox();
  assert.equal((await get(`${place("ana")}/mails.json`)).closed_at, undefined);
  assert.equal((await sendModelTestMails(env, day(30))).closed, 3);
  assert.deepEqual(to(await outbox()), everybody);
});

test("someone who was asked later keeps the test open, and time that is over does not start again meanwhile", async (t) => {
  const { env, service, get, place, invite, mine, answer, outbox } = await setup(t);
  await invite();
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "bea@example.org" ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  await assert.rejects(sendModelTestMails(env, START), { code: "EDOWN" });
  env.sendMail = sendMail;
  await answer("cis", "no", day(1));
  for (const n of [10, 14, 23, 30]) await sendModelTestMails(env, day(n));
  await outbox();
  assert.equal((await mine("ana", day(31))).state, "open");
  // the voice is missing for a day: bea gets it back, and ana's time stays over
  service.faults = { starting: true };
  await assert.rejects(sendModelTestMails(env, day(35)), (err) => /people waiting: 1\)/.test(err.code));
  service.faults = {};
  const closes = async (name) => (await get(`${place(name)}/mails.json`)).closes_at;
  assert.deepEqual([await closes("ana"), await closes("bea"), await closes("cis")], [iso(day(30)), iso(day(41)), iso(day(30))]);
  assert.equal((await answer("bea", "no", day(36))).status, 201);
  await outbox();
  assert.equal((await sendModelTestMails(env, day(40))).closed, 0, "bea can still change it");
  assert.equal((await sendModelTestMails(env, day(41))).closed, 3);
  assert.equal((await mine("ana", day(42))).unanswered, true);
});

test("an address that fails does not keep a test open for ever: whoever was never asked has the days of the test itself", async (t) => {
  const { env, get, place, invite, answer, outbox } = await setup(t);
  await invite(); // opened on day -1
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "bea@example.org" ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  await assert.rejects(sendModelTestMails(env, START), { code: "EDOWN" });
  for (const name of ["ana", "cis"]) await answer(name, "no", day(1));
  await outbox();
  await assert.rejects(sendModelTestMails(env, day(29.9)), { code: "EDOWN" });
  assert.deepEqual(await outbox(), [], "the days of ana and cis are not over");
  await assert.rejects(sendModelTestMails(env, day(30)), { code: "EDOWN" });
  assert.deepEqual(to(await outbox()), ["ana@example.org", "cis@example.org"]);
  const { opened_at: asked, closed_at: closed } = await get(`${place("bea")}/mails.json`);
  assert.deepEqual([asked, closed], [undefined, iso(day(30))]);
  // without a test voice nobody is asked at all: then the days of the test are the only ones
  const other = await setup(t, { voice: false });
  await other.invite();
  await other.answer("ana", "no", day(0));
  await other.outbox();
  await assert.rejects(sendModelTestMails(other.env, day(28.9)), /voice/);
  assert.deepEqual(await other.outbox(), []);
  await assert.rejects(sendModelTestMails(other.env, day(29)), /voice/);
  assert.deepEqual(to(await other.outbox()), ["ana@example.org"]);
});

test("after a no a test ends 60 days after its opening at the latest: a reminder that fails, a damaged record or no voice", async (t) => {
  const run = async ({ env, answer, outbox, get, place, invite }, before) => {
    await invite(); // opened on day -1
    await sendModelTestMails(env, START);
    await answer("bea", "no", day(3));
    await before();
    for (let n = 4; n < 59; n += 1) await sendModelTestMails(env, day(n)).catch(() => {});
    assert.ok(Date.parse((await get(`${place("cis")}/mails.json`)).closes_at) > day(59), "her days go on and on");
    assert.equal((await get(`${place("cis")}/mails.json`)).closed_at, undefined);
    await outbox();
    await sendModelTestMails(env, day(59)).catch(() => {});
    assert.equal((await get(`${place("cis")}/mails.json`)).closed_at, iso(day(59)));
    return to(await outbox());
  };
  // the mail server took the first e-mail to cis, and then refuses every other one
  const fails = await setup(t);
  const { sendMail } = fails.env;
  assert.deepEqual(await run(fails, () => {
    fails.env.sendMail = async (mail) => (mail.to === address("cis") ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  }), ["ana@example.org", "bea@example.org"]);
  assert.equal((await fails.mine("cis", day(60))).unanswered, false, "she still had time: no silence");
  // it is unclear whether ana still has an account, so nobody can listen
  const damaged = await setup(t);
  const told = await run(damaged, () => damaged.env.TAKES.put(`volunteers/${PEOPLE.ana}/consent.json`, "{"));
  assert.ok(told.includes("bea@example.org") && told.includes("cis@example.org"));
  // the second machine went off for good
  const off = await setup(t);
  assert.deepEqual(await run(off, () => { off.service.faults = { starting: true }; }), everybody);
});

test("time that is over stays over, and no notice of a new series goes to whoever was silent in a test that is still open", async (t) => {
  const { env, service, put, get, place, invite, mine, outbox } = await setup(t);
  await invite();
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === address("bea") ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  await assert.rejects(sendModelTestMails(env, START), { code: "EDOWN" });
  env.sendMail = sendMail;
  for (const n of [10, 14, 23, 30]) await sendModelTestMails(env, day(n)); // bea was asked ten days later
  const closes = (await get(`${place("cis")}/mails.json`)).closes_at;
  assert.equal((await mine("cis", day(30.5))).time_over, true);
  service.faults = { starting: true }; // the site starts again some hours later, while the voice is not ready
  await assert.rejects(sendModelTestMails(env, day(30.5)), /voice/);
  service.faults = {};
  assert.equal((await get(`${place("cis")}/mails.json`)).closes_at, closes);
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(31)), starts_at: iso(day(45)) });
  await outbox();
  await sendTrainingMails(env, day(31));
  assert.deepEqual(to(await outbox()), ["bea@example.org"], "ana and cis were silent, and bea still has time");
  assert.equal((await get(`${place("cis")}/mails.json`)).closed_at, undefined);
});

test("a no from before the first e-mail: it can be changed during the days of the test, and only then she is asked", async (t) => {
  const { env, invite, mine, listen, answer, outbox } = await setup(t);
  await invite(); // opened on day -1
  await answer("ana", "no", day(-0.5));
  assert.match((await outbox())[0].text, /you can still say yes until we close this test\./, "no day yet: the e-mail that starts her days has not left");
  await sendModelTestMails(env, START);
  assert.deepEqual(to(await outbox()), ["bea@example.org", "cis@example.org"]);
  await listen("ana");
  assert.equal((await mine("ana", day(28))).can.yes, true);
  assert.equal((await answer("ana", "yes", day(28))).status, 201);
  await outbox();
  await sendModelTestMails(env, day(28.5));
  assert.ok(to(await outbox()).includes("ana@example.org"));
  assert.equal((await mine("ana", day(29))).closes_at, iso(day(58.5)));
});

test("a test that the tool closes after an early no: whoever still had time did not fail to answer, and is told so", async (t) => {
  const { env, put, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  await answer("bea", "no", day(2));
  await outbox();
  await put("model-tests/t1-closed.json", { at: iso(day(3)) });
  await sendModelTestMails(env, day(3.5));
  const mails = await outbox();
  const [ana, bea, cis] = ["ana", "bea", "cis"].map((name) => mails.find((mail) => mail.to === address(name)).text);
  assert.match(cis, /The test ended before your time to answer was over\. So it does not count as a no that you have not answered\.\n.*may use them again/);
  assert.match(cis, /leave them out of this series: https:\/\/voices\.pacheco\.lu\/#next-training/);
  assert.doesNotMatch(cis, /months|counts as no|You can choose/);
  assert.match(ana, /You said yes to this model\.\n.*may use them again/);
  assert.match(bea, /You can choose what happens to your recordings[^]*If we repeat the training of this model, we do not use them\. Another series of trainings may use them/);
  assert.equal(new Set([ana, bea, cis].map((text) => text.split("YOUR RECORDINGS")[0])).size, 1, "the news is the same for all");
  const shown = await mine("cis", day(40));
  assert.deepEqual([shown.state, shown.answer, shown.unanswered, shown.can.keep], ["not_published", null, false, false]);
  assert.equal((await answer("cis", "no", day(40), { keep: true })).status, 409);
  assert.equal((await get(`${place("cis")}/mails.json`)).closed_at, iso(day(3)));
});

test("a newer series was announced before the site could tell about the end of a test: it says that this model is not trained again", async (t) => {
  const { env, put, invite, mine, listen, answer, outbox } = await setup(t);
  await put("trainings/s1.json", { series: "s1", opened_at: iso(day(-30)), starts_at: iso(day(-16)) });
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  assert.equal((await mine("ana", day(1))).replaced, false);
  await put("model-tests/t1-closed.json", { at: iso(day(4)) });
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(4)), starts_at: iso(day(18)) });
  await outbox();
  assert.equal((await sendModelTestMails(env, day(4))).closed, 3);
  for (const { text } of await outbox()) {
    assert.match(text, /We do not repeat the training of this model\. Another series of trainings may use your recordings/);
    assert.doesNotMatch(text, /Nothing changes|may use them again|this series: http/);
  }
  assert.equal((await mine("ana", day(5))).replaced, true);
});

test("whoever left the series of a model is told so after its test, and not that their recordings may be used again", async (t) => {
  const { env, put, call, invite, mine, listen, answer, outbox } = await setup(t);
  await put("trainings/s1.json", { series: "s1", opened_at: iso(day(-30)), starts_at: iso(day(-16)) });
  for (const name of Object.keys(PEOPLE)) await put(`volunteers/${PEOPLE[name]}/trainings/s1/mails.json`, { notified_at: iso(day(-29)) });
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  assert.equal((await mine("ana", day(1))).left_out, false);
  for (const name of ["ana", "cis"]) assert.equal((await call(name, "/api/trainings/s1", { choice: "out" }, day(2))).status, 201);
  await answer("bea", "no", day(3));
  await put("model-tests/t1-closed.json", { at: iso(day(4)) });
  await outbox();
  assert.equal((await sendModelTestMails(env, day(4))).closed, 3);
  const mails = await outbox();
  for (const name of ["ana", "cis"]) {
    const { text } = mails.find((mail) => mail.to === address(name));
    assert.match(text, /You left your recordings out of the series of trainings of this model, so no training that repeats it uses them\./);
    assert.doesNotMatch(text, /Nothing changes|may use them again|months/);
    assert.equal((await mine(name, day(5))).left_out, true);
  }
});

test("an account deleted between two daily steps: whoever's time ended in those hours did not fail to answer", async (t) => {
  const { env, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  for (const n of [0, 14, 23]) await sendModelTestMails(env, day(n));
  await listen("ana");
  await answer("ana", "yes", day(24));
  await sendModelTestMails(env, day(29.1));
  await outbox();
  // bea deletes her account at day 29.2; cis could answer until day 30
  await env.TAKES.delete([...env.TAKES.objects.keys()].filter((key) => key.includes(PEOPLE.bea)));
  assert.equal((await mine("cis", day(29.3))).state, "stopped");
  await sendModelTestMails(env, day(30.1));
  const cis = (await outbox()).find((mail) => mail.to === "cis@example.org").text;
  assert.match(cis, /The test ended before your time to answer was over/);
  assert.doesNotMatch(cis, /counts as no/);
  assert.equal((await get(`${place("cis")}/mails.json`)).closed_at, iso(day(29.1)));
  const shown = await mine("cis", day(31));
  assert.deepEqual([shown.state, shown.unanswered, shown.can.keep], ["not_published", false, false]);
});

test("a site that did not run for a while: nobody's time is over for that when the tool has closed the test", async (t) => {
  const { env, put, get, place, invite, mine, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await answer("bea", "no", day(2));
  await outbox();
  await put("model-tests/t1-closed.json", { at: iso(day(45)) });
  await sendModelTestMails(env, day(45)); // cis was never reminded
  const mails = await outbox();
  assert.deepEqual(to(mails), everybody, "the news only, no reminder");
  assert.match(mails.find((mail) => mail.to === "cis@example.org").text, /So it does not count as a no/);
  const { closes_at: closes, closed_at: closed } = await get(`${place("cis")}/mails.json`);
  assert.deepEqual([closes, closed], [iso(day(52)), iso(day(45))]);
  assert.equal((await mine("cis", day(60))).unanswered, false);
});

test("a site that did not run for a while, and a no: the others are reminded and get their week all the same", async (t) => {
  const { env, get, place, invite, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await answer("bea", "no", day(2));
  await outbox();
  assert.deepEqual(await sendModelTestMails(env, day(45)), { asked: 0, reminded: 2, closed: 0, published: 0 });
  assert.deepEqual(to(await outbox()), ["admin@example.org", "ana@example.org", "cis@example.org"]);
  assert.equal((await get(`${place("cis")}/mails.json`)).closes_at, iso(day(52)));
  assert.equal((await sendModelTestMails(env, day(52))).closed, 3);
});

test("silence pauses the recordings until the person says so: stored and shown as what happened, never as the words of a no", async (t) => {
  const { env, call, get, place, invite, mine, answer, outbox } = await setup(t);
  await invite();
  const paused = async (name, n) => (await (await call(name, "/api/model-tests", undefined, day(n))).json()).paused;
  await sendModelTestMails(env, START);
  assert.equal((await answer("cis", null, day(1), { keep: true })).status, 409, "nothing is paused yet");
  for (const n of [14, 23, 30]) await sendModelTestMails(env, day(n));
  const news = (await outbox()).findLast((mail) => mail.to === "cis@example.org").text;
  assert.match(news, /We had no answer from you in time, and that counts as no\.\nWe do not use your recordings at the moment\./);
  let shown = await mine("cis", day(31));
  assert.deepEqual([shown.answer, shown.unanswered, shown.paused, shown.can.use_again, shown.can.keep], [null, true, true, true, false]);
  assert.deepEqual(await paused("cis", 31), { test: "t1" });
  assert.equal((await answer("cis", "no", day(31), { keep: true })).status, 409, "a no comes too late");
  // the test is long over, and a restore has left out her invitation to it (mirror.js)
  await env.TAKES.delete(`${place("cis")}/invited.json`);
  assert.deepEqual(await paused("cis", 500), { test: "t1" });
  for (const name of ["cis", "bea"]) {
    assert.equal((await answer(name, null, day(500), { keep: true })).status, 201);
    const [record] = (await answersKept(env, PEOPLE[name])).model_tests[0].answers;
    assert.deepEqual([record.answer, record.keep, record.unanswered, record.model_sha256], ["no", true, true, MODEL]);
    assert.equal(record.wording.answer, "You did not answer in time, which counts as no.");
    assert.equal(record.wording.keep, "Use my recordings again. This is not a yes to any model.");
    const [receipt] = await outbox();
    assert.match(receipt.text, /you told us that we can use your recordings again[^]*WHAT WE NOTED\n- You did not answer in time, which counts as no\.\n- Use my recordings again/);
    assert.doesNotMatch(receipt.text, /I do not want this model|you gave us this answer|YOUR ANSWER/);
    assert.equal(await paused(name, 501), null);
  }
  shown = await mine("bea", day(501));
  assert.deepEqual([shown.unanswered, shown.keep, shown.paused, shown.can.use_again, shown.can.keep], [true, true, false, false, false]);
  assert.equal((await answer("bea", null, day(501), { keep: true })).status, 409, "only once");
  assert.ok(await get(`${place("ana")}/mails.json`));
  assert.deepEqual(await paused("ana", 501), { test: "t1" }, "and only for who said so");
});

test("a pause ends with the choice that we can use the recordings, also when the clock was set back, and not with an answer", async (t) => {
  const { env, put, get, call, place, invite, answer } = await setup(t);
  await invite();
  const paused = async (n = 60) => (await (await call("ana", "/api/model-tests", undefined, day(n))).json()).paused;
  const over = { opened_at: iso(day(0)), closes_at: iso(day(30)), closed_at: iso(day(30)) };
  const two = `volunteers/${PEOPLE.ana}/model-tests/t2`;
  await put(`${place("ana")}/mails.json`, over);
  assert.deepEqual(await paused(), { test: "t1" });
  // an answer in another test, before the silence and after it
  await put(`${two}/invited.json`, { test: "t2", series: "s2", model_sha256: MODEL, opened_at: iso(day(20)) });
  await put(`${two}/answers/x.json`, { answer: "yes", at: iso(day(29)), model_sha256: MODEL });
  assert.deepEqual(await paused(), { test: "t1" });
  await put(`${two}/answers/y.json`, { answer: "taken_back", at: iso(day(31)), model_sha256: MODEL });
  assert.deepEqual(await paused(), { test: "t1" });
  await put(`${two}/answers/z.json`, { answer: "taken_back", at: iso(day(32)), model_sha256: MODEL, keep: true });
  assert.equal(await paused(), null);
  // silent in both: the button once is enough, and it is later than both
  for (const end of ["x", "y", "z"]) await env.TAKES.delete(`${two}/answers/${end}.json`);
  await put(`${two}/mails.json`, { opened_at: iso(day(20)), closes_at: iso(day(50)), closed_at: iso(day(50)) });
  assert.deepEqual(await paused(), { test: "t2" });
  assert.equal((await answer("ana", null, day(40), { keep: true })).status, 201, "the clock was set back");
  assert.equal(await paused(), null);
  // a choice about a series of trainings does not say that the recordings can be used again
  for (const key of [...env.TAKES.objects.keys()].filter((one) => one.startsWith(`${place("ana")}/answers/`))) await env.TAKES.delete(key);
  await put("trainings/s3.json", { series: "s3", opened_at: iso(day(51)), starts_at: iso(day(65)) });
  await call("ana", "/api/trainings/s3", { choice: "out" }, day(52));
  assert.deepEqual(await paused(), { test: "t2" });
  // whoever still had time when the test ended is not paused
  await env.TAKES.delete(`${two}/mails.json`);
  await put(`${place("ana")}/mails.json`, { ...over, closed_at: iso(day(29)) });
  assert.equal(await paused(), null);
  assert.ok(await get(`${place("ana")}/mails.json`));
});

test("an answer does not end a pause, and its receipt says so; the choice to keep the recordings after a no does", async (t) => {
  const { env, put, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  // ana and bea were silent in another test, which closed on day 2
  for (const name of ["ana", "bea"]) {
    await put(`volunteers/${PEOPLE[name]}/model-tests/t0/mails.json`, { opened_at: iso(day(-28)), closes_at: iso(day(2)), closed_at: iso(day(2)) });
  }
  await outbox();
  for (const [name, said] of [["ana", "no"], ["bea", "yes"], ["cis", "no"]]) {
    await listen(name);
    assert.equal((await mine(name, day(3))).paused, name !== "cis");
    assert.equal((await answer(name, said, day(3))).status, 201);
    assert.equal((await mine(name, day(3))).paused, name !== "cis", "no answer changes it");
    const [{ text }] = await outbox();
    assert.equal(/We do not use your recordings at the moment, because you did not answer in time in another model test\./.test(text), name !== "cis", name);
    if (said === "no") assert.equal(/Another series of trainings may use them: we e-mail you|If you do not choose, we keep them/.test(text), name === "cis", name);
  }
  // ana's no, then her choice; bea takes her yes back, which changes nothing, and then chooses too
  assert.equal((await answer("ana", "no", day(4), { keep: true })).status, 201);
  assert.equal((await answer("bea", "taken_back", day(4))).status, 201);
  const mails = await outbox();
  const [ana, bea] = ["ana", "bea"].map((name) => mails.find((mail) => mail.to === address(name)));
  assert.equal((await mine("ana", day(5))).paused, false);
  assert.match(ana.text, /You chose to keep your recordings for later models\.\n.*Another series of trainings may use them: we e-mail you before each one/);
  assert.doesNotMatch(ana.text, /We do not use your recordings at the moment/);
  assert.equal((await mine("bea", day(5))).paused, true);
  assert.match(bea.text, /keep them for later models, which also tells us that we can use them again[^]*We do not use your recordings at the moment/);
  assert.equal((await answer("bea", "taken_back", day(5), { keep: true })).status, 201);
  assert.equal((await mine("bea", day(5))).paused, false);
  assert.doesNotMatch((await outbox())[0].text, /We do not use your recordings at the moment/);
});

test("the closing e-mail after a no does not promise a notice to someone whose recordings are paused by another test", async (t) => {
  const { env, put, invite, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await answer("ana", "no", day(1));
  await answer("bea", "no", day(1));
  await answer("cis", "no", day(1), { keep: true });
  for (const name of ["ana", "cis"]) {
    await put(`volunteers/${PEOPLE[name]}/model-tests/t0/mails.json`, { opened_at: iso(day(-28)), closes_at: iso(day(2)), closed_at: iso(day(2)) });
  }
  await outbox();
  assert.equal((await sendModelTestMails(env, day(29))).closed, 0, "also when everybody has said no: they can still change it");
  assert.equal((await sendModelTestMails(env, day(30))).closed, 3);
  const mails = await outbox();
  const [ana, bea, cis] = ["ana", "bea", "cis"].map((name) => mails.find((mail) => mail.to === address(name)).text);
  for (const text of [ana, cis]) {
    assert.match(text, /If we repeat the training of this model, we do not use them\.\nWe do not use your recordings at the moment, because you did not answer in time in another model test\./);
    assert.doesNotMatch(text, /Another series of trainings may use them|we keep them/);
  }
  assert.match(ana, /You can choose what happens to your recordings/);
  assert.match(cis, /You chose to keep your recordings for later models\./);
  assert.match(bea, /If you do not choose, we keep them\.[^]*Another series of trainings may use them/);
});

test("something damaged about one person: the others answer, take back and get their e-mails, and it never gives a yes", async (t) => {
  const { env, put, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  for (const name of Object.keys(PEOPLE)) {
    await listen(name);
    if (name !== "cis") await answer(name, "yes", day(1));
  }
  await outbox();
  const damaged = { mails: `${place("bea")}/mails.json`, heard: `${place("bea")}/heard.json`, consent: `volunteers/${PEOPLE.bea}/consent.json` };
  const whole = Object.fromEntries(await Promise.all(Object.entries(damaged).map(async ([what, key]) => [what, await get(key)])));
  for (const [what, key] of Object.entries(damaged)) {
    await env.TAKES.put(key, "{");
    assert.equal((await mine("ana")).answer, "yes", what);
    assert.equal((await listen("ana")).status, what === "consent" ? 503 : 200, `${what}: nobody hears it when it is unclear who may still be in it`);
    assert.equal((await answer("ana", "taken_back", day(1.2))).status, 201, what);
    if (what === "consent") await put(key, whole[what]); // or the yes would be refused
    assert.equal((await answer("ana", "yes", day(1.3))).status, 201, what);
    await put(key, whole[what]);
  }
  await outbox();
  // the daily step: cis is reminded, bea counts as unclear, the admins hear of it (server.js), and nothing closes
  await env.TAKES.put(damaged.mails, "{");
  for (const n of [14, 23]) {
    await assert.rejects(sendModelTestMails(env, day(n)), /what is stored about a volunteer in a model test cannot be read/);
    const mails = await outbox();
    assert.deepEqual(to(mails), n === 14 ? ["cis@example.org"] : ["admin@example.org", "cis@example.org"]);
    if (n === 23) assert.match(mails.find((mail) => mail.to === "admin@example.org").text, /1 volunteer has not answered/);
  }
  await answer("cis", "yes", day(24));
  await outbox();
  await assert.rejects(sendModelTestMails(env, day(31)), /cannot be read/);
  assert.deepEqual(await outbox(), []);
  assert.equal((await get(`${place("ana")}/mails.json`)).closed_at, undefined, "no yes, but no end either");
  assert.equal(await env.TAKES.objects.get(damaged.mails), "{", "and nothing is written over it");
  // a no closes it for the others all the same
  await answer("ana", "no", day(32));
  await outbox();
  await assert.rejects(sendModelTestMails(env, day(33)), /cannot be read/);
  assert.deepEqual(to(await outbox()), ["ana@example.org", "cis@example.org"]);
  // who may still be in it is unclear: nobody can listen, so the day does not count
  const other = await setup(t);
  await other.invite();
  await sendModelTestMails(other.env, START);
  await other.env.TAKES.put(damaged.consent, "{");
  await assert.rejects(sendModelTestMails(other.env, day(5)), /cannot be read/);
  assert.equal((await other.get(`${other.place("ana")}/mails.json`)).closes_at, iso(day(31)));
});

test("an own answer that cannot be read: a yes can still be taken back, also after the publication, and the admins hear of it", async (t) => {
  const { env, put, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  await put("model-tests/t1-published.json", { at: iso(day(31)) });
  await outbox();
  const [key] = [...env.TAKES.objects.keys()].filter((one) => one.startsWith(`${place("ana")}/answers/`));
  await env.TAKES.put(key, "{");
  const shown = await mine("ana", day(40));
  assert.deepEqual([shown.unclear, shown.answer, shown.can.take_back], [true, null, true]);
  assert.equal((await answer("ana", "taken_back", day(40))).status, 201);
  const mails = await outbox();
  assert.deepEqual(to(mails), ["admin@example.org", "ana@example.org"]);
  assert.match(mails.find((mail) => mail.to === "admin@example.org").text, /by 13 March 2027/);
  assert.ok(await get(`${place("ana")}/mails.json`));
});

test("whoever answered before the first e-mail hears the outcome too", async (t) => {
  const { env, put, invite, listen, answer, outbox } = await setup(t);
  await invite();
  await listen("ana", "Aiya", day(0.2));
  assert.equal((await answer("ana", "yes", day(0.2))).status, 201);
  await answer("bea", "no", day(0.2));
  await outbox();
  await put("model-tests/t1-closed.json", { at: iso(day(1)) });
  await sendModelTestMails(env, day(1.5));
  const mails = await outbox();
  assert.deepEqual(to(mails), ["ana@example.org", "bea@example.org"], "cis was never asked and hears nothing");
  assert.match(mails[0].text, /the one we asked you about on 3 January 2027/);
  await sendModelTestMails(env, day(2.5));
  assert.deepEqual(await outbox(), []);
});

test("the month of a published model runs from the day the yes was taken back, not from a later choice", async (t) => {
  const { env, put, invite, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  await put("model-tests/t1-published.json", { at: iso(day(31)) });
  await outbox();
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "admin@example.org" ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  await answer("ana", "taken_back", day(40));
  await answer("ana", "taken_back", day(45), { keep: true });
  await outbox();
  env.sendMail = sendMail;
  await sendModelTestMails(env, day(46));
  assert.match((await outbox())[0].text, /Stop offering this model by 13 March 2027/);
});

test("the note about the silent ones counts only who has had 20 days", async (t) => {
  const { env, invite, outbox } = await setup(t);
  await invite();
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "bea@example.org" ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  await assert.rejects(sendModelTestMails(env, START));
  env.sendMail = sendMail;
  await sendModelTestMails(env, day(15));
  await outbox();
  await sendModelTestMails(env, day(20));
  assert.match((await outbox()).find((mail) => mail.to === "admin@example.org").text, /2 volunteers have not answered after 20 days/);
  await sendModelTestMails(env, day(23));
  await outbox();
  await sendModelTestMails(env, day(35));
  const mails = await outbox();
  assert.deepEqual(to(mails), ["admin@example.org", "bea@example.org"], "bea was asked later: the test goes on for her");
  assert.match(mails.find((mail) => mail.to === "admin@example.org").text, /3 volunteers have not answered after 20 days/);
});

test("the note about the silent ones that did not leave in time is not sent any more: no reminder follows it", async (t) => {
  const { env, invite, outbox } = await setup(t);
  await invite();
  const { sendMail } = env;
  const failFor = (who) => { env.sendMail = async (mail) => (mail.to === who ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail)); };
  failFor("bea@example.org");
  await assert.rejects(sendModelTestMails(env, START));
  failFor("admin@example.org");
  await sendModelTestMails(env, day(14)); // bea is asked
  for (const n of [20, 23]) await assert.rejects(sendModelTestMails(env, day(n)), { code: "EDOWN" });
  env.sendMail = sendMail;
  await outbox();
  await sendModelTestMails(env, day(30));
  assert.deepEqual((await outbox()).filter((mail) => mail.to === "admin@example.org"), [], "the time of ana and cis is over");
  await sendModelTestMails(env, day(34));
  assert.match((await outbox()).find((mail) => mail.to === "admin@example.org").text, /3 volunteers have not answered/, "all are counted when bea is due");
});

test("a gone account or an ended invitation ends the test for all, also in the middle of a reading", async (t) => {
  const { env, service, put, get, place, invite, listen, answer, outbox } = await setup(t, { faults: { delay: 60 } });
  await invite();
  await sendModelTestMails(env, START);
  await outbox();
  const reading = listen("ana");
  while (!service.requests) await new Promise((resolve) => { setTimeout(resolve, 2); });
  // bea deletes her account
  await put(`erasures/${PEOPLE.bea}.json`, { volunteer: PEOPLE.bea, erased_at: iso(day(1)), reason: "withdrawn" });
  const refused = await reading;
  assert.equal(refused.status, 409);
  assert.doesNotMatch((await refused.json()).error, /account|deleted|someone/);
  assert.equal(await get(`${place("ana")}/heard.json`), null);
  assert.equal((await listen("bea")).status, 404, "nor for her own old session");
  assert.equal((await answer("bea", "no", day(1))).status, 404);
  await env.TAKES.delete([...env.TAKES.objects.keys()].filter((key) => key.startsWith(`volunteers/${PEOPLE.bea}/`)));
  await sendModelTestMails(env, day(2));
  assert.deepEqual(to(await outbox()), ["ana@example.org", "cis@example.org"]);
  assert.ok(![...env.TAKES.objects.keys()].some((key) => key.startsWith(`volunteers/${PEOPLE.bea}/`)), "nothing is written under a deleted account");

  const other = await setup(t);
  await other.invite();
  await sendModelTestMails(other.env, START);
  await other.outbox();
  await other.put(`volunteers/${PEOPLE.cis}/ended.json`, { ended_at: iso(day(1)) });
  assert.equal((await other.listen("ana")).status, 409);
  await sendModelTestMails(other.env, day(2));
  assert.deepEqual(to(await other.outbox()), ["ana@example.org", "bea@example.org"], "cis was told when the invitation ended");
  // invited again: the test stays over
  await other.env.TAKES.delete(`volunteers/${PEOPLE.cis}/ended.json`);
  assert.equal((await other.listen("cis")).status, 409);
});

test("a published model: everyone is told, and a yes taken back tells the admins the last day", async (t) => {
  const { env, put, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  for (const name of Object.keys(PEOPLE)) {
    await listen(name);
    await answer(name, "yes", day(1));
  }
  await put("model-tests/t1-published.json", { at: iso(day(31)) });
  await outbox();
  assert.equal((await sendModelTestMails(env, day(32))).published, 3);
  const news = await outbox();
  assert.deepEqual(to(news), everybody);
  assert.match(news[0].text, /was published on 4 February 2027[^]*HOW TO TAKE BACK YOUR YES/);
  assert.equal((await listen("ana")).status, 409);
  assert.equal((await mine("ana", day(40))).can.take_back, true);
  assert.equal((await answer("ana", "no", day(40))).status, 201, "a no is a yes taken back now");
  assert.equal((await mine("ana", day(40))).answer, "taken_back");
  const atOnce = await outbox();
  assert.deepEqual(to(atOnce), ["admin@example.org", "ana@example.org"], "the receipt, and the admins at once");
  assert.match(atOnce.find((mail) => mail.to === "ana@example.org").text, /This model was already published\. We stop offering it within one month/);
  // the mail server refuses the admins' e-mail for bea: the daily step sends it
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "admin@example.org" ? Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })) : sendMail(mail));
  // someone who cannot sign in any more writes to us, and the admin does it (admin.js)
  await put(`volunteers/${PEOPLE.bea}/ended.json`, { ended_at: iso(day(35)) });
  assert.equal((await recordAnswer(env, { volunteer: PEOPLE.bea, email: "bea@example.org" }, "t1", { answer: "taken_back" }, day(40))).isNew, true);
  assert.deepEqual(to(await outbox()), ["bea@example.org"]);
  env.sendMail = sendMail;
  for (const n of [41, 42]) await sendModelTestMails(env, day(n));
  const later = await outbox();
  assert.deepEqual(to(later), ["admin@example.org"], "each is told once");
  const notices = [...later, ...atOnce.filter((mail) => mail.to === "admin@example.org")];
  for (const { text } of notices) {
    assert.match(text, /Stop offering this model by 13 March 2027/);
    assert.doesNotMatch(text, /ana|a1a1|bea/);
  }
});

test("answers and listening need a consent that stands, not the current terms", async (t) => {
  const { env, put, get, invite, mine, listen } = await setup(t);
  await invite();
  const key = `volunteers/${PEOPLE.ana}/consent.json`;
  await put(key, { ...(await get(key)), consent_version: "2026-12-31", licence: "of old" });
  assert.equal((await listen("ana")).status, 200);
  await env.TAKES.delete(key);
  assert.equal(await mine("ana"), undefined);
  assert.equal((await listen("ana")).status, 404);
});

test("a record of the tool that is missing something: nobody listens, nobody is asked, the admins hear of it", async (t) => {
  const { env, invite, mine, listen, outbox } = await setup(t);
  for (const over of [{ model_sha256: "A".repeat(64) }, { volunteers: null }, { results: undefined }, { results: {} }, { opened_at: null }, { test: "t2" },
    { results: { ...RESULTS, imitation: { ...RESULTS.imitation, passed: false } } }]) {
    await invite(over);
    assert.notEqual((await listen("ana")).status, 200, JSON.stringify(over));
    assert.equal((await mine("ana")).can.listen, false);
    await assert.rejects(sendModelTestMails(env, START), (err) => /not complete/.test(err.code));
  }
  await env.TAKES.delete("model-tests/t1.json");
  assert.equal((await listen("ana")).status, 404, "the tool writes this record last: without it the test is not open");
  assert.equal(await mine("ana"), undefined);
  assert.deepEqual(await outbox(), []);
});

test("the requests under /api/model-tests: whatever else is asked is refused", async (t) => {
  const { call, invite } = await setup(t);
  await invite();
  assert.equal((await call("ana", "/api/model-tests", {})).status, 405);
  assert.equal((await call("ana", "/api/model-tests/t1/read")).status, 405);
  for (const path of ["/t1", "/t1/people", "/t2/answer", "/t1-published/answer", "/..%2Ft1/answer"]) {
    assert.equal((await call("ana", `/api/model-tests${path}`, { answer: "no" })).status, 404, path);
  }
  assert.equal(isReading("/api/model-tests/t1/read"), true);
  assert.equal(isReading("/api/model-tests/t1/answer"), false);
});

// ---- The notice before a series of trainings ----

const training = { series: "s1", opened_at: iso(START), starts_at: iso(day(14)) };
const shownTo = (call) => async (name, now) => (await (await call(name, "/api/trainings", undefined, now)).json()).trainings;

test("the notice: one e-mail, no reminder, and nothing to do; whoever wants to leaves, and can undo it before the start", async (t) => {
  const { env, put, get, call, outbox } = await setup(t, { voice: false });
  const shown = shownTo(call);
  await put("trainings/s1.json", training);
  assert.deepEqual(await shown("ana", day(0)), [], "nothing before the notice");
  assert.deepEqual(await sendTrainingMails(env, START), { notified: 3 });
  const sent = await outbox();
  assert.deepEqual(to(sent), everybody);
  assert.match(sent[0].text, /^This is a notice\. You do not have to do anything\.\nWe have planned a new series of trainings\. It starts on 18 January 2027 at 06:00 UTC at the earliest/);
  assert.match(sent[0].text, /"Leave me out this time": https:\/\/voices\.pacheco\.lu\/#next-training/);
  assert.doesNotMatch(sent[0].text, /terms have changed|yes or no before|may we|\?|consent|answer/i, "it asks for nothing");
  assert.deepEqual(await get(`volunteers/${PEOPLE.ana}/trainings/s1/mails.json`), { notified_at: iso(START) });
  for (let n = 0; n <= 15; n++) assert.deepEqual(await sendTrainingMails(env, day(n)), { notified: 0 });
  assert.deepEqual(await outbox(), []);

  assert.deepEqual(await shown("ana", day(1)), [{ series: "s1", starts_at: training.starts_at, started: false, left_out: false, chosen_at: null, paused: false,
    can: { leave: true, undo: false } }]);
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "in" }, day(1))).status, 200, "nobody has to say so");
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "out" }, day(1))).status, 201);
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "out" }, day(1))).status, 200, "a second click");
  assert.deepEqual((await shown("ana", day(2)))[0].can, { leave: false, undo: true });
  const undone = await call("ana", "/api/trainings/s1", { choice: "in" }, day(3));
  assert.deepEqual([undone.status, (await undone.json()).left_out], [201, false]);
  const receipts = await outbox();
  assert.deepEqual(to(receipts), ["ana@example.org", "ana@example.org"], "one for each choice");
  assert.match(receipts[0].text, /you left your recordings out of a series of trainings[^]*You can undo this before 18 January 2027 at 06:00 UTC/);
  assert.match(receipts[1].text, /you undid your choice[^]*You can leave your recordings out again at any time/);

  const { trainings: [kept] } = await answersKept(env, PEOPLE.ana);
  assert.deepEqual(kept.choices.map((one) => one.choice), ["out", "in"], "both stay stored");
  assert.ok(kept.choices.every((one) => one.wording.told.length && one.wording.choice && one.at));
  // the clock was set back: the newest choice is still the newest
  await call("ana", "/api/trainings/s1", { choice: "out" }, day(1));
  assert.equal((await shown("ana", day(4)))[0].left_out, true);
});

test("the notice: leaving is possible at any time, also after the start, but then it is not undone; it counts for one series", async (t) => {
  const { env, put, call, outbox } = await setup(t, { voice: false });
  const shown = shownTo(call);
  await put("trainings/s1.json", training);
  await sendTrainingMails(env, START);
  await outbox();
  // nothing may stand in the way: not the recordings, not the terms
  await env.TAKES.delete(`accepted/${PEOPLE.ana}/r1234567`);
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "out" }, day(40))).status, 201);
  const [receipt] = await outbox();
  assert.doesNotMatch(receipt.text, /undo this|undefined|null|Invalid/);
  assert.deepEqual((await shown("ana", day(41)))[0].can, { leave: false, undo: false });
  const late = await call("ana", "/api/trainings/s1", { choice: "in" }, day(41));
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /can no longer undo this\. Before the next series we e-mail you again/);
  // an "in" from after the start (nothing writes one) does not count, and a choice that cannot be read is an "out"
  await put(`volunteers/${PEOPLE.bea}/trainings/s1/a.json`, { choice: "out", at: iso(day(2)) });
  await put(`volunteers/${PEOPLE.bea}/trainings/s1/b.json`, { choice: "in", at: iso(day(14)) });
  assert.equal((await shown("bea", day(20)))[0].left_out, true);
  await env.TAKES.put(`volunteers/${PEOPLE.cis}/trainings/s1/x.json`, "{");
  assert.deepEqual([(await shown("cis", day(2)))[0].left_out, (await shown("cis", day(2)))[0].can.undo], [true, false]);
  assert.match((await (await call("cis", "/api/trainings/s1", { choice: "in" }, day(2))).json()).error, /Please write to us/);
  // the next series: a new notice, and nobody is left out of it
  await put(`accepted/${PEOPLE.ana}/r1234567`, "");
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(50)), starts_at: iso(day(64)) });
  await assert.rejects(sendTrainingMails(env, day(50)), SyntaxError, "what cis chose cannot be read: the admins hear of it");
  assert.deepEqual(to(await outbox()), ["ana@example.org", "bea@example.org"]);
  assert.deepEqual((await shown("ana", day(51))).map((one) => [one.series, one.left_out]), [["s2", false]], "the series before is over");
  const stale = await call("bea", "/api/trainings/s1", { choice: "out" }, day(51)); // a page that was open since before
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /is over, because we planned a newer one\. This choice would not count for the newer one/);
});

test("only the series that was announced last counts: no notice and no page for one that was replaced before it began", async (t) => {
  const { env, put, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  await sendTrainingMails(env, START);
  await call("ana", "/api/trainings/s1", { choice: "out" }, day(1));
  await outbox();
  // both could still start, and the names do not say which is newer
  await put("trainings/a2.json", { series: "a2", opened_at: iso(day(3)), starts_at: iso(day(17)) });
  await put("trainings/s9.json", { series: "s9", opened_at: iso(day(30)), starts_at: iso(day(44)) }); // not announced yet
  await put(`accepted/${PEOPLE.cis}/r1234567`, "");
  assert.deepEqual(await sendTrainingMails(env, day(3)), { notified: 3 });
  const mails = await outbox();
  assert.deepEqual(to(mails), everybody, "ana too: she left the one before only");
  assert.match(mails[0].text, /starts on 21 January 2027[^]*There is only one series at a time: a new one ends the one before\./);
  for (const name of Object.keys(PEOPLE)) {
    assert.deepEqual((await shownTo(call)(name, day(4))).map((one) => [one.series, one.left_out, one.can.leave]), [["a2", false, true]]);
  }
  assert.deepEqual(await sendTrainingMails(env, day(4)), { notified: 0 });

  // as the tool leaves it: the first one says that it ended, and does not come back when the record of the second one is
  // lost, or cannot be read for a moment
  await put("trainings/s1.json", { ...training, ended_at: iso(day(3)) });
  const { get } = env.TAKES;
  env.TAKES.get = (key) => (key === "trainings/a2.json" ? Promise.reject(new Error("storage: 503")) : get.call(env.TAKES, key));
  await put(`accepted/${PEOPLE.ana}/r7654321`, "");
  await assert.rejects(sendTrainingMails(env, day(4)), (err) => /\(a2\).*Delete nothing yet: this is tried again tomorrow/.test(err.code));
  env.TAKES.get = get;
  await env.TAKES.delete("trainings/a2.json");
  assert.deepEqual(await sendTrainingMails(env, day(4)), { notified: 0 });
  assert.deepEqual(await outbox(), []);
  assert.deepEqual(await shownTo(call)("ana", day(5)), []);
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "out" }, day(5))).status, 409);
});

test("the notice: nobody gets it in the last 7 days, and then it is not shown either", async (t) => {
  const { env, put, get, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  for (const name of ["ana", "bea"]) await env.TAKES.delete(`accepted/${PEOPLE[name]}/r1234567`);
  await sendTrainingMails(env, START);
  await put(`accepted/${PEOPLE.bea}/r1234567`, "");
  await sendTrainingMails(env, day(7));
  assert.deepEqual(to(await outbox()), ["bea@example.org", "cis@example.org"], "bea with 7 days left");
  await put(`accepted/${PEOPLE.ana}/r1234567`, "");
  for (const n of [7.1, 8, 13.9, 15]) assert.deepEqual(await sendTrainingMails(env, day(n)), { notified: 0 });
  assert.equal(await get(`volunteers/${PEOPLE.ana}/trainings/s1/mails.json`), null);
  assert.deepEqual(await shownTo(call)("ana", day(10)), []);
});

test("the notice: only for whoever has accepted recordings, can sign in, is not paused and has not left already", async (t) => {
  const { env, put, get, call, outbox } = await setup(t, { voice: false });
  const shown = shownTo(call);
  await put("trainings/s1.json", training);
  const silent = { opened_at: iso(day(-40)), closes_at: iso(day(-10)), closed_at: iso(day(-10)) };
  await put(`volunteers/${PEOPLE.ana}/model-tests/t0/mails.json`, silent);
  await put(`volunteers/${PEOPLE.bea}/ended.json`, { ended_at: iso(day(-1)) });
  await changeInvite(env, "cis@example.org", false);
  assert.deepEqual(await sendTrainingMails(env, START), { notified: 0 });
  assert.deepEqual(await outbox(), []);

  // ana says that we can use them again: she gets it at the next daily step
  assert.equal((await call("ana", "/api/model-tests/t0/answer", { answer: null, keep: true }, day(1))).status, 201);
  // cis is invited again, under terms from before step 1 and step 2 were split
  await changeInvite(env, "cis@example.org", true);
  const key = `volunteers/${PEOPLE.cis}/consent.json`;
  await put(key, { ...(await get(key)), consent_version: "2026-12-21", accepted: { open_model: true } });
  await outbox();
  await sendTrainingMails(env, day(1));
  const mails = await outbox();
  assert.deepEqual(to(mails), ["ana@example.org", "cis@example.org"]);
  assert.match(mails.find((mail) => mail.to === "cis@example.org").text, /The terms have changed since you accepted them\. We can use your recordings only if/);
  // paused after the notice: the page does not say that they may be used, and an "out" is undone only after the pause
  await call("ana", "/api/trainings/s1", { choice: "out" }, day(2));
  await put(`volunteers/${PEOPLE.ana}/model-tests/t9/mails.json`, { ...silent, closes_at: iso(day(3)), closed_at: iso(day(3)) });
  assert.deepEqual([(await shown("ana", day(4)))[0].paused, (await shown("ana", day(4)))[0].can.undo], [true, false]);
  assert.match((await (await call("ana", "/api/trainings/s1", { choice: "in" }, day(4))).json()).error, /First say that we can use them again/);

  // what was chosen before the account was deleted does not count for someone who came back
  await call("cis", "/api/trainings/s1", { choice: "out" }, day(2));
  await put(`erasures/${PEOPLE.cis}.json`, { volunteer: PEOPLE.cis, erased_at: iso(day(3)), reason: "withdrawn" });
  assert.equal((await call("cis", "/api/trainings/s1", { choice: "out" }, day(4))).status, 403);
  await put(key, { ...(await get(key)), accepted_at: iso(day(4)) });
  await outbox();
  await sendTrainingMails(env, day(5));
  assert.deepEqual(to(await outbox()), ["cis@example.org"], "a new notice");
  assert.equal((await shown("cis", day(5)))[0].left_out, false);
  await env.TAKES.put(`volunteers/${PEOPLE.cis}/trainings/s1/x.json`, "{");
  assert.equal((await shown("cis", day(5)))[0].left_out, true, "a choice that cannot be read counts as an \"out\"");
  await env.TAKES.delete(`volunteers/${PEOPLE.cis}/trainings/s1/x.json`);
  // whoever wrote to us before the notice has left already
  await env.TAKES.delete(`volunteers/${PEOPLE.bea}/ended.json`);
  const left = await call("bea", "/api/trainings/s1", { choice: "out" }, day(5));
  assert.deepEqual([left.status, (await left.json()).can.undo], [201, false], "without a notice there is no way back in");
  await outbox();
  assert.deepEqual(await sendTrainingMails(env, day(6)), { notified: 0 });
});

test("the next training is not shown once it is over for someone: a published model, a no, or silence", async (t) => {
  const { env, put, call, invite, listen, answer } = await setup(t);
  const shown = async (name, n) => (await shownTo(call)(name, day(n))).length;
  await put("trainings/s1.json", { series: "s1", opened_at: iso(day(-30)), starts_at: iso(day(-16)) });
  for (const name of Object.keys(PEOPLE)) await put(`volunteers/${PEOPLE[name]}/trainings/s1/mails.json`, { notified_at: iso(day(-30)) });
  await invite();
  await sendModelTestMails(env, START);
  assert.equal(await shown("ana", 1), 1);
  await listen("ana");
  await answer("ana", "yes", day(1));
  assert.equal(await shown("ana", 2), 1, "a training that repeats it may use them");
  await answer("bea", "no", day(1.5));
  assert.equal(await shown("bea", 2), 0);
  await put(`volunteers/${PEOPLE.cis}/model-tests/t1/mails.json`, { opened_at: iso(START), closes_at: iso(day(30)), closed_at: iso(day(30)) });
  assert.equal(await shown("cis", 31), 0);
  await put("model-tests/t1-published.json", { at: iso(day(31)) });
  assert.equal(await shown("ana", 32), 0);
});

test("the notice: a record that is unclear or cannot be read holds back nobody from the other series; other requests are refused", async (t) => {
  const { env, put, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  for (const damaged of ["{", JSON.stringify({ ...training, series: "s0", starts_at: undefined })]) {
    await env.TAKES.put("trainings/s0.json", damaged);
    await assert.rejects(sendTrainingMails(env, START), (err) => /not complete or cannot be read \(s0\)/.test(err.code));
  }
  assert.deepEqual(to(await outbox()), everybody);
  assert.equal((await shownTo(call)("ana", day(1))).length, 1);
  assert.equal((await call("ana", "/api/trainings/s0", { choice: "out" })).status, 404);
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "out" }, day(-1))).status, 404, "not announced yet");
  for (const form of [{}, { choice: "no" }, { choice: true }, { choice: ["out"] }, { answer: "out" }]) assert.equal((await call("ana", "/api/trainings/s1", form)).status, 400);
  assert.equal((await call("ana", "/api/trainings/s1")).status, 405);
  assert.equal((await call("ana", "/api/trainings/s1/x", { choice: "out" })).status, 404);
});

test("the texts: whole sentences with their values, and links the page knows", async (t) => {
  const { env, put, call, invite, outbox } = await setup(t);
  await invite();
  await put("trainings/s1.json", training);
  await sendTrainingMails(env, START);
  await sendModelTestMails(env, START);
  for (const mail of await outbox()) {
    assert.doesNotMatch(mail.text, /undefined|null|NaN|Invalid|\]\(|\bround\b/);
    assert.doesNotMatch(mail.subject, /model|train|consent/i, "the mail provider keeps subjects");
    assert.match(mail.text, /write to privacy@pacheco\.lu/);
  }
  assert.deepEqual(PAGES, { trainings: "#next-training", tests: "#model-test" });
  const { wording, max_text: most, voice_not_available: missing } = await (await call("ana", "/api/model-tests")).json();
  assert.ok(wording.told.some((line) => line.includes(`${site.model_test_days} days`)));
  assert.deepEqual(Object.keys(wording.answers), ["yes", "no", "taken_back"]);
  assert.equal(most, 100);
  assert.match(missing, /The test voice is not available at the moment/);
  assert.ok(voiceOf(env));
});

test("the closing e-mail says that recordings are unused only while they are", () => {
  const silent = { askedAt: "2027-01-01T00:00:00Z", said: "silent", keep: false };
  const waiting = testClosedMail("ana@example.org", { ...silent, paused: true }).text;
  assert.match(waiting, /We do not use your recordings at the moment\./);
  // they chose to keep their recordings in another test before this e-mail left
  const again = testClosedMail("ana@example.org", { ...silent, paused: false }).text;
  assert.match(again, /You told us that we can use your recordings again\./);
  assert.doesNotMatch(again, /We do not use your recordings at the moment|we warn you by e-mail/);
});

// ---- The languages (src/languages.js) ----

// Runs a test once for each language that is offered.
const inEach = async (t, fn) => {
  for (const language of OFFERED) await t.test(language, (sub) => fn(sub, language));
};

test("the pages get their words in the language they ask for, and in English for one that is not offered", async (t) => {
  const { call } = await setup(t, { voice: false });
  const wordingOf = async (path) => (await (await call("ana", path)).json());
  for (const [query, language] of [["", "en"], ["?language=xx", "en"], ...OFFERED.map((one) => [`?language=${one}`, one])]) {
    const { told, none } = trainingWording(language);
    assert.deepEqual((await wordingOf(`/api/trainings${query}`)).wording, { told, none }, query);
    const { wording, voice_not_available: missing } = await wordingOf(`/api/model-tests${query}`);
    assert.deepEqual(wording, { ...testWording(language), id: wordingId(testWording(language)) }, query);
    assert.equal(missing, textsIn(language).of((await wordingOf("/api/model-tests")).voice_not_available), query);
  }
});

test("an answer is stored in the language of the page that sent it, and so is its receipt", (t) => inEach(t, async (sub, language) => {
  const { env, call, put, invite, answer, listen, outbox } = await setup(sub);
  await invite();
  await put(`volunteers/${PEOPLE.ana}/seen.json`, { month: "2027-01", language: "xx" }); // the page counts, not the account
  await listen("ana");
  const wording = testWording(language);
  assert.equal((await answer("ana", "yes", day(1), { language })).status, 201);
  assert.equal((await answer("ana", "taken_back", day(2), { language, keep: true })).status, 201);
  const [{ answers: [yes, back] }] = (await answersKept(env, PEOPLE.ana)).model_tests;
  assert.deepEqual([yes.language, yes.wording], [language, { told: wording.told, answer: wording.answers.yes }]);
  assert.deepEqual([back.language, back.wording], [language, { told: wording.told, answer: wording.answers.taken_back, keep: wording.keep }]);
  assert.deepEqual(await outbox(), [testReceipt(address("ana"), yes), testReceipt(address("ana"), back, { canChange: true })]);

  // silent in a test, and then "use my recordings again"
  await put(`volunteers/${PEOPLE.bea}/model-tests/t0/mails.json`, { opened_at: iso(day(-40)), closes_at: iso(day(-10)), closed_at: iso(day(-9)) });
  await put(`volunteers/${PEOPLE.bea}/model-tests/t0/invited.json`, { test: "t0", series: "s0", model_sha256: MODEL, opened_at: iso(day(-41)) });
  assert.equal((await call("bea", "/api/model-tests/t0/answer", { answer: null, keep: true, language })).status, 201);
  const [again] = (await answersKept(env, PEOPLE.bea)).model_tests.find((one) => one.test === "t0").answers;
  assert.deepEqual([again.language, again.wording], [language, { told: wording.paused, answer: wording.unanswered, keep: wording.useAgain }]);
  assert.deepEqual(await outbox(), [useAgainReceipt(address("bea"), again)]);
}));

test("a page that was open while a release corrected the words cannot store a yes under the new ones; a no and a yes taken back never wait", async (t) => {
  const { env, call, put, invite, answer, listen } = await setup(t);
  await invite();
  await listen("ana");
  const old = { language: "en", wording_id: wordingId({ told: ["the words of an earlier release"] }) };
  const refused = await answer("ana", "yes", day(1), old);
  assert.deepEqual([refused.status, (await refused.json()).error], [409, "This page is out of date. Reload it, then try again."]);
  assert.equal((await answersKept(env, PEOPLE.ana)).model_tests[0].answers.length, 0);
  assert.equal((await answer("ana", "yes", day(1), { language: "en", wording_id: wordingId(testWording("en")) })).status, 201);
  assert.equal((await answer("ana", "taken_back", day(2), old)).status, 201);
  assert.equal((await answer("bea", "no", day(2), old)).status, 201);
  await put(`volunteers/${PEOPLE.cis}/model-tests/t0/mails.json`, { opened_at: iso(day(-40)), closes_at: iso(day(-10)), closed_at: iso(day(-9)) });
  await put(`volunteers/${PEOPLE.cis}/model-tests/t0/invited.json`, { test: "t0", series: "s0", model_sha256: MODEL, opened_at: iso(day(-41)) });
  assert.equal((await call("cis", "/api/model-tests/t0/answer", { answer: null, keep: true, ...old })).status, 409);
});

test("a choice about a series is stored in the language of the page that sent it, and so is its receipt", (t) => inEach(t, async (sub, language) => {
  const { env, call, put, outbox } = await setup(sub, { voice: false });
  await put("trainings/s1.json", training);
  await sendTrainingMails(env, START);
  await outbox();
  const { told, choices } = trainingWording(language);
  for (const choice of ["out", "in"]) assert.equal((await call("ana", "/api/trainings/s1", { choice, language })).status, 201);
  const [{ choices: kept }] = (await answersKept(env, PEOPLE.ana)).trainings;
  assert.deepEqual(kept.map((one) => [one.choice, one.language, one.wording]),
    ["out", "in"].map((choice) => [choice, language, { told, choice: choices[choice] }]));
  assert.deepEqual(await outbox(), [trainingReceipt(address("ana"), kept[0], { undoUntil: training.starts_at }), trainingReceipt(address("ana"), kept[1])]);
}));

test("a page that sends no language is in English; one that is not offered is refused, and nothing is stored", async (t) => {
  const { env, call, put, invite, answer, outbox } = await setup(t, { voice: false });
  await invite();
  await put("trainings/s1.json", training);
  for (const language of ["xx", "", null, 5, ["en"], "toString"]) {
    for (const [path, form] of [["/api/trainings/s1", { choice: "out" }], ["/api/model-tests/t1/answer", { answer: "no" }],
      ["/api/model-tests/t1/answer", { answer: null, keep: true }]]) {
      const refused = await call("ana", path, { ...form, language });
      assert.equal(refused.status, 409, `${path} ${JSON.stringify(language)}`);
      assert.deepEqual(await refused.json(), { error: "This page is out of date. Reload it, then try again." });
    }
  }
  const { trainings, model_tests: [{ answers }] } = await answersKept(env, PEOPLE.ana);
  assert.deepEqual([trainings, answers, await outbox()], [[], [], []]);
  assert.equal((await answer("ana", "no", day(1))).status, 201);
  assert.equal((await call("ana", "/api/trainings/s1", { choice: "out" })).status, 201);
  const kept = await answersKept(env, PEOPLE.ana);
  assert.deepEqual([kept.trainings[0].choices[0].language, kept.model_tests[0].answers[0].language], ["en", "en"]);
});

test("the daily e-mails are in the language kept with the account, else in that of the consent, else in English", (t) => inEach(t, async (sub, language) => {
  const { env, get, put, place, invite, outbox } = await setup(sub);
  const consentOf = (name) => `volunteers/${PEOPLE[name]}/consent.json`;
  await put(`volunteers/${PEOPLE.ana}/seen.json`, { month: "2027-01", language });
  await put(consentOf("bea"), { ...await get(consentOf("bea")), language });
  await put(`volunteers/${PEOPLE.cis}/seen.json`, { month: "2027-01", language: "xx" });
  const languages = { ana: language, bea: language, cis: "en" };
  const expected = (mailFor) => Object.keys(PEOPLE).map((name) => mailFor(address(name), languages[name]));
  const sent = async () => (await outbox()).filter((mail) => mail.to !== env.ADMINS).sort((a, b) => (a.to < b.to ? -1 : 1));

  await put("trainings/s1.json", training);
  await sendTrainingMails(env, START);
  assert.deepEqual(await sent(), expected((who, its) => trainingNotice(who, { startsAt: training.starts_at, language: its })));
  await invite();
  await sendModelTestMails(env, START);
  assert.deepEqual(await sent(), expected((who, its) => testOpenMail(who, { closesAt: iso(day(30)), language: its })));
  for (const n of [14, 23]) {
    await sendModelTestMails(env, day(n));
    assert.deepEqual(await sent(), expected((who, its) => testReminderMail(who, { closesAt: iso(day(30)), language: its })));
  }
  await sendModelTestMails(env, day(30));
  assert.deepEqual(await sent(), expected((who, its) => testClosedMail(who, { askedAt: iso(START), said: "silent", keep: false, paused: true, language: its })));

  // another test, whose model was published
  for (const name of Object.keys(PEOPLE)) {
    const own = place(name).replace(/t1$/, "t2");
    await put(`${own}/invited.json`, { test: "t2", series: "s1", model_sha256: MODEL, opened_at: iso(day(31)) });
    await put(`${own}/mails.json`, { opened_at: iso(day(31)), reminders: [], closes_at: iso(day(61)) });
    await put(`${own}/answers/x.json`, { answer: "yes", at: iso(day(32)), model_sha256: MODEL });
  }
  await put("model-tests/t2.json", { test: "t2", series: "s1", model_sha256: MODEL, opened_at: iso(day(31)), volunteers: 3, seconds: 9, results: RESULTS });
  await put("model-tests/t2-published.json", { at: iso(day(62)) });
  await sendModelTestMails(env, day(62));
  assert.deepEqual(await sent(), expected((who, its) => testPublishedMail(who, { askedAt: iso(day(31)), publishedAt: iso(day(62)), language: its })));
}));
