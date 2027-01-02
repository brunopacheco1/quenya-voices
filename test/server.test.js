// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run } from "../admin.js";
import { handler, tidy } from "../server.js";
import { idle } from "../src/background.js";
import { Encrypted, FileBucket, importKey } from "../src/storage.js";
import { checkKey } from "../src/worker.js";
import { encodeWav } from "../public/lib/audio.js";
import { consentForm } from "./consents.js";
import { RATE, take } from "./signals.js";

const SCRIPT = "id\ttext\tsource\tgloss\ns01_001\tAlla!\tbook\t\ns01_002\tAiya!\tbook\t\n";
// What the page sends with every take: the checksum of the script it shows.
const SHOWN = { "X-Script-Sha256": createHash("sha256").update(SCRIPT).digest("hex") };
const KEY = Buffer.alloc(32, 5).toString("base64");

// The real server on a free port, with a folder as storage. On 127.0.0.1, DEV_EMAIL is signed in.
async function setup(t, settings = {}) {
  const folder = await mkdtemp(join(tmpdir(), "qv-server-"));
  const env = {
    STORAGE_KEY: KEY,
    REVIEWERS: "rev@example.org",
    TAKES: new Encrypted(new FileBucket(join(folder, "storage")), await importKey(KEY)),
    sendMail: async () => {},
    receiptRetryMs: [1, 1], // on the site: after a minute, and after ten more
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
    if (init.method === "PUT" && path.includes("/takes/")) init = { ...init, headers: { ...SHOWN, ...init.headers } };
    return fetch(`${site}${path}`, init);
  };
  return { env, folder, call, port: server.address().port };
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
  await call("/api/consent", { method: "POST", json: consentForm() });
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
  await call("/api/consent", { method: "POST", json: consentForm("Ana") });
  const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  const wav = goodTake();
  await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav });

  await assert.rejects(run(env, ["erase"]), /usage/);
  assert.match(await run(env, ["show", " Ana@Example.org "]), /^ana@example\.org: accepted the terms on .*1 recordings with 1 takes \(draft\).*; no language kept; 0 choices about trainings, 0 answers about models$/);
  await call("/api/me/language", { method: "POST", json: { language: "en" } });
  assert.match(await run(env, ["show", "ana@example.org"]), /; uses the site in English; /, "the admin answers by hand, in their language");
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
    /erased \(4 stored objects deleted.*A receipt was e-mailed to them\.$/);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "ana@example.org");
  assert.match(mails[0].text, /was deleted, by us, as you asked\./);
  assert.doesNotMatch(mails[0].text, /privacy\.html|proof of your consent/, "no site address on the server, and nothing was accepted");
  assert.deepEqual((await (await call("/api/recordings")).json()).recordings, []);
  const left = (await env.TAKES.list({ prefix: "" })).objects.map((object) => object.key);
  assert.deepEqual(left.map((key) => key.split("/")[0]).sort(), ["addresses", "erasures"],
    "the record of the deletion, and what ties the address to it for as long as that record is kept");

  // someone who no longer has the mailbox gets no e-mail there; a mail server that is down does not stop the erasure
  await call("/api/consent", { method: "POST", json: consentForm() });
  assert.match(await run(env, ["erase", "ana@example.org", "--yes", "--no-receipt"]), /erased .*No receipt was sent: tell them yourself\.$/);
  assert.equal(mails.filter((mail) => /was deleted/.test(mail.text)).length, 1, "no second receipt of a deletion");
  await call("/api/consent", { method: "POST", json: consentForm() });
  await idle(); // the receipt of that consent has left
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
  const { error, template, values } = await refused.json();
  assert.equal(template, "Too many requests. Try again in {minutes} minutes.");
  assert.equal(error, `Too many requests. Try again in ${values.minutes} minutes.`, "the page can translate it");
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
  // receipts link to legal pages in their language: once it is offered no more, the English page opens
  const gone = await serveStatic(new Request("https://voices.example.org/de/cookies.html"));
  assert.deepEqual([gone.status, gone.headers.get("Location")], [302, "/cookies.html"]);
  for (const path of ["xx/privacy.html", "de/a/b.html"]) assert.equal((await serveStatic(new Request(`https://voices.example.org/${path}`))).status, 404, path);
});

// ---- what the review of December 2026 added ----

// A request with the path exactly as written: fetch() would tidy "./" and "../" away before sending it.
const rawPost = (port, path, json, headers = {}) => new Promise((resolve, reject) => {
  const body = JSON.stringify(json);
  const req = request({ host: "127.0.0.1", port, path, method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers } }, (res) => {
    res.resume();
    res.on("end", () => resolve(res.statusCode));
  });
  req.on("error", reject);
  req.end(body);
});

test("the limits on sign-in count every way of writing the path", async (t) => {
  const { call, port } = await setup(t);
  for (let i = 0; i < 5; i++) assert.equal(await rawPost(port, "/api/auth/./start", { email: `one${i}@example.org` }), 200, "answered like the plain path");
  for (let i = 0; i < 5; i++) assert.equal(await rawPost(port, "/api/auth/x/../start", { email: `two${i}@example.org` }), 200);
  assert.equal(await rawPost(port, "/api/auth/./start", { email: "ana@example.org" }), 429, "and counted like it");
  assert.equal(await rawPost(port, "/api//auth/start", { email: "ana@example.org" }), 401, "a path the sign-in does not answer needs a sign-in");
  assert.equal((await call("/api/auth/start", { method: "POST", json: { email: "ana@example.org" } })).status, 429, "one count for all of them");
  assert.equal(await rawPost(port, "/api/auth/./verify", { email: "ana@example.org", code: "12345678" }), 400, "trying codes has its own count");
});

test("takes are handled a few at a time: one person cannot send more at once than the page ever does", async (t) => {
  const { env, call } = await setup(t, { DEV_EMAIL: "ana@example.org" });
  await call("/api/consent", { method: "POST", json: consentForm() });
  const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  const wav = goodTake();
  // the storage is slow, so the uploads overlap
  const put = env.TAKES.put.bind(env.TAKES);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  env.TAKES.put = async (key, ...rest) => { if (key.endsWith(".wav")) await held; return put(key, ...rest); };
  const uploads = Array.from({ length: 5 }, (_, i) => call(`/api/recordings/${recording.id}/takes/s01_00${1 + (i % 2)}`, { method: "PUT", body: wav })
    .then(async (response) => ({ status: response.status, body: await response.json() })));
  // two are refused at once, while the other three wait for the storage
  const refused = [];
  await Promise.all(uploads.map((upload) => Promise.race([upload, new Promise((resolve) => { setTimeout(resolve, 400); })])
    .then((answer) => { if (answer) refused.push(answer); })));
  assert.deepEqual(refused.map((answer) => answer.status), [429, 429]);
  assert.match(refused[0].body.error, /Too many recordings at once/);
  release();
  const answers = await Promise.all(uploads);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 201, 201, 429, 429]);
  // the turns were given back: the next take is handled, and so is playing one back
  assert.equal((await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: wav })).status, 201);
  assert.equal((await call(`/api/recordings/${recording.id}/takes/s01_001`)).status, 200);
  assert.equal((await call("/api/me")).status, 200, "being refused a turn is not held against the visitor");
});

test("the daily clean-up: a step that fails does not stop the others, and the admins are told", async (t) => {
  const { env } = await setup(t, { ADMINS: "boss@example.org" });
  const mails = [];
  env.sendMail = async (mail) => { mails.push(mail); };
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  assert.deepEqual(await tidy(env), [], "nothing failed");
  assert.equal(mails.length, 0);

  const list = env.TAKES.list.bind(env.TAKES);
  const asked = [];
  env.TAKES.list = async (options) => {
    asked.push(options.prefix);
    if (options.prefix === "recordings/") throw new Error("storage: GET failed with HTTP 503");
    return list(options);
  };
  assert.deepEqual(await tidy(env), ["recordings nobody worked on for a long time: storage: GET failed with HTTP 503"]);
  assert.ok(asked.includes("erasures/") && asked.includes("volunteers/"), "the later steps still ran");
  assert.deepEqual(logged, ["daily clean-up failed (recordings nobody worked on for a long time): storage: GET failed with HTTP 503"]);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "boss@example.org");
  assert.equal(mails[0].subject, "Quenya Voices: the daily clean-up failed");
  assert.match(mails[0].text, /- recordings nobody worked on for a long time: storage: GET failed with HTTP 503/);
  assert.match(mails[0].text, /stays longer/);

  // an error from elsewhere may hold an address: only its kind is written down
  env.TAKES.list = async () => { throw Object.assign(new Error("550 ana@example.org rejected"), { code: "EENVELOPE" }); };
  const failed = await tidy(env);
  assert.deepEqual(failed.map((line) => line.split(":")[0]), ["erasures to finish", "notices to the admins that could not be sent",
    "unused invitations, old sign-in codes and sessions", "recordings nobody worked on for a long time",
    "model tests", "notices before a series of trainings", "unused recordings", "accounts nobody uses"]);
  assert.ok(!`${failed.join(" ")} ${logged.join(" ")} ${mails.at(-1).text}`.includes("ana@example.org"));
});

test("the site does not start with another key than the one its storage was written with", async (t) => {
  const { env, folder } = await setup(t);
  const otherKey = await importKey(Buffer.alloc(32, 6).toString("base64"));
  await checkKey(env); // an empty storage: this key is its key from now on
  await checkKey(env);
  const wrong = { TAKES: new Encrypted(new FileBucket(join(folder, "storage")), otherKey) };
  await assert.rejects(checkKey(wrong), /^Error: STORAGE_KEY is not the key this storage was written with\. Nothing was changed\./);

  // a storage from before this check existed: what is there must open
  const old = join(folder, "old");
  const first = new Encrypted(new FileBucket(old), await importKey(KEY));
  await first.put("config/invites.json", JSON.stringify({ emails: [], invited_at: {} }));
  await assert.rejects(checkKey({ TAKES: new Encrypted(new FileBucket(old), otherKey) }), /STORAGE_KEY is not the key/);
  assert.equal(await first.get("config/key-check.json"), null, "nothing is written with the wrong key");
  await checkKey({ TAKES: first });
  assert.ok(await first.get("config/key-check.json"));
});

test("admin.js is given the address when it asks, never on the command line", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "qv-admin-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const admin = new URL("../admin.js", import.meta.url).pathname;
  // run in an empty folder: without storage settings, the storage is the folder .data there
  const command = (args, input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [admin, ...args], { cwd: folder, env: { PATH: process.env.PATH, STORAGE_KEY: KEY } },
      (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr }));
    child.stdin.end(input || "");
  });
  const onTheLine = await command(["erase", "ana@example.org", "--yes"]);
  assert.equal(onTheLine.code, 1);
  assert.match(onTheLine.stderr, /Do not give the address on the command line/);
  assert.equal(onTheLine.stdout, "");
  const asked = await command(["show"], " Ana@Example.org \n");
  assert.equal(asked.code, 0);
  assert.match(asked.stderr, /E-mail address of the person: /, "the question goes to the terminal, not into the output");
  assert.match(asked.stdout, /^ana@example\.org: never accepted the terms.*0 recordings/);
  assert.equal((await command(["show"], "not an address\n")).code, 1);
  assert.match((await command(["forget"], "ana@example.org\n")).stderr, /usage/);
});

test("erasing with admin.js says what is left to do when recordings had been accepted", async (t) => {
  const mails = [];
  const { env, call } = await setup(t, {
    DEV_EMAIL: "ana@example.org", REVIEWERS: "ana@example.org", ADMINS: "boss@example.org, chief@example.org",
    sendMail: async (mail) => { mails.push(mail); },
  });
  await call("/api/consent", { method: "POST", json: consentForm() });
  const recording = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await call(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const { volunteer } = await (await call("/api/me")).json();
  assert.equal((await call(`/api/review/${volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } })).status, 200);
  await idle();
  mails.length = 0;
  const out = await run(env, ["erase", "ana@example.org", "--yes"]);
  assert.match(out, /A reviewer had accepted recordings of theirs \(the admins were e-mailed this too\):\n- Train the next voice without these recordings/);
  // every admin is told by e-mail too, with the same date: the one at the keyboard may not be the only one
  const notices = mails.filter((mail) => mail.subject === "Quenya Voices: an account with accepted recordings was deleted");
  assert.deepEqual(notices.map((mail) => mail.to).sort(), ["boss@example.org", "chief@example.org"]);
  assert.match(notices[0].text, /stop offering it by \d{1,2} [A-Z][a-z]+ \d{4}/);
  assert.equal(mails.filter((mail) => mail.to === "ana@example.org").length, 1, "and the person gets their receipt");
  assert.deepEqual((await env.TAKES.list({ prefix: "notices/" })).objects, [], "sent to all: nothing is kept to send again");

  // The mail server is down when the admin erases someone: the command tries once, says so, and the notice
  // waits in the storage for the site's daily clean-up.
  await call("/api/consent", { method: "POST", json: consentForm() });
  const second = await (await call("/api/recordings", { method: "POST", json: { session: 1 } })).json();
  await call(`/api/recordings/${second.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await call(`/api/recordings/${second.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  assert.equal((await call(`/api/review/${volunteer}/${second.id}`, { method: "POST", json: { decision: "accept" } })).status, 200);
  await idle();
  t.mock.method(console, "error", () => {});
  const down = { ...env, receiptRetryMs: [], sendMail: async () => { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); } };
  const said = await run(down, ["erase", "ana@example.org", "--yes"]);
  assert.match(said, /\(the admins could NOT all be e-mailed now: the site tries again at its daily clean-up, so tell them yourself if it is urgent\)/);
  assert.match(said, /The receipt could not be e-mailed \(ECONNREFUSED\): tell them yourself\.$/);
  const waiting = (await env.TAKES.list({ prefix: "notices/" })).objects;
  assert.equal(waiting.length, 1);
  // the mail server and the storage's notices/ both refuse: nothing was sent and nothing is kept, and it says so
  const refusing = { ...down, TAKES: Object.create(env.TAKES, { put: { value: async (key, ...rest) => {
    if (key.startsWith("notices/")) throw new Error("storage: PUT failed with HTTP 503");
    return env.TAKES.put(key, ...rest);
  } } }) };
  await env.TAKES.put(`accepted/${volunteer}/again`, "", { customMetadata: { seconds: "1.0", session: "1" } });
  const lost = await run(refusing, ["erase", "ana@example.org", "--yes"]);
  assert.match(lost, /\(the admins could NOT be e-mailed, and the notice could not be kept for the site to send later: tell them yourself\)/);
  assert.equal((await env.TAKES.list({ prefix: "notices/" })).objects.length, 1, "only the earlier one");
  // and with no admin named in the settings, it does not claim that anyone was told
  await env.TAKES.put(`accepted/${volunteer}/once-more`, "", { customMetadata: { seconds: "1.0", session: "1" } });
  const alone = await run({ ...env, ADMINS: "" }, ["erase", "ana@example.org", "--yes", "--no-receipt"]);
  assert.match(alone, /\(no admin is named in ADMINS, so nobody else was told\)/);
  assert.deepEqual((await (await env.TAKES.get(waiting[0].key)).json()).to.sort(), ["boss@example.org", "chief@example.org"]);
  // the site's next clean-up, once the mail server is back and the notice is not fresh any more
  mails.length = 0;
  assert.deepEqual(await tidy(env, Date.now() + 2 * 3600 * 1000), []);
  assert.deepEqual(mails.map((mail) => [mail.to, mail.subject]).sort(), [
    ["boss@example.org", "Quenya Voices: an account with accepted recordings was deleted"],
    ["chief@example.org", "Quenya Voices: an account with accepted recordings was deleted"]]);
  assert.deepEqual((await env.TAKES.list({ prefix: "notices/" })).objects, []);
  assert.match(out, /- If a published model learned from these recordings, stop offering it by \d{1,2} [A-Z][a-z]+ \d{4}/);
  assert.match(out, /A receipt was e-mailed to them\.$/);
});

test("a path hidden in the Host header is counted like any other", async (t) => {
  const { call, port } = await setup(t);
  // without Caddy in front, the server itself must read the address the way its router does
  const hidden = { Host: `127.0.0.1:${port}/api/auth` };
  for (let i = 0; i < 10; i++) assert.equal(await rawPost(port, "/start", { email: `one${i}@example.org` }, hidden), 200, "answered as /api/auth/start");
  assert.equal(await rawPost(port, "/start", { email: "ana@example.org" }, hidden), 429, "and counted as it");
  assert.equal((await call("/api/auth/start", { method: "POST", json: { email: "ana@example.org" } })).status, 429);
  assert.equal(await rawPost(port, "/api/auth/verify", { email: "a@example.org", code: "12345678" }, { Host: "not a host" }), 400, "a Host that is none is refused");
});

test("the daily clean-up finishes an interrupted erasure before it dates old invitations", async (t) => {
  const { env, call } = await setup(t, { DEV_EMAIL: "ana@example.org" });
  const { volunteerId } = await import("../src/worker.js");
  const { erasureMark, erasureMarkKey } = await import("../src/storage.js");
  // an invitation from before the times were kept, and an erasure of that person that stopped half-way
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: {} }));
  await call("/api/consent", { method: "POST", json: consentForm() });
  await call("/api/recordings", { method: "POST", json: { session: 1 } });
  await idle();
  const volunteer = await volunteerId(env, "ana@example.org");
  const erasedAt = new Date().toISOString();
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: erasedAt, reason: "withdrawn" }),
    { plainMetadata: { erased: await erasureMark(await erasureMarkKey(env), volunteer, erasedAt) } });
  await env.TAKES.delete(`volunteers/${volunteer}/consent.json`);

  assert.deepEqual(await tidy(env, Date.now() + 1000), []);
  await idle();
  const left = (await env.TAKES.list({ prefix: "" })).objects.map((object) => object.key).filter((key) => !key.startsWith("stats/"));
  assert.deepEqual(left.filter((key) => key.includes(volunteer)), [`erasures/${volunteer}.json`]);
  assert.deepEqual((await (await env.TAKES.get("config/invites.json")).json()).emails, [], "the erased person is no longer invited");
});
