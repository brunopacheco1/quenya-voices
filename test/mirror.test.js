// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { run } from "../mirror.js";
import worker from "../src/worker.js";
import { idle } from "../src/background.js";
import { mirror as mirrorWith, restore } from "../src/mirror.js";
import { Encrypted, S3Bucket, erasureMark, erasureMarkKey, importKey } from "../src/storage.js";
import site from "../site.json" with { type: "json" };
import { encodeWav } from "../public/lib/audio.js";
import { consentForm } from "./consents.js";
import { RATE, take } from "./signals.js";

const SCRIPT = "id\ttext\tsource\tgloss\ns01_001\tAlla!\tbook\t\n";
// What the page sends with every take: the checksum of the script it shows.
const SHOWN = { "X-Script-Sha256": createHash("sha256").update(SCRIPT).digest("hex") };

// A bucket as an S3 storage shows it: listings in pages, each object with the checksum of what is stored.
class Bucket {
  constructor() { this.objects = new Map(); this.puts = []; }
  async put(key, value, { customMetadata = {} } = {}) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, { bytes, customMetadata });
    this.puts.push(key);
  }
  async get(key) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    return {
      key, size: stored.bytes.byteLength, body: stored.bytes, customMetadata: stored.customMetadata,
      json: async () => JSON.parse(new TextDecoder().decode(stored.bytes)),
    };
  }
  async delete(keys) { for (const key of [keys].flat()) this.objects.delete(key); }
  async list({ prefix = "", cursor, include = [] } = {}) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = Number(cursor || 0);
    const truncated = start + 3 < keys.length;
    return {
      objects: keys.slice(start, start + 3).map((key) => {
        const { bytes, customMetadata } = this.objects.get(key);
        return { key, size: bytes.byteLength, etag: createHash("md5").update(bytes).digest("hex"),
          ...(include.includes("customMetadata") ? { customMetadata } : {}) };
      }),
      truncated,
      cursor: truncated ? String(start + 3) : undefined,
    };
  }
  keys() { return [...this.objects.keys()].sort(); }
}

const A = "a".repeat(16);
const B = "b".repeat(16);
const DAY = 24 * 3600 * 1000;

// The key the copy checks the site's marks with (ERASURE_MARK_KEY), for a site whose STORAGE_KEY is 32 threes.
const STORAGE_KEY = Buffer.alloc(32, 3).toString("base64");
const MARK_KEY = await erasureMarkKey({ STORAGE_KEY });
const mirror = (storage, copy, options = {}) => mirrorWith(storage, copy, { markKey: MARK_KEY, ...options });

// The record of a deleted account as the site stores it: sealed, with the site's mark next to it.
async function putRecord(storage, volunteer, writtenAt, { key = MARK_KEY, body = "sealed record" } = {}) {
  const erased = await erasureMark(key, volunteer, new Date(writtenAt).toISOString());
  await storage.put(`erasures/${volunteer}.json`, body, { customMetadata: { sealed: "meta", erased } });
}

test("what ties an address to an account is copied like the rest; a restore never brings back one that had left the storage", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  const tie = `addresses/${"c".repeat(64)}.json`;
  const old = `addresses/${"d".repeat(64)}.json`;
  const consent = `volunteers/${A}/consent.json`;
  await storage.put(tie, "sealed tie");
  await storage.put(old, "sealed tie");
  await storage.put(consent, "sealed consent");
  assert.equal((await mirror(storage, copy)).copied, 3);
  // a change of address lets the old address go: the copy keeps it for its week, like anything else that left,
  // and a run counts it among what disappeared
  await storage.delete(old);
  const night = await mirror(storage, copy);
  assert.deepEqual({ waiting: night.waiting, newly_missing: night.newly_missing }, { waiting: 1, newly_missing: 1 });
  assert.ok(copy.keys().includes(old));
  // the storage is lost: a restore brings back what leads somewhere, never the tie that had left before
  const lost = new Bucket();
  assert.deepEqual(await restore(lost, copy), { restored: 2, left_out: 1 });
  assert.deepEqual(lost.keys(), [tie, consent]);
  // part of it is lost: a tie that had left before then stays out; one that went with the loss comes back
  const partly = new Bucket();
  await partly.put(consent, "sealed consent");
  assert.deepEqual(await restore(partly, copy, { lostAt: Date.now() + 1000 }), { restored: 1, left_out: 1 });
  assert.deepEqual(partly.keys(), [tie, consent]);
  const earlier = new Bucket();
  await earlier.put(consent, "sealed consent");
  await earlier.put(tie, "sealed tie");
  assert.deepEqual(await restore(earlier, copy, { lostAt: Date.now() - DAY }), { restored: 1, left_out: 0 });
  assert.deepEqual(earlier.keys(), [tie, old, consent]);
});
test("a run copies what is new or was written again, as it is stored, and nothing else", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  await storage.put(`recordings/${A}/r1/s01_001.wav`, "sealed take", { customMetadata: { sealed: "meta" } });
  await storage.put(`volunteers/${A}/consent.json`, "sealed consent");
  await storage.put("config/invites.json", "v1");
  await storage.put("auth/sessions/abc.json", "a session");
  await storage.put("auth/codes/def.json", "a code");

  assert.deepEqual(await mirror(storage, copy, { check: true }),
    { copied: 3, erased: 0, erased_accounts: 0, expired: 0, waiting: 0, newly_missing: 0, in_copy: 0 });
  assert.deepEqual(copy.keys(), [], "check changes nothing");

  assert.deepEqual(await mirror(storage, copy), { copied: 3, erased: 0, erased_accounts: 0, expired: 0, waiting: 0, newly_missing: 0, in_copy: 3 });
  assert.deepEqual(copy.keys(), ["config/invites.json", "mirror/missing.json", `recordings/${A}/r1/s01_001.wav`, `volunteers/${A}/consent.json`],
    "sign-in codes and sessions are not copied; the copy keeps its own notes");
  const object = await copy.get(`recordings/${A}/r1/s01_001.wav`);
  assert.equal(new TextDecoder().decode(object.body), "sealed take");
  assert.deepEqual(object.customMetadata, { sealed: "meta" });

  copy.puts.length = 0;
  assert.equal((await mirror(storage, copy)).copied, 0);
  assert.deepEqual(copy.puts, ["mirror/missing.json"], "nothing is copied twice");
  await storage.put("config/invites.json", "v2"); // the same size: only the checksum tells
  assert.equal((await mirror(storage, copy)).copied, 1);
  assert.deepEqual(copy.puts, ["mirror/missing.json", "config/invites.json", "mirror/missing.json"]);
  assert.equal(new TextDecoder().decode((await copy.get("config/invites.json")).body), "v2");
  await assert.rejects(mirrorWith(storage, copy), /ERASURE_MARK_KEY is not set/, "the copy does not run without the key for the marks");
});

test("a deleted account leaves the copy at the next run; anything else that disappears waits a week", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  for (const key of [`volunteers/${A}/consent.json`, `recordings/${A}/r1/recording.json`, `recordings/${A}/r1/s01_001.wav`,
    `accepted/${A}/r1`, `queue/${A}/r2`, `volunteers/${B}/consent.json`, `recordings/${B}/r3/recording.json`,
    `recordings/${B}/r3/s01_001.wav`, `queue/${B}/r4`, "config/invites.json"]) await storage.put(key, key);
  const start = Date.parse("2026-12-01T03:00:00Z");
  await mirror(storage, copy, { now: start });

  // A deletes their account; B deletes a draft, and a review takes B's marker out of the queue
  for (const key of storage.keys().filter((k) => k.includes(A))) await storage.delete(key);
  await putRecord(storage, A, start + 6 * 3600 * 1000);
  await storage.delete([`recordings/${B}/r3/recording.json`, `recordings/${B}/r3/s01_001.wav`, `queue/${B}/r4`]);

  const next = await mirror(storage, copy, { now: start + DAY });
  assert.deepEqual(next, { copied: 1, erased: 5, erased_accounts: 1, expired: 0, waiting: 3, newly_missing: 3, in_copy: 6 });
  assert.ok(!copy.keys().some((key) => key.includes(A) && !key.startsWith("erasures/")), "nothing of A is left in the copy");
  assert.ok(copy.keys().includes(`recordings/${B}/r3/s01_001.wav`), "B's draft can still be brought back");
  assert.equal((await copy.get(`erasures/${A}.json`)).customMetadata.erased, (await storage.get(`erasures/${A}.json`)).customMetadata.erased,
    "the record is copied with its mark");
  const state = await (await copy.get("mirror/missing.json")).json();
  assert.deepEqual(Object.keys(state.missing).sort(), [`queue/${B}/r4`, `recordings/${B}/r3/recording.json`, `recordings/${B}/r3/s01_001.wav`]);
  assert.equal(state.last_run, new Date(start + DAY).toISOString());

  // one of them comes back (a restore); the others are deleted from the copy when the week is over. They left
  // the storage up to a day before the run that first saw them missing (day 1), and may stay 7 days in all:
  // they go at the run of day 7
  await storage.put(`queue/${B}/r4`, `queue/${B}/r4`);
  assert.equal(site.backup_keep_days, 7);
  const almost = await mirror(storage, copy, { now: start + 6 * DAY });
  assert.deepEqual([almost.expired, almost.waiting, almost.newly_missing], [0, 2, 0]);
  const over = await mirror(storage, copy, { now: start + 7 * DAY });
  assert.deepEqual([over.expired, over.waiting], [2, 0]);
  assert.deepEqual(copy.keys(), ["config/invites.json", `erasures/${A}.json`, "mirror/missing.json", `queue/${B}/r4`, `volunteers/${B}/consent.json`]);
  assert.deepEqual((await (await copy.get("mirror/missing.json")).json()).missing, {});
});

test("an empty storage is a lost storage: the copy is not touched, and a restore brings it all back", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  for (const key of [`volunteers/${A}/consent.json`, `recordings/${A}/r1/s01_001.wav`, "config/invites.json"]) {
    await storage.put(key, key, { customMetadata: { sealed: key } });
  }
  await storage.put("auth/sessions/abc.json", "a session");
  await mirror(storage, copy);
  const before = copy.keys();
  const copiedObjects = before.filter((key) => !key.startsWith("mirror/"));

  const lost = new Bucket();
  await assert.rejects(mirror(lost, copy), /the storage is empty, but the copy holds 3 objects: nothing was changed/);
  assert.deepEqual(copy.keys(), before);
  await mirror(new Bucket(), new Bucket()); // a new site with nothing in it yet is no failure

  assert.deepEqual(await restore(lost, copy, { check: true }), { restored: 3, left_out: 0 });
  assert.deepEqual(lost.keys(), []);
  assert.deepEqual(await restore(lost, copy), { restored: 3, left_out: 0 });
  assert.deepEqual(lost.keys(), copiedObjects, "sign-ins were never in the copy, and its own notes stay there");
  assert.deepEqual((await lost.get("config/invites.json")).customMetadata, { sealed: "config/invites.json" });
  assert.deepEqual(copy.keys(), before, "a restore does not change the copy");
});

test("a restore overwrites nothing, and leaves out what was deleted on purpose before the loss", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  for (const key of ["config/invites.json", `recordings/${A}/r1/s01_001.wav`, `recordings/${A}/r2/s01_001.wav`, `recordings/${B}/r3/s01_001.wav`]) {
    await storage.put(key, "old");
  }
  const start = Date.parse("2026-12-01T03:00:00Z");
  await mirror(storage, copy, { now: start });
  await storage.delete(`recordings/${A}/r1/s01_001.wav`); // A deletes a draft
  await mirror(storage, copy, { now: start + DAY });
  await storage.delete(`recordings/${B}/r3/s01_001.wav`); // then a fault loses B's
  await mirror(storage, copy, { now: start + 2 * DAY });
  await storage.put("config/invites.json", "new"); // written since the last run

  const fault = start + DAY + 3600 * 1000;
  assert.deepEqual(await restore(storage, copy, { lostAt: fault }), { restored: 1, left_out: 1 });
  assert.ok(storage.keys().includes(`recordings/${B}/r3/s01_001.wav`));
  assert.ok(!storage.keys().includes(`recordings/${A}/r1/s01_001.wav`), "the draft A deleted stays deleted");
  assert.equal(new TextDecoder().decode((await storage.get("config/invites.json")).body), "new", "what the storage has is kept");
  assert.deepEqual(await restore(storage, copy), { restored: 1, left_out: 0 }, "without a time, everything comes back");
});

test("a restore ends every model test and every series without a published model, also those that are still in the storage", async () => {
  const at = (volunteer, rest) => `volunteers/${volunteer}/${rest}`;
  // s1: a test without a publication; s2: a published test, and one that came to nothing before it and is closed, so that
  // nobody has to close it again; s3: no test yet
  const [open, over, published] = ["s1-0a1b2c3d", "s2-00000000", "s2-ffffffff"];
  const invitations = (test) => [A, B].map((volunteer) => at(volunteer, `model-tests/${test}/invited.json`));
  const proofs = [A, B].flatMap((volunteer) => [
    ...[open, over, published].flatMap((test) => [`model-tests/${test}/answers/2027-01-05.json`, `model-tests/${test}/mails.json`, `model-tests/${test}/heard.json`]),
    ...["s1", "s2", "s3"].flatMap((series) => [`trainings/${series}/mails.json`, `trainings/${series}/2027-01-01.json`]),
  ].map((rest) => at(volunteer, rest)));
  const stays = [...proofs, ...invitations(published), ...[open, over, published].map((test) => `model-tests/${test}.json`),
    `model-tests/${over}-closed.json`, `model-tests/${published}-published.json`, "trainings/s2.json",
    at(A, "consent.json"), at(B, "consent.json"), `recordings/${A}/r1/s01_001.wav`].sort();
  const goes = [...invitations(open), ...invitations(over), "trainings/s1.json", "trainings/s3.json"];
  const filled = async (keys) => {
    const bucket = new Bucket();
    for (const key of keys) await bucket.put(key, key);
    return bucket;
  };
  const all = [...stays, ...goes];
  const copy = await filled(all);
  const before = new Map(copy.objects);

  // all of it is lost, or nothing of this, or a part: the storage ends up the same, and so does a second run
  const draft = `recordings/${A}/r1/s01_001.wav`;
  const parts = {
    everything: [],
    "a draft": all.filter((key) => key !== draft),
    "what belongs to A": all.filter((key) => !key.includes(A)),
    "the records of the tool": all.filter((key) => key.startsWith("volunteers/")),
    "what says that it was published": all.filter((key) => key !== `model-tests/${published}-published.json`),
  };
  for (const [lost, left] of Object.entries(parts)) {
    const storage = await filled(left);
    const deleted = goes.filter((key) => left.includes(key)).length;
    const result = { restored: stays.filter((key) => !left.includes(key)).length, left_out: 0, tests_ended: [open], series_void: 2, ...(deleted ? { deleted } : {}) };
    assert.deepEqual(await restore(storage, copy, { check: true }), result, lost);
    assert.deepEqual(storage.keys(), [...left].sort(), `${lost}: --check changes nothing`);
    storage.puts.length = 0;
    assert.deepEqual(await restore(storage, copy), result, lost);
    assert.deepEqual(storage.keys(), stays, lost);
    assert.ok(!storage.puts.some((key) => left.includes(key)), `${lost}: nothing is overwritten`);
    assert.deepEqual(await restore(storage, copy), { restored: 0, left_out: 0, tests_ended: [open], series_void: 2 }, `${lost}: a second run`);
    assert.deepEqual(storage.keys(), stays, lost);
  }
  assert.deepEqual(copy.objects, before, "the copy is never changed");

  // what the tool wrote after the last copy ends too; a publication that only the storage knows of counts
  const later = await filled([...all, "trainings/s4.json", at(A, "model-tests/s4-12345678/invited.json"), `model-tests/${open}-published.json`]);
  assert.deepEqual(await restore(later, copy), { restored: 0, left_out: 0, tests_ended: ["s4-12345678"], series_void: 2, deleted: 5 });
  assert.deepEqual(later.keys(), [...stays, ...invitations(open), "trainings/s1.json", `model-tests/${open}-published.json`].sort());
});

test("a restore with --keep-tests deletes nothing, and still leaves out what was lost of a test or a series", async () => {
  const invited = (volunteer, test) => `volunteers/${volunteer}/model-tests/${test}/invited.json`;
  const note = (volunteer, series) => `volunteers/${volunteer}/trainings/${series}/mails.json`;
  const draft = `recordings/${A}/r1/s01_001.wav`;
  const all = [draft, "trainings/s1.json", "trainings/s2.json", "trainings/s3.json", "model-tests/s3-ffffffff-published.json",
    ...[A, B].flatMap((volunteer) => [invited(volunteer, "s1-0a1b2c3d"), note(volunteer, "s1"), note(volunteer, "s2"), note(volunteer, "s3")])];
  const copy = new Bucket();
  for (const key of all) await copy.put(key, key);
  const without = async (...lost) => {
    const storage = new Bucket();
    for (const key of all) if (!lost.includes(key)) await storage.put(key, key);
    return storage;
  };
  const small = await without(draft);
  assert.deepEqual(await restore(small, copy, { keepTests: true }), { restored: 1, left_out: 0 });
  assert.deepEqual(small.keys(), [...all].sort(), "the draft is back, and the test and the series go on");

  // an invitation, the record of s2, and the notes of three series are gone: only what cannot count comes back
  const lost = [invited(A, "s1-0a1b2c3d"), "trainings/s2.json", note(A, "s1"), note(A, "s2"), note(A, "s3")];
  const more = await without(...lost);
  const result = { restored: 2, left_out: 0, tests_ended: ["s1-0a1b2c3d"], series_void: 1, notes_left_out: 1 };
  assert.deepEqual(await restore(more, copy, { keepTests: true, check: true }), result);
  assert.deepEqual(await restore(more, copy, { keepTests: true }), result);
  assert.deepEqual(more.keys(), all.filter((key) => !lost.slice(0, 3).includes(key)).sort(),
    "the note about s1 stays out: its record is there, so A would count as told although a choice may be gone");
  assert.deepEqual(await restore(more, copy, { keepTests: true }), { ...result, restored: 0 }, "a second run");
});

test("a restore from an empty copy stops: the tests and series do not end for nothing", async () => {
  const storage = new Bucket();
  await storage.put("trainings/s1.json", "x");
  const copy = new Bucket();
  await copy.put("mirror/missing.json", "{}");
  await assert.rejects(restore(storage, copy), /the copy is empty: there is nothing to bring back/);
  assert.deepEqual(storage.keys(), ["trainings/s1.json"]);
});

test("the deletions of a restore come first: when it stops half-way, no old yes counts", async () => {
  const invited = `volunteers/${A}/model-tests/s1-0a1b2c3d/invited.json`;
  const storage = new Bucket();
  await storage.put(invited, "x");
  const copy = new Bucket();
  await copy.put(`volunteers/${A}/model-tests/s1-0a1b2c3d/answers/2027-01-05.json`, "yes");
  storage.put = async () => { throw new Error("storage: PUT failed with HTTP 503"); };
  await assert.rejects(restore(storage, copy), /503/);
  assert.deepEqual(storage.keys(), []);
});

test("the site, its copy and a restore together: an erased volunteer is gone from both, the rest opens again", async () => {
  const raw = new Bucket();
  const copy = new Bucket();
  const env = {
    STORAGE_KEY, REVIEWERS: "rev@example.org", TAKES: new Encrypted(raw, await importKey(STORAGE_KEY)), sendMail: async () => {},
    ASSETS: { fetch: async () => new Response(SCRIPT) },
  };
  const as = (email) => (path, init = {}) => {
    env.DEV_EMAIL = email;
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    if (init.method === "PUT" && path.includes("/takes/")) init = { ...init, headers: { ...SHOWN, ...init.headers } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, init), env);
  };
  const wav = encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);
  const ids = {};
  for (const name of ["ana", "bea"]) {
    const call = as(`${name}@example.org`);
    await call("/api/consent", { method: "POST", json: consentForm(name) });
    const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
    await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav });
    ids[name] = { volunteer: (await (await call("/api/me")).json()).volunteer, recording: recording.id };
  }
  await idle();
  await mirror(raw, copy);
  assert.ok(![...copy.objects.values()].some(({ bytes }) => Buffer.from(bytes).includes("ana@example.org")), "the copy is encrypted too");

  // the site's own record of the deletion carries its mark, and the copy, which has only the key for the marks, follows it
  await as("ana@example.org")("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  const record = await raw.get(`erasures/${ids.ana.volunteer}.json`);
  assert.match(record.customMetadata.erased, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [\w-]{43}$/);
  assert.ok(record.customMetadata.sealed, "next to the sealed metadata");
  const after = await mirror(raw, copy);
  assert.equal(after.erased, 3, "consent, recording and take");
  assert.equal(after.warning, undefined);
  assert.deepEqual(copy.keys().filter((name) => name.includes(ids.ana.volunteer)), [`erasures/${ids.ana.volunteer}.json`]);
  // a copy with the key of another site follows nothing
  const other = await erasureMarkKey({ STORAGE_KEY: Buffer.alloc(32, 4).toString("base64") });
  await as("bea@example.org")("/api/recordings", { method: "POST", json: { session: 1 } });
  assert.notEqual(MARK_KEY, other);
  assert.ok(!MARK_KEY.includes(STORAGE_KEY.slice(0, 8)), "the key for the marks is not the storage key");

  // the storage is lost; a new, empty one is filled from the copy and the site goes on with the same key
  const fresh = new Bucket();
  await restore(fresh, copy);
  env.TAKES = new Encrypted(fresh, await importKey(STORAGE_KEY));
  const bea = as("bea@example.org");
  const back = await bea(`/api/recordings/${ids.bea.recording}/takes/s01_001`);
  assert.equal(back.status, 200);
  assert.deepEqual(new Uint8Array(await back.arrayBuffer()), new Uint8Array(wav), "bea's take opens again");
  assert.equal((await (await bea("/api/me")).json()).consent.credit_name, "bea");
  assert.deepEqual((await (await as("ana@example.org")("/api/recordings")).json()).recordings, [], "ana stays erased");
});

test("mirror.js: run, check and restore say what they did, in numbers only", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  const options = { markKey: MARK_KEY };
  await storage.put(`recordings/${A}/r1/s01_001.wav`, "take");
  assert.deepEqual(await run(storage, copy, ["check"], options),
    { line: "a run would give: copied 1, erased 0, erased accounts 0, expired 0, waiting 0, newly missing 0, in copy 0", warning: undefined, notice: undefined });
  assert.equal((await run(storage, copy, ["run"], options)).line, "second copy: copied 1, erased 0, erased accounts 0, expired 0, waiting 0, newly missing 0, in copy 1");
  await assert.rejects(run(storage, copy, ["run"]), /ERASURE_MARK_KEY is not set.*mirror\.js key/);
  const fresh = new Bucket();
  assert.equal((await run(fresh, copy, ["restore", "--check"])).line, "a restore would bring back: 1 objects");
  assert.equal((await run(fresh, copy, ["restore", "--lost-at", "2026-12-07T10:00:00Z"])).line, "brought back into the storage: 1 objects");
  // tests and series without a published model end with a restore: the line says how many, which tests to close, and what to do next
  const invited = `volunteers/${A}/model-tests/s1-0a1b2c3d/invited.json`;
  const both = new Bucket();
  for (const key of [invited, "trainings/s1.json", "trainings/s2.json"]) await both.put(key, "x");
  const why = "An answer or a choice given after the last copy may be lost. Close these tests with the tool: s1-0a1b2c3d. "
    + "Announce a new series before the next training";
  assert.equal((await run(new Bucket(), both, ["restore", "--check"])).line, "a restore would bring back: 0 objects. Without a published model, "
    + `so they would end: model tests 1, series of trainings 2. ${why}`, "nothing is left to delete, so nothing about --keep-tests");
  const partly = new Bucket();
  for (const key of [invited, "trainings/s1.json"]) await partly.put(key, "x");
  assert.equal((await run(partly, both, ["restore", "--check"])).line, "a restore would bring back: 0 objects. Without a published model, "
    + `so they would end: model tests 1, series of trainings 2. ${why}. Objects to delete from the storage for that: 2. If you know `
    + "that no answer and no choice is lost, add --keep-tests: then nothing is deleted");
  assert.match((await run(partly, both, ["restore", "--check", "--keep-tests"])).line, /so they would end: model tests 0, series of trainings 1\. (?!.*(?:delete|--keep-tests))/);
  assert.deepEqual(partly.keys(), ["trainings/s1.json", invited], "--check changed nothing");
  await run(partly, both, ["restore", "--keep-tests"]);
  assert.deepEqual(partly.keys(), ["trainings/s1.json", invited]);
  assert.equal((await run(partly, both, ["restore"])).line, "brought back into the storage: 0 objects. Without a published model, so they ended: "
    + `model tests 1, series of trainings 2. ${why}. Objects deleted from the storage for that: 2`);
  assert.deepEqual(partly.keys(), []);
  await assert.rejects(run(storage, copy, ["restore", "--lost-at", "yesterday"]), /usage/);
  await assert.rejects(run(fresh, copy, ["restore", "--chek"]), /Unknown option/);
  await assert.rejects(run(storage, copy, ["delete"]), /usage/);

  // a run that followed deleted accounts says how many, for the admins
  await storage.delete(`recordings/${A}/r1/s01_001.wav`);
  await putRecord(storage, A, Date.now());
  const { line, notice } = await run(storage, copy, ["run"], options);
  assert.equal(line, "second copy: copied 1, erased 1, erased accounts 1, expired 0, waiting 0, newly missing 0, in copy 1");
  assert.match(notice, /followed 1 deleted accounts: 1 of their files left the copy for good.*If nobody did, someone changed the storage/);
  assert.equal((await run(storage, copy, ["run"], options)).notice, undefined, "nothing to say on a night without deleted accounts");
});

test("many objects gone at once, with no deleted account to explain it, is said out loud", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  for (let i = 0; i < 150; i++) await storage.put(`recordings/${A}/r1/s01_${String(i).padStart(3, "0")}.wav`, "take");
  for (let i = 0; i < 150; i++) await storage.put(`recordings/${B}/r2/s01_${String(i).padStart(3, "0")}.wav`, "take");
  await mirror(storage, copy);
  for (const key of storage.keys().filter((name) => name.includes(A))) await storage.delete(key);
  const result = await mirror(storage, copy);
  assert.match(result.warning, /150 of the 300 objects in the copy have disappeared.*about 6 more days/);
  assert.equal(result.waiting, 150);
  assert.equal(copy.keys().filter((name) => name.endsWith(".wav")).length, 300, "and nothing is deleted yet");
  assert.equal((await mirror(storage, copy)).warning, undefined, "said once");
});

test("S3 listings give each object's checksum, which the copy compares", async () => {
  const xml = `<?xml version="1.0"?><ListBucketResult><Contents><Key>queue/a&amp;b/r1</Key><LastModified>2026-12-07T10:00:00.000Z</LastModified>`
    + `<ETag>&quot;9a0364b9e99bb480dd25e1f0284c8555&quot;</ETag><Size>7</Size><StorageClass>STANDARD</StorageClass></Contents>`
    + `<Contents><Key>queue/c/two</Key><ETag>"0cc175b9c0f1b6a831c399e269772661"</ETag><Size>1</Size></Contents>`
    + `<IsTruncated>false</IsTruncated></ListBucketResult>`;
  const bucket = new S3Bucket({ endpoint: "https://s3.example.org", region: "r", bucket: "b", accessKeyId: "id", secretAccessKey: "secret" },
    async () => new Response(xml));
  assert.deepEqual((await bucket.list({ prefix: "queue/" })).objects, [
    { key: "queue/a&b/r1", size: 7, etag: "9a0364b9e99bb480dd25e1f0284c8555" },
    { key: "queue/c/two", size: 1, etag: "0cc175b9c0f1b6a831c399e269772661" },
  ]);
});

// ---- what the review of December 2026 added ----

const hex = (n) => n.toString(16).padStart(16, "0");

test("only a record with the site's mark takes an account out of the copy at once", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  const start = Date.parse("2026-12-01T03:00:00Z");
  const volunteers = [1, 2, 3, 4, 5, 6].map(hex);
  for (const volunteer of volunteers) {
    await storage.put(`volunteers/${volunteer}/consent.json`, "consent");
    await storage.put(`recordings/${volunteer}/r1/s01_001.wav`, "take");
  }
  await mirror(storage, copy, { now: start });

  // Someone who can write to the storage, without any key, deletes five accounts and leaves objects named like
  // the site's records: without a mark, with a made-up one, with the mark of another site, with a real mark
  // copied from another volunteer's record, and with a real mark whose time was changed.
  const [none, madeUp, otherSite, copied, changed, real] = volunteers;
  for (const volunteer of volunteers.slice(0, 5)) {
    await storage.delete([`volunteers/${volunteer}/consent.json`, `recordings/${volunteer}/r1/s01_001.wav`]);
  }
  const at = start + 12 * 3600 * 1000;
  await storage.put(`erasures/${none}.json`, "looks like a record", { customMetadata: { sealed: "x" } });
  await storage.put(`erasures/${madeUp}.json`, "x", { customMetadata: { sealed: "x", erased: `${new Date(at).toISOString()} ${"A".repeat(43)}` } });
  await putRecord(storage, otherSite, at, { key: await erasureMarkKey({ STORAGE_KEY: Buffer.alloc(32, 4).toString("base64") }) });
  await storage.put(`erasures/${copied}.json`, "x", { customMetadata: { sealed: "x", erased: await erasureMark(MARK_KEY, real, new Date(at).toISOString()) } });
  const trueMark = await erasureMark(MARK_KEY, changed, new Date(at - 30 * DAY).toISOString());
  await storage.put(`erasures/${changed}.json`, "x", { customMetadata: { sealed: "x", erased: trueMark.replace("2026-11-01", "2026-12-01") } });

  const night = await mirror(storage, copy, { now: start + DAY });
  assert.deepEqual([night.erased, night.erased_accounts, night.waiting, night.newly_missing], [0, 0, 10, 10]);
  assert.equal(copy.keys().filter((key) => key.endsWith(".wav")).length, 6, "nothing left the copy");
  assert.match(night.warning, /^5 new objects are named like the record of a deleted account without carrying the site's mark/);
  assert.match((await run(storage, copy, ["check"], { markKey: MARK_KEY })).warning || "", /^$/, "said once: they are in the copy now");
  // from there, everything can be brought back
  assert.equal((await restore(new Bucket(), copy)).restored, 17);

  // the sixth account is deleted by the site itself: its record carries the mark
  await storage.delete([`volunteers/${real}/consent.json`, `recordings/${real}/r1/s01_001.wav`]);
  await putRecord(storage, real, start + DAY + 3600 * 1000);
  const next = await mirror(storage, copy, { now: start + 2 * DAY });
  assert.deepEqual([next.erased, next.erased_accounts, next.newly_missing], [2, 1, 0]);
  assert.equal(next.warning, undefined);
  assert.equal(copy.keys().filter((key) => key.endsWith(".wav")).length, 5);
});

test("a record is followed for a week, so an erasure still under way during a run is caught by the next", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  const start = Date.parse("2026-12-01T03:00:00Z");
  for (const key of [`accepted/${A}/r1`, `recordings/${A}/r1/s01_001.wav`, `recordings/${A}/r1/s01_002.wav`, `volunteers/${A}/consent.json`]) {
    await storage.put(key, key);
  }
  await mirror(storage, copy, { now: start });

  // night 1 runs while the account is being deleted: the record is written, the consent is gone, the rest not yet
  await putRecord(storage, A, start + DAY - 60 * 1000);
  await storage.delete(`volunteers/${A}/consent.json`);
  const during = await mirror(storage, copy, { now: start + DAY });
  assert.deepEqual([during.erased, during.erased_accounts], [1, 1]);
  await storage.delete([`accepted/${A}/r1`, `recordings/${A}/r1/s01_001.wav`, `recordings/${A}/r1/s01_002.wav`]);

  // night 2: the record is no longer new, but it is the site's and a day old
  const after = await mirror(storage, copy, { now: start + 2 * DAY });
  assert.deepEqual([after.erased, after.erased_accounts, after.waiting], [3, 1, 0]);
  assert.deepEqual(copy.keys(), [`erasures/${A}.json`, "mirror/missing.json"]);
});

test("an old record does nothing for someone who came back; a copy that was off for weeks still follows", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  const start = Date.parse("2026-12-01T03:00:00Z");
  // A deleted their account a month ago; the copy followed then. A came back and records again.
  await putRecord(storage, A, start - 30 * DAY);
  for (const key of [`volunteers/${A}/consent.json`, `recordings/${A}/r2/recording.json`, `recordings/${A}/r2/s01_001.wav`]) await storage.put(key, key);
  await mirror(storage, copy, { now: start });
  await mirror(storage, copy, { now: start + DAY });
  // a fault (or someone) deletes the new recordings
  await storage.delete([`recordings/${A}/r2/recording.json`, `recordings/${A}/r2/s01_001.wav`]);
  const fault = await mirror(storage, copy, { now: start + 2 * DAY });
  assert.deepEqual([fault.erased, fault.erased_accounts, fault.waiting], [0, 0, 2], "the old record deletes nothing at once");
  assert.ok(copy.keys().includes(`recordings/${A}/r2/s01_001.wav`), "like everyone's, their recordings can be brought back for a week");

  // B deletes their account while the machine is off for three weeks: the first run after that follows it
  await storage.put(`recordings/${B}/r1/s01_001.wav`, "take");
  await mirror(storage, copy, { now: start + 3 * DAY });
  await storage.delete(`recordings/${B}/r1/s01_001.wav`);
  await putRecord(storage, B, start + 4 * DAY);
  const late = await mirror(storage, copy, { now: start + 25 * DAY });
  assert.deepEqual([late.erased, late.erased_accounts], [1, 1], "written since the copy's last run, however long ago");
  assert.ok(!copy.keys().includes(`recordings/${B}/r1/s01_001.wav`));

  // a mark from the future is not the site's clock
  const C = "c".repeat(16);
  await storage.put(`recordings/${C}/r1/s01_001.wav`, "take");
  await mirror(storage, copy, { now: start + 26 * DAY });
  await storage.delete(`recordings/${C}/r1/s01_001.wav`);
  await putRecord(storage, C, start + 60 * DAY);
  const future = await mirror(storage, copy, { now: start + 27 * DAY });
  assert.deepEqual([future.erased, future.waiting], [0, 1]);
});

test("deletions come before copies: a run that stops half-way does them again", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  await storage.put(`recordings/${A}/r1/s01_001.wav`, "take");
  await storage.put(`recordings/${B}/r1/s01_001.wav`, "take");
  await mirror(storage, copy);
  const firstRun = (await (await copy.get("mirror/missing.json")).json()).last_run;
  await storage.delete(`recordings/${A}/r1/s01_001.wav`);
  await putRecord(storage, A, Date.now());

  // the copy's storage fails while the run deletes
  const remove = copy.delete.bind(copy);
  copy.delete = async () => { throw new Error("storage: DELETE failed with HTTP 503"); };
  await assert.rejects(mirror(storage, copy), /503/);
  assert.ok(!copy.keys().includes(`erasures/${A}.json`), "nothing was copied");
  assert.equal((await (await copy.get("mirror/missing.json")).json()).last_run, firstRun, "and the run does not count as one");
  copy.delete = remove;
  const next = await mirror(storage, copy);
  assert.deepEqual([next.erased, next.erased_accounts], [1, 1], "the next run follows the erasure");
  assert.ok(!copy.keys().includes(`recordings/${A}/r1/s01_001.wav`));
});

test("the copy's list of missing objects cannot be used to delete sooner", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  const start = Date.parse("2026-12-01T03:00:00Z");
  for (const name of ["one", "two", "three"]) await storage.put(`recordings/${A}/r1/${name}.wav`, name);
  await storage.put("config/invites.json", "v1");
  await mirror(storage, copy, { now: start });
  for (const name of ["one", "two", "three"]) await storage.delete(`recordings/${A}/r1/${name}.wav`);
  await mirror(storage, copy, { now: start + DAY });

  // whoever can write to the copy changes the list: a time that cannot be one, and one far in the future
  const state = await (await copy.get("mirror/missing.json")).json();
  state.missing[`recordings/${A}/r1/one.wav`] = "never";
  state.missing[`recordings/${A}/r1/two.wav`] = "2099-01-01T00:00:00.000Z";
  state.last_run = "2099-01-01T00:00:00.000Z";
  await copy.put("mirror/missing.json", JSON.stringify(state));
  const run2 = await mirror(storage, copy, { now: start + 2 * DAY });
  assert.deepEqual([run2.expired, run2.waiting], [0, 3]);
  const repaired = await (await copy.get("mirror/missing.json")).json();
  assert.equal(repaired.missing[`recordings/${A}/r1/one.wav`], new Date(start + 2 * DAY).toISOString(), "counted from now: kept longer, never shorter");
  assert.equal(repaired.missing[`recordings/${A}/r1/two.wav`], new Date(start + 2 * DAY).toISOString());
  assert.equal(repaired.missing[`recordings/${A}/r1/three.wav`], new Date(start + DAY).toISOString());
  assert.equal(repaired.last_run, new Date(start + 2 * DAY).toISOString());

  // a list that cannot be read at all: every missing object starts its week again
  await copy.put("mirror/missing.json", "{ not json");
  const run3 = await mirror(storage, copy, { now: start + 9 * DAY });
  assert.deepEqual([run3.expired, run3.waiting, run3.newly_missing], [0, 3, 3]);
  assert.equal(copy.keys().filter((key) => key.endsWith(".wav")).length, 3);
  const run4 = await mirror(storage, copy, { now: start + 16 * DAY });
  assert.deepEqual([run4.expired, run4.waiting], [3, 0]);
});

test("someone who came back keeps the week also when their consent record is deleted in the storage", async () => {
  // The site, its storage and its copy together. Ana deleted her account, came back and records again. Then
  // someone who can write to the storage, without any key, deletes her consent record, hoping that the site's
  // daily clean-up takes her for half-erased, deletes the rest and makes the copy follow at once.
  const { finishErasures } = await import("../src/worker.js");
  const raw = new Bucket();
  const copy = new Bucket();
  const env = {
    STORAGE_KEY, REVIEWERS: "rev@example.org", TAKES: new Encrypted(raw, await importKey(STORAGE_KEY)), sendMail: async () => {},
    ASSETS: { fetch: async () => new Response(SCRIPT) },
  };
  const ana = (path, init = {}) => {
    env.DEV_EMAIL = "ana@example.org";
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    if (init.method === "PUT" && path.includes("/takes/")) init = { ...init, headers: { ...SHOWN, ...init.headers } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, init), env);
  };
  const wav = encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);
  const accept = { method: "POST", json: consentForm() };
  await ana("/api/consent", accept);
  const { volunteer } = await (await ana("/api/me")).json();
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  // an admin invites her again: only that way can she sign in after her deletion
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": new Date().toISOString() } }));
  await ana("/api/consent", accept);
  const recording = await (await ana("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav });
  await idle();
  const start = Date.now();
  await mirror(raw, copy, { now: start + 10 * DAY }); // long after her erasure
  const hers = () => copy.keys().filter((key) => key.includes(volunteer) && !key.startsWith("erasures/"));
  assert.equal(hers().length, 3, "her new consent, recording and take are in the copy");

  await raw.delete(`volunteers/${volunteer}/consent.json`);
  assert.deepEqual(await finishErasures(env, start + 11 * DAY), { finished: 0, markers: 0 }, "the site deletes nothing of hers");
  assert.equal((await (await ana(`/api/recordings/${recording.id}/takes/s01_001`)).arrayBuffer()).byteLength, wav.byteLength);
  const night = await mirror(raw, copy, { now: start + 11 * DAY });
  assert.deepEqual([night.erased, night.erased_accounts, night.waiting], [0, 0, 1], "and the copy keeps what went missing for its week");
  assert.equal(hers().length, 3);
  // even if the rest is deleted in the storage directly, the copy still has it to bring back
  for (const key of raw.keys().filter((name) => name.includes(volunteer) && !name.startsWith("erasures/"))) await raw.delete(key);
  await finishErasures(env, start + 12 * DAY);
  const next = await mirror(raw, copy, { now: start + 12 * DAY });
  assert.deepEqual([next.erased, next.erased_accounts], [0, 0]);
  assert.equal(hers().length, 3);
});

test("a key for the marks that is no key is said at once", async () => {
  await assert.rejects(mirrorWith(new Bucket(), new Bucket(), { markKey: "not-a-key" }), /ERASURE_MARK_KEY is not what mirror\.js key prints/);
});

test("what left the storage is gone from the copy within the days people are told, whatever minute the nightly run starts", async () => {
  // The job starts at some minute between 03:00 and 04:00 (RandomizedDelaySec). A draft is deleted right after
  // the run of day 0; the run of day 1 starts late in its hour and is the first to see it missing.
  const { keepFor } = await import("../src/mirror.js");
  const storage = new Bucket();
  const copy = new Bucket();
  await storage.put("config/invites.json", "list");
  await storage.put(`recordings/${A}/r1/s01_001.wav`, "take");
  const day0 = Date.parse("2026-12-01T03:00:00Z");
  await mirror(storage, copy, { now: day0 });
  const deletedAt = day0 + 60 * 1000;
  await storage.delete(`recordings/${A}/r1/s01_001.wav`);
  const seen = await mirror(storage, copy, { now: day0 + DAY + 55 * 60 * 1000 }); // 03:55
  assert.deepEqual([seen.newly_missing, seen.waiting], [1, 1]);
  // every later night at 03:05: an hour "earlier" than the run that saw it missing
  for (const day of [2, 3, 4, 5, 6]) {
    const night = await mirror(storage, copy, { now: day0 + day * DAY + 5 * 60 * 1000 });
    assert.deepEqual([night.expired, night.waiting], [0, 1], `day ${day}: still there to bring back`);
  }
  const last = day0 + 7 * DAY + 5 * 60 * 1000;
  const gone = await mirror(storage, copy, { now: last });
  assert.deepEqual([gone.expired, gone.waiting], [1, 0], "it does not wait another day");
  assert.ok(last - deletedAt <= site.backup_keep_days * DAY + 3600 * 1000, "gone within the 7 days, give or take the hour of the start");
  assert.ok(!copy.keys().includes(`recordings/${A}/r1/s01_001.wav`));
  // a setting that leaves no time at all never becomes a time in the past
  assert.equal(keepFor(1), 0);
  assert.equal(keepFor(7), 6 * DAY - 2 * 3600 * 1000);
});
