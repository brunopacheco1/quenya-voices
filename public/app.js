// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The recording page. Licence first; then the volunteer's recordings (one session of the script each); a
// microphone check before recording; then each recording either line by line or from its summary of all lines.
// Every take is checked and uploaded as soon as it stops. A recording is submitted for review when the
// volunteer chooses, complete or not, and is then locked. A reviewer accepts it or sends named lines back with
// a reason; only those lines open again. Reviewers also see the queue of submissions and the accepted totals.
// What comes after step 1 of the consent (the notice before a training, and the model test) is in model-test.js.

import { TAIL_SECONDS, encodeWav, stripStartup } from "./lib/audio.js";
import { LINKS, firstPage, linkedPage } from "./lib/first-page.js";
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
  quiet: "quiet", noisy: "noisy", cut_start: "start may be cut", cut_end: "end may be cut",
  long_pause: "long pause", too_short: "shorter than expected", too_slow: "longer than expected",
};

let shows = 0; // how often a page was shown: whoever waits for something can tell that another one was opened
let pages = null; // the Pages of the app, once it runs

function show(id) {
  shows += 1;
  if (id !== "model-test") pages?.leave(); // nothing of a typed sentence stays
  for (const view of VIEWS) $(view).hidden = view !== id;
  if (!["loading", "signed-out"].includes(id)) history.replaceState(null, "", LINKS[id] || location.pathname);
  window.scrollTo(0, 0);
}

function setMessage(text, warning = false) {
  $("message").textContent = text || "";
  $("message").className = warning ? "warning" : "";
}

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

// Text with [label](link) markup, as nodes; the links can only point to pages of this site.
function withLinks(text) {
  const nodes = [];
  let last = 0;
  for (const match of text.matchAll(/\[([^\]]+)\]\(([a-z-]+\.html)\)/g)) {
    nodes.push(text.slice(last, match.index), element("a", { href: match[2], target: "_blank", textContent: match[1] }));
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
    throw new Error("no connection, or your sign-in has expired: reload the page");
  }
  if (response.status === 401) {
    showSignIn();
    throw new SignedOut();
  }
  return response;
}

async function errorText(response) {
  try {
    return (await response.json()).error || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

async function apiJson(path, options) {
  const response = await api(path, options);
  if (!response.ok) throw new Error(await errorText(response));
  return response.json();
}

// Dates as British English writes them, in the visitor's own time zone: "8 December 2026".
const date = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
const dateAndTime = (iso) => new Date(iso).toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short" });
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function statusText(recording) {
  return {
    draft: "Draft",
    submitted: `Waiting for review (submitted ${date(recording.submitted_at)})`,
    redo: `The reviewer asked to redo ${plural(recording.redo.length, "line")}`,
    accepted: `Accepted on ${date(recording.reviewed_at)}`,
  }[recording.status];
}

// Lines the volunteer may record now: all of a draft, only the sent-back lines after a review, else none.
function recordableIds(recording) {
  if (recording.status === "draft") return null; // null = all
  return recording.status === "redo" ? new Set(recording.redo) : new Set();
}

const describeChecks = (checks) => checks.split(" ").filter(Boolean).map((code) => CHECK_NAMES[code] || code).join(", ");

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
    this.pages = new Pages(this, { api, apiJson, errorText, element, withLinks, setMessage, date, dateAndTime, SignedOut });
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
    $("invite-copy").onclick = () => navigator.clipboard?.writeText($("invite-text").value)
      .then(() => setMessage("Invitation text copied."), () => $("invite-text").select());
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
    $("nav-home").textContent = this.needsConsent ? "The terms" : "Your recordings";
    $("nav-invites").hidden = !this.me.admin || this.needsConsent;
    $("nav").hidden = false;
  }

  // Asks for consent, again when the terms changed. Nobody has to accept anything to download or delete what
  // is kept about them: My data and Sign out stay in the menu.
  askConsent() {
    this.stopAudio();
    setMessage("");
    const { intro, statements } = this.me.terms;
    const previous = this.me.consent;
    $("consent-title").textContent = previous ? "The terms have changed: step 1 of 2" : "Before you record: step 1 of 2";
    $("consent-intro").replaceChildren(...intro.map((text) => element("p", {}, ...withLinks(text))));
    // one box for each statement, none ticked in advance; every one is needed to record
    const boxes = new Map(statements.map((statement) => [statement.id, element("input", { type: "checkbox", required: true })]));
    $("statements").replaceChildren(...statements.map((statement) => element("label", {},
      boxes.get(statement.id), element("span", {}, ...withLinks(statement.text)))));
    $("credit-name").value = previous?.credit_name || "";
    $("consent-error").textContent = "";
    $("consent").onsubmit = async (event) => {
      event.preventDefault();
      const accepted = Object.fromEntries([...boxes].map(([id, box]) => [id, box.checked]));
      const response = await api("/api/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credit_name: $("credit-name").value, accepted }),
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
      const open = element("button", { type: "button", textContent: ["draft", "redo"].includes(recording.status) ? "Continue" : "View" });
      open.onclick = () => this.openRecording(recording.id);
      return element("tr", {},
        element("td", { textContent: recording.session }),
        element("td", { textContent: status }),
        element("td", { textContent: `${recording.recorded} of ${recording.lines}` }),
        element("td", { textContent: date(recording.created_at) }),
        element("td", {}, open));
    }));
    $("recordings").hidden = recordings.length === 0;
    $("no-recordings").hidden = recordings.length > 0;
    const notes = { draft: "draft open", submitted: "waiting for review", redo: "lines to redo", accepted: "accepted" };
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
    const minutes = (value) => `${value.toFixed(1)} min`;
    const parts = [`Your accepted speech: ${minutes(mine.accepted_minutes)}`];
    if (mine.waiting_minutes) parts.push(`waiting for review: ${minutes(mine.waiting_minutes)}`);
    if (mine.draft_minutes) parts.push(`in drafts: ${minutes(mine.draft_minutes)}`);
    const share = all.accepted_minutes ? ` (${Math.round((100 * mine.accepted_minutes) / all.accepted_minutes)}% of all)` : "";
    $("contribution").replaceChildren(
      element("p", { className: "big", textContent: `${parts.join(" · ")}${share}` }),
      element("p", {}, `All volunteers: ${minutes(all.accepted_minutes)}. ${nextText(all.targets, all.accepted_minutes)} `,
        element("a", { href: "stats.html", textContent: "All goals" })));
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
        element("td", { textContent: date(entry.submitted_at) }),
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
    if (!window.confirm(`Delete this draft${count ? ` and its ${plural(count, "take")}` : ""}? This cannot be undone.`)) return;
    const response = await api(`/api/recordings/${this.recording.id}`, { method: "DELETE" });
    if (!response.ok) return setMessage(await errorText(response), true);
    await this.home();
    setMessage("The draft was deleted.");
  }

  // -- summary of all lines --

  openSummary() {
    this.stopAudio();
    const { recording } = this;
    const recorded = recording.lines.filter((line) => recording.takes.has(line.id));
    const flagged = recorded.filter((line) => recording.takes.get(line.id).checks);
    const redone = recording.status === "redo" ? recording.redo.filter((id) => recording.redone.includes(id)).length : 0;
    $("summary-title").textContent = `Session ${recording.session}: ${statusText(recording).toLowerCase()}`;
    $("summary-counts").textContent = `${recorded.length} of ${recording.lines.length} lines recorded`
      + (flagged.length ? `, ${flagged.length} with warnings.` : ".")
      + {
        draft: ` A draft you do not record in for ${this.me.draft_months} months is deleted.`,
        redo: ` ${redone} of the ${recording.redo.length} lines sent back are recorded again. Only those lines can change; submit again when they are done.`,
        submitted: " This submission is locked while it waits for review. To record the session again, start a new recording.",
        accepted: " Thank you! This recording is accepted and locked.",
      }[recording.status];
    $("summary-record").hidden = !this.open;
    $("summary-record").textContent = recording.status === "redo" ? "Redo the lines sent back" : "Record line by line";
    $("summary-submit").hidden = !this.open;
    $("summary-submit").textContent = recording.status === "redo" ? "Submit again for review" : "Submit for review";
    $("summary-submit").disabled = recorded.length === 0;
    $("summary-delete").hidden = !this.draft;
    const studioIndex = new Map(recording.studioLines.map((line, index) => [line.id, index]));
    const body = $("lines").tBodies[0];
    body.replaceChildren(...recording.lines.map((line) => {
      const take = recording.takes.get(line.id);
      const review = recording.review?.[line.id];
      const state = element("td", {}, !take ? element("span", { className: "muted", textContent: "not recorded" })
        : take.checks ? element("span", { className: "warning", textContent: `${take.seconds.toFixed(1)} s · ${describeChecks(take.checks)}` })
          : element("span", { className: "ok", textContent: `${take.seconds.toFixed(1)} s · ok` }));
      if (review?.status === "good") state.append(element("span", { className: "ok note", textContent: "accepted by the reviewer" }));
      if (review?.status === "redo" && recording.status === "redo") {
        state.append(element("span", { className: "warning note",
          textContent: `Redo: ${this.me.reasons[review.reason]}. “${review.note}”${recording.redone.includes(line.id) ? " (recorded again)" : ""}` }));
      }
      const actions = element("td", { className: "actions" });
      if (take) {
        const play = element("button", { type: "button", textContent: "Play" });
        play.setAttribute("aria-label", `Play line ${line.id}`);
        play.onclick = () => this.playTake(line.id);
        actions.append(play);
      }
      if (studioIndex.has(line.id) && this.open) {
        const record = element("button", { type: "button", textContent: take ? "Redo" : "Record" });
        record.setAttribute("aria-label", `${take ? "Record again" : "Record"} line ${line.id}`);
        record.onclick = () => this.openStudio(studioIndex.get(line.id));
        actions.append(record);
      }
      return element("tr", {},
        element("td", { textContent: line.id }),
        element("td", {}, element("span", { lang: "qya", textContent: line.text }),
          line.gloss ? element("span", { className: "muted gloss", textContent: line.gloss }) : ""),
        state,
        actions);
    }));
    show("summary");
  }

  async submit() {
    const { recording } = this;
    const warnings = [];
    if (recording.status === "redo") {
      const missing = recording.redo.filter((id) => !recording.redone.includes(id)).length;
      if (missing) warnings.push(`${missing} of the ${recording.redo.length} lines the reviewer sent back are not recorded again yet. The reviewer will hear the old takes.`);
    } else {
      const missing = recording.lines.length - recording.lines.filter((line) => recording.takes.has(line.id)).length;
      if (missing) warnings.push(`${missing} of the ${recording.lines.length} lines have no recording yet. They will stay missing in this submission: to record them later you would start a new recording.`);
    }
    const flagged = recording.studioLines.filter((line) => recording.takes.get(line.id)?.checks).length;
    if (flagged) warnings.push(`${plural(flagged, "take")} with warnings from the automatic checks; the reviewer may send them back.`);
    const question = [...warnings, "Submit this recording for review? It is locked while it waits for the review."].join("\n\n");
    if (!window.confirm(question)) return;
    const response = await api(`/api/recordings/${recording.id}/submit`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ incomplete_ok: true }),
    });
    if (!response.ok) return setMessage(`Not submitted: ${await errorText(response)}`, true);
    await this.openRecording(recording.id);
    setMessage("Thank you! Your recording was submitted for review.");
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
    $("check-start").textContent = "Start the check";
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
          $("check-step").textContent = `The microphone could not be opened (${err.message}). Allow microphone access for this site and try again.`;
          $("check-start").disabled = false;
          return;
        }
        if (this.mic.closes !== closes) return this.mic.close(); // left while it was being opened
        $("check-step").textContent = "Stay quiet… measuring the room.";
        const silence = await this.mic.stop(3);
        if (this.mic.closes !== closes) return;
        await this.mic.start();
        phase = "speaking";
        $("check-step").textContent = `Now read aloud: ${MIC_SENTENCE} Then press Stop.`;
        $("check-start").textContent = "Stop";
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
      textContent: `${problem.level === "error" ? "Problem" : "Note"}: ${problem.message}` }));
    if (!problems.length) items.push(element("li", { className: "ok", textContent: "Everything sounds fine." }));
    items.push(element("li", { className: "muted",
      textContent: `Room noise ${metrics.roomDb.toFixed(0)} dB, voice ${Number.isFinite(metrics.snrDb) ? metrics.snrDb.toFixed(0) : "?"} dB above it.` }));
    $("check-results").replaceChildren(...items);
    $("check-start").textContent = "Check again";
    $("check-start").disabled = false;
    const go = () => {
      this.micChecked = true;
      this.noiseFloor = 10 ** (metrics.roomDb / 20);
      then();
    };
    if (hasErrors(problems)) {
      $("check-step").textContent = "Please fix the problem below and check again before recording.";
    } else if (problems.length) {
      $("check-step").textContent = "You can record, but fixing the notes below will make your recordings better.";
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
    $("session-count").textContent = redo
      ? `Session ${recording.session}: ${done} of the ${lines.length} lines sent back recorded again`
      : `Session ${recording.session}: ${done} of ${lines.length} recorded`;
    $("line-position").textContent = `${redo ? "Sent-back line" : "Line"} ${this.lineIndex + 1} of ${lines.length}`;
    $("line-id").textContent = line.id;
    $("line-state").textContent = !take ? "not recorded yet" : take.checks ? `recorded, ${describeChecks(take.checks)}` : "recorded";
    $("line-state").className = take ? (take.checks ? "warning" : "ok") : "";
    $("line-text").textContent = line.text;
    $("line-gloss").textContent = line.gloss ? `(${line.gloss})` : "";
    $("line-ipa").textContent = line.ipa ? `[${line.ipa}]` : "";
    const review = redo && recording.review?.[line.id];
    $("line-redo").textContent = review ? `Reviewer: ${this.me.reasons[review.reason]}. “${review.note}”` : "";
    const busy = this.state !== "idle";
    $("record").textContent = { opening: "Opening…", recording: "Stop", finishing: "Finishing…", saving: "Checking…" }[this.state]
      || (take ? "Record again" : "Record");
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
        setMessage(`The microphone could not be opened (${err.message}). Allow microphone access for this site and try again.`, true);
        return;
      }
      this.state = "recording";
      setMessage("Recording… read the line, then press Stop (or Space).");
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
    const seconds = metrics.seconds.toFixed(1);
    const done = (text, warning) => {
      this.state = "idle";
      setMessage(text, warning);
      this.render();
    };
    if (hasErrors(problems)) {
      return done(`Not kept (${seconds} s): ${problems.filter((p) => p.level === "error").map((p) => p.message).join(" ")}`, true);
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
        return setMessage("Your sign-in has expired and the last take was NOT saved. Sign in, then record it again.", true);
      }
      return done(`The take was NOT saved (${err.message}). Record it again.`, true);
    }
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      // the site has other lines than this page shows (a new release since it was opened): only a reload helps
      if (problem.reload) return done(`The take was NOT saved. ${problem.error}`, true);
      return done(`The take was NOT saved: ${problem.error || `HTTP ${response.status}`} Record it again.`, true);
    }
    const saved = await response.json();
    this.recording.takes.set(line.id, { id: line.id, checks: saved.checks, seconds: metrics.seconds });
    if (this.recording.status === "redo" && !this.recording.redone.includes(line.id)) this.recording.redone.push(line.id);
    this.takeSounds.set(line.id, new Blob([wav], { type: "audio/wav" }));
    if (problems.length) {
      return done(`Saved (${seconds} s), but: ${problems.map((p) => p.message).join(" ")}`, true);
    }
    this.state = "idle";
    if ($("auto-next").checked && line === this.line && this.lineIndex < this.recording.studioLines.length - 1) this.move(1);
    else this.render();
    setMessage(`Saved ${line.id} (${seconds} s).`);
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
    $("review-info").textContent = `Round ${submission.round}, submitted ${date(submission.submitted_at)}, `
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
          textContent: `${take.seconds.toFixed(1)} s${take.checks ? ` · ${describeChecks(take.checks)}` : ""}` }));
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
    setMessage(decision === "accept" ? "Recording accepted." : "Lines sent back to the volunteer.");
  }

  // -- my data --

  // Works without an accepted consent too: downloading and deleting must not depend on accepting anything. at: the
  // heading to start from (its id), if not the top.
  account(at) {
    this.leavePage();
    const { consent } = this.me;
    $("account-email").textContent = this.me.email;
    $("account-accepted").textContent = !consent ? "not yet"
      : `${dateAndTime(consent.accepted_at)}${this.needsConsent ? " (an earlier version of the terms)" : ""}`;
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
    setMessage("Saved. Credits from now on use this name.");
  }

  async downloadRecordings() {
    $("account-zip").disabled = true;
    try {
      const data = await apiJson("/api/me/export");
      const files = [{ name: "my-data.json", bytes: new TextEncoder().encode(JSON.stringify(data, null, 2)) }];
      const takes = data.recordings.flatMap((recording) => recording.takes.map((take) => ({ recording, take })));
      for (const [index, { recording, take }] of takes.entries()) {
        setMessage(`Collecting your recordings: take ${index + 1} of ${takes.length}…`);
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
      setMessage(`Downloaded ${plural(takes.length, "take")}.`);
    } catch (err) {
      if (!(err instanceof SignedOut)) setMessage(`The download failed: ${err.message}`, true);
    } finally {
      $("account-zip").disabled = false;
    }
  }

  async deleteAccount(event) {
    event.preventDefault();
    if ($("account-delete-confirm").value.trim().toLowerCase() !== "delete") {
      return setMessage("Type delete in the box to confirm.", true);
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
    $("invite-text").value = [
      "Hello,",
      "",
      "I would like to invite you to Quenya Voices, a crowdsourced project: invited volunteers record Quenya, and their "
        + "recordings together train a computer voice.",
      "",
      "Your recordings are never published. You decide in two steps. Before you record, you agree to training and "
        + "testing. Later, before a model that learned from your recordings is published, we e-mail you: you hear it, "
        + "and say yes or no to that exact model. Without your yes it is not published. You can withdraw at any time.",
      "",
      `Open ${location.origin}/ and sign in with this e-mail address: you will get a one-time code by e-mail.`,
      `Before you start, please read the Privacy Notice (${location.origin}/privacy.html) and the Terms (${location.origin}/terms.html).`,
      "",
      "Thank you!",
    ].join("\n");
    show("invites");
    await this.showInvites(() => apiJson("/api/admin/invites"));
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
      : `The invitation of ${email} was ended.`);
  }

  async invite(event) {
    event.preventDefault();
    const email = $("invite-email").value;
    await this.showInvites(() => apiJson("/api/admin/invites", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    }));
    if (!$("invite-error").textContent) {
      $("invite-email").value = "";
      setMessage(`${email} can now sign in. Send them the invitation text.`);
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
      if (this.audio === audio) setMessage(`Could not play the audio (${err.message}).`, true);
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
      return response.ok ? response.blob() : setMessage(`${await errorText(response)}${hint}`, !hint);
    });
  }

  async listen(id) {
    await this.playFetched(`/api/reference/${id}`, ' Follow the pronunciation notes under "How to read".');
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

// The sign-in form: an e-mail address, then the one-time code e-mailed to it.
function showSignIn() {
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
    if (await failed(await post("/api/auth/start", { email }))) return;
    $("signin-sent").textContent = `If ${email} is invited, an 8-digit code is on its way to it. It works for 15 minutes. At most 3 codes are sent an hour and 10 a day: if none arrives, check your spam folder or wait an hour.`;
    $("signin-email").hidden = true;
    $("signin-code").hidden = false;
    $("signin-number").value = "";
    $("signin-number").focus();
  };
  $("signin-code").onsubmit = async (event) => {
    event.preventDefault();
    const response = await post("/api/auth/verify", { email: $("signin-address").value.trim(), code: $("signin-number").value });
    if (!(await failed(response))) location.reload();
  };
  $("signin-again").onclick = () => {
    $("signin-code").hidden = true;
    $("signin-email").hidden = false;
    $("signin-error").textContent = "";
  };
  show("signed-out");
  // after "Delete my account" (deleteAccount reloads the page with this mark)
  if (location.hash === "#deleted" || location.hash === "#deleting") {
    $("signed-out").querySelector("h2").textContent = "Your account was deleted";
    $("signed-out-about").hidden = true;
    $("signed-out-text").textContent = location.hash === "#deleting"
      ? "Your account is deleted: your consent and your sign-ins have ended. Our storage did not answer for part of it: the site tries again every day until the rest is deleted. The receipt we e-mailed you says where it stands, and what is still kept. Thank you for your time."
      : "Your account and your recordings were deleted. The receipt we e-mailed you says what is still kept, and why. Thank you for your time.";
    $("signin-email").hidden = true;
    history.replaceState(null, "", location.pathname);
  }
}

// ---- who is signed in ----

function showWho(me) {
  const credit = me.consent?.credit_name ? ` · credited as ${me.consent.credit_name}` : "";
  $("who").textContent = `Signed in as ${me.email}${credit}`;
}

// ---- start ----

window.addEventListener("unhandledrejection", (event) => {
  if (!(event.reason instanceof SignedOut)) setMessage(`Something went wrong: ${event.reason?.message || event.reason}`, true);
});

async function main() {
  try {
    const me = await apiJson("/api/me");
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
    show("signed-out");
    $("signin-email").hidden = true;
    $("signed-out-text").textContent = `The site could not load (${err.message}). Please try again later.`;
  }
}

main();
