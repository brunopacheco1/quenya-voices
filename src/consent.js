// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The consent volunteers give before recording: kept as short as possible; the details are in the Privacy Notice
// and the Terms (legal/). Each volunteer's consent.json keeps the exact wording they accepted. The version is the
// date in site.json, so changing the legal pages (and that date) asks everyone to accept again.
//
// Each time a consent is stored, the volunteer gets a receipt by e-mail (receiptMail): what they agreed to and
// when, how to withdraw, and their other rights. So they keep their own proof, and know where to go.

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

// The receipt e-mailed after a consent is stored: {to, subject, text}. origin: the site's address, for the links.
export function receiptMail(record, origin) {
  const page = (name) => `${origin}/${name}`;
  const plain = (text) => text.replace(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g, (_, label, name) => `${label} (${page(name)})`);
  const when = `${record.accepted_at.slice(0, 10)} at ${record.accepted_at.slice(11, 16)} UTC`;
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
