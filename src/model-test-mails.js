// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The words of what comes after step 1 of the consent (consent.js): the notice before a new series of trainings
// (trainings.js) and step 2, the yes or no to one exact model (model-tests.js). First what the page shows; each answer
// and choice is stored with the wording that belonged to it. Then the e-mails: the notice, the model test with its
// reminders, a receipt for every answer and choice, and what became of a model.
//
// Rules for these texts:
// - There are two consents: step 1 and step 2. The notice before a training asks for nothing, and never reads like a
//   third one. It is information, and a way to leave one series.
// - They never say who else was asked, how many, or what others answered. A model that is not published gets the
//   same sentence whatever the reason.
// - What a yes means, and how it is taken back, is said before the yes and again in its receipt. What a no means for the
//   recordings is said before it too.
// - Subjects do not say what an e-mail is about: the mail provider's list of sent e-mails keeps them.
// - Whole sentences with their values filled in, never put together from pieces: they are translated (public/lib/i18n.js).
// - Every text and e-mail takes a language, and is in English without one. What is stored keeps the language it was shown in
//   (record.language), and its receipt is in that language.

import { msg } from "../public/lib/i18n.js";
import site from "../site.json" with { type: "json" };
import { dayUtc } from "./consent.js";
import { textsIn } from "./languages.js";

// Where the e-mails lead: the page opens there. It needs no accepted new terms (like #my-data).
export const PAGES = { trainings: "#next-training", tests: "#model-test" };

const trainingsPage = (t) => t.home(site.site_url, PAGES.trainings);
const testsPage = (t) => t.home(site.site_url, PAGES.tests);
const myData = (t) => t.home(site.site_url, "#my-data");

// ---- What the page shows ([label](link) is a link, as in consent.js) ----

// The notice before a series of trainings: {told, none: when there is no notice, choices: what is stored with a choice}.
export function trainingWording(language) {
  const t = textsIn(language);
  return {
    told: [
      t("We have planned a new series of trainings. It may use your recordings that a reviewer accepted. You do not have to do "
        + "anything."),
      t("A series is one training and, if its model is not published, the trainings that repeat it with fewer people. For those "
        + "we send no new notice. There is only one series at a time: a new one ends the one before."),
      t("The training rests on what you agreed to in step 1. This notice is not about publishing. Before we publish a model that learned "
        + "from your recordings, you hear it and say yes or no to it in step 2."),
      t("If you do not want your recordings in this series, leave them out. You can do that now or at any time later, without "
        + "deleting your account. No training of this series that we prepare after that uses them. A training that had already "
        + "fetched them, at most a day before it started, may still finish."),
      t("This counts for this series only. Before the next one we e-mail you again, and we may use your recordings unless you "
        + "leave them out again."),
    ],
    none: t("There is no notice for you at the moment. When we plan a new series of trainings that may use your "
      + "recordings, we e-mail you about {days} days before.", { days: site.training_notice_days }),
    // "in" only undoes an "out".
    choices: {
      out: t("Leave my recordings out of this series of trainings."),
      in: t("Use my recordings in this series of trainings. I no longer want to leave them out."),
    },
  };
}

// Step 2: {told, answers, unanswered, keep, paused, useAgain}.
export function testWording(language) {
  const t = textsIn(language);
  return {
    told: [
      t("This is step 2 of 2. Your recordings helped to train the model you can hear here. It passed the two automatic "
        + "checks. We publish it only if everyone whose recordings trained it says yes to this exact model."),
      t("Type a sentence and hear the model read it. Do not type names of real people, or anything private. We do not store "
        + "what you type or the audio. Do not record the audio or pass it on: it may sound somewhat like you or another "
        + "volunteer."),
      t("Then say yes or no. You can say yes once you have heard the model. You can say no without listening, and a no costs "
        + "you nothing."),
      t("You have {days} days from the e-mail in which we asked you. No answer counts as no. We publish nothing "
        + "before everyone's days are over.", { days: site.model_test_days }),
      t("If you say no or take back a yes, we leave your recordings out if we repeat the training of this model. Another series of "
        + "trainings may use them: we e-mail you before each one, and you can leave them out. If you do not want that, you can delete your account."),
      t("If you do not answer in time, we use your recordings in no training until you tell us that we can use them again. An answer "
        + "about another model does not do that, unless you also choose to keep your recordings for later models."),
      t("If you say yes, anyone can download the model and use it, under a licence that forbids imitating real people. "
        + "Someone who has a sample of your voice may be able to imitate it with this model, as with other tools. The licence "
        + "forbids it, and the checks cannot rule it out. We publish the model together with audio made with it. The "
        + "[Terms](terms.html) say what you allow us with a yes."),
      t("You can take back your yes at any time, without deleting your account. Before the publication, that stops the model. "
        + "After it, we stop offering the model within one month. Audio we published with it stays published, and nobody can "
        + "take back the copies that other people already have."),
      t("Your yes counts only for this exact model, never for another one."),
    ],
    answers: {
      yes: t("Yes. I have heard this model. I consent to this exact model being published, for anyone to download and use under "
        + "its licence, together with audio made with it. I understand that it may make speech that sounds like me."),
      no: t("No. I do not want this model to be published."),
      taken_back: t("I take back my yes to this model."),
    },
    // What is stored for someone who did not answer in time and then says that we can use their recordings again: what
    // happened, not the words of a no they never said.
    unanswered: t("You did not answer in time, which counts as no."),
    // What someone who said no can choose. The other choice is to delete the account (My data).
    keep: t("Keep my recordings for later models. Leave them out if you repeat the training of this model. Another series of "
      + "trainings may use them, unless I leave them out after your e-mail about it."),
    // What someone is told whose recordings are paused (pauseOf in answers.js), and what the button for it says.
    paused: [
      t("We do not use your recordings at the moment. You did not answer in time in a model test, so no training uses them until "
        + "you tell us that we can use them again. An answer about another model does not do that, unless you also choose to keep "
        + "your recordings for later models."),
      t("If you choose “Use my recordings again”, other series of trainings may use them. We e-mail you before each one, and you can "
        + "leave them out. If we repeat the training of that model, we do not use them. This is not a yes to any model."),
      t("If you choose nothing, we warn you by e-mail after {months} months, and delete your account {days} days later. You can "
        + "also delete your account now.", { months: site.unused_recordings_months, days: site.inactive_warning_days }),
    ],
    useAgain: t("Use my recordings again. This is not a yes to any model."),
  };
}

// The same in English, by name.
export const { told: TRAINING_NOTICE, none: TRAINING_NONE, choices: TRAINING_CHOICES } = trainingWording("en");
export const {
  told: TEST_INTRO, answers: TEST_ANSWERS, unanswered: TEST_UNANSWERED, keep: KEEP, paused: PAUSED, useAgain: USE_AGAIN,
} = testWording("en");

// ---- The e-mails: {to, subject, text} ----
// t: the texts in the language of the e-mail (textsIn).

const QUESTION = msg("Quenya Voices: a question for you");
const REMINDER = msg("Quenya Voices: we are waiting for your answer");
const RECEIPT = msg("Quenya Voices: your receipt");
const NEWS = msg("Quenya Voices: news for you");

const pageIn = (t, name) => `${site.site_url}/${t.page(name)}`;
const plain = (t, text) => text.replace(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g, (_, label, name) => `${label} (${pageIn(t, name)})`);
const list = (t, lines) => lines.map((line) => `- ${plain(t, line)}`);

const footer = (t) => [
  t("If you cannot sign in, or have a question, write to {email}.", { email: site.contact_email }),
  "",
  t("{controller}, {address} ({website}) is responsible for your data.",
    { controller: site.controller, address: t.of(site.controller_address), website: site.website }),
  t("The details: {privacy} and {terms}", { privacy: pageIn(t, "privacy.html"), terms: pageIn(t, "terms.html") }),
];

const mail = (t, to, subject, lines) => ({ to, subject: t.of(subject), text: [...lines, "", ...footer(t)].join("\n") });

const deleteAccount = (t) => t("You can delete your account at any time under My data: {page}", { page: myData(t) });

// The notice before a new series of trainings. startsAt: nothing of it is trained before. needsTerms: the consent of this
// person is older than the one a training needs.
export function trainingNotice(to, { startsAt, needsTerms = false, language = "en" }) {
  const t = textsIn(language);
  return mail(t, to, NEWS, [
    t("This is a notice. You do not have to do anything."),
    t("We have planned a new series of trainings. It starts on {when} at the earliest, and it may use your recordings.", { when: t.when(startsAt) }),
    ...(needsTerms ? [t("The terms have changed since you accepted them. We can use your recordings only if you accept the new ones. "
      + "The site shows them when you sign in: {page}", { page: t.home(site.site_url) })] : []),
    "",
    t("IF YOU DO NOT WANT THAT"),
    t('Sign in and choose "Leave me out this time": {page}', { page: trainingsPage(t) }),
    "",
    t("WHAT YOU SHOULD KNOW"),
    ...list(t, trainingWording(language).told.slice(1)), // the first one is said above
  ]);
}

// The receipt of a choice about a series. record: as stored (trainings.js). undoUntil: until when an "out" can be undone,
// or null when it cannot.
export function trainingReceipt(to, record, { undoUntil = null } = {}) {
  const t = textsIn(record.language || "en");
  const out = record.choice === "out";
  const when = t.when(record.at);
  return mail(t, to, RECEIPT, [
    out
      ? t("This is a receipt. On {when} you left your recordings out of a series of trainings. Keep this e-mail: it is "
        + "your own proof.", { when })
      : t("This is a receipt. On {when} you undid your choice to leave your recordings out of a series of trainings. Keep "
        + "this e-mail: it is your own proof.", { when }),
    "",
    t("WHAT YOU CHOSE"),
    `- ${record.wording.choice}`,
    "",
    t("WHAT WE TOLD YOU"),
    ...list(t, record.wording.told),
    ...(!out ? ["", t("IF YOU CHANGE YOUR MIND"), t("You can leave your recordings out again at any time: {page}", { page: trainingsPage(t) })]
      : undoUntil ? ["", t("IF YOU CHANGE YOUR MIND"),
        t('You can undo this before {when}: choose "Use my recordings" at {page}', { when: t.when(undoUntil), page: trainingsPage(t) })]
        : []),
  ]);
}

// For someone whose recordings are paused because of another model test than the one an e-mail is about.
const pausedElsewhere = (t) => t("We do not use your recordings at the moment, because you did not answer in time in another "
  + "model test. You can tell us that we can use them again: {page}", { page: testsPage(t) });

// For someone who did not say no to the model. leftOut: they left their recordings out of its series. paused: their
// recordings are paused, because of another model test. replaced: a newer series was announced, so this one is over.
const notRefused = (t, { leftOut, paused, replaced }) => [
  ...(paused ? [pausedElsewhere(t)] : leftOut ? [
    t("You left your recordings out of the series of trainings of this model, so no training that repeats it uses them. Another "
      + "series may use them: we e-mail you before each one, and you can leave them out."),
  ] : replaced ? [
    t("We do not repeat the training of this model. Another series of trainings may use your recordings: we e-mail you before each one, "
      + "and you can leave them out."),
  ] : [
    t("Nothing changes for your recordings. If we repeat the training of this model, we may use them again without a new notice. "
      + "We then ask you about the new model."),
    t("If you do not want that, leave them out of this series: {page}", { page: trainingsPage(t) }),
  ]),
  deleteAccount(t),
];

// Step 2: a model can be heard. closesAt: when this person's days end.
export function testOpenMail(to, { closesAt, language = "en" }) {
  const t = textsIn(language);
  return mail(t, to, QUESTION, [
    t("A model that learned from your recordings is ready to be heard. We publish it only if you, and everyone else whose "
      + "recordings trained it, say yes to it."),
    "",
    t("WHAT TO DO"),
    t("Sign in, type a few sentences, hear the model read them, and say yes or no before {when}: {page}",
      { when: t.when(closesAt), page: testsPage(t) }),
    t("No answer counts as no. We will remind you before your time is over."),
    "",
    t("WHAT YOU SHOULD KNOW BEFORE YOU ANSWER"),
    ...list(t, testWording(language).told),
  ]);
}

export function testReminderMail(to, { closesAt, language = "en" }) {
  const t = textsIn(language);
  return mail(t, to, REMINDER, [
    t("A model that learned from your recordings is ready to be heard, and we have no answer from you yet."),
    "",
    t("WHAT TO DO"),
    t("Sign in, hear the model, and say yes or no before {when}: {page}", { when: t.when(closesAt), page: testsPage(t) }),
    t("If you do not answer by then, that counts as no, and we do not publish this model. You can say no without listening, "
      + "and a no costs you nothing."),
  ]);
}

const takeBack = (t) => [
  t("HOW TO TAKE BACK YOUR YES"),
  t('You can take it back at any time, free of charge and without giving a reason: sign in at {page} and choose "Take '
    + 'back my yes". Or write to {email} and we do it for you. You do not have to delete your account.', { page: testsPage(t), email: site.contact_email }),
  `- ${t("If the model is not published yet, we then do not publish it.")}`,
  `- ${t("If it is already published, we stop offering it within one month. Audio we published with it stays published, and "
    + "nobody can take back the copies that other people already have.")}`,
];

// paused: as for notRefused. Then a choice not made does not keep the recordings for ever, and no notice comes. The
// choice to keep them ends the pause (pauseOf in answers.js).
const recordingsAfterNo = (t, keep, { paused = false } = {}) => [
  t("YOUR RECORDINGS"),
  keep ? t("You chose to keep your recordings for later models.")
    : paused ? t("You can choose what happens to your recordings: keep them for later models, which also tells us that we can use them "
      + "again, or delete your account. You can choose here: {page}", { page: testsPage(t) })
      : t("You can choose what happens to your recordings: keep them for later models, or delete your account. If you do not "
        + "choose, we keep them. You can choose here: {page}", { page: testsPage(t) }),
  ...(paused ? [t("If we repeat the training of this model, we do not use them."), pausedElsewhere(t)]
    : [t("If we repeat the training of this model, we do not use them. Another series of trainings may use them: we e-mail you before "
      + "each one, and you can leave them out.")]),
  deleteAccount(t),
];

// The receipt of someone who said that we can use their recordings again. record: as stored (model-tests.js).
export function useAgainReceipt(to, record) {
  const t = textsIn(record.language || "en");
  return mail(t, to, RECEIPT, [
    t("This is a receipt. On {when} you told us that we can use your recordings again. Keep this e-mail: it is your own "
      + "proof.", { when: t.when(record.at) }),
    "",
    t("WHAT WE NOTED"),
    `- ${record.wording.answer}`,
    `- ${record.wording.keep}`,
    "",
    t("WHAT HAPPENS NOW"),
    t("Other series of trainings may use your recordings. We e-mail you before each one, and you can leave them out. If we "
      + "repeat the training of the model you did not answer about, we do not use them."),
    deleteAccount(t),
  ]);
}

// The receipt of an answer in step 2. record: as stored (model-tests.js). published: the model was published before
// this answer. canChange: whether this person can still change a no to yes; closesAt: until when, or nothing
// while the e-mail that starts their days has not left. paused: as for notRefused, after this answer.
export function testReceipt(to, record, { published = false, canChange = false, closesAt = null, paused = false } = {}) {
  const t = textsIn(record.language || "en");
  const yes = record.answer === "yes";
  return mail(t, to, RECEIPT, [
    t("This is a receipt. On {when} you gave us this answer about one model. Keep this e-mail: it is your own proof.",
      { when: t.when(record.at) }),
    "",
    t("YOUR ANSWER"),
    `- ${record.wording.answer}`,
    ...(record.wording.keep ? [`- ${record.wording.keep}`] : []),
    t("The model file has this checksum (SHA-256), which names it exactly: {checksum}", { checksum: record.model_sha256 }),
    "",
    ...(yes ? [
      t("WHAT HAPPENS NOW"),
      t("We publish this model only if everyone whose recordings trained it says yes, and not before everyone's days to "
        + "answer are over. We will write to you when it is decided."),
      ...(paused ? ["", t("YOUR RECORDINGS"), t("Your yes is about this model only."), pausedElsewhere(t)] : []),
      "",
      ...takeBack(t),
      "",
      t("WHAT WE TOLD YOU"),
      ...list(t, record.wording.told),
    ] : [
      t("WHAT HAPPENS NOW"),
      published
        ? t("This model was already published. We stop offering it within one month. Audio we published with it stays "
          + "published, and nobody can take back the copies that other people already have.")
        : t("With this answer we do not publish this model. We tell no other volunteer what you answered."),
      ...(!canChange ? [] : [closesAt
        ? t("If you change your mind, you can still say yes until {when}, unless the test ends before for another reason.",
          { when: t.when(closesAt) })
        : t("If you change your mind, you can still say yes until we close this test.")]),
      "",
      ...recordingsAfterNo(t, record.keep, { paused }),
    ]),
  ]);
}

// The model will not be published: the same for everyone, whatever the reason. Only the part about their own
// recordings follows what they did themselves. askedAt: when they were asked; said: "yes", "no" (also a yes taken back),
// "silent" (their time ran out without an answer; paused is false if they have since said that we can use their
// recordings again) or "early" (the test ended before their
// time was over, so that no answer says nothing about them). leftOut, paused, replaced: as for notRefused.
export function testClosedMail(to, { askedAt, said, keep, leftOut = false, paused = false, replaced = false, language = "en" }) {
  const t = textsIn(language);
  return mail(t, to, NEWS, [
    t("This model will not be published. It is the one we asked you about on {day}. The test is over.", { day: t.day(askedAt) }),
    t("We may train another model. If your recordings are part of it, we will ask you again: an answer never counts for "
      + "another model."),
    "",
    ...(said === "yes" ? [t("YOUR RECORDINGS"), t("You said yes to this model."), ...notRefused(t, { leftOut, paused, replaced })]
      : said === "early" ? [t("YOUR RECORDINGS"), t("The test ended before your time to answer was over. So it does not count as a no that you "
        + "have not answered."), ...notRefused(t, { leftOut, paused, replaced })]
        : said === "silent" ? [t("YOUR RECORDINGS"), t("We had no answer from you in time, and that counts as no."),
          ...(paused ? [...testWording(language).paused, t("You can choose here: {page}", { page: testsPage(t) })]
            : [t("You told us that we can use your recordings again. Another "
              + "series of trainings may use them: we e-mail you before each one, and you can leave them out. If we repeat the training "
              + "of this model, we do not use them.")]), deleteAccount(t)]
          : recordingsAfterNo(t, keep, { paused })),
  ]);
}

// The model was published, with a yes from everyone in it.
export function testPublishedMail(to, { askedAt, publishedAt, language = "en" }) {
  const t = textsIn(language);
  return mail(t, to, NEWS, [
    t("The model we asked you about on {asked} was published on {published}. You had said yes to it. Thank you.",
      { asked: t.day(askedAt), published: t.day(publishedAt) }),
    "",
    ...takeBack(t),
  ]);
}

// ---- To the admins, in English only: {subject, text}, numbers only ----

const NAMES_NOBODY = "This e-mail names nobody.";

// silent: how many have not answered although each of them has had this many days, at least.
export function silentNotice(test, silent, days) {
  return {
    subject: "Quenya Voices: answers are missing in a model test",
    text: [
      silent === 1
        ? `In the model test "${test}", 1 volunteer has not answered after ${days} days.`
        : `In the model test "${test}", ${silent} volunteers have not answered after ${days} days.`,
      "The site sends one more reminder. No answer counts as no, and the model is then not published.",
      "",
      NAMES_NOBODY,
    ].join("\n"),
  };
}

// by: the day the model must be gone from the project's pages (ISO).
export function takeDownNotice(test, by) {
  return {
    subject: "Quenya Voices: a published model must be taken down",
    text: [
      `A yes to the model of the test "${test}" was taken back after the model was published.`,
      "",
      "WHAT TO DO",
      `- Stop offering this model by ${dayUtc(by)}: the Privacy Notice promises one month. Audio published with it stays. `
        + "Copies that other people already have cannot be taken back.",
      `- Then note it: python -m quenya_tts.model_tests close --test ${test}`,
      "",
      NAMES_NOBODY,
    ].join("\n"),
  };
}

export function faultNotice(code) {
  return {
    subject: "Quenya Voices: the test voice has a fault",
    text: [
      `A volunteer asked the test voice for a sentence, and nothing was played (${code}). The site refused the answer of the `
        + "reading service: it was cut off or damaged, did not carry the label for AI-generated speech, or came from another "
        + "model than the one that is being tested.",
      "Look at the second machine. The site tells you this at most once a day.",
      "",
      NAMES_NOBODY,
    ].join("\n"),
  };
}
