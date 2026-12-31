// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The two pages of what comes after step 1 of the consent, and the way back from a yes:
// - "Include me" (#include-me): may the next series of trainings use my recordings? Yes or no, until it closes;
//   after that, a yes can still be taken back.
// - "Model test" (#model-test), step 2: type a sentence, hear the model read it, and say yes or no to that model.
// - "Take back my yes", on the model test page and under My data, for as long as it changes anything.
//
// The words of each question and of each answer come from the site (src/model-test-mails.js), because an answer is
// stored with the wording that belonged to it: this page shows them as they are and adds only what helps to use it.
// Yes and no always look the same, and none is chosen in advance.
//
// The typed sentence and the audio are in this tab's memory only. leave() drops them when another page is shown.

const $ = (id) => document.getElementById(id);
const post = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
// After this long the person is told that others may be before them.
const STILL_WAITING_MS = 8 * 1000;
// The states of a test in which a yes still changes something, so that it can be taken back.
const YES_MATTERS = ["open", "stopped", "published"];
const NO_ANSWER_FROM_SITE = /^(HTTP \d|Server error)/;

// The sentence as the site counts it (cleanText in src/voice.js).
export const lengthOf = (text) => [...text.normalize("NFC").replace(/\s+/gu, " ").trim()].length;

// ---- What the page says about a test, as whole texts. test: as the site sends it (view in src/model-tests.js) ----

// Where the test stands for this person. when(time): a time in words, in the reader's own time zone.
export function stateText(test, when) {
  const { state, closes_at: closes, time_over: over, answer } = test;
  if (state === "stopped") return "This model can no longer be heard, and no yes is needed any more. We will write to you about it.";
  if (state === "not_published") return "This test is over. This model will not be published.";
  if (state === "published") return "This test is over. This model was published.";
  if (state === "withdrawn") return "This test is over. We no longer offer this model.";
  if (!test.can.listen) {
    return "This model cannot be heard at the moment, because something is wrong with its test. Your computer is fine. Please write to us.";
  }
  if (!closes) return "Your days to answer have not started yet. They start when our e-mail about this model has left.";
  if (over) return `Your time to answer ended on ${when(closes)}, your local time.`;
  if (answer === "yes") {
    return `Your time to answer ends on ${when(closes)}, your local time. You can take back your yes at any time, also after that.`;
  }
  // never only the day their time ends: the test closes at the first daily step after the no is 24 hours old
  if (answer) {
    return "You can still change your answer to yes until we close this test. After a no we wait at least 24 hours before we close it, "
      + `unless it ends for another reason. After ${when(closes)}, your local time, you can no longer say yes.`;
  }
  return `You can answer until ${when(closes)}, your local time. No answer counts as no.`;
}

const OTHER_SERIES = "You have also included your recordings in another series of trainings, so that series may still use them. If you do not "
  + "want that, take back your yes to it under “Include me”.";
const UNUSED = "If your recordings stay unused for long, we warn you by e-mail and then delete your account: the [Privacy Notice](privacy.html) "
  + "says when.";

// What happens to the recordings of someone who did not say yes to the model: paragraphs.
export function afterNoTexts(test) {
  return [
    test.can.keep ? "You can choose now or later. If you do not choose, we keep them."
      : test.keep ? "You chose to keep your recordings for later models." : "We keep your recordings.",
    "The series of trainings of this model does not use them again. Another series uses them only if you include them, and we ask you "
      + "before each new one.",
    test.in_other_series ? OTHER_SERIES : UNUSED,
  ];
}

// The same for someone who did not say no: their recordings stay part of the series, unless they took back their
// "include me".
export function notRefusedTexts(test) {
  if (!test.include_me_taken_back) {
    return ["Nothing changes for your recordings. A training that repeats this one may use them again, and we then ask you about the new "
      + "model. If you do not want that, take back your yes to including them under “Include me”."];
  }
  return [
    "You took back your yes to including your recordings, so a training that repeats this one does not use them.",
    test.in_other_series ? OTHER_SERIES : UNUSED,
  ];
}

export class Questions {
  // app: the App of app.js. tools: the helpers it lends: {api, apiJson, errorText, element, withLinks, setMessage, date,
  // dateAndTime, SignedOut}.
  constructor(app, tools) {
    this.app = app;
    Object.assign(this, tools);
    this.cards = [];
  }

  paragraphs(texts) {
    return texts.map((text) => this.element("p", {}, ...this.withLinks(text)));
  }

  // A button that runs fn once at a time. It is not switched off meanwhile: the keyboard's place would be lost.
  button(text, fn, properties = {}) {
    const button = this.element("button", { type: "button", textContent: text, ...properties });
    button.onclick = () => this.once(button, fn);
    return button;
  }

  async once(button, fn) {
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    try {
      await fn();
    } finally {
      button.removeAttribute("aria-disabled");
    }
  }

  // Sends an answer. Returns what the site stored, or null when it did not; the person is told either way.
  async send(path, body, problem) {
    let response;
    try {
      response = await this.api(path, post(body));
    } catch (err) {
      if (err instanceof this.SignedOut) {
        this.setMessage("Your sign-in has expired, and your answer was NOT stored. Sign in and answer again.", true);
      } else problem("There is no connection to the site, so we do not know whether your answer was stored. Try again: the same answer counts only once.");
      return null;
    }
    if (!response.ok) {
      const said = await this.errorText(response);
      problem(NO_ANSWER_FROM_SITE.test(said) ? `Your answer was NOT stored, because something went wrong on our side (${said}). Try again.`
        : `Your answer was NOT stored. ${said}`, response.status);
      return null;
    }
    this.look();
    this.setMessage(response.status === 201 ? "Your answer is stored. We e-mail you a receipt." : "This was your answer already. Nothing has changed.");
    return response.json();
  }

  // ---- the menu and the start page ----

  // Shows the pages in the menu when there is something on them, and says on the start page what waits for an answer.
  // If it fails, the page goes on without: the links in our e-mails lead there too, and say what is wrong.
  async look() {
    const [trainings, tests] = await Promise.all([
      this.apiJson("/api/trainings").then((data) => data.trainings, () => []),
      this.apiJson("/api/model-tests").then((data) => data.tests, () => []),
    ]);
    $("nav-include-me").hidden = trainings.length === 0;
    $("nav-model-test").hidden = tests.length === 0;
    const waiting = [];
    if (trainings.some((one) => one.open && !one.answer)) {
      waiting.push(this.element("p", {}, "May we include your recordings in the next series of trainings? "),
        this.button("Answer the question", () => this.includeMe()));
    }
    if (tests.some((one) => one.state === "open" && !one.answer && !one.time_over)) {
      waiting.push(this.element("p", {}, "A model that learned from your recordings waits for your yes or no. May we publish it? "),
        this.button("Go to the model test", () => this.modelTest()));
    }
    $("questions").replaceChildren(...waiting);
    $("questions").hidden = waiting.length === 0;
  }

  // Called whenever another page is shown: nothing of a sentence stays.
  leave() {
    for (const card of this.cards) card.leave();
    this.cards = [];
    $("model-tests").replaceChildren();
  }

  // ---- include me ----

  async includeMe() {
    this.app.leavePage();
    const shown = await this.app.openWhenLoaded("include-me", async () => {
      this.showTrainings(await this.apiJson("/api/trainings"));
    });
    if (shown) $("include-me-title").focus();
  }

  showTrainings({ trainings, wording }) {
    const { element } = this;
    const open = trainings.filter((one) => one.open);
    const parts = [];
    if (!trainings.length) {
      parts.push(element("p", { textContent: "We have no question for you at the moment. Before a new series of trainings we ask everyone "
        + "with accepted recordings by e-mail." }), this.whichAddress());
    }
    if (open.length) {
      parts.push(...this.termsChanged(), ...this.paragraphs(wording.told), ...open.map((one) => this.openTraining(one, wording)));
    }
    this.earlier = element("div", {});
    this.showEarlier({ trainings, wording });
    $("include-me-questions").replaceChildren(...parts, this.earlier);
  }

  // The questions that are closed, with what was answered and the way back from a yes.
  showEarlier({ trainings, wording }) {
    const closed = trainings.filter((one) => !one.open);
    this.earlier.replaceChildren(...(closed.length ? [
      this.element("h3", { textContent: "Earlier questions" }),
      ...(closed.some((one) => one.can_take_back) ? this.paragraphs(wording.take_back) : []),
      ...closed.map((one) => this.closedTraining(one, wording)),
    ] : []));
  }

  // An answer to one question can change what counts of the others: a no takes back every earlier yes.
  async renewEarlier() {
    try {
      this.showEarlier(await this.apiJson("/api/trainings"));
    } catch { /* what was sent is stored, and the page says so */ }
  }

  whichAddress() {
    return this.element("p", { className: "muted", textContent: `If an e-mail from us brought you here, check that you are signed in with the `
      + `address it was sent to. You are signed in as ${this.app.me.email}.` });
  }

  // Whoever still has to accept new terms can answer all the same, but a training may not use their recordings.
  termsChanged() {
    if (!this.app.needsConsent || !this.app.me.consent) return [];
    return [this.element("p", { className: "warning", textContent: "The terms have changed since you accepted them. Please accept the new "
      + "ones too: without that we may not be able to use your recordings, also if you say yes here." }),
    this.element("div", { className: "controls" }, this.button("Read the new terms", () => this.app.askConsent()))];
  }

  trainingAnswer(training, { answers, taken_back: takenBack }) {
    const { answer, answered_at: at, closes_at: closes } = training;
    if (!answer) return training.can_take_back ? "We cannot read the answer that we stored." : "You have not answered.";
    if (training.answered_elsewhere) return `You had said yes, and took that back on ${this.dateAndTime(at)} with your answer to another question.`;
    const words = answer === "out" && Date.parse(at) >= Date.parse(closes) ? takenBack : answers[answer];
    return `Your answer of ${this.dateAndTime(at)}: “${words}”`;
  }

  // A question that is closed: the answer, and the way back from a yes.
  closedTraining(training, wording) {
    const { element } = this;
    const problem = element("p", { className: "warning" });
    problem.setAttribute("role", "alert");
    const button = this.button("Take back my yes", async () => {
      if (!window.confirm("Take back your yes? You can include your recordings again only when we ask you before a new series of trainings.")) return;
      problem.textContent = "";
      const stored = await this.send(`/api/trainings/${encodeURIComponent(training.series)}`, { answer: "out" }, (text) => { problem.textContent = text; });
      if (!stored) return;
      button.hidden = true;
      await this.renewEarlier();
      $("include-me-title").focus();
    });
    return element("section", { className: "question" },
      element("p", { textContent: `${this.trainingAnswer(training, wording)} The question closed on ${this.dateAndTime(training.closes_at)}.` }),
      ...(training.can_take_back ? [element("div", { className: "controls" }, button)] : []), problem);
  }

  openTraining(training, wording) {
    const { element } = this;
    const status = element("p", {});
    const problem = element("p", { className: "warning" });
    problem.setAttribute("role", "alert");
    const buttons = {};
    const update = () => {
      status.textContent = training.answer
        ? `${this.trainingAnswer(training, wording)} You can change it until the question closes.${
          training.answer === "in" ? " After that you can still take back your yes here." : ""}`
        : "You have not answered yet. No answer counts as no.";
      for (const [answer, button] of Object.entries(buttons)) button.setAttribute("aria-pressed", String(training.answer === answer));
    };
    let sending = false;
    for (const answer of ["in", "out"]) {
      buttons[answer] = this.button(wording.answers[answer], async () => {
        if (sending) return;
        sending = true;
        problem.textContent = "";
        this.setMessage("");
        try {
          const stored = await this.send(`/api/trainings/${encodeURIComponent(training.series)}`, { answer }, (text) => { problem.textContent = text; });
          if (stored) {
            Object.assign(training, stored);
            this.renewEarlier();
          }
        } finally {
          sending = false;
          update();
        }
      });
    }
    update();
    const choices = element("div", { className: "choices" }, buttons.in, buttons.out);
    choices.setAttribute("role", "group");
    choices.setAttribute("aria-label", "Include my recordings?");
    return element("section", { className: "question" },
      element("h3", { textContent: "Your answer" }),
      element("p", { textContent: `The question closes on ${this.dateAndTime(training.closes_at)}, your local time.` }),
      status, choices, problem);
  }

  // ---- the model test ----

  async modelTest() {
    this.app.leavePage();
    const shown = await this.app.openWhenLoaded("model-test", async () => {
      const data = await this.apiJson("/api/model-tests");
      this.cards = data.tests.map((test, index) => new Card(this, data, test, index));
      $("model-tests").replaceChildren(...(this.cards.length ? this.cards.map((card) => card.node) : [
        this.element("p", { textContent: "There is no model for you to hear at the moment. When a model that learned from your "
          + "recordings is ready, we write to you by e-mail." }), this.whichAddress(),
      ]));
    });
    if (shown) $("model-test-title").focus();
  }

  // ---- taking back a yes ----

  // The way back from a yes: what happens then, and the button. done(test): called with the test as it is afterwards.
  takeBack(test, done) {
    const what = test.state === "published"
      ? "If you take back your yes, we stop offering this model within one month. Audio we published with it stays published, and nobody "
        + "can take back the copies that other people already have."
      : "If you take back your yes, we do not publish this model.";
    const problem = this.element("p", { className: "warning" });
    problem.setAttribute("role", "alert");
    return this.element("div", {},
      this.element("p", { textContent: `${what} You do not have to give a reason or delete your account.` }),
      this.element("div", { className: "controls" }, this.button("Take back my yes", async () => {
        if (!window.confirm(`Take back your yes to this model? ${what}`)) return;
        problem.textContent = "";
        const stored = await this.send(`/api/model-tests/${encodeURIComponent(test.test)}/answer`, { answer: "taken_back", keep: null },
          (text) => { problem.textContent = text; });
        if (stored) done({ ...test, ...stored });
      })), problem);
  }

  // Under My data. Without an answer from the site it says how to take back a yes all the same.
  async showMyModels() {
    const place = $("account-models");
    place.replaceChildren();
    let tests;
    try {
      ({ tests } = await this.apiJson("/api/model-tests"));
    } catch (err) {
      if (err instanceof this.SignedOut) return;
      place.replaceChildren(this.element("p", { className: "warning" }, "We could not look up whether you said yes to a model. Try again "
        + "later. To take back a yes now, write to us: the ", this.element("a", { href: "privacy.html", textContent: "Privacy Notice" }), " says where."));
      return;
    }
    const mine = tests.filter((test) => test.can.take_back && YES_MATTERS.includes(test.state));
    if (!mine.length) return;
    const title = this.element("h3", { textContent: "Your yes to a model", tabIndex: -1 });
    place.replaceChildren(title, ...mine.map((test) => {
      const item = this.element("div", {},
        this.element("p", { textContent: !test.answer ? "We cannot read the answer that we stored about a model. If it was a yes, you can take it back here."
          : test.state === "published"
          ? `On ${this.dateAndTime(test.answered_at)} you said yes to a model, and it was published.`
          : `On ${this.dateAndTime(test.answered_at)} you said yes to a model that is not published yet.` }),
        this.takeBack(test, () => {
          item.replaceChildren(this.element("p", {}, "You took back your yes to this model. "),
            this.element("div", { className: "controls" }, this.button("Choose what happens to your recordings", () => this.modelTest())));
          title.focus();
        }));
      return item;
    }));
  }
}

// One model test on the page. Its parts are renewed one by one, so that what the person typed or chose stays.
class Card {
  constructor(questions, data, test, index) {
    this.q = questions;
    this.data = data;
    this.test = test;
    this.id = `model-${index}`;
    this.sound = null; // {url, text}: the last sentence that was read
    this.waiting = null; // the AbortController of the sentence under way
    const { element } = questions;
    this.state = element("p", {});
    this.listening = element("div", {});
    this.answering = element("div", {});
    const answered = Boolean(test.answer) || !(test.can.listen || test.can.no);
    this.node = element("section", { className: "question" },
      element("h3", { textContent: test.asked_at ? `The model we asked you about on ${questions.date(test.asked_at)}`
        : "A model that learned from your recordings" }),
      this.state,
      element("details", { className: "told", open: !answered },
        element("summary", { textContent: "What you should know before you answer" }), ...questions.paragraphs(data.wording.told),
        element("p", { className: "muted checksum", textContent: `This model file has the checksum (SHA-256) ${test.model_sha256}.` })),
      this.listening, this.answering);
    if (test.can.listen) this.buildListening();
    this.showState();
    this.showAnswer();
  }

  leave() {
    this.waiting?.abort();
    this.waiting = null;
    if (this.sound) URL.revokeObjectURL(this.sound.url);
    this.sound = null;
    if (this.input) this.input.value = "";
  }

  // The test as the site sees it now; the sentence and a choice made on the page stay.
  async refresh() {
    try {
      const { tests } = await this.q.apiJson("/api/model-tests");
      const now = tests.find((one) => one.test === this.test.test);
      if (now) this.changeTo(now);
    } catch { /* what the site refused is on the page already */ }
  }

  changeTo(test) {
    this.test = { ...this.test, ...test };
    if (!this.test.can.listen) this.listening.hidden = true;
    this.showState();
    this.showAnswer();
  }

  showState() {
    this.state.textContent = stateText(this.test, (time) => this.q.dateAndTime(time));
  }

  // -- hearing it --

  buildListening() {
    const { q, id } = this;
    const { element } = q;
    const max = this.data.max_text;
    // No autocomplete and no spelling check: a browser may keep the first and send the second to its maker.
    this.input = element("input", { id: `${id}-text`, autocomplete: "off", spellcheck: false, autocapitalize: "off", lang: "qya", enterKeyHint: "go" });
    this.input.setAttribute("autocorrect", "off");
    this.input.setAttribute("aria-describedby", `${id}-count ${id}-said`);
    const count = element("span", { id: `${id}-count` });
    const recount = () => {
      const length = lengthOf(this.input.value);
      count.textContent = length > max ? `${length} characters: at most ${max} can be read` : `${length} of ${max} characters`;
      count.className = length > max ? "warning" : "muted";
    };
    this.input.oninput = recount;
    recount();
    this.said = element("p", { id: `${id}-said` });
    this.said.setAttribute("role", "status");
    const lines = q.app.lines.filter((line) => lengthOf(line.text) <= max);
    this.again = q.button("Play the last sentence", () => this.play(), { hidden: true });
    this.hearButton = element("button", { type: "submit", className: "primary", textContent: "Hear it" });
    const form = element("form", {},
      element("p", {}, element("label", { htmlFor: `${id}-text`, textContent: `A sentence in Quenya, with at most ${max} characters` }), this.input, count),
      element("div", { className: "controls" }, this.hearButton, this.again,
        q.button("Fill in a line of the script", () => {
          this.input.value = lines[Math.floor(Math.random() * lines.length)].text;
          recount();
          this.input.focus();
        }, { hidden: lines.length === 0 })),
      this.said);
    form.onsubmit = (event) => {
      event.preventDefault();
      q.once(this.hearButton, () => this.hear());
    };
    this.listening.append(element("h4", { textContent: "Hear the model" }), form);
    if (["off", "fault", "none"].includes(this.test.voice)) this.say(this.data.voice_not_available, true);
    if (this.test.voice === "starting") this.say("The test voice is starting. Try again in a minute or two.", true);
  }

  say(text, warning = false) {
    this.said.textContent = text;
    this.said.className = warning ? "warning" : "";
  }

  async hear() {
    const { q } = this;
    const text = this.input.value;
    const waiting = new AbortController();
    this.waiting = waiting;
    q.app.stopAudio();
    q.setMessage("");
    this.say("The model is reading your sentence. Please wait…");
    const timer = setTimeout(() => this.say("Still waiting. The model reads one sentence at a time, and others may be before you. This can take "
      + "up to two minutes."), STILL_WAITING_MS);
    try {
      const response = await q.api(`/api/model-tests/${encodeURIComponent(this.test.test)}/read`, { ...post({ text }), signal: waiting.signal });
      if (!response.ok) {
        const said = await q.errorText(response);
        if (this.waiting !== waiting) return;
        this.say(NO_ANSWER_FROM_SITE.test(said) ? `Something went wrong on our side (${said}), so nothing was played. Try again in a minute.` : said, true);
        if ([404, 409].includes(response.status)) {
          q.setMessage(said, true); // the form may go now, and its message with it
          await this.refresh();
        }
        return;
      }
      const sound = await response.blob();
      if (this.waiting !== waiting) return; // the page was left
      if (this.sound) URL.revokeObjectURL(this.sound.url);
      this.sound = { url: URL.createObjectURL(sound), text: text.trim() };
      this.again.hidden = false;
      clearTimeout(timer);
      await this.play();
    } catch (err) {
      if (err instanceof q.SignedOut) q.setMessage("Your sign-in has expired. Sign in, then type your sentence again.", true);
      else if (this.waiting === waiting) this.say("There is no connection to the site, so nothing was played. Your sentence is still here: try again.", true);
    } finally {
      clearTimeout(timer);
      if (this.waiting === waiting) this.waiting = null;
    }
  }

  // Plays the last sentence. A browser may refuse to start a sound by itself when the reading took long: then the
  // person presses the button.
  async play() {
    const { app } = this.q;
    const { sound } = this;
    if (!sound) return;
    app.stopAudio();
    const { audio } = app;
    audio.src = sound.url;
    audio.onended = () => this.heard();
    try {
      await audio.play();
      if (app.audio === audio) this.say(`The model reads: “${sound.text}”`);
    } catch (err) {
      if (app.audio !== audio) return;
      this.say(err.name === "NotAllowedError" ? "Your sentence is ready. Press “Play the last sentence” to hear it."
        : `The sentence is here, but your browser could not play it (${err.message}).`, true);
    }
  }

  // One sentence was played to its end. The site noted it when it sent the audio.
  heard() {
    if (this.test.heard_at) return;
    const { can, time_over: over, answer } = this.test;
    this.test = { ...this.test, heard_at: new Date().toISOString(), can: { ...can, yes: can.listen && !over && answer !== "yes" } };
    this.allowYes();
  }

  // -- answering --

  // Switches the yes on or off, with the reason in words. The rest stays as it is.
  allowYes() {
    if (!this.yes) return;
    this.yes.disabled = !this.test.can.yes;
    this.reason.textContent = this.test.can.yes ? "You have heard the model, so you can say yes."
      : "You cannot say yes yet: first listen to one sentence to its end. You can say no without listening.";
  }

  showAnswer() {
    const { q, test } = this;
    const { element } = q;
    const { wording } = this.data;
    const { answer, can } = test;
    this.yes = null;
    this.reason = element("p", { id: `${this.id}-reason` });
    this.reason.setAttribute("role", "status");
    this.problem = element("p", { className: "warning" });
    this.problem.setAttribute("role", "alert");
    this.title = element("h4", { textContent: "Your answer", tabIndex: -1 });
    const mayBecomeYes = can.listen && !test.time_over && answer !== "yes";
    const parts = [this.title];
    if (test.unclear) {
      parts.push(element("p", { className: "warning", textContent: "We cannot read everything that we stored about your part of this test. "
        + "You can say no, or take back a yes, all the same. Please write to us, so that we can look into it." }));
      if (can.take_back && !answer) parts.push(q.takeBack(test, (now) => this.answered(now)));
    }
    if (answer) {
      const said = { yes: "You said yes to this model on", no: "You said no to this model on", taken_back: "You took back your yes to this model on" }[answer];
      parts.push(element("p", { textContent: test.unanswered ? "You did not answer in time, which counts as no."
        : `${said} ${q.dateAndTime(test.answered_at)}.` }));
      if (can.take_back && YES_MATTERS.includes(test.state)) parts.push(q.takeBack(test, (now) => this.answered(now)));
      if (answer !== "yes") parts.push(...this.recordings());
      else if (test.state === "not_published") parts.push(...this.notRefused());
      if (mayBecomeYes) parts.push(this.changeToYes(wording));
    } else if (can.no) {
      parts.push(this.form(wording, mayBecomeYes));
    } else if (test.unanswered) {
      parts.push(element("p", { textContent: "You did not answer in time, which counts as no." }), ...this.recordings());
    } else if (!test.unclear) {
      parts.push(element("p", { textContent: "The test ended before your time to answer was over. So it does not count as a no that you have "
        + "not answered." }), ...this.notRefused());
    }
    parts.push(this.problem);
    this.allowYes();
    this.answering.replaceChildren(...parts);
  }

  // The way to "Include me", for whoever still has a yes there that counts.
  toIncludeMe(stillIncluded) {
    if (!stillIncluded) return [];
    return [this.q.element("div", { className: "controls" }, this.q.button("Go to “Include me”", () => this.q.includeMe()))];
  }

  // What happens to the recordings of someone who did not say no.
  notRefused() {
    const { q, test } = this;
    return [...q.paragraphs(notRefusedTexts(test)), ...this.toIncludeMe(!test.include_me_taken_back || test.in_other_series)];
  }

  // Yes and no, alike, none chosen. Without a yes that can still count, only the no is left.
  form(wording, withYes) {
    const { element } = this.q;
    const option = (answer) => {
      const box = element("input", { type: "radio", name: `${this.id}-answer`, value: answer, required: true });
      return { box, label: element("label", {}, box, element("span", { textContent: wording.answers[answer] })) };
    };
    const no = option("no");
    const options = [no];
    if (withYes) {
      const yes = option("yes");
      this.yes = yes.box;
      this.yes.setAttribute("aria-describedby", this.reason.id);
      options.unshift(yes);
    }
    const button = element("button", { type: "submit", textContent: "Send my answer" });
    const form = element("form", {},
      element("fieldset", {}, element("legend", { textContent: "May we publish this model?" }), withYes ? this.reason : "",
        ...options.map(({ label }) => label)),
      element("div", { className: "controls" }, button));
    form.onsubmit = (event) => {
      event.preventDefault();
      const chosen = options.find(({ box }) => box.checked && !box.disabled);
      if (chosen) this.q.once(button, () => this.answer(chosen.box.value));
    };
    return form;
  }

  // After a no: a yes is possible until their time is over, or until the test is closed.
  changeToYes(wording) {
    const { q } = this;
    const button = q.button("Change my answer to yes", () => this.answer("yes"));
    button.setAttribute("aria-describedby", this.reason.id);
    this.yes = button;
    return q.element("details", {}, q.element("summary", { textContent: "I have changed my mind" }),
      q.element("p", { textContent: "You can still say yes until we close this test, or until your time is over. After a no we wait at least 24 hours "
        + "before we close it, unless it ends for another reason. This is what you then say:" }),
      q.element("p", { textContent: wording.answers.yes }), this.reason, q.element("div", { className: "controls" }, button));
  }

  // What happens to the recordings of someone who did not say yes: they choose, and may also choose nothing.
  recordings() {
    const { q, test } = this;
    const { element } = q;
    const remove = q.button("Delete my account, with my recordings and everything else you keep about me. I confirm it on the next page.",
      () => q.app.account("account-delete"));
    const texts = [...q.paragraphs(afterNoTexts(test)), ...this.toIncludeMe(test.in_other_series)];
    if (test.can.keep) {
      const choices = element("div", { className: "choices" }, q.button(this.data.wording.keep, () => this.answer(test.answer, true)), remove);
      choices.setAttribute("role", "group");
      choices.setAttribute("aria-label", "What should happen to your recordings?");
      return [element("h4", { textContent: "What should happen to your recordings?" }),
        ...texts, choices];
    }
    return [element("h4", { textContent: "Your recordings" }),
      ...texts,
      element("div", { className: "choices" }, remove)];
  }

  async answer(answer, keep = null) {
    this.problem.textContent = "";
    const stored = await this.q.send(`/api/model-tests/${encodeURIComponent(this.test.test)}/answer`, { answer, keep }, (text, status) => {
      this.problem.textContent = text;
      if ([404, 409].includes(status)) {
        this.q.setMessage(text, true); // the part that holds the problem is renewed
        this.refresh();
      }
    });
    if (stored) this.answered(stored);
  }

  answered(test) {
    this.changeTo(test);
    this.title.focus();
  }
}
