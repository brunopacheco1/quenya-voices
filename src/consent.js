// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The consent volunteers give before recording: kept as short as possible; the details are in the Privacy Notice
// and the Terms (legal/). Each volunteer's consent.json keeps the exact wording they were shown and which
// statements they ticked. The version is the date in site.json, so changing the legal pages (and that date) asks
// everyone to accept again.
//
// There are two consents, in two steps, and no third one. This file holds step 1, before recording: consent to train models and to test them.
// It is no yes to publishing. Step 2 comes later, for each model by itself: everyone whose recordings trained it
// hears it, and then says yes or no to that exact file. Without a yes from all of them it is not published, and a
// yes never carries over to another model. So a model that is not published yet is never published once the
// account of someone in it is gone, whatever the reason: nobody is left to say yes. The e-mail before a new series of
// trainings (trainings.js) is a notice and asks for nothing: training rests on step 1 alone.
//
// The statements of step 1 are kept apart on purpose (GDPR art. 7(2)): a confirmation (age, own voice), the
// consent itself, and the Terms (a contract). The consent has one purpose: to train and test Quenya speech models,
// so that one can be published later if everyone in it agrees. It covers the training, the two automatic checks before
// any volunteer listens (which this project treats as needing explicit consent), and that the other volunteers of the
// same model hear it in step 2. It is withdrawn by deleting the account (art. 7(3)). After a withdrawal the
// project stops offering a published model, but nobody can take back the copies others already have, so the texts
// say so.
//
// Each time a consent is stored or changed, the volunteer gets a receipt by e-mail (receiptMail): what they agreed
// to and when, how to withdraw, and their other rights. So they keep their own proof, and know where to go.
// When their account is deleted they get a second receipt (erasureMail): what was deleted and what is still kept.

import site from "../site.json" with { type: "json" };

export const CONSENT_VERSION = site.last_updated;

// Recordings are only ever used for training; the site never publishes them. Volunteers can download their own
// recordings and publish them themselves. Kept in each consent record, which the training download reads.
export const USE = "training-only";

// [label](link) is shown as a link.
export const INTRO = [
  "Quenya Voices is a crowdsourced project: invited volunteers record Quenya, and their recordings together train "
    + "a computer voice. The aim is a public model, which anyone can download and use. Its licence forbids "
    + "imitating real people.",
  "This is step 1 of 2. Here you agree only to training and testing. We publish no model trained on your recordings "
    + "without your separate yes to that exact model. We ask for it in step 2, once you can hear the model. A model "
    + "may also be trained and never published.",
  "Your recordings are never published. We use the ones a reviewer accepts only to train models and to test them. "
    + `About ${site.training_notice_days} days before a new series of trainings we e-mail you. You do not have to do anything, `
    + "and you can leave your recordings out of that series. A series can include repeated trainings, without a new e-mail.",
  "Before any volunteer listens to a model, it must pass two automatic checks: it must not sound like you, and it "
    + "must not imitate you much better than the model we started from. Even so, someone who has a sample of your voice "
    + "may be able to imitate it with a published model, as with other tools. The licence forbids it, and the checks "
    + "cannot rule it out.",
  "For step 2 we will e-mail you and the other volunteers whose recordings trained the model. Each of you types "
    + "sentences and hears the model read them. It may sound somewhat like you, and we cannot stop someone from "
    + "recording it. Then each of you says yes or no. If anyone says no, or does not answer within "
    + `${site.model_test_days} days, that model is not published. A no costs you nothing.`,
  "You can withdraw at any time: delete your account under My data. We then delete your recordings and leave them "
    + "out of every training prepared after that. If a model learned from them and is not published yet, we do not "
    + "publish it. If it is already published, we stop offering it within one month. We cannot take back copies "
    + "that other people already have.",
  "Under My data you can also download your recordings. You may publish them yourself if you like.",
  `${site.controller} runs this project and is responsible for your data. How we handle it: [Privacy Notice](privacy.html).`,
];

// What a volunteer ticks, each with its own box. Every one is needed to record. An id is never used again for
// another text: "training" and "models" (terms of 2026-12-19 and before) and "open_model" (from 2026-12-20 until
// step 1 and step 2 were split) stood for a consent that covered publishing too. They no longer count.
export const STATEMENTS = [
  { id: "own_voice", text: "I am 18 or older, and the voice I record is my own." },
  {
    id: "train_and_test",
    text: "I consent to my submitted recordings being used to train and test Quenya speech models, so that one can "
      + "be published later if everyone whose recordings trained it says yes to it. This is not a yes to publishing. "
      + "I understand that a model may make speech that sounds like me, and that the other volunteers whose "
      + "recordings trained the same model can hear it in the test. I explicitly consent to two automatic checks, made "
      + "only to check that a model does not sound like me or imitate me too well: numbers that describe the sound "
      + "of my voice (voiceprints) are computed from my recordings and compared with audio the model makes, and both "
      + "the model and the public model it started from are asked to imitate my voice from samples of my recordings.",
  },
  { id: "terms", text: "I accept the [Terms](terms.html)." },
];

// Checks a consent form ({credit_name, accepted: {own_voice, train_and_test, terms}}) and returns the
// record to store, or {error}. previous: the volunteer's earlier consent, if any (the terms changed since).
export function consentRecord(form, email, previous = null, now = new Date()) {
  const ticked = form?.accepted || {};
  if (STATEMENTS.some(({ id }) => ticked[id] !== true)) return { error: "To record, tick every box." };
  const creditName = cleanName(form.credit_name);
  if (creditName === undefined) return { error: "The name is too long (80 characters at most)." };
  const accepted = Object.fromEntries(STATEMENTS.map(({ id }) => [id, true]));
  return {
    email,
    credit_name: creditName || null,
    licence: USE,
    consent_version: CONSENT_VERSION,
    intro: INTRO,
    statements: STATEMENTS.map(({ id, text }) => ({ id, text, agreed: accepted[id] })),
    accepted,
    accepted_at: now.toISOString(),
    // when the address of the account was changed, if it was (changeAddress in worker.js): it belongs to the
    // account, not to one version of the terms
    ...(previous?.address_changed_at ? { address_changed_at: previous.address_changed_at } : {}),
    earlier: previous ? [...(previous.earlier || []), {
      consent_version: previous.consent_version,
      licence: previous.licence,
      accepted_at: previous.accepted_at,
      accepted: previous.accepted,
    }] : [],
  };
}

// Whether a stored consent covers recording now: the current terms, for training only.
export function consentCurrent(consent) {
  return Boolean(consent) && consent.consent_version === CONSENT_VERSION && consent.licence === USE;
}

// What is kept of a consent after an erasure, when recordings had been accepted: the proof of what was agreed
// and when, without e-mail address or name. tests: the answers in step 2, [{test, heard_at, answers}], each answer as
// it was stored (what was shown, when, for which model file, also a yes taken back). Who left a series of trainings is not
// kept: the Privacy Notice says it goes with the account.
export function consentProof(consent, tests = []) {
  return {
    consent_version: consent.consent_version,
    licence: consent.licence,
    accepted_at: consent.accepted_at,
    accepted: consent.accepted,
    // only in a record from the terms of 2026-12-19 and before, whose consent to publishing could be taken back by
    // itself: when that was. Part of the proof; no text of the site depends on it.
    ...(consent.models_withdrawn_at ? { models_withdrawn_at: consent.models_withdrawn_at } : {}),
    intro: consent.intro,
    statements: consent.statements,
    earlier: consent.earlier,
    ...(tests.length ? { model_tests: tests } : {}),
  };
}

// The trimmed name, "" for none, or undefined if it is too long.
export function cleanName(name) {
  const clean = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  return clean.length > 80 ? undefined : clean;
}

// A stored time (ISO, UTC) as British English writes it: "8 December 2026 at 14:05 UTC".
const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export const dayUtc = (iso) => DAY.format(new Date(iso));
export const whenUtc = (iso) => `${dayUtc(iso)} at ${iso.slice(11, 16)} UTC`;

const footer = () => [
  `${site.controller}, ${site.controller_address} (${site.website}) is responsible for your data.`,
  `Contact: ${site.contact_email}`,
];

const complaint = () => `- Complain to a data protection authority: in ${site.country} the ${site.supervisory_authority} `
  + `(${site.supervisory_authority_url}), or the one where you live or work.`;

// The receipt e-mailed after a consent is stored or changed: {to, subject, text}. origin: the site's address,
// for the links. The subject says nothing about what the e-mail is about: the mail provider's list of sent
// e-mails keeps subject lines.
export function receiptMail(record, origin) {
  const page = (name) => `${origin}/${name}`;
  const plain = (text) => text.replace(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g, (_, label, name) => `${label} (${page(name)})`);
  const myData = `${origin}/#my-data`;
  return {
    to: record.email,
    subject: "Quenya Voices: your receipt",
    text: [
      `This is the receipt of your consent. On ${whenUtc(record.accepted_at)} you accepted the terms of Quenya Voices `
        + `(version ${record.consent_version}) with this e-mail address. Keep this e-mail: it is your own proof.`,
      "This is step 1 of 2: you agreed to training and testing. It is not a yes to publishing any model.",
      "",
      "WHAT WE TOLD YOU",
      ...(record.intro || []).map((line) => `- ${plain(line)}`),
      "",
      "WHAT YOU AGREED TO",
      ...record.statements.map((statement) => `- ${plain(statement.text)}`),
      "",
      `Name to credit you by: ${record.credit_name || "none"}`,
      "",
      "HOW TO WITHDRAW",
      "You can withdraw your consent at any time, free of charge and without giving a reason:",
      `${myData} (sign in, then "Delete my account").`,
      `If you cannot sign in, write to ${site.contact_email} and we do it for you. What happens then:`,
      "- Your consent ends, and we delete your recordings and their reviews.",
      "- No training prepared after that uses them. One that had already fetched them may still finish.",
      "- If a model learned from them and is not published yet, we do not publish it. If it is already published, we "
        + "stop offering it within one month. Audio we published with it "
        + "stays published: it speaks with an artificial voice, not yours. We cannot take back copies that other "
        + "people already have.",
      "- If a reviewer had accepted recordings of yours, we keep a proof of what you had agreed to and when, without "
        + "your e-mail address or name.",
      "",
      "YOUR OTHER RIGHTS",
      `- See and download everything we keep about you, your recordings included: ${myData}`,
      "- Correct the name you are credited by: on the same page.",
      `- Change the e-mail address of your account: only we can do that, and only when you ask us by e-mail. Write `
        + `to ${site.contact_email} from this address and name the new one. If you no longer have this mailbox, we `
        + "cannot change the address for now.",
      `- Ask us to restrict how your data is used, or object to it: write to ${site.contact_email}.`,
      complaint(),
      "All of this is free of charge, and we answer within one month.",
      "",
      `The details: ${page("privacy.html")} and ${page("terms.html")}`,
      "",
      ...footer(),
    ].join("\n"),
  };
}

// The receipt e-mailed when an account is deleted: {to, subject, text}. erased: what eraseVolunteer returned
// ({erased_at, proof_kept, had_consent, recordings, credit_name, pending, ...}), so the receipt says what was
// really deleted; or what finishErasures found when it finished a deletion that had stopped (finished_at).
// by: "volunteer" (Delete my account on the site), "admin" (admin.js, for someone who could not sign in), "ended"
// (an admin ended the invitation and chose to erase), "inactive" (nobody signed in for a long time, after a
// warning) or "unused" (the recordings stayed unused for a long time, after a warning). origin: the site's address, for the link; admin.js has none. It is the last e-mail the site sends to
// that address: the caller holds the address only until this is sent.
export function erasureMail(email, erased, { origin, by = "volunteer" } = {}) {
  const how = {
    volunteer: 'as you asked under "Delete my account"',
    admin: "by us, as you asked",
    asked: "as you asked",
    ended: "by us, because your invitation was ended",
    inactive: `because nobody signed in for ${site.inactive_account_months} months and after the warning we sent you`,
    unused: `because your recordings stayed unused for ${site.unused_recordings_months} months and after the warning we sent you`,
  }[by];
  const asked = ["volunteer", "admin", "asked"].includes(by);
  // A withdrawal that came after the site had deleted the account for another reason: little is left to delete,
  // but from now a published model must go.
  const late = Boolean(erased.withdrawn_at) && erased.withdrawn_at !== erased.erased_at;
  const withdrawal = asked || late;
  // None found now: an earlier deletion had taken them, of this same account (already_erased_at) or of an earlier
  // time here, of which a proof of consent is kept (earlier_proof_at).
  const recordings = erased.recordings === null ? "Your recordings and their reviews, if any were still there."
    : erased.recordings === 1 ? "Your recording and its reviews."
      : erased.recordings ? `Your ${erased.recordings} recordings and their reviews.`
        : erased.already_erased_at
          ? `Your recordings${erased.proof_kept ? "" : ", if you had any,"} had already been deleted on ${dayUtc(erased.already_erased_at)}.`
          : erased.earlier_proof_at
            ? `No recordings from this time. Those of your earlier time here had been deleted on ${dayUtc(erased.earlier_proof_at)}.`
            : "You had no recordings.";
  // its record went before: with an earlier try of this deletion, or when the site had deleted the account
  const consent = erased.consent_gone_before ? `The record of your consent had already been deleted on ${dayUtc(erased.already_erased_at)}`
    : withdrawal ? "Your consent ended, and its record was deleted" : "The record of your consent";
  const copies = "Audio we published with that model stays published: it speaks with an artificial voice, not yours. "
    + "We cannot take back copies that other people already have.";
  // a proof of a consent stays: of the one that ends now, or of one from an earlier time here
  const proof = erased.proof_kept || Boolean(erased.earlier_proof_at);
  const proofKept = erased.proof_kept
    ? `${erased.answers_kept ? "- With that record, what you had agreed to and what you had answered about models in step 2, and when."
      : "- With that record, what you had agreed to, and when."} A reviewer had accepted recordings of yours, so they may be `
      + "part of a trained model. If such a model is published, we keep this proof of your consent for as long as it is "
      + "published, and to answer legal claims. If none ever was, we delete this proof "
      + `${site.unpublished_model_months} months after your account was deleted, and it leaves the second copy of `
      + `the storage within ${site.backup_keep_days} days after that.`
    : "- With that record, what you had agreed to in your earlier time here, and when. A reviewer had accepted "
      + "recordings of yours then, so they may be part of a trained model. If such a model is published, we keep this "
      + "proof of your consent for as long as it is published, and to answer legal claims. If none ever was, we delete "
      + `this proof ${site.unpublished_model_months} months after your earlier account was deleted, and it leaves the `
      + `second copy of the storage within ${site.backup_keep_days} days after that.`;
  // Where the deletion stands in the storage and in its second copy.
  const gone = erased.pending
    ? "Our storage did not answer for part of it. What is left there is deleted as soon as it answers again (the "
      + `site tries every day), and leaves the second copy of the storage at the latest ${site.backup_keep_days} days after that.`
    : erased.copy_waits
      ? `All of it is gone from our storage now, and from its second copy within ${site.backup_keep_days} days.`
      : "All of it is gone from our storage now, and from its second copy at the next nightly run.";
  return {
    to: email,
    subject: "Quenya Voices: your receipt",
    text: [
      late
        ? `This is a receipt. On ${whenUtc(erased.withdrawn_at)} you withdrew your consent and asked us to delete what `
          + `we keep about you. The Quenya Voices account of this e-mail address had already been deleted on `
          + `${dayUtc(erased.erased_at)}; what was still there went ${erased.finished_at ? `on ${dayUtc(erased.finished_at)}` : "now"}. `
          + "Keep this e-mail: it is your own proof."
        : `This is a receipt. On ${whenUtc(erased.deleted_at || erased.erased_at)} the Quenya Voices account of this `
          + `e-mail address was deleted, ${how}.`
          + `${erased.finished_at ? ` It could not all be deleted at that moment: the site finished on ${dayUtc(erased.finished_at)}.` : ""}`
          + " Keep this e-mail: it is your own proof.",
      "",
      "WHAT WAS DELETED",
      ...(erased.had_consent ? [`- ${consent}${erased.proof_kept ? " (a proof of it is kept, see below)" : ""}.`] : []),
      ...(erased.credit_name ? ["- The name you were credited by."] : []),
      `- ${recordings}`,
      erased.still_listed
        ? "- Your sign-ins. This address is named in the site's settings as a reviewer or admin, so it can still sign in."
        : "- Your invitation and your sign-ins: this address can no longer sign in.",
      `${gone} Nothing of it is used in a training prepared from now on; one that had already fetched its `
        + "recordings, at most a day before it started, may still finish.",
      "",
      "WHAT IS STILL KEPT",
      "- A record that the account was deleted: its identifier, the time and the reason, without your e-mail address "
        + "or name.",
      // a reviewer or admin can still sign in, so their address stays tied to their identifier
      "- And a scrambled form of this address, made with a secret key, that leads to it, "
        + `${erased.still_listed ? "for as long as this address is named in the site's settings" : "for as long as the record is kept"}. `
        + "It stops an invitation or a sign-in from before the deletion from being used again, and lets us find the "
        + `record if you write to us. ${proof ? "We also use the record to delete the copies of your recordings made for training."
          : `${erased.still_listed ? "The record is" : "Both are"} deleted after ${site.erasure_marker_days} days, and from the second copy of the storage within ${site.backup_keep_days} days after that.`}`,
      ...(proof ? [proofKept,
      withdrawal
        ? "- If a model learned from your recordings and is not published yet, we never publish it. If it is already "
          + `published, we stop offering it within one month and train the next one without them. ${copies}`
        : "- If a published model learned from your recordings, it stays published, because you did not withdraw "
          + "your consent; the next one is trained without them. If you want us to stop offering it, write to "
          + `${site.contact_email}: we then do so within one month. ${copies}`,
      ...(withdrawal ? [] : ["- If a model learned from your recordings and is not published yet, we never publish it: that "
        + "needs a yes from you, and no yes counts once the account is gone."])] : []),
      ...(erased.credit_name ? ["- If a voice that is already published credits you by name, that release keeps the name. "
        + "Later ones do not."] : []),
      "- Our mail provider keeps a list of the e-mails it sent you, this one included, for up to one month.",
      `- If you wrote to us by e-mail, those messages stay in our mailbox for up to ${site.request_email_months} months after our answer.`,
      erased.still_listed
        ? "Your address stays in the site's settings for as long as you are a reviewer or admin."
        : erased.pending
          ? `Once that is done, the site has not kept your e-mail address. ${erased.pending_invitation
            ? "It may then send you one more e-mail to say so; that would be its last." : "This is the last e-mail it sends you."}`
          : "The site itself has not kept your e-mail address, so this is the last e-mail it sends you.",
      "",
      withdrawal ? "IF YOU DID NOT ASK FOR THIS" : "IF YOU THINK THIS WAS A MISTAKE",
      `Write to ${site.contact_email}${withdrawal ? " at once" : ""}. What was deleted cannot be brought back, but we `
        + "can look into what happened.",
      "",
      "YOUR RIGHTS",
      `- Ask us anything about your data: write to ${site.contact_email}. It is free of charge, and we answer `
        + "within one month.",
      complaint(),
      ...(origin ? ["", `The details: ${origin}/privacy.html`] : []),
      "",
      ...footer(),
    ].join("\n"),
  };
}

// The same day of the next month, or that month's last day if it is shorter: never later than a calendar month
// (31 January gives 28 February, not 3 March). quenya_tts.volunteers counts the same way.
export function oneMonthAfter(time) {
  const date = new Date(time);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

// What the admins are told when a deletion leaves them work to do (erased.notify): accepted recordings went with
// it, so the next voice must be trained without them, and after a withdrawal a published model that learned from
// them must leave the project's pages within the month the Privacy Notice promises. One that is not published yet
// never will be, whatever the account was deleted for. {subject, text}, or null
// when there is nothing to do. It names nobody. `erased` is what eraseVolunteer returns.
export function erasureNotice(erased) {
  if (!erased.notify) return null;
  const withdrawn = erased.reason === "withdrawn";
  // the month runs from the withdrawal, which can be later than the deletion
  const since = erased.withdrawn_at || erased.erased_at;
  const how = {
    withdrawn: erased.withdrawn_at && erased.withdrawn_at !== erased.erased_at
      ? `the site had deleted it on ${dayUtc(erased.erased_at)}; its owner has now asked for the deletion, which withdraws their consent`
      : "its owner asked for it, which withdraws their consent",
    ended: "an admin ended the invitation and chose to erase the data",
    inactive: `nobody had signed in for ${site.inactive_account_months} months, and the warning went unanswered`,
    unused: `its recordings had stayed unused for ${site.unused_recordings_months} months, and the warning went unanswered`,
  }[erased.reason];
  return {
    subject: "Quenya Voices: an account with accepted recordings was deleted",
    text: [
      `On ${whenUtc(since)} an account with accepted recordings was deleted: ${how}.`
        + `${erased.finished_at ? ` The site finished this deletion on ${dayUtc(erased.finished_at)}: it could not be `
          + "finished at once. If you were told of it before, this is the same one." : ""}`,
      "",
      "WHAT TO DO",
      '- Train the next voice without these recordings. "python -m quenya_tts.volunteers check -o <your download '
        + 'folder> --runs <your runs folder>" deletes the copies on your computer and the models trained on them, '
        + "without fetching anything (add --release <folder> for each release you keep outside the runs folder); "
        + "every download leaves them out.",
      withdrawn
        ? `- If a published model learned from these recordings, stop offering it by ${dayUtc(oneMonthAfter(since).toISOString())}: `
          + "the Privacy Notice promises one month. Audio published with it stays. Copies that other people already "
          + "have cannot be taken back."
        : "- A published model that learned from these recordings may stay: this person did not withdraw their "
          + "consent. If they write and ask, erase them again with admin.js: that records the withdrawal, and a "
          + "published model must then go within one month.",
      "- Never publish a model that learned from these recordings and is not published yet, whatever the reason of the "
        + "deletion: it needs a yes from this person, and no yes counts once the account is gone.",
      "",
      "This e-mail names nobody. The download for training prints the identifier of the account.",
    ].join("\n"),
  };
}


// The warning e-mailed to someone who has not signed in for a long time: {to, subject, text}. since: the month
// of their last sign-in ("2026-12"), or of their consent; eraseOn: the day (ISO) their account is deleted unless
// they sign in before. canSignIn: false for someone whose invitation was ended while their data was kept: they
// can only answer by e-mail (the admin then notes it with "admin.js keep").
export function inactivityMail(email, { since, eraseOn, canSignIn = true }) {
  return {
    to: email,
    subject: "Quenya Voices: do you want to keep your account?",
    text: [
      `You last used Quenya Voices in ${new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${since}-01T00:00:00Z`))}. `
        + `We keep recordings and e-mail addresses only while people use their account: after ${site.inactive_account_months} months `
        + "without a sign-in we ask, and then delete.",
      "",
      ...(canSignIn ? [
        "TO KEEP YOUR ACCOUNT",
        `Sign in at ${site.site_url} before ${dayUtc(eraseOn)}. Nothing else is needed.`,
      ] : [
        "TO KEEP YOUR RECORDINGS",
        `Your invitation was ended, so you cannot sign in. Write to ${site.contact_email} before ${dayUtc(eraseOn)} and `
          + "say that you want them kept: we then note it, as if you had signed in.",
      ]),
      "",
      "IF YOU DO NOTHING",
      `On ${dayUtc(eraseOn)} we delete your account, your recordings and their reviews, and leave them out of every `
        + "future training. If a model learned from them and is not published yet, we then never publish it. If it is "
        + "already published, it stays, unless you ask us to stop offering it. You then get a receipt, as for any "
        + "deleted account.",
      "",
      ...(canSignIn ? [`If you cannot sign in, or have a question, write to ${site.contact_email}.`, ""] : []),
      ...footer(),
    ].join("\n"),
  };
}

// The warning e-mailed when recordings stayed unused for a long time (removeUnused in worker.js): {to, subject, text}.
// since: the day they became unused, or their owner last asked us to keep them (ISO); eraseOn: the day (ISO) the account
// is deleted unless its owner does something before. canSignIn: true for someone who did not answer in time in a model
// test, and has a button on the site for this; false for someone whose invitation was ended, who can only write to us
// (noted with "admin.js keep").
export function unusedMail(email, { since, eraseOn, canSignIn = true }) {
  const write = `write to ${site.contact_email} before ${dayUtc(eraseOn)} and say that you want them kept. We then keep them, `
    + `still unused, and write to you again when another ${site.unused_recordings_months} months have passed.`;
  return {
    to: email,
    subject: "Quenya Voices: do you want to keep your account?",
    text: [
      `Your recordings for Quenya Voices have been unused since ${dayUtc(since)}. We keep unused recordings for `
        + `${site.unused_recordings_months} months: then we write to you, and then delete.`,
      canSignIn
        ? "They are unused because you did not answer in time in a model test, and have not told us since that we can use them."
        : "They are unused because your invitation was ended: you cannot sign in to say yes to a model.",
      "",
      "TO KEEP YOUR RECORDINGS",
      ...(canSignIn ? [
        `Sign in before ${dayUtc(eraseOn)} and choose "Use my recordings again": ${site.site_url}/#my-data`,
        "Other series of trainings may then use them. We e-mail you before each one, and you can leave them out. This is not a "
          + "yes to any model.",
        `Or ${write}`,
        "Signing in alone does not change this.",
      ] : [`You cannot sign in, so ${write}`]),
      "",
      "IF YOU DO NOTHING",
      `On ${dayUtc(eraseOn)} we delete your account, your recordings and their reviews. We delete the whole account, `
        + "because only that also clears the second copy of our storage and the copies made for training. If a model "
        + "learned from your recordings and is not published yet, we then never publish it. If it is already published, "
        + "it stays, unless you ask us to stop offering it. You then get a receipt, as for any deleted account.",
      "",
      ...(canSignIn ? [`If you cannot sign in, or have a question, write to ${site.contact_email}.`, ""] : []),
      ...footer(),
    ].join("\n"),
  };
}

// E-mailed when an admin ends an invitation and keeps the person's data: {to, subject, text}. Their recordings are
// unused from that day: someone who cannot sign in can neither leave a training nor say yes to a model in step 2. So
// the rule for unused recordings covers them too (unused_recordings_months in site.json; removeUnused in worker.js).
export function invitationEndedMail(email) {
  return {
    to: email,
    subject: "Quenya Voices: about your account",
    text: [
      "Your invitation to Quenya Voices was ended, so this e-mail address can no longer sign in.",
      "",
      "WHAT IS STILL KEPT",
      "Your consent and your recordings are kept as before. But from today your recordings are unused: no training "
        + "prepared from now on uses them. A model with them could be published only with your yes, and you cannot sign "
        + "in to give it.",
      `We keep unused recordings for ${site.unused_recordings_months} months. Then we write to you, and delete your `
        + `account and your recordings ${site.inactive_warning_days} days later, unless you write to us that you want `
        + "them kept. If a model you said yes to is published, we wait with this for as long as it is published. "
        + "If you had not signed in for a long time, we may write sooner: every account that nobody has "
        + `signed in to for ${site.inactive_account_months} months gets the same warning. You can also ask us to delete `
        + "everything at any time.",
      "If a model already learned from your recordings and is not published yet, we do not publish it, even if you had "
        + "said yes to it. If it is already published, it stays, unless you ask us to stop offering it.",
      "",
      "YOUR RIGHTS",
      `- You can no longer use "My data" on the site. To get a copy of your data and recordings, to withdraw your `
        + `consent, or to have everything deleted, write to ${site.contact_email}. It is free of charge, and we `
        + "answer within one month.",
      complaint(),
      "",
      ...footer(),
    ].join("\n"),
  };
}

// E-mailed to the new address when the e-mail address of an account was changed (changeAddress in worker.js;
// admin.js sends it): {to, subject, text}. changed: what changeAddress returned. With the receipt of the consent
// it is the person's proof that their consent goes with this address now.
export function addressChangedMail(email, changed) {
  return {
    to: email,
    subject: "Quenya Voices: about your account",
    text: [
      "You asked us by e-mail to change the e-mail address of your Quenya Voices account. It is this address now.",
      "",
      "WHAT CHANGED",
      changed.invited ? "- You sign in with this address from now on."
        : changed.was_invited ? "- This address cannot sign in yet: the site's settings name the address you used "
          + "before as a reviewer or admin, and we still have to change them."
          : `- This address is not invited, as the one before it was not: to sign in again, write to ${site.contact_email}.`,
      changed.still_listed
        ? "- The address you used before can no longer be used for your account. The site's settings still name it as "
          + "a reviewer or admin until we change them."
        : "- The address you used before can no longer be used for your account, and the site no longer keeps it. "
          + `The second copy of our storage lets go of it within ${site.backup_keep_days} days, our mail provider's `
          + "list of the e-mails it sent within a month, and the e-mail in which you asked for the change stays in our "
          + `mailbox for up to ${site.request_email_months} months after our answer, like any e-mail to us.`,
      "- Our e-mails to you come here.",
      "",
      "WHAT DID NOT CHANGE",
      `- Your consent of ${whenUtc(changed.accepted_at)} stands as you gave it. Keep this e-mail with the receipt you `
        + "got then: together they are your own proof.",
      "- Your recordings, their reviews and the name you are credited by.",
      "",
      "IF YOU DID NOT ASK FOR THIS",
      `Write to ${site.contact_email} at once.`,
      "",
      "The e-mail address of an account can only be changed by us, when its owner asks us by e-mail from that "
        + "address: the site has no page for it.",
      "",
      ...footer(),
    ].join("\n"),
  };
}

// E-mailed to the old address, so that a change nobody asked for does not go unnoticed: {to, subject, text}. A
// change is made only on a request from that address (admin.js), so it is always sent. It does not name the new
// address.
export function addressLeftMail(email, changed) {
  return {
    to: email,
    subject: "Quenya Voices: about your account",
    text: [
      "We were asked by e-mail to change the e-mail address of your Quenya Voices account, and we did. The account "
        + "no longer uses this address.",
      "",
      changed.still_listed
        ? "This address is named in the site's settings as a reviewer or admin, so it can still sign in, but not to that account."
        : "This address can no longer sign in, and this is the last e-mail the site sends here.",
      "",
      "IF YOU DID NOT ASK FOR THIS",
      `Write to ${site.contact_email} at once, so that we can put it right.`,
      "",
      ...footer(),
    ].join("\n"),
  };
}
