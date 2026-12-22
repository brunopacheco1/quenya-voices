// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Invitations: who may sign in. Admins manage the list on the site (Invitations); it is kept, encrypted, in
// config/invites.json: {emails: [...], invited_at: {e-mail: time}}. The e-mails in ADMINS and REVIEWERS are always
// invited. An invitation nobody used is removed after a while (removeOld in worker.js), which is why the time of
// each invitation is kept.

import { oneAtATime } from "./background.js";

const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const KEY = "config/invites.json";

export function validEmail(email) {
  return typeof email === "string" && email.length <= 254 && EMAIL.test(email.trim());
}

// The addresses of a setting (REVIEWERS, ADMINS), separated by commas.
export const listed = (list) => (list || "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);

async function read(env) {
  const stored = (await (await env.TAKES.get(KEY))?.json()) || {};
  return { emails: stored.emails || [], invited_at: stored.invited_at || {} };
}

export async function listInvites(env) {
  return (await read(env)).emails;
}

// [{email, invited_at}]; invited_at is null for an invitation made before the times were kept.
export async function invitations(env) {
  const { emails, invited_at: times } = await read(env);
  return emails.map((email) => ({ email, invited_at: times[email] || null }));
}

// Reviewers and admins: the addresses in REVIEWERS and ADMINS.
export function isPrivileged(env, email) {
  const target = email.trim().toLowerCase();
  return listed(env.ADMINS).includes(target) || listed(env.REVIEWERS).includes(target);
}

export async function isInvited(env, email) {
  const target = email.trim().toLowerCase();
  return isPrivileged(env, target) || (await listInvites(env)).includes(target);
}

// Gives every invitation without a time the time `now`. One made before the times were kept would otherwise
// never count as unused, and its address would be kept for ever. Returns how many were dated.
// datable(email): false for an invitation that must stay without a time. A time of today would make it look
// like a new invitation, which is wrong for one that the deletion of an account has ended (see removeOld).
export function dateInvitations(env, now = Date.now(), datable = async () => true) {
  return oneAtATime("invitations", async () => {
    const { emails, invited_at: times } = await read(env);
    const undated = [];
    for (const email of emails) {
      if (!times[email] && await datable(email)) undated.push(email);
    }
    if (undated.length) {
      const stamp = new Date(now).toISOString();
      const invitedAt = { ...times, ...Object.fromEntries(undated.map((email) => [email, stamp])) };
      await env.TAKES.put(KEY, JSON.stringify({ emails, invited_at: invitedAt }));
    }
    return undated.length;
  });
}

// Adds (add = true) or removes an e-mail; returns the new list. One change at a time: the list is read, changed
// and written back, so two changes at once would lose one (and bring a removed address back).
// Inviting someone who is on the list already is a new invitation, with a new time: it counts as unused from
// now, and an earlier deletion of that person's account does not end it (maySignIn in auth.js).
export function changeInvite(env, email, add, now = Date.now()) {
  const target = email.trim().toLowerCase();
  return oneAtATime("invitations", async () => {
    const { emails: current, invited_at: times } = await read(env);
    const others = current.filter((entry) => entry !== target);
    const emails = (add ? [...others, target] : others).sort();
    if (add || emails.join() !== current.join()) {
      const invitedAt = Object.fromEntries(emails
        .map((entry) => [entry, entry === target ? new Date(now).toISOString() : times[entry]])
        .filter(([, time]) => time));
      await env.TAKES.put(KEY, JSON.stringify({ emails, invited_at: invitedAt }));
    }
    return emails;
  });
}

// Passes the invitation of one address on to another, with its time: what a change of an account's address does
// (changeAddress in worker.js). An address that is not invited passes nothing on, and a new address that has an
// invitation of its own keeps that one. One write, so the list never holds neither or both by halves. Returns
// whether the new address is on the list afterwards.
export function moveInvite(env, from, to) {
  const [old, fresh] = [from, to].map((email) => email.trim().toLowerCase());
  return oneAtATime("invitations", async () => {
    const { emails: current, invited_at: times } = await read(env);
    if (!current.includes(old)) return current.includes(fresh);
    const emails = [...new Set([...current.filter((entry) => entry !== old), fresh])].sort();
    const invitedAt = Object.fromEntries(emails
      .map((entry) => [entry, entry === fresh ? times[fresh] || times[old] : times[entry]])
      .filter(([, time]) => time));
    await env.TAKES.put(KEY, JSON.stringify({ emails, invited_at: invitedAt }));
    return true;
  });
}

// Ends the invitation of an address if it was made before `time` (milliseconds), or carries no time: what the
// deletion of an account does. An invitation made since stays: it is that person being invited again. Returns
// whether an invitation was ended.
export function endInviteBefore(env, email, time) {
  const target = email.trim().toLowerCase();
  return oneAtATime("invitations", async () => {
    const { emails: current, invited_at: times } = await read(env);
    if (!current.includes(target) || Date.parse(times[target]) > time) return false;
    const emails = current.filter((entry) => entry !== target);
    const invitedAt = Object.fromEntries(emails.map((entry) => [entry, times[entry]]).filter(([, at]) => at));
    await env.TAKES.put(KEY, JSON.stringify({ emails, invited_at: invitedAt }));
    return true;
  });
}
