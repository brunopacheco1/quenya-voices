// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The consent volunteers give before recording: kept as short as possible; the details are in the Privacy Notice
// and the Terms (legal/). Each volunteer's consent.json keeps the exact wording they accepted. The version is the
// date in site.json, so changing the legal pages (and that date) asks everyone to accept again.
//
// Each time a consent is stored, the volunteer gets a receipt by e-mail (receiptMail): what they agreed to and
// when, how to withdraw, and their other rights. So they keep their own proof, and know where to go.
// When their account is deleted they get a second receipt (erasureMail): what was deleted and what is still kept.

import site from "../site.json" with { type: "json" };

export const CONSENT_VERSION = site.last_updated;

// Recordings are only ever used for training; the site never publishes them. Volunteers can download their own
// recordings and publish them themselves. Kept in each consent record, which the training download reads.
export const USE = "training-only";

// [label](link) is shown as a link.
export const INTRO = [
  "Your recordings stay private: we use the ones a reviewer accepts only to train open Quenya voices, and never "
    + "publish them. The published voice is an artificial one, and its licence forbids imitating real people.",
  "You can download your recordings (and publish them yourself if you like) and ask for erasure at any time under "
    + "My data: we then delete them, also from backups, and leave them out of all future training.",
];

export const STATEMENTS = [
  "I am 18 or older, and the voice I record is my own.",
  "I agree that my submitted recordings are used to train speech models that are published openly, and I "
    + "understand that a trained model may still produce speech that sounds like me. I accept the "
    + "[Terms](terms.html) and have read the [Privacy Notice](privacy.html).",
];

// Checks a consent form ({credit_name, agree}) and returns the record to store, or {error}.
// previous: the volunteer's earlier consent, if any (the terms changed since).
export function consentRecord(form, email, previous = null, now = new Date()) {
  if (!form || form.agree !== true) return { error: "Tick both statements to go on." };
  const creditName = cleanName(form.credit_name);
  if (creditName === undefined) return { error: "The name is too long (80 characters at most)." };
  return {
    email,
    credit_name: creditName || null,
    licence: USE,
    consent_version: CONSENT_VERSION,
    statements: [...INTRO, ...STATEMENTS],
    accepted_at: now.toISOString(),
    earlier: previous ? [...(previous.earlier || []), { consent_version: previous.consent_version, licence: previous.licence, accepted_at: previous.accepted_at }] : [],
  };
}

// Whether a stored consent covers recording now: the current terms, for training only.
export function consentCurrent(consent) {
  return Boolean(consent) && consent.consent_version === CONSENT_VERSION && consent.licence === USE;
}

// The trimmed name, "" for none, or undefined if it is too long.
export function cleanName(name) {
  const clean = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  return clean.length > 80 ? undefined : clean;
}

// A stored time (ISO, UTC) as British English writes it: "8 December 2026 at 14:05 UTC".
const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export const whenUtc = (iso) => `${DAY.format(new Date(iso))} at ${iso.slice(11, 16)} UTC`;

// The receipt e-mailed after a consent is stored: {to, subject, text}. origin: the site's address, for the links.
export function receiptMail(record, origin) {
  const page = (name) => `${origin}/${name}`;
  const plain = (text) => text.replace(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g, (_, label, name) => `${label} (${page(name)})`);
  const when = whenUtc(record.accepted_at);
  const myData = `${origin}/#my-data`;
  return {
    to: record.email,
    subject: "Your consent to Quenya Voices: receipt",
    text: [
      `This is the receipt of your consent. On ${when} you accepted the terms of Quenya Voices `
        + `(version ${record.consent_version}) with this e-mail address. Keep this e-mail: it is your own proof.`,
      "",
      "WHAT YOU AGREED TO",
      ...record.statements.map((statement) => `- ${plain(statement)}`),
      "",
      `Name to credit you by: ${record.credit_name || "none"}`,
      "",
      "HOW TO WITHDRAW",
      "You can withdraw your consent at any time, free of charge and without giving a reason:",
      `${myData} (sign in, then "Delete my account").`,
      "That erases your consent, your recordings and their reviews, and leaves them out of every future "
        + "training. Models already trained stay as they are. If you cannot sign in, write to "
        + `${site.contact_email} and we do it for you.`,
      "",
      "YOUR OTHER RIGHTS",
      `- See and download everything we keep about you, your recordings included: ${myData}`,
      "- Correct the name you are credited by: on the same page.",
      `- Ask us to restrict how your data is used, or object to it: write to ${site.contact_email}.`,
      `- Complain to a data protection authority: in ${site.country} the ${site.supervisory_authority} `
        + `(${site.supervisory_authority_url}), or the one where you live or work.`,
      "All of this is free of charge, and we answer within one month.",
      "",
      `The details: ${page("privacy.html")} and ${page("terms.html")}`,
      "",
      `${site.controller}, ${site.controller_address} (${site.website}) is responsible for your data.`,
      `Contact: ${site.contact_email}`,
    ].join("\n"),
  };
}

// The receipt e-mailed when an account is deleted: {to, subject, text}. erased: what eraseVolunteer returned.
// by: "volunteer" (Delete my account on the site) or "admin" (admin.js, for someone who could not sign in).
// origin: the site's address, for the link; admin.js has none. It is the last e-mail to that address: the caller
// holds the address only until this is sent.
export function erasureMail(email, erased, { origin, by = "volunteer" } = {}) {
  const how = by === "admin" ? "by us, as you asked" : 'as you asked under "Delete my account"';
  return {
    to: email,
    subject: "Your Quenya Voices account was deleted: receipt",
    text: [
      `This is the receipt of your request. On ${whenUtc(erased.erased_at)} the Quenya Voices account of this `
        + `e-mail address was deleted, ${how}. Keep this e-mail: it is your own proof.`,
      "",
      "WHAT WAS DELETED",
      "- Your consent and the name you were credited by.",
      "- All your recordings and their reviews.",
      "- Your invitation and your sign-ins: this address can no longer sign in.",
      "They are gone from our storage now, and from its second copy within a day. Your recordings are left out "
        + "of every future training.",
      "",
      "WHAT IS STILL KEPT",
      "- A record that the account was deleted: a scrambled identifier and the time, without your e-mail address "
        + "or name. With it, the copies of your recordings made for training are deleted too.",
      ...(erased.proof_kept ? ["- With that record, what you had agreed to and when. A reviewer had accepted "
        + "recordings of yours, so they may be part of a trained model: we keep this proof of your consent for as "
        + "long as such a model is published."] : []),
      "- Models already trained stay as they are.",
      "- Our mail provider keeps a list of the e-mails it sent you, this one included, for up to one month.",
      "We have not kept your e-mail address, so this is the last e-mail you get from us.",
      "",
      "IF YOU DID NOT ASK FOR THIS",
      `Write to ${site.contact_email} at once. What was deleted cannot be brought back, but we can look into `
        + "what happened.",
      "",
      "YOUR RIGHTS",
      `- Ask us anything about your data: write to ${site.contact_email}. It is free of charge, and we answer `
        + "within one month.",
      `- Complain to a data protection authority: in ${site.country} the ${site.supervisory_authority} `
        + `(${site.supervisory_authority_url}), or the one where you live or work.`,
      ...(origin ? ["", `The details: ${origin}/privacy.html`] : []),
      "",
      `${site.controller}, ${site.controller_address} (${site.website}) is responsible for your data.`,
      `Contact: ${site.contact_email}`,
    ].join("\n"),
  };
}
