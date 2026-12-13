// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Which person an e-mail address belongs to.
//
// Everything a person has in the storage is named with their identifier (<volunteer>: 16 hex characters). From
// v1.0.0 it is drawn at random at the first sign-in; an account from before keeps the one it had, a keyed hash of
// its address. Either way it never changes. So the address of an account can be changed without moving or
// renaming a single object (changeAddress in worker.js), and what was made from their recordings keeps naming
// the same person.
//
// What ties an address to an identifier is one small object:
//   addresses/<keyed hash of the address>.json   {volunteer, since}
// Its name is a keyed hash (pseudonym in storage.js) and it holds no address: someone who knows an address cannot
// tell from the storage whether it takes part, and someone who reads the object learns no address.
// It is written at the first sign-in of an address. It stays for as long as anything is kept under its
// identifier, the record of a deleted account included (erasures.js): that record ends the invitation and the
// sign-ins from before it, and for that the site must find it from the address. It goes with the last of those
// (forgetAddress), unless the address is invited again.
//
// An address that leads nowhere may still have an account: its object went missing (a fault in the storage), or
// the account is from before v1.0.0 and was never tied. Such an account is found again (lostAccountOf) and the
// address tied to it, at a sign-in, by admin.js and by the daily clean-up: the account whose consent names the
// address, or the one the address named before v1.0.0. Only an account that no other address leads to: one that
// another address leads to has moved there (changeAddress), and a consent that still names the old address is out
// of date, not a claim. So whoever has an account's old address later never gets that account. Between two such
// accounts for one address nothing is guessed.

import { oneAtATime } from "./background.js";
import { invitations } from "./invites.js";
import { pseudonym } from "./storage.js";

export const VOLUNTEER_ID = /^[0-9a-f]{16}$/;
const TIED = "config/addresses.json";
const AT_ONCE = 8;

const clean = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");
const readJson = async (env, key) => (await (await env.TAKES.get(key))?.json()) ?? null;

// The name of the object that ties this address to its volunteer.
export async function addressKey(env, email) {
  return `addresses/${await pseudonym(env, `address:${clean(email)}`)}.json`;
}

async function tiedTo(env, key) {
  const record = await readJson(env, key);
  return VOLUNTEER_ID.test(record?.volunteer || "") ? record.volunteer : null;
}

// The identifier this address leads to, or null. Reads one object and writes nothing: for what runs at every
// request, and for whatever must not tie an address.
export async function volunteerOf(env, email) {
  return tiedTo(env, await addressKey(env, email));
}

// Runs fn(volunteer) in the turn of this address, and inside it in the turn of the person the address leads to,
// one at a time with everything else that changes their data (handleApi in worker.js takes that second turn).
// volunteer is null for an address that has no account. The address's turn comes first, so that a first sign-in,
// which ties the address, and the end of its invitation, which unties it, cannot cross; and so it is never asked
// for inside a person's turn. If the address came to lead elsewhere while this waited, it asks again.
export function inTurnOf(env, email, fn) {
  return oneAtATime(`address:${clean(email)}`, async () => {
    for (;;) {
      const volunteer = await findVolunteer(env, email);
      if (!volunteer) return fn(null);
      const moved = {};
      const result = await oneAtATime(`volunteer:${volunteer}`, async () => (
        await volunteerOf(env, email) === volunteer ? fn(volunteer) : moved));
      if (result !== moved) return result;
    }
  });
}

// Ties an address to an identifier.
export async function tieAddress(env, email, volunteer, now = Date.now()) {
  await env.TAKES.put(await addressKey(env, email), JSON.stringify({ volunteer, since: new Date(now).toISOString() }));
}

// The address is tied to nothing any more: if it is invited again, it starts as someone new.
export async function forgetAddress(env, email) {
  await env.TAKES.delete(await addressKey(env, email));
}

// Every object that ties an address: [{key, volunteer}].
async function ties(env) {
  const found = [];
  let cursor;
  do {
    const page = await env.TAKES.list({ prefix: "addresses/", cursor });
    for (const { key } of page.objects) found.push({ key, volunteer: await tiedTo(env, key) });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return found;
}

// The names of the objects that tie an address to this identifier: one, or two while a change of address is
// under way. For when the last thing kept under an identifier goes, and only the identifier is known.
export async function addressKeysOf(env, volunteer) {
  return (await ties(env)).filter((tie) => tie.volunteer === volunteer).map((tie) => tie.key);
}

// The identifiers that some address leads to.
export async function reachedIds(env) {
  return new Set((await ties(env)).map((tie) => tie.volunteer).filter(Boolean));
}

// Every consent record: [{volunteer, email}] (email: the address it names, or undefined).
async function consents(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.TAKES.list({ prefix: "volunteers/", cursor });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const records = keys.map((key) => key.split("/"))
    .filter((parts) => parts.length === 3 && VOLUNTEER_ID.test(parts[1]) && parts[2] === "consent.json");
  const found = [];
  for (let i = 0; i < records.length; i += AT_ONCE) {
    found.push(...await Promise.all(records.slice(i, i + AT_ONCE).map(async ([, volunteer]) => (
      { volunteer, email: (await readJson(env, `volunteers/${volunteer}/consent.json`))?.email }))));
  }
  return found;
}

// The name a person's objects had before v1.0.0: a keyed hash of the address itself.
const oldName = async (env, email) => (await pseudonym(env, `volunteer:${clean(email)}`)).slice(0, 16);

async function anythingUnder(env, volunteer) {
  if (await env.TAKES.get(`erasures/${volunteer}.json`)) return true;
  for (const prefix of ["volunteers", "recordings", "queue", "accepted"]) {
    if ((await env.TAKES.list({ prefix: `${prefix}/${volunteer}/` })).objects.length) return true;
  }
  return false;
}

// The account of an address that leads nowhere, if it has one (see the top of this file), or null. Throws when
// two accounts could be it: nothing is guessed. No address here: the message goes to the log.
async function lostAccountOf(env, email) {
  const address = clean(email);
  const candidates = new Set((await consents(env)).filter((consent) => consent.email === address)
    .map((consent) => consent.volunteer));
  const old = await oldName(env, address);
  if (!candidates.has(old) && await anythingUnder(env, old)) candidates.add(old);
  if (!candidates.size) return null;
  const reached = await reachedIds(env);
  const lost = [...candidates].filter((volunteer) => !reached.has(volunteer));
  if (lost.length > 1) throw new Error("storage: two accounts could belong to the same e-mail address");
  return lost[0] || null;
}

const newId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex");

// The identifier of the person with this address; an account found again is tied to it. With create, an address
// that has no account gets a new identifier; without, it stays untied and this returns null. One at a time for
// an address, so that two sign-ins at once do not draw two identifiers.
async function resolve(env, email, create) {
  const key = await addressKey(env, email);
  return (await tiedTo(env, key)) || oneAtATime(key, async () => {
    const meanwhile = await tiedTo(env, key);
    if (meanwhile) return meanwhile;
    const volunteer = (await lostAccountOf(env, email)) || (create ? newId() : null);
    if (volunteer) await env.TAKES.put(key, JSON.stringify({ volunteer, since: new Date().toISOString() }));
    return volunteer;
  });
}

// The identifier of the person with this address, or null when it has no account. An account found again is
// tied to the address (see the top of this file); a new one is never made.
export function findVolunteer(env, email) {
  return resolve(env, email, false);
}

// The identifier of the person with this address; an address that has no account gets a new one. Only for someone
// who may sign in, or whose data is being handled: a stranger's address must not leave a trace here.
export function volunteerId(env, email) {
  return resolve(env, email, true);
}

// Once, at the first start of v1.0.0 (server.js, and admin.js if it runs first): ties every address the site
// knows to the account it had, which keeps its identifier. The addresses it knows: the invitation list, the
// reviewers and admins in the settings, and the consent records. So a record of a deleted account still ends the
// invitation it was made under, and nobody finds an empty account in place of their own. An address with no
// account, or with two that could be it, stays untied (the second is refused at a sign-in, and reported by the
// daily clean-up). Returns how many addresses were tied, or null when this had been done.
export async function tieOldAccounts(env, now = Date.now()) {
  if (await env.TAKES.get(TIED)) return null;
  let tied = 0;
  const known = [
    ...(await invitations(env)).map((invite) => invite.email),
    ...`${env.ADMINS || ""},${env.REVIEWERS || ""}`.split(","),
    ...(await consents(env)).map((consent) => consent.email),
  ].map(clean).filter(Boolean);
  for (const email of new Set(known)) {
    if (await volunteerOf(env, email)) continue;
    try {
      if (await findVolunteer(env, email)) tied += 1;
    } catch (err) {
      if (!/^storage: two accounts/.test(err.message)) throw err;
    }
  }
  await env.TAKES.put(TIED, JSON.stringify({ tied_at: new Date(now).toISOString(), addresses: tied }));
  return tied;
}
