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

const listed = (list) => (list || "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);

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

// Adds (add = true) or removes an e-mail; returns the new list. One change at a time: the list is read, changed
// and written back, so two changes at once would lose one (and bring a removed address back).
export function changeInvite(env, email, add, now = Date.now()) {
  const target = email.trim().toLowerCase();
  return oneAtATime("invitations", async () => {
    const { emails: current, invited_at: times } = await read(env);
    const others = current.filter((entry) => entry !== target);
    const emails = (add ? [...others, target] : others).sort();
    if (emails.join() !== current.join()) {
      const invitedAt = Object.fromEntries(emails
        .map((entry) => [entry, entry === target ? new Date(now).toISOString() : times[entry]])
        .filter(([, time]) => time));
      await env.TAKES.put(KEY, JSON.stringify({ emails, invited_at: invitedAt }));
    }
    return emails;
  });
}
