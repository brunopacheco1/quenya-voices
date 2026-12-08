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
import { idle } from "../src/background.js";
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
  const mails = [];
  env.sendMail = async (mail) => { mails.push(mail); };
  assert.match(await run(env, ["erase", "ana@example.org", "--yes"]),
    /erased \(3 stored objects deleted.*A receipt was e-mailed to them\.$/);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "ana@example.org");
  assert.match(mails[0].text, /was deleted, by us, as you asked\./);
  assert.doesNotMatch(mails[0].text, /privacy\.html|proof of your consent/, "no site address on the server, and nothing was accepted");
  assert.deepEqual((await (await call("/api/recordings")).json()).recordings, []);
  const left = (await env.TAKES.list({ prefix: "" })).objects.map((object) => object.key);
  assert.equal(left.length, 1);
  assert.match(left[0], /^erasures\//);

  // someone who no longer has the mailbox gets no e-mail there; a mail server that is down does not stop the erasure
  await call("/api/consent", { method: "POST", json: { agree: true } });
  assert.match(await run(env, ["erase", "ana@example.org", "--yes", "--no-receipt"]), /erased .*No receipt was sent: tell them yourself\.$/);
  assert.equal(mails.filter((mail) => /deleted/.test(mail.subject)).length, 1, "no second receipt of a deletion");
  await call("/api/consent", { method: "POST", json: { agree: true } });
  env.sendMail = async () => { throw Object.assign(new Error("550 ana@example.org rejected"), { code: "EENVELOPE" }); };
  const failed = await run(env, ["erase", "ana@example.org", "--yes"]);
  assert.match(failed, /erased .*The receipt could not be e-mailed \(EENVELOPE\): tell them yourself\.$/);
  assert.doesNotMatch(failed, /550|rejected/, "the mail server's message, which may hold the address, is not shown");
});

test("a visitor can ask for 10 sign-in codes an hour, whatever the address; then the server says to wait", async (t) => {
  const { env, call } = await setup(t);
  let asked = 0;
  const get = env.TAKES.get.bind(env.TAKES);
  env.TAKES.get = (...args) => { asked += 1; return get(...args); };
  for (let i = 0; i < 10; i++) {
    assert.equal((await call("/api/auth/start", { method: "POST", json: { email: `someone${i}@example.org` } })).status, 200);
  }
  await idle(); // what those requests still do after their answers
  const before = asked;
  const refused = await call("/api/auth/start", { method: "POST", json: { email: "ana@example.org" } });
  assert.equal(refused.status, 429);
  assert.match((await refused.json()).error, /Too many requests/);
  assert.ok(Number(refused.headers.get("Retry-After")) > 3000);
  assert.equal(asked, before, "nothing is looked up for a request over the limit");
  assert.equal((await call("/api/auth/verify", { method: "POST", json: { email: "ana@example.org", code: "12345678" } })).status, 400,
    "trying codes has its own count");
  assert.equal((await call("/privacy.html")).status, 200, "pages are not counted");
});

test("a visitor who keeps being refused is stopped before the storage is asked", async (t) => {
  const { env, call } = await setup(t);
  let asked = 0;
  const get = env.TAKES.get.bind(env.TAKES);
  env.TAKES.get = (...args) => { asked += 1; return get(...args); };
  const stranger = { headers: { Cookie: "qv_session=made-up" } };
  for (let i = 0; i < 120; i++) assert.equal((await call("/api/me", stranger)).status, 401);
  assert.equal(asked, 120, "each made-up session is looked up once");
  assert.equal((await call("/api/me", stranger)).status, 429);
  assert.equal((await call("/api/public/stats")).status, 429);
  assert.equal(asked, 120);
});

test("the limits count per visitor: the address Caddy passes on, an IPv6 household as one", async () => {
  const { Limiter, visitorOf } = await import("../src/limit.js");
  assert.equal(visitorOf("203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), visitorOf("2001:0db8:1:2::1"));
  assert.notEqual(visitorOf("2001:db8:1:2::1"), visitorOf("2001:db8:1:3::1"));
  const limiter = new Limiter({ start: [2, 1000] });
  const now = 5000;
  assert.equal(limiter.over("start", "203.0.113.7", now), null);
  limiter.count("start", "203.0.113.7", now);
  limiter.count("start", "203.0.113.7", now);
  assert.deepEqual(limiter.over("start", "203.0.113.7", now + 400), { seconds: 1 });
  assert.equal(limiter.over("start", "203.0.113.8", now), null, "someone else is not held back");
  assert.equal(limiter.over("start", "203.0.113.7", now + 1000), null, "and the count ends");
  assert.ok(![...limiter.counts.keys()].some((name) => name.includes("203.0.113")), "no address is kept, only a keyed hash");
  limiter.over("start", "203.0.113.9", now + 120000);
  assert.equal(limiter.counts.size, 1, "old counts are dropped");
});

test("a broken path is not found, rather than an error of the server", async () => {
  const { serveStatic } = await import("../server.js");
  assert.equal((await serveStatic(new Request("https://voices.example.org/%E0%A4%A"))).status, 404);
  assert.equal((await serveStatic(new Request("https://voices.example.org/..%2f..%2fpackage.json"))).status, 404);
});
