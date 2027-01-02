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
// so that one can be published later if everyone in it agrees. It holds for every later training too, until it is withdrawn,
// and says so, because nothing is asked before a training. It covers the training, the two automatic checks before
// any volunteer listens (which this project treats as needing explicit consent), and that the other volunteers of the
// same model hear it in step 2. It is withdrawn by deleting the account (art. 7(3)). After a withdrawal the
// project stops offering a published model, but nobody can take back the copies others already have, so the texts
// say so.
//
// Each time a consent is stored or changed, the volunteer gets a receipt by e-mail (receiptMail): what they agreed
// to and when, how to withdraw, and their other rights. So they keep their own proof, and know where to go.
// When their account is deleted they get a second receipt (erasureMail): what was deleted and what is still kept.
//
// The English texts stand here; lang/ has their translations (public/lib/i18n.js says how texts are written for that:
// whole sentences, never pieces). Which language an e-mail is in is explained in languages.js.

import site from "../site.json" with { type: "json" };
import { english, msg } from "../public/lib/i18n.js";
import { isOffered, textsIn, wordingId } from "./languages.js";

export const CONSENT_VERSION = site.last_updated;

// Recordings are only ever used for training; the site never publishes them. Volunteers can download their own
// recordings and publish them themselves. Kept in each consent record, which the training download reads.
export const USE = "training-only";

// What step 1 tells people before they agree. [label](link) is shown as a link.
export function introIn(language) {
  const t = textsIn(language);
  return [
    t("Quenya Voices is a crowdsourced project: invited volunteers record Quenya, and the recordings together train a "
      + "computer voice. The aim is a public model that anyone can download and use. Its licence forbids imitating real people."),
    t("There are two steps. In step 1, here, you agree only to training and testing. In step 2 you hear a finished model "
      + "and say yes or no to publishing it. Without a yes from everyone whose recordings trained it, we do not publish it."),
    t("Your recordings are never published. We use the ones a reviewer accepts only to train models and to test them, also "
      + "after a model is published: a new technique may give a better voice. "
      + "About {days} days before a new series of trainings we e-mail you. You do not have to do anything, "
      + "and you can leave your recordings out of that series. A series can include repeated trainings, without a new e-mail.",
    { days: site.training_notice_days }),
    t("Before any volunteer listens to a model, it must pass two automatic checks: it must not sound like you, and it "
      + "must not imitate you much better than the model we started from. Even so, someone who has a sample of your voice "
      + "may be able to imitate it with a published model, as with other tools."),
    t("In step 2 the other volunteers in that model hear it too, and we cannot stop someone from recording it. You have "
      + "{days} days to answer. No answer counts as no. Saying no costs you nothing.", { days: site.model_test_days }),
    t("You can withdraw at any time: delete your account under My data. We then delete your recordings and do not publish a "
      + "model that learned from them. If it is already published, we stop offering it within one month, but we cannot take "
      + "back copies that other people already have."),
    t("{controller} runs this project and is responsible for your data. How we handle it: [Privacy Notice](privacy.html).",
      { controller: site.controller }),
  ];
}

// What a volunteer ticks, each with its own box. Every one is needed to record. An id is never used again for
// another text: "training" and "models" (terms of 2026-12-19 and before) and "open_model" (from 2026-12-20 until
// step 1 and step 2 were split) stood for a consent that covered publishing too. They no longer count.
export function statementsIn(language) {
  const t = textsIn(language);
  return [
    { id: "own_voice", text: t("I am 18 or older, and the voice I record is my own.") },
    {
      id: "train_and_test",
      text: t("I consent to my submitted recordings being used to train and test Quenya speech models, so that one can be "
        + "published later. This covers later trainings too, also after a model is published, until I withdraw. It is not a "
        + "yes to publishing a model: I am asked for that each time. I understand that a model may sound like me, and that "
        + "the other volunteers whose recordings trained it can hear it in the test. I explicitly consent to two automatic "
        + "checks that a model does not sound like me or imitate me too well. For them, numbers that describe the sound of my "
        + "voice (voiceprints) are computed from my recordings and compared with audio the model makes, and both the model "
        + "and the public model it started from are asked to imitate my voice from samples of my recordings."),
    },
    { id: "terms", text: t("I accept the [Terms](terms.html).") },
  ];
}

// The same in English.
export const INTRO = introIn("en");
export const STATEMENTS = statementsIn("en");

// The terms as the page shows them (GET /api/me).
export function termsIn(language) {
  const shown = { intro: introIn(language), statements: statementsIn(language) };
  return { version: CONSENT_VERSION, language, wording_id: wordingId(shown), ...shown };
}

// Checks a consent form ({credit_name, accepted: {own_voice, train_and_test, terms}, version, language,
// wording_id}) and returns the record to store, or {error, status: only when it is not 400}. version, language and
// wording_id: of the terms the page showed, so that the record holds exactly what was read, also when a release has
// corrected a word under the same version while the page was open. previous: the volunteer's earlier consent, if any (the terms
// changed since).
export function consentRecord(form, email, previous = null, now = new Date()) {
  const changed = { error: msg("The terms have changed since you opened this page. Reload the page, then read them again."), status: 409 };
  if (form?.version !== CONSENT_VERSION) return changed;
  const language = form.language ?? "en";
  if (!isOffered(language)) return { error: msg("This page is out of date. Reload it, then try again."), status: 409 };
  if (form.wording_id !== undefined && form.wording_id !== termsIn(language).wording_id) return changed;
  const statements = statementsIn(language);
  const ticked = form.accepted || {};
  if (statements.some(({ id }) => ticked[id] !== true)) return { error: msg("To record, tick every box.") };
  const creditName = cleanName(form.credit_name);
  if (creditName === undefined) return { error: msg("The name is too long (80 characters at most).") };
  const accepted = Object.fromEntries(statements.map(({ id }) => [id, true]));
  return {
    email,
    credit_name: creditName || null,
    licence: USE,
    consent_version: CONSENT_VERSION,
    language,
    intro: introIn(language),
    statements: statements.map(({ id, text }) => ({ id, text, agreed: accepted[id] })),
    accepted,
    accepted_at: now.toISOString(),
    // when the address of the account was changed, if it was (changeAddress in worker.js): it belongs to the
    // account, not to one version of the terms
    ...(previous?.address_changed_at ? { address_changed_at: previous.address_changed_at } : {}),
    earlier: previous ? [...(previous.earlier || []), {
      consent_version: previous.consent_version,
      ...languageOfRecord(previous),
      licence: previous.licence,
      accepted_at: previous.accepted_at,
      accepted: previous.accepted,
    }] : [],
  };
}

// The language of the wording someone agreed to. Consents from before the site had other languages do not name it:
// they were in English.
const languageOfRecord = (consent) => (consent.language ? { language: consent.language } : {});

// Whether a stored consent covers recording now: the current terms, for training only.
export function consentCurrent(consent) {
  return Boolean(consent) && consent.consent_version === CONSENT_VERSION && consent.licence === USE;
}

// What is kept of a consent after an erasure, when recordings had been accepted: the proof of what was agreed
// and when, without e-mail address or name. tests: the answers in step 2, [{test, heard_at, answers}], each answer as
// it was stored (what was shown, when, for which model file, also a yes taken back). Who left a series of trainings is not
// kept: the Privacy Notice says it goes with the account. intro and statements are in the language they were read in.
export function consentProof(consent, tests = []) {
  return {
    consent_version: consent.consent_version,
    ...languageOfRecord(consent),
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

// A stored time (ISO, UTC) as British English writes it: "8 December 2026 at 14:05 UTC". For the e-mails to admins; those
// to volunteers use t.day and t.when.
export const dayUtc = english.day;
export const whenUtc = english.when;

// Whole sentences, one after the other; those left out (null, false) are skipped. item: as a point of a list.
const together = (...sentences) => sentences.filter(Boolean).join(" ");
const item = (...sentences) => `- ${together(...sentences)}`;

const footer = (t) => [
  t("{controller}, {controller_address} ({website}) is responsible for your data.",
    { controller: site.controller, controller_address: t.of(site.controller_address), website: site.website }),
  t("Contact: {email}", { email: site.contact_email }),
];

const complaint = (t) => item(t("Complain to a data protection authority: in {country} the {authority} ({address}), or the one where "
  + "you live or work.", { country: t.of(site.country), authority: site.supervisory_authority, address: site.supervisory_authority_url }));

// The receipt e-mailed after a consent is stored or changed: {to, subject, text}, in the language of the terms that
// were accepted. origin: the site's address, for the links. The subject says nothing about what the e-mail is about:
// the mail provider's list of sent e-mails keeps subject lines.
export function receiptMail(record, origin) {
  const t = textsIn(record.language || "en");
  const page = (name) => `${origin}/${t.page(name)}`;
  const plain = (text) => text.replace(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g, (_, label, name) => `${label} (${page(name)})`);
  const myData = t.home(origin, "#my-data");
  const email = site.contact_email;
  return {
    to: record.email,
    subject: t("Quenya Voices: your receipt"),
    text: [
      t("This is the receipt of your consent. On {when} you accepted the terms of Quenya Voices (version {version}) with this "
        + "e-mail address. Keep this e-mail: it is your own proof.", { when: t.when(record.accepted_at), version: record.consent_version }),
      t("This is step 1 of 2: you agreed to training and testing. It is not a yes to publishing any model."),
      "",
      t("WHAT WE TOLD YOU"),
      ...(record.intro || []).map((line) => item(plain(line))),
      "",
      t("WHAT YOU AGREED TO"),
      ...record.statements.map((statement) => item(plain(statement.text))),
      "",
      record.credit_name ? t("Name to credit you by: {name}", { name: record.credit_name }) : t("Name to credit you by: none"),
      "",
      t("HOW TO WITHDRAW"),
      t("You can withdraw your consent at any time, free of charge and without giving a reason:"),
      t('{address} (sign in, then "Delete my account").', { address: myData }),
      t("If you cannot sign in, write to {email} and we do it for you. What happens then:", { email }),
      item(t("Your consent ends, and we delete your recordings and their reviews.")),
      item(t("No training prepared after that uses them. One that had already fetched them may still finish.")),
      item(t("If a model learned from them and is not published yet, we do not publish it. If it is already published, we "
        + "stop offering it within one month. Audio we published with it "
        + "stays published: it speaks with an artificial voice, not yours. We cannot take back copies that other "
        + "people already have.")),
      item(t("If a reviewer had accepted recordings of yours, we keep a proof of what you had agreed to and when, without "
        + "your e-mail address or name.")),
      "",
      t("YOUR OTHER RIGHTS"),
      item(t("See and download everything we keep about you, your recordings included: {address}", { address: myData })),
      item(t("Correct the name you are credited by: on the same page.")),
      item(t("Change the e-mail address of your account: only we can do that, and only when you ask us by e-mail. Write "
        + "to {email} from this address and name the new one. If you no longer have this mailbox, we "
        + "cannot change the address for now.", { email })),
      item(t("Ask us to restrict how your data is used, or object to it: write to {email}.", { email })),
      complaint(t),
      t("All of this is free of charge, and we answer within one month."),
      "",
      t("The details: {privacy} and {terms}", { privacy: page("privacy.html"), terms: page("terms.html") }),
      "",
      ...footer(t),
    ].join("\n"),
  };
}

// ---- The receipt of a deletion, part by part (erasureMail puts them together) ----

// What it says first: which account was deleted, when and why. late: see erasureMail.
function erasureOpening(t, erased, by, late) {
  const proof = t("Keep this e-mail: it is your own proof.");
  if (late) {
    const days = { when: t.when(erased.withdrawn_at), day: t.day(erased.erased_at) };
    return together(erased.finished_at
      ? t("This is a receipt. On {when} you withdrew your consent and asked us to delete what we keep about you. The Quenya Voices "
        + "account of this e-mail address had already been deleted on {day}; what was still there went on {finished}.",
      { ...days, finished: t.day(erased.finished_at) })
      : t("This is a receipt. On {when} you withdrew your consent and asked us to delete what we keep about you. The Quenya Voices "
        + "account of this e-mail address had already been deleted on {day}; what was still there went now.", days), proof);
  }
  const when = t.when(erased.deleted_at || erased.erased_at);
  const deleted = {
    volunteer: t("This is a receipt. On {when} the Quenya Voices account of this e-mail address was deleted, as you asked under "
      + '"Delete my account".', { when }),
    admin: t("This is a receipt. On {when} the Quenya Voices account of this e-mail address was deleted, by us, as you asked.", { when }),
    asked: t("This is a receipt. On {when} the Quenya Voices account of this e-mail address was deleted, as you asked.", { when }),
    ended: t("This is a receipt. On {when} the Quenya Voices account of this e-mail address was deleted, by us, because your "
      + "invitation was ended.", { when }),
    inactive: t("This is a receipt. On {when} the Quenya Voices account of this e-mail address was deleted, because nobody signed in "
      + "for {months} months and after the warning we sent you.", { when, months: site.inactive_account_months }),
    unused: t("This is a receipt. On {when} the Quenya Voices account of this e-mail address was deleted, because your recordings "
      + "stayed unused for {months} months and after the warning we sent you.", { when, months: site.unused_recordings_months }),
  }[by];
  return together(deleted, erased.finished_at && t("It could not all be deleted at that moment: the site finished on {day}.",
    { day: t.day(erased.finished_at) }), proof);
}

// What became of the record of the consent. withdrawal: the person asked for the deletion.
function erasedConsent(t, erased, withdrawal) {
  // its record went before: with an earlier try of this deletion, or when the site had deleted the account
  if (erased.consent_gone_before) {
    const day = t.day(erased.already_erased_at);
    return erased.proof_kept
      ? t("The record of your consent had already been deleted on {day} (a proof of it is kept, see below).", { day })
      : t("The record of your consent had already been deleted on {day}.", { day });
  }
  if (withdrawal) {
    return erased.proof_kept ? t("Your consent ended, and its record was deleted (a proof of it is kept, see below).")
      : t("Your consent ended, and its record was deleted.");
  }
  return erased.proof_kept ? t("The record of your consent (a proof of it is kept, see below).") : t("The record of your consent.");
}

// What became of the recordings. None found now: an earlier deletion had taken them, of this same account
// (already_erased_at) or of an earlier time here, of which a proof of consent is kept (earlier_proof_at).
function erasedRecordings(t, erased) {
  if (erased.recordings === null) return t("Your recordings and their reviews, if any were still there.");
  if (erased.recordings) return t.n("Your recording and its reviews.", "Your {count} recordings and their reviews.", erased.recordings);
  if (erased.already_erased_at) {
    const day = t.day(erased.already_erased_at);
    return erased.proof_kept ? t("Your recordings had already been deleted on {day}.", { day })
      : t("Your recordings, if you had any, had already been deleted on {day}.", { day });
  }
  if (erased.earlier_proof_at) {
    return t("No recordings from this time. Those of your earlier time here had been deleted on {day}.", { day: t.day(erased.earlier_proof_at) });
  }
  return t("You had no recordings.");
}

// Where the deletion stands in the storage and in its second copy.
function erasedFromStorage(t, erased) {
  const days = site.backup_keep_days;
  if (erased.pending) {
    return t("Our storage did not answer for part of it. What is left there is deleted as soon as it answers again (the "
      + "site tries every day), and leaves the second copy of the storage at the latest {days} days after that.", { days });
  }
  return erased.copy_waits ? t("All of it is gone from our storage now, and from its second copy within {days} days.", { days })
    : t("All of it is gone from our storage now, and from its second copy at the next nightly run.");
}

// The scrambled address that is kept, and for how long. proof: a proof of consent is kept.
function scrambledAddress(t, erased, proof) {
  const values = { days: site.erasure_marker_days, copy_days: site.backup_keep_days };
  let until;
  if (proof) until = t("We also use the record to delete the copies of your recordings made for training.");
  else if (erased.still_listed) {
    until = t("The record is deleted after {days} days, and from the second copy of the storage within {copy_days} days after that.", values);
  } else until = t("Both are deleted after {days} days, and from the second copy of the storage within {copy_days} days after that.", values);
  return together(
    // a reviewer or admin can still sign in, so their address stays tied to their identifier
    erased.still_listed
      ? t("And a scrambled form of this address, made with a secret key, that leads to it, for as long as this address is named in "
        + "the site's settings.")
      : t("And a scrambled form of this address, made with a secret key, that leads to it, for as long as the record is kept."),
    t("It stops an invitation or a sign-in from before the deletion from being used again, and lets us find the record if you "
      + "write to us."),
    until,
  );
}

// The proof of consent that is kept: of the one that ends now, or only of one from an earlier time here.
function keptProof(t, erased) {
  const values = { months: site.unpublished_model_months, days: site.backup_keep_days };
  if (!erased.proof_kept) {
    return t("With that record, what you had agreed to in your earlier time here, and when. A reviewer had accepted "
      + "recordings of yours then, so they may be part of a trained model. If such a model is published, we keep this "
      + "proof of your consent for as long as it is published, and to answer legal claims. If none ever was, we delete "
      + "this proof {months} months after your earlier account was deleted, and it leaves the "
      + "second copy of the storage within {days} days after that.", values);
  }
  return together(
    erased.answers_kept
      ? t("With that record, what you had agreed to and what you had answered about models in step 2, and when.")
      : t("With that record, what you had agreed to, and when."),
    t("A reviewer had accepted recordings of yours, so they may be part of a trained model. If such a model is published, we keep "
      + "this proof of your consent for as long as it is published, and to answer legal claims. If none ever was, we delete this proof "
      + "{months} months after your account was deleted, and it leaves the second copy of the storage within {days} days after that.", values),
  );
}

// What becomes of a model that learned from the recordings: the points of the list.
function modelsAfterErasure(t, withdrawal) {
  const copies = t("Audio we published with that model stays published: it speaks with an artificial voice, not yours. "
    + "We cannot take back copies that other people already have.");
  if (withdrawal) {
    return [item(t("If a model learned from your recordings and is not published yet, we never publish it. If it is already "
      + "published, we stop offering it within one month and train the next one without them."), copies)];
  }
  return [
    item(t("If a published model learned from your recordings, it stays published, because you did not withdraw "
      + "your consent; the next one is trained without them. If you want us to stop offering it, write to "
      + "{email}: we then do so within one month.", { email: site.contact_email }), copies),
    item(t("If a model learned from your recordings and is not published yet, we never publish it: that "
      + "needs a yes from you, and no yes counts once the account is gone.")),
  ];
}

// What becomes of the address this e-mail goes to, and whether another one follows.
function addressAfterErasure(t, erased) {
  if (erased.still_listed) return t("Your address stays in the site's settings for as long as you are a reviewer or admin.");
  if (!erased.pending) return t("The site itself has not kept your e-mail address, so this is the last e-mail it sends you.");
  return erased.pending_invitation
    ? t("Once that is done, the site has not kept your e-mail address. It may then send you one more e-mail to say so; that would be "
      + "its last.")
    : t("Once that is done, the site has not kept your e-mail address. This is the last e-mail it sends you.");
}

// The receipt e-mailed when an account is deleted: {to, subject, text}. erased: what eraseVolunteer returned
// ({erased_at, proof_kept, had_consent, recordings, credit_name, pending, language, ...}), so the receipt says what was
// really deleted; or what finishErasures found when it finished a deletion that had stopped (finished_at).
// by: "volunteer" (Delete my account on the site), "admin" (admin.js, for someone who could not sign in), "asked" (they
// had asked, and the site finished it later), "ended" (an admin ended the invitation and chose to erase), "inactive"
// (nobody signed in for a long time, after a warning) or "unused" (the recordings stayed unused for a long time, after a
// warning). origin: the site's address, for the link; admin.js has none. It is the last e-mail the site sends to
// that address: the caller holds the address only until this is sent.
export function erasureMail(email, erased, { origin, by = "volunteer" } = {}) {
  const t = textsIn(erased.language || "en");
  // A withdrawal that came after the site had deleted the account for another reason: little is left to delete,
  // but from now a published model must go.
  const late = Boolean(erased.withdrawn_at) && erased.withdrawn_at !== erased.erased_at;
  const withdrawal = ["volunteer", "admin", "asked"].includes(by) || late;
  // a proof of a consent stays: of the one that ends now, or of one from an earlier time here
  const proof = erased.proof_kept || Boolean(erased.earlier_proof_at);
  const contact = { email: site.contact_email };
  return {
    to: email,
    subject: t("Quenya Voices: your receipt"),
    text: [
      erasureOpening(t, erased, by, late),
      "",
      t("WHAT WAS DELETED"),
      ...(erased.had_consent ? [item(erasedConsent(t, erased, withdrawal))] : []),
      ...(erased.credit_name ? [item(t("The name you were credited by."))] : []),
      item(erasedRecordings(t, erased)),
      item(erased.still_listed
        ? t("Your sign-ins. This address is named in the site's settings as a reviewer or admin, so it can still sign in.")
        : t("Your invitation and your sign-ins: this address can no longer sign in.")),
      together(erasedFromStorage(t, erased), t("Nothing of it is used in a training prepared from now on; one that had already fetched "
        + "its recordings, at most a day before it started, may still finish.")),
      "",
      t("WHAT IS STILL KEPT"),
      item(t("A record that the account was deleted: its identifier, the time and the reason, without your e-mail address or name.")),
      item(scrambledAddress(t, erased, proof)),
      ...(proof ? [item(keptProof(t, erased)), ...modelsAfterErasure(t, withdrawal)] : []),
      ...(erased.credit_name ? [item(t("If a voice that is already published credits you by name, that release keeps the name. "
        + "Later ones do not."))] : []),
      item(t("Our mail provider keeps a list of the e-mails it sent you, this one included, for up to one month.")),
      item(t("If you wrote to us by e-mail, those messages stay in our mailbox for up to {months} months after our answer.",
        { months: site.request_email_months })),
      addressAfterErasure(t, erased),
      "",
      withdrawal ? t("IF YOU DID NOT ASK FOR THIS") : t("IF YOU THINK THIS WAS A MISTAKE"),
      together(withdrawal ? t("Write to {email} at once.", contact) : t("Write to {email}.", contact),
        t("What was deleted cannot be brought back, but we can look into what happened.")),
      "",
      t("YOUR RIGHTS"),
      item(t("Ask us anything about your data: write to {email}. It is free of charge, and we answer within one month.", contact)),
      complaint(t),
      ...(origin ? ["", t("The details: {address}", { address: `${origin}/${t.page("privacy.html")}` })] : []),
      "",
      ...footer(t),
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
export function inactivityMail(email, { since, eraseOn, canSignIn = true, language = "en" }) {
  const t = textsIn(language);
  const day = t.day(eraseOn);
  const contact = { email: site.contact_email };
  return {
    to: email,
    subject: t("Quenya Voices: do you want to keep your account?"),
    text: [
      t("You last used Quenya Voices in {month}. We keep recordings and e-mail addresses only while people use their account: after "
        + "{months} months without a sign-in we ask, and then delete.",
      { month: t.month(`${since}-01T00:00:00Z`), months: site.inactive_account_months }),
      "",
      ...(canSignIn ? [
        t("TO KEEP YOUR ACCOUNT"),
        t("Sign in at {address} before {day}. Nothing else is needed.", { address: t.home(site.site_url), day }),
      ] : [
        t("TO KEEP YOUR RECORDINGS"),
        t("Your invitation was ended, so you cannot sign in. Write to {email} before {day} and "
          + "say that you want them kept: we then note it, as if you had signed in.", { ...contact, day }),
      ]),
      "",
      t("IF YOU DO NOTHING"),
      t("On {day} we delete your account, your recordings and their reviews, and leave them out of every "
        + "future training. If a model learned from them and is not published yet, we then never publish it. If it is "
        + "already published, it stays, unless you ask us to stop offering it. You then get a receipt, as for any "
        + "deleted account.", { day }),
      "",
      ...(canSignIn ? [t("If you cannot sign in, or have a question, write to {email}.", contact), ""] : []),
      ...footer(t),
    ].join("\n"),
  };
}

// The warning e-mailed when recordings stayed unused for a long time (removeUnused in worker.js): {to, subject, text}.
// since: the day they became unused, or their owner last asked us to keep them (ISO); eraseOn: the day (ISO) the account
// is deleted unless its owner does something before. canSignIn: true for someone who did not answer in time in a model
// test, and has a button on the site for this; false for someone whose invitation was ended, who can only write to us
// (noted with "admin.js keep").
export function unusedMail(email, { since, eraseOn, canSignIn = true, language = "en" }) {
  const t = textsIn(language);
  const day = t.day(eraseOn);
  const contact = { email: site.contact_email };
  const months = site.unused_recordings_months;
  const thenKept = t("We then keep them, still unused, and write to you again when another {months} months have passed.", { months });
  return {
    to: email,
    subject: t("Quenya Voices: do you want to keep your account?"),
    text: [
      t("Your recordings for Quenya Voices have been unused since {day}. We keep unused recordings for "
        + "{months} months: then we write to you, and then delete.", { day: t.day(since), months }),
      canSignIn
        ? t("They are unused because you did not answer in time in a model test, and have not told us since that we can use them.")
        : t("They are unused because your invitation was ended: you cannot sign in to say yes to a model."),
      "",
      t("TO KEEP YOUR RECORDINGS"),
      ...(canSignIn ? [
        t('Sign in before {day} and choose "Use my recordings again": {address}', { day, address: t.home(site.site_url, "#my-data") }),
        t("Other series of trainings may then use them. We e-mail you before each one, and you can leave them out. This is not a "
          + "yes to any model."),
        together(t("Or write to {email} before {day} and say that you want them kept.", { ...contact, day }), thenKept),
        t("Signing in alone does not change this."),
      ] : [
        together(t("You cannot sign in, so write to {email} before {day} and say that you want them kept.", { ...contact, day }), thenKept),
      ]),
      "",
      t("IF YOU DO NOTHING"),
      t("On {day} we delete your account, your recordings and their reviews. We delete the whole account, "
        + "because only that also clears the second copy of our storage and the copies made for training. If a model "
        + "learned from your recordings and is not published yet, we then never publish it. If it is already published, "
        + "it stays, unless you ask us to stop offering it. You then get a receipt, as for any deleted account.", { day }),
      "",
      ...(canSignIn ? [t("If you cannot sign in, or have a question, write to {email}.", contact), ""] : []),
      ...footer(t),
    ].join("\n"),
  };
}

// E-mailed when an admin ends an invitation and keeps the person's data: {to, subject, text}. Their recordings are
// unused from that day: someone who cannot sign in can neither leave a training nor say yes to a model in step 2. So
// the rule for unused recordings covers them too (unused_recordings_months in site.json; removeUnused in worker.js).
export function invitationEndedMail(email, language = "en") {
  const t = textsIn(language);
  return {
    to: email,
    subject: t("Quenya Voices: about your account"),
    text: [
      t("Your invitation to Quenya Voices was ended, so this e-mail address can no longer sign in."),
      "",
      t("WHAT IS STILL KEPT"),
      t("Your consent and your recordings are kept as before. But from today your recordings are unused: no training "
        + "prepared from now on uses them. A model with them could be published only with your yes, and you cannot sign "
        + "in to give it."),
      t("We keep unused recordings for {months} months. Then we write to you, and delete your "
        + "account and your recordings {days} days later, unless you write to us that you want "
        + "them kept. If a model you said yes to is published, we wait with this for as long as it is published. "
        + "If you had not signed in for a long time, we may write sooner: every account that nobody has "
        + "signed in to for {inactive_months} months gets the same warning. You can also ask us to delete "
        + "everything at any time.",
      { months: site.unused_recordings_months, days: site.inactive_warning_days, inactive_months: site.inactive_account_months }),
      t("If a model already learned from your recordings and is not published yet, we do not publish it, even if you had "
        + "said yes to it. If it is already published, it stays, unless you ask us to stop offering it."),
      "",
      t("YOUR RIGHTS"),
      item(t('You can no longer use "My data" on the site. To get a copy of your data and recordings, to withdraw your '
        + "consent, or to have everything deleted, write to {email}. It is free of charge, and we "
        + "answer within one month.", { email: site.contact_email })),
      complaint(t),
      "",
      ...footer(t),
    ].join("\n"),
  };
}

// E-mailed to the new address when the e-mail address of an account was changed (changeAddress in worker.js;
// admin.js sends it): {to, subject, text}. changed: what changeAddress returned. With the receipt of the consent
// it is the person's proof that their consent goes with this address now.
export function addressChangedMail(email, changed) {
  const t = textsIn(changed.language || "en");
  const contact = { email: site.contact_email };
  let signIn;
  if (changed.invited) signIn = t("You sign in with this address from now on.");
  else if (changed.was_invited) {
    signIn = t("This address cannot sign in yet: the site's settings name the address you used before as a reviewer or admin, and we "
      + "still have to change them.");
  } else signIn = t("This address is not invited, as the one before it was not: to sign in again, write to {email}.", contact);
  return {
    to: email,
    subject: t("Quenya Voices: about your account"),
    text: [
      t("You asked us by e-mail to change the e-mail address of your Quenya Voices account. It is this address now."),
      "",
      t("WHAT CHANGED"),
      item(signIn),
      item(changed.still_listed
        ? t("The address you used before can no longer be used for your account. The site's settings still name it as "
          + "a reviewer or admin until we change them.")
        : t("The address you used before can no longer be used for your account, and the site no longer keeps it. "
          + "The second copy of our storage lets go of it within {days} days, our mail provider's "
          + "list of the e-mails it sent within a month, and the e-mail in which you asked for the change stays in our "
          + "mailbox for up to {months} months after our answer, like any e-mail to us.",
        { days: site.backup_keep_days, months: site.request_email_months })),
      item(t("Our e-mails to you come here.")),
      "",
      t("WHAT DID NOT CHANGE"),
      item(t("Your consent of {when} stands as you gave it. Keep this e-mail with the receipt you "
        + "got then: together they are your own proof.", { when: t.when(changed.accepted_at) })),
      item(t("Your recordings, their reviews and the name you are credited by.")),
      "",
      t("IF YOU DID NOT ASK FOR THIS"),
      t("Write to {email} at once.", contact),
      "",
      t("The e-mail address of an account can only be changed by us, when its owner asks us by e-mail from that "
        + "address: the site has no page for it."),
      "",
      ...footer(t),
    ].join("\n"),
  };
}

// E-mailed to the old address, so that a change nobody asked for does not go unnoticed: {to, subject, text}. A
// change is made only on a request from that address (admin.js), so it is always sent. It does not name the new
// address.
export function addressLeftMail(email, changed) {
  const t = textsIn(changed.language || "en");
  return {
    to: email,
    subject: t("Quenya Voices: about your account"),
    text: [
      t("We were asked by e-mail to change the e-mail address of your Quenya Voices account, and we did. The account "
        + "no longer uses this address."),
      "",
      changed.still_listed
        ? t("This address is named in the site's settings as a reviewer or admin, so it can still sign in, but not to that account.")
        : t("This address can no longer sign in, and this is the last e-mail the site sends here."),
      "",
      t("IF YOU DID NOT ASK FOR THIS"),
      t("Write to {email} at once, so that we can put it right.", { email: site.contact_email }),
      "",
      ...footer(t),
    ].join("\n"),
  };
}
