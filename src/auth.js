// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Sign-in with a one-time code sent by e-mail, for invited people only (see invites.js).
//
// 1. POST /api/auth/start {email, language}: if the address is invited, an 8-digit code is e-mailed to it (3 an hour
//    and 10 a day at most), in the language of the page that asked, which is stored nowhere. The answer is the same
//    whether it is invited, rate-limited or not, and it leaves before any of that is looked up, so neither the answer
//    nor the time it takes tells strangers who takes part.
// 2. POST /api/auth/verify {email, code, language, chosen}: a right code (within 15 minutes, at most 5 tries) starts a
//    session: a random token in an HttpOnly, Secure, SameSite=Lax cookie, valid for 30 days (1 day for reviewers and
//    admins). A wrong try costs the same work (one read, one write) whether a code is waiting for that address
//    or not, again for the timing. Only a right code looks at the language (writeSeen).
// 3. POST /api/auth/signout ends it.
// With 8 digits, 5 tries a code and 10 codes a day, guessing for a whole year gets in about once in 5,000 times.
// Every request checks the session and that the address may still sign in (maySignIn), so removing an invitation
// signs that person out everywhere, and so does the deletion of their account, from the moment its record is
// written; both also delete that person's codes and sessions (endSessions). So does a change of the account's
// address, for the old address (changeAddress in worker.js).
//
// Codes and tries are counted in storage, which has no atomic updates, so this server handles the sign-in requests
// of one address one at a time (oneAtATime in background.js). That holds because it runs as a single process
// (deploy/).
//
// What this cannot stop: someone who knows an invited address can use up its codes (3 an hour, 10 a day) or the
// 5 tries of a waiting code, and so keep its owner out for a while. The limits per visitor in limit.js make that
// slower; the limits per address stay, because they are what keeps guessing hopeless.
//
// Storage (encrypted, like everything else):
//   auth/codes/<keyed e-mail hash>.json   {code_hash, expires_at, attempts, sent: [times]}
//   auth/sessions/<token hash>.json       {email, created_at, expires_at}
//   auth/decoy.json                       written by wrong tries when no code is waiting (see above): random bytes
//   volunteers/<volunteer>/seen.json      {month, warned_at?, language?}: the month of the last sign-in, for the rule
//                                         that ends accounts nobody uses (removeInactive in worker.js), and the
//                                         language this person uses the site in, for the page and the e-mails
// Only hashes of the codes and tokens are stored.

import { later, oneAtATime } from "./background.js";
import { erasureOf, isAfter } from "./erasures.js";
import { invitations, isPrivileged, validEmail } from "./invites.js";
import { isOffered, textsIn } from "./languages.js";
import { findVolunteer, inTurnOf, volunteerId, volunteerOf } from "./addresses.js";
import { cannotBeRead, listAll, pseudonym, readJson } from "./storage.js";
import { errorOf, msg } from "../public/lib/i18n.js";

// On HTTPS the cookie's name starts with __Host-: browsers then only accept it from this very site, over HTTPS,
// so another site under the same domain (anything.pacheco.lu) cannot plant a session of its own here. Local
// development runs on plain http://localhost, where browsers refuse that prefix.
export const SESSION_COOKIE = "__Host-qv_session";
const LOCAL_SESSION_COOKIE = "qv_session";
const CODE_DIGITS = 8;
const CODE_MINUTES = 15;
const MAX_ATTEMPTS = 5;
const CODES_PER_HOUR = 3;
const CODES_PER_DAY = 10;
export const SESSION_DAYS = 30;
// Reviewers hear every recording that waits for review, and admins decide who gets in: their sign-in ends sooner,
// so a browser left signed in, or a stolen cookie, is of use for a day at most.
const PRIVILEGED_SESSION_DAYS = 1;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DECOY_KEY = "auth/decoy.json";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// On localhost, DEV_EMAIL is signed in without a code (local development only: server.js drops it in production).
const devSignIn = (request, env) => Boolean(env.DEV_EMAIL) && LOCAL_HOSTS.has(new URL(request.url).hostname);

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const codeKey = async (env, email) => `auth/codes/${await pseudonym(env, `sign-in code:${email}`)}.json`;

function randomCode() {
  // CODE_DIGITS digits, without modulo bias
  const range = 10 ** CODE_DIGITS;
  const limit = Math.floor(2 ** 32 / range) * range;
  let value;
  do value = crypto.getRandomValues(new Uint32Array(1))[0]; while (value >= limit);
  return String(value % range).padStart(CODE_DIGITS, "0");
}

// "1234 5678": easier to read and type; spaces are dropped again when the code is checked.
const spaced = (code) => code.replace(/(\d{4})(?=\d)/g, "$1 ");

function randomToken() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

// 64 hex characters, like a SHA-256.
function randomHex() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function cookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

const writeJson = (env, key, value) => env.TAKES.put(key, JSON.stringify(value));

const https = (request) => new URL(request.url).protocol === "https:";
const cookieName = (request) => (https(request) ? SESSION_COOKIE : LOCAL_SESSION_COOKIE);

export function sessionCookie(token, request, maxAgeSeconds) {
  const secure = https(request) ? "; Secure" : "";
  return `${cookieName(request)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

const normalize = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");

// Whether this address may sign in or, with `started` (the time a session began), stay signed in. It must be
// invited: named in the site's settings as a reviewer or admin, or on the invitation list. And the deletion of
// its account, if there was one, ends what is from before it at the moment its record is written (erasures.js):
// an invitation made before it and a session started before it do not count any more, also while the storage
// still holds them. Someone who is invited again starts afresh, and so does a reviewer or admin who signs in
// again.
export async function maySignIn(env, email, started = null) {
  const target = normalize(email);
  const privileged = isPrivileged(env, target);
  const invite = privileged ? null : (await invitations(env)).find((entry) => entry.email === target);
  if (!privileged && !invite) return false;
  // an address nobody has signed in with has no account, so none that was deleted
  const volunteer = await volunteerOf(env, target);
  const erasure = volunteer ? await erasureOf(env, volunteer) : null;
  if (started !== null && !isAfter(erasure, started)) return false;
  return privileged || isAfter(erasure, invite.invited_at);
}

// The e-mail of the signed-in person (lower case), or null. On localhost, DEV_EMAIL signs in without a code.
export async function volunteerEmail(request, env, now = Date.now()) {
  if (devSignIn(request, env)) return env.DEV_EMAIL.toLowerCase();
  const token = cookie(request, cookieName(request));
  if (!token || token.length > 100) return null;
  const session = await readJson(env, `auth/sessions/${await sha256(token)}.json`);
  if (!session || Date.parse(session.expires_at) < now) return null;
  return (await maySignIn(env, session.email, session.created_at)) ? session.email : null;
}

// The identifier of the person a signed-in request is from (addresses.js), or null. A session whose address leads
// nowhere any more signs in nobody: an admin gave its account another address (changeAddress in worker.js), or
// the object that tied it went missing (signing in again ties it again). A local development sign-in (DEV_EMAIL)
// never went through verifySignIn, so its address is tied here.
export function signedInVolunteer(request, env, email) {
  return devSignIn(request, env) ? volunteerId(env, email) : volunteerOf(env, email);
}

// Answers at once, the same for everyone, and only then looks the address up and sends the code: see sendCode.
// Returns {status, body}.
export async function startSignIn(env, form, now = Date.now()) {
  const email = normalize(form?.email);
  if (!validEmail(email)) return { status: 400, body: errorOf(msg("That is not an e-mail address.")) };
  // Not awaited: the invitation list, the hourly limit and a slow or failing mail server must not change the
  // answer or how long it takes. What goes wrong is logged without the address.
  later(() => sendCode(env, email, form.language, now), "a sign-in code could not be sent");
  return { status: 200, body: { sent: true } };
}

// E-mails a new code to an invited address, unless it already got CODES_PER_HOUR or CODES_PER_DAY. In English when the
// language is not offered.
async function sendCode(env, email, language, now) {
  if (!(await maySignIn(env, email))) return;
  const key = await codeKey(env, email);
  const code = await oneAtATime(key, async () => {
    const previous = await readJson(env, key);
    const sent = (previous?.sent || []).filter((time) => now - Date.parse(time) < DAY_MS);
    const lastHour = sent.filter((time) => now - Date.parse(time) < HOUR_MS);
    if (lastHour.length >= CODES_PER_HOUR || sent.length >= CODES_PER_DAY) return null;
    const fresh = randomCode();
    await writeJson(env, key, {
      code_hash: await sha256(`${email}:${fresh}`),
      expires_at: new Date(now + CODE_MINUTES * 60 * 1000).toISOString(),
      attempts: 0,
      sent: [...sent, new Date(now).toISOString()],
    });
    return fresh;
  });
  if (!code) return;
  const t = textsIn(language);
  // The code is not in the subject: the mail provider's list of sent e-mails keeps subject lines.
  await env.sendMail({
    to: email,
    subject: t("Your Quenya Voices sign-in code"),
    text: [
      t("Your sign-in code for Quenya Voices is {code}.", { code: spaced(code) }),
      "",
      t("It works for {minutes} minutes. If you did not ask for it, you can ignore this e-mail.", { minutes: CODE_MINUTES }),
    ].join("\n"),
  });
}

// Checks a code and starts a session. form.language: the language of the page, kept with the account if none is yet, or
// if the person has chosen it on that page (form.chosen). Returns {status, body, cookie?}.
export async function verifySignIn(env, form, request, now = Date.now()) {
  const email = normalize(form?.email);
  const code = typeof form?.code === "string" ? form.code.replace(/\s/g, "") : "";
  const wrong = { status: 400, body: errorOf(msg("The code is wrong or has expired. Ask for a new one.")) };
  if (!validEmail(email) || !new RegExp(`^\\d{${CODE_DIGITS}}$`).test(code)) return wrong;
  const key = await codeKey(env, email);
  const right = await oneAtATime(key, async () => {
    const stored = await readJson(env, key);
    const waiting = Boolean(stored?.code_hash) && Date.parse(stored.expires_at) >= now && stored.attempts < MAX_ATTEMPTS;
    const given = await sha256(`${email}:${code}`);
    if (waiting && sameText(given, stored.code_hash)) {
      // used up, but the sending times stay for the hourly and daily limits
      await writeJson(env, key, { sent: stored.sent });
      return true;
    }
    // Every wrong try writes once: the count of tries if a code is waiting, otherwise a record that means
    // nothing (random bytes: nothing about the address or the code that was typed). So the time the answer
    // takes does not tell whether a code was sent to this address.
    if (waiting) await writeJson(env, key, { ...stored, attempts: stored.attempts + 1 });
    else await writeJson(env, DECOY_KEY, { code_hash: randomHex(), expires_at: new Date(now).toISOString(), attempts: 0, sent: [] });
    return false;
  });
  if (!right) return wrong;
  const token = randomToken();
  const days = isPrivileged(env, email) ? PRIVILEGED_SESSION_DAYS : SESSION_DAYS;
  // Starts the session, in that person's turn, if the address may still sign in.
  const start = async (volunteer) => {
    if (!(await maySignIn(env, email))) return false;
    await writeJson(env, `auth/sessions/${await sha256(token)}.json`, {
      email,
      // when it is written, not when the request began: a sign-in that waited behind the deletion of the same
      // account must not look older than that deletion, or it would be over at once (maySignIn)
      created_at: new Date(Math.max(now, Date.now())).toISOString(),
      expires_at: new Date(now + days * DAY_MS).toISOString(),
    });
    await writeSeen(env, volunteer, now, form);
    return true;
  };
  // One at a time with everything else done for this address and this person, an erasure and the end of the
  // invitation above all (inTurnOf). An erasure that came first has ended the invitation: no session then. One
  // that comes after ends this session with the rest.
  const signedIn = await inTurnOf(env, email, async (known) => {
    if (known) return start(known);
    // The first sign-in of this address gives it its identifier (addresses.js): only once the invitation was
    // checked, so that a stranger's address leaves nothing in the storage.
    if (!(await maySignIn(env, email))) return false;
    const volunteer = await volunteerId(env, email);
    return oneAtATime(`volunteer:${volunteer}`, () => start(volunteer));
  });
  if (!signedIn) return wrong;
  return { status: 200, body: { signed_in: true }, cookie: sessionCookie(token, request, days * 24 * 3600) };
}

// Keeps the month of the last sign-in (not the day): accounts nobody uses for a long time are ended after a
// warning (removeInactive in worker.js). Signing in also takes back such a warning. The language kept with the account
// stays, unless the person has just chosen another one; a first sign-in keeps the one of the page.
async function writeSeen(env, volunteer, now, { language, chosen } = {}) {
  const key = `volunteers/${volunteer}/seen.json`;
  // A damaged record must not keep anybody from signing in: it is written anew. A storage that does not answer is another
  // matter: the sign-in fails then, as with everything else, and the language that was chosen is not lost.
  const kept = (await readJson(env, key).catch((err) => (cannotBeRead(err) ? null : Promise.reject(err))))?.language;
  const next = isOffered(language) && (chosen === true || !kept) ? language : kept;
  await writeJson(env, key, { month: new Date(now).toISOString().slice(0, 7), ...(next ? { language: next } : {}) });
}

// The same note without a sign-in: for someone who cannot sign in any more (their invitation was ended, their
// data kept) and who answered the warning by e-mail (admin.js keep).
export async function noteSignIn(env, email, now = Date.now()) {
  const volunteer = await findVolunteer(env, email);
  if (!volunteer) return;
  // one at a time with everything else that changes this volunteer's data: removeInactive writes this record too
  await oneAtATime(`volunteer:${volunteer}`, () => writeSeen(env, volunteer, now));
}

export async function signOut(env, request) {
  const token = cookie(request, cookieName(request));
  if (token && token.length <= 100) await env.TAKES.delete(`auth/sessions/${await sha256(token)}.json`);
  return { status: 200, body: { signed_out: true }, cookie: sessionCookie("", request, 0) };
}

// The session records of an address: [{key, created_at, expires_at}].
async function sessionRecords(env, email) {
  const target = normalize(email);
  const found = [];
  for (const { key } of await listAll(env, "auth/sessions/")) {
    const record = await readJson(env, key);
    if (record?.email === target) found.push({ key, created_at: record.created_at, expires_at: record.expires_at });
  }
  return found;
}

// When sign-in codes were e-mailed to an address in the last day (older times are not kept), for its owner's copy
// of their data.
export async function codesSentTo(env, email) {
  return (await readJson(env, await codeKey(env, normalize(email))))?.sent || [];
}

// When an address signed in and until when each sign-in lasts, for its owner's copy of their data.
export async function sessionsOf(env, email) {
  return (await sessionRecords(env, email)).map(({ created_at, expires_at }) => ({ created_at, expires_at }));
}

// Deletes every code and session of an address: when its invitation is removed or the account erased.
export async function endSessions(env, email) {
  await env.TAKES.delete(await codeKey(env, normalize(email)));
  for (const { key } of await sessionRecords(env, email)) await env.TAKES.delete(key);
}

// Every session in the storage, with the scrambled id of its owner: [{key, volunteer, created_at}]. For the
// daily clean-up, which deletes the sessions that the deletion of an account had to end and the storage refused
// then (finishErasures in worker.js): it knows the id, not the address.
export async function sessionOwners(env) {
  const found = [];
  const owners = new Map(); // address -> id: asked once for each address
  for (const { key } of await listAll(env, "auth/sessions/")) {
    const record = await readJson(env, key);
    if (!record?.email) continue;
    if (!owners.has(record.email)) owners.set(record.email, await volunteerOf(env, record.email));
    found.push({ key, volunteer: owners.get(record.email), created_at: record.created_at });
  }
  return found;
}

// Deletes sessions that ended, and the times codes were sent once they are a day old (the daily limit needs
// them until then): so no such time is kept for more than two days. Run daily by server.js.
export async function removeExpired(env, now = Date.now()) {
  for (const { key } of await listAll(env, "auth/codes/")) await removeOldCodeTimes(env, key, now);
  for (const { key } of await listAll(env, "auth/sessions/")) {
    const record = await readJson(env, key);
    if (!record || Date.parse(record.expires_at) < now) await env.TAKES.delete(key);
  }
}

// One code record: drops the sending times older than a day, and the whole record when nothing is left and
// no code is waiting. One at a time with the sign-in requests of that address, which use the same record.
function removeOldCodeTimes(env, key, now) {
  return oneAtATime(key, async () => {
    const record = await readJson(env, key);
    const sent = (record?.sent || []).filter((time) => now - Date.parse(time) <= DAY_MS);
    const waiting = Boolean(record?.expires_at) && Date.parse(record.expires_at) > now;
    if (!sent.length && !waiting) await env.TAKES.delete(key);
    else if (sent.length !== (record.sent || []).length) await writeJson(env, key, { ...record, sent });
  });
}
