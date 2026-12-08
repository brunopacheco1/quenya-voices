// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { run } from "../mirror.js";
import worker from "../src/worker.js";
import { idle } from "../src/background.js";
import { mirror, restore } from "../src/mirror.js";
import { Encrypted, S3Bucket, importKey } from "../src/storage.js";
import site from "../site.json" with { type: "json" };
import { encodeWav } from "../public/lib/audio.js";
import { RATE, take } from "./signals.js";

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

test("a run copies what is new or was written again, as it is stored, and nothing else", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  await storage.put(`recordings/${A}/r1/s01_001.wav`, "sealed take", { customMetadata: { sealed: "meta" } });
  await storage.put(`volunteers/${A}/consent.json`, "sealed consent");
  await storage.put("config/invites.json", "v1");
  await storage.put("auth/sessions/abc.json", "a session");
  await storage.put("auth/codes/def.json", "a code");

  assert.deepEqual(await mirror(storage, copy, { check: true }),
    { copied: 3, erased: 0, expired: 0, waiting: 0, newly_missing: 0, in_copy: 0 });
  assert.deepEqual(copy.keys(), [], "check changes nothing");

  assert.deepEqual(await mirror(storage, copy), { copied: 3, erased: 0, expired: 0, waiting: 0, newly_missing: 0, in_copy: 3 });
  assert.deepEqual(copy.keys(), ["config/invites.json", `recordings/${A}/r1/s01_001.wav`, `volunteers/${A}/consent.json`],
    "sign-in codes and sessions are not copied");
  const object = await copy.get(`recordings/${A}/r1/s01_001.wav`);
  assert.equal(new TextDecoder().decode(object.body), "sealed take");
  assert.deepEqual(object.customMetadata, { sealed: "meta" });

  copy.puts.length = 0;
  assert.equal((await mirror(storage, copy)).copied, 0);
  assert.deepEqual(copy.puts, [], "nothing is copied twice");
  await storage.put("config/invites.json", "v2"); // the same size: only the checksum tells
  assert.equal((await mirror(storage, copy)).copied, 1);
  assert.deepEqual(copy.puts, ["config/invites.json"]);
  assert.equal(new TextDecoder().decode((await copy.get("config/invites.json")).body), "v2");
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
  await storage.put(`erasures/${A}.json`, "marker");
  await storage.delete([`recordings/${B}/r3/recording.json`, `recordings/${B}/r3/s01_001.wav`, `queue/${B}/r4`]);

  const next = await mirror(storage, copy, { now: start + DAY });
  assert.deepEqual(next, { copied: 1, erased: 5, expired: 0, waiting: 3, newly_missing: 3, in_copy: 6 });
  assert.ok(!copy.keys().some((key) => key.includes(A) && !key.startsWith("erasures/")), "nothing of A is left in the copy");
  assert.ok(copy.keys().includes(`recordings/${B}/r3/s01_001.wav`), "B's draft can still be brought back");
  const state = await (await copy.get("mirror/missing.json")).json();
  assert.deepEqual(Object.keys(state.missing).sort(), [`queue/${B}/r4`, `recordings/${B}/r3/recording.json`, `recordings/${B}/r3/s01_001.wav`]);

  // one of them comes back (a restore); the others are deleted from the copy when the week is over
  await storage.put(`queue/${B}/r4`, `queue/${B}/r4`);
  assert.equal(site.backup_keep_days, 7);
  const almost = await mirror(storage, copy, { now: start + 7 * DAY });
  assert.deepEqual([almost.expired, almost.waiting, almost.newly_missing], [0, 2, 0]);
  const over = await mirror(storage, copy, { now: start + 8 * DAY });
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

  const lost = new Bucket();
  await assert.rejects(mirror(lost, copy), /the storage is empty, but the copy holds 3 objects: nothing was changed/);
  assert.deepEqual(copy.keys(), before);
  await mirror(new Bucket(), new Bucket()); // a new site with nothing in it yet is no failure

  assert.deepEqual(await restore(lost, copy, { check: true }), { restored: 3, left_out: 0 });
  assert.deepEqual(lost.keys(), []);
  assert.deepEqual(await restore(lost, copy), { restored: 3, left_out: 0 });
  assert.deepEqual(lost.keys(), before, "sign-ins were never in the copy");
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

test("the site, its copy and a restore together: an erased volunteer is gone from both, the rest opens again", async () => {
  const key = Buffer.alloc(32, 3).toString("base64");
  const raw = new Bucket();
  const copy = new Bucket();
  const env = {
    STORAGE_KEY: key, REVIEWERS: "rev@example.org", TAKES: new Encrypted(raw, await importKey(key)), sendMail: async () => {},
    ASSETS: { fetch: async () => new Response("id\ttext\tsource\tgloss\ns01_001\tAlla!\tbook\t\n") },
  };
  const as = (email) => (path, init = {}) => {
    env.DEV_EMAIL = email;
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, init), env);
  };
  const wav = encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);
  const ids = {};
  for (const name of ["ana", "bea"]) {
    const call = as(`${name}@example.org`);
    await call("/api/consent", { method: "POST", json: { agree: true, credit_name: name } });
    const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
    await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav });
    ids[name] = { volunteer: (await (await call("/api/me")).json()).volunteer, recording: recording.id };
  }
  await idle();
  await mirror(raw, copy);
  assert.ok(![...copy.objects.values()].some(({ bytes }) => Buffer.from(bytes).includes("ana@example.org")), "the copy is encrypted too");

  await as("ana@example.org")("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  const after = await mirror(raw, copy);
  assert.equal(after.erased, 3, "consent, recording and take");
  assert.deepEqual(copy.keys().filter((name) => name.includes(ids.ana.volunteer)), [`erasures/${ids.ana.volunteer}.json`]);

  // the storage is lost; a new, empty one is filled from the copy and the site goes on with the same key
  const fresh = new Bucket();
  await restore(fresh, copy);
  env.TAKES = new Encrypted(fresh, await importKey(key));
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
  await storage.put(`recordings/${A}/r1/s01_001.wav`, "take");
  assert.deepEqual(await run(storage, copy, ["check"]),
    { line: "a run would give: copied 1, erased 0, expired 0, waiting 0, newly missing 0, in copy 0", warning: undefined });
  assert.equal((await run(storage, copy, ["run"])).line, "second copy: copied 1, erased 0, expired 0, waiting 0, newly missing 0, in copy 1");
  const fresh = new Bucket();
  assert.equal((await run(fresh, copy, ["restore", "--check"])).line, "a restore would bring back: 1 objects");
  assert.equal((await run(fresh, copy, ["restore", "--lost-at", "2026-12-07T10:00:00Z"])).line, "brought back into the storage: 1 objects");
  await assert.rejects(run(storage, copy, ["restore", "--lost-at", "yesterday"]), /usage/);
  await assert.rejects(run(storage, copy, ["delete"]), /usage/);
});

test("many objects gone at once, with no deleted account to explain it, is said out loud", async () => {
  const storage = new Bucket();
  const copy = new Bucket();
  for (let i = 0; i < 150; i++) await storage.put(`recordings/${A}/r1/s01_${String(i).padStart(3, "0")}.wav`, "take");
  for (let i = 0; i < 150; i++) await storage.put(`recordings/${B}/r2/s01_${String(i).padStart(3, "0")}.wav`, "take");
  await mirror(storage, copy);
  for (const key of storage.keys().filter((name) => name.includes(A))) await storage.delete(key);
  const result = await mirror(storage, copy);
  assert.match(result.warning, /150 of the 300 objects in the copy have disappeared.*7 more days/);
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
