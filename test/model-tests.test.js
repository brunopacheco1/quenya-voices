// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// "Include me" (src/trainings.js) and step 2 of the consent (src/model-tests.js), with a storage in memory and a
// service that answers with a tone. What the tool writes is written here by hand.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { tieAddress } from "../src/addresses.js";
import { idle, oneAtATime } from "../src/background.js";
import { changeInvite } from "../src/invites.js";
import { PAGES } from "../src/model-test-mails.js";
import { answersKept, handleModelTests, isReading, recordAnswer, sendModelTestMails, verdict } from "../src/model-tests.js";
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
    const run = path.startsWith("/api/trainings")
      ? () => handleTrainings(request, env, who, path.slice("/api/trainings".length), now)
      : () => handleModelTests(request, env, who, path.slice("/api/model-tests".length), now);
    return json === undefined || isReading(path) ? run() : oneAtATime(`volunteer:${who.volunteer}`, run);
  };
  const place = (name) => `volunteers/${PEOPLE[name]}/model-tests/t1`;
  const invite = async (over = {}) => {
    for (const name of Object.keys(PEOPLE)) {
      await put(`${place(name)}/invited.json`, { test: "t1", series: "s1", model_sha256: MODEL, opened_at: iso(day(-1)) });
    }
    await put("model-tests/t1.json", {
      test: "t1", series: "s1", model_sha256: MODEL, opened_at: iso(day(-1)), volunteers: 3, seconds: 4000, results: { release_test: { verdict: "pass" } }, ...over,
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
    assert.doesNotMatch(mail.text, /someone|anyone|one of|said no|did not answer|ana|bea|cis|Credit|a1a1|volunteer/i, "neutral: no reason, no names");
  }
  const [forAna, , forCis] = ["ana", "bea", "cis"].map((name) => sent[30].find((mail) => mail.to === address(name)).text);
  assert.match(forAna, /Nothing changes for your recordings/);
  assert.match(forCis, /You can choose what happens to your recordings/);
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
  assert.deepEqual(before.can, { listen: true, yes: false, no: true, take_back: false, keep: false });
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
  assert.deepEqual((await said.json()).can, { listen: true, yes: false, no: false, take_back: true, keep: false });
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
  // the mail server fails for everybody but ana
  const { sendMail } = env;
  env.sendMail = async (mail) => (mail.to === "ana@example.org" ? sendMail(mail) : Promise.reject(Object.assign(new Error("x"), { code: "EDOWN" })));
  await assert.rejects(sendModelTestMails(env, day(2)), { code: "EDOWN" });
  assert.deepEqual(to(await outbox()), ["ana@example.org"]);
  for (const name of ["bea", "cis"]) {
    const late = await answer(name, "yes", day(2));
    assert.equal(late.status, 409);
    assert.match((await late.json()).error, /This model will not be published/);
    assert.equal((await listen(name)).status, 409);
    assert.ok((await get(`${place(name)}/mails.json`)).closed_at);
  }
  assert.equal((await mine("cis")).state, "not_published");
  assert.equal((await mine("cis")).voice, null);
  assert.equal((await answer("bea", "no", day(2), { keep: true })).status, 201, "the choice about the recordings stays open");
  env.sendMail = sendMail;
  await outbox();
  await sendModelTestMails(env, day(3));
  assert.deepEqual(to(await outbox()), ["bea@example.org", "cis@example.org"], "whoever had not been told");
});

test("a no closes the test only when it is 24 hours old, so that it can still be changed", async (t) => {
  const { env, get, place, invite, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await outbox();
  await answer("ana", "no", day(2) - 60 * 1000);
  const [receipt] = await outbox();
  assert.match(receipt.text, /After a no we wait at least 24 hours before we close it, unless it ends for another reason/);
  await sendModelTestMails(env, day(2));
  assert.equal((await get(`${place("ana")}/mails.json`)).closed_at, undefined);
  assert.equal((await answer("ana", "yes", day(2) + 1000)).status, 201, "she changed her mind");
  await outbox();
  await sendModelTestMails(env, day(3));
  assert.deepEqual(await outbox(), [], "and the test goes on");
  // a later choice about her recordings is no new no
  await answer("ana", "no", day(4));
  await answer("ana", "no", day(4.9), { keep: true });
  await outbox();
  assert.equal((await sendModelTestMails(env, day(5))).closed, 3);
  // nothing to wait for when the test is over anyway: somebody's own time ran out
  const other = await setup(t);
  await other.invite();
  for (const n of [0, 14, 23]) await sendModelTestMails(other.env, day(n));
  await other.answer("ana", "no", day(29.9));
  assert.equal((await sendModelTestMails(other.env, day(30))).closed, 3);
});

test("one early no: whoever still had time did not fail to answer, and is told so", async (t) => {
  const { env, get, place, invite, mine, listen, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  await answer("bea", "no", day(2));
  await outbox();
  await sendModelTestMails(env, day(3));
  const mails = await outbox();
  const [ana, bea, cis] = ["ana", "bea", "cis"].map((name) => mails.find((mail) => mail.to === address(name)).text);
  assert.match(cis, /The test ended before your time to answer was over\. So it does not count as a no that you have not answered\.\n.*may use them again/);
  assert.match(cis, /take back your yes to including them: https:\/\/voices\.pacheco\.lu\/#include-me/);
  assert.doesNotMatch(cis, /unused months|counts as no|You can choose/);
  assert.match(ana, /You said yes to this model\.\n.*may use them again/);
  assert.match(bea, /You can choose what happens to your recordings/);
  assert.equal(new Set([ana, bea, cis].map((text) => text.split("YOUR RECORDINGS")[0])).size, 1, "the news is the same for all");
  const shown = await mine("cis", day(40));
  assert.deepEqual([shown.state, shown.answer, shown.unanswered, shown.can.keep], ["not_published", null, false, false]);
  assert.equal((await answer("cis", "no", day(40), { keep: true })).status, 409);
  assert.equal((await get(`${place("cis")}/mails.json`)).closed_at, iso(day(3)));
});

test("one early no: whoever took back their \"include me\" is told so, and not that their recordings may be used again", async (t) => {
  const { env, put, call, invite, mine, listen, answer, outbox } = await setup(t);
  await put("trainings/s1.json", { series: "s1", opened_at: iso(day(-30)), closes_at: iso(day(-16)) });
  for (const name of Object.keys(PEOPLE)) await call(name, "/api/trainings/s1", { answer: "in" }, day(-20));
  await invite();
  await sendModelTestMails(env, START);
  await listen("ana");
  await answer("ana", "yes", day(1));
  assert.deepEqual([(await mine("ana", day(1))).include_me_taken_back, (await mine("ana", day(1))).in_other_series], [false, false]);
  for (const name of ["ana", "cis"]) assert.equal((await call(name, "/api/trainings/s1", { answer: "out" }, day(2))).status, 201);
  // cis has included them in the next series since
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(2.5)), closes_at: iso(day(16)) });
  assert.equal((await call("cis", "/api/trainings/s2", { answer: "in" }, day(2.6))).status, 201);
  await answer("bea", "no", day(3));
  await outbox();
  assert.equal((await sendModelTestMails(env, day(4))).closed, 3);
  const mails = await outbox();
  const [ana, cis] = ["ana", "cis"].map((name) => mails.find((mail) => mail.to === address(name)).text);
  for (const text of [ana, cis]) {
    assert.match(text, /You took back your yes to including your recordings, so a training that repeats this one does not use them\./);
    assert.doesNotMatch(text, /Nothing changes|may use them again/);
  }
  assert.match(ana, /You said yes to this model\./);
  assert.match(ana, /After 12 unused months we warn you by e-mail/);
  assert.doesNotMatch(ana, /another series/);
  assert.match(cis, /The test ended before your time to answer was over/);
  assert.match(cis, /You have also included your recordings in another series of trainings, so that series may still use them\./);
  assert.doesNotMatch(cis, /unused months/);
  assert.deepEqual([(await mine("ana", day(5))).include_me_taken_back, (await mine("ana", day(5))).in_other_series], [true, false]);
  assert.deepEqual([(await mine("cis", day(5))).include_me_taken_back, (await mine("cis", day(5))).in_other_series], [true, true]);
});

test("a no from someone who is in another series already: no text says that their recordings stay unused", async (t) => {
  const { env, put, call, invite, mine, answer, outbox } = await setup(t);
  const include = (name, series, n) => call(name, `/api/trainings/${series}`, { answer: "in" }, day(n));
  await put("trainings/s1.json", { series: "s1", opened_at: iso(day(-30)), closes_at: iso(day(-16)) });
  for (const name of Object.keys(PEOPLE)) await include(name, "s1", -20);
  await invite();
  await sendModelTestMails(env, START);
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(1)), closes_at: iso(day(15)) });
  for (const name of ["ana", "bea"]) assert.equal((await include(name, "s2", 2)).status, 201);
  await outbox();
  const said = await (await answer("ana", "no", day(5), { keep: true })).json();
  assert.equal(said.in_other_series, true);
  await answer("cis", "no", day(5), { keep: true });
  await answer("bea", "no", day(5)); // and chooses nothing
  const receipts = await outbox();
  await sendModelTestMails(env, day(6));
  const closed = await outbox();
  for (const mails of [receipts, closed]) {
    const [ana, bea, cis] = ["ana", "bea", "cis"].map((name) => mails.find((mail) => mail.to === address(name)).text);
    for (const text of [ana, bea]) {
      assert.match(text, /You have also included your recordings in another series of trainings, so that series may still use them\. If you do not want that, take back your yes to it: https:\S+#include-me/);
      assert.doesNotMatch(text, /unused/);
    }
    assert.match(cis, /After 12 unused months we warn you/);
    assert.doesNotMatch(cis, /You have also included/);
    for (const text of [ana, bea, cis]) assert.match(text, /The series of trainings of this model does not use them again\. Another series uses them only if you include them/);
  }
  // the words that are stored are true in both cases
  const [{ answers: [kept] }] = (await answersKept(env, PEOPLE.ana)).model_tests;
  assert.match(kept.wording.keep, /The series of trainings of this model does not use them again\. Another series uses them only if I include them\.$/);
  assert.doesNotMatch(kept.wording.keep, /unused/);
  // the tool leaves them out of that series too once they said no to its model
  await put(`volunteers/${PEOPLE.ana}/model-tests/t2/invited.json`, { test: "t2", series: "s2", model_sha256: MODEL, opened_at: iso(day(20)) });
  assert.equal((await mine("ana", day(21))).in_other_series, true);
  await put(`volunteers/${PEOPLE.ana}/model-tests/t2/answers/x.json`, { answer: "no", at: iso(day(21)), model_sha256: MODEL, keep: null });
  assert.equal((await mine("ana", day(22))).in_other_series, false);
  // a series that was asked earlier does not count: there the 12 months run
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(-40)), closes_at: iso(day(15)) });
  assert.equal((await mine("bea", day(7))).in_other_series, false);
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

test("a site that did not run for a while: nobody's time is over for that when an old no closes the test", async (t) => {
  const { env, get, place, invite, mine, answer, outbox } = await setup(t);
  await invite();
  await sendModelTestMails(env, START);
  await answer("bea", "no", day(2));
  await outbox();
  await sendModelTestMails(env, day(45)); // cis was never reminded
  const mails = await outbox();
  assert.deepEqual(to(mails), everybody, "the news only, no reminder");
  assert.match(mails.find((mail) => mail.to === "cis@example.org").text, /So it does not count as a no/);
  const { closes_at: closes, closed_at: closed } = await get(`${place("cis")}/mails.json`);
  assert.deepEqual([closes, closed], [iso(day(52)), iso(day(45))]);
  assert.equal((await mine("cis", day(60))).unanswered, false);
});

test("silence, and then the choice to keep the recordings: stored and shown as what happened, never as the words of a no", async (t) => {
  const { env, invite, mine, answer, outbox } = await setup(t);
  await invite();
  for (const n of [0, 14, 23, 30]) await sendModelTestMails(env, day(n));
  const news = (await outbox()).findLast((mail) => mail.to === "cis@example.org").text;
  assert.match(news, /We had no answer from you in time, and that counts as no\./);
  let shown = await mine("cis", day(31));
  assert.deepEqual([shown.answer, shown.unanswered, shown.can.keep], [null, true, true]);
  for (const said of [null, "no"]) { // whatever a page sends
    const name = said === null ? "cis" : "bea";
    assert.equal((await answer(name, said, day(31), { keep: true })).status, 201);
    const [record] = (await answersKept(env, PEOPLE[name])).model_tests[0].answers;
    assert.deepEqual([record.answer, record.keep, record.unanswered], ["no", true, true]);
    assert.equal(record.wording.answer, "You did not answer in time, which counts as no.");
    const [receipt] = await outbox();
    assert.match(receipt.text, /WHAT WE NOTED\n- You did not answer in time, which counts as no\.\n- Keep my recordings/);
    assert.doesNotMatch(receipt.text, /I do not want this model|you gave us this answer|YOUR ANSWER/);
  }
  shown = await mine("cis", day(32));
  assert.deepEqual([shown.unanswered, shown.keep, shown.can.keep], [true, true, false]);
  assert.equal((await answer("cis", null, day(33), { keep: true })).status, 400, "only once");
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
  const { env, invite, listen, answer, outbox } = await setup(t);
  await invite();
  await listen("ana", "Aiya", day(0.2));
  assert.equal((await answer("ana", "yes", day(0.2))).status, 201);
  await answer("bea", "no", day(0.2));
  await outbox();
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
  assert.deepEqual((await outbox()).filter((mail) => mail.to === "admin@example.org"), [], "the test has closed by then");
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
    { results: { release_test: { verdict: "refuse" } } }, { results: { voices: { passed: false } } }]) {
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

// ---- "Include me" ----

const training = { series: "s1", opened_at: iso(START), closes_at: iso(day(14)) };

test("include me: asked once, reminded once half-way, and the newest answer in time counts", async (t) => {
  const { env, put, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  assert.deepEqual(await sendTrainingMails(env, START), { asked: 3, reminded: 0 });
  const asked = await outbox();
  assert.deepEqual(to(asked), everybody);
  assert.match(asked[0].text, /answer yes or no before 18 January 2027 at 06:00 UTC: https:\/\/voices\.pacheco\.lu\/#include-me/);
  assert.doesNotMatch(asked[0].text, /terms have changed/);

  const shown = await (await call("ana", "/api/trainings")).json();
  assert.deepEqual(shown.trainings, [{ ...training, open: true, answer: null, answered_at: null, answered_elsewhere: false, can_take_back: false }]);
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" }, day(1))).status, 201);
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" }, day(1))).status, 200);
  assert.equal((await call("bea", "/api/trainings/s1", { answer: "in" }, day(1))).status, 201);
  assert.equal((await (await call("bea", "/api/trainings/s1", { answer: "out" }, day(2))).json()).answer, "out");
  const receipts = await outbox();
  assert.deepEqual(to(receipts), ["ana@example.org", "bea@example.org", "bea@example.org"]);
  assert.match(receipts[0].text, /Yes, include my recordings[^]*You can change your answer until 18 January 2027/);
  assert.match(receipts[2].text, /No, leave my recordings out/);
  assert.match(receipts[0].text, /After that you can still take back your yes at any time, on the same page/);

  for (let n = 1; n <= 15; n++) await sendTrainingMails(env, day(n));
  const reminders = await outbox();
  assert.deepEqual(to(reminders), ["cis@example.org"]);
  assert.match(reminders[0].text, /This is the only reminder/);

  const late = await call("cis", "/api/trainings/s1", { answer: "in" }, day(14));
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /This question is closed/);
  const { trainings } = await answersKept(env, PEOPLE.bea);
  assert.deepEqual(trainings.map((one) => [one.series, one.answers.map((record) => record.answer)]), [["s1", ["in", "out"]]]);
  assert.ok(trainings[0].answers.every((record) => record.wording.told.length && record.wording.answer && record.at));
  assert.equal((await (await call("cis", "/api/trainings", undefined, day(15))).json()).trainings.length, 0);
  assert.equal((await (await call("ana", "/api/trainings", undefined, day(15))).json()).trainings[0].open, false);
});

test("include me: a yes can be taken back at any time, for every series; a yes is never given after the closing", async (t) => {
  const { env, put, get, call, outbox } = await setup(t, { voice: false });
  const shown = async (name, now) => Object.fromEntries((await (await call(name, "/api/trainings", undefined, now)).json()).trainings.map((one) => [one.series, one]));
  await put("trainings/s1.json", training);
  await call("ana", "/api/trainings/s1", { answer: "in" }, day(1));
  await call("bea", "/api/trainings/s1", { answer: "in" }, day(1));
  await outbox();
  assert.equal((await shown("ana", day(2))).s1.can_take_back, false, "while the question is open the answer just changes");
  assert.equal((await shown("ana", day(20))).s1.can_take_back, true);
  // nothing else may stand in the way: not the recordings, not the terms
  await env.TAKES.delete(`accepted/${PEOPLE.ana}/r1234567`);
  const taken = await call("ana", "/api/trainings/s1", { answer: "out" }, day(20));
  assert.equal(taken.status, 201);
  assert.deepEqual([(await taken.json()).answer, (await shown("ana", day(21))).s1.can_take_back], ["out", false]);
  const [kept] = (await answersKept(env, PEOPLE.ana)).trainings;
  assert.deepEqual(kept.answers.map((one) => one.answer), ["in", "out"], "both stay stored");
  assert.match(kept.answers[1].wording.answer, /^I take back my yes\. Leave my recordings out of every training that you prepare from now on/);
  assert.match(kept.answers[1].wording.told.join(" "), /we still publish it only if you say yes to it in step 2/);
  const [receipt] = await outbox();
  assert.match(receipt.text, /you took back your yes to including your recordings/);
  assert.doesNotMatch(receipt.text, /You can change your answer until|undefined|null|Invalid/);
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "out" }, day(21))).status, 200, "a second click");
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" }, day(21))).status, 409, "and no way back in");
  assert.equal((await call("cis", "/api/trainings/s1", { answer: "out" }, day(21))).status, 409, "there is no yes to take back");
  assert.deepEqual(await outbox(), []);

  // a later series: its answer is the newest, and a no to it takes back the older yes as well
  await put("trainings/s2.json", { series: "s2", opened_at: iso(day(30)), closes_at: iso(day(44)) });
  await call("bea", "/api/trainings/s2", { answer: "in" }, day(31));
  let bea = await shown("bea", day(50));
  assert.deepEqual([bea.s1.answer, bea.s1.can_take_back, bea.s2.can_take_back], ["in", false, true]);
  assert.match((await (await call("bea", "/api/trainings/s1", { answer: "out" }, day(50))).json()).error, /You have said yes to a later series/);
  assert.equal((await call("bea", "/api/trainings/s2", { answer: "out" }, day(50))).status, 201);
  bea = await shown("bea", day(51));
  assert.deepEqual([bea.s1.answer, bea.s1.answered_elsewhere, bea.s2.answer, bea.s2.answered_elsewhere], ["out", true, "out", false]);
  // a yes from after the closing (nothing writes one) does not count
  await put(`volunteers/${PEOPLE.cis}/trainings/s1/x.json`, { answer: "in", at: iso(day(14)) });
  assert.equal((await shown("cis", day(20))).s1, undefined);
  // an answer that cannot be read is no yes, and does not stop a no
  await env.TAKES.put(`volunteers/${PEOPLE.cis}/trainings/s2/x.json`, "{");
  assert.deepEqual([(await shown("cis", day(50))).s2.answer, (await shown("cis", day(50))).s2.can_take_back], [null, true]);
  assert.equal((await call("cis", "/api/trainings/s2", { answer: "out" }, day(50))).status, 201);
  assert.ok(await get(`volunteers/${PEOPLE.cis}/consent.json`));
});

test("include me: nobody is asked by e-mail in the last 7 days, and can still answer on the page", async (t) => {
  const { env, put, get, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  await env.TAKES.delete(`accepted/${PEOPLE.ana}/r1234567`);
  await env.TAKES.delete(`accepted/${PEOPLE.bea}/r1234567`);
  await sendTrainingMails(env, START);
  await put(`accepted/${PEOPLE.bea}/r1234567`, "");
  await sendTrainingMails(env, day(7));
  assert.deepEqual(to(await outbox()), ["bea@example.org", "cis@example.org", "cis@example.org"], "bea with 7 days left; cis is reminded");
  await put(`accepted/${PEOPLE.ana}/r1234567`, "");
  for (const n of [7.1, 8, 13.9]) await sendTrainingMails(env, day(n));
  assert.ok(!to(await outbox()).includes("ana@example.org"));
  assert.equal(await get(`volunteers/${PEOPLE.ana}/trainings/s1/mails.json`), null, "so her silence says nothing");
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" }, day(13.9))).status, 201);
});

test("include me: a record that cannot be read holds back nobody from the other questions", async (t) => {
  const { env, put, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  await env.TAKES.put("trainings/s0.json", "{");
  await assert.rejects(sendTrainingMails(env, START), (err) => /not complete or cannot be read/.test(err.code));
  assert.deepEqual(to(await outbox()), everybody);
  assert.equal((await (await call("ana", "/api/trainings")).json()).trainings.length, 1);
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" })).status, 201);
});

test("include me: only for whoever has accepted recordings and can sign in", async (t) => {
  const { env, put, get, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", training);
  await env.TAKES.delete(`accepted/${PEOPLE.ana}/r1234567`);
  await put(`volunteers/${PEOPLE.bea}/ended.json`, { ended_at: iso(day(-1)) });
  await changeInvite(env, "cis@example.org", false);
  await sendTrainingMails(env, START);
  assert.deepEqual(await outbox(), []);
  for (const name of ["ana", "bea"]) assert.equal((await call(name, "/api/trainings/s1", { answer: "in" })).status, 409);
  assert.deepEqual((await (await call("ana", "/api/trainings")).json()).trainings, []);

  // invited again, under terms from before step 1 and step 2 were split
  await changeInvite(env, "cis@example.org", true);
  const key = `volunteers/${PEOPLE.cis}/consent.json`;
  await put(key, { ...(await get(key)), consent_version: "2026-12-21", accepted: { open_model: true } });
  await sendTrainingMails(env, day(1));
  assert.match((await outbox())[0].text, /The terms have changed since you accepted them/);
  // an answer from before the account was deleted does not count for someone who came back
  await call("cis", "/api/trainings/s1", { answer: "in" }, day(2));
  await put(`erasures/${PEOPLE.cis}.json`, { volunteer: PEOPLE.cis, erased_at: iso(day(3)), reason: "withdrawn" });
  assert.equal((await call("cis", "/api/trainings/s1", { answer: "in" }, day(4))).status, 403);
  await put(key, { ...(await get(key)), accepted_at: iso(day(4)) });
  assert.equal((await (await call("cis", "/api/trainings", undefined, day(5))).json()).trainings[0].answer, null);
});

test("include me: a question that is unclear is not asked, and other requests are refused", async (t) => {
  const { env, put, call, outbox } = await setup(t, { voice: false });
  await put("trainings/s1.json", { ...training, closes_at: undefined });
  await assert.rejects(sendTrainingMails(env, START), (err) => /not complete/.test(err.code));
  assert.deepEqual(await outbox(), []);
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" })).status, 404);
  assert.deepEqual((await (await call("ana", "/api/trainings")).json()).trainings, []);
  await put("trainings/s1.json", training);
  assert.equal((await call("ana", "/api/trainings/s1", { answer: "in" }, day(-1))).status, 404, "not open yet");
  for (const form of [{}, { answer: "yes" }, { answer: true }, { answer: ["in"] }]) assert.equal((await call("ana", "/api/trainings/s1", form)).status, 400);
  assert.equal((await call("ana", "/api/trainings/s1")).status, 405);
  assert.equal((await call("ana", "/api/trainings/s1/x", { answer: "in" })).status, 404);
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
  assert.deepEqual(PAGES, { trainings: "#include-me", tests: "#model-test" });
  const { wording, max_text: most, voice_not_available: missing } = await (await call("ana", "/api/model-tests")).json();
  assert.ok(wording.told.some((line) => line.includes(`${site.model_test_days} days`)));
  assert.deepEqual(Object.keys(wording.answers), ["yes", "no", "taken_back"]);
  assert.equal(most, 100);
  assert.match(missing, /The test voice is not available at the moment/);
  assert.ok(voiceOf(env));
});
