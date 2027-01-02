// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The test voice of step 2: a volunteer types a sentence, and the reading service reads it with the model that is
// being tested. The service runs on a second private machine, never on this one: the program that speaks must not
// sit next to the storage keys. This file is the site's side of it, the only one that talks to the service.
//
//   POST /v1/read    {model: <SHA-256 of the model file>, text}  ->  a WAV file, with X-Model-Sha256
//   GET  /v1/status  {ready, busy}
//
// The service is told the sentence and the model, never who asks. Neither the sentence nor the audio is stored or
// logged, here or there: they are in memory until the answer has left. So no error below carries the text.
//
// Settings: MODEL_URL (https://<private address>:<port>, or unix:<path> for a service on the same computer, for local
// development), MODEL_TOKEN (the service answers nobody without it) and MODEL_CERT (the service's own certificate, in
// PEM form, or the path of a file with it: that one certificate is accepted and no other). Without them there is
// no test voice: voiceOf returns null and nothing can be heard.
//
// One sentence is read at a time for everybody, and one for each person; a few more wait. When a reading is given up
// (too slow, cut off), the service may still be working on it. The queue then stays closed until the service says
// that it is free, or the next person would only be told "busy". If it does not even answer that, nobody waits for it:
// those in the queue, and whoever comes next, hear that the voice is not available, until it answers again. And every
// try that reached the service counts for the person's limit, a failed one too, so that nobody can keep the service from
// the others with sentences that fail.

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

import { Limiter } from "./limit.js";
import { readWavHeader } from "../public/lib/audio.js";
import { msg } from "../public/lib/i18n.js";

export const MAX_TEXT = 100;
export const VOICE_LIMITS = { hour: [20, 3600 * 1000], day: [60, 24 * 3600 * 1000] };
const MAX_AUDIO = 2 * 1024 * 1024; // 24 kHz, 16 bit: 40 seconds

// The letters of quenya_g2p/rules.py (_WORD_CHARS) and the marks a sentence needs. rules.py drops everything else
// without a word, so that the person would judge something they did not type.
const ALLOWED = /[a-zA-ZáéíóúâêîôûäëïöüāēīōūÁÉÍÓÚÂÊÎÔÛÄËÏÖÜĀĒĪŌŪþÞñÑ '’"“”.,;:!?…()·‐–—-]/u;
const VOWEL = /[aeiouáéíóúâêîôûäëïöüāēīōū]/i;

// The sentence as the service gets it: {text}, or {error} in words for the person (msg in i18n.js).
export function cleanText(value) {
  if (typeof value !== "string" || !value.trim()) return { error: msg("Type a sentence first.") };
  const tooLong = { error: msg("That is too long. Type a sentence of at most {max} characters.", { max: MAX_TEXT }) };
  if (value.length > 2000) return tooLong;
  const text = value.normalize("NFC").replace(/\s+/gu, " ").trim();
  if ([...text].length > MAX_TEXT) return tooLong;
  const odd = [...new Set([...text].filter((char) => !ALLOWED.test(char)))];
  if (odd.some((char) => /\d/.test(char))) return { error: msg("Write numbers as words: the voice cannot read digits.") };
  if (odd.length) {
    const shown = odd.filter((char) => /[\p{L}\p{P}\p{S}]/u.test(char)).slice(0, 5).map((char) => `“${char}”`).join(", ");
    return { error: shown
      ? msg("The voice cannot read these characters: {characters}. Quenya is written with the letters a to z, á, ë, þ and ñ.",
        { characters: shown })
      : msg("There is a hidden character in this that the voice cannot read. Type the sentence again instead of pasting it.") };
  }
  if (!VOWEL.test(text)) return { error: msg("There is no word to read in this.") };
  return { text };
}

// What went wrong, as a code only (MESSAGES below has the words).
const fail = (code, more = {}) => Object.assign(new Error(`voice: ${code}`), { code, ...more });

// One request to the service. settings: what settingsFrom returns. Resolves with {status, headers, bytes}, or
// fails: "off" (no connection; refused: true when the other side said so at once), "slow", "cut_off", "too_large".
function ask(settings, path, { body, ms, connectMs = 3000 }) {
  const unix = settings.url.startsWith("unix:");
  const options = {
    method: body ? "POST" : "GET",
    agent: false,
    signal: AbortSignal.timeout(ms),
    headers: {
      ...(settings.token ? { Authorization: `Bearer ${settings.token}` } : {}),
      ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
    },
    // This one certificate and no other. The name in it does not matter: it is the certificate itself that is known.
    ...(unix ? { socketPath: settings.url.slice("unix:".length), path } : {
      ca: settings.cert,
      rejectUnauthorized: true,
      checkServerIdentity: (_, peer) => (settings.pinned.equals(peer.raw) ? undefined : fail("off")),
    }),
  };
  const gaveUp = (err) => ["AbortError", "TimeoutError"].includes(err.name);
  return new Promise((resolve, reject) => {
    let connected = false;
    const answered = (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size <= MAX_AUDIO) chunks.push(chunk);
        else {
          reject(fail("too_large"));
          req.destroy();
        }
      });
      res.on("end", () => (res.complete
        ? resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }) : reject(fail("cut_off"))));
      res.on("error", (err) => reject(fail(gaveUp(err) ? "slow" : "cut_off")));
    };
    const req = unix ? httpRequest(options, answered) : httpsRequest(`${settings.url}${path}`, options, answered);
    const timer = setTimeout(() => req.destroy(fail("off")), connectMs);
    req.on("socket", (socket) => socket.once(unix ? "connect" : "secureConnect", () => {
      connected = true;
      clearTimeout(timer);
    }));
    req.on("error", (err) => {
      clearTimeout(timer);
      if (connected) reject(fail(gaveUp(err) ? "slow" : "cut_off"));
      else reject(fail("off", { refused: ["ECONNREFUSED", "ENOENT"].includes(err.code) }));
    });
    req.end(body);
  });
}

// The label every reading of Quenya-TTS carries in its file (quenya_tts.watermark), as the EU AI Act requires. It
// stands before or after the sound.
const isLabelled = (bytes) => [bytes.subarray(0, 2048), bytes.subarray(-2048)]
  .some((part) => part.includes("ICMT") && part.includes("AI-generated"));

// The service's own codes, as ours. Any other answer is a fault.
const CODES = { loading: "starting", busy: "busy", slow: "slow", nothing_to_say: "nothing_to_say", model: "wrong_model" };
// The service never began, so the person gets their try back.
const NOT_COUNTED = new Set(["off", "starting"]);
// The service may still be at work on what we gave up.
const GIVEN_UP = new Set(["slow", "cut_off", "too_large", "busy"]);
// Not the person's doing: such a day is added to everyone's time (model-tests.js).
const OUR_FAULT = new Set(["off", "starting", "slow", "cut_off", "too_large", "wrong_model", "no_label", "fault"]);

export class Voice {
  constructor(settings) {
    this.settings = { ms: 60 * 1000, waitMs: 45 * 1000, atMostWaiting: 5, pollMs: 1000, freeMs: 5 * 60 * 1000, statusMs: 3000, ...settings };
    this.limiter = new Limiter(settings.limits || VOICE_LIMITS);
    this.running = false;
    this.waiting = [];
    this.people = new Set(); // who has a sentence under way or waiting
    this.troubled = false;
    this.silent = false; // the service was asked whether it is free after a reading was given up, and did not answer
  }

  // Whether this model can be heard now: "ready", "starting", "off", or "fault" (another model, or an answer that
  // makes no sense).
  async state(model) {
    try {
      const { status, headers, bytes } = await ask(this.settings, "/v1/status", { ms: this.settings.statusMs });
      const said = headers["x-model-sha256"];
      if (status !== 200 || (said !== undefined && said !== model)) return "fault";
      return JSON.parse(bytes).ready === true ? "ready" : "starting";
    } catch (err) {
      if (err.code === "slow" && this.running && !this.silent) return "ready"; // at work on a sentence, and slow to say so
      return ["off", "slow"].includes(err.code) ? "off" : "fault";
    }
  }

  // Whether a reading failed through our fault since this was last asked (in memory only: a restart forgets it).
  takeTrouble() {
    const { troubled } = this;
    this.troubled = false;
    return troubled;
  }

  // Waits for this request's turn. Resolves with the function that gives the turn back; givenUp: the service may
  // still be working.
  async turn(person) {
    if (this.silent) throw fail("off");
    if (this.people.has(person)) throw fail("yours");
    if (this.running && this.waiting.length >= this.settings.atMostWaiting) throw fail("busy");
    this.people.add(person);
    if (this.running) {
      try {
        await new Promise((resolve, reject) => {
          const entry = (code) => {
            clearTimeout(timer);
            if (code) reject(fail(code));
            else resolve();
          };
          const timer = setTimeout(() => {
            this.waiting.splice(this.waiting.indexOf(entry), 1);
            reject(fail("busy"));
          }, this.settings.waitMs);
          this.waiting.push(entry);
        });
      } catch (err) {
        this.people.delete(person);
        throw err;
      }
    }
    this.running = true;
    const pass = () => {
      const next = this.waiting.shift();
      if (next) next(); // the turn passes on
      else this.running = false;
    };
    return (givenUp) => {
      this.people.delete(person);
      if (givenUp) this.whenFree().then(pass, pass);
      else pass();
    };
  }

  // Resolves when the service says that it is free, or when it is not there at all (the next request then says so).
  // A service that does not answer this is asked again, but not for ever, and meanwhile nobody waits for it.
  async whenFree() {
    const until = Date.now() + this.settings.freeMs;
    try {
      while (Date.now() < until) {
        try {
          const { status, bytes } = await ask(this.settings, "/v1/status", { ms: this.settings.statusMs });
          if (status !== 200 || JSON.parse(bytes).busy !== true) return;
          this.silent = false;
        } catch (err) {
          if (err.refused || err instanceof SyntaxError) return;
          this.silent = true;
          for (const entry of this.waiting.splice(0)) entry("off");
        }
        await new Promise((resolve) => { setTimeout(resolve, this.settings.pollMs); });
      }
    } finally {
      this.silent = false;
    }
  }

  // The WAV file of this sentence read by this model, or an error with a code. text: from cleanText.
  async read(person, model, text) {
    for (const kind of ["hour", "day"]) {
      const over = this.limiter.over(kind, person);
      if (over) throw fail("limit", over);
    }
    let back;
    try {
      back = await this.turn(person);
    } catch (err) {
      if (OUR_FAULT.has(err.code)) this.troubled = true;
      throw err;
    }
    let code;
    try {
      return await this.make(model, text);
    } catch (err) {
      code = err.message === `voice: ${err.code}` ? err.code : "fault"; // no message from elsewhere leaves this file
      throw fail(code);
    } finally {
      if (!NOT_COUNTED.has(code)) for (const kind of ["hour", "day"]) this.limiter.count(kind, person);
      if (OUR_FAULT.has(code)) this.troubled = true;
      back(GIVEN_UP.has(code));
    }
  }

  async make(model, text) {
    const { status, headers, bytes } = await ask(this.settings, "/v1/read", { ms: this.settings.ms, body: JSON.stringify({ model, text }) });
    if (status !== 200) {
      let said;
      try {
        said = JSON.parse(bytes).error;
      } catch { /* not the service's own answer */ }
      throw fail(Object.hasOwn(CODES, said) ? CODES[said] : "fault");
    }
    // a yes is for one exact file: audio of any other is never played
    if (headers["x-model-sha256"] !== model) throw fail("wrong_model");
    const header = readWavHeader(bytes);
    if (!header || header.format !== 1 || header.channels !== 1 || !header.dataBytes) throw fail("fault");
    if (!isLabelled(bytes)) throw fail("no_label");
    return bytes;
  }
}

// The settings of the service, or null when one is missing or cannot be used.
export function settingsFrom(env) {
  const url = (env.MODEL_URL || "").trim().replace(/\/$/, "");
  const token = (env.MODEL_TOKEN || "").trim();
  if (url.startsWith("unix:")) return url.length > "unix:".length && env.NODE_ENV !== "production" ? { url, token } : null;
  const given = (env.MODEL_CERT || "").trim();
  if (!token || !given || !URL.canParse(url) || new URL(url).protocol !== "https:") return null;
  try {
    const cert = given.includes("BEGIN CERTIFICATE") ? given.replaceAll("\\n", "\n") : readFileSync(given, "utf8");
    return { url, token, cert, pinned: new X509Certificate(cert).raw };
  } catch (err) {
    console.error(`the certificate of the test voice cannot be used: ${err?.code || err?.name || "error"}`);
    return null;
  }
}

// The one Voice of this site, with its queue and its counts, or null without settings.
const voices = new WeakMap(); // env -> Voice or null
export function voiceOf(env) {
  if (!voices.has(env)) {
    const settings = settingsFrom(env);
    voices.set(env, settings && new Voice({ ...settings, ...env.voiceTimes })); // voiceTimes: shorter times, for the tests
  }
  return voices.get(env);
}

// What the person is told, with the status of the answer.
export const NOT_AVAILABLE = [503, msg("The test voice is not available at the moment. Your computer is fine. A day on which we find the "
  + "test voice unavailable is added to your time, and you can say no without listening.")];
const MESSAGES = {
  off: NOT_AVAILABLE,
  starting: [503, msg("The test voice is starting. Try again in a minute or two.")],
  busy: [503, msg("Others are using the test voice right now. Try again in a minute.")],
  yours: [429, msg("Your last sentence is still being read. Wait for it to finish.")],
  slow: [504, msg("The test voice took too long. Try again, or try a shorter sentence.")],
  nothing_to_say: [422, msg("There is no word to read in this.")],
};
const FAULT = [502, msg("The test voice has a fault, so nothing was played. Your computer is fine. A day on which we find the "
  + "test voice unavailable is added to your time, and you can say no without listening.")];

// [status, message] for an error of read.
export function messageFor(err) {
  if (err.code !== "limit") return MESSAGES[err.code] || FAULT;
  const minutes = Math.ceil(err.seconds / 60);
  const [hour, day] = [VOICE_LIMITS.hour[0], VOICE_LIMITS.day[0]];
  return [429, minutes === 1
    ? msg("You can hear {hour} sentences an hour and {day} a day, and you have reached that. Try again in one minute.", { hour, day })
    : msg("You can hear {hour} sentences an hour and {day} a day, and you have reached that. Try again in {minutes} minutes.",
      { hour, day, minutes })];
}

// Whether an error of read is one the admins must look into.
export const isFault = (err) => err.code !== "limit" && !Object.hasOwn(MESSAGES, err.code);
