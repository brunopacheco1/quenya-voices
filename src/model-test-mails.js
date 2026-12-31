// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The words of what comes after step 1 of the consent (consent.js): the question before a new series of trainings
// ("include me", trainings.js) and step 2, the yes or no to one exact model (model-tests.js). First what the page
// shows; each answer is stored with the wording that belonged to it. Then the e-mails: the question, one reminder,
// a receipt for every answer, and what became of a model.
//
// Rules for these texts:
// - They never say who else was asked, how many, or what others answered. A model that is not published gets the
//   same sentence whatever the reason.
// - What a yes means, and how it is taken back, is said before the yes and again in its receipt.
// - Subjects do not say what an e-mail is about: the mail provider's list of sent e-mails keeps them.
// - Whole sentences with their values filled in, never put together from pieces: they will be translated.

import site from "../site.json" with { type: "json" };
import { dayUtc, whenUtc } from "./consent.js";

// Where the e-mails lead: the page opens at the question. It needs no accepted new terms (like #my-data).
export const PAGES = { trainings: "#include-me", tests: "#model-test" };

const trainingsPage = `${site.site_url}/${PAGES.trainings}`;
const testsPage = `${site.site_url}/${PAGES.tests}`;
const myData = `${site.site_url}/#my-data`;

// A time as the tools or the site stored it, in words.
const when = (time) => whenUtc(new Date(time).toISOString());

// ---- What the page shows ([label](link) is a link, as in consent.js) ----

export const TRAINING_QUESTION = [
  "We are about to start a new series of trainings. May we include your recordings?",
  "A series is one training and, if its model is not published, the trainings that repeat it with fewer people. For "
    + "those we do not ask you again.",
  "If you say yes, we train with your recordings that a reviewer accepted. This is not a yes to publishing: we ask you "
    + "for that later, for each model, once you can hear it.",
  "If you say no, or do not answer in time, your recordings stay unused, and we ask you again before the next series. "
    + `After ${site.unused_recordings_months} unused months we warn you by e-mail, and delete your account `
    + `${site.inactive_warning_days} days later unless you include your recordings before.`,
  "You can change your answer until the question closes. After that you can no longer say yes, but you can take back a yes at "
    + "any time, without deleting your account. No training that we prepare after that uses your recordings.",
  "A no also takes back a yes that you gave to an earlier series of trainings.",
];

export const TRAINING_ANSWERS = {
  in: "Yes, include my recordings in this series of trainings.",
  out: "No, leave my recordings out of this series of trainings.",
};

// Once the question is closed: what taking back a yes does, and the words of it. It is stored as an "out".
export const TRAINING_TAKE_BACK = [
  "You can take back your yes at any time, without giving a reason or deleting your account. No training that we prepare "
    + "after that uses your recordings. A training that had already fetched them, at most a day before it started, may "
    + "still finish.",
  "If a model was already trained with your recordings, we still publish it only if you say yes to it in step 2. If you "
    + "have said yes to it there, that yes stands until you take it back too.",
  "Taking back your yes counts for every series of trainings you had said yes to, and you cannot include your recordings in "
    + `those series again. They then stay unused, and we ask you again before the next series. After ${site.unused_recordings_months} unused months we warn you by e-mail, `
    + `and delete your account ${site.inactive_warning_days} days later unless you include your recordings before.`,
];

export const TRAINING_TAKEN_BACK = "I take back my yes. Leave my recordings out of every training that you prepare from now "
  + "on, until I include them in a new series of trainings.";

export const TEST_INTRO = [
  "This is step 2 of 2. Your recordings helped to train the model you can hear here. It passed the two automatic voice "
    + "tests. We publish it only if everyone whose recordings trained it says yes to this exact model.",
  "Type a sentence and hear the model read it. Do not type names of real people, or anything private. We do not store "
    + "what you type or the audio. Do not record the audio or pass it on: it may sound somewhat like you or another "
    + "volunteer.",
  "Then say yes or no. You can say yes once you have heard the model. You can say no without listening, and a no costs "
    + "you nothing.",
  `You have ${site.model_test_days} days from the e-mail in which we asked you. No answer counts as no. We publish nothing `
    + "before everyone's days are over.",
  "If you say yes, anyone can download the model and use it, under a licence that forbids imitating real people. We "
    + "publish it together with audio made with it. The [Terms](terms.html) say what you allow us with a yes.",
  "You can take back your yes at any time, without deleting your account. Before the publication, that stops the model. "
    + "After it, we stop offering the model within one month. Audio we published with it stays published, and nobody can "
    + "take back the copies that other people already have.",
  "Your yes counts only for this exact model, never for another one.",
];

export const TEST_ANSWERS = {
  yes: "Yes. I have heard this model. I consent to this exact model being published, for anyone to download and use under "
    + "its licence, together with audio made with it. I understand that it may make speech that sounds like me.",
  no: "No. I do not want this model to be published.",
  taken_back: "I take back my yes to this model.",
};

// What is stored for someone who never answered and then chooses to keep their recordings: what happened, not the
// words of a no they never said.
export const TEST_UNANSWERED = "You did not answer in time, which counts as no.";

// What someone who did not say yes can choose. The other choice is to delete the account (My data). True also for
// someone who has included the recordings in another series already.
export const KEEP = "Keep my recordings for later models. The series of trainings of this model does not use them again. Another "
  + "series uses them only if I include them.";

// ---- The e-mails: {to, subject, text} ----

const QUESTION = "Quenya Voices: a question for you";
const REMINDER = "Quenya Voices: we are waiting for your answer";
const RECEIPT = "Quenya Voices: your receipt";
const NEWS = "Quenya Voices: news for you";

const plain = (text) => text.replace(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g, (_, label, name) => `${label} (${site.site_url}/${name})`);
const list = (lines) => lines.map((line) => `- ${plain(line)}`);

const footer = () => [
  `If you cannot sign in, or have a question, write to ${site.contact_email}.`,
  "",
  `${site.controller}, ${site.controller_address} (${site.website}) is responsible for your data.`,
  `The details: ${site.site_url}/privacy.html and ${site.site_url}/terms.html`,
];

const mail = (to, subject, lines) => ({ to, subject, text: [...lines, "", ...footer()].join("\n") });

const unusedRule = `After ${site.unused_recordings_months} unused months we warn you by e-mail, and delete your account `
  + `${site.inactive_warning_days} days later unless you include your recordings before.`;

// "Include me": the question, or the one reminder of it. closesAt: when the question closes. needsTerms: the consent
// of this person is older than the one a training needs.
export function trainingMail(to, { closesAt, needsTerms = false, reminder = false }) {
  return mail(to, reminder ? REMINDER : QUESTION, [
    reminder
      ? "We asked you whether to include your recordings in a new series of trainings, and have no answer from you yet. "
        + "This is the only reminder."
      : "We are about to start a new series of trainings, and ask you first whether to include your recordings.",
    "",
    "WHAT TO DO",
    `Sign in and answer yes or no before ${when(closesAt)}: ${trainingsPage}`,
    ...(needsTerms ? ["The terms have changed since you accepted them. Please accept the new ones too when the site asks you: "
      + "without that we cannot use your recordings."] : []),
    "",
    "WHAT WE ASK",
    ...list(TRAINING_QUESTION),
  ]);
}

// What else may happen to the recordings after a model test. inOthers: this person has included them in another series,
// asked at the same time or later: then they are not unused, and no 12 months run (unusedSince in worker.js).
const otherSeries = (inOthers) => (inOthers ? [
  "You have also included your recordings in another series of trainings, so that series may still use them. If you do not want "
    + `that, take back your yes to it: ${trainingsPage}`,
] : [unusedRule]);

// For someone who did not say no to the model. tookBack: they took back their yes to "include me" for its series.
const includedAgain = ({ tookBack, inOthers }) => [
  ...(tookBack ? [
    "You took back your yes to including your recordings, so a training that repeats this one does not use them.",
    ...otherSeries(inOthers),
    ...(inOthers ? [] : ["We count these months from your newest choice about your recordings."]),
  ] : [
    "Nothing changes for your recordings. A training that repeats this one may use them again without a new question, and "
      + "we then ask you about the new model.",
    `If you do not want that, take back your yes to including them: ${trainingsPage}`,
  ]),
  `You can delete your account at any time under My data: ${myData}`,
];

// The receipt of an answer to "include me". record: as stored (trainings.js). closesAt: when the question closes, or
// null when it is closed: then the answer is a yes that was taken back.
export function trainingReceipt(to, record, { closesAt }) {
  return mail(to, RECEIPT, [
    closesAt
      ? `This is a receipt. On ${when(record.at)} you answered our question about a new series of trainings. Keep this `
        + "e-mail: it is your own proof."
      : `This is a receipt. On ${when(record.at)} you took back your yes to including your recordings in a series of `
        + "trainings. Keep this e-mail: it is your own proof.",
    "",
    "YOUR ANSWER",
    `- ${record.wording.answer}`,
    "",
    "WHAT WE TOLD YOU",
    ...list(record.wording.told),
    ...(closesAt ? [
      "",
      "IF YOU CHANGE YOUR MIND",
      `You can change your answer until ${when(closesAt)}: ${trainingsPage}`,
      ...(record.answer === "in" ? [`After that you can still take back your yes at any time, on the same page. You do not have to `
        + "delete your account."] : []),
    ] : []),
  ]);
}

// Step 2: a model can be heard. closesAt: when this person's days end.
export function testOpenMail(to, { closesAt }) {
  return mail(to, QUESTION, [
    "A model that learned from your recordings is ready to be heard. We publish it only if you, and everyone else whose "
      + "recordings trained it, say yes to it.",
    "",
    "WHAT TO DO",
    `Sign in, type a few sentences, hear the model read them, and say yes or no before ${when(closesAt)}: ${testsPage}`,
    "No answer counts as no. We will remind you before your time is over.",
    "",
    "WHAT YOU SHOULD KNOW BEFORE YOU ANSWER",
    ...list(TEST_INTRO),
  ]);
}

export function testReminderMail(to, { closesAt }) {
  return mail(to, REMINDER, [
    "A model that learned from your recordings is ready to be heard, and we have no answer from you yet.",
    "",
    "WHAT TO DO",
    `Sign in, hear the model, and say yes or no before ${when(closesAt)}: ${testsPage}`,
    "If you do not answer by then, that counts as no, and we do not publish this model. You can say no without listening, "
      + "and a no costs you nothing.",
  ]);
}

const takeBack = [
  "HOW TO TAKE BACK YOUR YES",
  `You can take it back at any time, free of charge and without giving a reason: sign in at ${testsPage} and choose "Take `
    + `back my yes". Or write to ${site.contact_email} and we do it for you. You do not have to delete your account.`,
  "- If the model is not published yet, we then do not publish it.",
  "- If it is already published, we stop offering it within one month. Audio we published with it stays published, and "
    + "nobody can take back the copies that other people already have.",
];

const recordingsAfterNo = (keep, { inOthers = false, silent = false } = {}) => [
  "YOUR RECORDINGS",
  ...(silent ? ["We had no answer from you in time, and that counts as no."] : []),
  keep
    ? "You chose to keep your recordings for later models."
    : "You can choose what happens to your recordings: keep them for later models, or delete your account. If you do not "
      + `choose, we keep them. You can choose here: ${testsPage}`,
  "The series of trainings of this model does not use them again. Another series uses them only if you include them, and we ask "
    + "you before each new one.",
  ...otherSeries(inOthers),
  `You can delete your account at any time under My data: ${myData}`,
];

// The receipt of an answer in step 2. record: as stored (model-tests.js). published: the model was published before
// this answer. closesAt: when this person's days end, or null while the e-mail that starts them has not left. inOthers:
// as for otherSeries.
export function testReceipt(to, record, { published = false, closesAt = null, inOthers = false } = {}) {
  const yes = record.answer === "yes";
  if (record.unanswered) {
    return mail(to, RECEIPT, [
      `This is a receipt. On ${when(record.at)} you chose what happens to your recordings after the test of one model. Keep `
        + "this e-mail: it is your own proof.",
      "",
      "WHAT WE NOTED",
      `- ${record.wording.answer}`,
      `- ${record.wording.keep}`,
      `The model file has this checksum (SHA-256), which names it exactly: ${record.model_sha256}`,
      "",
      ...recordingsAfterNo(true, { inOthers }),
    ]);
  }
  return mail(to, RECEIPT, [
    `This is a receipt. On ${when(record.at)} you gave us this answer about one model. Keep this e-mail: it is your own proof.`,
    "",
    "YOUR ANSWER",
    `- ${record.wording.answer}`,
    ...(record.wording.keep ? [`- ${record.wording.keep}`] : []),
    `The model file has this checksum (SHA-256), which names it exactly: ${record.model_sha256}`,
    "",
    ...(yes ? [
      "WHAT HAPPENS NOW",
      "We publish this model only if everyone whose recordings trained it says yes, and not before everyone's days to "
        + "answer are over. We will write to you when it is decided.",
      "",
      ...takeBack,
      "",
      "WHAT WE TOLD YOU",
      ...list(record.wording.told),
    ] : [
      "WHAT HAPPENS NOW",
      published
        ? "This model was already published. We stop offering it within one month. Audio we published with it stays "
          + "published, and nobody can take back the copies that other people already have."
        : "With this answer we do not publish this model. We tell no other volunteer what you answered.",
      ...(!published && closesAt && Date.parse(closesAt) > Date.parse(record.at)
        ? ["If you change your mind, you can still say yes until we close this test. After a no we wait at least 24 hours before we "
          + `close it, unless it ends for another reason. After ${when(closesAt)} you can no longer say yes.`] : []),
      "",
      ...recordingsAfterNo(record.keep, { inOthers }),
    ]),
  ]);
}

// The model will not be published: the same for everyone, whatever the reason. Only the part about their own
// recordings follows what they did themselves. askedAt: when they were asked; said: "yes", "no" (also a yes taken back),
// "silent" (their time ran out without an answer) or "early" (the test ended before their time was over, so that no
// answer says nothing about them). tookBack, inOthers: as for includedAgain.
export function testClosedMail(to, { askedAt, said, keep, tookBack = false, inOthers = false }) {
  return mail(to, NEWS, [
    `This model will not be published. It is the one we asked you about on ${dayUtc(askedAt)}. The test is over, and you do `
      + "not have to do anything.",
    "We may train another model. If your recordings are part of it, we will ask you again: an answer never counts for "
      + "another model.",
    "",
    ...(said === "yes" ? ["YOUR RECORDINGS", "You said yes to this model.", ...includedAgain({ tookBack, inOthers })]
      : said === "early" ? ["YOUR RECORDINGS", "The test ended before your time to answer was over. So it does not count as a no that you "
        + "have not answered.", ...includedAgain({ tookBack, inOthers })]
        : recordingsAfterNo(keep, { inOthers, silent: said === "silent" })),
  ]);
}

// The model was published, with a yes from everyone in it.
export function testPublishedMail(to, { askedAt, publishedAt }) {
  return mail(to, NEWS, [
    `The model we asked you about on ${dayUtc(askedAt)} was published on ${dayUtc(publishedAt)}. You had said yes to it. Thank you.`,
    "",
    ...takeBack,
  ]);
}

// ---- To the admins: {subject, text}, numbers only ----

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
