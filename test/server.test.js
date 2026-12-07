// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run } from "../admin.js";
import { handler } from "../server.js";
import { Encrypted, FileBucket, importKey } from "../src/storage.js";
import { encodeWav } from "../public/lib/audio.js";
import { RATE, take } from "./signals.js";

const SCRIPT = "id\ttext\tsource\tgloss\ns01_001\tAlla!\tbook\t\ns01_002\tAiya!\tbook\t\n";
const KEY = Buffer.alloc(32, 5).toString("base64");

// The real server on a free port, with a folder as storage. On 127.0.0.1, DEV_EMAIL is signed in.
async function setup(t, settings = {}) {
  const folder = await mkdtemp(join(tmpdir(), "qv-server-"));
  const env = {
    STORAGE_KEY: KEY,
    REVIEWERS: "rev@example.org",
    TAKES: new Encrypted(new FileBucket(join(folder, "storage")), await importKey(KEY)),
    sendMail: async () => {},
    ASSETS: { fetch: async () => new Response(SCRIPT) },
    ...settings,
  };
  const server = createServer(handler(env));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });
  const site = `http://127.0.0.1:${server.address().port}`;
  const call = (path, init = {}) => {
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return fetch(`${site}${path}`, init);
  };
  return { env, folder, call };
}

const goodTake = () => encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);

test("strangers cannot make the server take in large requests", async (t) => {
  const { call } = await setup(t);
  const large = new Uint8Array(1024 * 1024);
  const upload = await call("/api/recordings/r123456789/takes/s01_001", { method: "PUT", body: large });
  assert.equal(upload.status, 401, "a take is only read from someone signed in");
  assert.deepEqual(await upload.json(), { error: "Not signed in." });
  const other = await call("/api/auth/start", { method: "POST", body: large });
  assert.equal(other.status, 413, "everything else is small");
  assert.equal((await call("/api/auth/start", { method: "POST", json: { email: "ana@example.org" } })).status, 200);
});

test("a signed-in volunteer uploads takes; other requests of theirs stay small too", async (t) => {
  const { call } = await setup(t, { DEV_EMAIL: "ana@example.org" });
  await call("/api/consent", { method: "POST", json: { agree: true } });
  const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  const wav = goodTake();
  assert.ok(wav.byteLength > 150 * 1024);
  assert.equal((await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav })).status, 201);
  const back = await call(`/api/recordings/${recording.id}/takes/s01_001`);
  assert.equal((await back.arrayBuffer()).byteLength, wav.byteLength);
  const large = new Uint8Array(1024 * 1024);
  assert.equal((await call("/api/me/name", { method: "POST", body: large })).status, 413);
  assert.equal((await call(`/api/recordings/${recording.id}/takes/s01_002`, { method: "PUT", body: new Uint8Array(14 * 1024 * 1024) })).status, 413);
});

test("admin.js: the admin exports and erases the data of someone who cannot sign in", async (t) => {
  const { env, folder, call } = await setup(t, { DEV_EMAIL: "ana@example.org" });
  await call("/api/consent", { method: "POST", json: { agree: true, credit_name: "Ana" } });
  const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  const wav = goodTake();
  await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav });

  await assert.rejects(run(env, ["erase"]), /usage/);
  assert.match(await run(env, ["show", " Ana@Example.org "]), /^ana@example\.org: accepted the terms on .*1 recordings with 1 takes \(draft\)/);
  assert.match(await run(env, ["show", "nobody@example.org"]), /never accepted the terms.*0 recordings/);

  const out = join(folder, "export");
  assert.match(await run(env, ["export", "ana@example.org", out]), /1 takes written/);
  const data = JSON.parse(await readFile(join(out, "my-data.json"), "utf8"));
  assert.equal(data.consent.credit_name, "Ana");
  const file = data.recordings[0].takes[0].file;
  assert.deepEqual(new Uint8Array(await readFile(join(out, file))), new Uint8Array(wav), "the take, decrypted");
  await assert.rejects(run(env, ["export", "ana@example.org", out]), /EEXIST/, "never into an existing folder");

  assert.match(await run(env, ["erase", "ana@example.org"]), /Nothing was erased/);
  assert.equal((await call("/api/recordings")).status, 200);
  assert.match(await run(env, ["erase", "ana@example.org", "--yes"]), /erased \(3 stored objects deleted/);
  assert.deepEqual((await (await call("/api/recordings")).json()).recordings, []);
  const left = (await env.TAKES.list({ prefix: "" })).objects.map((object) => object.key);
  assert.equal(left.length, 1);
  assert.match(left[0], /^erasures\//);
});
