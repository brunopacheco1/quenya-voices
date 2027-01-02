// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// A person's files are named with a random identifier, and one small object ties their e-mail address to it
// (src/addresses.js). So the address of an account can be changed without moving anything (changeAddress in
// src/worker.js, admin.js address).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run } from "../admin.js";
import worker, { changeAddress, finishErasures, removeInactive, removeOld, tieOldAccounts } from "../src/worker.js";
import { addressKey, volunteerId, volunteerOf } from "../src/addresses.js";
import { idle } from "../src/background.js";
import { addressChangedMail, addressLeftMail, consentRecord, receiptMail } from "../src/consent.js";
import { changeInvite } from "../src/invites.js";
import { OFFERED } from "../src/languages.js";
import { Encrypted, FileBucket, importKey, pseudonym } from "../src/storage.js";
import site from "../site.json" with { type: "json" };
const site_ = site;
import { encodeWav } from "../public/lib/audio.js";
import { TICKED, consentForm } from "./consents.js";
import { RATE, take } from "./signals.js";

const SITE = "https://voices.example.org";
const KEY = Buffer.alloc(32, 4).toString("base64");
const SCRIPT = "id\ttext\tsource\tgloss\ns01_001\tAlla!\tbook\t\ns01_002\tAiya!\tbook\t\n";
// What the page sends with every take: the checksum of the script it shows.
const SHOWN = { "X-Script-Sha256": createHash("sha256").update(SCRIPT).digest("hex") };
const DAY = 24 * 3600 * 1000;
const goodTake = () => encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);

// The site's API over a folder as storage, encrypted as on the server. People sign in with the code e-mailed to
// them, as they do there.
async function setup(t, settings = {}) {
  const folder = await mkdtemp(join(tmpdir(), "qv-addresses-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const env = {
    ADMINS: "admin@example.org",
    REVIEWERS: "rev@example.org",
    STORAGE_KEY: KEY,
    TAKES: new Encrypted(new FileBucket(folder), await importKey(KEY)),
    mails: [],
    sendMail: async (mail) => { env.mails.push(mail); },
    receiptRetryMs: [1, 1],
    ASSETS: { fetch: async () => new Response(SCRIPT) },
    ...settings,
  };
  const call = async (path, { method, json, body, cookie } = {}) => {
    const response = await worker.fetch(new Request(`${SITE}${path}`, {
      method: method || (json ? "POST" : "GET"),
      headers: { ...(json ? { "Content-Type": "application/json" } : SHOWN), ...(cookie ? { Cookie: cookie } : {}) },
      body: json ? JSON.stringify(json) : body,
    }), env);
    await idle(); // codes and receipts are sent after the answer
    return response;
  };
  const keys = async (prefix = "") => {
    const found = [];
    let cursor;
    do {
      const page = await env.TAKES.list({ prefix, cursor });
      found.push(...page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return found.sort();
  };
  const stored = async (key) => (await (await env.TAKES.get(key))?.json()) ?? null;
  const lastCode = () => /(\d{4} \d{4})\./.exec(env.mails.at(-1).text)[1].replace(" ", "");
  // Signs in and returns the session cookie ("name=value").
  const signIn = async (email) => {
    const before = env.mails.length;
    await call("/api/auth/start", { json: { email } });
    assert.equal(env.mails.length, before + 1, "a sign-in code was e-mailed");
    const code = /(\d{4} \d{4})\./.exec(env.mails.at(-1).text)[1].replace(" ", "");
    const response = await call("/api/auth/verify", { json: { email, code } });
    assert.equal(response.status, 200);
    return response.headers.get("Set-Cookie").split(";")[0];
  };
  const me = async (cookie) => (await call("/api/me", { cookie })).json();
  // Invites someone, signs them in and has them accept the terms: {cookie, me}.
  const join_ = async (email, invitedAt = Date.now()) => {
    await changeInvite(env, email, true, invitedAt);
    const cookie = await signIn(email);
    assert.equal((await call("/api/consent", { json: consentForm("Ana"), cookie })).status, 201);
    return { cookie, me: await me(cookie) };
  };
  return { env, folder, call, keys, stored, lastCode, signIn, me, join: join_ };
}

// The shapes of every name the site gives an object: none of them can hold an e-mail address.
const NAME = new RegExp("^(addresses/[0-9a-f]{64}\\.json|auth/(codes|sessions)/[0-9a-f]{64}\\.json|auth/decoy\\.json"
  + "|volunteers/[0-9a-f]{16}/(consent|seen)\\.json|recordings/[0-9a-f]{16}/r[0-9a-z]+/(recording\\.json|s\\d\\d_\\d{3}\\.wav)"
  + "|(queue|accepted)/[0-9a-f]{16}/r[0-9a-z]+|erasures/[0-9a-f]{16}\\.json|config/(invites|addresses)\\.json|stats/[a-z]+\\.json)$");

// The site and admin.js share the storage, not the process. This storage is the site's, and holds one kind of
// request at a chosen point (a slow storage could do that), until release() is called: {env, reached, release}.
// when(name, key): whether to hold the call of get or put with this key.
function holding(env, when) {
  const takes = Object.create(env.TAKES);
  let reached;
  let release;
  const arrived = new Promise((resolve) => { reached = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  for (const name of ["get", "put"]) {
    takes[name] = async (key, ...rest) => {
      if (when(name, key)) {
        reached();
        await held;
      }
      return env.TAKES[name](key, ...rest);
    };
  }
  return { env: { ...env, TAKES: takes }, reached: arrived, release };
}

// The name a person's files had before v1.0.0.
const oldName = async (env, email) => (await pseudonym(env, `volunteer:${email}`)).slice(0, 16);
const oldConsent = (email, acceptedAt = "2026-10-20T10:00:00.000Z") => JSON.stringify({
  email, credit_name: null, licence: "training-only", consent_version: site.last_updated, intro: [], statements: [],
  accepted: TICKED, accepted_at: acceptedAt, earlier: [],
});

test("the first sign-in of an address gives it an identifier; a stranger's address leaves nothing", async (t) => {
  const { env, call, keys, signIn, me } = await setup(t);
  await changeInvite(env, "ana@example.org", true);
  await call("/api/auth/start", { json: { email: "stranger@example.org" } });
  await call("/api/auth/verify", { json: { email: "stranger@example.org", code: "12345678" } });
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  await call("/api/auth/verify", { json: { email: "ana@example.org", code: "00000000" } });
  assert.deepEqual(await keys("addresses/"), [], "asking for a code, or trying a wrong one, ties no address to anything");
  assert.equal(await volunteerOf(env, "ana@example.org"), null);

  const code = /(\d{4} \d{4})\./.exec(env.mails.at(-1).text)[1].replace(" ", "");
  const response = await call("/api/auth/verify", { json: { email: "ana@example.org", code } });
  assert.equal(response.status, 200);
  const first = await me(response.headers.get("Set-Cookie").split(";")[0]);
  assert.match(first.volunteer, /^[0-9a-f]{16}$/);
  assert.notEqual(first.volunteer, await oldName(env, "ana@example.org"), "not made from the address");
  assert.deepEqual(await keys("addresses/"), [await addressKey(env, "ana@example.org")]);
  assert.equal(await volunteerOf(env, " ANA@example.org "), first.volunteer);
  assert.equal((await me(await signIn("ana@example.org"))).volunteer, first.volunteer, "the same at the next sign-in");
  assert.equal((await keys("addresses/")).length, 1);
  assert.equal(await volunteerOf(env, "stranger@example.org"), null);
});

test("two sign-ins of a new address at the same moment get one identifier", async (t) => {
  const { env } = await setup(t);
  const ids = await Promise.all(Array.from({ length: 5 }, () => volunteerId(env, "ana@example.org")));
  assert.equal(new Set(ids).size, 1);
});

test("the address of an account is changed without moving or renaming anything it has", async (t) => {
  const { env, call, keys, stored, signIn, me, join } = await setup(t);
  const invitedAt = Date.parse("2026-11-01T10:00:00Z");
  const { cookie: old, me: ana } = await join("ana@example.org", invitedAt);
  const recording = await (await call("/api/recordings", { json: { session: 1 }, cookie: old })).json();
  assert.equal((await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake(), cookie: old })).status, 201);
  const hers = async () => (await keys()).filter((key) => /^(recordings|volunteers|queue|accepted)\//.test(key));
  const before = await hers();
  assert.equal(before.length, 4, "consent, the month of the sign-in, the recording and its take");
  const takeKey = `recordings/${ana.volunteer}/${recording.id}/s01_001.wav`;
  const audio = new Uint8Array((await env.TAKES.get(takeKey)).body);
  env.mails.length = 0;

  const changed = await changeAddress(env, " Ana@Example.org ", "Ana@New.example");
  assert.deepEqual(changed, { volunteer: ana.volunteer, accepted_at: ana.consent.accepted_at, invited: true, was_invited: true, still_listed: false,
    language: "en" });
  assert.deepEqual(await hers(), before, "no object of hers was moved, renamed, added or deleted");
  assert.deepEqual(new Uint8Array((await env.TAKES.get(takeKey)).body), audio);
  assert.equal(await volunteerOf(env, "ana@new.example"), ana.volunteer);
  assert.equal(await volunteerOf(env, "ana@example.org"), null, "the old address is tied to nothing");
  assert.deepEqual(await keys("addresses/"), [await addressKey(env, "ana@new.example")]);
  const consent = await stored(`volunteers/${ana.volunteer}/consent.json`);
  assert.equal(consent.email, "ana@new.example");
  assert.equal(consent.address_changed_at.length, 1);
  assert.deepEqual({ ...consent, email: "ana@example.org", address_changed_at: undefined }, { ...ana.consent, address_changed_at: undefined },
    "the consent stands as it was given");
  assert.deepEqual(await stored("config/invites.json"),
    { emails: ["ana@new.example"], invited_at: { "ana@new.example": new Date(invitedAt).toISOString() } },
    "the invitation passed on, with its time");
  assert.equal((await call("/api/me", { cookie: old })).status, 401, "the old address is signed out");
  assert.deepEqual(await keys("auth/"), [], "its sign-in codes and sessions are deleted");
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  assert.equal(env.mails.length, 0, "and it gets no sign-in code any more");
  for (const key of await keys()) assert.match(key, NAME, "every name has one of the site's shapes");

  // the new address is the same person
  const fresh = await signIn("ana@new.example");
  const now = await me(fresh);
  assert.equal(now.volunteer, ana.volunteer);
  assert.equal(now.email, "ana@new.example");
  assert.equal(now.consent.credit_name, "Ana");
  assert.equal(now.consent_current, true, "nothing to accept again");
  assert.equal((await (await call("/api/recordings", { cookie: fresh })).json()).recordings[0].id, recording.id);
  assert.equal((await call(`/api/recordings/${recording.id}/takes/s01_002`, { method: "PUT", body: goodTake(), cookie: fresh })).status, 201,
    "she goes on recording where she was");
  const data = await (await call("/api/me/export", { cookie: fresh })).json();
  assert.equal(data.email, "ana@new.example");
  assert.equal(data.invited_at, new Date(invitedAt).toISOString());
  assert.equal(data.consent.address_changed_at.length, 1, "her copy of her data says when the address was changed");
  assert.equal(data.recordings[0].takes.length, 2);

  // the old address, invited again, is someone new
  await changeInvite(env, "ana@example.org", true);
  const stranger = await me(await signIn("ana@example.org"));
  assert.notEqual(stranger.volunteer, ana.volunteer);
  assert.equal(stranger.consent, null);
});

test("a change of address that stops half-way leaves an address that reaches the account, and running it again finishes it", async (t) => {
  // every write and deletion of one change, counted on a first run
  const first = await setup(t);
  await first.join("ana@example.org");
  let steps = 0;
  for (const name of ["put", "delete"]) {
    const real = first.env.TAKES[name].bind(first.env.TAKES);
    first.env.TAKES[name] = (...args) => { steps += 1; return real(...args); };
  }
  assert.equal((await changeAddress(first.env, "ana@example.org", "ana@new.example")).invited, true);
  assert.ok(steps >= 6, `the tie, the consent, the invitation, the code, the session and the old tie: ${steps}`);

  for (let stop = 1; stop <= steps; stop += 1) {
    const { env, stored, signIn, me, join } = await setup(t);
    const { me: ana } = await join("ana@example.org");
    const real = { put: env.TAKES.put.bind(env.TAKES), delete: env.TAKES.delete.bind(env.TAKES) };
    let done = 0;
    for (const name of ["put", "delete"]) {
      env.TAKES[name] = (...args) => {
        done += 1;
        if (done === stop) throw new Error("storage: refused");
        return real[name](...args);
      };
    }
    await assert.rejects(changeAddress(env, "ana@example.org", "ana@new.example"), /storage: refused/);
    Object.assign(env.TAKES, real);
    const tied = [await volunteerOf(env, "ana@example.org"), await volunteerOf(env, "ana@new.example")];
    assert.ok(tied.includes(ana.volunteer), `stopped at step ${stop}: an address still reaches the account`);
    assert.ok(tied.every((id) => id === null || id === ana.volunteer));
    assert.ok(await stored(`volunteers/${ana.volunteer}/consent.json`), "the consent is there");

    const changed = await changeAddress(env, "ana@example.org", "ana@new.example");
    assert.equal(changed.invited, true, `stopped at step ${stop}: the second run finishes it`);
    assert.equal(await volunteerOf(env, "ana@new.example"), ana.volunteer);
    assert.equal(await volunteerOf(env, "ana@example.org"), null);
    assert.equal((await stored(`volunteers/${ana.volunteer}/consent.json`)).email, "ana@new.example");
    assert.deepEqual((await stored("config/invites.json")).emails, ["ana@new.example"]);
    assert.equal((await me(await signIn("ana@new.example"))).volunteer, ana.volunteer);
  }
});

test("a change of address is refused when there is nothing to carry over, or the new address has an account", async (t) => {
  const { env, call, keys, stored, signIn, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  const { cookie: bea } = await join("bea@example.org");
  await changeInvite(env, "cid@example.org", true);
  await signIn("cid@example.org"); // signed in, never accepted the terms
  await changeInvite(env, "dan@example.org", true); // invited, never signed in
  const before = await keys();
  const refused = async (from, to, reason) => {
    const result = await changeAddress(env, from, to);
    assert.deepEqual(Object.keys(result), ["error"]);
    assert.match(result.error, reason);
  };
  await refused("ana@example.org", "not an address", /Both must be e-mail addresses/);
  await refused("", "ana@new.example", /Both must be e-mail addresses/);
  await refused("ana@example.org", " ANA@example.org ", /the same as the old one/);
  await refused("dan@example.org", "dan@new.example", /Nobody has signed in with the old address/);
  await refused("eve@example.org", "eve@new.example", /Nobody has signed in with the old address/);
  await refused("ana@example.org", "bea@example.org", /has an account of its own/);
  await refused("cid@example.org", "cid@new.example", /never accepted the terms/);
  assert.deepEqual(await keys(), before, "nothing was written or deleted");

  // an account that was deleted has nothing to carry over either
  assert.equal((await call("/api/me", { method: "DELETE", json: { confirm: "delete" }, cookie: bea })).status, 200);
  await refused("bea@example.org", "bea@new.example", /their account was deleted/);
  // a consent that names neither address: something is out of step, and nothing is guessed
  const consentKey = `volunteers/${ana.volunteer}/consent.json`;
  await env.TAKES.put(consentKey, JSON.stringify({ ...(await stored(consentKey)), email: "someone@else.example" }));
  await refused("ana@example.org", "ana@new.example", /names another address than these two/);
  assert.equal(await volunteerOf(env, "ana@new.example"), null);
});

test("the new address may be invited already, and an address that was not invited passes no invitation on", async (t) => {
  const { env, call, stored, signIn, me, join } = await setup(t);
  const { me: ana } = await join("ana@example.org", Date.parse("2026-11-01T10:00:00Z"));
  const invitedNew = Date.parse("2026-12-01T10:00:00Z");
  await changeInvite(env, "ana@new.example", true, invitedNew);
  assert.equal((await changeAddress(env, "ana@example.org", "ana@new.example")).invited, true);
  assert.deepEqual(await stored("config/invites.json"),
    { emails: ["ana@new.example"], invited_at: { "ana@new.example": new Date(invitedNew).toISOString() } }, "it keeps its own invitation");
  assert.equal((await me(await signIn("ana@new.example"))).volunteer, ana.volunteer);

  // bea's invitation was ended and her data kept: her new address is not invited either
  const { me: bea } = await join("bea@example.org");
  const admin = await signIn("admin@example.org");
  assert.equal((await call("/api/admin/invites", { method: "DELETE", json: { email: "bea@example.org", data: "keep" }, cookie: admin })).status, 200);
  const changed = await changeAddress(env, "bea@example.org", "bea@new.example");
  assert.deepEqual({ invited: changed.invited, volunteer: changed.volunteer }, { invited: false, volunteer: bea.volunteer });
  assert.deepEqual((await stored("config/invites.json")).emails, ["ana@new.example"]);
  assert.equal((await stored(`volunteers/${bea.volunteer}/consent.json`)).email, "bea@new.example", "the site's e-mails go to the new address");
  env.mails.length = 0;
  await call("/api/auth/start", { json: { email: "bea@new.example" } });
  assert.equal(env.mails.length, 0, "she cannot sign in, as before");
});

test("a reviewer whose address changes keeps their identifier, and is told that the settings name the old one", async (t) => {
  const { env, signIn, me, call } = await setup(t);
  const rev = await signIn("rev@example.org");
  assert.equal((await call("/api/consent", { json: consentForm(), cookie: rev })).status, 201);
  const before = await me(rev);
  const changed = await changeAddress(env, "rev@example.org", "rev@new.example");
  assert.deepEqual({ invited: changed.invited, was_invited: changed.was_invited, still_listed: changed.still_listed },
    { invited: false, was_invited: true, still_listed: true }, "until REVIEWERS names the new address");
  assert.equal(await volunteerOf(env, "rev@new.example"), before.volunteer);
  // until REVIEWERS is changed, the old address still signs in, as someone new
  const again = await me(await signIn("rev@example.org"));
  assert.notEqual(again.volunteer, before.volunteer);
  assert.equal(again.consent, null);
});

test("after a change of address a deletion ends the new address; what ties it goes with the record of the deletion", async (t) => {
  const { env, call, keys, stored, signIn, me, join } = await setup(t);
  await join("ana@example.org");
  await changeAddress(env, "ana@example.org", "ana@new.example");
  const cookie = await signIn("ana@new.example");
  const ana = await me(cookie);
  env.mails.length = 0;
  assert.equal((await (await call("/api/me", { method: "DELETE", json: { confirm: "delete" }, cookie })).json()).deleted, true);
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, "ana@new.example", "the receipt goes to the address the account has");
  assert.match(env.mails[0].text, /a scrambled form of this address, made with a secret key, that leads to it, for as long as the record is kept/);
  assert.match(env.mails[0].text, /Both are deleted after \d+ days/);
  assert.deepEqual((await stored("config/invites.json")).emails, []);
  assert.deepEqual((await keys()).filter((key) => /^(volunteers|recordings|auth)\//.test(key)), []);
  assert.equal(await volunteerOf(env, "ana@new.example"), ana.volunteer, "tied for as long as the record of the deletion is kept");
  // an invitation from before the deletion that came back onto the list (a storage fault, say) lets nobody in
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@new.example"], invited_at: { "ana@new.example": "2026-11-01T10:00:00.000Z" } }));
  await call("/api/auth/start", { json: { email: "ana@new.example" } });
  assert.equal(env.mails.length, 1, "no sign-in code: the record ends the invitation, found through the address");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: [], invited_at: {} }));

  const later = Date.now() + (site.erasure_marker_days + 1) * DAY;
  assert.deepEqual(await finishErasures(env, later), { finished: 0, markers: 1 });
  assert.deepEqual(await keys("erasures/"), []);
  assert.equal(await volunteerOf(env, "ana@new.example"), null, "nothing is kept under the identifier, so nothing ties the address to it");
  assert.deepEqual(await keys("addresses/"), []);
  await changeInvite(env, "ana@new.example", true);
  assert.notEqual((await me(await signIn("ana@new.example"))).volunteer, ana.volunteer, "invited again, she is someone new");
});

test("someone invited again before the record of their deletion goes keeps their identifier", async (t) => {
  const { env, call, keys, signIn, me, join } = await setup(t);
  const { cookie, me: ana } = await join("ana@example.org");
  assert.equal((await call("/api/me", { method: "DELETE", json: { confirm: "delete" }, cookie })).status, 200);
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await changeInvite(env, "ana@example.org", true);
  assert.deepEqual(await finishErasures(env, Date.now() + (site.erasure_marker_days + 1) * DAY), { finished: 0, markers: 1 });
  assert.deepEqual(await keys("addresses/"), [await addressKey(env, "ana@example.org")], "the record went, the tie stays: she is back");
  const back = await me(await signIn("ana@example.org"));
  assert.equal(back.volunteer, ana.volunteer);
  assert.equal(back.consent, null, "she starts with nothing");
});

test("when an invitation ends and nothing was accepted, the address is tied to nothing any more", async (t) => {
  const { env, call, keys, stored, signIn } = await setup(t);
  const longAgo = Date.now() - (site.unused_invitation_months * 31 + 5) * DAY;
  await changeInvite(env, "ana@example.org", true, longAgo); // signs in, never accepts
  await changeInvite(env, "bea@example.org", true, longAgo); // never signs in
  await changeInvite(env, "cid@example.org", true); // signs in, never accepts, and an admin ends the invitation
  await signIn("ana@example.org");
  await signIn("cid@example.org");
  const admin = await signIn("admin@example.org");
  assert.equal((await keys("addresses/")).length, 3);
  assert.equal(await removeOld(env), 2);
  assert.deepEqual((await stored("config/invites.json")).emails, ["cid@example.org"]);
  assert.equal(await volunteerOf(env, "ana@example.org"), null);
  assert.equal((await call("/api/admin/invites", { method: "DELETE", json: { email: "cid@example.org" }, cookie: admin })).status, 200);
  assert.equal(await volunteerOf(env, "cid@example.org"), null);
  assert.deepEqual(await keys("addresses/"), [await addressKey(env, "admin@example.org")], "the admin can still sign in");
  assert.deepEqual((await keys("volunteers/")).length, 1, "only the month of the admin's sign-in is left");
});

test("a first sign-in and the end of that invitation at the same moment leave nothing behind, whichever comes first", async (t) => {
  for (const signInFirst of [true, false]) {
    const { env, call, keys, stored, signIn } = await setup(t);
    const admin = await signIn("admin@example.org");
    await changeInvite(env, "ana@example.org", true);
    await call("/api/auth/start", { json: { email: "ana@example.org" } });
    const code = /(\d{4} \d{4})\./.exec(env.mails.at(-1).text)[1].replace(" ", "");
    const verify = () => call("/api/auth/verify", { json: { email: "ana@example.org", code } });
    const end = () => call("/api/admin/invites", { method: "DELETE", json: { email: "ana@example.org" }, cookie: admin });
    const [first, second] = await Promise.all(signInFirst ? [verify(), end()] : [end(), verify()]);
    const [signedIn, ended] = signInFirst ? [first, second] : [second, first];
    assert.equal(ended.status, 200);
    assert.deepEqual((await stored("config/invites.json")).emails, []);
    assert.equal(await volunteerOf(env, "ana@example.org"), null);
    assert.deepEqual(await keys("addresses/"), [await addressKey(env, "admin@example.org")]);
    assert.equal((await keys("volunteers/")).length, 1, "only the month of the admin's sign-in");
    assert.equal((await keys("auth/sessions/")).length, 1, "only the admin's session");
    if (signedIn.status === 200) {
      assert.equal((await call("/api/me", { cookie: signedIn.headers.get("Set-Cookie").split(";")[0] })).status, 401);
    }
  }
});

test("an address whose tie went missing finds its own account again at its next sign-in, not an empty one", async (t) => {
  const { env, call, keys, lastCode, me, join, signIn } = await setup(t);
  const { cookie, me: ana } = await join("ana@example.org");
  await join("bea@example.org");
  await env.TAKES.delete(await addressKey(env, "ana@example.org"));
  assert.equal(await volunteerOf(env, "ana@example.org"), null);
  const ties = await keys("addresses/");
  assert.equal((await call("/api/me", { cookie })).status, 401, "a session whose address leads nowhere signs in nobody");
  assert.deepEqual(await keys("addresses/"), ties, "and makes no identifier");
  const again = await me(await signIn("ana@example.org"));
  assert.equal(again.volunteer, ana.volunteer, "the account whose consent names the address");
  assert.equal(again.consent.accepted_at, ana.consent.accepted_at);
  assert.equal(await volunteerOf(env, "ana@example.org"), ana.volunteer, "and it is tied again");
  assert.equal((await keys("volunteers/")).filter((key) => key.endsWith("/consent.json")).length, 2, "no third account");

  // two accounts whose consents name one address, and that no address leads to: nobody is guessed
  await env.TAKES.delete(await addressKey(env, "ana@example.org"));
  const other = "f".repeat(16);
  await env.TAKES.put(`volunteers/${other}/consent.json`, oldConsent("ana@example.org"));
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(String(line?.message || line)));
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  assert.equal((await call("/api/auth/verify", { json: { email: "ana@example.org", code: lastCode() } })).status, 500);
  assert.deepEqual(logged, ["storage: two accounts could belong to the same e-mail address"], "the log names no address");
  assert.equal(await volunteerOf(env, "ana@example.org"), null);
  await signIn("bea@example.org"); // everybody else goes on
});

test("the daily clean-up reports a consent whose address is tied to another account, and deletes nothing on a guess", async (t) => {
  const { env, keys, stored, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  await join("bea@example.org");
  const consentKey = `volunteers/${ana.volunteer}/consent.json`;
  const longAgo = new Date(Date.now() - (site.inactive_account_months + 2) * 31 * DAY).toISOString();
  await env.TAKES.put(consentKey, JSON.stringify({ ...(await stored(consentKey)), email: "bea@example.org", accepted_at: longAgo }));
  await env.TAKES.delete(`volunteers/${ana.volunteer}/seen.json`);
  const before = await keys();
  env.mails.length = 0;
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(line));
  await assert.rejects(removeInactive(env), /^Error: storage: the address in a consent is tied to another account$/);
  assert.equal(env.mails.length, 0, "nobody is warned at an address that is somebody else's");
  assert.deepEqual(await keys(), before);
  assert.deepEqual(logged, ["an unused account could not be handled: Error"]);
});

test("a consent that names the old address again is reported, and is finished by the person's next change or by running the change again", async (t) => {
  const { env, keys, stored, signIn, call, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  const consentKey = `volunteers/${ana.volunteer}/consent.json`;
  const before = await stored(consentKey);
  await changeAddress(env, "ana@example.org", "ana@new.example");
  // an older consent put back (a restore, say): it names the address that no longer leads anywhere
  await env.TAKES.put(consentKey, JSON.stringify(before));

  // the daily clean-up reports it, and warns nobody at the old address
  env.mails.length = 0;
  t.mock.method(console, "error", () => {});
  await assert.rejects(removeInactive(env, Date.now() + (site_.inactive_account_months + 2) * 31 * DAY),
    /^Error: storage: a change of address is unfinished .*: run admin\.js address again with the same two addresses$/);
  assert.equal(env.mails.length, 0);
  assert.equal(await volunteerOf(env, "ana@example.org"), null, "and ties nothing to the old address");

  // running the change again finishes it
  const again = await changeAddress(env, "ana@example.org", "ana@new.example");
  assert.equal(again.invited, true);
  assert.equal((await stored(consentKey)).email, "ana@new.example");
  await removeInactive(env);

  // so does her next change of her consent, made with the new address
  await env.TAKES.put(consentKey, JSON.stringify(before));
  const cookie = await signIn("ana@new.example");
  assert.equal((await call("/api/me/name", { json: { credit_name: "Ana S." }, cookie })).status, 200);
  assert.equal((await stored(consentKey)).email, "ana@new.example");
  await removeInactive(env);
  for (const key of await keys()) assert.match(key, NAME);
});

test("an out-of-date consent that names an address is no claim on it: whoever has that address later starts as someone new", async (t) => {
  const { env, stored, signIn, me, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  await changeAddress(env, "ana@example.org", "ana@new.example");
  // as if a write of the site had reached the storage after the change: the consent names the old address
  const consentKey = `volunteers/${ana.volunteer}/consent.json`;
  await env.TAKES.put(consentKey, JSON.stringify({ ...(await stored(consentKey)), email: "ana@example.org" }));
  // months later the old mailbox is someone else's, and they are invited
  await changeInvite(env, "ana@example.org", true);
  const stranger = await me(await signIn("ana@example.org"));
  assert.notEqual(stranger.volunteer, ana.volunteer);
  assert.equal(stranger.consent, null, "none of Ana's data");
  assert.equal((await me(await signIn("ana@new.example"))).volunteer, ana.volunteer, "Ana keeps hers");
  t.mock.method(console, "error", () => {});
  await assert.rejects(removeInactive(env), /^Error: storage: the address in a consent is tied to another account$/,
    "and the daily clean-up says that something is out of step");
});

test("a request of the old address that reaches the consent after a change writes nothing back", async (t) => {
  const { env, stored, join } = await setup(t);
  const { cookie: old, me: ana } = await join("ana@example.org");
  const consentKey = `volunteers/${ana.volunteer}/consent.json`;
  // the request is held at its read of the consent, so the change happens in the middle of it (with the site
  // stopped this cannot happen: admin.js refuses; the site writes nothing back all the same)
  const site = holding(env, (name, key) => name === "get" && key === consentKey);
  const saving = worker.fetch(new Request(`${SITE}/api/me/name`, {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: old }, body: JSON.stringify({ credit_name: "Ana S." }),
  }), site.env);
  await site.reached;
  await changeAddress(env, "ana@example.org", "ana@new.example");
  site.release();
  const answer = await saving;
  assert.equal(answer.status, 401);
  assert.match((await answer.json()).error, /The e-mail address of your account was changed\. Sign in with the new one\./);
  assert.equal((await stored(consentKey)).email, "ana@new.example");
  assert.equal((await stored(consentKey)).credit_name, "Ana");
});

test("a request keeps the account it began with: Delete my account during a change of address deletes that account", async (t) => {
  const { env, call, keys, stored, join } = await setup(t);
  const { cookie: old, me: ana } = await join("ana@example.org");
  const consentKey = `volunteers/${ana.volunteer}/consent.json`;
  // the request is signed in and waits for its body, before the erasure has looked anything up
  let reading;
  const read = new Promise((resolve) => { reading = resolve; });
  let send;
  const body = new ReadableStream({ start(controller) { send = controller; }, pull() { reading(); } });
  const deleting = worker.fetch(new Request(`${SITE}/api/me`, {
    method: "DELETE", headers: { "Content-Type": "application/json", Cookie: old }, body, duplex: "half",
  }), env);
  await read;
  await changeAddress(env, "ana@example.org", "ana@new.example");
  send.enqueue(new TextEncoder().encode(JSON.stringify({ confirm: "delete" })));
  send.close();
  assert.equal((await (await deleting).json()).deleted, true);
  await idle();
  assert.equal(await stored(consentKey), null, "her consent is gone");
  assert.deepEqual((await keys()).filter((key) => /^(volunteers|recordings)\//.test(key)), []);
  assert.ok(await stored(`erasures/${ana.volunteer}.json`), "the record is under her identifier");
  assert.equal(await volunteerOf(env, "ana@example.org"), null, "no new identifier for the old address");
  assert.deepEqual(await keys("addresses/"), [await addressKey(env, "ana@new.example")]);
  env.mails.length = 0;
  await call("/api/auth/start", { json: { email: "ana@new.example" } });
  assert.equal(env.mails.length, 0, "the invitation the new address took over is ended by the record");
});

test("a first sign-in that is under way and the end of that invitation take turns, and leave nothing behind", async (t) => {
  const { env, call, keys, lastCode, stored, signIn } = await setup(t);
  const admin = await signIn("admin@example.org");
  await changeInvite(env, "ana@example.org", true);
  await call("/api/auth/start", { json: { email: "ana@example.org" } });
  const code = lastCode();
  const tieKey = await addressKey(env, "ana@example.org");
  const site = holding(env, (name, key) => name === "put" && key === tieKey);
  const signingIn = worker.fetch(new Request(`${SITE}/api/auth/verify`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "ana@example.org", code }),
  }), site.env);
  await site.reached;
  const ending = worker.fetch(new Request(`${SITE}/api/admin/invites`, {
    method: "DELETE", headers: { "Content-Type": "application/json", Cookie: admin }, body: JSON.stringify({ email: "ana@example.org" }),
  }), site.env);
  let ended = false;
  ending.then(() => { ended = true; });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(ended, false, "the end of the invitation waits for the sign-in that has begun");
  site.release();
  const [signedIn, end] = await Promise.all([signingIn, ending]);
  assert.equal(signedIn.status, 200);
  assert.equal(end.status, 200);
  assert.deepEqual((await stored("config/invites.json")).emails, []);
  assert.equal(await volunteerOf(env, "ana@example.org"), null);
  assert.deepEqual(await keys("addresses/"), [await addressKey(env, "admin@example.org")]);
  assert.equal((await keys("volunteers/")).length, 1, "only the month of the admin's sign-in");
  assert.equal((await keys("auth/sessions/")).length, 1, "only the admin's session");
  assert.equal((await call("/api/me", { cookie: signedIn.headers.get("Set-Cookie").split(";")[0] })).status, 401);
});

test("an account whose tie went missing is found again by admin.js and by the daily clean-up, not taken for unused", async (t) => {
  const { env, call, stored, signIn, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  // her invitation was ended and her data kept: she cannot sign in, so no sign-in ties her address again
  const admin = await signIn("admin@example.org");
  assert.equal((await call("/api/admin/invites", { method: "DELETE", json: { email: "ana@example.org", data: "keep" }, cookie: admin })).status, 200);
  const untie = async () => env.TAKES.delete(await addressKey(env, "ana@example.org"));

  await untie();
  assert.match(await run(env, ["show", "ana@example.org"]), /^ana@example\.org: accepted the terms on /);
  assert.equal(await volunteerOf(env, "ana@example.org"), ana.volunteer, "admin.js show ties it again");
  await untie();
  assert.match(await run(env, ["keep", "ana@example.org"]), /noted, like a sign-in this month/);
  assert.equal((await stored(`volunteers/${ana.volunteer}/seen.json`)).month, new Date().toISOString().slice(0, 7));
  await untie();
  env.mails.length = 0;
  assert.deepEqual(await removeInactive(env), { warned: 0, erased: 0 });
  assert.equal(await volunteerOf(env, "ana@example.org"), ana.volunteer, "the daily clean-up ties it again");
});

test("a deleted account from before v1.0.0 whose address is on no list is found again when its owner writes", async (t) => {
  const { env, keys, stored } = await setup(t);
  const eve = await oldName(env, "eve@example.org");
  // as v0.2.0 left it: the record of the deletion, under the name made from the address
  await env.TAKES.put(`erasures/${eve}.json`, JSON.stringify({ volunteer: eve, erased_at: "2026-11-20T10:00:00.000Z" }));
  assert.equal(await tieOldAccounts(env), 0, "on no list, so not tied at the first start");
  const answer = await run(env, ["erase", "eve@example.org", "--yes"]);
  assert.match(answer, /^eve@example\.org: erased \(0 stored objects deleted/);
  assert.equal(await volunteerOf(env, "eve@example.org"), eve, "her old record, not a new identifier");
  assert.deepEqual(await keys("erasures/"), [`erasures/${eve}.json`]);
  assert.equal((await stored(`erasures/${eve}.json`)).erased_at, "2026-11-20T10:00:00.000Z");
  assert.match(env.mails.at(-1).text, /had already been deleted on 20 November 2026/);
});

test("admin.js address --yes runs only while the site is stopped", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "qv-admin-stopped-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const admin = new URL("../admin.js", import.meta.url).pathname;
  const site = createServer((req, res) => res.end("site"));
  await new Promise((resolve) => { site.listen(0, "127.0.0.1", resolve); });
  const port = site.address().port;
  const command = (args, input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [admin, ...args], {
      cwd: folder, env: { PATH: process.env.PATH, STORAGE_KEY: KEY, HOST: "127.0.0.1", PORT: String(port) },
    }, (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr }));
    child.stdin.end(input || "");
  });
  const running = await command(["address", "--yes"], "ana@example.org\nana@new.example\n");
  assert.equal(running.code, 1);
  assert.match(running.stderr, /The site is running\. A change of address is made while it is stopped/);
  assert.match(running.stderr, /sudo systemctl stop quenya-voices/);
  assert.equal((await command(["address"], "ana@example.org\nana@new.example\n")).code, 0, "looking needs no stop");
  await new Promise((resolve) => { site.close(resolve); });
  const stopped = await command(["address", "--yes"], "ana@example.org\nana@new.example\n");
  assert.equal(stopped.code, 0);
  assert.match(stopped.stdout, /^ana@example\.org: nothing was changed\. Nobody has signed in with the old address/);
});

test("at the first start, the accounts from before v1.0.0 are tied to their addresses and keep their names", async (t) => {
  const { env, call, keys, stored, signIn, me } = await setup(t);
  const old = Object.fromEntries(await Promise.all(["ana", "bea", "cid", "rev", "dan", "eve"]
    .map(async (name) => [name, await oldName(env, `${name}@example.org`)])));
  // as v0.2.0 left it: the list kept no times
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org", "bea@example.org", "cid@example.org"] }));
  await env.TAKES.put(`volunteers/${old.ana}/consent.json`, oldConsent("ana@example.org")); // an account in use
  await env.TAKES.put(`erasures/${old.bea}.json`, JSON.stringify({ volunteer: old.bea, erased_at: "2026-11-20T10:00:00.000Z" })); // deleted, still listed
  // cid: invited, never signed in. rev: a reviewer who signed in
  await env.TAKES.put(`volunteers/${old.rev}/seen.json`, JSON.stringify({ month: "2026-11" }));
  await env.TAKES.put(`volunteers/${old.dan}/consent.json`, oldConsent("dan@example.org")); // invitation ended, data kept
  await env.TAKES.put(`erasures/${old.eve}.json`, JSON.stringify({ volunteer: old.eve, erased_at: "2026-11-20T10:00:00.000Z" })); // deleted, on no list

  assert.equal(await tieOldAccounts(env), 4);
  assert.equal((await keys("addresses/")).length, 4);
  for (const name of ["ana", "bea", "rev", "dan"]) assert.equal(await volunteerOf(env, `${name}@example.org`), old[name], name);
  assert.equal(await volunteerOf(env, "cid@example.org"), null, "nothing was kept under it");
  assert.equal(await volunteerOf(env, "eve@example.org"), null, "the site knows no address for a deleted account that is on no list");
  assert.equal(await tieOldAccounts(env), null, "once");
  assert.equal((await stored("config/addresses.json")).addresses, 4);

  // the account in use is found as it was
  const ana = await me(await signIn("ana@example.org"));
  assert.equal(ana.volunteer, old.ana);
  assert.equal(ana.consent.accepted_at, "2026-10-20T10:00:00.000Z");
  // the deleted account's invitation, from before the deletion, stays ended
  const mails = env.mails.length;
  await call("/api/auth/start", { json: { email: "bea@example.org" } });
  assert.equal(env.mails.length, mails, "no sign-in code");
  // someone who signs in for the first time gets a random identifier
  assert.notEqual((await me(await signIn("cid@example.org"))).volunteer, old.cid);
});

test("on a new site the first start has nothing to tie", async (t) => {
  const { env, keys } = await setup(t);
  assert.equal(await tieOldAccounts(env), 0);
  assert.deepEqual(await keys(), ["config/addresses.json"]);
});

test("admin.js address: shows first, changes with --yes, and tells both addresses", async (t) => {
  const { env, call, signIn, me, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  await assert.rejects(run(env, ["address", "ana@example.org", "--yes"]), /usage/, "the new address is asked for too");
  await assert.rejects(run(env, ["address", "ana@example.org", "--yes"], { to: "not an address" }), /usage/);
  const shown = await run(env, ["address", "ana@example.org"], { to: "ana@new.example" });
  assert.match(shown, /^ana@example\.org: accepted the terms on .*\nNothing was changed\. To give this account the address ana@new\.example, add --yes\./);
  assert.equal(await volunteerOf(env, "ana@new.example"), null);

  env.mails.length = 0;
  const done = await run(env, ["address", " Ana@Example.org ", "--yes"], { to: " Ana@New.example " });
  assert.equal(done, "ana@example.org: the account has the address ana@new.example now. Their consent, recordings and name are as "
    + "they were; the old address can no longer be used for it (the new address was e-mailed; the old address was e-mailed).");
  assert.equal((await me(await signIn("ana@new.example"))).volunteer, ana.volunteer);
  const [toNew, toOld] = env.mails;
  assert.deepEqual([toNew.to, toOld.to], ["ana@new.example", "ana@example.org"]);
  assert.deepEqual([toNew.subject, toOld.subject], ["Quenya Voices: about your account", "Quenya Voices: about your account"],
    "the subjects do not say what the e-mails are about");
  for (const part of [
    "It is this address now.", "You sign in with this address from now on.", "the site no longer keeps it",
    `lets go of it within ${site.backup_keep_days} days`, `in our mailbox for up to ${site.request_email_months} months after our answer`,
    "stands as you gave it", "Your recordings, their reviews and the name you are credited by.", "IF YOU DID NOT ASK FOR THIS",
    "can only be changed by us, when its owner asks us by e-mail from that address: the site has no page for it", site.contact_email, site.controller,
  ]) assert.ok(toNew.text.includes(part), `the new address is told: ${part}`);
  for (const part of [
    "The account no longer uses this address.", "this is the last e-mail the site sends here", "IF YOU DID NOT ASK FOR THIS", site.contact_email,
  ]) assert.ok(toOld.text.includes(part), `the old address is told: ${part}`);
  assert.doesNotMatch(toOld.text, /new\.example/, "the old address is not told the new one");
  assert.doesNotMatch(toNew.text, /ana@example\.org/, "nor the new one the old");

  // both e-mails are in the language of the account
  for (const language of OFFERED) {
    const cookie = await signIn("ana@new.example");
    assert.equal((await call("/api/me/language", { json: { language }, cookie })).status, 200);
    const changed = await changeAddress(env, "ana@new.example", "ana@example.org");
    assert.equal(changed.language, language);
    assert.equal((await changeAddress(env, "ana@example.org", "ana@new.example")).language, language);
    await env.TAKES.delete((await env.TAKES.list({ prefix: "auth/codes/" })).objects.map(({ key }) => key)); // 3 an hour
  }

  assert.match(await run(env, ["address", "ana@example.org", "--yes"], { to: "ana@new.example" }),
    /^ana@example\.org: nothing was changed\. The account has the new address already/, "asked twice");
});

test("admin.js address: --no-notice is refused, and a mail server that is down does not undo the change", async (t) => {
  const { env, join } = await setup(t);
  const { me: ana } = await join("ana@example.org");
  const { me: bea } = await join("bea@example.org");
  env.mails.length = 0;
  await assert.rejects(run(env, ["address", "ana@example.org", "--yes", "--no-notice"], { to: "ana@new.example" }),
    /^Error: address has no option --no-notice\./);
  assert.deepEqual(env.mails, [], "nobody is e-mailed");
  assert.equal(await volunteerOf(env, "ana@new.example"), null, "nothing changed");
  assert.equal(await volunteerOf(env, "ana@example.org"), ana.volunteer);

  env.sendMail = async () => { throw Object.assign(new Error("550 bea@new.example rejected"), { code: "EENVELOPE" }); };
  const failed = await run(env, ["address", "bea@example.org", "--yes"], { to: "bea@new.example" });
  assert.match(failed, /the new address could NOT be e-mailed \(EENVELOPE\): tell them yourself; the old address could NOT be e-mailed \(EENVELOPE\)/);
  assert.doesNotMatch(failed, /550|rejected/, "the mail server's message is not shown");
  assert.equal(await volunteerOf(env, "bea@new.example"), bea.volunteer, "the change stands");
});

test("admin.js address asks for both addresses, and takes neither on the command line", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "qv-admin-address-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const admin = new URL("../admin.js", import.meta.url).pathname;
  // run in an empty folder: without storage settings, the storage is the folder .data there
  // a port where nothing answers: the site is stopped
  const closed = createServer();
  await new Promise((resolve) => { closed.listen(0, "127.0.0.1", resolve); });
  const port = closed.address().port;
  await new Promise((resolve) => { closed.close(resolve); });
  const command = (args, input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [admin, ...args], {
      cwd: folder, env: { PATH: process.env.PATH, STORAGE_KEY: KEY, HOST: "127.0.0.1", PORT: String(port) },
    }, (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr }));
    child.stdin.end(input || "");
  });
  const onTheLine = await command(["address", "ana@example.org", "ana@new.example", "--yes"]);
  assert.equal(onTheLine.code, 1);
  assert.match(onTheLine.stderr, /Do not give the address on the command line/);
  const asked = await command(["address"], " Ana@Example.org \nana@new.example\n");
  assert.equal(asked.code, 0);
  assert.match(asked.stderr, /E-mail address of the person: .*Their new e-mail address: /s, "both questions go to the terminal");
  assert.match(asked.stdout, /^ana@example\.org: never accepted the terms.*\nNothing was changed\. To give this account the address ana@new\.example, add --yes/);
  const changed = await command(["address", "--yes"], "ana@example.org\nana@new.example\n");
  assert.equal(changed.code, 0);
  assert.match(changed.stdout, /^ana@example\.org: nothing was changed\. Nobody has signed in with the old address/);
  assert.equal((await command(["address", "--yes"], "ana@example.org\n")).code, 1, "without a new address");
});

test("the e-mails about a change of address say what is true for that account", () => {
  const acceptedAt = "2026-12-01T09:30:00.000Z";
  const notInvited = addressChangedMail("ana@new.example", { accepted_at: acceptedAt, invited: false, was_invited: false }).text;
  assert.match(notInvited, /This address is not invited, as the one before it was not/);
  assert.doesNotMatch(notInvited, /You sign in with this address/);
  assert.match(notInvited, /Your consent of 1 December 2026 at 09:30 UTC stands as you gave it/);
  for (const part of ["the site no longer keeps it", `within ${site.backup_keep_days} days`,
    "our mail provider's list of the e-mails it sent within a month", `up to ${site.request_email_months} months after our answer`]) {
    assert.ok(notInvited.includes(part), `where the old address stays for a while: ${part}`);
  }
  // a reviewer whose old address the settings still name
  const reviewer = addressChangedMail("rev@new.example", { accepted_at: acceptedAt, invited: false, was_invited: true, still_listed: true }).text;
  assert.match(reviewer, /This address cannot sign in yet: the site's settings name the address you used before as a reviewer or admin/);
  assert.match(reviewer, /The site's settings still name it as a reviewer or admin until we change them\./);
  assert.doesNotMatch(reviewer, /no longer keeps it|is not invited/);
  // a new address that the settings name already
  assert.match(addressChangedMail("rev@example.org", { accepted_at: acceptedAt, invited: true, was_invited: false }).text,
    /You sign in with this address from now on\./);
  const listed = addressLeftMail("rev@example.org", { still_listed: true }).text;
  assert.match(listed, /named in the site's settings as a reviewer or admin, so it can still sign in, but not to that account/);
  assert.doesNotMatch(listed, /the last e-mail/);
});

test("the receipt of a consent says how an address is changed, and a new consent keeps the times it was", () => {
  const first = consentRecord(consentForm(), "ana@example.org");
  assert.equal(first.address_changed_at, undefined);
  const receipt = receiptMail(first, SITE).text;
  assert.match(receipt, /Change the e-mail address of your account: only we can do that, and only when you ask us by e-mail\./);
  assert.ok(receipt.includes(`Write to ${site.contact_email} from this address and name the new one. If you no longer have this `
    + "mailbox, we cannot change the address for now."));
  const changed = { ...first, email: "ana@new.example", address_changed_at: ["2026-12-13T10:00:00.000Z"], consent_version: "2026-01-01" };
  const again = consentRecord(consentForm(), "ana@new.example", changed);
  assert.deepEqual(again.address_changed_at, ["2026-12-13T10:00:00.000Z"]);
  assert.equal(again.email, "ana@new.example");
});
