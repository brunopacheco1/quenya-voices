// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import worker, { finishErasures, removeOld } from "../src/worker.js";
import { idle } from "../src/background.js";
import { OFFERED, textsIn } from "../src/languages.js";
import { Encrypted, FileBucket, importKey } from "../src/storage.js";
import { consentForm } from "./consents.js";

const SITE = "https://voices.example.org";

async function setup(t) {
  const folder = await mkdtemp(join(tmpdir(), "qv-auth-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const env = {
    ADMINS: "admin@example.org",
    STORAGE_KEY: Buffer.alloc(32, 7).toString("base64"),
    TAKES: new Encrypted(new FileBucket(folder), await importKey(Buffer.alloc(32, 7).toString("base64"))),
    mails: [],
    sendMail: async (mail) => { env.mails.push(mail); },
    ASSETS: { fetch: async () => new Response("page") },
  };
  const call = async (path, { json, cookie } = {}) => {
    const response = await worker.fetch(new Request(`${SITE}${path}`, {
      method: json ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: json && JSON.stringify(json),
    }), env);
    await idle(); // the code is sent after the answer
    return response;
  };
  const lastCode = () => /(\d{4} \d{4})\./.exec(env.mails.at(-1).text)[1].replace(" ", "");
  // Signs in and returns the session cookie ("name=value").
  const signIn = async (email) => {
    await call("/api/auth/start", { json: { email } });
    const response = await call("/api/auth/verify", { json: { email, code: lastCode() } });
    assert.equal(response.status, 200);
    return response.headers.get("Set-Cookie").split(";")[0];
  };
  return { env, folder, call, lastCode, signIn };
}

test("an invited address gets a code by e-mail and signs in with it", async (t) => {
  const { env, call, lastCode } = await setup(t);
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  assert.equal((await call("/api/me")).status, 401);

  assert.equal((await call("/api/auth/start", { json: { email: " Ana@Example.org " } })).status, 200);
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, "ana@example.org");
  assert.equal(env.mails[0].subject, "Your Quenya Voices sign-in code", "the code is not in the subject, which mail providers keep in their lists");
  const response = await call("/api/auth/verify", { json: { email: "ana@example.org", code: lastCode() } });
  assert.equal(response.status, 200);
  const setCookie = response.headers.get("Set-Cookie");
  assert.match(setCookie, /^__Host-qv_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);

  const me = await (await call("/api/me", { cookie: setCookie.split(";")[0] })).json();
  assert.equal(me.email, "ana@example.org");
});

test("strangers get the same answer but no e-mail", async (t) => {
  const { env, call } = await setup(t);
  const response = await call("/api/auth/start", { json: { email: "stranger@example.org" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sent: true });
  assert.equal(env.mails.length, 0);
  assert.equal((await call("/api/auth/start", { json: { email: "not an address" } })).status, 400);
});

test("a code works once, for 5 tries at most, and codes are limited to 3 an hour", async (t) => {
  const { env: { mails }, call, lastCode } = await setup(t);
  const email = "admin@example.org"; // admins are always invited
  await call("/api/auth/start", { json: { email } });
  const code = lastCode();
  assert.match(code, /^\d{8}$/);
  const wrong = String((Number(code) + 1) % 1e8).padStart(8, "0");
  assert.equal((await call("/api/auth/verify", { json: { email, code: code.slice(0, 6) } })).status, 400, "6 digits are not enough");
  for (let i = 0; i < 5; i++) assert.equal((await call("/api/auth/verify", { json: { email, code: wrong } })).status, 400);
  assert.equal((await call("/api/auth/verify", { json: { email, code } })).status, 400, "locked after 5 wrong tries");

  await call("/api/auth/start", { json: { email } });
  assert.equal((await call("/api/auth/verify", { json: { email, code: lastCode() } })).status, 200);
  assert.equal((await call("/api/auth/verify", { json: { email, code: lastCode() } })).status, 400, "used up");
  assert.equal((await call("/api/auth/start", { json: { email } })).status, 200, "third code in an hour");
  const before = mails.length;
  const fourth = await call("/api/auth/start", { json: { email } });
  assert.equal(fourth.status, 200, "the same answer as for strangers");
  assert.deepEqual(await fourth.json(), { sent: true });
  assert.equal(mails.length, before, "but no fourth code in an hour");
});

test("many tries at the same time still get only 5 tries", async (t) => {
  const { env, call, lastCode } = await setup(t);
  const email = "admin@example.org";
  await call("/api/auth/start", { json: { email } });
  const code = lastCode();
  const guesses = Array.from({ length: 200 }, (_, i) => String(i).padStart(8, "0")).filter((g) => g !== code);
  guesses.push(code); // the right one last: by then the 5 tries are used up
  const answers = await Promise.all(guesses.map((guess) => call("/api/auth/verify", { json: { email, code: guess } })));
  assert.equal(answers.filter((answer) => answer.status === 200).length, 0);
  assert.ok(env.mails.length === 1);
});

test("a mail server failure gives the same answer and logs no address", async (t) => {
  const { env, call } = await setup(t);
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  env.sendMail = async () => { throw Object.assign(new Error("550 admin@example.org rejected"), { code: "EENVELOPE" }); };
  const response = await call("/api/auth/start", { json: { email: "admin@example.org" } });
  assert.equal(response.status, 200);
  await idle();
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /@/);
});

test("signing out, removing the invitation, or erasing the account ends the session", async (t) => {
  const { env, call, signIn } = await setup(t);
  const admin = await signIn("admin@example.org");
  await call("/api/admin/invites", { json: { email: "bea@example.org" }, cookie: admin });

  const bea = await signIn("bea@example.org");
  assert.equal((await call("/api/me", { cookie: bea })).status, 200);
  const out = await call("/api/auth/signout", { json: {}, cookie: bea });
  assert.match(out.headers.get("Set-Cookie"), /^__Host-qv_session=; .*Max-Age=0/);
  assert.equal((await call("/api/me", { cookie: bea })).status, 401);

  const again = await signIn("bea@example.org");
  await worker.fetch(new Request(`${SITE}/api/admin/invites`, {
    method: "DELETE", headers: { Cookie: admin }, body: JSON.stringify({ email: "bea@example.org" }),
  }), env);
  assert.equal((await call("/api/me", { cookie: again })).status, 401, "invitation removed");

  await call("/api/admin/invites", { json: { email: "bea@example.org" }, cookie: admin });
  const third = await signIn("bea@example.org");
  const erased = await worker.fetch(new Request(`${SITE}/api/me`, {
    method: "DELETE", headers: { Cookie: third }, body: JSON.stringify({ confirm: "delete" }),
  }), env);
  assert.equal((await erased.json()).invitation, "removed");
  assert.equal((await call("/api/me", { cookie: third })).status, 401);
  assert.deepEqual((await (await call("/api/admin/invites", { cookie: admin })).json()).invites, []);
  const sessions = await env.TAKES.list({ prefix: "auth/sessions/" });
  const left = await Promise.all(sessions.objects.map(async (o) => (await (await env.TAKES.get(o.key)).json()).email));
  assert.deepEqual(left, ["admin@example.org"], "bea's session records are deleted, not only refused");
  const codes = await env.TAKES.list({ prefix: "auth/codes/" });
  assert.equal(codes.objects.length, 1, "only the admin's code record is left");
});

test("at most 10 codes a day", async (t) => {
  const { env, call } = await setup(t);
  const { startSignIn } = await import("../src/auth.js");
  const start = Date.parse("2026-12-01T00:00:00Z");
  for (let i = 0; i < 12; i++) { // one every 30 minutes: never more than 3 in an hour
    await startSignIn(env, { email: "admin@example.org" }, start + i * 30 * 60 * 1000);
    await idle();
  }
  assert.equal(env.mails.length, 10);
  await startSignIn(env, { email: "admin@example.org" }, start + 25 * 3600 * 1000);
  await idle();
  assert.equal(env.mails.length, 11, "again the next day");
  assert.ok(call);
});

test("neither the answer nor the work before it tells who is invited", async (t) => {
  const { env, call, lastCode } = await setup(t);
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  const ops = [];
  const real = env.TAKES;
  env.TAKES = new Proxy(real, {
    get: (target, name) => (["get", "put", "delete", "list"].includes(name)
      ? (...args) => { ops.push(name); return target[name](...args); } : target[name]),
  });
  const { startSignIn, verifySignIn } = await import("../src/auth.js");
  const request = new Request(`${SITE}/api/auth/verify`);

  // asking for a code: the answer is there before anything was written or sent
  for (const email of ["ana@example.org", "stranger@example.org"]) {
    const sent = env.mails.length;
    assert.deepEqual((await startSignIn(env, { email })).body, { sent: true });
    assert.ok(!ops.includes("put"), "nothing written before the answer");
    assert.equal(env.mails.length, sent, "nothing sent before the answer");
    await idle();
    ops.length = 0;
  }
  assert.equal(env.mails.length, 1);

  // a wrong code: one read and one write, whether a code is waiting for the address or not
  const wrong = String((Number(lastCode()) + 1) % 1e8).padStart(8, "0");
  const work = {};
  for (const email of ["ana@example.org", "stranger@example.org"]) {
    ops.length = 0;
    assert.equal((await verifySignIn(env, { email, code: wrong }, request)).status, 400);
    work[email] = ops.join();
  }
  assert.equal(work["ana@example.org"], "get,put");
  assert.equal(work["stranger@example.org"], work["ana@example.org"]);
  assert.equal((await call("/api/auth/verify", { json: { email: "ana@example.org", code: lastCode() } })).status, 200);
});

test("on plain http://localhost the cookie has no __Host- prefix, which browsers refuse there", async (t) => {
  const { env, lastCode } = await setup(t);
  const local = (path, json, cookie) => worker.fetch(new Request(`http://localhost:8787${path}`, {
    method: json ? "POST" : "GET", headers: cookie ? { Cookie: cookie } : {}, body: json && JSON.stringify(json),
  }), env);
  await local("/api/auth/start", { email: "admin@example.org" });
  await idle();
  const response = await local("/api/auth/verify", { email: "admin@example.org", code: lastCode() });
  const setCookie = response.headers.get("Set-Cookie");
  assert.match(setCookie, /^qv_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400$/);
  assert.equal((await local("/api/me", null, setCookie.split(";")[0])).status, 200);
  // and a cookie under the old name is not taken on HTTPS
  const https = await worker.fetch(new Request(`${SITE}/api/me`, { headers: { Cookie: setCookie.split(";")[0] } }), env);
  assert.equal(https.status, 401);
});

test("unused invitations and expired sessions are deleted", async (t) => {
  const { env, call, signIn } = await setup(t);
  const { changeInvite, listInvites } = await import("../src/invites.js");
  const { volunteerId } = await import("../src/worker.js");
  const old = Date.parse("2026-01-10T12:00:00Z");
  await changeInvite(env, "never@example.org", true, old);
  await changeInvite(env, "used@example.org", true, old);
  await changeInvite(env, "new@example.org", true, Date.parse("2026-09-01T12:00:00Z"));
  await env.TAKES.put(`volunteers/${await volunteerId(env, "used@example.org")}/consent.json`, "{}");
  const cookie = await signIn("admin@example.org");
  const now = Date.parse("2026-10-18T12:00:00Z");
  assert.equal(await removeOld(env, now), 1);
  assert.deepEqual(await listInvites(env), ["new@example.org", "used@example.org"], "6 months without accepting the terms");
  const keys = async (prefix) => (await env.TAKES.list({ prefix })).objects.map((o) => o.key);
  assert.equal((await keys("auth/sessions/")).length, 1, "the session is still valid");
  await removeOld(env, Date.now() + 31 * 24 * 3600 * 1000);
  assert.deepEqual(await keys("auth/sessions/"), []);
  assert.deepEqual(await keys("auth/codes/"), []);
  assert.ok(cookie && call);
});

test("reviewers and admins stay signed in for a day, volunteers for 30", async (t) => {
  const { env, call, lastCode } = await setup(t);
  env.REVIEWERS = "rev@example.org";
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  const now = Date.now();
  for (const [email, days] of [["ana@example.org", 30], ["admin@example.org", 1], ["rev@example.org", 1]]) {
    await call("/api/auth/start", { json: { email } });
    const response = await call("/api/auth/verify", { json: { email, code: lastCode() } });
    assert.match(response.headers.get("Set-Cookie"), new RegExp(`Max-Age=${days * 86400};`), email);
  }
  const sessions = await env.TAKES.list({ prefix: "auth/sessions/" });
  const lasting = await Promise.all(sessions.objects.map(async (o) => {
    const record = await (await env.TAKES.get(o.key)).json();
    return [record.email, Math.round((Date.parse(record.expires_at) - now) / 86400000)];
  }));
  assert.deepEqual(lasting.sort(), [["admin@example.org", 1], ["ana@example.org", 30], ["rev@example.org", 1]],
    "the server ends the session too, not only the cookie");
});

test("two changes of the invitation list at the same time are both kept", async (t) => {
  const { env } = await setup(t);
  const { changeInvite, listInvites } = await import("../src/invites.js");
  await changeInvite(env, "gone@example.org", true);
  await Promise.all([
    changeInvite(env, "gone@example.org", false),
    changeInvite(env, "new@example.org", true),
    changeInvite(env, "other@example.org", true),
  ]);
  assert.deepEqual(await listInvites(env), ["new@example.org", "other@example.org"], "the removed address does not come back");
});

// ---- what the review of December 2026 added ----

test("signing in keeps the month, not the day, of the last sign-in", async (t) => {
  const { env, signIn } = await setup(t);
  const { volunteerId } = await import("../src/worker.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  await signIn("ana@example.org");
  const seen = await (await env.TAKES.get(`volunteers/${await volunteerId(env, "ana@example.org")}/seen.json`)).json();
  assert.deepEqual(seen, { month: new Date().toISOString().slice(0, 7) });
});

test("the times codes were sent are dropped after a day, and the record with them", async (t) => {
  const { env, call } = await setup(t);
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  const [{ key }] = (await env.TAKES.list({ prefix: "auth/codes/" })).objects;
  const hour = 3600 * 1000;
  const at = Date.now() + 100 * hour; // the code itself has long expired
  const ago = (hours) => new Date(at - hours * hour).toISOString();
  const record = await (await env.TAKES.get(key)).json();
  await env.TAKES.put(key, JSON.stringify({ ...record, sent: [ago(26), ago(25), ago(1)] }));
  await removeOld(env, at);
  assert.deepEqual((await (await env.TAKES.get(key)).json()).sent, [ago(1)], "only the last day is needed for the daily limit");
  await removeOld(env, at + 22 * hour);
  assert.ok(await env.TAKES.get(key), "not yet a day old");
  await removeOld(env, at + 24 * hour);
  assert.equal(await env.TAKES.get(key), null, "a day after the last code, nothing is left: never kept for more than two days");
});

test("a wrong try for an address that got no code keeps nothing about the address or the code", async (t) => {
  const { env, call } = await setup(t);
  const { createHash } = await import("node:crypto");
  const decoy = async () => (await (await env.TAKES.get("auth/decoy.json")).json()).code_hash;
  assert.equal((await call("/api/auth/verify", { json: { email: "stranger@example.org", code: "12345678" } })).status, 400);
  const first = await decoy();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, createHash("sha256").update("stranger@example.org:12345678").digest("hex"));
  await call("/api/auth/verify", { json: { email: "stranger@example.org", code: "12345678" } });
  assert.notEqual(await decoy(), first, "the same try writes other bytes each time");
});

test("an invitation stored without a date gets one, so that it can run out like the others", async (t) => {
  const { env } = await setup(t);
  const { invitations, listInvites } = await import("../src/invites.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["old@example.org", "dated@example.org"],
    invited_at: { "dated@example.org": "2026-11-01T00:00:00.000Z" } }));
  const now = Date.parse("2026-12-12T03:00:00Z");
  assert.equal(await removeOld(env, now), 0);
  assert.deepEqual(await invitations(env), [
    { email: "old@example.org", invited_at: "2026-12-12T03:00:00.000Z" },
    { email: "dated@example.org", invited_at: "2026-11-01T00:00:00.000Z" },
  ], "counted from the day the rule came");
  assert.equal(await removeOld(env, Date.parse("2027-05-15T03:00:00Z")), 1);
  assert.deepEqual(await listInvites(env), ["old@example.org"]);
  assert.equal(await removeOld(env, Date.parse("2027-06-13T03:00:00Z")), 1);
  assert.deepEqual(await listInvites(env), []);
});

test("a sign-in that arrives while the account is being deleted leaves no session behind", async (t) => {
  const { env, call, lastCode, signIn } = await setup(t);
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": new Date().toISOString() } }));
  const cookie = await signIn("ana@example.org");
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  const code = lastCode();

  // the deletion is under way (the storage is slow) when the code is typed in another window
  const remove = env.TAKES.delete.bind(env.TAKES);
  let started;
  let go;
  const erasing = new Promise((resolve) => { started = resolve; });
  const paused = new Promise((resolve) => { go = resolve; });
  env.TAKES.delete = async (keys) => { started(); await paused; return remove(keys); };
  const deletion = worker.fetch(new Request(`${SITE}/api/me`, {
    method: "DELETE", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ confirm: "delete" }),
  }), env);
  await erasing;
  const second = worker.fetch(new Request(`${SITE}/api/auth/verify`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "ana@example.org", code }),
  }), env);
  await new Promise((resolve) => { setTimeout(resolve, 30); }); // time for the sign-in to wait behind the deletion
  go();
  assert.equal((await deletion).status, 200);
  assert.equal((await second).status, 400, "the invitation is gone: no session");
  env.TAKES.delete = remove;
  await idle();
  const keys = async (prefix) => (await env.TAKES.list({ prefix })).objects.map((object) => object.key);
  assert.deepEqual(await keys("auth/sessions/"), [], "no session record, with its address, stays behind");
  assert.deepEqual(await keys("volunteers/"), [], "nor the month of a sign-in");
});

// A request with any method, a JSON body and a session cookie.
const send = (env, method, path, json, cookie) => worker.fetch(new Request(`${SITE}${path}`, {
  method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(json),
}), env);
const sessionAddresses = async (env) => Promise.all((await env.TAKES.list({ prefix: "auth/sessions/" })).objects
  .map(async (object) => (await (await env.TAKES.get(object.key)).json()).email));
// The storage refuses every deletion and the new invitation list, until the returned function is called.
function refuse(env) {
  const remove = env.TAKES.delete.bind(env.TAKES);
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.delete = async () => { throw new Error("storage: DELETE failed with HTTP 503"); };
  env.TAKES.put = async (key, ...rest) => {
    if (key === "config/invites.json") throw new Error("storage: PUT failed with HTTP 503");
    return put(key, ...rest);
  };
  return () => { env.TAKES.delete = remove; env.TAKES.put = put; };
}

test("the record of a deletion ends the invitation and every sign-in at once, also when the storage refuses the rest", async (t) => {
  const { env, call, signIn } = await setup(t);
  env.receiptRetryMs = [1, 1];
  t.mock.method(console, "error", () => {});
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-11-01T00:00:00.000Z" } }));
  const phone = await signIn("ana@example.org");
  const laptop = await signIn("ana@example.org");

  const works = refuse(env);
  const answer = await send(env, "DELETE", "/api/me", { confirm: "delete" }, laptop);
  works();
  await idle();
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).pending, true);
  assert.match(answer.headers.get("Set-Cookie"), /^__Host-qv_session=; .*Max-Age=0/);
  // everything is still in the storage, and counts for nothing
  assert.deepEqual(await sessionAddresses(env), ["ana@example.org", "ana@example.org"]);
  assert.deepEqual((await (await env.TAKES.get("config/invites.json")).json()).emails, ["ana@example.org"]);
  assert.equal((await call("/api/me", { cookie: phone })).status, 401, "her other device is signed out");
  assert.equal((await call("/api/me", { cookie: laptop })).status, 401);
  const before = env.mails.length;
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  assert.equal(env.mails.length, before, "and no code is sent to an invitation the deletion has ended");

  // an admin invites her again, before the clean-up has run: a new invitation. What is from before stays ended
  const admin = await signIn("admin@example.org");
  await call("/api/admin/invites", { json: { email: "ana@example.org" }, cookie: admin });
  assert.equal((await call("/api/me", { cookie: phone })).status, 401, "a session from before the deletion does not come back to life");
  const fresh = await signIn("ana@example.org");
  assert.equal((await call("/api/me", { cookie: fresh })).status, 200);

  // the clean-up takes the old sessions, with her address, out of the storage; what is new stays
  assert.deepEqual(await finishErasures(env, Date.now() + 1000), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual((await sessionAddresses(env)).sort(), ["admin@example.org", "ana@example.org"]);
  assert.deepEqual((await (await env.TAKES.get("config/invites.json")).json()).emails, ["ana@example.org"]);
  assert.equal((await call("/api/me", { cookie: fresh })).status, 200);
  assert.deepEqual(await finishErasures(env, Date.now() + 2000), { finished: 0, markers: 0 });
});

test("an admin's end of an invitation holds, also when the storage refuses the new list", async (t) => {
  const { env, call, signIn } = await setup(t);
  env.receiptRetryMs = [1, 1];
  t.mock.method(console, "error", () => {});
  const admin = await signIn("admin@example.org");
  await call("/api/admin/invites", { json: { email: "ana@example.org" }, cookie: admin });
  const ana = await signIn("ana@example.org");
  assert.equal((await call("/api/consent", { json: consentForm(), cookie: ana })).status, 201);
  await idle();

  const works = refuse(env);
  const ended = await send(env, "DELETE", "/api/admin/invites", { email: "ana@example.org", data: "erase" }, admin);
  works();
  await idle();
  assert.deepEqual(await ended.json(), { invites: ["ana@example.org"], erased: true, pending: true });
  // she is still on the list, and cannot get in: not with her session, not with a new code
  assert.equal((await call("/api/me", { cookie: ana })).status, 401);
  assert.equal((await call("/api/consent", { json: consentForm(), cookie: ana })).status, 401);
  const before = env.mails.length;
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  assert.equal(env.mails.length, before);

  env.mails.length = 0;
  assert.deepEqual(await finishErasures(env, Date.now() + 1000), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual((await (await call("/api/admin/invites", { cookie: admin })).json()).invites, []);
  assert.deepEqual(await sessionAddresses(env), ["admin@example.org"]);
  const receipt = env.mails.find((mail) => mail.to === "ana@example.org");
  assert.match(receipt.text, /by us, because your invitation was ended\. It could not all be deleted at that moment: the site finished on /);
});

test("sign-ins that a deletion could not delete are deleted later, also when nothing else is left", async (t) => {
  const { env, call, signIn } = await setup(t);
  env.receiptRetryMs = [1, 1];
  t.mock.method(console, "error", () => {});
  const admin = await signIn("admin@example.org");
  await call("/api/admin/invites", { json: { email: "ana@example.org" }, cookie: admin });
  const phone = await signIn("ana@example.org");
  const laptop = await signIn("ana@example.org");
  // the storage refuses only the deletes under auth/: the invitation goes, her sessions stay
  const remove = env.TAKES.delete.bind(env.TAKES);
  env.TAKES.delete = async (keys) => {
    if ([keys].flat().some((key) => key.startsWith("auth/"))) throw new Error("storage: DELETE failed with HTTP 503");
    return remove(keys);
  };
  const answer = await send(env, "DELETE", "/api/me", { confirm: "delete" }, laptop);
  env.TAKES.delete = remove;
  await idle();
  const said = await answer.json();
  assert.deepEqual([said.deleted, said.pending], [true, true]);
  const receipt = env.mails.at(-1).text;
  assert.match(receipt, /Once that is done, the site has not kept your e-mail address\. This is the last e-mail it sends you\./);
  assert.equal((await sessionAddresses(env)).filter((address) => address === "ana@example.org").length, 2);

  env.mails.length = 0;
  assert.deepEqual(await finishErasures(env, Date.now() + 1000), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual(await sessionAddresses(env), ["admin@example.org"], "her address is no longer in the storage");
  assert.deepEqual(env.mails, [], "nobody to write to: her address is not kept");
  // invited again much later: the phone she never signed out of stays signed out
  await call("/api/admin/invites", { json: { email: "ana@example.org" }, cookie: admin });
  assert.equal((await call("/api/me", { cookie: phone })).status, 401);
});

test("a reviewer's sign-in that waited behind the deletion of their own account is not over at once", async (t) => {
  const { env, call, lastCode, signIn } = await setup(t);
  env.REVIEWERS = "rev@example.org";
  const cookie = await signIn("rev@example.org");
  await call("/api/auth/start", { json: { email: "rev@example.org" } });
  const code = lastCode();
  // the deletion is under way (the storage is slow) when the code is typed in another window
  const remove = env.TAKES.delete.bind(env.TAKES);
  let started;
  let go;
  const erasing = new Promise((resolve) => { started = resolve; });
  const paused = new Promise((resolve) => { go = resolve; });
  env.TAKES.delete = async (keys) => { started(); await paused; return remove(keys); };
  const deletion = send(env, "DELETE", "/api/me", { confirm: "delete" }, cookie);
  await erasing;
  const second = send(env, "POST", "/api/auth/verify", { email: "rev@example.org", code });
  await new Promise((resolve) => { setTimeout(resolve, 30); }); // the sign-in waits behind the deletion
  go();
  assert.equal((await deletion).status, 200);
  const signedIn = await second;
  env.TAKES.delete = remove;
  await idle();
  assert.equal(signedIn.status, 200, "they are named in the settings: they may sign in again");
  const fresh = signedIn.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/me", { cookie: fresh })).status, 200, "and the new session is from after the deletion");
  assert.equal((await call("/api/me", { cookie })).status, 401, "the one from before it is over");
});

// ---- the languages of the site ----

// A language that the site need not offer: what is kept with an account stays as it is.
const KEPT = "pt";

test("the code is e-mailed in the language of the page that asked, which is stored nowhere", async (t) => {
  const { env, call } = await setup(t);
  const ask = async (language) => {
    await env.TAKES.delete((await env.TAKES.list({ prefix: "auth/codes/" })).objects.map(({ key }) => key)); // 3 an hour
    env.mails.length = 0;
    const answer = await call("/api/auth/start", { json: { email: "admin@example.org", language } });
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { sent: true }, "the same answer in any language");
    const [{ key }] = (await env.TAKES.list({ prefix: "auth/codes/" })).objects;
    assert.deepEqual(Object.keys(await (await env.TAKES.get(key)).json()), ["code_hash", "expires_at", "attempts", "sent"]);
    return env.mails[0];
  };
  for (const language of OFFERED) {
    const words = textsIn(language);
    const { subject, text } = await ask(language);
    assert.equal(subject, words.of("Your Quenya Voices sign-in code"));
    const code = /\d{4} \d{4}/.exec(text)[0];
    assert.equal(text, [words.of("Your sign-in code for Quenya Voices is {code}.", { code }), "",
      words.of("It works for {minutes} minutes. If you did not ask for it, you can ignore this e-mail.", { minutes: 15 })].join("\n"));
  }
  for (const language of ["xx", "__proto__", 7, null, undefined]) {
    assert.equal((await ask(language)).subject, "Your Quenya Voices sign-in code", `English for ${language}`);
  }
});

test("a sign-in keeps the language of the account; the page's is kept when there is none, or when the person chose it", async (t) => {
  const { env, call, lastCode } = await setup(t);
  const { volunteerId } = await import("../src/worker.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  const key = `volunteers/${await volunteerId(env, "ana@example.org")}/seen.json`;
  const month = new Date().toISOString().slice(0, 7);
  // Signs in with this beside the code; returns what is stored then. before: what was stored.
  const after = async (before, sent) => {
    await env.TAKES.delete((await env.TAKES.list({ prefix: "auth/codes/" })).objects.map((object) => object.key));
    if (before) await env.TAKES.put(key, typeof before === "string" ? before : JSON.stringify(before));
    else await env.TAKES.delete(key);
    await call("/api/auth/start", { json: { email: "ana@example.org" } });
    const code = lastCode();
    assert.equal((await call("/api/auth/verify", { json: { email: "ana@example.org", code, ...sent } })).status, 200);
    return (await env.TAKES.get(key)).json();
  };
  for (const language of OFFERED) {
    assert.deepEqual(await after(null, { language }), { month, language }, "the first sign-in keeps the one of the page");
    assert.deepEqual(await after({ month: "2026-10", language: KEPT }, { language, chosen: true }), { month, language }, "chosen on the page");
    for (const chosen of [false, undefined, "true", 1]) {
      assert.deepEqual(await after({ month: "2026-10", language: KEPT }, { language, chosen }), { month, language: KEPT }, `not chosen: ${chosen}`);
    }
  }
  assert.deepEqual(await after({ month: "2026-10", warned_at: "2026-11-01T03:00:00.000Z", language: KEPT }, {}), { month, language: KEPT },
    "the warning is taken back, the language stays");
  for (const language of ["xx", "__proto__", 7]) {
    assert.deepEqual(await after(null, { language, chosen: true }), { month }, "one that is not offered is not kept");
    assert.deepEqual(await after({ month, language: KEPT }, { language, chosen: true }), { month, language: KEPT });
  }
  assert.deepEqual(await after("{", { language: "en" }), { month, language: "en" }, "a damaged record keeps nobody from signing in");
  // a storage that does not answer is another matter: the sign-in fails, and what was chosen is not lost
  const { get } = env.TAKES;
  env.TAKES.get = (name, ...rest) => (name === key ? Promise.reject(new Error("storage: GET answered 503")) : get.call(env.TAKES, name, ...rest));
  await env.TAKES.delete((await env.TAKES.list({ prefix: "auth/codes/" })).objects.map((object) => object.key));
  await env.TAKES.put(key, JSON.stringify({ month, language: KEPT }));
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  const code = lastCode();
  assert.notEqual((await call("/api/auth/verify", { json: { email: "ana@example.org", code, language: "en", chosen: true } }).catch(() => ({ status: 500 }))).status, 200);
  env.TAKES.get = get;
  assert.deepEqual(await (await env.TAKES.get(key)).json(), { month, language: KEPT });
});

test("a wrong code changes nothing of the language, and costs the same work with one", async (t) => {
  const { env, call, lastCode } = await setup(t);
  const { volunteerId } = await import("../src/worker.js");
  const { verifySignIn } = await import("../src/auth.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"] }));
  const key = `volunteers/${await volunteerId(env, "ana@example.org")}/seen.json`;
  await env.TAKES.put(key, JSON.stringify({ month: "2026-10", language: KEPT }));
  await call("/api/auth/start", { json: { email: "ana@example.org", language: "en" } });
  const wrong = String((Number(lastCode()) + 1) % 1e8).padStart(8, "0");
  const ops = [];
  const real = env.TAKES;
  env.TAKES = new Proxy(real, {
    get: (target, name) => (["get", "put", "delete", "list"].includes(name)
      ? (...args) => { ops.push(name); return target[name](...args); } : target[name]),
  });
  for (const email of ["ana@example.org", "stranger@example.org"]) {
    ops.length = 0;
    const answer = await verifySignIn(env, { email, code: wrong, language: "en", chosen: true }, new Request(`${SITE}/api/auth/verify`));
    assert.deepEqual([answer.status, answer.body], [400, { error: "The code is wrong or has expired. Ask for a new one." }]);
    assert.equal(ops.join(), "get,put", email);
  }
  assert.deepEqual(await (await real.get(key)).json(), { month: "2026-10", language: KEPT });
});
