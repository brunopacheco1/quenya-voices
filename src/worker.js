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
//   volunteers/<volunteer>/consent.json                  step 1 of the consent (consent.js): the statements the
//                                                        volunteer accepted, and when. It is no yes to publishing
//                                                        a model
//   recordings/<volunteer>/<recording>/recording.json   session, status (draft, submitted, redo, accepted), dates
//   recordings/<volunteer>/<recording>/<line id>.wav    the latest take of each line (a redo replaces it), with
//                                                        the text it was read from
//   reference/<line id>.wav                              TTS reading of a line for Listen (quenya_tts.volunteers),
//                                                        made only by a published model (the pretrained one)
//   queue/<volunteer>/<recording>                        marker: submitted and waiting for a reviewer
//   accepted/<volunteer>/<recording>                     marker: accepted, with its seconds of speech
//   erasures/<volunteer>.json                            an account was deleted, when and why (withdrawn, ended,
//                                                        inactive, unused): drop their local copies. If recordings
//                                                        of theirs were accepted, it keeps what they had agreed to
//                                                        and answered about models, and when, without e-mail or
//                                                        name. It carries the site's mark, which the second copy
//                                                        checks (storage.js)
//   stats/milestones.json                                when the accepted speech first reached the training minimum
//   stats/rules.json                                     the rules the training must keep (writeRules), for Quenya-TTS
//   volunteers/<volunteer>/seen.json                     the month of the last sign-in (auth.js), for removeInactive
//   volunteers/<volunteer>/ended.json                    the day an admin ended the invitation and kept the data
//   volunteers/<volunteer>/unused.json                   {warned_at, kept_at}: when the warning about unused
//                                                        recordings was sent, and when an admin last noted that
//                                                        this person wants them kept (removeUnused)
//   trainings/..., volunteers/<volunteer>/trainings/...  "include me", before a series of trainings (trainings.js)
//   model-tests/..., volunteers/<volunteer>/model-tests/...   step 2, the yes or no to one model (model-tests.js)
//   config/key-check.json                                opens only with the right STORAGE_KEY (checkKey)
//   notices/<id>.json                                    an e-mail to the admins that is not sent to all of them
//                                                        yet (noticeAdmins); it names nobody
//   addresses/<keyed hash of an address>.json            which <volunteer> an e-mail address belongs to
//                                                        (addresses.js)
//   config/invites.json, auth/...                         who is invited, sign-in codes and sessions (auth.js)
// A reviewer is named in a recording's history by their own <volunteer> id, never by e-mail address.
// <volunteer> is a random identifier, and the object that ties an address to it is named with a keyed hash of
// that address (addresses.js). So the e-mail itself appears only inside encrypted objects, and nobody can tell
// from the names whether a known address takes part.
//
// Public (no sign-in):
//   GET  /api/public/stats                          accepted minutes, volunteers, minimum and earliest training date
//   POST /api/auth/start                            {email}: e-mail a sign-in code, if the address is invited
//   POST /api/auth/verify                           {email, code}: sign in (sets the session cookie)
//   POST /api/auth/signout                          sign out
// Volunteers:
//   GET  /api/me                                    who is signed in, their consent (or null), the consent text
//   GET  /api/me/contribution                       the volunteer's accepted, waiting and draft minutes
//   POST /api/consent                               accept the terms: {credit_name, accepted: {own_voice,
//                                                   train_and_test, terms}}; e-mails a receipt
//   POST /api/me/name                               change the name to be credited by: {credit_name}
//   GET  /api/me/export                             all data kept about the volunteer (audio: the takes URLs)
//   DELETE /api/me                                  {confirm: "delete"}: erase the account and every recording;
//                                                   e-mails a receipt
//   GET  /api/recordings                            the volunteer's recordings, newest first
//   POST /api/recordings                            start a recording: {session}; returns the open draft if any
//   GET  /api/recordings/<recording>                the recording and its takes (with their check codes)
//   DELETE /api/recordings/<recording>              throw away a draft and its takes
//   POST /api/recordings/<recording>/submit         submit for review: {incomplete_ok} needed if lines are missing
//   PUT  /api/recordings/<recording>/takes/<line>   upload a take (WAV body; X-Take-Checks: the page's codes;
//                                                   X-Script-Sha256: the script the page is showing)
//   GET  /api/recordings/<recording>/takes/<line>   play back your own take
//   GET  /api/reference/<line>                      the TTS reading of a line, if there is one
//   GET  /api/trainings, POST /api/trainings/<series>          "include me" (trainings.js)
//   GET  /api/model-tests, POST /api/model-tests/<test>/read, POST /api/model-tests/<test>/answer
//                                                   step 2: hear a model, say yes or no, take back a yes, also after
//                                                   the publication (model-tests.js)
// Reviewers only:
//   GET  /api/review                                waiting submissions, oldest first, and accepted totals
//   GET  /api/review/<volunteer>/<recording>        a submission waiting for review, and its takes
//   GET  /api/review/<volunteer>/<recording>/takes/<line>   a take
//   POST /api/review/<volunteer>/<recording>        {decision: "accept" | "redo", redo: {line: {reason, note}}}
// Admins only (the e-mails in ADMINS):
//   GET  /api/admin/invites                         invited e-mails
//   POST /api/admin/invites                         {email}: invite
//   DELETE /api/admin/invites                       {email, data}: end the invitation. data ("erase" or "keep") is
//                                                   needed when the person has accepted the terms; they are told
// For someone who cannot sign in any more, the admin answers a request for their data or its erasure on the server,
// with admin.js: it calls exportVolunteer and eraseVolunteer below, and takes back a yes for them (to a model, or to
// "include me"). The e-mail address
// of an account is changed there too, and nowhere else (changeAddress).

import {
  SESSION_DAYS, codesSentTo, endSessions, noteSignIn, removeExpired, sessionOwners, sessionsOf, signOut, signedInVolunteer,
  startSignIn, verifySignIn, volunteerEmail,
} from "./auth.js";
import {
  VOLUNTEER_ID, addressKeysOf, findVolunteer, forgetAddress, inTurnOf, reachedIds, tieAddress, tieOldAccounts,
  volunteerId, volunteerOf,
} from "./addresses.js";
import { busy, later, oneAtATime, withRetries } from "./background.js";
import { erasureOf, isAfter, writtenAt } from "./erasures.js";
import { erasureMark, erasureMarkKey, listAll, readJson } from "./storage.js";
import site from "../site.json" with { type: "json" };
import {
  CONSENT_VERSION, INTRO, STATEMENTS, cleanName, consentCurrent, consentProof, consentRecord, erasureMail,
  erasureNotice, inactivityMail, invitationEndedMail, receiptMail, unusedMail,
} from "./consent.js";
import {
  changeInvite, dateInvitations, endInviteBefore, invitations, isInvited, isPrivileged, listInvites, listed,
  moveInvite, validEmail,
} from "./invites.js";
import { answersKept, endTestsOf, handleModelTests, isReading, ranOut } from "./model-tests.js";
import { LEAST_TIME_MS, addressOf, forEach, handleTrainings, newestAnswer, standingAnswers, trainingsOf } from "./trainings.js";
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

const isReviewer = (email, env) => listed(env.REVIEWERS).includes(email);
const isAdmin = (email, env) => listed(env.ADMINS).includes(email);

// Whether the volunteer may (re)record this line now.
function canRecord(recording, lineId) {
  return recording.status === "draft" || (recording.status === "redo" && recording.redo.includes(lineId));
}

// What a volunteer sees of their recording: reviewers stay anonymous.
function forVolunteer(recording) {
  return { ...recording, history: (recording.history || []).map(({ by, ...event }) => event) };
}

let script = null;

// {texts: Map(line id -> text), sessions: Map(session -> [line ids]), version} of the recording script. version
// is the SHA-256 (hex) of script.tsv as the page gets it, with its lines and hints: the page sends the one of the
// script it is showing with every take (putTake).
async function loadScript(env) {
  if (!script) {
    const response = await env.ASSETS.fetch(new Request("https://assets.local/script.tsv"));
    if (!response.ok) throw new Error("script.tsv is missing from the static assets (see README: build step)");
    const bytes = await response.arrayBuffer();
    const lines = parseScript(new TextDecoder().decode(bytes));
    const sessions = new Map();
    for (const line of lines) {
      const session = sessionOf(line.id);
      if (!sessions.has(session)) sessions.set(session, []);
      sessions.get(session).push(line.id);
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const version = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    script = { texts: new Map(lines.map((line) => [line.id, line.text])), sessions, version };
  }
  return script;
}

export { findVolunteer, tieOldAccounts, volunteerId, volunteerOf };

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

const error = (status, message, extra = {}) => json({ error: message, ...extra }, status);

function writeJson(env, key, value) {
  return env.TAKES.put(key, JSON.stringify(value, null, 2));
}

async function requestJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// Takes of one recording: [{id, checks, seconds}], by line id. details: also everything else kept with a take
// (when it was recorded, its sample rate and peak, the consent it was recorded under, and the text it was read
// from; null for a take from before that was kept), for its owner's copy.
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
        text: kept.text ?? null,
      } : {}),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

// Deletes a recording with its takes.
async function deleteRecording(env, volunteer, recordingId) {
  const objects = await listAll(env, `recordings/${volunteer}/${recordingId}/`);
  // a submission that failed half-way leaves a queue marker for a recording that is still a draft
  await env.TAKES.delete([...objects.map((object) => object.key), `queue/${volunteer}/${recordingId}`]);
}

async function recordingsOf(env, volunteer) {
  const keys = (await listAll(env, `recordings/${volunteer}/`)).map((object) => object.key)
    .filter((key) => key.endsWith("/recording.json"));
  const recordings = await Promise.all(keys.map((key) => readJson(env, key)));
  return recordings.filter(Boolean).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// Random, so that the name of a recording does not tell the storage provider when it was started.
function newRecordingId() {
  const random = crypto.getRandomValues(new Uint8Array(9));
  return `r${[...random].map((b) => b.toString(36).padStart(2, "0")).join("")}`;
}

// no-store: a voice must not stay behind in the browser's cache, on a shared computer for example.
function audio(object) {
  return new Response(object.body, {
    headers: { "Content-Type": "audio/wav", "Content-Length": String(object.size), "Cache-Control": "no-store" },
  });
}

async function putTake(request, env, volunteer, recording, lineId) {
  const consent = await standingConsent(env, volunteer);
  if (!consentCurrent(consent)) return error(403, "Accept the terms before recording.");
  if (!canRecord(recording, lineId)) {
    return error(409, recording.status === "redo"
      ? "Only the lines the reviewer sent back can be recorded again."
      : "This recording was submitted, so it can no longer change. Start a new recording to record again.");
  }
  // The page loads the script once, when it opens. One that was opened before a release that changed the script
  // still shows the earlier lines: its takes are refused until it is reloaded, so that the text kept with a take
  // (below) is the text its volunteer was shown. A page from before this check sends no checksum at all.
  const { texts, version } = await loadScript(env);
  if (request.headers.get("X-Script-Sha256") !== version) {
    return error(409, "The lines to record have changed since you opened this page. Reload the page, then record "
      + "this line again.", { reload: true });
  }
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
    customMetadata: {
      licence: consent.licence,
      consent_version: consent.consent_version,
      sample_rate: String(header.sampleRate),
      seconds: seconds.toFixed(2),
      peak: peak.toFixed(3),
      checks,
      recorded_at: new Date().toISOString(),
      // what the volunteer read: the script may change later, and a take keeps the words it holds
      text: texts.get(lineId),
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
    if (!consentCurrent(await standingConsent(env, volunteer))) {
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
    // The marker first: a recording that is submitted without one would never reach a reviewer, and could not be
    // submitted again. A marker of a recording that is still open is passed over (handleReview).
    await env.TAKES.put(`queue/${volunteer}/${recordingId}`, "", { customMetadata: { submitted_at: now } });
    await writeJson(env, key, submitted);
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

// reviewer: the id of the reviewer who is signed in.
async function handleReview(request, env, reviewer, rest) {
  const method = request.method;
  if (rest === "" && method === "GET") {
    const markers = await listAll(env, "queue/", { include: ["customMetadata"] });
    const waiting = await Promise.all(markers.map(async (marker) => {
      const [, volunteer, recordingId] = marker.key.split("/");
      const recording = await readJson(env, `recordings/${volunteer}/${recordingId}/recording.json`);
      if (!recording || recording.status !== "submitted" || await beingErased(env, volunteer)) return false;
      const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
      return {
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
      name: (await standingConsent(env, entry.volunteer))?.credit_name || null,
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
  if (!recording || recording.status !== "submitted" || await beingErased(env, volunteer)) {
    return error(404, "No such submission waiting for review.");
  }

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
  // Nobody decides on their own recording when someone else can: only a site with a single reviewer (the person
  // who runs it, trying it out with their own voice) lets them.
  const reviewers = new Set(listed(env.REVIEWERS));
  if (volunteer === reviewer && reviewers.size > 1) {
    return error(403, "This is your own recording: another reviewer decides on it.");
  }
  // Nothing is accepted for training without its volunteer's consent on record, and still standing.
  if (!(await standingConsent(env, volunteer))) {
    return error(409, "This volunteer has no consent on record, so the recording cannot be reviewed.");
  }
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
    history: [...(recording.history || []), { event: accepted ? "accepted" : "redo_requested", at: now, by: reviewer, lines: accepted ? undefined : result.redo }],
  };
  // The marker first: without it, an accepted recording would count for nothing, and could not be reviewed again.
  // One that an accept left when it stopped half-way goes, if the lines are sent back now.
  const marker = `accepted/${volunteer}/${recordingId}`;
  if (accepted) {
    const seconds = takes.filter((take) => reviewed.review[take.id]?.status === "good").reduce((sum, take) => sum + take.seconds, 0);
    await env.TAKES.put(marker, "", {
      customMetadata: { seconds: seconds.toFixed(1), session: String(recording.session) },
    });
  } else await env.TAKES.delete(marker);
  await writeJson(env, key, reviewed);
  await env.TAKES.delete(`queue/${volunteer}/${recordingId}`);
  if (accepted) await updateMilestones(env);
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
  // an address with no account has nothing but, perhaps, an invitation and sign-in codes
  const volunteer = await findVolunteer(env, email);
  const kept = (key) => (volunteer ? readJson(env, key) : null);
  const seen = await kept(`volunteers/${volunteer}/seen.json`);
  const unused = await kept(unusedKey(volunteer));
  const answers = volunteer ? await answersKept(env, volunteer) : { trainings: [], model_tests: [] };
  const recordings = await Promise.all((volunteer ? await recordingsOf(env, volunteer) : []).map(async (recording) => ({
    ...forVolunteer(recording),
    takes: (await takesOf(env, volunteer, recording.id, { details: true })).map((take) => ({
      ...take, url: `/api/recordings/${recording.id}/takes/${take.id}`,
    })),
  })));
  return {
    exported_at: new Date().toISOString(),
    email,
    invited_at: (await invitations(env)).find((invite) => invite.email === email)?.invited_at || null,
    consent: await kept(`volunteers/${volunteer}/consent.json`),
    invitation_ended_at: (await kept(endedKey(volunteer)))?.ended_at || null,
    // every answer to "include me" and about a model: what was shown, when, for which model file, and what the site
    // noted beside them (when they were asked and reminded, when they first heard the model)
    trainings: answers.trainings,
    model_tests: answers.model_tests,
    recordings,
    sign_ins: await sessionsOf(env, email),
    sign_in_codes_sent_at: await codesSentTo(env, email),
    last_sign_in_month: seen?.month || null,
    // when the e-mail about an unused account was sent, if it was (removeInactive)
    unused_account_warning_sent_at: seen?.warned_at || null,
    // the same for unused recordings, and when an admin noted that they are to be kept (removeUnused)
    unused_recordings_warning_sent_at: unused?.warned_at || null,
    asked_to_keep_at: unused?.kept_at || null,
    // only for someone who deleted their account before and came back: the record of that deletion
    earlier_erasure: await kept(`erasures/${volunteer}.json`),
  };
}

// Writes the record of a deleted account, with the site's mark (storage.js): the second copy of the storage
// follows a record only if it carries that mark, and only for a while after it was written.
async function writeMarker(env, marker, now = Date.now()) {
  const mark = await erasureMark(await erasureMarkKey(env), marker.volunteer, new Date(now).toISOString());
  await env.TAKES.put(`erasures/${marker.volunteer}.json`, JSON.stringify(marker), { plainMetadata: { erased: mark } });
}

// The consent of a volunteer as it stands, or null. A consent from before their account was deleted is over
// from the moment the record of the deletion is written (erasures.js), also while its own record is still in
// the storage: a deletion can stop half-way, and nobody may go on recording, or be reviewed, under a consent
// that has ended. Accepting the terms again starts a new one.
async function standingConsent(env, volunteer) {
  const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
  if (!consent) return null;
  return isAfter(await erasureOf(env, volunteer), consent.accepted_at) ? consent : null;
}

// Whether this address still leads to the volunteer, checked just before a request of it writes their consent:
// a session of an address that an admin let go (changeAddress) writes nothing. The record then names the address
// the request is from, which is the account's own (only addresses tied to it reach it): so a change of address
// that was left unfinished is finished by the person's next change of their consent.
const stillTheirs = async (env, volunteer, email) => await volunteerOf(env, email) === volunteer;

const moved = () => error(401, "The e-mail address of your account was changed. Sign in with the new one.");

// Whether this volunteer's account is being deleted, or was: the record is written and they have not accepted
// the terms again since. What the storage still holds of them then is only waiting for the daily clean-up, and
// is nobody's to listen to any more.
async function beingErased(env, volunteer) {
  return Boolean(await erasureOf(env, volunteer)) && !(await standingConsent(env, volunteer));
}

// Deletes the recordings a volunteer started before `since` (milliseconds), with their takes and their queue and
// accepted markers: what an erasure of that moment had to delete. keepNewer: what was started after it stays
// (someone who came back). A recording that lost its recording.json (a deletion that stopped half-way leaves
// takes like that) is dated by its newest take. With keepNewer, also deletes what is kept beside their account from
// before then: answers, invitations to a model test, what was noted about e-mails to them, an ended invitation (without
// it, the caller deletes everything under volunteers/<volunteer>/). Returns how many stored objects were deleted.
async function removeFromBefore(env, volunteer, since, keepNewer) {
  const byRecording = new Map();
  for (const { key } of await listAll(env, `recordings/${volunteer}/`)) {
    const id = key.split("/")[2];
    byRecording.set(id, [...(byRecording.get(id) || []), key]);
  }
  const kept = new Set();
  const gone = [];
  for (const [id, names] of byRecording) {
    let newer = false;
    if (keepNewer) {
      const recording = await readJson(env, `recordings/${volunteer}/${id}/recording.json`);
      const times = recording ? [recording.created_at]
        : (await takesOf(env, volunteer, id, { details: true })).map((take) => take.recorded_at);
      newer = times.some((time) => Date.parse(time) > since);
    }
    if (newer) kept.add(id);
    else gone.push(...names);
  }
  for (const prefix of [`queue/${volunteer}/`, `accepted/${volunteer}/`]) {
    const names = (await listAll(env, prefix)).map((object) => object.key);
    gone.push(...names.filter((name) => !kept.has(name.split("/")[2])));
  }
  if (keepNewer) {
    for (const { key } of await listAll(env, `volunteers/${volunteer}/`)) {
      if (DATED.test(key) && !(timeOf(await readJson(env, key)) > since)) gone.push(key);
    }
  }
  await env.TAKES.delete(gone);
  return gone.length;
}

// What is kept beside an account and belongs to one time here: not the consent and the month of the last sign-in,
// which are looked at by themselves.
const DATED = /^volunteers\/[0-9a-f]{16}\/(?:trainings\/|model-tests\/|ended\.json$|unused\.json$)/;

// When such an object was last written, as far as it says (milliseconds); without any time, it counts as old.
const timeOf = (record) => Math.max(...["at", "opened_at", "asked_at", "closed_at", "ended_at", "warned_at", "kept_at"]
  .map((name) => Date.parse(record?.[name])).filter((time) => !Number.isNaN(time)));

// What the receipt of a deletion says of the withdrawal and of the proof of consent, from the deletion's record.
function proofFields(marker) {
  const earlierProof = marker.earlier?.findLast((entry) => entry.consent);
  return {
    ...(marker.withdrawn_at ? { withdrawn_at: marker.withdrawn_at } : {}),
    // a proof of the consent that ends now; or only one of an earlier time here, with the day that time ended
    proof_kept: Boolean(marker.consent),
    ...(marker.consent?.model_tests ? { answers_kept: true } : {}),
    ...(!marker.consent && earlierProof ? { earlier_proof_at: earlierProof.erased_at } : {}),
  };
}

// Erases the person with this e-mail address: consent, recordings, reviews, invitation, codes and sessions.
// reason: "withdrawn" (they asked: a withdrawal of consent), "ended" (an admin ended their invitation), "inactive"
// (nobody signed in for a long time) or "unused" (their recordings stayed unused for a long time). volunteer: their identifier, where the caller has it (a request
// of theirs, the end of their invitation, the daily clean-up): the address need not lead to it any more by the
// time this runs (changeAddress). admin.js has only the address. Returns what the receipt of the deletion says (erasureMail):
// {deleted: how many stored objects were deleted, erased_at, deleted_at, reason, withdrawn_at, proof_kept,
// pending, ...}. The caller sends the receipt; nothing here keeps the address.
//
// In this order:
// 1. The record, erasures/<volunteer>.json, without e-mail or name: the id, the time and the reason, so that
//    copies downloaded for training are deleted too (quenya_tts.volunteers). If recordings of theirs were
//    accepted, and so may be in a trained model, it also keeps what they had agreed to and when, and their answers
//    about models in step 2: the proof of consent the Privacy Notice says is kept for as long as such models are
//    published, and for unpublished_model_months if none ever was (finishErasure). If this fails, nothing
//    has happened, and the caller hears it. Once it is written the erasure is promised, and their consent is
//    over at that moment: nothing can be recorded, submitted or accepted under it any more (standingConsent).
// 2. The admins are told, when accepted recordings are part of it or a deletion by the site has now become a
//    withdrawal (erasureNotice): only after a withdrawal must a published model stop being offered, and the
//    reason in the record tells the training side which it was. A model that is not published yet never will
//    be, whatever the reason: it needs a yes from this person (consent.js).
// 3. The invitation is taken off the list (unless it was made after this erasure began: an admin inviting the
//    person again), and every session is deleted. Both are over already: the record ended them (maySignIn in
//    auth.js).
// 4. Everything stored is deleted, the consent first.
// Nothing stops steps 3 and 4: each is tried, and what the storage refuses is finished by the daily clean-up
// (finishErasures). The answer then says "pending", and so does the receipt.
//
// A record that is already there:
// - of someone who accepted the terms again since (they came back): this is a new erasure. The earlier one,
//   if it kept a proof, moves to the record's "earlier" list.
// - with a proof, of someone who did not: the same erasure, interrupted or asked for again. It keeps its time
//   (the month for a published model runs from it).
// - without a proof: only the note of a deletion. A new deletion (there is something to delete) gives it a
//   new time, so that it is kept its 30 days from now.
// The reason changes only one way: when the person themselves asks after the site had deleted the account for
// another reason, that deletion becomes a withdrawal, from now (withdrawn_at), in the record and in its
// "earlier" list alike, because from now a published model must go.
//
// Nothing else of this volunteer may be written while this runs, or it would stay behind: the API runs every
// change to a volunteer's data, and the erasure itself, one at a time (handleApi). admin.js runs in a process of
// its own and cannot take part in that; it is for people who cannot sign in, so who are not recording meanwhile.
export async function eraseVolunteer(env, email, { now = new Date(), reason = "withdrawn", volunteer: known = null } = {}) {
  const volunteer = known || await volunteerId(env, email);
  const consent = await readJson(env, `volunteers/${volunteer}/consent.json`);
  const previous = await readJson(env, `erasures/${volunteer}.json`);
  // everything there is to delete, found before the record is written
  const keys = [];
  for (const prefix of [`volunteers/${volunteer}/`, `queue/${volunteer}/`, `accepted/${volunteer}/`, `recordings/${volunteer}/`]) {
    keys.push(...(await listAll(env, prefix)).map((object) => object.key));
  }
  const accepted = keys.some((key) => key.startsWith(`accepted/${volunteer}/`));
  const recordings = keys.filter((key) => key.startsWith("recordings/") && key.endsWith("/recording.json")).length;
  const invited = (await listInvites(env)).includes(email.trim().toLowerCase());
  const something = keys.length > 0 || invited;
  const cameBack = Boolean(previous && consent && isAfter(previous, consent.accepted_at));
  const same = Boolean(previous) && !cameBack;
  const keepsTime = same && (Boolean(previous.consent || previous.earlier) || !something);
  const stamp = now.toISOString();
  const marker = keepsTime
    ? { volunteer, erased_at: previous.erased_at, reason: previous.reason || reason }
    : { volunteer, erased_at: stamp, reason };
  const nowWithdrawn = keepsTime && marker.reason !== "withdrawn" && reason === "withdrawn";
  if (nowWithdrawn) {
    marker.reason = "withdrawn";
    marker.withdrawn_at = stamp;
  } else if (keepsTime && previous.withdrawn_at) {
    marker.withdrawn_at = previous.withdrawn_at;
  }
  if (consent && accepted) {
    // An earlier try of this same erasure may have deleted some answers already: its record has them all.
    const tests = (same && previous.consent?.model_tests) || await answersAboutModels(env, volunteer, cameBack ? previous : null);
    marker.consent = consentProof(consent, tests);
  }
  else if (keepsTime && previous.consent) marker.consent = previous.consent;
  let earlier = [...(previous?.earlier || []), ...(cameBack && previous.consent ? [{
    erased_at: previous.erased_at,
    reason: previous.reason || "withdrawn",
    ...(previous.withdrawn_at ? { withdrawn_at: previous.withdrawn_at } : {}),
    consent: previous.consent,
  }] : [])];
  // The person asks now: what the site had deleted of theirs for another reason before is withdrawn from now too.
  let earlierWithdrawn = false;
  if (reason === "withdrawn") {
    earlier = earlier.map((entry) => {
      if (!entry.consent || (entry.reason || "withdrawn") === "withdrawn") return entry;
      earlierWithdrawn = true;
      return { ...entry, reason: "withdrawn", withdrawn_at: stamp };
    });
  }
  if (earlier.length) marker.earlier = earlier;
  // When this record was last written by an erasure that had something to do, if that is later than erased_at:
  // what is older than that moment is its to delete, and an invitation or a consent newer than it is someone
  // coming back (finishErasures). Asking again when nothing is left changes nothing in the record.
  const written = something || nowWithdrawn || earlierWithdrawn || !previous ? stamp : writtenAt(previous);
  if (written !== marker.erased_at) marker.written_at = written;
  const erased = {
    deleted: keys.length,
    erased_at: marker.erased_at,
    // when this deletion happened, for the receipt: now, unless nothing at all was left to do
    deleted_at: something || nowWithdrawn || earlierWithdrawn ? stamp : marker.erased_at,
    ...(same ? { already_erased_at: previous.erased_at } : {}),
    reason: marker.reason,
    ...proofFields(marker),
    // The admins have something to do when accepted recordings go with this erasure (also when an earlier try
    // had begun it and this one finds a consent or recordings left), or when a deletion by the site has now
    // become a withdrawal.
    notify: (Boolean(marker.consent) && (accepted || nowWithdrawn || (same && (Boolean(consent) || recordings > 0))))
      || earlierWithdrawn,
    had_consent: Boolean(consent) || (same && Boolean(marker.consent)),
    // its own record went before: with an earlier try, or when the site deleted the account
    ...(!consent && same && marker.consent ? { consent_gone_before: true } : {}),
    recordings,
    credit_name: Boolean(consent?.credit_name),
    // reviewers and admins are named in the site's settings, not invited: they can still sign in
    still_listed: isPrivileged(env, email),
  };
  // 1. the record; 2. the admins
  await writeMarker(env, marker, now.getTime());
  const notice = erasureNotice(erased);
  // "told": a promise of what became of the admins' notice (null when there is none), for admin.js. Not listed
  // with the rest: it is no part of what the receipt says.
  Object.defineProperty(erased, "told", {
    value: notice ? noticeAdmins(env, notice, "the admins could not be told of a deletion") : null,
  });
  // 3. the invitation, and every session of this address; 4. the data, the consent first (it is the first name
  // in the list), so that whatever follows the training download finds no consent
  const steps = [
    ["invitation", () => endInviteBefore(env, email, now.getTime())],
    ["sessions", () => endSessions(env, email)],
    ["data", () => env.TAKES.delete(keys)],
  ];
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (err) {
      // no name or address here; the daily clean-up finishes it, and tells the admins if it cannot
      console.error(`an erasure could not be finished at once: ${/^storage: /.test(err?.message || "") ? err.message : err?.code || err?.name || "error"}`);
      erased.pending = true;
      // the address stays on the list until the clean-up takes it off, and that sends one more receipt
      if (what === "invitation") erased.pending_invitation = true;
    }
  }
  forgetStats(env);
  return erased;
}

// What the proof of consent keeps of step 2: every answer about a model as it was stored, by test, with the time the
// model was first heard. after: the record of an earlier deletion; what is from before it belongs to that one.
async function answersAboutModels(env, volunteer, after) {
  return (await answersKept(env, volunteer)).model_tests
    .map(({ test, heard, answers }) => ({ test, heard_at: heard?.at || null, answers: answers.filter((one) => isAfter(after, one.at)) }))
    .filter(({ answers }) => answers.length);
}

// The receipt of a consent: what they agreed to, how to withdraw, their other rights. Sent after the answer, so
// that a slow or failing mail server does not get in the way of the consent, which is stored either way; tried
// again after a minute and after ten more. Not sent once the consent is gone (the account was deleted
// meanwhile): the deletion receipt is the last e-mail.
function sendReceipt(env, consentKey, record, origin) {
  const receipt = receiptMail(record, origin);
  const send = async () => {
    if (await readJson(env, consentKey)) await env.sendMail(receipt);
  };
  later(() => withRetries(send, env.receiptRetryMs || RECEIPT_RETRY_MS), "a consent receipt could not be sent");
}

// Sends a notice to each of these admins, each tried again by itself, so that nobody gets it twice because
// another one failed. Returns {left: those it could not reach, error: of the last failure}.
async function sendNotice(env, notice, to, retries) {
  const left = [];
  let error;
  await Promise.all(to.map(async (address) => {
    try {
      await withRetries(() => env.sendMail({ to: address, subject: notice.subject, text: notice.text }), retries);
    } catch (err) {
      left.push(address);
      error = err;
    }
  }));
  return { left, error };
}

// Tells the admins of something they must act on within a time limit (a published model that must go), without
// making anyone wait. The notice names nobody. It is kept in the storage until every admin has it: each is
// tried again if the mail server is down, and what is still not sent then is sent by the daily clean-up
// (sendNotices), also after the server was restarted.
// Returns a promise of what became of it, for a caller that wants to say so (admin.js): {sent: every admin has
// it, kept: it waits in the storage for the clean-up, nobody: no admin is named in the site's settings}.
function noticeAdmins(env, notice, failure) {
  const to = listed(env.ADMINS);
  if (!to.length) return Promise.resolve({ sent: false, kept: false, nobody: true });
  let report;
  const outcome = new Promise((resolve) => { report = resolve; });
  later(async () => {
    const result = { sent: false, kept: false };
    try {
      const key = `notices/${crypto.randomUUID()}.json`;
      const waiting = { subject: notice.subject, text: notice.text, created_at: new Date().toISOString() };
      // if the storage refuses this too, the e-mail is still tried now
      const kept = await writeJson(env, key, { ...waiting, to }).then(() => true, () => false);
      const { left, error } = await sendNotice(env, notice, to, env.receiptRetryMs || RECEIPT_RETRY_MS);
      result.sent = left.length === 0;
      result.kept = kept && left.length > 0;
      if (kept) await settleNotice(env, key, waiting, left);
      if (left.length) throw error;
    } finally {
      report(result);
    }
  }, failure);
  return outcome;
}

// The kept notices this process has sent to everyone it had to. If the storage then refused to delete or to mark
// one, this is what keeps the daily clean-up from sending it again and again.
const sentNotices = new Set();

// After a try: a kept notice is deleted when everyone has it, or keeps those who do not. A storage that refuses
// the deletion gets it marked as sent (to: []) instead; one that refuses that too leaves it, remembered above.
async function settleNotice(env, key, notice, left) {
  if (left.length) {
    await writeJson(env, key, { ...notice, to: left }).catch(() => {});
    return;
  }
  sentNotices.add(key);
  await env.TAKES.delete(key).catch(() => writeJson(env, key, { ...notice, to: [] })).catch(() => {});
}

const NOTICE_ALARM_DAYS = 3;

// Sends the notices that could not be sent to every admin before (noticeAdmins). server.js runs this every day,
// and when it starts. Each notice by itself, so that one that cannot be read or sent does not hold back the
// others; then the first failure is thrown, so that server.js tells the admins. That includes a notice an admin's
// mailbox has refused for more than NOTICE_ALARM_DAYS days: the other admins should know, and can pass it on.
// Returns how many notices are still waiting.
export async function sendNotices(env, now = Date.now()) {
  const admins = listed(env.ADMINS);
  let waiting = 0;
  const failures = [];
  for (const { key } of await listAll(env, "notices/")) {
    try {
      waiting += await sendKeptNotice(env, key, admins, now);
    } catch (err) {
      waiting += 1;
      failures.push(err);
    }
  }
  if (failures.length) throw failures[0];
  return waiting;
}

// Whether reading an object failed because of what it holds (damaged, or not written by this site: storage.js
// says so in these words), and not because the storage did not answer.
const cannotBeRead = (err) => err instanceof SyntaxError
  || /^not an encrypted object|^a stored \w+ does not open|^a stored object has no sealed metadata/.test(err?.message || "");

// One kept notice. Returns 1 while it waits, 0 when it is done with.
async function sendKeptNotice(env, key, admins, now) {
  let notice;
  try {
    notice = await readJson(env, key);
  } catch (err) {
    // Damaged, or not written by this site: it can never be sent. It goes, and the failure is reported this
    // once. A storage that did not answer is another matter: the notice stays, and is tried again tomorrow.
    if (cannotBeRead(err)) await env.TAKES.delete(key).catch(() => {});
    throw err;
  }
  if (!notice?.subject || !Array.isArray(notice.to)) {
    await env.TAKES.delete(key);
    return 0;
  }
  // nobody to send it to (ADMINS is empty, by mistake surely): it waits until someone is named
  if (!admins.length) return 1;
  const age = now - Date.parse(notice.created_at);
  if (age < 3600 * 1000) return 1; // it may still be on its way
  // Those who have not had it and are admins now. If none of them is an admin any more, it goes to whoever is:
  // the deadline in it must reach someone.
  let to = notice.to.filter((address) => admins.includes(address));
  if (notice.to.length && !to.length) to = admins;
  const { left } = to.length && !sentNotices.has(key) ? await sendNotice(env, notice, to, []) : { left: [] };
  await settleNotice(env, key, notice, left);
  if (!left.length) return 0;
  if (age > NOTICE_ALARM_DAYS * DAY_MS) {
    // the kind of failure is all that server.js writes down and passes on: this says it in words
    throw Object.assign(new Error("a notice is not delivered"), {
      code: `the mailbox of an admin has not taken a notice about a deletion for more than ${NOTICE_ALARM_DAYS} days: `
        + "check ADMINS in the site's settings, and pass the notice on by hand",
    });
  }
  return 1;
}

// How many notices to the admins are not sent to all of them yet (the tests ask).
export async function noticesWaiting(env) {
  return (await listAll(env, "notices/")).length;
}

// After an erasure: e-mails the receipt to the person, without making anyone wait. It is tried again if the mail
// server is down; the address is held in memory until then, and nowhere after. (The admins were told by
// eraseVolunteer itself, at once.)
function afterErasure(env, email, erased, { origin, by }) {
  const receipt = erasureMail(email, erased, { origin, by });
  later(() => withRetries(() => env.sendMail(receipt), env.receiptRetryMs || RECEIPT_RETRY_MS), "a deletion receipt could not be sent");
}

// When an invitation ends and its owner never accepted the terms, nothing is kept under their identifier any
// more: then the address is tied to it no longer. Not while the record of a deleted account is kept under it (the
// address stays tied for as long as that record: addresses.js), and not for a reviewer or admin, who can still
// sign in.
async function untieIfUnused(env, email, volunteer) {
  if (isPrivileged(env, email) || await erasureOf(env, volunteer)) return;
  await forgetAddress(env, email);
}

const endedKey = (volunteer) => `volunteers/${volunteer}/ended.json`;
const unusedKey = (volunteer) => `volunteers/${volunteer}/unused.json`;

// An admin invites someone. Whoever's invitation had ended while their data was kept can sign in again.
async function invite(env, target) {
  const invites = await changeInvite(env, target, true);
  const volunteer = await volunteerOf(env, target);
  if (volunteer) await env.TAKES.delete([endedKey(volunteer)]);
  return invites;
}

// An admin ends someone's invitation. If that person has accepted the terms, the admin must say what happens to
// their data: "erase" (what Delete my account does) or "keep" (consent and recordings stay, but the recordings are
// unused from that day: a model with them would need their yes in step 2, and they cannot sign in to give it). The day is
// noted in ended.json: the rule for unused recordings (removeUnused) counts from it. It is written before the
// invitation ends, so that an ended invitation without its day cannot exist; a new invitation deletes it. But a model
// test they were in, whose model is not published, ends for good (endTestsOf): a new invitation does not bring it back.
// Either way the person is told by e-mail, because they can no longer sign in to see or delete it themselves.
// Someone who never accepted the terms has nothing but the invitation, which simply ends.
function endInvitation(env, target, data, origin) {
  const retries = env.receiptRetryMs || RECEIPT_RETRY_MS;
  // targetId: none when nobody has signed in with this address, so that nothing is kept under it
  return inTurnOf(env, target, async (targetId) => {
    // a consent that a deletion has already ended is nothing to keep: the invitation simply ends, and the daily
    // clean-up finishes that deletion
    const hasData = Boolean(targetId && await standingConsent(env, targetId));
    if (hasData && !["erase", "keep"].includes(data)) {
      return error(409, "This person has accepted the terms. Say whether their data is erased or kept.", { has_data: true });
    }
    if (hasData && data === "erase") {
      const erased = await eraseVolunteer(env, target, { reason: "ended", volunteer: targetId });
      afterErasure(env, target, erased, { origin, by: "ended" });
      return json({ invites: await listInvites(env), erased: true, ...(erased.pending ? { pending: true } : {}) });
    }
    // a reviewer or admin is named in the site's settings and can still sign in
    if (hasData && !isPrivileged(env, target)) {
      if (!(await readJson(env, endedKey(targetId)))) {
        await writeJson(env, endedKey(targetId), { ended_at: new Date().toISOString() });
      }
      await endTestsOf(env, targetId);
    }
    const invites = await changeInvite(env, target, false);
    if (!(await isInvited(env, target))) await endSessions(env, target);
    if (hasData) {
      const notice = invitationEndedMail(target);
      later(() => withRetries(() => env.sendMail(notice), retries), "a notice about an ended invitation could not be sent");
    } else if (targetId) {
      // nothing but the month of a sign-in can be left of someone who never accepted the terms
      const left = (await listAll(env, `volunteers/${targetId}/`)).map((object) => object.key);
      if (left.length) await env.TAKES.delete(left);
      await untieIfUnused(env, target, targetId);
    }
    return json({ invites });
  });
}

// Changes the e-mail address of an account, for someone whose address is wrong or is no longer theirs. Only
// admin.js calls it, after the person asked by e-mail: no page of the site changes an address, so a sign-in that
// someone else got hold of, an admin's included, cannot hand an account to another address.
// It is made while the site is stopped (admin.js refuses otherwise): the storage has no atomic updates, so the
// site and this process could each write what the other had just changed. Nobody uses the account meanwhile.
// Nothing kept under the volunteer's identifier is moved or renamed. What names the address changes, in this
// order:
// 1. the new address is tied to the account (addresses.js): from here both addresses lead to it;
// 2. the invitation passes to the new address, with its time, if the old address had one;
// 3. the sign-in codes and sessions of the old address are deleted;
// 4. the consent record names the new address, and notes when (address_changed_at): the site's e-mails go there
//    from now on;
// 5. the old address leads nowhere: invited again later, it starts as someone new.
// A run that stops half-way is finished by running it again with the same two addresses; so is a consent that
// names the old address again (an older one put back), which the daily clean-up reports (removeInactive).
// Refused: an address without an account; someone who never accepted the terms, or whose account was deleted
// (there is nothing to carry over: the invitation is changed instead); a new address that has an account of its
// own. Returns {error}, the reason in words for the admin, or {volunteer, accepted_at, invited, was_invited,
// still_listed}: whether the new address may sign in now (invited, or named in the site's settings), whether the
// old one could, and whether the old one still can, as someone new, because the settings name it.
export async function changeAddress(env, from, to, { now = new Date() } = {}) {
  const [old, fresh] = [from, to].map((email) => (typeof email === "string" ? email.trim().toLowerCase() : ""));
  if (!validEmail(old) || !validEmail(fresh)) return { error: "Both must be e-mail addresses." };
  if (old === fresh) return { error: "The new address is the same as the old one." };
  const byOld = await findVolunteer(env, old);
  const byNew = await findVolunteer(env, fresh);
  const ownAccount = { error: "The new address has an account of its own. Two accounts cannot be put together: one of "
    + "them has to be erased first." };
  if (byOld && byNew && byOld !== byNew) return ownAccount;
  const volunteer = byOld || byNew;
  if (!volunteer) {
    return { error: "Nobody has signed in with the old address, so it has no account. If it is invited, end that "
      + "invitation on the site and invite the new address." };
  }
  const consentKey = `volunteers/${volunteer}/consent.json`;
  const consent = await standingConsent(env, volunteer);
  if (!consent) {
    return { error: "This person never accepted the terms, or their account was deleted: there is nothing to carry "
      + "over. End the invitation of the old address on the site and invite the new one." };
  }
  if (!byOld) {
    // Only the new address leads to the account: it has that address already, or its consent still names the old
    // one (a change that stopped, or an older consent put back), which this run finishes. A consent that names a
    // third address is someone else's.
    if (consent.email === fresh) return { error: "The account has the new address already: there is nothing to change." };
    if (consent.email !== old) return ownAccount;
  }
  if (![old, fresh].includes(consent.email)) {
    return { error: "The consent of this account names another address than these two. Nothing was changed." };
  }
  const wasInvited = (await listInvites(env)).includes(old) || isPrivileged(env, old);
  if (!byNew) await tieAddress(env, fresh, volunteer, now.getTime());
  await moveInvite(env, old, fresh);
  await endSessions(env, old);
  if (consent.email === old) {
    await writeJson(env, consentKey, {
      ...consent, email: fresh, address_changed_at: [...(consent.address_changed_at || []), now.toISOString()],
    });
  }
  await forgetAddress(env, old);
  return {
    volunteer, accepted_at: consent.accepted_at, invited: await isInvited(env, fresh), was_invited: wasInvited,
    still_listed: isPrivileged(env, old),
  };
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
  // the person this request is from, settled here for the whole request
  const volunteer = await signedInVolunteer(request, env, email);
  if (!volunteer) return error(401, "Not signed in.");
  if (["GET", "HEAD"].includes(request.method)) return handleSignedIn(request, env, email, volunteer);
  // Changing the invitation list changes nothing of the admin who does it; where it erases someone, it takes
  // that person's turn itself (endInvitation).
  if (pathname === "/api/admin/invites") return handleSignedIn(request, env, email, volunteer);
  // A sentence of a model test can take more than a minute to read. It takes this person's turn itself, once there is
  // audio (readSentence in model-tests.js).
  if (isReading(pathname)) return handleSignedIn(request, env, email, volunteer);
  // Whatever changes a volunteer's data runs one at a time for that volunteer, the erasure included: so an upload
  // or a review still under way cannot write something back after "Delete my account" has deleted everything.
  // A review changes the data of the volunteer under review, not the reviewer's.
  const reviewed = /^\/api\/review\/([0-9a-f]{16})\//.exec(pathname);
  const key = `volunteer:${reviewed ? reviewed[1] : volunteer}`;
  const waited = busy(key);
  return oneAtATime(key, async () => {
    // whoever had to wait may have been erased meanwhile, or their account given another address
    if (waited && (!(await volunteerEmail(request, env)) || await volunteerOf(env, email) !== volunteer)) {
      return error(401, "Not signed in.");
    }
    return handleSignedIn(request, env, email, volunteer);
  });
}

async function handleSignedIn(request, env, email, volunteer) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  const consentKey = `volunteers/${volunteer}/consent.json`;

  if (path === "/api/me" && method === "GET") {
    const consent = await standingConsent(env, volunteer);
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
    // a consent that a deletion has ended is not carried into the new one: it starts from nothing
    const previous = await standingConsent(env, volunteer);
    if (consentCurrent(previous)) return error(409, "You already accepted the current terms.");
    const record = consentRecord(await requestJson(request), email, previous);
    if (record.error) return error(400, record.error);
    // Coming back after a deletion that did not get to its end: the recordings it still had to delete go now,
    // before the new consent. Otherwise an old draft would be offered again, under a consent it was not
    // recorded under.
    if (!(await stillTheirs(env, volunteer, email))) return moved();
    const erasure = await readJson(env, `erasures/${volunteer}.json`);
    if (erasure && await removeFromBefore(env, volunteer, Date.parse(writtenAt(erasure)), true)) forgetStats(env);
    await writeJson(env, consentKey, record);
    sendReceipt(env, consentKey, record, new URL(request.url).origin);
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
    const consent = await standingConsent(env, volunteer);
    if (!consent) return error(403, "Accept the terms first.");
    const name = cleanName(((await requestJson(request)) || {}).credit_name);
    if (name === undefined) return error(400, "The name is too long (80 characters at most).");
    if (!(await stillTheirs(env, volunteer, email))) return moved();
    const updated = { ...consent, email, credit_name: name || null, name_changed_at: new Date().toISOString() };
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
    // The receipt says what was deleted and what is still kept; it is sent after the answer, like the consent's.
    const erased = await eraseVolunteer(env, email, { volunteer });
    afterErasure(env, email, erased, { origin: new URL(request.url).origin, by: "volunteer" });
    // the erasure ended every session of this address; this only clears the browser's cookie
    const out = await signOut(env, request).catch(() => signOut(env, new Request(request.url)));
    // "ended": the address is still on the list (the storage refused the new list), but no longer counts
    const invitation = erased.pending_invitation ? "ended" : "removed";
    return withCookie({ ...out, body: { deleted: true, invitation, receipt: "e-mailed", ...(erased.pending ? { pending: true } : {}) } });
  }

  if (path === "/api/trainings" || path.startsWith("/api/trainings/")) {
    return handleTrainings(request, env, { volunteer, email }, path.slice("/api/trainings".length));
  }

  if (path === "/api/model-tests" || path.startsWith("/api/model-tests/")) {
    return handleModelTests(request, env, { volunteer, email }, path.slice("/api/model-tests".length));
  }

  if (path === "/api/admin/invites") {
    if (!isAdmin(email, env)) return error(403, "Only admins can do this.");
    if (method === "GET") return json({ invites: await listInvites(env) });
    if (method === "POST" || method === "DELETE") {
      const form = (await requestJson(request)) || {};
      if (!validEmail(form.email)) return error(400, "That is not an e-mail address.");
      const target = form.email.trim().toLowerCase();
      if (method === "POST") return json({ invites: await inTurnOf(env, target, () => invite(env, target)) });
      return endInvitation(env, target, form.data, new URL(request.url).origin);
    }
    return error(405, "Method not allowed.");
  }

  if (path === "/api/recordings" && method === "GET") {
    const recordings = await recordingsOf(env, volunteer);
    const withCounts = await Promise.all(recordings.map(async (recording) => ({
      ...forVolunteer(recording),
      recorded: (await takesOf(env, volunteer, recording.id)).length,
    })));
    return json({ recordings: withCounts });
  }

  if (path === "/api/recordings" && method === "POST") {
    if (!consentCurrent(await standingConsent(env, volunteer))) return error(403, "Accept the terms before recording.");
    const session = Number(((await requestJson(request)) || {}).session);
    const { sessions } = await loadScript(env);
    if (!sessions.has(session)) return error(400, "No such session in the script.");
    const open = (await recordingsOf(env, volunteer)).find((r) => r.session === session && r.status === "draft");
    if (open) return json(forVolunteer(open));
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
    return handleReview(request, env, volunteer, path.slice("/api/review".length));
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
  // An invitation made before the times were kept would otherwise never count as unused. Not one of someone
  // whose account was deleted: that invitation ended with the deletion (maySignIn in auth.js), and the daily
  // clean-up takes it off the list (finishErasures). A date of today would bring it back to life.
  await dateInvitations(env, now, async (email) => {
    const volunteer = await volunteerOf(env, email);
    return !(volunteer && await erasureOf(env, volunteer));
  });
  const cutoff = monthsBefore(now, site.unused_invitation_months);
  let removed = 0;
  for (const { email, invited_at: invitedAt } of await invitations(env)) {
    if (!invitedAt || Date.parse(invitedAt) >= cutoff) continue;
    // one at a time with a sign-in or a consent of that person at this very moment. volunteer: none when nobody
    // has signed in with this address
    removed += await inTurnOf(env, email, async (volunteer) => {
      if (volunteer && await readJson(env, `volunteers/${volunteer}/consent.json`)) return 0;
      // invited again a moment ago: that is a new invitation
      if (!(await endInviteBefore(env, email, cutoff))) return 0;
      await endSessions(env, email);
      if (!volunteer) return 1;
      // the month of a sign-in may be left of someone who signed in but never accepted the terms, and what
      // tied their address to an identifier
      const left = (await listAll(env, `volunteers/${volunteer}/`)).map((object) => object.key);
      if (left.length) await env.TAKES.delete(left);
      await untieIfUnused(env, email, volunteer);
      return 1;
    });
  }
  await removeExpired(env, now);
  return removed;
}

const monthsBefore = (now, months) => {
  const date = new Date(now);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.getTime();
};

// The first moment after a month ("2026-12"): someone who signed in during it is counted from its end.
const monthEnd = (month) => {
  const [year, number] = month.split("-").map(Number);
  return Date.UTC(year, number, 1);
};

// Deletes the recordings a volunteer was working on and has not touched for a long time, as the Privacy Notice
// says: drafts nobody recorded in for unused_draft_months, and recordings a reviewer sent back that nobody
// recorded in for unused_redo_months (site.json; 0 switches a rule off). Neither is of use to anyone but its
// volunteer. What waits for review or was accepted stays. server.js runs it every day. Returns how many
// recordings were deleted.
export async function removeOldDrafts(env, now = Date.now()) {
  const cutoffs = {
    draft: site.unused_draft_months ? monthsBefore(now, site.unused_draft_months) : null,
    redo: site.unused_redo_months ? monthsBefore(now, site.unused_redo_months) : null,
  };
  let removed = 0;
  for (const { key } of await listAll(env, "recordings/")) {
    if (!key.endsWith("/recording.json")) continue;
    const [, volunteer, recordingId] = key.split("/");
    // The cut-off that applies if the recording was given to its volunteer before it: when it was started, or
    // when it was sent back. null for a missing time: when in doubt, keep.
    const unusedSince = async () => {
      const recording = await readJson(env, key);
      const cutoff = cutoffs[recording?.status];
      if (!cutoff) return null;
      const given = recording.status === "redo" ? recording.reviewed_at : recording.created_at;
      return Date.parse(given) < cutoff ? cutoff : null;
    };
    if (!(await unusedSince())) continue;
    // not while its volunteer records in it or submits it
    removed += await oneAtATime(`volunteer:${volunteer}`, async () => {
      const cutoff = await unusedSince();
      if (!cutoff) return 0;
      const takes = await takesOf(env, volunteer, recordingId, { details: true });
      if (!takes.every((take) => Date.parse(take.recorded_at) < cutoff)) return 0;
      await deleteRecording(env, volunteer, recordingId);
      return 1;
    });
  }
  return removed;
}

// Finishes erasures that stopped half-way, and deletes the markers that are no longer needed. server.js runs it
// every day, and when it starts. Returns {finished, markers}.
//
// An erasure writes its record first, then takes the invitation off the list and deletes the sessions, then
// deletes the data (eraseVolunteer). The storage can refuse any of that, or the server can stop in the middle.
// The record has ended all of it already (erasures.js): nobody signs in or records under what is older than it.
// What is left in the storage from before the record is deleted here: the consent, the recordings started
// before it, the sessions started before it, and the invitation it was made under, if that is still on the list.
// What is newer belongs to someone who came back, and is never touched: an invitation made after it, a consent
// accepted after it, recordings started after it. Nobody signs in under an invitation from before the record
// (maySignIn), so a newer consent is never from someone who slipped through. The recordings of someone invited
// again, or named in the site's settings as a reviewer or admin, stay also if their new consent record should
// go missing, which a fault or an intruder in the storage could cause. Of someone who has not come back (no
// consent from after it, no new invitation, not named in the settings) everything goes, whatever its date.
// The record itself is not written again for this: its mark keeps its time, so the second copy follows what is finished
// here only within its usual week after that time, and never because of this.
//
// Who is told: the person gets a receipt when their invitation was still on the list (their first receipt said
// that one more might come, or never left), and so does a reviewer or admin; not someone who has accepted the
// terms again since. The admins are told again when the record keeps a proof of consent, in case the first
// e-mail never left.
//
// A record without a proof of consent belongs to someone none of whose recordings was ever accepted, so no copy
// for training and no model can hold them. It is only needed until the second copy has followed the erasure,
// and is deleted erasure_marker_days after it (site.json; 0 keeps it), also when its volunteer has come back.
// A proof of consent goes unpublished_model_months after the account it belongs to (0 keeps it), unless a model with a
// yes in that proof was published: by then every other model trained on those recordings is deleted too. Without its
// proofs, a record goes like any other.
//
// One record that cannot be finished (the storage keeps refusing something) does not hold back the others: all
// are tried, and then the first failure is thrown, so that server.js tells the admins.
export async function finishErasures(env, now = Date.now()) {
  const done = { finished: 0, markers: 0 };
  // reviewers and admins are named in the site's settings, not invited: volunteer id -> address
  const listedAs = new Map();
  for (const email of [...listed(env.ADMINS), ...listed(env.REVIEWERS)]) {
    const volunteer = await volunteerOf(env, email);
    if (volunteer) listedAs.set(volunteer, email);
  }
  // whose each invited address is (address -> id, or null): asked once for each address
  const owners = new Map();
  // every session with its owner's id: read once, and only if a record is young enough to have sessions from
  // before it
  let sessions;
  const failures = [];
  for (const { key } of await listAll(env, "erasures/")) {
    try {
      const marker = await readJson(env, key);
      const volunteer = marker?.volunteer;
      const since = Date.parse(marker ? writtenAt(marker) : "");
      if (!VOLUNTEER_ID.test(volunteer || "") || key !== `erasures/${volunteer}.json` || Number.isNaN(since)) continue;
      const mayHaveSessions = now - since <= (SESSION_DAYS + 1) * DAY_MS;
      if (mayHaveSessions) sessions ||= await sessionOwners(env);
      const stale = mayHaveSessions ? sessions.filter((session) => session.volunteer === volunteer && !isAfter(marker, session.created_at)) : [];
      await oneAtATime(`volunteer:${volunteer}`, () => finishErasure(env, marker, { key, now, since, stale, listedAs, owners, done }));
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length) throw failures[0];
  return done;
}

// One record's part of finishErasures, inside its volunteer's turn. stale: the sessions from before the record.
async function finishErasure(env, marker, { key, now, since, stale, listedAs, owners, done }) {
  const { volunteer } = marker;
  const consentKey = `volunteers/${volunteer}/consent.json`;
  const consent = await readJson(env, consentKey);
  // read here, not before the loop: an invitation made a moment ago counts
  let invite;
  for (const entry of await invitations(env)) {
    if (!owners.has(entry.email)) owners.set(entry.email, await volunteerOf(env, entry.email));
    if (owners.get(entry.email) === volunteer) invite = entry;
  }
  const stillListed = listedAs.has(volunteer);
  const invitedAgain = Boolean(invite) && isAfter(marker, invite.invited_at);
  const cameBack = Boolean(consent) && isAfter(marker, consent.accepted_at);
  const back = cameBack || invitedAgain || stillListed;
  // the consent from before the erasure, and, for someone who cannot sign in any more, the month of a sign-in
  // that arrived while the account was being deleted
  const own = (await listAll(env, `volunteers/${volunteer}/`)).map((object) => object.key)
    .filter((name) => (name === consentKey ? Boolean(consent) && !cameBack : !back));
  if (own.length) await env.TAKES.delete(own);
  let left = own.length + await removeFromBefore(env, volunteer, since, back);
  // the sessions from before the erasure: they sign nobody in any more, but they hold the address
  if (stale.length) await env.TAKES.delete(stale.map((session) => session.key));
  left += stale.length;
  // The invitation the erasure was made under, if it is still on the list, goes, whoever holds it (not one
  // made since, also not a moment ago). One without a time counts as made before: the list kept no times
  // before v1.0.0, so someone who had come back by then is to be invited again (README, upgrading); what they
  // made since stays.
  const invited = invite && !invitedAgain && await endInviteBefore(env, invite.email, since) ? invite.email : null;
  if (invited) left += 1;
  if (left) {
    done.finished += 1;
    forgetStats(env);
    const erased = {
      erased_at: marker.erased_at,
      deleted_at: writtenAt(marker),
      finished_at: new Date(now).toISOString(),
      reason: marker.reason || "withdrawn",
      ...proofFields(marker),
      // the admins' work: accepted recordings went with this erasure, or it turned an earlier deletion by
      // the site into a withdrawal
      notify: Boolean(marker.consent)
        || (marker.earlier || []).some((entry) => entry.consent && entry.withdrawn_at === writtenAt(marker)),
      // known only if the consent was still there, or its proof is in the record
      had_consent: Boolean(consent) || Boolean(marker.consent),
      ...(!consent && marker.consent ? { consent_gone_before: true, already_erased_at: marker.erased_at } : {}),
      recordings: null, // not known any more: an earlier try had begun
      credit_name: false,
      still_listed: stillListed,
      // The second copy follows a record for a week after it was written. What is finished later than that,
      // or so close to it that the copy's next run may come too late, waits there a week more.
      copy_waits: now - since > site.backup_keep_days * DAY_MS - 25 * 3600 * 1000,
    };
    // Someone whose invitation was still on the list was told that one more e-mail might come, or has none
    // yet. Of a reviewer or admin the site cannot tell: both are told that it is finished. Not someone who
    // has accepted the terms again since: they are back, and this is no news to them.
    const address = cameBack ? null : (invited || listedAs.get(volunteer));
    if (address) afterErasure(env, address, erased, { origin: site.site_url, by: ["ended", "inactive", "unused"].includes(marker.reason) ? marker.reason : "asked" });
    const notice = erasureNotice(erased);
    if (notice) noticeAdmins(env, notice, "the admins could not be told of a deletion");
    return;
  }
  const proofs = { consent: marker.consent, earlier: [] };
  if (marker.consent && await proofIsOver(env, marker, now)) delete proofs.consent;
  for (const entry of marker.earlier || []) {
    if (!(await proofIsOver(env, entry, now))) proofs.earlier.push(entry);
  }
  const days = site.erasure_marker_days;
  if (days && !proofs.consent && !proofs.earlier.length && now - since >= days * DAY_MS) {
    // With the record, the last thing kept under this identifier goes, unless its owner is back: then the address
    // is tied to it no longer (addresses.js). First the address, so that a run that stops between the two
    // leaves a record for the next run to find, not an address tied to nothing.
    if (!back) {
      const tied = await addressKeysOf(env, volunteer);
      if (tied.length) await env.TAKES.delete(tied);
    }
    await env.TAKES.delete(key);
    done.markers += 1;
  } else if (Boolean(marker.consent) !== Boolean(proofs.consent) || proofs.earlier.length !== (marker.earlier?.length || 0)) {
    // One proof is over and the record stays, for another one. Its mark keeps the time the record had: with a new one,
    // the second copy would take this for a new deletion (mirror.js).
    const { consent: ended, earlier, ...rest } = marker;
    await writeMarker(env, {
      ...rest, ...(proofs.consent ? { consent: proofs.consent } : {}), ...(proofs.earlier.length ? { earlier: proofs.earlier } : {}),
    }, since);
  }
}

// Whether a proof of consent ({consent, erased_at}: a record of a deletion, or one of its earlier ones) has had its
// time. Whoever is in a published model said yes to it, so the proof names its test. A time that cannot be read keeps it.
async function proofIsOver(env, { consent, erased_at: erasedAt }, now) {
  const months = site.unpublished_model_months;
  if (!months || !(Date.parse(erasedAt) <= monthsBefore(now, months))) return false;
  for (const { test } of consent?.model_tests || []) {
    if (await env.TAKES.get(`model-tests/${test}-published.json`)) return false;
  }
  return true;
}

// Ends accounts nobody uses, as the Privacy Notice says: someone who has not signed in for
// inactive_account_months (site.json; 0 switches this off) gets an e-mail that says so. If they still have not
// signed in inactive_warning_days later, their account is erased like any other, with a receipt. Signing in
// takes the warning back (auth.js). Someone whose invitation was ended, and whose data was kept, cannot sign in:
// their e-mail says to write instead, and the admin notes their answer with "admin.js keep". Nobody is warned while a
// warning about unused recordings runs (removeUnused): one date at a time. server.js runs it every day. Returns
// {warned, erased}.
//
// One account that cannot be handled (its e-mail does not leave, the storage refuses something) does not hold
// back the others: all are tried, and then the first failure is thrown, so that server.js tells the admins.
export async function removeInactive(env, now = Date.now()) {
  const done = { warned: 0, erased: 0 };
  if (!site.inactive_account_months) return done;
  const failures = [];
  const cutoff = monthsBefore(now, site.inactive_account_months);
  const wait = site.inactive_warning_days * DAY_MS;
  const reached = await reachedIds(env);
  for (const { key } of await listAll(env, "volunteers/")) {
    if (!key.endsWith("/consent.json")) continue;
    const [, volunteer] = key.split("/");
    try {
      await oneAtATime(`volunteer:${volunteer}`, async () => {
        const consent = await readJson(env, key);
        if (!consent?.email) return;
        // The address a consent names leads to that account. If it leads nowhere and no other address leads to
        // the account, its tie went missing: it is tied again (addresses.js), so that someone who cannot sign in
        // is not taken for someone who never does. Anything else is out of step: nobody is e-mailed and nothing
        // is deleted on a guess, and the admins hear of it. Checked for every account, every day.
        let tied = await volunteerOf(env, consent.email);
        if (!tied && !reached.has(volunteer)) tied = await findVolunteer(env, consent.email);
        if (tied && tied !== volunteer) throw new Error("storage: the address in a consent is tied to another account");
        // Another address leads to this account and its consent names one that leads nowhere: a change of address
        // was left unfinished, or an older consent was put back (a restore). Nobody is e-mailed at that address.
        // Running the change again with the same two addresses finishes it; so does the person's next change of
        // their consent, made with the new address.
        if (!tied) {
          throw new Error("storage: a change of address is unfinished (a consent names an address that no longer "
            + "leads to its account): run admin.js address again with the same two addresses");
        }
        // over already: a deletion ended it and has not got as far as removing it (finishErasures does)
        if (!isAfter(await erasureOf(env, volunteer), consent.accepted_at)) return;
        const seenKey = `volunteers/${volunteer}/seen.json`;
        const seen = (await readJson(env, seenKey)) || {};
        // the last sign of life: the end of the month of the last sign-in, or the consent
        const last = Math.max(seen.month ? monthEnd(seen.month) : 0, Date.parse(consent.accepted_at) || 0);
        if (last >= cutoff) return;
        // A warning counts for twice its waiting time only. An older one was never followed by a run of this
        // (the site was off), or is not from now at all (an old record put back into the storage): either way
        // the person is told again before anything is deleted.
        const warnedFor = seen.warned_at ? now - Date.parse(seen.warned_at) : NaN;
        if (!warningRuns(seen.warned_at, now)) {
          if (warningRuns((await readJson(env, unusedKey(volunteer)))?.warned_at, now)) return;
          const eraseOn = new Date(now + wait).toISOString();
          await env.sendMail(inactivityMail(consent.email, {
            since: seen.month || consent.accepted_at.slice(0, 7), eraseOn, canSignIn: await isInvited(env, consent.email),
          }));
          await writeJson(env, seenKey, { ...seen, warned_at: new Date(now).toISOString() });
          done.warned += 1;
        } else if (warnedFor >= wait) {
          const erased = await eraseVolunteer(env, consent.email, { now: new Date(now), reason: "inactive", volunteer });
          done.erased += 1;
          afterErasure(env, consent.email, erased, { origin: site.site_url, by: "inactive" });
        }
      });
    } catch (err) {
      // the code only: the message of a mail error may hold the address. Tried again at the next run.
      console.error(`an unused account could not be handled: ${err?.code || err?.name || "error"}`);
      failures.push(err);
    }
  }
  if (failures.length) throw failures[0];
  return done;
}

// Whether a warning sent at this time (ISO) still counts: for twice its waiting time only (removeInactive says why).
function warningRuns(warnedAt, now) {
  const warnedFor = now - Date.parse(warnedAt);
  return warnedFor >= 0 && warnedFor <= 2 * site.inactive_warning_days * DAY_MS;
}

// Since when the recordings of a volunteer are unused (milliseconds), or null when they are not. They become unused
// - when a question before a series of trainings closes that they were asked, at least LEAST_TIME_MS before, and did not
//   answer, or on the day they say no or take back their yes;
// - when a model test ends that they were asked in and their own time was over by then without an answer (ranOut in
//   model-tests.js), or on the day they say no or take back their yes. Silence counts only while their invitation to that
//   test is there: a restore leaves it out (mirror.js), and from then on they could not answer any more;
// - when their invitation ends and their data is kept.
// Whoever was never asked is not covered, nor whoever still had time when somebody else's no, or the tool, ended a test.
// Never unused are the recordings of someone who is in a model test that is still open or waits for its publication, or
// whose yes stands for a model that is published.
// An "include me" ends all that came from an earlier question, and from a test of a series that was not asked later than
// its own. (Not from a test of that same series: everyone in it had said "include me".) The months count from the newest
// choice the person made, among those that still stand; without one, from the first silence or the end of the
// invitation. They start again when an admin notes that the person wants the recordings kept (keptAt).
// erasure: the record of an earlier deletion, whose answers are over. A time that is missing or cannot be read starts
// nothing: then nobody is warned and nothing is deleted.
async function unusedSince(env, volunteer, { erasure, ended, keptAt }, now) {
  const { trainings, model_tests: tests } = await answersKept(env, volunteer);
  const theirs = (records) => records.filter((record) => isAfter(erasure, record.at));
  const included = []; // [{series, asked: when its question opened, at: when they said yes}]
  const unused = []; // [{test: of which series, or undefined, asked, from: since when unused, chosen: by an answer}]
  const questionOf = async (series) => (series ? readJson(env, `trainings/${series}.json`) : null);
  const questions = await Promise.all(trainings.map(async ({ series, answers, mails }) => (
    { ...await questionOf(series), series, mails, answers: theirs(answers) })));
  const answered = standingAnswers(questions);
  for (const { series, mails, opened_at: opened, closes_at: closes } of questions) {
    const newest = answered[series];
    if (newest?.elsewhere) continue; // the no that took this yes back stands with its own question
    const [asked, closed] = [Date.parse(opened), Date.parse(closes)];
    if (newest?.answer === "in") included.push({ series, asked, at: Date.parse(newest.at) || Infinity });
    else if (newest) unused.push({ asked, from: Date.parse(newest.at), chosen: true });
    else if (mails?.asked_at && isAfter(erasure, mails.asked_at) && closed - Date.parse(mails.asked_at) >= LEAST_TIME_MS) {
      unused.push({ asked, from: closed });
    }
  }
  for (const { test, invited, answers, mails } of tests) {
    const [record, published, closed] = await Promise.all(["", "-published", "-closed"].map((end) => readJson(env, `model-tests/${test}${end}.json`)));
    const newest = newestAnswer(theirs(answers), "yes");
    if (published ? newest?.answer === "yes" && !closed
      : record && invited && isAfter(erasure, invited.opened_at) && !closed && !mails?.closed_at) return null;
    if (newest?.answer === "yes") continue;
    const series = invited?.series || record?.series;
    // the time of its series, not of its e-mail: a test can come after the question of the next series
    const asked = Date.parse((await questionOf(series))?.opened_at || mails?.opened_at || invited?.opened_at);
    if (newest) unused.push({ test: series, asked, from: Date.parse(newest.at), chosen: true });
    else if (invited && isAfter(erasure, mails?.opened_at)) unused.push({ test: series, asked, from: ranOut(mails, closed) ?? NaN });
  }
  if (ended) unused.push({ asked: Date.parse(ended.ended_at), from: Date.parse(ended.ended_at) });
  const isOver = ({ test, asked, from }) => included.some((one) => (test === undefined
    ? one.at > (Number.isNaN(asked) ? from : asked)
    : one.series !== test && (Number.isNaN(one.asked) ? one.at : one.asked) >= (Number.isNaN(asked) ? from : asked)));
  const standing = unused.filter((one) => one.from <= now && !isOver(one));
  if (!standing.length) return null;
  const chosen = standing.filter((one) => one.chosen).map(({ from }) => from);
  const since = chosen.length ? Math.max(...chosen) : Math.min(...standing.map(({ from }) => from));
  const kept = Date.parse(keptAt);
  return kept <= now ? Math.max(since, kept) : since;
}

// Ends accounts whose recordings stay unused, as the Privacy Notice says: after unused_recordings_months (site.json; 0
// switches this off) an e-mail says so, and inactive_warning_days later the account is erased like any other, with a
// receipt. The whole account, because only that also clears the second copy and the copies made for training. An "include
// me" stops it, and so does writing to us ("admin.js keep"); signing in does not. Nobody is warned or erased whose model
// test is still open or whose yes stands for a published model (unusedSince), and nobody is erased while a question waits
// for their answer: the e-mail about it names a later day. Nobody is warned while a warning about an unused
// account runs. server.js runs this every day. Returns {warned, erased}; one account that cannot be handled does not
// hold back the others, and the first failure is thrown at the end.
export async function removeUnused(env, now = Date.now()) {
  const done = { warned: 0, erased: 0 };
  const months = site.unused_recordings_months;
  if (!months) return done;
  const wait = site.inactive_warning_days * DAY_MS;
  // whoever was never asked and never had their invitation ended has none of these
  const volunteers = new Set((await listAll(env, "volunteers/")).map(({ key }) => key)
    .filter((key) => /^volunteers\/[0-9a-f]{16}\/(?:trainings\/|model-tests\/|ended\.json$)/.test(key)).map((key) => key.split("/")[1]));
  const failures = await forEach(volunteers, "unused recordings could not be looked after", (volunteer) => (
    oneAtATime(`volunteer:${volunteer}`, async () => {
      const consent = await standingConsent(env, volunteer);
      if (!consent) return; // over already: finishErasures removes what is left
      let ended = await readJson(env, endedKey(volunteer));
      const invitation = (await invitations(env)).find((entry) => entry.email === consent.email);
      if (ended && Date.parse(invitation?.invited_at) > Date.parse(ended.ended_at)) {
        // invited again since: the storage refused to delete this then, or a restore brought it back
        await env.TAKES.delete(endedKey(volunteer));
        ended = null;
      }
      const canSignIn = await isInvited(env, consent.email);
      const noted = (await readJson(env, unusedKey(volunteer))) || {};
      const since = await unusedSince(env, volunteer, {
        // whoever can sign in has no ended invitation, whatever this says (a reviewer or admin named since)
        erasure: await erasureOf(env, volunteer), ended: canSignIn ? null : ended, keptAt: noted.kept_at,
      }, now);
      if (since === null || since > monthsBefore(now, months)) return;
      const to = await addressOf(env, volunteer, consent);
      const open = canSignIn ? (await trainingsOf(env, volunteer, now)).filter((question) => question.open) : [];
      if (!warningRuns(noted.warned_at, now)) {
        if (warningRuns((await readJson(env, `volunteers/${volunteer}/seen.json`))?.warned_at, now)) return;
        await env.sendMail(unusedMail(to, {
          since: new Date(since).toISOString(), eraseOn: new Date(now + wait).toISOString(), canSignIn, closesAt: open[0]?.closes_at,
        }));
        await writeJson(env, unusedKey(volunteer), { ...noted, warned_at: new Date(now).toISOString() });
        done.warned += 1;
      } else if (now - Date.parse(noted.warned_at) >= wait && !open.some((question) => !question.answer)) {
        const erased = await eraseVolunteer(env, to, { now: new Date(now), reason: "unused", volunteer });
        done.erased += 1;
        afterErasure(env, to, erased, { origin: site.site_url, by: "unused" });
      }
    })));
  if (failures.length) throw failures[0];
  return done;
}

// Someone who cannot sign in, or got a warning, asked by e-mail that their data be kept (admin.js keep): it counts like
// a sign-in, and the months of the rule for unused recordings start again.
export async function noteKept(env, email, now = Date.now()) {
  await noteSignIn(env, email, now);
  const volunteer = await findVolunteer(env, email);
  if (!volunteer) return;
  await oneAtATime(`volunteer:${volunteer}`, () => writeJson(env, unusedKey(volunteer), { kept_at: new Date(now).toISOString() }));
}

// The rules the training must keep, for Quenya-TTS (quenya_tts.volunteers reads them: it has no site.json). It does
// not read the last four yet. The two about models that are not published are kept by hand (README, Running it).
// The two about the time people have to answer are for step 2 of the consent: how long they are asked before a new
// series of trainings, and how long they have to say yes or no to a model, before which none is published.
// unused_recordings_months is not here: only the site itself needs it (removeUnused). server.js writes them at every start.
export async function writeRules(env) {
  const rules = {
    consent_minimum_version: site.consent_minimum_version,
    recording_wait_days: site.recording_wait_days,
    minimum_volunteers: site.minimum_volunteers,
    maximum_share_percent: site.maximum_share_percent,
    unpublished_model_months: site.unpublished_model_months,
    replaced_model_days: site.replaced_model_days,
    include_me_days: site.include_me_days,
    model_test_days: site.model_test_days,
  };
  const key = "stats/rules.json";
  if (JSON.stringify(await readJson(env, key)) !== JSON.stringify(rules)) await writeJson(env, key, rules);
  return rules;
}

// Makes sure STORAGE_KEY is the key this storage was written with: a small object that only opens with it. With
// another key (a slip when the settings were changed) every account would look empty and an erasure would find
// nothing: better not to start at all. server.js calls it at every start.
export async function checkKey(env) {
  const key = "config/key-check.json";
  try {
    if (await env.TAKES.get(key)) return;
    await env.TAKES.get("config/invites.json"); // a storage from before this check: what is there must open
  } catch (err) {
    if (!/does not open|not an encrypted object/.test(err?.message || "")) throw err;
    throw new Error("STORAGE_KEY is not the key this storage was written with. Nothing was changed. "
      + "Put the right key back into the settings (your password manager has it), then start again.");
  }
  await writeJson(env, key, { made_at: new Date().toISOString() });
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
