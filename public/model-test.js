// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The two pages of what comes after step 1 of the consent, and what belongs to them elsewhere:
// - "Model test" (#model-test), step 2: type a sentence, hear the model read it, and say yes or no to that model. While
//   it waits for an answer it is the first page after the sign-in (app.js), and the menu says so.
// - "Next training" (#next-training): the notice before a series of trainings. Nobody has to do anything there; whoever
//   wants to can leave their recordings out. Until it starts there is a box about it on the start page too.
// - "Take back my yes", on the model test page and under My data, for as long as it changes anything.
// - "Use my recordings again", for someone who did not answer in time: there, under My data and on the start page.
//
// The words of the notice, of each question and of each answer come from the site (src/model-test-mails.js), because an
// answer is stored with the wording that belonged to it: this page shows them as they are and adds only what helps to
// use it. They come in the language the page asks for, and an answer says in which language it was given. Yes and no
// always look the same, and none is chosen in advance.
//
// The typed sentence and the audio are in this tab's memory only. leave() drops them when another page is shown.

import { msg, t } from "./lib/i18n.js";

const $ = (id) => document.getElementById(id);
const post = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
// The words the site sends with it are in the language of the page.
const inLanguage = (path) => `${path}?language=${t.language}`;
// After this long the person is told that others may be before them.
const STILL_WAITING_MS = 8 * 1000;
// The states of a test in which a yes still changes something, so that it can be taken back.
const YES_MATTERS = ["open", "stopped", "published"];
// Codes, which are never translated (errorText in app.js gives them as they are).
const NO_ANSWER_FROM_SITE = /^(HTTP \d|Server error)/;

// The sentence as the site counts it (cleanText in src/voice.js).
export const lengthOf = (text) => [...text.normalize("NFC").replace(/\s+/gu, " ").trim()].length;

// ---- What the page says, as whole texts. test: as the site sends it (view in src/model-tests.js). when(time): a time in
// words, in the reader's own time zone ----

// Where the test stands for this person.
export function stateText(test, when) {
  const { state, closes_at: closes, time_over: over, answer } = test;
  if (state === "stopped") return t("This model can no longer be heard, and no yes is needed any more. We will write to you about it.");
  if (state === "not_published") return t("This test is over. This model will not be published.");
  if (state === "published") return t("This test is over. This model was published.");
  if (state === "withdrawn") return t("This test is over. We no longer offer this model.");
  if (!test.can.listen) {
    return t("This model cannot be heard at the moment, because something is wrong with its test. Your computer is fine. Please write to us.");
  }
  // whoever said no before we asked: the e-mail that starts the days does not come any more
  if (!closes && answer && answer !== "yes") return t("You can still change your answer to yes until we close this test.");
  if (!closes) return t("Your days to answer have not started yet. They start when our e-mail about this model has left.");
  if (over) return t("Your time to answer ended on {time}, your local time.", { time: when(closes) });
  if (answer === "yes") {
    return t("Your time to answer ends on {time}, your local time. You can take back your yes at any time, also after that.", { time: when(closes) });
  }
  if (answer) {
    return t("You can still change your answer to yes until {time}, your local time, unless the test ends before for another reason.",
      { time: when(closes) });
  }
  return t("You can answer until {time}, your local time. No answer counts as no.", { time: when(closes) });
}

// What this person answered, and when.
const answeredText = (answer, time) => ({
  yes: t("You said yes to this model on {time}.", { time }),
  no: t("You said no to this model on {time}.", { time }),
  taken_back: t("You took back your yes to this model on {time}.", { time }),
}[answer]);

// The tests that wait for this person's answer, the one that closes soonest first; those whose days have not started
// come last.
export function waitingTests(tests) {
  const closes = (test) => Date.parse(test.closes_at || "9999-12-31");
  return tests.filter((test) => test.state === "open" && test.can.listen && test.can.no && !test.time_over && !test.unclear)
    .sort((a, b) => closes(a) - closes(b));
}

// What is asked of someone for whom these tests wait (waitingTests): one of them at least.
export function askText(waiting, when) {
  const [{ closes_at: closes }] = waiting;
  if (!closes) return t("We need your answer. Your days to answer have not started yet: they start when our e-mail about this model has left.");
  return waiting.length === 1 ? t("We need your answer by {time}, your local time.", { time: when(closes) })
    : t("We need your answer about {count} models. We need the first one by {time}, your local time.", { count: waiting.length, time: when(closes) });
}

const PAUSED = msg("At the moment no training uses your recordings, because you did not answer in time in a model test. You can tell us that we "
  + "can use them again.");

// What happens to the recordings of someone who said no to the model, or did not answer in time: paragraphs. Choosing to
// keep them also ends a pause (pauseOf in src/answers.js).
export function afterNoTexts(test) {
  return [
    test.can.keep ? (test.paused ? t("You can choose now or later. If you keep them for later models, that also tells us that we can use them again.")
      : t("You can choose now or later. If you do not choose, we keep them."))
      : test.unanswered && test.keep ? t("You told us that we can use your recordings again.")
        : test.keep ? t("You chose to keep your recordings for later models.") : t("We keep your recordings."),
    ...(test.paused ? [t("If we repeat the training of this model, we do not use them."), t.of(PAUSED)]
      : [t("If we repeat the training of this model, we do not use them. Another series of trainings may use them: we e-mail you before each "
        + "one, and you can leave them out.")]),
  ];
}

// The same for someone who did not say no: their recordings stay part of the series, unless they left them out of it or a
// newer series ended it.
export function notRefusedTexts(test) {
  if (test.paused) return [t.of(PAUSED)];
  if (test.left_out) {
    return [t("You left your recordings out of the series of trainings of this model, so no training that repeats it uses them. Another series "
      + "may use them: we e-mail you before each one, and you can leave them out.")];
  }
  if (test.replaced) {
    return [t("We do not repeat the training of this model. Another series of trainings may use your recordings: we e-mail you before each one, "
      + "and you can leave them out.")];
  }
  return [t("Nothing changes for your recordings. If we repeat the training of this model, we may use them again without a new notice. We "
    + "then ask you about the new model. If you do not want that, leave them out under “Next training”.")];
}

// The name of the model test in the menu. waiting: whether one waits for an answer (waitingTests).
export const menuLabel = (waiting) => (waiting ? t("Model test (answer needed)") : t("Model test"));

// Where a series of trainings stands for this person. training: as the site sends it (view in src/trainings.js).
export function trainingText(training, when) {
  const time = when(training.starts_at);
  if (training.left_out) {
    return !training.chosen_at ? t("We cannot read the choice that we stored, so your recordings are left out of this series of trainings. "
      + "Please write to us.")
      : training.can.undo ? t("You left your recordings out of the next training. You can undo this until {time}, your local time.", { time })
        : t("You left your recordings out of this series of trainings.");
  }
  if (training.paused) return `${t("A new series of trainings starts on {time}, your local time, at the earliest.", { time })} ${t.of(PAUSED)}`;
  return training.started
    ? t("The trainings of this series could start from {time}, your local time. You can still leave your recordings out: no training of it "
      + "that we prepare after that uses them.", { time })
    : t("The next training starts on {time}, your local time, at the earliest. It may use your recordings. You do not have to do anything.",
      { time });
}

export class Pages {
  // app: the App of app.js. tools: the helpers it lends: {api, apiJson, errorText, element, withLinks, setMessage, date,
  // dateAndTime, SignedOut}.
  constructor(app, tools) {
    this.app = app;
    Object.assign(this, tools);
    this.cards = [];
    this.looks = 0;
    this.looking = null; // what look() found last, or is finding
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

  // Where a problem is said, beside the button it belongs to.
  problemLine() {
    const line = this.element("p", { className: "warning" });
    line.setAttribute("role", "alert");
    return line;
  }

  // Sends an answer or a choice. Returns what the site stored, or null when it did not; the person is told either way.
  async send(path, body, problem) {
    let response;
    try {
      response = await this.api(path, post(body));
    } catch (err) {
      if (err instanceof this.SignedOut) {
        this.setMessage(t("Your sign-in has expired, and this was NOT stored. Sign in and try again."), true);
      } else problem(t("There is no connection to the site, so we do not know whether this was stored. Try again: it counts only once."));
      return null;
    }
    if (!response.ok) {
      const said = await this.errorText(response);
      problem(NO_ANSWER_FROM_SITE.test(said) ? t("This was NOT stored, because something went wrong on our side ({code}). Try again.", { code: said })
        : `${t("This was NOT stored.")} ${said}`, response.status);
      return null;
    }
    this.look();
    this.setMessage(response.status === 201 ? t("This is stored. We e-mail you a receipt.") : t("This was stored already. Nothing has changed."));
    return response.json();
  }

  // ---- the menu and the start page ----

  // Shows the pages in the menu when there is something on them, and says on the start page what is going on. Returns
  // {trainings, tests}: what the site sent, or null for what it did not. If it fails, the page goes on without: the
  // links in our e-mails lead there too, and say what is wrong.
  look() {
    this.looks += 1;
    const mine = this.looks;
    this.looking = Promise.all(["/api/trainings", "/api/model-tests"].map((path) => this.apiJson(inLanguage(path)).catch(() => null)))
      .then(([trainings, tests]) => {
        if (mine === this.looks) this.showWhatIs(trainings, tests);
        return { trainings, tests };
      });
    return this.looking;
  }

  showWhatIs(trainings, tests) {
    const { element } = this;
    const waiting = waitingTests(tests?.tests || []);
    $("nav-model-test").hidden = !tests?.tests.length;
    $("nav-model-test").textContent = menuLabel(waiting.length > 0);
    const mattering = (trainings?.trainings || []).filter((one) => !one.started || one.can.leave);
    $("nav-next-training").hidden = mattering.length === 0;
    const box = (...parts) => element("div", { className: "line" }, ...parts);
    $("waiting").replaceChildren(
      ...(waiting.length ? [box(
        element("p", { textContent: t("A model that learned from your recordings waits for your yes or no.") }),
        element("p", { textContent: askText(waiting, this.dateAndTime) }),
        element("div", { className: "controls" }, this.button(t("Go to the model test"), () => this.modelTest())),
      )] : []),
      ...(tests?.paused ? [box(...this.pausedParts(tests, () => this.afterBox()))] : []),
      // while the recordings are paused, the box above says more than this one could
      ...mattering.filter((one) => !one.started && !tests?.paused).map((one) => box(...this.trainingParts(one, () => this.afterBox(),
        [this.button(t("More about the next training"), () => this.nextTraining())]))),
    );
  }

  // The box with the button that was pressed is drawn anew: the keyboard goes back to the boxes, not to the top.
  async afterBox() {
    await this.looking;
    $("waiting").focus();
  }

  // Called whenever another page is shown: nothing of a sentence stays.
  leave() {
    for (const card of this.cards) card.leave();
    this.cards = [];
    $("model-tests").replaceChildren();
  }

  // ---- the next training ----

  async nextTraining() {
    this.app.leavePage();
    const shown = await this.app.openWhenLoaded("next-training", async () => {
      const [data, tests] = await Promise.all([this.apiJson(inLanguage("/api/trainings")), this.apiJson(inLanguage("/api/model-tests"))]);
      this.showTrainings(data, tests);
    });
    if (shown) $("next-training-title").focus();
  }

  showTrainings({ trainings, wording }, tests) {
    const again = () => this.nextTraining();
    $("trainings").replaceChildren(
      ...(tests.paused ? [this.element("section", { className: "entry" }, ...this.pausedParts(tests, again))] : []),
      ...(trainings.length ? [
        ...this.termsChanged(),
        ...trainings.map((one) => this.element("section", { className: "entry" }, ...this.trainingParts(one, again))),
        this.element("h3", { textContent: t("What you should know") }), ...this.paragraphs(wording.told),
      ] : [this.element("p", { textContent: wording.none }), this.whichAddress()]),
    );
  }

  whichAddress() {
    return this.element("p", { className: "muted", textContent: t("If an e-mail from us brought you here, check that you are signed in with the "
      + "address it was sent to. You are signed in as {email}.", { email: this.app.me.email }) });
  }

  // Whoever still has to accept new terms can leave a series all the same, but no training may use their recordings.
  termsChanged() {
    if (!this.app.needsConsent || !this.app.me.consent) return [];
    return [this.element("p", { className: "warning", textContent: t("The terms have changed since you accepted them. We can use your recordings "
      + "only if you accept the new ones.") }),
    this.element("div", { className: "controls" }, this.button(t("Read the new terms"), () => this.app.askConsent()))];
  }

  // One series: where it stands, and the way out of it or back. done(): called once a choice is stored. more: other
  // buttons beside it.
  trainingParts(training, done, more = []) {
    const problem = this.problemLine();
    const choose = async (choice) => {
      if (choice === "out" && training.started
        && !window.confirm(t("Leave your recordings out of this series of trainings? You cannot undo this, because the trainings could "
          + "start already."))) return;
      problem.textContent = "";
      const { series } = training;
      const stored = await this.send(`/api/trainings/${encodeURIComponent(series)}`, { choice, language: t.language },
        (text) => { problem.textContent = text; });
      if (stored) await this.stored(done);
    };
    return [
      this.element("p", { textContent: trainingText(training, this.dateAndTime) }),
      this.element("div", { className: "controls" },
        ...(training.can.leave ? [this.button(t("Leave me out this time"), () => choose("out"))] : []),
        ...(training.can.undo ? [this.button(t("Use my recordings"), () => choose("in"))] : []),
        ...more),
      problem,
    ];
  }

  // Runs done(), which draws a page or a part of it anew, and keeps the message on the page.
  async stored(done) {
    const { textContent: text } = $("message");
    await done();
    this.setMessage(text);
  }

  // ---- recordings that are paused ----

  // What is paused and why, and the two ways on. data: what /api/model-tests gave. done(): as for trainingParts.
  pausedParts({ paused, wording }, done) {
    const problem = this.problemLine();
    return [
      ...this.paragraphs(wording.paused),
      this.element("div", { className: "controls" },
        this.button(t("Use my recordings again"), async () => {
          problem.textContent = "";
          const path = `/api/model-tests/${encodeURIComponent(paused.test)}/answer`;
          const stored = await this.send(path, { answer: null, keep: true, language: t.language, wording_id: wording.id }, (text) => { problem.textContent = text; });
          if (stored) await this.stored(done);
        }),
        this.button(t("Delete my account"), () => this.app.account("account-delete"))),
      problem,
    ];
  }

  // ---- the model test ----

  // Whether a model test waits for an answer, so that it is the page to open first.
  async comesFirst() {
    const { tests } = await this.looking;
    return waitingTests(tests?.tests || []).length > 0;
  }

  async modelTest() {
    this.app.leavePage();
    const shown = await this.app.openWhenLoaded("model-test", async () => {
      const data = await this.apiJson(inLanguage("/api/model-tests"));
      const first = waitingTests(data.tests);
      const tests = [...first, ...data.tests.filter((test) => !first.includes(test))];
      this.cards = tests.map((test, index) => new Card(this, data, test, index));
      $("model-tests").replaceChildren(...(this.cards.length ? this.cards.map((card) => card.node) : [
        this.element("p", { textContent: t("There is no model for you to hear at the moment. When a model that learned from your "
          + "recordings is ready, we write to you by e-mail.") }), this.whichAddress(),
      ]));
      this.showWayOn();
    });
    if (shown) $("model-test-title").focus();
  }

  // Above the tests: by when we need an answer, and the way past it. Below them, once nothing waits: the way on.
  showWayOn() {
    const waiting = waitingTests(this.cards.map((card) => card.test));
    const terms = this.app.needsConsent;
    const on = (text) => this.element("div", { className: "controls" }, this.button(text, () => this.app.goHome()));
    $("model-test-needed").replaceChildren(...(waiting.length ? [
      this.element("p", {}, this.element("strong", { textContent: askText(waiting, this.dateAndTime) })),
      on(terms ? t("Later: go to the new terms") : t("Later: go to my recordings")),
    ] : []));
    $("model-test-done").replaceChildren(...(this.cards.length && !waiting.length ? [on(terms ? t("Go to the new terms") : t("Go to my recordings"))] : []));
  }

  // The tests as the site sees them now; what the person typed or chose on the page stays.
  async refresh() {
    try {
      const { tests } = await this.apiJson(inLanguage("/api/model-tests"));
      for (const card of this.cards) {
        const now = tests.find((one) => one.test === card.test.test);
        if (now) card.changeTo(now);
      }
    } catch { /* what the site refused is on the page already */ }
  }

  // ---- taking back a yes ----

  // The way back from a yes: what happens then, and the button. done(test): called with the test as it is afterwards.
  takeBack(test, done) {
    const what = test.state === "published"
      ? t("If you take back your yes, we stop offering this model within one month. Audio we published with it stays published, and nobody "
        + "can take back the copies that other people already have.")
      : t("If you take back your yes, we do not publish this model.");
    const problem = this.problemLine();
    return this.element("div", {},
      this.element("p", { textContent: `${what} ${t("You do not have to give a reason or delete your account.")}` }),
      this.element("div", { className: "controls" }, this.button(t("Take back my yes"), async () => {
        if (!window.confirm(`${t("Take back your yes to this model?")} ${what}`)) return;
        problem.textContent = "";
        const stored = await this.send(`/api/model-tests/${encodeURIComponent(test.test)}/answer`,
          { answer: "taken_back", keep: null, language: t.language }, (text) => { problem.textContent = text; });
        if (stored) done({ ...test, ...stored });
      })), problem);
  }

  // Under My data. Without an answer from the site it says how to take back a yes all the same.
  async showMyModels() {
    const place = $("account-models");
    place.replaceChildren();
    $("account-paused").replaceChildren();
    let data;
    try {
      data = await this.apiJson(inLanguage("/api/model-tests"));
    } catch (err) {
      if (err instanceof this.SignedOut) return;
      place.replaceChildren(this.element("p", { className: "warning" }, ...this.withLinks(t("We could not look up whether you said yes to a model. "
        + "Try again later. To take back a yes now, write to us: the [Privacy Notice](privacy.html) says where."))));
      return;
    }
    if (data.paused) {
      $("account-paused").replaceChildren(this.element("h3", { textContent: t("Your recordings are not used at the moment") }),
        ...this.pausedParts(data, async () => {
          await this.showMyModels();
          $("account-title").focus();
        }));
    }
    const mine = data.tests.filter((test) => test.can.take_back && YES_MATTERS.includes(test.state));
    if (!mine.length) return;
    const title = this.element("h3", { textContent: t("Your yes to a model"), tabIndex: -1 });
    place.replaceChildren(title, ...mine.map((test) => {
      const item = this.element("div", {},
        this.element("p", { textContent: !test.answer
          ? t("We cannot read the answer that we stored about a model. If it was a yes, you can take it back here.")
          : test.state === "published"
          ? t("On {time} you said yes to a model, and it was published.", { time: this.dateAndTime(test.answered_at) })
          : t("On {time} you said yes to a model that is not published yet.", { time: this.dateAndTime(test.answered_at) }) }),
        this.takeBack(test, () => {
          item.replaceChildren(this.element("p", {}, t("You took back your yes to this model.")),
            this.element("div", { className: "controls" }, this.button(t("Choose what happens to your recordings"), () => this.modelTest())));
          title.focus();
        }));
      return item;
    }));
  }
}

// One model test on the page. Its parts are renewed one by one, so that what the person typed or chose stays.
class Card {
  constructor(pages, data, test, index) {
    this.pages = pages;
    this.data = data;
    this.test = test;
    this.id = `model-${index}`;
    this.sound = null; // {url, text}: the last sentence that was read
    this.waiting = null; // the AbortController of the sentence under way
    const { element } = pages;
    this.state = element("p", {});
    this.listening = element("div", {});
    this.answering = element("div", {});
    const answered = Boolean(test.answer) || !(test.can.listen || test.can.no);
    this.node = element("section", { className: "entry" },
      element("h3", { textContent: test.asked_at ? t("The model we asked you about on {date}", { date: pages.date(test.asked_at) })
        : t("A model that learned from your recordings") }),
      this.state,
      element("details", { className: "told", open: !answered },
        element("summary", { textContent: t("What you should know before you answer") }), ...pages.paragraphs(data.wording.told),
        element("p", { className: "muted checksum", textContent: t("This model file has the checksum (SHA-256) {checksum}.",
          { checksum: test.model_sha256 }) })),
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

  changeTo(test) {
    this.test = { ...this.test, ...test };
    if (!this.test.can.listen) this.listening.hidden = true;
    this.showState();
    this.showAnswer();
    this.pages.showWayOn();
  }

  showState() {
    this.state.textContent = stateText(this.test, (time) => this.pages.dateAndTime(time));
  }

  // -- hearing it --

  buildListening() {
    const { pages, id } = this;
    const { element } = pages;
    const max = this.data.max_text;
    // No autocomplete and no spelling check: a browser may keep the first and send the second to its maker.
    this.input = element("input", { id: `${id}-text`, autocomplete: "off", spellcheck: false, autocapitalize: "off", lang: "qya", enterKeyHint: "go" });
    this.input.setAttribute("autocorrect", "off");
    this.input.setAttribute("aria-describedby", `${id}-count ${id}-said`);
    const count = element("span", { id: `${id}-count` });
    const recount = () => {
      const length = lengthOf(this.input.value);
      count.textContent = length > max ? t("{length} characters: at most {max} can be read", { length, max })
        : t("{length} of {max} characters", { length, max });
      count.className = length > max ? "warning" : "muted";
    };
    this.input.oninput = recount;
    recount();
    this.said = element("p", { id: `${id}-said` });
    this.said.setAttribute("role", "status");
    const lines = pages.app.lines.filter((line) => lengthOf(line.text) <= max);
    this.again = pages.button(t("Play the last sentence"), () => this.play(), { hidden: true });
    this.hearButton = element("button", { type: "submit", className: "primary", textContent: t("Hear it") });
    const form = element("form", {},
      element("p", {}, element("label", { htmlFor: `${id}-text`, textContent: t("A sentence in Quenya, with at most {max} characters", { max }) }),
        this.input, count),
      element("div", { className: "controls" }, this.hearButton, this.again,
        pages.button(t("Fill in a line of the script"), () => {
          this.input.value = lines[Math.floor(Math.random() * lines.length)].text;
          recount();
          this.input.focus();
        }, { hidden: lines.length === 0 })),
      this.said);
    form.onsubmit = (event) => {
      event.preventDefault();
      pages.once(this.hearButton, () => this.hear());
    };
    this.listening.append(element("h4", { textContent: t("Hear the model") }), form);
    if (["off", "fault", "none"].includes(this.test.voice)) this.say(this.data.voice_not_available, true);
    if (this.test.voice === "starting") this.say(t("The test voice is starting. Try again in a minute or two."), true);
  }

  say(text, warning = false) {
    this.said.textContent = text;
    this.said.className = warning ? "warning" : "";
  }

  async hear() {
    const { pages } = this;
    const text = this.input.value;
    const waiting = new AbortController();
    this.waiting = waiting;
    pages.app.stopAudio();
    pages.setMessage("");
    this.say(t("The model is reading your sentence. Please wait…"));
    const timer = setTimeout(() => this.say(t("Still waiting. The model reads one sentence at a time, and others may be before you. This can take "
      + "up to two minutes.")), STILL_WAITING_MS);
    try {
      const response = await pages.api(`/api/model-tests/${encodeURIComponent(this.test.test)}/read`, { ...post({ text }), signal: waiting.signal });
      if (!response.ok) {
        const said = await pages.errorText(response);
        if (this.waiting !== waiting) return;
        this.say(NO_ANSWER_FROM_SITE.test(said)
          ? t("Something went wrong on our side ({code}), so nothing was played. Try again in a minute.", { code: said }) : said, true);
        if ([404, 409].includes(response.status)) {
          pages.setMessage(said, true); // the form may go now, and its message with it
          await pages.refresh();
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
      if (err instanceof pages.SignedOut) pages.setMessage(t("Your sign-in has expired. Sign in, then type your sentence again."), true);
      else if (this.waiting === waiting) {
        this.say(t("There is no connection to the site, so nothing was played. Your sentence is still here: try again."), true);
      }
    } finally {
      clearTimeout(timer);
      if (this.waiting === waiting) this.waiting = null;
    }
  }

  // Plays the last sentence. A browser may refuse to start a sound by itself when the reading took long: then the
  // person presses the button.
  async play() {
    const { app } = this.pages;
    const { sound } = this;
    if (!sound) return;
    app.stopAudio();
    const { audio } = app;
    audio.src = sound.url;
    audio.onended = () => this.heard();
    try {
      await audio.play();
      if (app.audio === audio) this.say(t("The model reads: “{sentence}”", { sentence: sound.text }));
    } catch (err) {
      if (app.audio !== audio) return;
      this.say(err.name === "NotAllowedError" ? t("Your sentence is ready. Press “Play the last sentence” to hear it.")
        : t("The sentence is here, but your browser could not play it ({reason}).", { reason: err.message }), true);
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
    this.reason.textContent = this.test.can.yes ? t("You have heard the model, so you can say yes.")
      : t("You cannot say yes yet: first listen to one sentence to its end. You can say no without listening.");
  }

  showAnswer() {
    const { pages, test } = this;
    const { element } = pages;
    const { wording } = this.data;
    const { answer, can } = test;
    this.yes = null;
    this.reason = element("p", { id: `${this.id}-reason` });
    this.reason.setAttribute("role", "status");
    this.problem = pages.problemLine();
    this.title = element("h4", { textContent: t("Your answer"), tabIndex: -1 });
    const mayBecomeYes = can.listen && !test.time_over && answer !== "yes";
    const parts = [this.title];
    if (test.unclear) {
      parts.push(element("p", { className: "warning", textContent: t("We cannot read everything that we stored about your part of this test. "
        + "You can say no, or take back a yes, all the same. Please write to us, so that we can look into it.") }));
      if (can.take_back && !answer) parts.push(pages.takeBack(test, (now) => this.answered(now)));
    }
    if (answer) {
      parts.push(element("p", { textContent: test.unanswered ? t("You did not answer in time, which counts as no.")
        : answeredText(answer, pages.dateAndTime(test.answered_at)) }));
      if (can.take_back && YES_MATTERS.includes(test.state)) parts.push(pages.takeBack(test, (now) => this.answered(now)));
      if (answer !== "yes") parts.push(...this.recordings());
      else if (test.state === "not_published") parts.push(...this.notRefused());
      if (mayBecomeYes) parts.push(this.changeToYes(wording));
    } else if (can.no) {
      parts.push(this.form(wording, mayBecomeYes));
    } else if (test.unanswered) {
      parts.push(element("p", { textContent: t("You did not answer in time, which counts as no.") }),
        ...(can.use_again ? this.paused() : this.recordings()));
    } else if (!test.unclear) {
      parts.push(element("p", { textContent: t("The test ended before your time to answer was over. So it does not count as a no that you have "
        + "not answered.") }), ...this.notRefused());
    }
    parts.push(this.problem);
    this.allowYes();
    this.answering.replaceChildren(...parts);
  }

  // What happens to the recordings of someone who did not say no.
  notRefused() {
    const { pages, test } = this;
    return [...pages.paragraphs(notRefusedTexts(test)), ...(test.left_out || test.paused || test.replaced ? [] : [
      pages.element("div", { className: "controls" }, pages.button(t("Go to “Next training”"), () => pages.nextTraining()))])];
  }

  // For someone who did not answer in time: no training uses their recordings until they say so.
  paused() {
    const { pages, test, data } = this;
    return [pages.element("h4", { textContent: t("Your recordings") }), ...pages.pausedParts({ paused: test, wording: data.wording }, async () => {
      await pages.refresh();
      this.title.focus();
    })];
  }

  // Yes and no, alike, none chosen. Without a yes that can still count, only the no is left.
  form(wording, withYes) {
    const { element } = this.pages;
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
    const button = element("button", { type: "submit", textContent: t("Send my answer") });
    const form = element("form", {},
      element("fieldset", {}, element("legend", { textContent: t("May we publish this model?") }), withYes ? this.reason : "",
        ...options.map(({ label }) => label)),
      element("div", { className: "controls" }, button));
    form.onsubmit = (event) => {
      event.preventDefault();
      const chosen = options.find(({ box }) => box.checked && !box.disabled);
      if (chosen) this.pages.once(button, () => this.answer(chosen.box.value));
    };
    return form;
  }

  // After a no: a yes is possible until their time is over (stateText says until when), unless the test ends before.
  changeToYes(wording) {
    const { pages } = this;
    const button = pages.button(t("Change my answer to yes"), () => this.answer("yes"));
    button.setAttribute("aria-describedby", this.reason.id);
    this.yes = button;
    return pages.element("details", {}, pages.element("summary", { textContent: t("I have changed my mind") }),
      pages.element("p", { textContent: t("You can still say yes. This is what you then say:") }),
      pages.element("p", { textContent: wording.answers.yes }), this.reason, pages.element("div", { className: "controls" }, button));
  }

  // What happens to the recordings of someone who said no: they choose, and may also choose nothing.
  recordings() {
    const { pages, test } = this;
    const { element } = pages;
    const remove = pages.button(t("Delete my account, with my recordings and everything else you keep about me. I confirm it on the next page."),
      () => pages.app.account("account-delete"));
    const texts = pages.paragraphs(afterNoTexts(test));
    if (test.can.keep) {
      const choices = element("div", { className: "choices" }, pages.button(this.data.wording.keep, () => this.answer(test.answer, true)), remove);
      choices.setAttribute("role", "group");
      choices.setAttribute("aria-label", t("What should happen to your recordings?"));
      return [element("h4", { textContent: t("What should happen to your recordings?") }),
        ...texts, choices];
    }
    return [element("h4", { textContent: t("Your recordings") }),
      ...texts,
      element("div", { className: "choices" }, remove)];
  }

  async answer(answer, keep = null) {
    this.problem.textContent = "";
    const body = { answer, keep, language: t.language, wording_id: this.data.wording.id };
    const stored = await this.pages.send(`/api/model-tests/${encodeURIComponent(this.test.test)}/answer`, body, (text, status) => {
      this.problem.textContent = text;
      if ([404, 409].includes(status)) {
        this.pages.setMessage(text, true); // the part that holds the problem is renewed
        this.pages.refresh();
      }
    });
    if (!stored) return;
    // the choice to keep the recordings can end a pause, which the other tests on the page show too
    if (keep && this.test.paused) await this.pages.refresh();
    this.answered(stored);
  }

  answered(test) {
    this.changeTo(test);
    this.title.focus();
  }
}
