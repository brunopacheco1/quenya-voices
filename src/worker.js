// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// API of the recording site. The page itself is static (public/); server.js serves both, on a Gcore machine in
// Luxembourg. Only invited people can sign in, with a one-time code sent by e-mail (auth.js).
//
// A volunteer records one session of the script (100 lines) at a time as a "recording". While it is a draft
// they can record, play back and redo any line. When they submit it, it is locked and waits for review; a
// later recording of the same session is a new, separate submission. Volunteers only ever see their own audio.
// Reviewers (the e-mails in REVIEWERS) hear submitted recordings and either accept them or send named lines
// back with a reason; only those lines open again for the volunteer (see public/lib/review.js).
//
// Storage (env.TAKES: Gcore object storage in Luxembourg, every object encrypted by this server; see storage.js):
//   volunteers/<volunteer>/consent.json                  the statements the volunteer accepted, and when
//   recordings/<volunteer>/<recording>/recording.json   session, status (draft/submitted), dates
//   recordings/<volunteer>/<recording>/<line id>.wav    the latest take of each line (a redo replaces it)
//   reference/<line id>.wav                              TTS reading of a line for Listen (quenya_tts.volunteers)
//   queue/<volunteer>/<recording>                        marker: submitted and waiting for a reviewer
//   accepted/<volunteer>/<recording>                     marker: accepted, with its seconds of speech
//   erasures/<volunteer>.json                            a volunteer deleted their account: drop their local copies.
//                                                        If recordings of theirs were accepted, it keeps what they
//                                                        had agreed to and when, without e-mail or name
//   stats/milestones.json                                when the accepted speech first reached the training minimum
//   config/invites.json, auth/...                         who is invited, sign-in codes and sessions (auth.js)
// A reviewer is named in a recording's history by their own <volunteer> id, never by e-mail address.
// <volunteer> is a keyed hash of the e-mail (volunteerId), so the e-mail itself appears only inside encrypted
// objects, and nobody can tell from the names whether a known address takes part.
//
// Public (no sign-in):
//   GET  /api/public/stats                          accepted minutes, volunteers, minimum and earliest training date
//   POST /api/auth/start                            {email}: e-mail a sign-in code, if the address is invited
//   POST /api/auth/verify                           {email, code}: sign in (sets the session cookie)
//   POST /api/auth/signout                          sign out
// Volunteers:
//   GET  /api/me                                    who is signed in, their consent (or null), the consent text
//   GET  /api/me/contribution                       the volunteer's accepted, waiting and draft minutes
//   POST /api/consent                               accept the terms: {credit_name, agree}; e-mails a receipt
//   POST /api/me/name                               change the name to be credited by: {credit_name}
//   GET  /api/me/export                             all data kept about the volunteer (audio: the takes URLs)
//   DELETE /api/me                                  {confirm: "delete"}: erase the account and every recording;
//                                                   e-mails a receipt
//   GET  /api/recordings                            the volunteer's recordings, newest first
//   POST /api/recordings                            start a recording: {session}; returns the open draft if any
//   GET  /api/recordings/<recording>                the recording and its takes (with their check codes)
//   DELETE /api/recordings/<recording>              throw away a draft and its takes
//   POST /api/recordings/<recording>/submit         submit for review: {incomplete_ok} needed if lines are missing
//   PUT  /api/recordings/<recording>/takes/<line>   upload a take (WAV body; X-Take-Checks: the page's codes)
//   GET  /api/recordings/<recording>/takes/<line>   play back your own take
//   GET  /api/reference/<line>                      the TTS reading of a line, if there is one
// Reviewers only:
//   GET  /api/review                                waiting submissions, oldest first, and accepted totals
//   GET  /api/review/<volunteer>/<recording>        a submission waiting for review, and its takes
//   GET  /api/review/<volunteer>/<recording>/takes/<line>   a take
//   POST /api/review/<volunteer>/<recording>        {decision: "accept" | "redo", redo: {line: {reason, note}}}
// Admins only (the e-mails in ADMINS):
//   GET  /api/admin/invites                         invited e-mails
//   POST /api/admin/invites                         {email}: invite
//   DELETE /api/admin/invites                       {email}: remove the invitation
// For someone who cannot sign in any more, the admin answers a request for their data or its erasure on the server,
// with admin.js: it calls exportVolunteer and eraseVolunteer below.

import { codesSentTo, endSessions, removeExpired, sessionsOf, signOut, startSignIn, verifySignIn, volunteerEmail } from "./auth.js";
import { busy, later, oneAtATime, withRetries } from "./background.js";
import { pseudonym } from "./storage.js";
import site from "../site.json" with { type: "json" };
import {
  CONSENT_VERSION, INTRO, STATEMENTS, cleanName, consentCurrent, consentRecord, erasureMail, receiptMail,
} from "./consent.js";
import { changeInvite, invitations, isInvited, listInvites, validEmail } from "./invites.js";
import { decodeWav, readWavHeader, wavProblem } from "../public/lib/audio.js";
import { LIMITS, peakAndClipped } from "../public/lib/quality.js";
import { REASONS, checkReview } from "../public/lib/review.js";
import { LINE_ID, parseScript, sessionOf } from "../public/lib/script.js";

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
// The server checks again only what is cheap and certain (empty, too long, clipped, silent). The page runs all
// checks (quality.js) and sends its warning codes.
const CHECK_CODE = /^[a-z_]{1,20}$/;
const RECEIPT_RETRY_MS = [60 * 1000, 10 * 60 * 1000];
const RECORDING_ID = /^r[0-9a-z]{6,20}$/;
const VOLUNTEER_ID = /^[0-9a-f]{16}$/;

const listed = (list, email) => (list || "").split(",").map((entry) => entry.trim().toLowerCase()).includes(email);
const isReviewer = (email, env) => listed(env.REVIEWERS, email);
const isAdmin = (email, env) => listed(env.ADMINS, email);

// Whether the volunteer may (re)record this line now.
function canRecord(recording, lineId) {
  return recording.status === "draft" || (recording.status === "redo" && recording.redo.includes(lineId));
}

// What a volunteer sees of their recording: reviewers stay anonymous.
function forVolunteer(recording) {
  return { ...recording, history: (recording.history || []).map(({ by, ...event }) => event) };
}

let script = null;

// {texts: Map(line id -> text), sessions: Map(session -> [line ids])} of the recording script.
async function loadScript(env) {
  if (!script) {
    const response = await env.ASSETS.fetch(new Request("https://assets.local/script.tsv"));
    if (!response.ok) throw new Error("script.tsv is missing from the static assets (see README: build step)");
    const lines = parseScript(await response.text());
    const sessions = new Map();
    for (const line of lines) {
      const session = sessionOf(line.id);
      if (!sessions.has(session)) sessions.set(session, []);
      sessions.get(session).push(line.id);
    }
    script = { texts: new Map(lines.map((line) => [line.id, line.text])), sessions };
  }
  return script;
}

export async function volunteerId(env, email) {
  return (await pseudonym(env, `volunteer:${email}`)).slice(0, 16);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

const error = (status, message, extra = {}) => json({ error: message, ...extra }, status);

async function readJson(env, key) {
  const object = await env.TAKES.get(key);
  return object ? object.json() : null;
}

function writeJson(env, key, value) {
  return env.TAKES.put(key, JSON.stringify(value, null, 2), { httpMetadata: { contentType: "application/json" } });
}

async function requestJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function listAll(env, prefix, options = {}) {
  const objects = [];
  let cursor;
  do {
    const page = await env.TAKES.list({ prefix, cursor, ...options });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

// Takes of one recording: [{id, checks, seconds}], by line id. details: also everything else kept with a take
// (when it was recorded, its sample rate and peak, and the consent it was recorded under), for its owner's copy.
async function takesOf(env, volunteer, recordingId, { details = false } = {}) {
  const prefix = `recordings/${volunteer}/${recordingId}/`;
  const objects = await listAll(env, prefix, { include: ["customMetadata"] });
  return objects.filter((object) => object.key.endsWith(".wav")).map((object) => {
    const kept = object.customMetadata || {};
    return {
      id: object.key.slice(prefix.length, -4),
      checks: kept.checks || "",
      seconds: Number(kept.seconds || 0),
      ...(details ? {
        recorded_at: kept.recorded_at || null,
        sample_rate: Number(kept.sample_rate) || null,
        peak: kept.peak === undefined ? null : Number(kept.peak),
        consent_version: kept.consent_version || null,
        licence: kept.licence || null,
      } : {}),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

// Deletes a recording with its takes.
async function deleteRecording(env, volunteer, recordingId) {
  const objects = await listAll(env, `recordings/${volunteer}/${recordingId}/`);
  for (let i = 0; i < objects.length; i += 1000) await env.TAKES.delete(objects.slice(i, i + 1000).map((o) => o.key));
}

async function recordingsOf(env, volunteer) {
  const keys = (await listAll(env, `recordings/${volunteer}/`)).map((object) => object.key)
    .filter((key) => key.endsWith("/recording.json"));
  const recordings = await Promise.all(keys.map((key) => readJson(env, key)));
  return recordings.filter(Boolean).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

function newRecordingId() {
  const random = crypto.getRandomValues(new Uint8Array(3));
  return `r${Date.now().toString(36)}${[...random].map((b) => b.toString(36).padStart(2, "0")).join("")}`;
}

// no-store: a voice must not stay behind in the browser's cache, on a shared computer for example.
function audio(object) {
  return new Response(object.body, {
    headers: { "Content-Type": "audio/wav", "Content-Length": String(object.size), "Cache-Control": "no-store" },
  });
}

async function putTake(request, env, volunteer, recording, lineId) {
  const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
  if (!consentCurrent(consent)) return error(403, "Accept the terms before recording.");
  if (!canRecord(recording, lineId)) {
    return error(409, recording.status === "redo"
      ? "Only the lines the reviewer sent back can be recorded again."
      : "This recording was submitted, so it can no longer change. Start a new recording to record again.");
  }
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > MAX_UPLOAD_BYTES) return error(413, "The take is too large.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_UPLOAD_BYTES) return error(413, "The take is too large.");
  const header = readWavHeader(bytes);
  const problem = wavProblem(header);
  if (problem) return error(400, `The take was refused: ${problem}.`);
  const wave = decodeWav(bytes, header);
  const seconds = wave.length / header.sampleRate;
  const { peak, clipped } = peakAndClipped(wave);
  if (seconds < LIMITS.minSeconds) return error(422, "Nothing was recorded. Record the line again.");
  if (clipped > 0) return error(422, "Too loud: it clipped. Move back from the microphone or turn the input level down, then record again.");
  if (peak < LIMITS.silentPeak) return error(422, "Almost nothing was heard. Check the microphone, then record again.");
  const checks = [...new Set((request.headers.get("X-Take-Checks") || "").split(/\s+/).filter((code) => CHECK_CODE.test(code)))].join(" ");
  await env.TAKES.put(`recordings/${volunteer}/${recording.id}/${lineId}.wav`, bytes, {
    httpMetadata: { contentType: "audio/wav" },
    customMetadata: {
      licence: consent.licence,
      consent_version: consent.consent_version,
      sample_rate: String(header.sampleRate),
      seconds: seconds.toFixed(2),
      peak: peak.toFixed(3),
      checks,
      recorded_at: new Date().toISOString(),
    },
  });
  if (recording.status === "redo" && !recording.redone.includes(lineId)) {
    recording.redone = [...recording.redone, lineId].sort();
    await writeJson(env, `recordings/${volunteer}/${recording.id}/recording.json`, recording);
  }
  return json({ id: lineId, bytes: bytes.byteLength, checks }, 201);
}

async function handleRecording(request, env, volunteer, recordingId, rest) {
  const method = request.method;
  if (!RECORDING_ID.test(recordingId)) return error(404, "No such recording.");
  const key = `recordings/${volunteer}/${recordingId}/recording.json`;
  const recording = await readJson(env, key);
  if (!recording) return error(404, "No such recording.");

  if (rest === "" && method === "GET") {
    return json({ ...forVolunteer(recording), takes: await takesOf(env, volunteer, recordingId) });
  }

  if (rest === "" && method === "DELETE") {
    if (recording.status !== "draft") return error(409, "Only drafts can be deleted; submitted recordings stay for the review.");
    await deleteRecording(env, volunteer, recordingId);
    return json({ deleted: true });
  }

  if (rest === "/submit" && method === "POST") {
    if (!["draft", "redo"].includes(recording.status)) return error(409, "This recording was already submitted.");
    if (!consentCurrent(await readJson(env, `volunteers/${volunteer}/consent.json`))) {
      return error(403, "Accept the terms before submitting.");
    }
    const { sessions } = await loadScript(env);
    const recorded = new Set((await takesOf(env, volunteer, recordingId)).map((take) => take.id));
    if (recorded.size === 0) return error(400, "Record at least one line before submitting.");
    const missing = recording.status === "redo"
      ? recording.redo.filter((id) => !recording.redone.includes(id))
      : sessions.get(recording.session).filter((id) => !recorded.has(id));
    const form = (await requestJson(request)) || {};
    if (missing.length && form.incomplete_ok !== true) {
      return error(409, `${missing.length} lines have no ${recording.status === "redo" ? "new " : ""}recording yet.`, { missing });
    }
    const now = new Date().toISOString();
    const submitted = {
      ...recording,
      status: "submitted",
      submitted_at: now,
      round: (recording.round || 0) + 1,
      recorded: recorded.size,
      missing: sessions.get(recording.session).filter((id) => !recorded.has(id)),
      history: [...(recording.history || []), { event: "submitted", at: now, not_redone: recording.status === "redo" ? missing : undefined }],
    };
    await writeJson(env, key, submitted);
    await env.TAKES.put(`queue/${volunteer}/${recordingId}`, "", { customMetadata: { submitted_at: now } });
    return json(forVolunteer(submitted));
  }

  const take = /^\/takes\/([^/]+)$/.exec(rest);
  if (take) {
    const lineId = take[1];
    const { sessions } = await loadScript(env);
    if (!LINE_ID.test(lineId) || !sessions.get(recording.session).includes(lineId)) {
      return error(404, "This line is not part of this recording's session.");
    }
    if (method === "PUT") return putTake(request, env, volunteer, recording, lineId);
    if (method === "GET") {
      const object = await env.TAKES.get(`recordings/${volunteer}/${recordingId}/${lineId}.wav`);
      return object ? audio(object) : error(404, "Not recorded yet.");
    }
  }
  return error(405, "Method not allowed.");
}

async function handleReview(request, env, reviewer, rest) {
  const method = request.method;
  if (rest === "" && method === "GET") {
    const markers = await listAll(env, "queue/", { include: ["customMetadata"] });
    const waiting = await Promise.all(markers.map(async (marker) => {
      const [, volunteer, recordingId] = marker.key.split("/");
      const recording = await readJson(env, `recordings/${volunteer}/${recordingId}/recording.json`);
      const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
      return recording && recording.status === "submitted" && {
        volunteer,
        name: consent?.credit_name || null,
        id: recording.id,
        session: recording.session,
        round: recording.round,
        recorded: recording.recorded,
        lines: recording.lines,
        submitted_at: recording.submitted_at,
      };
    }));
    // The names come from the consent records, so a name the volunteer corrected shows at once.
    const accepted = await Promise.all(Object.values(await acceptedTotals(env)).map(async (entry) => ({
      ...entry,
      name: (await readJson(env, `volunteers/${entry.volunteer}/consent.json`))?.credit_name || null,
    })));
    return json({
      waiting: waiting.filter(Boolean).sort((a, b) => a.submitted_at.localeCompare(b.submitted_at)),
      accepted: accepted.sort((a, b) => b.seconds - a.seconds),
    });
  }

  const match = /^\/([^/]+)\/([^/]+)(\/takes\/([^/]+))?$/.exec(rest);
  if (!match || !VOLUNTEER_ID.test(match[1]) || !RECORDING_ID.test(match[2])) return error(404, "Not found.");
  const [, volunteer, recordingId, , lineId] = match;
  const key = `recordings/${volunteer}/${recordingId}/recording.json`;
  const recording = await readJson(env, key);
  // Reviewers reach a recording only while it waits for them: not drafts, not lines being recorded again, and
  // not what is already decided.
  if (!recording || recording.status !== "submitted") return error(404, "No such submission waiting for review.");

  if (lineId && method === "GET") {
    if (!LINE_ID.test(lineId)) return error(404, "Not found.");
    const object = await env.TAKES.get(`recordings/${volunteer}/${recordingId}/${lineId}.wav`);
    return object ? audio(object) : error(404, "Not recorded.");
  }
  if (lineId) return error(405, "Method not allowed.");

  const takes = await takesOf(env, volunteer, recordingId);
  if (method === "GET") {
    const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
    return json({
      ...recording,
      volunteer,
      name: consent?.credit_name || null,
      takes,
    });
  }
  if (method !== "POST") return error(405, "Method not allowed.");
  // Lines already accepted in an earlier round stay accepted; only the rest is reviewed now.
  const reviewable = takes.map((take) => take.id).filter((id) => recording.review?.[id]?.status !== "good");
  const result = checkReview(await requestJson(request), takes.map((take) => take.id), reviewable);
  if (result.error) return error(400, result.error);
  const now = new Date().toISOString();
  const accepted = result.redo.length === 0;
  const reviewed = {
    ...recording,
    status: accepted ? "accepted" : "redo",
    review: { ...(recording.review || {}), ...result.lines },
    redo: result.redo,
    redone: [],
    reviewed_at: now,
    // by: the reviewer's id, not their e-mail address, so no address stays in someone else's records
    history: [...(recording.history || []), { event: accepted ? "accepted" : "redo_requested", at: now, by: await volunteerId(env, reviewer), lines: accepted ? undefined : result.redo }],
  };
  await writeJson(env, key, reviewed);
  await env.TAKES.delete(`queue/${volunteer}/${recordingId}`);
  if (accepted) {
    const seconds = takes.filter((take) => reviewed.review[take.id]?.status === "good").reduce((sum, take) => sum + take.seconds, 0);
    await env.TAKES.put(`accepted/${volunteer}/${recordingId}`, "", {
      customMetadata: { seconds: seconds.toFixed(1), session: String(recording.session) },
    });
    await updateMilestones(env);
  }
  return json(reviewed);
}

// Accepted speech per volunteer, from the accepted/ markers: {volunteer: {volunteer, recordings, seconds}}.
async function acceptedTotals(env) {
  const totals = {};
  for (const marker of await listAll(env, "accepted/", { include: ["customMetadata"] })) {
    const [, volunteer] = marker.key.split("/");
    totals[volunteer] ??= { volunteer, recordings: 0, seconds: 0 };
    totals[volunteer].recordings += 1;
    totals[volunteer].seconds += Number(marker.customMetadata?.seconds || 0);
  }
  return totals;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const STATS_MS = 60 * 1000;

// The public totals are kept in memory for a minute: anyone can ask for them without signing in, and each fresh
// answer costs requests to the storage. An acceptance or an erasure drops the kept answer (forgetStats).
const keptStats = new WeakMap(); // env.TAKES -> {at, stats}
const forgetStats = (env) => keptStats.delete(env.TAKES);

async function publicStats(env, now = Date.now()) {
  const kept = keptStats.get(env.TAKES);
  if (kept && now - kept.at < STATS_MS) return kept.stats;
  const stats = await freshStats(env);
  keptStats.set(env.TAKES, { at: now, stats });
  return stats;
}

async function freshStats(env) {
  const totals = Object.values(await acceptedTotals(env));
  const seconds = totals.reduce((sum, entry) => sum + entry.seconds, 0);
  const milestones = (await readJson(env, "stats/milestones.json")) || {};
  const reached = milestones.minimum_reached_at || null;
  return {
    accepted_minutes: Math.round(seconds / 0.6) / 100,
    volunteers: totals.length,
    minimum_minutes: site.minimum_training_minutes,
    minimum_reached_at: reached,
    earliest_training_at: reached ? new Date(Date.parse(reached) + site.training_wait_days * DAY_MS).toISOString() : null,
    training_wait_days: site.training_wait_days,
    targets: site.speech_targets,
  };
}

// Records the first time the accepted speech reaches the training minimum (the waiting month starts then), with
// the rules in force, which Quenya-TTS's quenya_tts.volunteers checks before any training.
async function updateMilestones(env) {
  const stats = await freshStats(env);
  if (!stats.minimum_reached_at && stats.accepted_minutes >= stats.minimum_minutes) {
    await writeJson(env, "stats/milestones.json", {
      minimum_reached_at: new Date().toISOString(),
      minimum_minutes: stats.minimum_minutes,
      training_wait_days: stats.training_wait_days,
    });
  }
  forgetStats(env);
}

// Everything kept about the person with this e-mail address: what My data gives them, and what admin.js gives
// the admin to answer a request from someone who cannot sign in. The audio itself is at each take's url.
export async function exportVolunteer(env, email) {
  const volunteer = await volunteerId(env, email);
  const recordings = await Promise.all((await recordingsOf(env, volunteer)).map(async (recording) => ({
    ...forVolunteer(recording),
    takes: (await takesOf(env, volunteer, recording.id, { details: true })).map((take) => ({
      ...take, url: `/api/recordings/${recording.id}/takes/${take.id}`,
    })),
  })));
  return {
    exported_at: new Date().toISOString(),
    email,
    invited_at: (await invitations(env)).find((invite) => invite.email === email)?.invited_at || null,
    consent: await readJson(env, `volunteers/${volunteer}/consent.json`),
    recordings,
    sign_ins: await sessionsOf(env, email),
    sign_in_codes_sent_at: await codesSentTo(env, email),
  };
}

// Erases the person with this e-mail address: consent, recordings, reviews, invitation, codes and sessions.
// Returns {deleted: how many stored objects were deleted, erased_at, proof_kept: whether the proof of consent
// stays}: what the receipt of the deletion says (erasureMail). The caller sends it; nothing here keeps the address.
//
// What stays is erasures/<volunteer>.json, without e-mail or name: the id and the time, so that copies downloaded
// for training are deleted too (quenya_tts.volunteers). If recordings of theirs were accepted, and so may be in a
// trained model, it also keeps what they had agreed to and when: the proof of consent the Privacy Notice says is
// kept for as long as such models are published.
//
// Nothing else of this volunteer may be written while this runs, or it would stay behind: the API runs every
// change to a volunteer's data, and the erasure itself, one at a time (handleApi). admin.js runs in a process of
// its own and cannot take part in that; it is for people who cannot sign in, so who are not recording meanwhile.
export async function eraseVolunteer(env, email, now = new Date()) {
  const volunteer = await volunteerId(env, email);
  const markerKey = `erasures/${volunteer}.json`;
  const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
  const accepted = (await listAll(env, `accepted/${volunteer}/`)).length > 0;
  const previous = await readJson(env, markerKey);
  // Erased before, invited again and accepted the terms again: that earlier erasure stays on record. Otherwise an
  // existing marker is from an erasure that was interrupted, and this one finishes it.
  const rejoined = Boolean(previous && consent && consent.accepted_at > previous.erased_at);
  const marker = { volunteer, erased_at: now.toISOString() };
  if (consent && accepted) {
    marker.consent = {
      consent_version: consent.consent_version,
      licence: consent.licence,
      accepted_at: consent.accepted_at,
      statements: consent.statements,
      earlier: consent.earlier,
    };
  } else if (previous?.consent && !rejoined) {
    marker.consent = previous.consent;
  }
  const earlier = [...(previous?.earlier || []),
    ...(rejoined && previous.consent ? [{ erased_at: previous.erased_at, consent: previous.consent }] : [])];
  if (earlier.length) marker.earlier = earlier;
  // The marker first, and the consent before the recordings: if this stops half-way, the training download already
  // leaves this volunteer out (it needs the consent record), and doing it again finishes the job.
  await writeJson(env, markerKey, marker);
  let deleted = 0;
  for (const prefix of [`volunteers/${volunteer}/`, `queue/${volunteer}/`, `accepted/${volunteer}/`, `recordings/${volunteer}/`]) {
    const keys = (await listAll(env, prefix)).map((object) => object.key);
    for (let i = 0; i < keys.length; i += 1000) await env.TAKES.delete(keys.slice(i, i + 1000));
    deleted += keys.length;
  }
  // Removing the invitation also ends every session of this address; their records are deleted too.
  await changeInvite(env, email, false);
  await endSessions(env, email);
  forgetStats(env);
  return { deleted, erased_at: marker.erased_at, proof_kept: Boolean(marker.consent) };
}

function withCookie(result) {
  const response = json(result.body, result.status);
  if (result.cookie) response.headers.set("Set-Cookie", result.cookie);
  return response;
}

async function handleApi(request, env) {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/public/stats" && request.method === "GET") {
    return json(await publicStats(env));
  }
  if (request.method === "POST" && pathname === "/api/auth/start") {
    return withCookie(await startSignIn(env, await requestJson(request)));
  }
  if (request.method === "POST" && pathname === "/api/auth/verify") {
    return withCookie(await verifySignIn(env, await requestJson(request), request));
  }
  if (request.method === "POST" && pathname === "/api/auth/signout") {
    return withCookie(await signOut(env, request));
  }
  const email = await volunteerEmail(request, env);
  if (!email) return error(401, "Not signed in.");
  const volunteer = await volunteerId(env, email);
  if (["GET", "HEAD"].includes(request.method)) return handleSignedIn(request, env, email, volunteer);
  // Whatever changes a volunteer's data runs one at a time for that volunteer, the erasure included: so an upload
  // or a review still under way cannot write something back after "Delete my account" has deleted everything.
  // A review changes the data of the volunteer under review, not the reviewer's.
  const reviewed = /^\/api\/review\/([0-9a-f]{16})\//.exec(pathname);
  const key = `volunteer:${reviewed ? reviewed[1] : volunteer}`;
  const waited = busy(key);
  return oneAtATime(key, async () => {
    // whoever had to wait may have been erased meanwhile
    if (waited && !(await volunteerEmail(request, env))) return error(401, "Not signed in.");
    return handleSignedIn(request, env, email, volunteer);
  });
}

async function handleSignedIn(request, env, email, volunteer) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  const consentKey = `volunteers/${volunteer}/consent.json`;

  if (path === "/api/me" && method === "GET") {
    const consent = await readJson(env, consentKey);
    return json({
      email,
      volunteer,
      reviewer: isReviewer(email, env),
      admin: isAdmin(email, env),
      reasons: REASONS,
      consent,
      consent_current: consentCurrent(consent),
      terms: { version: CONSENT_VERSION, intro: INTRO, statements: STATEMENTS },
      draft_months: site.unused_draft_months,
    });
  }

  if (path === "/api/consent" && method === "POST") {
    const previous = await readJson(env, consentKey);
    if (consentCurrent(previous)) return error(409, "You already accepted the current terms.");
    const record = consentRecord(await requestJson(request), email, previous);
    if (record.error) return error(400, record.error);
    await writeJson(env, consentKey, record);
    // The receipt: what they agreed to, how to withdraw, their other rights. Sent after the answer, so that a
    // slow or failing mail server does not get in the way of the consent, which is stored either way.
    // It is tried again after a minute and after ten more, for a mail server that is down for a moment.
    const receipt = receiptMail(record, new URL(request.url).origin);
    later(() => withRetries(() => env.sendMail(receipt), env.receiptRetryMs || RECEIPT_RETRY_MS), "a consent receipt could not be sent");
    return json(record, 201);
  }

  if (path === "/api/me/contribution" && method === "GET") {
    const mine = (await acceptedTotals(env))[volunteer] || { recordings: 0, seconds: 0 };
    let waiting = 0;
    let drafts = 0;
    for (const recording of await recordingsOf(env, volunteer)) {
      if (recording.status === "accepted") continue;
      const seconds = (await takesOf(env, volunteer, recording.id)).reduce((sum, take) => sum + take.seconds, 0);
      if (recording.status === "draft") drafts += seconds;
      else waiting += seconds;
    }
    return json({
      accepted_minutes: Math.round(mine.seconds / 0.6) / 100,
      accepted_recordings: mine.recordings,
      waiting_minutes: Math.round(waiting / 0.6) / 100,
      draft_minutes: Math.round(drafts / 0.6) / 100,
      all: await publicStats(env),
    });
  }

  if (path === "/api/me/name" && method === "POST") {
    const consent = await readJson(env, consentKey);
    if (!consent) return error(403, "Accept the terms first.");
    const name = cleanName(((await requestJson(request)) || {}).credit_name);
    if (name === undefined) return error(400, "The name is too long (80 characters at most).");
    const updated = { ...consent, credit_name: name || null, name_changed_at: new Date().toISOString() };
    await writeJson(env, consentKey, updated);
    return json(updated);
  }

  if (path === "/api/me/export" && method === "GET") {
    return new Response(JSON.stringify(await exportVolunteer(env, email), null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="quenya-voices-my-data.json"',
        "Cache-Control": "no-store",
      },
    });
  }

  if (path === "/api/me" && method === "DELETE") {
    if (((await requestJson(request)) || {}).confirm !== "delete") return error(400, "Confirm with the word delete.");
    const erased = await eraseVolunteer(env, email);
    // The receipt: what was deleted and what is still kept. Sent like the consent receipt, after the answer and
    // tried again if the mail server is down; the address is held in memory until then, and nowhere after.
    const receipt = erasureMail(email, erased, { origin: new URL(request.url).origin });
    later(() => withRetries(() => env.sendMail(receipt), env.receiptRetryMs || RECEIPT_RETRY_MS), "a deletion receipt could not be sent");
    return withCookie({ ...(await signOut(env, request)), body: { deleted: true, invitation: "removed", receipt: "e-mailed" } });
  }

  if (path === "/api/admin/invites") {
    if (!isAdmin(email, env)) return error(403, "Only admins can do this.");
    if (method === "GET") return json({ invites: await listInvites(env) });
    if (method === "POST" || method === "DELETE") {
      const target = ((await requestJson(request)) || {}).email;
      if (!validEmail(target)) return error(400, "That is not an e-mail address.");
      const invites = await changeInvite(env, target, method === "POST");
      if (method === "DELETE" && !(await isInvited(env, target))) await endSessions(env, target);
      return json({ invites });
    }
    return error(405, "Method not allowed.");
  }

  if (path === "/api/recordings" && method === "GET") {
    const recordings = await recordingsOf(env, volunteer);
    const withCounts = await Promise.all(recordings.map(async (recording) => ({
      ...recording,
      recorded: (await takesOf(env, volunteer, recording.id)).length,
    })));
    return json({ recordings: withCounts });
  }

  if (path === "/api/recordings" && method === "POST") {
    if (!consentCurrent(await readJson(env, consentKey))) return error(403, "Accept the terms before recording.");
    const session = Number(((await requestJson(request)) || {}).session);
    const { sessions } = await loadScript(env);
    if (!sessions.has(session)) return error(400, "No such session in the script.");
    const open = (await recordingsOf(env, volunteer)).find((r) => r.session === session && r.status === "draft");
    if (open) return json(open);
    const recording = {
      id: newRecordingId(),
      session,
      status: "draft",
      lines: sessions.get(session).length,
      created_at: new Date().toISOString(),
      submitted_at: null,
      round: 0,
      review: {}, // line id -> {status: "good" | "redo", reason, note}
      redo: [], // lines sent back by the reviewer, open to record again
      redone: [], // of those, the ones recorded again
      history: [],
    };
    await writeJson(env, `recordings/${volunteer}/${recording.id}/recording.json`, recording);
    return json(recording, 201);
  }

  if (path === "/api/review" || path.startsWith("/api/review/")) {
    if (!isReviewer(email, env)) return error(403, "Only reviewers can do this.");
    return handleReview(request, env, email, path.slice("/api/review".length));
  }

  const recording = /^\/api\/recordings\/([^/]+)(\/.*)?$/.exec(path);
  if (recording) return handleRecording(request, env, volunteer, recording[1], recording[2] || "");

  const reference = /^\/api\/reference\/([^/]+)$/.exec(path);
  if (reference && method === "GET") {
    const { texts } = await loadScript(env);
    if (!LINE_ID.test(reference[1]) || !texts.has(reference[1])) return error(404, "No such line in the script.");
    const object = await env.TAKES.get(`reference/${reference[1]}.wav`);
    return object ? audio(object) : error(404, "No reference reading for this line yet.");
  }

  return error(404, "Not found.");
}

// Deletes what the Privacy Notice says is kept only for a while: invitations nobody used (no consent given
// unused_invitation_months after the invitation), and expired sign-in codes and sessions. server.js runs it every
// day. Returns how many invitations were removed.
export async function removeOld(env, now = Date.now()) {
  const cutoff = monthsBefore(now, site.unused_invitation_months);
  let removed = 0;
  for (const { email, invited_at: invitedAt } of await invitations(env)) {
    if (!invitedAt || Date.parse(invitedAt) >= cutoff) continue;
    if (await readJson(env, `volunteers/${await volunteerId(env, email)}/consent.json`)) continue;
    await changeInvite(env, email, false);
    await endSessions(env, email);
    removed += 1;
  }
  await removeExpired(env, now);
  return removed;
}

const monthsBefore = (now, months) => {
  const date = new Date(now);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.getTime();
};

// Deletes the drafts nobody recorded in for unused_draft_months (site.json), as the Privacy Notice says: a draft
// was never submitted, so it is of no use to anyone but its volunteer. Only drafts: what was submitted, sent back
// or accepted stays. server.js runs it every day. Returns how many drafts were deleted.
export async function removeOldDrafts(env, now = Date.now()) {
  const cutoff = monthsBefore(now, site.unused_draft_months);
  const old = (time) => Date.parse(time) < cutoff; // false for a missing time: when in doubt, keep
  let removed = 0;
  for (const { key } of await listAll(env, "recordings/")) {
    if (!key.endsWith("/recording.json")) continue;
    const [, volunteer, recordingId] = key.split("/");
    const draft = async () => {
      const recording = await readJson(env, key);
      return recording?.status === "draft" && old(recording.created_at);
    };
    if (!(await draft())) continue;
    // not while its volunteer records in it or submits it
    removed += await oneAtATime(`volunteer:${volunteer}`, async () => {
      if (!(await draft())) return 0;
      const takes = await takesOf(env, volunteer, recordingId, { details: true });
      if (!takes.every((take) => old(take.recorded_at))) return 0;
      await deleteRecording(env, volunteer, recordingId);
      return 1;
    });
  }
  return removed;
}

// Browsers keep to HTTPS for a year after their first visit; Caddy (deploy/Caddyfile) sends the same header for
// the static pages. Local development (npm run dev) runs on plain http://localhost.
const HSTS = "max-age=31536000";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    let response;
    try {
      // Browsers send Origin with every request that changes something; a page on another site (even another
      // *.pacheco.lu one, which the SameSite cookie does not stop) must not act for the signed-in person.
      const origin = request.headers.get("Origin");
      response = !["GET", "HEAD"].includes(request.method) && origin !== null && origin !== url.origin
        ? error(403, "Requests from other sites are refused.")
        : await handleApi(request, env);
    } catch (err) {
      console.error(err);
      response = error(500, "Something went wrong on the server. Please try again.");
    }
    response = new Response(response.body, response);
    response.headers.set("Strict-Transport-Security", HSTS);
    return response;
  },
};
