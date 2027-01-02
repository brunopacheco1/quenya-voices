// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The recording page. Licence first; then the volunteer's recordings (one session of the script each); a
// microphone check before recording; then each recording either line by line or from its summary of all lines.
// Every take is checked and uploaded as soon as it stops. A recording is submitted for review when the
// volunteer chooses, complete or not, and is then locked. A reviewer accepts it or sends named lines back with
// a reason; only those lines open again. Reviewers also see the queue of submissions and the accepted totals.
// What comes after step 1 of the consent (the notice before a training, and the model test) is in model-test.js.
// What volunteers see is in the language they chose (lib/i18n.js, lib/language.js); what only reviewers and admins see is
// in English.

import { TAIL_SECONDS, encodeWav, stripStartup } from "./lib/audio.js";
import { LINKS, firstPage, linkedPage } from "./lib/first-page.js";
import { LANGUAGES, english, msg, t, translator } from "./lib/i18n.js";
import { isChosen, languageToStart, messagesIn, offeredLanguages, showIn } from "./lib/language.js";
import { checkMicrophone, checkTake, codes, hasErrors, peakAndClipped } from "./lib/quality.js";
import { parseScript, sessions } from "./lib/script.js";
import { nextText } from "./lib/targets.js";
import { zip } from "./lib/zip.js";
import { Pages } from "./model-test.js";

const $ = (id) => document.getElementById(id);
const VIEWS = ["loading", "signed-out", "consent", "home", "mic-check", "summary", "studio", "review", "account", "invites",
  "next-training", "model-test"];
const MIC_SENTENCE = "Elen síla lúmenn' omentielvo.";
const CHECK_NAMES = {
  quiet: msg("quiet"), noisy: msg("noisy"), cut_start: msg("start may be cut"), cut_end: msg("end may be cut"),
  long_pause: msg("long pause"), too_short: msg("shorter than expected"), too_slow: msg("longer than expected"),
};

let shows = 0; // how often a page was shown: whoever waits for something can tell that another one was opened
let pages = null; // the Pages of the app, once it runs
let offered = ["en"]; // the languages to choose from
let signedIn = false; // whether the site knows who this is: the language is then kept with their account

function show(id) {
  shows += 1;
  if (id !== "model-test") pages?.leave(); // nothing of a typed sentence stays
  for (const view of VIEWS) $(view).hidden = view !== id;
  if (!["loading", "signed-out"].includes(id)) history.replaceState(null, "", LINKS[id] || location.pathname);
  window.scrollTo(0, 0);
}

// tag: the language of the text; "en" for the screens that are in English only.
function setMessage(text, warning = false, tag = t.tag) {
  $("message").lang = tag;
  $("message").textContent = text || "";
  $("message").className = warning ? "warning" : "";
}

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

// Text with [label](link) markup, as nodes; the links can only point to pages of this site, in the language in use.
function withLinks(text, language = t.language) {
  const nodes = [];
  let last = 0;
  for (const match of text.matchAll(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g)) {
    nodes.push(text.slice(last, match.index), element("a", { href: language === "en" ? match[2] : `${language}/${match[2]}`, target: "_blank", textContent: match[1] }));
    last = match.index + match[0].length;
  }
  nodes.push(text.slice(last));
  return nodes;
}

function safeStorage(action) {
  try {
    return action(window.localStorage);
  } catch {
    return null;
  }
}

class SignedOut extends Error {}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...options });
  } catch {
    throw new Error(t("no connection, or your sign-in has expired: reload the page"));
  }
  if (response.status === 401) {
    showSignIn();
    throw new SignedOut();
  }
  return response;
}

// What the server says is wrong, in the language in use. answer: what it sent (errorOf in lib/i18n.js).
const problemText = ({ error, template, values }, status) => (error ? t.of(template || error, values) : `HTTP ${status}`);

async function errorText(response) {
  return problemText(await response.json().catch(() => null) || {}, response.status);
}

async function apiJson(path, options) {
  const response = await api(path, options);
  if (!response.ok) throw new Error(await errorText(response));
  return response.json();
}

// For the screens in English only.
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function statusText(recording) {
  switch (recording.status) {
    case "draft": return t("Draft");
    case "submitted": return t("Waiting for review (submitted {date})", { date: t.date(recording.submitted_at) });
    case "redo": return t.n("The reviewer asked to redo {count} line", "The reviewer asked to redo {count} lines", recording.redo.length);
    default: return t("Accepted on {date}", { date: t.date(recording.reviewed_at) });
  }
}

// The heading of a recording: its session, and the same status inside a sentence.
function titleText({ session, status, redo, submitted_at: submitted, reviewed_at: reviewed }) {
  // the English heading has always been in small letters, the name of the month too
  const date = (iso) => (t.language === "en" ? t.date(iso).toLowerCase() : t.date(iso));
  switch (status) {
    case "draft": return t("Session {session}: draft", { session });
    case "submitted": return t("Session {session}: waiting for review (submitted {date})", { session, date: date(submitted) });
    case "redo": return t.n("Session {session}: the reviewer asked to redo {count} line",
      "Session {session}: the reviewer asked to redo {count} lines", redo.length, { session });
    default: return t("Session {session}: accepted on {date}", { session, date: date(reviewed) });
  }
}

// How much of a recording is done, and what can happen to it now. months: how long an unused draft is kept.
function countsText(recording, { done, flagged, redone, months }) {
  const total = recording.lines.length;
  const counts = flagged ? t("{done} of {total} lines recorded, {flagged} with warnings.", { done, total, flagged })
    : t("{done} of {total} lines recorded.", { done, total });
  const next = {
    draft: () => t("A draft you do not record in for {months} months is deleted.", { months }),
    redo: () => t("{redone} of the {total} lines sent back are recorded again. Only those lines can change; submit again when they are done.",
      { redone, total: recording.redo.length }),
    submitted: () => t("This submission is locked while it waits for review. To record the session again, start a new recording."),
    accepted: () => t("Thank you! This recording is accepted and locked."),
  }[recording.status];
  return `${counts} ${next()}`;
}

// Lines the volunteer may record now: all of a draft, only the sent-back lines after a review, else none.
function recordableIds(recording) {
  if (recording.status === "draft") return null; // null = all
  return recording.status === "redo" ? new Set(recording.redo) : new Set();
}

// texts: english on the screen of a reviewer.
const describeChecks = (checks, texts = t) => checks.split(" ").filter(Boolean)
  .map((code) => (Object.hasOwn(CHECK_NAMES, code) ? texts.of(CHECK_NAMES[code]) : code)).join(", ");

// The text an admin sends to whoever they invite, in the language chosen for it. Its links open the site in that language.
async function invitationText(language) {
  const t = translator(language, await messagesIn(language));
  const { origin } = location;
  return [
    t("Hello,"),
    "",
    t("I would like to invite you to Quenya Voices, a crowdsourced project: invited volunteers record Quenya, and their "
      + "recordings together train a computer voice."),
    "",
    t("Your recordings are never published. You decide in two steps. Before you record, you agree to training and "
      + "testing. Later, before a model that learned from your recordings is published, we e-mail you: you hear it, "
      + "and say yes or no to that exact model. Without your yes it is not published. You can withdraw at any time."),
    "",
    t("Open {address} and sign in with this e-mail address: you will get a one-time code by e-mail.",
      { address: language === "en" ? `${origin}/` : `${origin}/?lang=${language}` }),
    t("Before you start, please read the Privacy Notice ({privacy}) and the Terms ({terms}).",
      { privacy: `${origin}/${t.page("privacy.html")}`, terms: `${origin}/${t.page("terms.html")}` }),
    "",
    t("Thank you!"),
  ].join("\n");
}

// ---- microphone ----

class Microphone {
  async open() {
    if (this.context) return;
    // No processing: echo cancellation, noise suppression and automatic gain all change the voice.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: 48000, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    try {
      this.context = new AudioContext({ sampleRate: 48000 });
      this.source = this.context.createMediaStreamSource(this.stream);
    } catch {
      // Firefox cannot connect a microphone running at another rate; record at the microphone's own rate.
      this.context?.close();
      this.context = new AudioContext();
      this.source = this.context.createMediaStreamSource(this.stream);
    }
    await this.context.audioWorklet.addModule("recorder-worklet.js");
    this.node = new AudioWorkletNode(this.context, "capture");
    const silent = this.context.createGain();
    silent.gain.value = 0;
    this.source.connect(this.node).connect(silent).connect(this.context.destination);
    this.node.port.onmessage = (event) => {
      if (event.data === "done") {
        this.finish?.();
      } else {
        this.chunks.push(event.data);
        this.onLevel?.(peakAndClipped(event.data).peak);
      }
    };
  }

  // Gives the microphone back, so that the browser's recording sign goes off. open() takes it again when needed.
  // `closes` counts these, so that a microphone check still under way can tell that the volunteer left its page.
  close() {
    this.closes = (this.closes || 0) + 1;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.context?.close();
    this.stream = undefined;
    this.context = undefined;
    this.source = undefined;
    this.node = undefined;
    this.finish?.(); // a stop() that waits for the recorder would wait for ever
    this.onLevel?.(0);
  }

  get sampleRate() { return this.context.sampleRate; }
  get settings() { return this.stream.getAudioTracks()[0]?.getSettings() || {}; }

  async start() {
    try {
      await this.open();
    } catch (err) {
      this.close(); // nothing stays half open, so that the next try starts from the beginning
      throw err;
    }
    await this.context.resume();
    this.chunks = [];
    this.node.port.postMessage("start");
  }

  // Waits `tail` seconds, stops, and returns the take as one Float32Array (what was heard until then, if the
  // microphone was closed meanwhile).
  async stop(tail = TAIL_SECONDS) {
    await new Promise((resolve) => setTimeout(resolve, tail * 1000));
    const { node } = this;
    if (node) {
      await new Promise((resolve) => {
        this.finish = resolve;
        node.port.postMessage("stop");
      });
    }
    const wave = new Float32Array(this.chunks.reduce((n, chunk) => n + chunk.length, 0));
    let offset = 0;
    for (const chunk of this.chunks) {
      wave.set(chunk, offset);
      offset += chunk.length;
    }
    this.onLevel?.(0);
    return stripStartup(wave);
  }
}

// ---- the app ----

class App {
  constructor(me, lines, scriptVersion) {
    this.me = me;
    // which script this page shows (the SHA-256 of script.tsv): sent with every take, see save()
    this.scriptVersion = scriptVersion;
    // Until the current terms are accepted, the menu offers only the terms, My data and Sign out.
    this.needsConsent = !me.consent_current;
    this.lines = lines;
    this.sessions = sessions(lines);
    this.mic = new Microphone();
    this.micChecked = false;
    this.noiseFloor = null;
    this.audio = new Audio();
    this.state = "idle"; // idle | opening | recording | finishing | saving
    this.recording = null; // {id, session, status, takes: Map(line id -> {checks, seconds}), lines}
    this.takeSounds = new Map(); // line id -> Blob of this visit's or a fetched take
    this.pages = new Pages(this, { api, apiJson, errorText, element, withLinks, setMessage, SignedOut,
      date: t.date, dateAndTime: t.dateAndTime });
    pages = this.pages;
    this.bind();
    this.pages.look();
  }

  bind() {
    $("new-recording").onclick = () => this.startRecording(Number($("new-session").value));
    $("summary-home").onclick = () => this.home();
    $("summary-record").onclick = () => this.openStudio(this.firstToRecord());
    $("summary-submit").onclick = () => this.submit();
    $("summary-delete").onclick = () => this.deleteDraft();
    $("review-home").onclick = () => this.home();
    $("review-accept").onclick = () => this.sendReview("accept");
    $("review-redo").onclick = () => this.sendReview("redo");
    $("studio-summary").onclick = () => this.openSummary();
    $("record").onclick = () => this.toggleRecording();
    $("play").onclick = () => this.playTake(this.line.id);
    $("listen").onclick = () => this.listen(this.line.id);
    $("previous").onclick = () => this.move(-1);
    $("next").onclick = () => this.move(1);
    $("recheck").onclick = () => this.micCheck(() => this.openStudio(this.lineIndex));
    $("check-back").onclick = () => {
      this.mic.close();
      this.openSummary();
    };
    $("nav-home").onclick = () => this.state === "idle" && this.goHome();
    $("nav-account").onclick = () => this.state === "idle" && this.account();
    $("nav-next-training").onclick = () => this.state === "idle" && this.pages.nextTraining();
    $("nav-model-test").onclick = () => this.state === "idle" && this.pages.modelTest();
    $("nav-invites").onclick = () => this.state === "idle" && this.invites();
    window.addEventListener("hashchange", () => this.state === "idle" && this.openLink());
    $("nav-signout").onclick = async () => {
      if (this.state !== "idle") return;
      await fetch("/api/auth/signout", { method: "POST", credentials: "same-origin" });
      // without the mark of the page that was open: whoever signs in next starts at the first page
      history.replaceState(null, "", location.pathname);
      location.reload();
    };
    this.showNav();
    $("account-name-form").onsubmit = (event) => this.saveName(event);
    $("account-zip").onclick = () => this.downloadRecordings();
    $("account-delete-form").onsubmit = (event) => this.deleteAccount(event);
    $("invite-form").onsubmit = (event) => this.invite(event);
    $("invite-language").replaceChildren(...languageOptions());
    $("invite-language-choice").hidden = offered.length < 2;
    $("invite-language").onchange = () => this.showInvitation();
    $("invite-copy").onclick = () => navigator.clipboard?.writeText($("invite-text").value)
      .then(() => setMessage("Invitation text copied.", false, "en"), () => $("invite-text").select());
    const autoNext = safeStorage((s) => s.getItem("autoNext"));
    if (autoNext !== null) $("auto-next").checked = autoNext === "1";
    $("auto-next").onchange = () => safeStorage((s) => s.setItem("autoNext", $("auto-next").checked ? "1" : "0"));
    document.addEventListener("keydown", (event) => this.key(event));
    window.addEventListener("beforeunload", (event) => {
      if (this.state !== "idle") event.preventDefault();
    });
    this.mic.onLevel = (level) => {
      for (const id of ["meter-level", "check-meter"]) {
        $(id).style.width = `${Math.min(100, level * 100)}%`;
        $(id).classList.toggle("loud", level >= 0.99);
      }
    };
  }

  showNav() {
    $("nav-home").textContent = this.needsConsent ? t("The terms") : t("Your recordings");
    $("nav-invites").hidden = !this.me.admin || this.needsConsent;
    $("nav").hidden = false;
  }

  // Asks for consent, again when the terms changed. Nobody has to accept anything to download or delete what
  // is kept about them: My data and Sign out stay in the menu.
  askConsent() {
    this.stopAudio();
    setMessage("");
    const { version, language, wording_id: wordingId, intro, statements } = this.me.terms;
    const previous = this.me.consent;
    $("consent-title").textContent = previous ? t("The terms have changed: step 1 of 2")
      : t("Before you record: step 1 of 2");
    $("consent-intro").replaceChildren(...intro.map((text) => element("p", {}, ...withLinks(text, language))));
    // the same language as the page, unless the texts of the page could not be had in it (main)
    for (const id of ["consent-intro", "statements"]) $(id).lang = LANGUAGES[language].tag;
    // one box for each statement, none ticked in advance; every one is needed to record
    const boxes = new Map(statements.map((statement) => [statement.id, element("input", { type: "checkbox", required: true })]));
    $("statements").replaceChildren(...statements.map((statement) => element("label", {},
      boxes.get(statement.id), element("span", {}, ...withLinks(statement.text, language)))));
    $("credit-name").value = previous?.credit_name || "";
    $("consent-error").textContent = "";
    $("consent").onsubmit = async (event) => {
      event.preventDefault();
      const accepted = Object.fromEntries([...boxes].map(([id, box]) => [id, box.checked]));
      const response = await api("/api/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credit_name: $("credit-name").value, accepted, version, language, wording_id: wordingId }), // of the terms shown here
      });
      if (!response.ok) {
        $("consent-error").textContent = await errorText(response);
        return;
      }
      this.me.consent = await response.json();
      this.me.consent_current = true;
      this.needsConsent = false;
      this.showNav();
      showWho(this.me);
      await this.home();
    };
    show("consent");
  }

  // Opens the page that a link in our e-mails names (LINKS), if the address has one. None of them needs the current
  // terms: whoever has not accepted them yet can still answer, withdraw and take back a yes.
  openLink() {
    const page = linkedPage(location.hash);
    return page && this.openPage(page);
  }

  // page: as firstPage names it.
  openPage(page) {
    switch (page) {
      case "account": return this.account();
      case "next-training": return this.pages.nextTraining();
      case "model-test": return this.pages.modelTest();
      case "consent": return this.askConsent();
      default: return this.home();
    }
  }

  leavePage() {
    this.stopAudio();
    this.mic.close();
    this.recording = null;
    setMessage("");
  }

  // Shows a page once load() has fetched what is on it. Returns whether it did: not if another page was opened
  // meanwhile.
  async openWhenLoaded(id, load) {
    show("loading"); // the page before needs this.recording: nothing on it may be used while this loads
    const mine = shows;
    try {
      await load();
    } catch (err) {
      if (mine === shows) $("loading").hidden = true; // the error is shown as a message; the menu tries again
      throw err;
    }
    if (mine !== shows) return false;
    show(id);
    return true;
  }

  // -- recordings list --

  // The start page, or the terms while the current ones are not accepted.
  goHome() {
    return this.needsConsent ? this.askConsent() : this.home();
  }

  async home() {
    this.leavePage();
    await this.openWhenLoaded("home", () => this.loadHome());
  }

  async loadHome() {
    const { recordings } = await apiJson("/api/recordings");
    const body = $("recordings").tBodies[0];
    body.replaceChildren(...recordings.map((recording) => {
      const status = statusText(recording);
      const open = element("button", { type: "button",
        textContent: ["draft", "redo"].includes(recording.status) ? t("Continue") : t("View") });
      open.onclick = () => this.openRecording(recording.id);
      return element("tr", {},
        element("td", { textContent: recording.session }),
        element("td", { textContent: status }),
        element("td", { textContent: t("{done} of {total}", { done: recording.recorded, total: recording.lines }) }),
        element("td", { textContent: t.date(recording.created_at) }),
        element("td", {}, open));
    }));
    $("recordings").hidden = recordings.length === 0;
    $("no-recordings").hidden = recordings.length > 0;
    const notes = { draft: t("draft open"), submitted: t("waiting for review"), redo: t("lines to redo"), accepted: t("accepted") };
    $("new-session").replaceChildren(...this.sessions.map(([session]) => {
      const mine = recordings.filter((r) => r.session === session).map((r) => notes[r.status]);
      return new Option(mine.length ? `${session} (${[...new Set(mine)].join(", ")})` : String(session), session);
    }));
    const next = this.sessions.find(([session]) => !recordings.some((r) => r.session === session));
    if (next) $("new-session").value = next[0];
    await this.showContribution();
    $("reviewer-home").hidden = !this.me.reviewer;
    if (this.me.reviewer) await this.reviewerHome();
  }

  async showContribution() {
    const mine = await apiJson("/api/me/contribution");
    const { all } = mine;
    const parts = [t("Your accepted speech: {minutes} min", { minutes: t.number(mine.accepted_minutes, 1) })];
    if (mine.waiting_minutes) parts.push(t("waiting for review: {minutes} min", { minutes: t.number(mine.waiting_minutes, 1) }));
    if (mine.draft_minutes) parts.push(t("in drafts: {minutes} min", { minutes: t.number(mine.draft_minutes, 1) }));
    const share = all.accepted_minutes
      ? ` ${t("({percent}% of all)", { percent: Math.round((100 * mine.accepted_minutes) / all.accepted_minutes) })}` : "";
    const everyone = t("All volunteers: {minutes} min.", { minutes: t.number(all.accepted_minutes, 1) });
    $("contribution").replaceChildren(
      element("p", { className: "big", textContent: `${parts.join(" · ")}${share}` }),
      element("p", {}, `${everyone} ${nextText(all.targets, all.accepted_minutes)} `,
        element("a", { href: t.page("stats.html"), textContent: t("All goals") })));
  }

  async reviewerHome() {
    const { waiting, accepted } = await apiJson("/api/review");
    const who = (entry) => entry.name || `volunteer ${entry.volunteer.slice(0, 6)}`;
    $("queue").tBodies[0].replaceChildren(...waiting.map((entry) => {
      const open = element("button", { type: "button", textContent: "Review" });
      open.onclick = () => this.openReview(entry.volunteer, entry.id);
      return element("tr", {},
        element("td", { textContent: who(entry) }),
        element("td", { textContent: entry.session }),
        element("td", { textContent: entry.round }),
        element("td", { textContent: `${entry.recorded} of ${entry.lines}` }),
        element("td", { textContent: english.date(entry.submitted_at) }),
        element("td", {}, open));
    }));
    $("queue").hidden = waiting.length === 0;
    $("queue-empty").hidden = waiting.length > 0;
    const minutes = (seconds) => (seconds / 60).toFixed(1);
    const total = accepted.reduce((sum, entry) => sum + entry.seconds, 0);
    $("accepted-total").textContent = `${minutes(total)} minutes of accepted speech from ${plural(accepted.length, "volunteer")}.`;
    $("accepted").tBodies[0].replaceChildren(...accepted.map((entry) => element("tr", {},
      element("td", { textContent: who(entry) }),
      element("td", { textContent: entry.recordings }),
      element("td", { textContent: minutes(entry.seconds) }))));
    $("accepted").hidden = accepted.length === 0;
  }

  async startRecording(session) {
    const recording = await apiJson("/api/recordings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session }),
    });
    await this.openRecording(recording.id);
  }

  async openRecording(id) {
    const recording = await apiJson(`/api/recordings/${id}`);
    this.takeSounds.clear();
    const lines = this.sessions.find(([session]) => session === recording.session)[1];
    const recordable = recordableIds(recording);
    this.recording = {
      ...recording,
      takes: new Map(recording.takes.map((take) => [take.id, take])),
      lines,
      studioLines: recordable ? lines.filter((line) => recordable.has(line.id)) : lines,
    };
    this.openSummary();
  }

  get draft() { return this.recording?.status === "draft"; }
  get open() { return ["draft", "redo"].includes(this.recording?.status); }

  async deleteDraft() {
    const count = this.recording.takes.size;
    const question = count ? t.n("Delete this draft and its {count} take? This cannot be undone.",
      "Delete this draft and its {count} takes? This cannot be undone.", count) : t("Delete this draft? This cannot be undone.");
    if (!window.confirm(question)) return;
    const response = await api(`/api/recordings/${this.recording.id}`, { method: "DELETE" });
    if (!response.ok) return setMessage(await errorText(response), true);
    await this.home();
    setMessage(t("The draft was deleted."));
  }

  // -- summary of all lines --

  openSummary() {
    this.stopAudio();
    const { recording } = this;
    const recorded = recording.lines.filter((line) => recording.takes.has(line.id));
    const flagged = recorded.filter((line) => recording.takes.get(line.id).checks);
    const redone = recording.status === "redo" ? recording.redo.filter((id) => recording.redone.includes(id)).length : 0;
    $("summary-title").textContent = titleText(recording);
    $("summary-counts").textContent = countsText(recording, { done: recorded.length, flagged: flagged.length, redone, months: this.me.draft_months });
    $("summary-record").hidden = !this.open;
    $("summary-record").textContent = recording.status === "redo" ? t("Redo the lines sent back") : t("Record line by line");
    $("summary-submit").hidden = !this.open;
    $("summary-submit").textContent = recording.status === "redo" ? t("Submit again for review") : t("Submit for review");
    $("summary-submit").disabled = recorded.length === 0;
    $("summary-delete").hidden = !this.draft;
    const studioIndex = new Map(recording.studioLines.map((line, index) => [line.id, index]));
    const body = $("lines").tBodies[0];
    body.replaceChildren(...recording.lines.map((line) => {
      const take = recording.takes.get(line.id);
      const review = recording.review?.[line.id];
      const length = take && t("{seconds} s", { seconds: t.number(take.seconds, 1) });
      const state = element("td", {}, !take ? element("span", { className: "muted", textContent: t("not recorded") })
        : take.checks ? element("span", { className: "warning", textContent: `${length} · ${describeChecks(take.checks)}` })
          : element("span", { className: "ok", textContent: `${length} · ${t("ok")}` }));
      if (review?.status === "good") state.append(element("span", { className: "ok note", textContent: t("accepted by the reviewer") }));
      if (review?.status === "redo" && recording.status === "redo") {
        const said = { reason: this.reasonOf(review), note: review.note };
        state.append(element("span", { className: "warning note",
          textContent: recording.redone.includes(line.id) ? t("Redo: {reason}. “{note}” (recorded again)", said) : t("Redo: {reason}. “{note}”", said) }));
      }
      const actions = element("td", { className: "actions" });
      if (take) {
        const play = element("button", { type: "button", textContent: t("Play") });
        play.setAttribute("aria-label", t("Play line {line}", { line: line.id }));
        play.onclick = () => this.playTake(line.id);
        actions.append(play);
      }
      if (studioIndex.has(line.id) && this.open) {
        const record = element("button", { type: "button", textContent: take ? t("Redo") : t("Record") });
        record.setAttribute("aria-label", take ? t("Record again line {line}", { line: line.id })
          : t("Record line {line}", { line: line.id }));
        record.onclick = () => this.openStudio(studioIndex.get(line.id));
        actions.append(record);
      }
      return element("tr", {},
        element("td", { textContent: line.id }),
        element("td", {}, element("span", { lang: "qya", textContent: line.text }),
          line.gloss ? element("span", { className: "muted gloss", lang: "en", textContent: line.gloss }) : ""),
        state,
        actions);
    }));
    show("summary");
  }

  // Why a reviewer sent a line back (REASONS in lib/review.js).
  reasonOf(review) {
    return t.of(this.me.reasons[review.reason] || review.reason);
  }

  async submit() {
    const { recording } = this;
    const warnings = [];
    if (recording.status === "redo") {
      const missing = recording.redo.filter((id) => !recording.redone.includes(id)).length;
      if (missing) {
        warnings.push(t("{missing} of the {total} lines the reviewer sent back are not recorded again yet. The reviewer will hear the old takes.",
          { missing, total: recording.redo.length }));
      }
    } else {
      const missing = recording.lines.length - recording.lines.filter((line) => recording.takes.has(line.id)).length;
      if (missing) {
        warnings.push(t("{missing} of the {total} lines have no recording yet. They will stay missing in this submission: to record them later "
          + "you would start a new recording.", { missing, total: recording.lines.length }));
      }
    }
    const flagged = recording.studioLines.filter((line) => recording.takes.get(line.id)?.checks).length;
    if (flagged) {
      warnings.push(t.n("{count} take with warnings from the automatic checks; the reviewer may send them back.",
        "{count} takes with warnings from the automatic checks; the reviewer may send them back.", flagged));
    }
    const question = [...warnings, t("Submit this recording for review? It is locked while it waits for the review.")].join("\n\n");
    if (!window.confirm(question)) return;
    const response = await api(`/api/recordings/${recording.id}/submit`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ incomplete_ok: true }),
    });
    if (!response.ok) return setMessage(t("Not submitted: {problem}", { problem: await errorText(response) }), true);
    await this.openRecording(recording.id);
    setMessage(t("Thank you! Your recording was submitted for review."));
  }

  // Index in studioLines of the first line still to record (or record again, after a review).
  firstToRecord() {
    const { recording } = this;
    const todo = recording.status === "redo"
      ? (line) => !recording.redone.includes(line.id)
      : (line) => !recording.takes.has(line.id);
    return Math.max(0, recording.studioLines.findIndex(todo));
  }

  // -- microphone check --

  micCheck(then) {
    this.stopAudio();
    $("check-results").replaceChildren();
    $("check-step").textContent = "";
    $("check-continue").hidden = true;
    $("check-start").disabled = false;
    $("check-start").textContent = t("Start the check");
    let phase = "ready";
    $("check-start").onclick = async () => {
      if (phase === "ready") {
        $("check-start").disabled = true;
        $("check-results").replaceChildren();
        $("check-continue").hidden = true;
        // Leaving this page closes the microphone: then the check ends here, quietly.
        const { closes } = this.mic;
        try {
          await this.mic.start();
        } catch (err) {
          $("check-step").textContent = t("The microphone could not be opened ({problem}). Allow microphone access for this site and try again.",
            { problem: err.message });
          $("check-start").disabled = false;
          return;
        }
        if (this.mic.closes !== closes) return this.mic.close(); // left while it was being opened
        $("check-step").textContent = t("Stay quiet… measuring the room.");
        const silence = await this.mic.stop(3);
        if (this.mic.closes !== closes) return;
        await this.mic.start();
        phase = "speaking";
        $("check-step").textContent = t("Now read aloud: {sentence} Then press Stop.", { sentence: MIC_SENTENCE });
        $("check-start").textContent = t("Stop");
        $("check-start").disabled = false;
        this.silence = silence;
      } else if (phase === "speaking") {
        phase = "ready";
        $("check-start").disabled = true;
        const { closes } = this.mic;
        const sentence = await this.mic.stop();
        if (this.mic.closes !== closes) return;
        const result = checkMicrophone(this.silence, sentence, this.mic.sampleRate, { text: MIC_SENTENCE, settings: this.mic.settings });
        this.showCheck(result, then);
      }
    };
    show("mic-check");
  }

  showCheck({ problems, metrics }, then) {
    const items = problems.map((problem) => element("li", { className: problem.level,
      textContent: problem.level === "error" ? t("Problem: {message}", problem) : t("Note: {message}", problem) }));
    if (!problems.length) items.push(element("li", { className: "ok", textContent: t("Everything sounds fine.") }));
    items.push(element("li", { className: "muted",
      textContent: t("Room noise {noise} dB, voice {voice} dB above it.",
        { noise: t.number(metrics.roomDb), voice: Number.isFinite(metrics.snrDb) ? t.number(metrics.snrDb) : "?" }) }));
    $("check-results").replaceChildren(...items);
    $("check-start").textContent = t("Check again");
    $("check-start").disabled = false;
    const go = () => {
      this.micChecked = true;
      this.noiseFloor = 10 ** (metrics.roomDb / 20);
      then();
    };
    if (hasErrors(problems)) {
      $("check-step").textContent = t("Please fix the problem below and check again before recording.");
    } else if (problems.length) {
      $("check-step").textContent = t("You can record, but fixing the notes below will make your recordings better.");
      $("check-continue").hidden = false;
      $("check-continue").onclick = go;
    } else {
      $("check-step").textContent = "";
      go();
    }
  }

  // -- line by line --

  get line() { return this.recording.studioLines[this.lineIndex]; }

  openStudio(index) {
    if (!this.micChecked) return this.micCheck(() => this.openStudio(index));
    this.lineIndex = index;
    setMessage("");
    show("studio");
    this.render();
  }

  render() {
    const { recording, line } = this;
    const lines = recording.studioLines;
    const redo = recording.status === "redo";
    const done = lines.filter((l) => (redo ? recording.redone.includes(l.id) : recording.takes.has(l.id))).length;
    const take = recording.takes.get(line.id);
    $("session-progress").max = lines.length;
    $("session-progress").value = done;
    const counts = { session: recording.session, done, total: lines.length };
    $("session-count").textContent = redo ? t("Session {session}: {done} of the {total} lines sent back recorded again", counts)
      : t("Session {session}: {done} of {total} recorded", counts);
    const position = { number: this.lineIndex + 1, total: lines.length };
    $("line-position").textContent = redo ? t("Sent-back line {number} of {total}", position) : t("Line {number} of {total}", position);
    $("line-id").textContent = line.id;
    $("line-state").textContent = !take ? t("not recorded yet")
      : take.checks ? t("recorded, {checks}", { checks: describeChecks(take.checks) }) : t("recorded");
    $("line-state").className = take ? (take.checks ? "warning" : "ok") : "";
    $("line-text").textContent = line.text;
    $("line-gloss").textContent = line.gloss ? `(${line.gloss})` : "";
    $("line-ipa").textContent = line.ipa ? `[${line.ipa}]` : "";
    const review = redo && recording.review?.[line.id];
    $("line-redo").textContent = review ? t("Reviewer: {reason}. “{note}”", { reason: this.reasonOf(review), note: review.note }) : "";
    const busy = this.state !== "idle";
    $("record").textContent = { opening: t("Opening…"), recording: t("Stop"), finishing: t("Finishing…"), saving: t("Checking…") }[this.state]
      || (take ? t("Record again") : t("Record"));
    $("record").classList.toggle("recording", this.state === "recording");
    $("record").classList.toggle("primary", this.state !== "recording");
    $("record").disabled = busy && this.state !== "recording";
    $("play").disabled = busy || !take;
    $("listen").disabled = busy;
    $("previous").disabled = busy || this.lineIndex === 0;
    $("next").disabled = busy || this.lineIndex === lines.length - 1;
    $("studio-summary").disabled = busy;
    $("recheck").disabled = busy;
  }

  move(step) {
    if (this.state !== "idle") return;
    const index = this.lineIndex + step;
    if (index < 0 || index >= this.recording.studioLines.length) return;
    this.lineIndex = index;
    this.stopAudio();
    setMessage("");
    this.render();
  }

  async toggleRecording() {
    if (this.state === "idle") {
      this.stopAudio();
      this.state = "opening";
      this.render();
      try {
        await this.mic.start();
      } catch (err) {
        this.state = "idle";
        this.render();
        setMessage(t("The microphone could not be opened ({problem}). Allow microphone access for this site and try again.",
          { problem: err.message }), true);
        return;
      }
      this.state = "recording";
      setMessage(t("Recording… read the line, then press Stop (or Space)."));
      this.render();
    } else if (this.state === "recording") {
      this.state = "finishing";
      this.render();
      const wave = await this.mic.stop();
      await this.save(this.line, wave, this.mic.sampleRate);
    }
  }

  async save(line, wave, sampleRate) {
    this.state = "saving";
    this.render();
    const { problems, metrics } = checkTake(wave, sampleRate, { text: line.text, noiseFloor: this.noiseFloor });
    const seconds = t.number(metrics.seconds, 1);
    const done = (text, warning) => {
      this.state = "idle";
      setMessage(text, warning);
      this.render();
    };
    if (hasErrors(problems)) {
      const errors = problems.filter((p) => p.level === "error").map((p) => p.message).join(" ");
      return done(t("Not kept ({seconds} s): {problems}", { seconds, problems: errors }), true);
    }
    const wav = encodeWav(wave, sampleRate);
    let response;
    try {
      response = await api(`/api/recordings/${this.recording.id}/takes/${line.id}`, {
        method: "PUT",
        headers: { "Content-Type": "audio/wav", "X-Take-Checks": codes(problems), "X-Script-Sha256": this.scriptVersion },
        body: wav,
      });
    } catch (err) {
      if (err instanceof SignedOut) {
        this.state = "idle"; // or the browser asks "Leave site?" when the page reloads after the sign-in
        this.mic.close();
        return setMessage(t("Your sign-in has expired and the last take was NOT saved. Sign in, then record it again."), true);
      }
      return done(t("The take was NOT saved ({problem}). Record it again.", { problem: err.message }), true);
    }
    if (!response.ok) {
      const answer = await response.json().catch(() => ({}));
      const problem = problemText(answer, response.status);
      // the site has other lines than this page shows (a new release since it was opened): only a reload helps
      if (answer.reload) return done(t("The take was NOT saved. {problem}", { problem }), true);
      return done(t("The take was NOT saved: {problem} Record it again.", { problem }), true);
    }
    const saved = await response.json();
    this.recording.takes.set(line.id, { id: line.id, checks: saved.checks, seconds: metrics.seconds });
    if (this.recording.status === "redo" && !this.recording.redone.includes(line.id)) this.recording.redone.push(line.id);
    this.takeSounds.set(line.id, new Blob([wav], { type: "audio/wav" }));
    if (problems.length) {
      return done(t("Saved ({seconds} s), but: {problems}", { seconds, problems: problems.map((p) => p.message).join(" ") }), true);
    }
    this.state = "idle";
    if ($("auto-next").checked && line === this.line && this.lineIndex < this.recording.studioLines.length - 1) this.move(1);
    else this.render();
    setMessage(t("Saved {line} ({seconds} s).", { line: line.id, seconds }));
  }

  // -- reviewing --

  async openReview(volunteer, id) {
    this.stopAudio();
    this.mic.close();
    setMessage("");
    const submission = await apiJson(`/api/review/${volunteer}/${id}`);
    const takes = new Map(submission.takes.map((take) => [take.id, take]));
    const lines = this.sessions.find(([session]) => session === submission.session)[1];
    this.reviewing = { volunteer, id, decisions: new Map() };
    $("review-title").textContent = `Session ${submission.session} by ${submission.name || `volunteer ${volunteer.slice(0, 6)}`}`;
    $("review-info").textContent = `Round ${submission.round}, submitted ${english.date(submission.submitted_at)}, `
      + `${takes.size} of ${lines.length} lines recorded.`;
    $("review-error").textContent = "";
    const reasons = Object.entries(this.me.reasons);
    $("review-lines").tBodies[0].replaceChildren(...lines.map((line) => {
      const take = takes.get(line.id);
      const earlier = submission.review?.[line.id]?.status === "good";
      const takeCell = element("td", {});
      if (take) {
        const play = element("button", { type: "button", textContent: "Play" });
        play.setAttribute("aria-label", `Play line ${line.id}`);
        play.onclick = () => this.playFetched(`/api/review/${volunteer}/${id}/takes/${line.id}`);
        takeCell.append(play, element("span", { className: take.checks ? "warning note" : "muted note",
          textContent: `${take.seconds.toFixed(1)} s${take.checks ? ` · ${describeChecks(take.checks, english)}` : ""}` }));
      } else {
        takeCell.append(element("span", { className: "muted", textContent: "not recorded" }));
      }
      const decision = element("td", { className: "decision" });
      if (earlier) {
        decision.append(element("span", { className: "ok", textContent: "accepted in an earlier round" }));
      } else if (take) {
        const name = `decision-${line.id}`;
        const good = element("input", { type: "radio", name, value: "good", checked: true });
        const redo = element("input", { type: "radio", name, value: "redo" });
        const reason = element("select", {}, new Option("Reason…", ""), ...reasons.map(([key, text]) => new Option(text, key)));
        const note = element("textarea", { rows: 2, maxLength: 500, placeholder: "What should change? e.g. stress on the first syllable" });
        reason.setAttribute("aria-label", `Reason to redo line ${line.id}`);
        note.setAttribute("aria-label", `What to change in line ${line.id}`);
        const details = element("div", { hidden: true }, reason, note);
        const update = () => {
          details.hidden = !redo.checked;
          if (redo.checked) this.reviewing.decisions.set(line.id, { reason, note });
          else this.reviewing.decisions.delete(line.id);
          this.updateReviewButtons();
        };
        good.onchange = update;
        redo.onchange = update;
        decision.append(element("label", {}, good, "Good"), element("label", {}, redo, "Redo"), details);
      }
      if (take && submission.status === "submitted" && submission.history?.length) {
        const last = [...submission.history].reverse().find((event) => event.event === "redo_requested");
        if (last?.lines?.includes(line.id)) decision.prepend(element("span", { className: "muted note", textContent: "sent back last round" }));
      }
      return element("tr", {},
        element("td", { textContent: line.id }),
        element("td", {}, element("span", { lang: "qya", textContent: line.text }),
          line.ipa ? element("span", { className: "muted ipa", textContent: `[${line.ipa}]` }) : "",
          line.gloss ? element("span", { className: "muted gloss", textContent: line.gloss }) : ""),
        takeCell,
        decision);
    }));
    this.updateReviewButtons();
    show("review");
  }

  updateReviewButtons() {
    const count = this.reviewing.decisions.size;
    $("review-accept").disabled = count > 0;
    $("review-redo").disabled = count === 0;
    $("review-redo").textContent = count ? `Send ${plural(count, "line")} back for redo` : "Send lines back for redo";
  }

  async sendReview(decision) {
    const redo = {};
    for (const [id, { reason, note }] of this.reviewing.decisions) redo[id] = { reason: reason.value, note: note.value };
    const question = decision === "accept"
      ? "Accept this recording? Its takes then count towards training and testing, as the volunteer agreed."
      : `Send ${plural(Object.keys(redo).length, "line")} back to the volunteer? All other lines are accepted and locked.`;
    if (!window.confirm(question)) return;
    const { volunteer, id } = this.reviewing;
    const response = await api(`/api/review/${volunteer}/${id}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision, redo }),
    });
    if (!response.ok) {
      $("review-error").textContent = await errorText(response);
      return;
    }
    await this.home();
    setMessage(decision === "accept" ? "Recording accepted." : "Lines sent back to the volunteer.", false, "en");
  }

  // -- my data --

  // Works without an accepted consent too: downloading and deleting must not depend on accepting anything. at: the
  // heading to start from (its id), if not the top.
  account(at) {
    this.leavePage();
    const { consent } = this.me;
    $("account-email").textContent = this.me.email;
    $("account-accepted").textContent = !consent ? t("not yet")
      : this.needsConsent ? t("{time} (an earlier version of the terms)", { time: t.dateAndTime(consent.accepted_at) })
        : t.dateAndTime(consent.accepted_at);
    $("account-name-form").hidden = !consent;
    $("account-name").value = consent?.credit_name || "";
    show("account");
    if (at) $(at).focus();
    this.pages.showMyModels();
  }

  async saveName(event) {
    event.preventDefault();
    const response = await api("/api/me/name", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credit_name: $("account-name").value }),
    });
    if (!response.ok) return setMessage(await errorText(response), true);
    this.me.consent = await response.json();
    showWho(this.me);
    setMessage(t("Saved. Credits from now on use this name."));
  }

  async downloadRecordings() {
    $("account-zip").disabled = true;
    try {
      const data = await apiJson("/api/me/export");
      const files = [{ name: "my-data.json", bytes: new TextEncoder().encode(JSON.stringify(data, null, 2)) }];
      const takes = data.recordings.flatMap((recording) => recording.takes.map((take) => ({ recording, take })));
      for (const [index, { recording, take }] of takes.entries()) {
        setMessage(t("Collecting your recordings: take {number} of {total}…", { number: index + 1, total: takes.length }));
        const response = await api(take.url);
        if (!response.ok) throw new Error(await errorText(response));
        files.push({ name: `session-${recording.session}-${recording.id}/${take.id}.wav`, bytes: new Uint8Array(await response.arrayBuffer()) });
      }
      const url = URL.createObjectURL(zip(files));
      const link = element("a", { href: url, download: "quenya-voices-my-recordings.zip" });
      document.body.append(link);
      link.click();
      link.remove();
      // the browser has the file by now: do not keep a second copy of every recording in this tab
      setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
      setMessage(t.n("Downloaded {count} take.", "Downloaded {count} takes.", takes.length));
    } catch (err) {
      if (!(err instanceof SignedOut)) setMessage(t("The download failed: {problem}", { problem: err.message }), true);
    } finally {
      $("account-zip").disabled = false;
    }
  }

  async deleteAccount(event) {
    event.preventDefault();
    // The label in index.html, "Type <b>delete</b> to confirm", names the word: its <b> in a translation must be the same
    // as t("delete"). The English word works in every language, and is what the server wants.
    const typed = $("account-delete-confirm").value.trim().toLowerCase();
    if (![t("delete").toLowerCase(), "delete"].includes(typed)) {
      return setMessage(t("Type {word} in the box to confirm.", { word: t("delete") }), true);
    }
    const response = await api("/api/me", {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: "delete" }),
    });
    if (!response.ok) return setMessage(await errorText(response), true);
    // A fresh page: nothing of the recordings stays in this tab's memory, and the microphone is given back.
    // showSignIn says what happened.
    this.mic.close();
    location.hash = (await response.json().catch(() => ({}))).pending ? "deleting" : "deleted";
    location.reload();
  }

  // -- invitations (admins) --

  async invites() {
    this.stopAudio();
    this.mic.close();
    this.recording = null;
    setMessage("");
    $("invite-error").textContent = "";
    show("invites");
    await this.showInvitation();
    await this.showInvites(() => apiJson("/api/admin/invites"));
  }

  // The invitation text, in the language chosen above it.
  async showInvitation() {
    const language = $("invite-language").value;
    try {
      const text = await invitationText(language);
      if ($("invite-language").value !== language) return; // another one was chosen meanwhile
      $("invite-text").value = text;
      $("invite-text").lang = LANGUAGES[language].tag;
    } catch (err) {
      setMessage(`The text could not be loaded in this language (${err.message}).`, true, "en");
      $("invite-language").value = Object.keys(LANGUAGES).find((one) => LANGUAGES[one].tag === $("invite-text").lang) || "en";
    }
  }

  async showInvites(load) {
    let invites;
    try {
      ({ invites } = await load());
    } catch (err) {
      if (!(err instanceof SignedOut)) $("invite-error").textContent = err.message;
      return;
    }
    $("invite-error").textContent = "";
    $("invite-list").replaceChildren(...invites.map((email) => {
      const remove = element("button", { type: "button", textContent: "End" });
      remove.setAttribute("aria-label", `End the invitation of ${email}`);
      const item = element("li", {}, element("span", { textContent: email }), remove);
      remove.onclick = () => window.confirm(`End the invitation of ${email}? They can no longer sign in.`)
        && this.endInvitation(email, item);
      return item;
    }));
  }

  // Ends an invitation. If that person has accepted the terms, the server asks what happens to their data, and
  // the choice is offered in place of the list entry: erase it, or keep it. They are told by e-mail either way.
  async endInvitation(email, item, data) {
    const response = await api("/api/admin/invites", {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, data }),
    });
    const answer = await response.json().catch(() => ({}));
    if (response.status === 409 && answer.has_data) {
      const choose = (label, choice) => {
        const button = element("button", { type: "button", textContent: label });
        button.onclick = () => this.endInvitation(email, item, choice);
        return button;
      };
      const cancel = element("button", { type: "button", textContent: "Cancel" });
      cancel.onclick = () => this.invites();
      item.replaceChildren(element("span", { textContent: `${email} has accepted the terms. Their consent and recordings:` }),
        choose("Erase them (they get a receipt)", "erase"), choose("Keep them (they are told how to ask)", "keep"), cancel);
      return;
    }
    if (!response.ok) {
      $("invite-error").textContent = answer.error || `HTTP ${response.status}`;
      return;
    }
    await this.showInvites(async () => answer);
    setMessage(answer.erased
      ? `${email} was erased, and a receipt was e-mailed to them.${answer.pending ? " The storage did not answer for part of it: the site tries again every day until it is finished." : ""}`
      : `The invitation of ${email} was ended.`, false, "en");
  }

  async invite(event) {
    event.preventDefault();
    const email = $("invite-email").value;
    await this.showInvites(() => apiJson("/api/admin/invites", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    }));
    if (!$("invite-error").textContent) {
      $("invite-email").value = "";
      setMessage(`${email} can now sign in. Send them the invitation text.`, false, "en");
    }
  }

  // -- playing --

  stopAudio() {
    this.audio.pause();
    this.audio = new Audio(); // a new one, so that play() sees that it was stopped
  }

  // Plays the sound (a Blob) that load() gives. Nothing is played if, meanwhile, a recording was started, the page
  // was left or something else was played: each of them calls stopAudio().
  async play(load) {
    this.stopAudio();
    const { audio } = this;
    const sound = await load();
    if (!sound || this.audio !== audio) return;
    if (this.soundUrl) URL.revokeObjectURL(this.soundUrl);
    this.soundUrl = URL.createObjectURL(sound);
    audio.src = this.soundUrl;
    try {
      await audio.play();
    } catch (err) {
      if (this.audio === audio) setMessage(t("Could not play the audio ({problem}).", { problem: err.message }), true);
    }
  }

  playTake(id) {
    return this.play(async () => {
      if (!this.takeSounds.has(id)) {
        const response = await api(`/api/recordings/${this.recording.id}/takes/${id}`);
        if (!response.ok) return setMessage(await errorText(response), true);
        this.takeSounds.set(id, await response.blob());
      }
      return this.takeSounds.get(id);
    });
  }

  // Plays audio the server does not let the browser keep (no-store): it is dropped when the next one is played.
  playFetched(path, hint = "") {
    return this.play(async () => {
      const response = await api(path);
      return response.ok ? response.blob() : setMessage([await errorText(response), hint].filter(Boolean).join(" "), !hint);
    });
  }

  async listen(id) {
    await this.playFetched(`/api/reference/${id}`, t('Follow the pronunciation notes under "How to read".'));
  }

  key(event) {
    if ($("studio").hidden) return;
    if (event.target.closest("input, select, textarea") || event.ctrlKey || event.metaKey || event.altKey) return;
    const actions = {
      " ": () => !event.repeat && !$("record").disabled && this.toggleRecording(),
      p: () => !$("play").disabled && this.playTake(this.line.id),
      l: () => !$("listen").disabled && this.listen(this.line.id),
      ArrowLeft: () => this.move(-1),
      ArrowRight: () => this.move(1),
    };
    const action = actions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
    if (action) {
      event.preventDefault();
      action();
    }
  }
}

// ---- sign-in ----

// What the signed-out page says now. deleted: "deleted" or "deleting", after "Delete my account"; sentTo: the address a
// code was sent to; problem: why the site could not load.
const signedOut = { deleted: null, sentTo: null, problem: null };

// Writes it, in the language in use: also when the language changes there, so that a sign-in that has begun is not lost.
function drawSignedOut() {
  const { deleted, sentTo, problem } = signedOut;
  $("signed-out-title").textContent = deleted ? t("Your account was deleted") : t("Please sign in");
  $("signed-out-about").hidden = Boolean(deleted);
  $("signed-out-text").textContent = problem ? t("The site could not load ({problem}). Please try again later.", { problem })
    : deleted === "deleting" ? t("Your account is deleted: your consent and your sign-ins have ended. Our storage did not answer for part of it: "
      + "the site tries again every day until the rest is deleted. The receipt we e-mailed you says where it stands, and what is still kept. "
      + "Thank you for your time.")
      : deleted ? t("Your account and your recordings were deleted. The receipt we e-mailed you says what is still kept, and why. Thank you "
        + "for your time.")
        : t("This site is open to invited volunteers. Sign in with the e-mail address your invitation was sent to: we e-mail you a one-time code.");
  $("signin-sent").textContent = sentTo ? t("If {email} is invited, an 8-digit code is on its way to it. It works for 15 minutes. At most 3 codes "
    + "are sent an hour and 10 a day: if none arrives, check your spam folder or wait an hour.", { email: sentTo }) : "";
}

// The sign-in form: an e-mail address, then the one-time code e-mailed to it. Shown at the start to whoever is not signed
// in, and by api() when the sign-in has expired.
function showSignIn() {
  signedIn = false;
  $("nav").hidden = true;
  $("who").textContent = "";
  const post = (path, body) => fetch(path, {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const failed = async (response) => {
    $("signin-error").textContent = response.ok ? "" : await errorText(response);
    return !response.ok;
  };
  $("signin-email").onsubmit = async (event) => {
    event.preventDefault();
    const email = $("signin-address").value.trim();
    if (await failed(await post("/api/auth/start", { email, language: t.language }))) return;
    signedOut.sentTo = email;
    drawSignedOut();
    $("signin-email").hidden = true;
    $("signin-code").hidden = false;
    $("signin-number").value = "";
    $("signin-number").focus();
  };
  $("signin-code").onsubmit = async (event) => {
    event.preventDefault();
    const response = await post("/api/auth/verify",
      { email: $("signin-address").value.trim(), code: $("signin-number").value, language: t.language, chosen: isChosen() });
    if (!(await failed(response))) location.reload();
  };
  $("signin-again").onclick = () => {
    $("signin-code").hidden = true;
    $("signin-email").hidden = false;
    $("signin-error").textContent = "";
  };
  // after "Delete my account" (deleteAccount reloads the page with this mark)
  if (location.hash === "#deleted" || location.hash === "#deleting") {
    signedOut.deleted = location.hash.slice(1);
    $("signin-email").hidden = true;
    history.replaceState(null, "", location.pathname);
  }
  drawSignedOut();
  show("signed-out");
}

// ---- the language ----

const languageOptions = () => offered.map((one) => element("option", { value: one, lang: LANGUAGES[one].tag, textContent: LANGUAGES[one].name }));

// The language switch in the header: only there if there is a choice.
function showLanguages() {
  $("language").replaceChildren(...languageOptions());
  $("language").value = t.language;
  $("language-choice").hidden = offered.length < 2;
  let changing = Promise.resolve(); // one change after the other: the arrow keys can choose several quickly
  $("language").onchange = () => { changing = changing.then(changeLanguage); };
}

// Puts the page into the language that is chosen in the header. Signed out, at once. Signed in, it is kept with the
// account, and the page loads again; not while a take is being recorded or saved. If it fails, the old one stays chosen.
async function changeLanguage() {
  const language = $("language").value;
  if (language === t.language) return;
  const failed = () => t("The language could not be changed. Please try again.");
  if (!signedIn) {
    const changed = await showIn(language, { chosen: true });
    if (changed) drawSignedOut();
    $("signin-error").textContent = changed ? "" : failed();
  } else if (!pages || pages.app.state === "idle") {
    try {
      // first whether its texts can be had: or the page would come back in the old language, and the e-mails in the new one
      if (!await messagesIn(language).catch(() => null)) throw new Error(failed());
      const response = await api("/api/me/language", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ language }),
      });
      if (response.ok) return location.reload();
      setMessage(await errorText(response), true);
    } catch (err) {
      if (!(err instanceof SignedOut)) setMessage(err.message, true);
    }
  }
  $("language").value = t.language;
}

// ---- who is signed in ----

function showWho(me) {
  const name = me.consent?.credit_name;
  $("who").textContent = [t("Signed in as {email}", { email: me.email }), ...(name ? [t("credited as {name}", { name })] : [])].join(" · ");
}

// ---- start ----

window.addEventListener("unhandledrejection", (event) => {
  if (!(event.reason instanceof SignedOut)) setMessage(t("Something went wrong: {problem}", { problem: event.reason?.message || event.reason }), true);
});

// The language comes first: nothing is said before. ?lang= in the address has done its work then.
async function startLanguage() {
  const found = await offeredLanguages();
  if (!found) return; // in English for now: a reload may find the list, and what this tab keeps stays
  offered = found;
  await showIn(languageToStart(offered));
  const address = new URL(location.href);
  if (!address.searchParams.has("lang")) return;
  address.searchParams.delete("lang");
  history.replaceState(null, "", `${address.pathname}${address.search}${address.hash}`);
}

async function main() {
  await startLanguage();
  try {
    const me = await apiJson(`/api/me?language=${t.language}`);
    signedIn = true;
    // The terms come in the language kept with the account, if it has one that is offered, else in the one asked for: the
    // page follows them. If its texts cannot be had, it stays as it is.
    if (me.terms.language !== t.language || isChosen()) await showIn(me.terms.language, { chosen: false }); // the account has it now
    show("loading");
    // The script is loaded once. Its checksum goes with every take, so that the site can tell a page that
    // still shows the lines of an earlier release.
    const script = await (await fetch("script.tsv")).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", script));
    const lines = parseScript(new TextDecoder().decode(script));
    const app = new App(me, lines, [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""));
    showWho(me);
    await app.openPage(await firstPage(location.hash, { waiting: () => app.pages.comesFirst(), needsConsent: app.needsConsent }));
  } catch (err) {
    if (err instanceof SignedOut) return;
    signedOut.problem = err.message;
    $("signin-email").hidden = true;
    drawSignedOut();
    show("signed-out");
  } finally {
    showLanguages();
  }
}

main();
