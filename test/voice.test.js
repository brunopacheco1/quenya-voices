// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The site's side of the reading service, against a stand-in that answers with a tone (voice-stand-in.js).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readWavHeader } from "../public/lib/audio.js";
import { errorOf } from "../public/lib/i18n.js";
import { MAX_TEXT, Voice, cleanText, isFault, messageFor, settingsFrom, voiceOf } from "../src/voice.js";
import { standIn } from "./voice-stand-in.js";

const MODEL = "a".repeat(64);
const OTHER = "b".repeat(64);
const code = (expected) => (err) => {
  assert.equal(err.code, expected);
  assert.equal(err.message, `voice: ${expected}`, "nothing but the code");
  return true;
};
const until = async (holds) => {
  for (let i = 0; i < 400 && !holds(); i++) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.ok(holds(), "it never came to that");
};

// A stand-in on a socket of its own, and a Voice that asks it.
async function setup(t, faults = {}, times = {}) {
  const folder = await mkdtemp(join(tmpdir(), "qv-"));
  const service = await standIn({ unix: join(folder, "v.sock"), model: MODEL, ...faults });
  t.after(async () => {
    await service.close();
    await rm(folder, { recursive: true });
  });
  return { service, voice: new Voice({ url: service.url, pollMs: 5, ...times }) };
}

test("a sentence is cleaned, or refused in words, before anything is sent", () => {
  assert.deepEqual(cleanText("  Elen síla \n lúmenn’  omentielvo! "), { text: "Elen síla lúmenn’ omentielvo!" });
  assert.deepEqual(cleanText("Mane\u0308"), { text: "Manë" }, "a letter and its accent typed one by one");
  assert.equal(cleanText("a".repeat(MAX_TEXT)).text.length, MAX_TEXT);
  for (const [typed, said] of [
    ["", /Type a sentence first/], [" \n", /Type a sentence first/], [undefined, /Type a sentence first/], [{}, /Type a sentence first/],
    ["a".repeat(MAX_TEXT + 1), /at most 100 characters/], ["a ".repeat(5000), /at most 100 characters/],
    ["Elen 7", /numbers as words/], ["Привет", /cannot read these characters: “П”, “р”/], ["Elen 😀", /“😀”/],
    ["Elen\u200bsíla", /hidden character/], ["...", /no word to read/], ["grr", /no word to read/],
  ]) assert.match(errorOf(cleanText(typed).error).error, said);
  // the page translates the sentence: what was typed is a value in it
  assert.deepEqual(cleanText("Привет").error.values, { characters: "“П”, “р”, “и”, “в”, “е”" });
  assert.deepEqual(cleanText("a".repeat(MAX_TEXT + 1)).error.values, { max: MAX_TEXT });
});

test("a sentence comes back as a labelled WAV file of the model that was asked for", async (t) => {
  const { voice } = await setup(t);
  assert.equal(await voice.state(MODEL), "ready");
  assert.equal(await voice.state(OTHER), "fault", "another model is running there");
  const bytes = await voice.read("ana", MODEL, "Namárië!");
  const header = readWavHeader(bytes);
  assert.equal(header.sampleRate, 24000);
  assert.ok(header.dataBytes > 0);
  assert.equal(voice.takeTrouble(), false);
  await assert.rejects(voice.read("ana", OTHER, "Namárië!"), code("wrong_model"));
});

test("whatever is not the right model's whole, labelled sound is refused", async (t) => {
  const { service, voice } = await setup(t);
  for (const [faults, expected] of [
    [{ playsModel: OTHER }, "wrong_model"], [{ playsModel: "" }, "wrong_model"], [{ noLabel: true }, "no_label"], [{ crash: true }, "fault"],
    [{ stopped: true }, "slow"], [{ cutOff: true }, "cut_off"], [{ notSound: true }, "fault"], [{ huge: true }, "too_large"], [{ starting: true }, "starting"],
  ]) {
    service.faults = faults;
    await assert.rejects(voice.read("ana", MODEL, "Aiya"), code(expected), JSON.stringify(faults));
    assert.equal(voice.takeTrouble(), true, "our fault, not the person's");
    assert.equal(voice.takeTrouble(), false, "told once");
  }
  service.faults = { starting: true };
  assert.equal(await voice.state(MODEL), "starting");
  service.faults = {};
  await until(() => !voice.running);
  assert.ok(await voice.read("ana", MODEL, "Aiya"), "and then it works again");
});

test("a service that is not there: off, at no cost to the person", async (t) => {
  const { service, voice } = await setup(t, {}, { limits: { hour: [2, 3600e3], day: [2, 3600e3] } });
  await service.close();
  assert.equal(await voice.state(MODEL), "off");
  for (let i = 0; i < 3; i++) await assert.rejects(voice.read("ana", MODEL, "Aiya"), code("off"));
  assert.equal(voice.takeTrouble(), true);
});

test("one sentence at a time for everybody, one for each person, and only a few wait", async (t) => {
  const { service, voice } = await setup(t, { delay: 60 }, { atMostWaiting: 2 });
  const first = voice.read("ana", MODEL, "minë");
  await assert.rejects(voice.read("ana", MODEL, "atta"), code("yours"));
  const others = [voice.read("bea", MODEL, "atta"), voice.read("cis", MODEL, "neldë")];
  await assert.rejects(voice.read("dan", MODEL, "canta"), code("busy"));
  await Promise.all([first, ...others]);
  assert.equal(service.requests, 3);
  assert.equal(service.most, 1);
  assert.equal(voice.running, false);
  assert.ok(await voice.read("ana", MODEL, "lempë"));
});

test("whoever waits too long is told so, and leaves the queue", async (t) => {
  const { voice } = await setup(t, { delay: 120 }, { waitMs: 20 });
  const first = voice.read("ana", MODEL, "minë");
  await assert.rejects(voice.read("bea", MODEL, "atta"), code("busy"));
  assert.equal(voice.waiting.length, 0);
  assert.equal(voice.people.has("bea"), false);
  await first;
});

test("after a reading that took too long the queue stays closed until the service is free", async (t) => {
  // the fault of the prototype: the next person was sent on at once, and everybody waiting got "busy"
  const { service, voice } = await setup(t, { delay: 250 }, { ms: 60 });
  const slow = voice.read("ana", MODEL, "minë");
  const next = [voice.read("bea", MODEL, "atta"), voice.read("cis", MODEL, "neldë")];
  await assert.rejects(slow, code("slow"));
  assert.equal(voice.running, true, "closed, although nobody's reading is under way");
  service.faults = {};
  for (const bytes of await Promise.all(next)) assert.ok(readWavHeader(bytes));
  assert.equal(service.requests, 3);
  assert.equal(service.most, 1);
});

test("the queue opens again when the service went away instead of finishing, or never says that it is free", async (t) => {
  const { service, voice } = await setup(t, { delay: 100 }, { ms: 30 });
  await assert.rejects(voice.read("ana", MODEL, "minë"), code("slow"));
  await service.close();
  await until(() => !voice.running);
  await assert.rejects(voice.read("ana", MODEL, "minë"), code("off"));

  const stuck = await setup(t, { delay: 600 }, { ms: 30, freeMs: 60 });
  await assert.rejects(stuck.voice.read("ana", MODEL, "minë"), code("slow"));
  await until(() => !stuck.voice.running);
  await assert.rejects(stuck.voice.read("bea", MODEL, "atta"), code("busy"), "it still is");
});

test("a service that does not even say whether it is free: nobody waits for it, and it is our fault", async (t) => {
  const { service, voice } = await setup(t, { delay: 400 }, { ms: 40, statusMs: 30, waitMs: 5000 });
  service.faults.mute = true; // it takes the request and never answers
  const first = voice.read("ana", MODEL, "minë");
  const next = voice.read("bea", MODEL, "atta");
  await assert.rejects(first, code("slow"));
  voice.takeTrouble();
  await assert.rejects(next, code("off"), "not that others are using it");
  assert.equal(voice.takeTrouble(), true, "so that the day does not count against them");
  assert.equal(await voice.state(MODEL), "off");
  const late = voice.read("cis", MODEL, "neldë");
  assert.equal(voice.people.has("cis"), false, "told at once, not put in the queue");
  await assert.rejects(late, code("off"));
  assert.equal(voice.people.size, 0);
  service.faults = {};
  await until(() => !voice.running);
  assert.equal(await voice.state(MODEL), "ready");
  assert.ok(await voice.read("bea", MODEL, "atta"));
});

test("every try that reached the service counts, a failed one too, for that person only", async (t) => {
  // the other fault of the prototype: only what was made counted, so one person could block the service
  const { service, voice } = await setup(t, { crash: true }, { limits: { hour: [2, 3600e3], day: [3, 24 * 3600e3] } });
  for (let i = 0; i < 2; i++) await assert.rejects(voice.read("ana", MODEL, "Aiya"), code("fault"));
  await assert.rejects(voice.read("ana", MODEL, "Aiya"), (err) => {
    assert.equal(err.code, "limit");
    const [status, message] = messageFor(err);
    assert.equal(status, 429);
    assert.match(errorOf(message).error, /20 sentences an hour and 60 a day.*Try again in 60 minutes\./);
    return true;
  });
  assert.match(errorOf(messageFor({ code: "limit", seconds: 60 })[1]).error, /20 sentences an hour and 60 a day.*Try again in one minute\./);
  assert.equal(service.requests, 2);
  service.faults = {};
  assert.ok(await voice.read("bea", MODEL, "Aiya"));
});

test("over the network: only with the token, and only the one certificate", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "qv-"));
  t.after(() => rm(folder, { recursive: true }));
  const certificate = async (name) => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
      "-subj", "/CN=voice", "-keyout", join(folder, `${name}.key`), "-out", join(folder, `${name}.pem`)], { stdio: "ignore" });
    return { key: await readFile(join(folder, `${name}.key`), "utf8"), cert: await readFile(join(folder, `${name}.pem`), "utf8") };
  };
  const [ours, theirs] = [await certificate("ours"), await certificate("theirs")];
  const service = await standIn({ ...ours, model: MODEL, token: "for-the-tests" });
  t.after(() => service.close());
  const env = { MODEL_URL: service.url, MODEL_TOKEN: "for-the-tests", MODEL_CERT: ours.cert };
  assert.ok(await new Voice(settingsFrom(env)).read("ana", MODEL, "Aiya"));
  assert.ok(await new Voice(settingsFrom({ ...env, MODEL_CERT: join(folder, "ours.pem") })).read("ana", MODEL, "Aiya"), "a file");
  assert.ok(await new Voice(settingsFrom({ ...env, MODEL_CERT: ours.cert.replaceAll("\n", "\\n") })).read("ana", MODEL, "Aiya"), "on one line");
  await assert.rejects(new Voice(settingsFrom({ ...env, MODEL_TOKEN: "wrong" })).read("ana", MODEL, "Aiya"), code("fault"));
  const before = service.requests;
  await assert.rejects(new Voice(settingsFrom({ ...env, MODEL_CERT: theirs.cert })).read("ana", MODEL, "Aiya"), code("off"));
  assert.equal(service.requests, before, "the sentence never left");
});

test("without its settings, or with half of them, there is no test voice", async (t) => {
  t.mock.method(console, "error", () => {});
  const whole = { MODEL_URL: "https://10.0.0.5:8443", MODEL_TOKEN: "x", MODEL_CERT: "/no/such/file.pem" };
  for (const env of [{}, whole, { ...whole, MODEL_CERT: "" }, { ...whole, MODEL_TOKEN: "" }, { ...whole, MODEL_URL: "http://10.0.0.5" },
    { ...whole, MODEL_URL: "nonsense" }, { MODEL_URL: "unix:" }, { MODEL_URL: "unix:/tmp/x.sock", NODE_ENV: "production" }]) {
    assert.equal(settingsFrom(env), null, JSON.stringify(env));
    assert.equal(voiceOf(env), null);
  }
  const env = { MODEL_URL: "unix:/tmp/x.sock" };
  assert.ok(voiceOf(env));
  assert.equal(voiceOf(env), voiceOf(env), "one queue for the whole site");
});

test("every error has words for the person, and the admins hear only of faults", () => {
  for (const name of ["off", "starting", "busy", "yours", "slow", "nothing_to_say"]) {
    const [status, message] = messageFor({ code: name });
    assert.ok(status >= 422 && /\.$/.test(message), name);
    assert.equal(isFault({ code: name }), false, name);
  }
  assert.match(messageFor({ code: "off" })[1], /is added to your time, and you can say no without listening/);
  for (const name of ["fault", "wrong_model", "no_label", "cut_off", "too_large"]) {
    assert.equal(messageFor({ code: name })[0], 502);
    assert.equal(isFault({ code: name }), true);
  }
  assert.equal(isFault({ code: "limit" }), false);
});
