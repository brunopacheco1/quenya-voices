// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import worker, { exportVolunteer } from "../src/worker.js";
import { addressKey, volunteerOf } from "../src/addresses.js";
import { idle } from "../src/background.js";
import {
  INTRO, STATEMENTS, erasureMail, erasureNotice, inactivityMail, invitationEndedMail, oneMonthAfter, receiptMail,
  termsIn, unusedMail,
} from "../src/consent.js";
import { changeInvite } from "../src/invites.js";
import { OFFERED } from "../src/languages.js";
import site from "../site.json" with { type: "json" };
import { encodeWav } from "../public/lib/audio.js";
import { EARLIER_TICKED, TICKED, consentForm } from "./consents.js";
import { RATE, take } from "./signals.js";

// Just enough of a storage bucket for the API.
class FakeBucket {
  constructor() { this.objects = new Map(); }
  async put(key, value, options = {}) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, { bytes, ...options });
  }
  async get(key) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    return {
      size: stored.bytes.byteLength,
      body: stored.bytes,
      customMetadata: stored.customMetadata,
      json: async () => JSON.parse(new TextDecoder().decode(stored.bytes)),
    };
  }
  async delete(keys) {
    for (const key of [keys].flat()) this.objects.delete(key);
  }
  async list({ prefix, cursor }) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = Number(cursor || 0);
    const page = keys.slice(start, start + 2); // small pages, to test the cursor
    const truncated = start + 2 < keys.length;
    return {
      objects: page.map((key) => ({ key, customMetadata: this.objects.get(key).customMetadata })),
      truncated,
      cursor: truncated ? String(start + 2) : undefined,
    };
  }
}

const SCRIPT = "id\ttext\tsource\tgloss\n"
  + "s01_001\tAlla!\tbook\t\ns01_002\tAiya!\tbook\t\ns01_003\tNamárië!\tbook\t\ns02_001\tElen síla.\tbook\t\n";
// What the page sends with every take: the checksum of the script it shows. Every request of these tests goes
// through asPage, so a take comes from a page that shows the site's script unless a test says otherwise.
const SHOWN = { "X-Script-Sha256": createHash("sha256").update(SCRIPT).digest("hex") };
const asPage = (path, init = {}) => (init.method === "PUT" && path.includes("/takes/")
  ? { ...init, headers: { ...SHOWN, ...init.headers } } : init);

function setup() {
  const env = {
    DEV_EMAIL: "ana@example.org",
    STORAGE_KEY: Buffer.alloc(32, 9).toString("base64"),
    REVIEWERS: "Rev@Example.org, other@example.org",
    TAKES: new FakeBucket(),
    mails: [],
    sendMail: async (mail) => { env.mails.push(mail); },
    ASSETS: { fetch: async (request) => new URL(request.url).pathname === "/script.tsv"
      ? new Response(SCRIPT) : new Response("page") },
  };
  const as = (email) => (path, init = {}) => {
    env.DEV_EMAIL = email;
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
  };
  return { env, ana: as("ana@example.org"), bea: as("bea@example.org"), rev: as("rev@example.org") };
}

const goodTake = () => encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);
const body = async (response) => response.json();

async function startRecording(call, session = 1, creditName = undefined) {
  await call("/api/consent", { method: "POST", json: consentForm(creditName) });
  return body(await call("/api/recordings", { method: "POST", json: { session } }));
}

test("plain HTTP is sent to HTTPS, and API answers ask browsers to stay on HTTPS", async () => {
  const { env } = setup();
  const redirect = await worker.fetch(new Request("http://x.workers.dev/api/me?a=1"), env);
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get("Location"), "https://x.workers.dev/api/me?a=1");
  const answer = await worker.fetch(new Request("https://x.workers.dev/api/public/stats"), env);
  assert.equal(answer.headers.get("Strict-Transport-Security"), "max-age=31536000");
});

test("requests that change something are refused from other sites", async () => {
  const { env, ana } = setup();
  await ana("/api/consent", { method: "POST", json: consentForm() });
  const from = (origin) => worker.fetch(new Request("http://localhost:8787/api/recordings", {
    method: "POST", headers: { "Content-Type": "text/plain", ...(origin ? { Origin: origin } : {}) }, body: '{"session":1}',
  }), env);
  assert.equal((await from("https://evil.pacheco.lu")).status, 403);
  assert.equal((await from("null")).status, 403);
  assert.equal((await from("http://localhost:8787")).status, 201, "the site itself");
  const read = await worker.fetch(new Request("http://localhost:8787/api/me", { headers: { Origin: "https://evil.example" } }), env);
  assert.equal(read.status, 200, "reading is not refused: the cookie and CORS already protect it");
});

test("volunteer ids are random: only a keyed hash of the e-mail ties it to one, and no name in the storage holds it", async () => {
  const { env, ana } = setup();
  const me = await body(await ana("/api/me"));
  assert.match(me.volunteer, /^[0-9a-f]{16}$/);
  assert.equal((await body(await ana("/api/me"))).volunteer, me.volunteer, "the same at every request");
  const { addressKey, volunteerOf } = await import("../src/addresses.js");
  assert.equal(await volunteerOf(env, " Ana@Example.org "), me.volunteer, "however the address is written");
  const key = await addressKey(env, "ana@example.org");
  assert.match(key, /^addresses\/[0-9a-f]{64}\.json$/);
  const plain = createHash("sha256").update("ana@example.org").digest("hex");
  assert.ok(!key.includes(plain) && !me.volunteer.includes(plain.slice(0, 16)), "not the plain hash of the address");
  const other = { ...env, STORAGE_KEY: Buffer.alloc(32, 1).toString("base64") };
  assert.notEqual(await addressKey(other, "ana@example.org"), key, "depends on the key");
  assert.deepEqual(Object.keys(stored(env, key)).sort(), ["since", "volunteer"], "what ties them holds no address");
  assert.equal(stored(env, key).volunteer, me.volunteer);
  assert.deepEqual([...env.TAKES.objects.keys()], [key], "nothing else was written, and no name holds the address");
  // another person gets another id
  const { bea } = { bea: (path) => { env.DEV_EMAIL = "bea@example.org"; return worker.fetch(new Request(`http://localhost:8787${path}`), env); } };
  assert.notEqual((await body(await bea("/api/me"))).volunteer, me.volunteer);
});

test("the page itself is served from the static assets", async () => {
  const { ana } = setup();
  assert.equal(await (await ana("/")).text(), "page");
});

test("nobody gets in without a signed-in volunteer", async () => {
  const { env } = setup();
  const response = await worker.fetch(new Request("https://x.workers.dev/api/me"), env);
  assert.equal(response.status, 401);
});

test("consent is needed before recording, given once, and always for training only", async () => {
  const { ana } = setup();
  let me = await body(await ana("/api/me"));
  assert.equal(me.consent, null);
  assert.equal(me.reviewer, false);
  assert.equal(me.terms.licences, undefined, "no sharing choice");
  assert.equal((await ana("/api/recordings", { method: "POST", json: { session: 1 } })).status, 403);
  assert.equal((await ana("/api/consent", { method: "POST", json: { ...consentForm("Ana"), accepted: undefined } })).status, 400, "must agree");
  const consent = await ana("/api/consent", { method: "POST", json: { licence: "CC-BY-4.0", ...consentForm(" Ana  Silva ") } });
  const record = await body(consent);
  assert.equal(record.credit_name, "Ana Silva");
  assert.equal(record.licence, "training-only", "a requested open licence is ignored");
  assert.equal((await ana("/api/consent", { method: "POST", json: consentForm() })).status, 409);
  me = await body(await ana("/api/me"));
  assert.equal(me.consent_current, true);
});

test("accepting the terms e-mails a receipt: what was agreed, how to withdraw, and the other rights", async (t) => {
  const { ana, env } = setup();
  await ana("/api/consent", { method: "POST", json: { ...consentForm("Ana"), accepted: undefined } });
  await idle();
  assert.equal(env.mails.length, 0, "no consent, no receipt");

  const record = await body(await ana("/api/consent", { method: "POST", json: consentForm("Ana Silva") }));
  await idle();
  assert.equal(env.mails.length, 1);
  const { to, subject, text } = env.mails[0];
  assert.equal(to, "ana@example.org");
  assert.match(subject, /receipt/);
  assert.match(text, /On \d{1,2} [A-Z][a-z]+ \d{4} at \d\d:\d\d UTC you accepted/, "the date as British English writes it");
  assert.ok(text.includes(`${Number(record.accepted_at.slice(8, 10))} `) && text.includes(` ${record.accepted_at.slice(0, 4)} at ${record.accepted_at.slice(11, 16)} UTC`));
  for (const part of [
    `version ${site.last_updated}`, "Name to credit you by: Ana Silva",
    "I am 18 or older, and the voice I record is my own.",
    "Terms (http://localhost:8787/terms.html)", "Privacy Notice (http://localhost:8787/privacy.html)",
    'http://localhost:8787/#my-data (sign in, then "Delete my account")', "we stop offering it within one month",
    "Audio we published with it stays published",
    "WHAT WE TOLD YOU", "I consent to my submitted recordings being used to train and test Quenya speech models",
    "voiceprints", "that anyone can download and use", "We cannot take back copies",
    "See and download everything", "Correct the name", "restrict", "object",
    site.supervisory_authority_url, site.contact_email, site.controller,
  ]) assert.ok(text.includes(part), `the receipt says: ${part}`);
  assert.doesNotMatch(text, /\]\(/, "links are written out, not in the page's markup");

  // a mail server that fails does not undo or refuse the consent, and its error is logged without the address
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const { bea } = { bea: (path, init) => { env.DEV_EMAIL = "bea@example.org"; return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env); } };
  let tries = 0;
  env.receiptRetryMs = [1, 1]; // on the site: after a minute, and after ten more
  env.sendMail = async () => { tries += 1; throw Object.assign(new Error("550 bea@example.org rejected"), { code: "EENVELOPE" }); };
  const answer = await bea("/api/consent", { method: "POST", body: JSON.stringify(consentForm()) });
  assert.equal(answer.status, 201);
  await idle();
  assert.equal(tries, 3, "tried again twice");
  assert.deepEqual(logged, ["a consent receipt could not be sent: EENVELOPE"]);
  assert.equal((await body(await bea("/api/me"))).consent_current, true);

  // a mail server that was only down for a moment: the receipt arrives at the second try
  env.mails.length = 0;
  let down = true;
  env.sendMail = async (mail) => { if (down) { down = false; throw new Error("down"); } env.mails.push(mail); };
  env.DEV_EMAIL = "cai@example.org";
  await worker.fetch(new Request("http://localhost:8787/api/consent", { method: "POST", body: JSON.stringify(consentForm()) }), env);
  await idle();
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, "cai@example.org");
});

test("a volunteer records a draft, plays it back, and submits it incomplete only when they confirm", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana);
  assert.equal(recording.status, "draft");
  assert.deepEqual(await body(await ana("/api/recordings", { method: "POST", json: { session: 1 } })), recording, "reopens the draft");

  assert.equal((await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: {} })).status, 400, "nothing recorded");
  for (const line of ["s01_001", "s01_002"]) {
    assert.equal((await ana(`/api/recordings/${recording.id}/takes/${line}`, { method: "PUT", body: goodTake() })).status, 201);
  }
  const stored = [...env.TAKES.objects.entries()].find(([key]) => key.endsWith("/s01_002.wav"))[1];
  assert.equal(stored.customMetadata.licence, "training-only");
  assert.equal(stored.customMetadata.checks, "");
  assert.equal(stored.customMetadata.text, "Aiya!", "the take keeps the text it was read from");
  const back = await ana(`/api/recordings/${recording.id}/takes/s01_002`);
  assert.equal(back.headers.get("Content-Type"), "audio/wav");

  const view = await body(await ana(`/api/recordings/${recording.id}`));
  assert.deepEqual(view.takes.map((t) => t.id), ["s01_001", "s01_002"]);

  const incomplete = await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: {} });
  assert.equal(incomplete.status, 409);
  assert.deepEqual(await body(incomplete), { error: "1 lines have no recording yet.", template: "{count} lines have no recording yet.",
    values: { count: 1 }, missing: ["s01_003"] });
  const submitted = await body(await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } }));
  assert.equal(submitted.status, "submitted");
  assert.equal(submitted.round, 1);

  assert.equal((await ana(`/api/recordings/${recording.id}/takes/s01_003`, { method: "PUT", body: goodTake() })).status, 409, "locked");
  assert.equal((await ana(`/api/recordings/${recording.id}`, { method: "DELETE" })).status, 409);
  const again = await body(await ana("/api/recordings", { method: "POST", json: { session: 1 } }));
  assert.notEqual(again.id, recording.id, "a new recording of the same session is a separate submission");
  const list = await body(await ana("/api/recordings"));
  assert.deepEqual(list.recordings.map((r) => [r.status, r.recorded]).sort(), [["draft", 0], ["submitted", 2]]);
});

test("a draft can be deleted with its takes", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  assert.equal((await ana(`/api/recordings/${recording.id}`, { method: "DELETE" })).status, 200);
  assert.equal([...env.TAKES.objects.keys()].filter((key) => key.startsWith("recordings/")).length, 0);
});

test("deleting a draft also deletes the queue marker of a submission that failed half-way", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana);
  const [, volunteer] = [...env.TAKES.objects.keys()].find((key) => key.startsWith("recordings/")).split("/");
  const marker = `queue/${volunteer}/${recording.id}`;
  await env.TAKES.put(marker, "");
  assert.equal((await ana(`/api/recordings/${recording.id}`, { method: "DELETE" })).status, 200);
  assert.equal(env.TAKES.objects.has(marker), false);
});

test("takes are checked: bad files and failing takes are refused, warnings are kept", async () => {
  const { ana } = setup();
  const recording = await startRecording(ana);
  const put = (line, data, headers = {}) => ana(`/api/recordings/${recording.id}/takes/${line}`, { method: "PUT", body: data, headers });
  assert.equal((await put("s02_001", goodTake())).status, 404, "not in this session");
  assert.equal((await put("..%2Fx", goodTake())).status, 404);
  assert.equal((await put("s01_001", "hello, not audio, but long enough to have a header..")).status, 400);
  const silent = await put("s01_001", encodeWav(new Float32Array(RATE), RATE));
  assert.equal(silent.status, 422);
  assert.match((await body(silent)).error, /Almost nothing/);
  const stereo = new Uint8Array(goodTake());
  new DataView(stereo.buffer).setUint16(22, 2, true);
  assert.deepEqual(await body(await put("s01_001", stereo)), { error: "The take was refused: not mono." });
  const rough = await body(await put("s01_001", encodeWav(new Float32Array(16000), 16000)));
  assert.deepEqual(rough, { error: "The take was refused: sample rate below 44100 Hz.",
    template: "The take was refused: sample rate below {rate} Hz.", values: { rate: 44100 } }, "the page can translate it");
  const clipped = encodeWav(take([[0.4, "silence"], [1, "speech", 2], [0.6, "silence"]]).map((x) => Math.max(-1, Math.min(1, x))), RATE);
  assert.equal((await put("s01_001", clipped)).status, 422);
  const flagged = await put("s01_001", goodTake(), { "X-Take-Checks": "cut_end <script> noisy cut_end" });
  assert.equal((await body(flagged)).checks, "cut_end noisy");
});

test("a page that shows another script cannot save a take until it is reloaded", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana);
  const put = (headers) => ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake(), headers });
  // a page opened before a release that changed a line: it shows, and sends, the checksum of the earlier script
  const earlier = createHash("sha256").update(SCRIPT.replace("Alla!", "Aiya!")).digest("hex");
  for (const headers of [{ "X-Script-Sha256": earlier }, { "X-Script-Sha256": "" }]) {
    const refused = await put(headers);
    assert.equal(refused.status, 409);
    const answer = await body(refused);
    assert.equal(answer.reload, true, "the page is told that only a reload helps");
    assert.match(answer.error, /Reload the page/);
  }
  // a page from before this check sends no checksum at all
  const { volunteer } = await body(await ana("/api/me"));
  env.DEV_EMAIL = "ana@example.org";
  const old = await worker.fetch(new Request(`http://localhost:8787/api/recordings/${recording.id}/takes/s01_001`,
    { method: "PUT", body: goodTake() }), env);
  assert.equal(old.status, 409);
  assert.equal([...env.TAKES.objects.keys()].filter((key) => key.endsWith(".wav")).length, 0, "nothing was stored");
  // after the reload the page shows the site's script, and the take is kept with its text
  assert.equal((await put({})).status, 201);
  assert.equal(env.TAKES.objects.get(`recordings/${volunteer}/${recording.id}/s01_001.wav`).customMetadata.text, "Alla!");
  // a take from before the text was kept: the copy under My data says that none is known
  await env.TAKES.put(`recordings/${volunteer}/${recording.id}/s01_002.wav`, goodTake(), { customMetadata: { seconds: "2.00" } });
  const takes = (await body(await ana("/api/me/export"))).recordings[0].takes;
  assert.deepEqual(takes.map((take) => [take.id, take.text]), [["s01_001", "Alla!"], ["s01_002", null]]);
});

test("volunteers only see their own recordings; only reviewers review", async () => {
  const { ana, bea } = setup();
  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  assert.deepEqual((await body(await bea("/api/recordings"))).recordings, []);
  assert.equal((await bea(`/api/recordings/${recording.id}`)).status, 404);
  assert.equal((await bea(`/api/recordings/${recording.id}/takes/s01_001`)).status, 404);
  assert.equal((await bea("/api/review")).status, 403);
});

test("review: redo needs reasons, opens only the named lines, and acceptance locks everything", async () => {
  const { ana, rev, env } = setup();
  assert.equal((await body(await rev("/api/me"))).reviewer, true);
  const draft = await startRecording(ana, 1, "Ana");
  for (const line of ["s01_001", "s01_002", "s01_003"]) {
    await ana(`/api/recordings/${draft.id}/takes/${line}`, { method: "PUT", body: goodTake() });
  }
  const me = await body(await ana("/api/me"));
  assert.equal((await rev(`/api/review/${me.volunteer}/${draft.id}`)).status, 404, "drafts are private");
  await ana(`/api/recordings/${draft.id}/submit`, { method: "POST", json: {} });

  const queue = await body(await rev("/api/review"));
  assert.deepEqual(queue.waiting.map((w) => [w.name, w.session, w.recorded]), [["Ana", 1, 3]]);
  const path = `/api/review/${me.volunteer}/${draft.id}`;
  const submission = await body(await rev(path));
  assert.equal(submission.email, undefined);
  const heard = await rev(`${path}/takes/s01_002`);
  assert.equal(heard.headers.get("Content-Type"), "audio/wav");
  assert.equal(heard.headers.get("Cache-Control"), "no-store", "a voice does not stay in the browser's cache");

  const noNote = await rev(path, { method: "POST", json: { decision: "redo", redo: { s01_002: { reason: "pronunciation", note: "bad" } } } });
  assert.equal(noNote.status, 400);
  const redo = await body(await rev(path, { method: "POST",
    json: { decision: "redo", redo: { s01_002: { reason: "pronunciation", note: "Stress the first syllable: AIya." } } } }));
  assert.equal(redo.status, "redo");
  assert.deepEqual(redo.redo, ["s01_002"]);
  assert.equal(redo.review.s01_001.status, "good");
  assert.deepEqual((await body(await rev("/api/review"))).waiting, []);
  assert.equal((await rev(path)).status, 404, "sent back: no longer the reviewers' to hear");
  assert.equal((await rev(`${path}/takes/s01_002`)).status, 404);

  const view = await body(await ana(`/api/recordings/${draft.id}`));
  assert.equal(view.review.s01_002.note, "Stress the first syllable: AIya.");
  assert.ok(view.history.every((event) => event.by === undefined), "reviewers stay anonymous");
  const listed = (await body(await ana("/api/recordings"))).recordings[0];
  assert.ok(listed.history.length > 0 && listed.history.every((event) => event.by === undefined), "in the list of recordings too");
  assert.equal((await body(await ana("/api/recordings", { method: "POST", json: { session: 1 } }))).id !== draft.id, true);
  const kept = JSON.parse(new TextDecoder().decode(env.TAKES.objects.get(`recordings/${me.volunteer}/${draft.id}/recording.json`).bytes));
  const reviewer = (await body(await rev("/api/me"))).volunteer;
  assert.equal(kept.history.at(-1).by, reviewer, "the reviewer is kept by id");
  assert.ok(!JSON.stringify(kept).includes("@"), "and no e-mail address is kept in a volunteer's recording");
  assert.equal((await ana(`/api/recordings/${draft.id}/takes/s01_001`, { method: "PUT", body: goodTake() })).status, 409, "accepted lines are locked");
  assert.equal((await ana(`/api/recordings/${draft.id}/submit`, { method: "POST", json: {} })).status, 409, "the redo line is not done yet");
  assert.equal((await ana(`/api/recordings/${draft.id}/takes/s01_002`, { method: "PUT", body: goodTake() })).status, 201);
  const second = await body(await ana(`/api/recordings/${draft.id}/submit`, { method: "POST", json: {} }));
  assert.equal(second.round, 2);

  const lateRedo = await rev(path, { method: "POST", json: { decision: "redo", redo: { s01_001: { reason: "noise", note: "A door closes at the end." } } } });
  assert.equal(lateRedo.status, 400, "lines accepted in round 1 cannot be sent back");
  const accepted = await body(await rev(path, { method: "POST", json: { decision: "accept" } }));
  assert.equal(accepted.status, "accepted");
  assert.equal((await ana(`/api/recordings/${draft.id}/takes/s01_002`, { method: "PUT", body: goodTake() })).status, 409);
  const totals = (await body(await rev("/api/review"))).accepted;
  assert.equal(totals.length, 1);
  assert.equal(totals[0].name, "Ana");
  assert.ok(Math.abs(totals[0].seconds - 6) < 0.5);
  assert.equal((await rev(path)).status, 404, "decided: no longer the reviewers' to hear");
  await ana("/api/me/name", { method: "POST", json: { credit_name: "Ana S." } });
  assert.equal((await body(await rev("/api/review"))).accepted[0].name, "Ana S.", "a corrected name shows at once");
});

test("my data: rename, export, and delete everything", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana, 1, "training-only");
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  assert.equal((await ana("/api/mic-check", { method: "POST", json: { problems: [], metrics: { roomDb: -70 } } })).status, 404,
    "microphone checks stay in the browser");

  assert.equal((await body(await ana("/api/me/name", { method: "POST", json: { credit_name: "Ana S." } }))).credit_name, "Ana S.");
  const exported = await ana("/api/me/export");
  assert.match(exported.headers.get("Content-Disposition"), /attachment/);
  const data = await body(exported);
  assert.equal(data.email, "ana@example.org");
  assert.equal(data.consent.credit_name, "Ana S.");
  assert.equal(data.recordings[0].takes[0].url, `/api/recordings/${recording.id}/takes/s01_001`);
  const { recorded_at: recordedAt, ...kept } = data.recordings[0].takes[0];
  assert.ok(Date.now() - Date.parse(recordedAt) < 60000, "everything kept with a take is in the copy");
  assert.deepEqual(kept, { id: "s01_001", checks: "", seconds: 2, sample_rate: RATE, peak: kept.peak,
    consent_version: site.last_updated, licence: "training-only", text: "Alla!", url: kept.url });
  assert.ok(kept.peak > 0 && kept.peak < 1);
  assert.deepEqual(data.sign_ins, []);
  assert.deepEqual(data.sign_in_codes_sent_at, []);
  assert.equal((await ana(`/api/recordings/${recording.id}/takes/s01_001`)).headers.get("Cache-Control"), "no-store");
  assert.equal(data.mic_checks, undefined);

  assert.equal((await ana("/api/me", { method: "DELETE", json: {} })).status, 400);
  await idle();
  env.mails.length = 0;
  const deleted = await body(await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } }));
  assert.equal(deleted.invitation, "removed");
  assert.equal(deleted.receipt, "e-mailed");
  await idle();
  assert.equal(env.mails.length, 1, "one receipt of the deletion");
  const { to, subject, text } = env.mails[0];
  assert.equal(to, "ana@example.org");
  assert.equal(subject, "Quenya Voices: your receipt", "the subject does not say what the e-mail is about");
  assert.match(text, /On \d{1,2} [A-Z][a-z]+ \d{4} at \d\d:\d\d UTC the Quenya Voices account of this e-mail address was deleted, as you asked under "Delete my account"/);
  for (const part of [
    "Your consent ended, and its record was deleted.", "The name you were credited by.", "Your recording and its reviews.",
    "this address can no longer sign in", "from its second copy at the next nightly run",
    "its identifier, the time and the reason, without your e-mail address or name",
    "a scrambled form of this address, made with a secret key, that leads to it, for as long as the record is kept",
    "Nothing of it is used in a training prepared from now on",
    `Both are deleted after ${site.erasure_marker_days} days, and from the second copy of the storage within ${site.backup_keep_days} days after that.`,
    `for up to ${site.request_email_months} months after our answer`,
    "for up to one month", "this is the last e-mail it sends you", "IF YOU DID NOT ASK FOR THIS",
    "http://localhost:8787/privacy.html", site.supervisory_authority_url, site.contact_email, site.controller,
  ]) assert.ok(text.includes(part), `the receipt says: ${part}`);
  assert.doesNotMatch(text, /proof of your consent|Ana S\./, "nothing was accepted, so no proof of consent is kept; no name");
  const left = [...env.TAKES.objects.keys()].sort();
  assert.equal(left.length, 2, "the record of the deletion, and what ties the address to it");
  assert.equal(left[0], await addressKey(env, "ana@example.org"));
  assert.match(left[1], /^erasures\/[0-9a-f]{16}\.json$/);
  const marker = stored(env, left[1]);
  assert.deepEqual(Object.keys(marker), ["volunteer", "erased_at", "reason"], "nothing was accepted, so nothing else is kept");
  assert.deepEqual(stored(env, left[0]).volunteer, marker.volunteer);
  assert.doesNotMatch(JSON.stringify([stored(env, left[0]), marker]), /ana|example/, "neither holds the address");
  assert.equal(marker.reason, "withdrawn");
  assert.equal((await body(await ana("/api/me"))).consent, null);
});

test("a mail server that is down does not stop a deletion, and its error is logged without the address", async (t) => {
  const { ana, env } = setup();
  await startRecording(ana);
  await idle();
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  let tries = 0;
  env.receiptRetryMs = [1, 1]; // on the site: after a minute, and after ten more
  env.sendMail = async () => { tries += 1; throw Object.assign(new Error("550 ana@example.org rejected"), { code: "EENVELOPE" }); };
  assert.equal((await body(await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } }))).deleted, true);
  await idle();
  assert.equal(tries, 3, "tried again twice");
  assert.deepEqual(logged, ["a deletion receipt could not be sent: EENVELOPE"]);
  assert.deepEqual([...env.TAKES.objects.keys()].map((key) => key.split("/")[0]).sort(), ["addresses", "erasures"], "deleted all the same");
});

test("erasing after recordings were accepted keeps the proof of consent, without e-mail or name", async () => {
  const { ana, rev, env } = setup();
  const accept = async () => {
    const recording = await startRecording(ana, 1, "Ana Silva");
    await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
    await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
    const me = await body(await ana("/api/me"));
    await rev(`/api/review/${me.volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } });
    return me;
  };
  const marker = () => {
    const [key] = [...env.TAKES.objects.keys()].filter((k) => k.startsWith("erasures/"));
    return JSON.parse(new TextDecoder().decode(env.TAKES.objects.get(key).bytes));
  };
  const me = await accept();
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  assert.match(env.mails.at(-1).text, /Your consent ended, and its record was deleted \(a proof of it is kept, see below\)/);
  assert.match(env.mails.at(-1).text, /we stop offering it within one month/, "what happens to a published model");
  assert.match(env.mails.at(-1).text, /A reviewer had accepted recordings of yours.*we keep this proof of your consent/,
    "the receipt of the deletion says that the proof of consent stays");
  assert.deepEqual([...env.TAKES.objects.keys()].filter((k) => !/^(stats|addresses)\//.test(k)), [`erasures/${me.volunteer}.json`]);
  assert.equal(await volunteerOf(env, "ana@example.org"), me.volunteer, "the address stays tied for as long as the record is kept");
  const first = marker();
  assert.equal(first.consent.consent_version, site.last_updated);
  assert.equal(first.consent.licence, "training-only");
  assert.ok(first.consent.accepted_at && first.consent.statements.length);
  assert.doesNotMatch(JSON.stringify(first), /ana@example\.org|Ana Silva/);

  // invited again, accepted again, erased again: the first erasure and its proof stay on record
  await new Promise((resolve) => setTimeout(resolve, 5));
  await accept();
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  const second = marker();
  assert.ok(second.erased_at > first.erased_at);
  assert.ok(second.consent.accepted_at > first.erased_at);
  assert.deepEqual(second.earlier, [{ erased_at: first.erased_at, reason: "withdrawn", consent: first.consent }]);

  // an erasure that is run again (it stopped half-way, say) keeps the proof it already had
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  assert.deepEqual(marker().consent, second.consent);
  assert.deepEqual(marker().earlier, second.earlier);
});

test("when the terms change, volunteers accept again before recording", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana);
  const key = [...env.TAKES.objects.keys()].find((k) => k.endsWith("consent.json"));
  const old = JSON.parse(new TextDecoder().decode(env.TAKES.objects.get(key).bytes));
  await env.TAKES.put(key, JSON.stringify({ ...old, consent_version: "2000-01-01" }));
  assert.equal((await body(await ana("/api/me"))).consent_current, false);
  assert.equal((await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() })).status, 403);
  const renewed = await body(await ana("/api/consent", { method: "POST", json: consentForm() }));
  assert.equal(renewed.earlier[0].consent_version, "2000-01-01");
  assert.equal((await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() })).status, 201);
});

test("an earlier consent to publish under CC BY must be renewed for training only", async () => {
  const { ana, env } = setup();
  const recording = await startRecording(ana);
  const key = [...env.TAKES.objects.keys()].find((k) => k.endsWith("consent.json"));
  const old = JSON.parse(new TextDecoder().decode(env.TAKES.objects.get(key).bytes));
  await env.TAKES.put(key, JSON.stringify({ ...old, licence: "CC-BY-4.0" }));
  assert.equal((await body(await ana("/api/me"))).consent_current, false);
  assert.equal((await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() })).status, 403);
  const renewed = await body(await ana("/api/consent", { method: "POST", json: consentForm() }));
  assert.equal(renewed.licence, "training-only");
  assert.equal(renewed.earlier[0].licence, "CC-BY-4.0");
  assert.equal((await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() })).status, 201);
});

test("admins manage invitations", async () => {
  const { ana, env } = setup();
  env.ADMINS = "ana@example.org";
  assert.deepEqual((await body(await ana("/api/admin/invites"))).invites, []);
  assert.equal((await ana("/api/admin/invites", { method: "POST", json: { email: "not an email" } })).status, 400);
  assert.deepEqual((await body(await ana("/api/admin/invites", { method: "POST", json: { email: " Bea@Example.org" } }))).invites,
    ["bea@example.org"]);
  assert.deepEqual((await body(await ana("/api/admin/invites", { method: "POST", json: { email: "cid@example.org" } }))).invites,
    ["bea@example.org", "cid@example.org"]);
  assert.deepEqual((await body(await ana("/api/admin/invites", { method: "DELETE", json: { email: "bea@example.org" } }))).invites,
    ["cid@example.org"]);
  env.ADMINS = "";
  assert.equal((await ana("/api/admin/invites")).status, 403);
});

test("public totals need no sign-in; the training minimum starts the waiting month once", async () => {
  const { ana, rev, env } = setup();
  const stats = async () => body(await worker.fetch(new Request("https://x.workers.dev/api/public/stats"), env));
  assert.deepEqual(await stats(), {
    accepted_minutes: 0, volunteers: 0, minimum_minutes: 60, minimum_reached_at: null, earliest_training_at: null, training_wait_days: 30,
    targets: site.speech_targets,
  });
  await env.TAKES.put("accepted/0123456789abcdef/rold000001", "", { customMetadata: { seconds: "3598" } });
  assert.equal((await stats()).minimum_reached_at, null);

  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const me = await body(await ana("/api/me"));
  await rev(`/api/review/${me.volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } });

  const after = await stats();
  assert.equal(after.volunteers, 2);
  assert.ok(after.accepted_minutes >= 60);
  assert.ok(after.minimum_reached_at);
  assert.equal(Date.parse(after.earliest_training_at) - Date.parse(after.minimum_reached_at), 30 * 24 * 3600 * 1000);
  const mine = await body(await ana("/api/me/contribution"));
  assert.ok(mine.accepted_minutes > 0 && mine.accepted_minutes < 1);
  assert.equal(mine.all.volunteers, 2);
});

test("an upload or a review still under way cannot write anything back after the erasure", async () => {
  const { ana, rev, env } = setup();
  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  const me = await body(await ana("/api/me"));

  // the storage is slow with the next take: the upload is still under way when the account is deleted
  const put = env.TAKES.put.bind(env.TAKES);
  let arrived;
  let release;
  let underWay;
  const waiting = new Promise((resolve) => { arrived = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const erasureBegun = new Promise((resolve) => { underWay = resolve; });
  env.TAKES.put = async (key, ...rest) => {
    if (key.endsWith("s01_002.wav")) { arrived(); await held; }
    if (key.startsWith("erasures/")) underWay();
    return put(key, ...rest);
  };
  const upload = ana(`/api/recordings/${recording.id}/takes/s01_002`, { method: "PUT", body: goodTake() });
  await waiting;
  const erasure = ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await new Promise((resolve) => setTimeout(resolve, 20)); // time for the erasure to wait behind the upload
  release();
  assert.equal((await upload).status, 201, "the upload was first, so it ends first");
  // sent once the erasure is under way: two requests sent at the same moment may be taken in either order
  await erasureBegun;
  const later = ana("/api/me/name", { method: "POST", json: { credit_name: "Ana again" } });
  assert.equal((await body(await erasure)).deleted, true);
  assert.equal((await later).status, 403, "what came after the erasure finds nothing to change");
  assert.deepEqual([...env.TAKES.objects.keys()].sort(), [await addressKey(env, "ana@example.org"), `erasures/${me.volunteer}.json`],
    "nothing of the volunteer is left but the record, and what ties the address to it");

  // a reviewer's decision that arrives while the account is being deleted finds nothing either
  env.TAKES.put = put;
  const bea = (path, init = {}) => {
    env.DEV_EMAIL = "bea@example.org";
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
  };
  const second = await startRecording(bea);
  await bea(`/api/recordings/${second.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await bea(`/api/recordings/${second.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const id = (await body(await bea("/api/me"))).volunteer;
  const remove = env.TAKES.delete.bind(env.TAKES);
  let started;
  let go;
  const erasing = new Promise((resolve) => { started = resolve; });
  const paused = new Promise((resolve) => { go = resolve; });
  env.TAKES.delete = async (keys) => { started(); await paused; return remove(keys); };
  const gone = bea("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await erasing;
  const decision = rev(`/api/review/${id}/${second.id}`, { method: "POST", json: { decision: "accept" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  go();
  assert.equal((await body(await gone)).deleted, true);
  assert.equal((await decision).status, 404, "the decision waited, and the recording was gone");
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(id)), [`erasures/${id}.json`]);
});

test("drafts nobody recorded in for a year are deleted; anything else stays", async () => {
  const { ana, bea, env } = setup();
  const { removeOldDrafts } = await import("../src/worker.js");
  const old = await startRecording(ana, 1);
  await ana(`/api/recordings/${old.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  const submitted = await startRecording(bea, 1);
  await bea(`/api/recordings/${submitted.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await bea(`/api/recordings/${submitted.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const month = 31 * 24 * 3600 * 1000;

  assert.equal(await removeOldDrafts(env, Date.now() + 11 * month), 0, "not yet");
  assert.equal(site.unused_draft_months, 12);
  // a draft started long ago in which a line was recorded lately stays
  const active = await body(await ana("/api/recordings", { method: "POST", json: { session: 2 } }));
  const key = Object.keys(Object.fromEntries(env.TAKES.objects)).find((k) => k.endsWith(`${active.id}/recording.json`));
  await env.TAKES.put(key, JSON.stringify({ ...active, created_at: "2020-01-01T00:00:00.000Z" }));
  await ana(`/api/recordings/${active.id}/takes/s02_001`, { method: "PUT", body: goodTake() });
  assert.equal(await removeOldDrafts(env), 0);

  assert.equal(await removeOldDrafts(env, Date.now() + 13 * month), 2, "both of ana's drafts, 13 months on");
  assert.deepEqual((await body(await ana("/api/recordings"))).recordings, []);
  assert.equal((await body(await bea("/api/recordings"))).recordings[0].status, "submitted", "what was submitted stays");
  assert.ok(![...env.TAKES.objects.keys()].some((k) => k.includes(old.id)), "the takes went with the draft");
});

test("the public totals are kept for a minute, so asking for them again costs the storage nothing", async () => {
  const { env } = setup();
  let asked = 0;
  for (const name of ["get", "list"]) {
    const method = env.TAKES[name].bind(env.TAKES);
    env.TAKES[name] = (...args) => { asked += 1; return method(...args); };
  }
  const stats = () => worker.fetch(new Request("https://x.workers.dev/api/public/stats"), env);
  await stats();
  const first = asked;
  assert.ok(first > 0);
  for (let i = 0; i < 20; i++) assert.equal((await stats()).status, 200);
  assert.equal(asked, first);
});

// ---- what the review of December 2026 added ----

const stored = (env, key) => JSON.parse(new TextDecoder().decode(env.TAKES.objects.get(key).bytes));
const DAY = 24 * 3600 * 1000;

// A recording of one line by `call`, accepted by `rev`; returns the volunteer's id.
async function acceptedRecording(call, rev, name = undefined) {
  const recording = await startRecording(call, 1, name);
  await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await call(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const { volunteer } = await body(await call("/api/me"));
  assert.equal((await rev(`/api/review/${volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } })).status, 200);
  return volunteer;
}

test("the consent is three statements, each ticked by itself, all needed; the consent is to training and testing", async () => {
  const { ana, bea } = setup();
  assert.deepEqual(STATEMENTS.map(({ id }) => id), ["own_voice", "train_and_test", "terms"]);
  const consent = STATEMENTS[1].text;
  for (const words of [/to train and test Quenya speech models/, /also after a model is published, until I withdraw\./,
    /so that one can be published later\./, /It is not a yes to publishing a model: I am asked for that each time\./, /may sound like me/, /the other volunteers .* can hear it in the test/,
    /I explicitly consent to two automatic checks/, /voiceprints\) are computed from my recordings and compared with audio the model makes/, /both the model and the public model it started from are asked to imitate my voice/]) {
    assert.match(consent, words, "the consent says what it is for");
  }
  const two = { own_voice: true, train_and_test: true };
  for (const accepted of [undefined, {}, two, { ...two, terms: "yes" }, { ...TICKED, train_and_test: "yes" }, { train_and_test: true }]) {
    const refused = await ana("/api/consent", { method: "POST", json: { ...consentForm(), accepted } });
    assert.equal(refused.status, 400);
    assert.equal((await body(refused)).error, "To record, tick every box.");
  }
  assert.equal((await ana("/api/consent", { method: "POST", json: { ...consentForm(), accepted: undefined, agree: true } })).status, 400, "one box for everything is not a consent");

  const record = await body(await ana("/api/consent", { method: "POST", json: consentForm() }));
  assert.deepEqual(record.accepted, TICKED);
  assert.deepEqual(record.statements.map(({ id, agreed }) => [id, agreed]), [["own_voice", true], ["train_and_test", true], ["terms", true]]);
  assert.deepEqual(record.statements.map(({ text }) => text), STATEMENTS.map(({ text }) => text), "the wording shown is kept");
  assert.equal((await body(await ana("/api/me"))).consent_current, true);

  // there is no consent to take back by itself any more: it is withdrawn by deleting the account
  assert.equal((await ana("/api/me/models", { method: "POST", json: { models: false } })).status, 404);

  // someone else, ticked at once
  const both = await body(await bea("/api/consent", { method: "POST", json: consentForm() }));
  assert.equal(both.accepted.train_and_test, true);
});

test("the boxes of earlier terms, which covered publishing too, are no consent to step 1", async () => {
  const { ana, env } = setup();
  const [oldest, older] = Object.values(EARLIER_TICKED);
  for (const accepted of [oldest, older, { ...oldest, ...older }]) {
    const refused = await ana("/api/consent", { method: "POST", json: { ...consentForm(), accepted } });
    assert.equal(refused.status, 400);
    assert.equal((await body(refused)).error, "To record, tick every box.");
  }
  await idle();
  assert.equal(env.mails.length, 0, "no receipt");
  assert.ok(![...env.TAKES.objects.keys()].some((key) => key.endsWith("/consent.json")), "nothing is stored");
  assert.equal((await ana("/api/recordings", { method: "POST", json: { session: 1 } })).status, 403);

  // sent along with the new ones, they are not kept
  const record = await body(await ana("/api/consent", { method: "POST", json: { ...consentForm(), accepted: { ...oldest, ...older, ...TICKED } } }));
  assert.deepEqual(record.accepted, TICKED);
  assert.deepEqual(record.statements.map(({ id }) => id), Object.keys(TICKED));
});

test("someone who agreed under earlier terms is asked again; what they had agreed to stays on record", async () => {
  for (const [version, accepted] of Object.entries(EARLIER_TICKED)) {
    const { ana, env } = setup();
    const recording = await startRecording(ana);
    const { volunteer } = await body(await ana("/api/me"));
    const key = `volunteers/${volunteer}/consent.json`;
    const old = { ...stored(env, key), consent_version: version, accepted };
    await env.TAKES.put(key, JSON.stringify(old));
    assert.equal((await body(await ana("/api/me"))).consent_current, false, version);
    const upload = () => ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
    assert.equal((await upload()).status, 403);
    assert.equal((await ana("/api/recordings", { method: "POST", json: { session: 2 } })).status, 403);
    assert.equal((await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } })).status, 403);

    const renewed = await body(await ana("/api/consent", { method: "POST", json: consentForm() }));
    assert.deepEqual(renewed.accepted, TICKED);
    assert.deepEqual(renewed.earlier.map((entry) => [entry.consent_version, entry.accepted, entry.accepted_at]), [[version, accepted, old.accepted_at]]);
    assert.equal((await upload()).status, 201);
  }
});

test("the receipt of the consent says that this is step 1, and no yes to publishing", async () => {
  const { ana, env } = setup();
  await ana("/api/consent", { method: "POST", json: consentForm("Ana") });
  await idle();
  const { text } = env.mails[0];
  assert.match(text, /\nThis is step 1 of 2: you agreed to training and testing\. It is not a yes to publishing any model\.\n/);
  assert.ok(text.indexOf("This is step 1 of 2: you agreed") < text.indexOf("WHAT WE TOLD YOU"), "before anything else");
  assert.match(text, /Without a yes from everyone whose recordings trained it, we do not publish it\./);
  assert.match(text, /It is not a yes to publishing a model: I am asked for that each time\./, "the statement itself says so too");
  assert.ok(text.includes(`You have ${site.model_test_days} days to answer. No answer counts as no. Saying no costs you nothing.`));
  assert.match(text, /learned from them and is not published yet, we do not publish it/);
  // the texts describe step 2, and lead to no page for it: there may be no model yet
  assert.match(text, /In step 2 you hear a finished model and say yes or no to publishing it\./);
  const links = [...INTRO, ...STATEMENTS.map((statement) => statement.text)].flatMap((line) => [...line.matchAll(/\]\(([^)]+)\)/g)].map((found) => found[1]));
  assert.deepEqual(links, ["privacy.html", "terms.html"]);
});

test("whoever deleted an account, no text says that an unpublished model may still be published", () => {
  const erased = { notify: true, erased_at: "2027-01-05T10:00:00.000Z", proof_kept: true, had_consent: true, recordings: 2 };
  for (const [by, reason] of [["ended", "ended"], ["inactive", "inactive"], ["volunteer", "withdrawn"], ["admin", "withdrawn"], ["asked", "withdrawn"]]) {
    const receipt = erasureMail("ana@example.org", { ...erased, reason }, { by }).text;
    assert.doesNotMatch(receipt, /may still be published|write to us now/, by);
    assert.match(receipt, /learned from your recordings and is not published yet, we never publish it/, by);
    assert.ok(receipt.includes(`If none ever was, we delete this proof ${site.unpublished_model_months} months after your account was deleted, and it leaves the second copy of the storage`), by);
    const notice = erasureNotice({ ...erased, reason }).text;
    assert.match(notice, /- Never publish a model that learned from these recordings and is not published yet, whatever the reason/, by);
    // a published one is another matter: only a withdrawal takes it off the project's pages
    const stays = reason !== "withdrawn";
    assert.equal(/it stays published, because you did not withdraw your consent/.test(receipt), stays, by);
    assert.equal(/may stay: this person did not withdraw their consent/.test(notice), stays, by);
  }
  // without accepted recordings there is no model to speak of
  const none = erasureMail("ana@example.org", { ...erased, proof_kept: false, reason: "ended" }, { by: "ended" }).text;
  assert.doesNotMatch(none, /model learned|this proof/);
  // the same rule before a deletion: in the warning, and when an invitation ends and the data is kept
  const warning = inactivityMail("ana@example.org", { since: "2026-12", eraseOn: "2030-02-01T00:00:00.000Z" }).text;
  assert.match(warning, /is not published yet, we then never publish it\. If it is already published, it stays/);
  const kept = invitationEndedMail("ana@example.org").text;
  assert.match(kept, /from today your recordings are unused: no training prepared from now on uses them/);
  assert.match(kept, /is not published yet, we do not publish it, even if you had said yes to it\. If it is already published, it stays/);
  assert.ok(kept.includes(`We keep unused recordings for ${site.unused_recordings_months} months. Then we write to you, and delete `
    + `your account and your recordings ${site.inactive_warning_days} days later, unless you write to us that you want them kept.`));
  assert.doesNotMatch(`${warning}${kept}`, /stay in use|may still be published/);
});

test("a recording is not reviewed once its volunteer's consent is gone", async () => {
  const { ana, rev, env } = setup();
  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const { volunteer } = await body(await ana("/api/me"));
  await env.TAKES.delete(`volunteers/${volunteer}/consent.json`);
  const decision = await rev(`/api/review/${volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } });
  assert.equal(decision.status, 409);
  assert.match((await body(decision)).error, /no consent on record/);
  assert.equal([...env.TAKES.objects.keys()].filter((key) => key.startsWith("accepted/")).length, 0);
});

test("ending an invitation: the admin says what happens to the data, and the person is told", async () => {
  const { ana, bea, rev, env } = setup();
  env.ADMINS = "ana@example.org";
  const cid = (path, init = {}) => {
    env.DEV_EMAIL = "cid@example.org";
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
  };
  for (const email of ["bea@example.org", "cid@example.org", "dan@example.org"]) {
    await ana("/api/admin/invites", { method: "POST", json: { email } });
  }
  const end = (email, data) => ana("/api/admin/invites", { method: "DELETE", json: { email, data } });

  // someone who never accepted the terms has nothing but the invitation
  assert.deepEqual((await body(await end("dan@example.org"))).invites, ["bea@example.org", "cid@example.org"]);

  // someone who accepted them: nothing happens until the admin has chosen
  await startRecording(bea, 1, "Bea");
  const cidId = await acceptedRecording(cid, rev, "Cid");
  await idle();
  env.mails.length = 0;
  const undecided = await end("bea@example.org");
  assert.equal(undecided.status, 409);
  assert.equal((await body(undecided)).has_data, true);
  assert.equal((await end("bea@example.org", "maybe")).status, 409);
  assert.deepEqual((await body(await ana("/api/admin/invites"))).invites, ["bea@example.org", "cid@example.org"]);
  await idle();
  assert.equal(env.mails.length, 0);

  // keep: the data stays, and the person learns that they can no longer sign in, and how to use their rights
  assert.deepEqual(await body(await end("bea@example.org", "keep")), { invites: ["cid@example.org"] });
  await idle();
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, "bea@example.org");
  assert.equal(env.mails[0].subject, "Quenya Voices: about your account");
  for (const part of ["can no longer sign in", "kept as before", "to withdraw your consent, or to have everything deleted",
    site.contact_email, site.supervisory_authority_url]) assert.ok(env.mails[0].text.includes(part), `the notice says: ${part}`);
  assert.equal((await body(await bea("/api/me"))).consent.credit_name, "Bea", "nothing was deleted");

  // the day is noted once, shown in the export, and goes when the person is invited again
  const noted = (await exportVolunteer(env, "bea@example.org")).invitation_ended_at;
  assert.ok(Math.abs(Date.now() - Date.parse(noted)) < 60_000);
  await end("bea@example.org", "keep");
  assert.equal((await exportVolunteer(env, "bea@example.org")).invitation_ended_at, noted, "a second click keeps the day");
  assert.equal((await ana("/api/admin/invites", { method: "POST", json: { email: "bea@example.org" } })).status, 200);
  assert.equal((await exportVolunteer(env, "bea@example.org")).invitation_ended_at, null);
  await end("bea@example.org", "keep");
  await idle();

  // erase: what Delete my account does, with a receipt that says why; the admins learn what is left to do
  env.mails.length = 0;
  assert.deepEqual(await body(await end("cid@example.org", "erase")), { invites: [], erased: true });
  await idle();
  const receipt = env.mails.find((mail) => mail.to === "cid@example.org");
  assert.match(receipt.text, /was deleted, by us, because your invitation was ended\./);
  assert.match(receipt.text, /IF YOU THINK THIS WAS A MISTAKE/);
  assert.match(receipt.text, /it stays published, because you did not withdraw your consent.*write to .* we then do so within one month/);
  assert.match(receipt.text, /is not published yet, we never publish it: that needs a yes from you, and no yes counts once the account is gone/);
  assert.doesNotMatch(receipt.text, /may still be published/);
  assert.doesNotMatch(receipt.text, /IF YOU DID NOT ASK FOR THIS|Your consent ended/);
  const marker = stored(env, `erasures/${cidId}.json`);
  assert.equal(marker.reason, "ended");
  assert.ok(marker.consent, "recordings had been accepted: the proof of consent stays");
  const notice = env.mails.find((mail) => mail.to === "ana@example.org");
  assert.equal(notice.subject, "Quenya Voices: an account with accepted recordings was deleted");
  assert.match(notice.text, /an admin ended the invitation and chose to erase the data/);
  assert.match(notice.text, /may stay: this person did not withdraw their consent/);
  assert.ok(![...env.TAKES.objects.keys()].some((key) => key.includes(cidId) && !key.startsWith("erasures/")));
});

test("after a withdrawal with accepted recordings, the admins learn by when a published model must go", async () => {
  const { ana, bea, rev, env } = setup();
  env.ADMINS = "boss@example.org, second@example.org";
  const anaId = await acceptedRecording(ana, rev, "Ana Silva");
  await startRecording(bea, 1, "Bea"); // nothing of hers was accepted
  await idle();
  env.mails.length = 0;
  await bea("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  assert.deepEqual(env.mails.map((mail) => mail.to), ["bea@example.org"], "nothing accepted: nothing for the admins to do");

  env.mails.length = 0;
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  assert.deepEqual(env.mails.map((mail) => mail.to).sort(), ["ana@example.org", "boss@example.org", "second@example.org"]);
  const notice = env.mails.find((mail) => mail.to === "boss@example.org");
  const erasedAt = stored(env, `erasures/${anaId}.json`).erased_at;
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(oneMonthAfter(erasedAt));
  assert.match(notice.text, /its owner asked for it, which withdraws their consent/);
  assert.ok(notice.text.includes(`stop offering it by ${day}`), `one month after the deletion: ${day}`);
  // one month is never more than a calendar month
  for (const [from, to] of [["2026-12-12T10:00:00.000Z", "2027-01-12"], ["2027-01-31T23:00:00.000Z", "2027-02-28"],
    ["2028-01-30T00:00:00.000Z", "2028-02-29"], ["2027-03-31T12:00:00.000Z", "2027-04-30"]]) {
    assert.equal(oneMonthAfter(from).toISOString().slice(0, 10), to);
  }
  assert.match(erasureNotice({ notify: true, reason: "withdrawn", erased_at: "2027-01-31T23:00:00.000Z" }).text, /by 28 February 2027/);
  assert.equal(erasureNotice({ notify: false, proof_kept: true, reason: "withdrawn", erased_at: erasedAt }), null);
  assert.match(notice.text, /Train the next voice without these recordings/);
  assert.doesNotMatch(`${notice.subject} ${notice.text}`, new RegExp(`ana@example|Ana Silva|${anaId}`), "it names nobody");
});

test("an erasure that stopped half-way is finished by the daily clean-up; records nobody needs are deleted", async () => {
  const { ana, bea, rev, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org";
  const boss = (path, init = {}) => {
    env.DEV_EMAIL = "boss@example.org";
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
  };
  await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
  await boss("/api/admin/invites", { method: "POST", json: { email: "bea@example.org" } });
  const anaId = await acceptedRecording(ana, rev);
  const draft = await body(await ana("/api/recordings", { method: "POST", json: { session: 2 } }));
  await ana(`/api/recordings/${draft.id}/takes/s02_001`, { method: "PUT", body: goodTake() });
  await ana(`/api/recordings/${draft.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const beaId = await acceptedRecording(bea, rev);
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 }, "nothing to do");

  // ana's erasure stops right after its first steps: the marker is written and the consent is gone
  const erasedAt = new Date().toISOString();
  await env.TAKES.put(`erasures/${anaId}.json`, JSON.stringify({ volunteer: anaId, erased_at: erasedAt, reason: "withdrawn" }));
  await env.TAKES.delete(`volunteers/${anaId}/consent.json`);
  const of = (id) => [...env.TAKES.objects.keys()].filter((key) => key.includes(id)).sort();
  assert.ok(of(anaId).length > 4, "recordings, a queue marker and an accepted marker are still there");
  // someone who can write to the storage plants markers: one under another volunteer's name, one that is no marker
  await env.TAKES.put(`erasures/${beaId}.json`, JSON.stringify({ volunteer: anaId, erased_at: erasedAt }));
  await env.TAKES.put("erasures/not-a-marker.json", JSON.stringify({ volunteer: "x" }));
  const beaBefore = of(beaId);

  let rewritten = 0;
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.put = (key, ...rest) => { if (key === `erasures/${anaId}.json`) rewritten += 1; return put(key, ...rest); };
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
  assert.deepEqual(of(anaId), [`erasures/${anaId}.json`], "all of it is gone");
  assert.equal(rewritten, 0, "the record is not written again: its mark keeps the time of the erasure itself");
  assert.equal(stored(env, `erasures/${anaId}.json`).erased_at, erasedAt);
  assert.deepEqual((await body(await boss("/api/admin/invites"))).invites, ["bea@example.org"], "the invitation ended too");
  assert.deepEqual(of(beaId), beaBefore, "a marker under another name deletes nothing");
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 }, "done once");

  // the month of a sign-in that arrived while the account was being deleted goes too
  await env.TAKES.put(`volunteers/${anaId}/seen.json`, JSON.stringify({ month: "2026-12" }));
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
  assert.deepEqual(of(anaId), [`erasures/${anaId}.json`]);

  // invited again after the erasure: that invitation is not touched, nor the sign-in that follows it
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
  await env.TAKES.put(`volunteers/${anaId}/seen.json`, JSON.stringify({ month: "2026-12" }));
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 });
  assert.deepEqual((await body(await boss("/api/admin/invites"))).invites, ["ana@example.org", "bea@example.org"]);
  await env.TAKES.delete(`volunteers/${anaId}/seen.json`);

  // a record without a proof of consent is only needed until the second copy has followed
  assert.equal(site.erasure_marker_days, 30);
  assert.deepEqual(await finishErasures(env, Date.parse(erasedAt) + 29 * DAY), { finished: 0, markers: 0 });
  assert.deepEqual(await finishErasures(env, Date.parse(erasedAt) + 30 * DAY), { finished: 0, markers: 1 });
  assert.deepEqual(of(anaId), []);
  // one with a proof of consent stays, until every model that could hold the recordings is deleted
  await bea("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  assert.ok(stored(env, `erasures/${beaId}.json`).consent);
  assert.equal(site.unpublished_model_months, 12);
  assert.deepEqual(await finishErasures(env, Date.now() + 360 * DAY), { finished: 0, markers: 0 });
  assert.deepEqual(of(beaId), [`erasures/${beaId}.json`]);
  assert.deepEqual(await finishErasures(env, Date.now() + 370 * DAY), { finished: 0, markers: 1 });
  assert.deepEqual(of(beaId), []);
});

test("accounts nobody uses are warned, then erased; signing in takes the warning back", async (t) => {
  const { ana, bea, rev, env } = setup();
  const { removeInactive } = await import("../src/worker.js");
  const { noteSignIn } = await import("../src/auth.js");
  env.receiptRetryMs = [1, 1];
  assert.equal(site.inactive_account_months, 36);
  assert.equal(site.inactive_warning_days, 30);
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org", "bea@example.org"],
    invited_at: { "ana@example.org": new Date().toISOString(), "bea@example.org": new Date().toISOString() } }));
  const anaId = await acceptedRecording(ana, rev, "Ana");
  await startRecording(bea, 1, "Bea");
  const beaId = (await body(await bea("/api/me"))).volunteer;
  await idle();
  env.mails.length = 0;
  const now = Date.now();
  const years = (n) => now + n * 365 * DAY;

  assert.deepEqual(await removeInactive(env, years(2.9)), { warned: 0, erased: 0 }, "not yet");
  // bea signs in two years on: her time starts again at the end of that month
  await noteSignIn(env, "bea@example.org", years(2));
  assert.deepEqual(await removeInactive(env, years(3.1)), { warned: 1, erased: 0 });
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, "ana@example.org");
  assert.equal(env.mails[0].subject, "Quenya Voices: do you want to keep your account?");
  for (const part of [`Sign in at ${site.site_url} before `, "we delete your account, your recordings and their reviews", site.contact_email]) {
    assert.ok(env.mails[0].text.includes(part), `the warning says: ${part}`);
  }
  assert.ok(stored(env, `volunteers/${anaId}/seen.json`).warned_at);
  assert.deepEqual(await removeInactive(env, years(3.1) + 29 * DAY), { warned: 0, erased: 0 }, "one warning, and 30 days to answer it");
  assert.equal(env.mails.length, 1);

  // warned and silent for 30 days: erased like any other account
  assert.deepEqual(await removeInactive(env, years(3.1) + 30 * DAY), { warned: 0, erased: 1 });
  await idle();
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(anaId)), [`erasures/${anaId}.json`]);
  assert.equal(stored(env, `erasures/${anaId}.json`).reason, "inactive");
  assert.ok(stored(env, `erasures/${anaId}.json`).consent, "her recording had been accepted: the proof stays");
  assert.equal(env.mails.at(-1).to, "ana@example.org");
  assert.match(env.mails.at(-1).text, /was deleted, because nobody signed in for 36 months/);

  // a mail server that is down: the warning does not count as sent, and is tried again the next day; the run
  // fails, so that the daily clean-up tells the admins
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const send = env.sendMail;
  env.sendMail = async () => { throw Object.assign(new Error("550 bea@example.org rejected"), { code: "EENVELOPE" }); };
  await assert.rejects(removeInactive(env, years(5.2)), { code: "EENVELOPE" });
  assert.deepEqual(logged, ["an unused account could not be handled: EENVELOPE"], "the error's code, no address");
  assert.equal(stored(env, `volunteers/${beaId}/seen.json`).warned_at, undefined);
  env.sendMail = send;

  // bea is warned, signs in, and keeps her account
  assert.deepEqual(await removeInactive(env, years(5.2) + DAY), { warned: 1, erased: 0 });
  await noteSignIn(env, "bea@example.org", years(5.2) + 5 * DAY);
  assert.deepEqual(stored(env, `volunteers/${beaId}/seen.json`), { month: new Date(years(5.2) + 5 * DAY).toISOString().slice(0, 7) });
  assert.deepEqual(await removeInactive(env, years(5.2) + 40 * DAY), { warned: 0, erased: 0 });
  assert.equal((await body(await bea("/api/me"))).consent.credit_name, "Bea");
});

test("the receipt of an account deleted for lack of use says so, and that a published model stays", async () => {
  const { ana, rev, env } = setup();
  const { removeInactive } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org";
  await acceptedRecording(ana, rev, "Ana");
  await idle();
  const now = Date.now();
  await removeInactive(env, now + 1200 * DAY);
  env.mails.length = 0;
  assert.deepEqual(await removeInactive(env, now + 1231 * DAY), { warned: 0, erased: 1 });
  await idle();
  const receipt = env.mails.find((mail) => mail.to === "ana@example.org");
  assert.match(receipt.text, /was deleted, because nobody signed in for 36 months and after the warning we sent you\./);
  assert.match(receipt.text, /it stays published, because you did not withdraw your consent/);
  assert.ok(receipt.text.includes(`${site.site_url}/privacy.html`), "the site's own address: no request carries one here");
  const notice = env.mails.find((mail) => mail.to === "boss@example.org");
  assert.match(notice.text, /nobody had signed in for 36 months, and the warning went unanswered/);
});

test("a recording sent back that nobody records in for a year is deleted, like a draft", async () => {
  const { ana, bea, rev, env } = setup();
  const { removeOldDrafts } = await import("../src/worker.js");
  assert.equal(site.unused_redo_months, 12);
  const sendBack = async (call) => {
    const recording = await startRecording(call);
    await call(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
    await call(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
    const { volunteer } = await body(await call("/api/me"));
    const answer = await rev(`/api/review/${volunteer}/${recording.id}`, { method: "POST",
      json: { decision: "redo", redo: { s01_001: { reason: "noise", note: "A door closes at the end." } } } });
    assert.equal((await body(answer)).status, "redo");
    return { volunteer, id: recording.id };
  };
  const left = await sendBack(ana);
  const redone = await sendBack(bea);
  const month = 31 * DAY;
  assert.equal(await removeOldDrafts(env, Date.now() + 11 * month), 0, "not yet");
  // bea records her line again eleven months on (the time of a take is when it was stored)
  const key = `recordings/${redone.volunteer}/${redone.id}/s01_001.wav`;
  const take = env.TAKES.objects.get(key);
  take.customMetadata = { ...take.customMetadata, recorded_at: new Date(Date.now() + 11 * month).toISOString() };
  assert.equal(await removeOldDrafts(env, Date.now() + 13 * month), 1);
  assert.deepEqual((await body(await ana("/api/recordings"))).recordings, []);
  assert.equal((await body(await bea("/api/recordings"))).recordings[0].status, "redo", "the one that was worked on stays");
  assert.ok(![...env.TAKES.objects.keys()].some((name) => name.includes(left.id)));
});

test("the rules the training must keep are written to the storage, once", async () => {
  const { env } = setup();
  const { writeRules } = await import("../src/worker.js");
  const rules = await writeRules(env);
  assert.deepEqual(rules, {
    consent_minimum_version: site.consent_minimum_version,
    recording_wait_days: site.recording_wait_days,
    minimum_volunteers: site.minimum_volunteers,
    maximum_share_percent: site.maximum_share_percent,
    unpublished_model_months: site.unpublished_model_months,
    replaced_model_days: site.replaced_model_days,
    training_notice_days: site.training_notice_days,
    model_test_days: site.model_test_days,
  });
  assert.deepEqual(stored(env, "stats/rules.json"), rules);
  assert.ok(rules.recording_wait_days >= 30 && rules.minimum_volunteers >= 5 && rules.maximum_share_percent <= 50);
  assert.ok(rules.unpublished_model_months <= 12 && rules.replaced_model_days <= 30, "what the Privacy Notice says of models that are not published");
  assert.ok(rules.training_notice_days >= 14 && rules.model_test_days >= 30, "the notice and the time to answer are what step 1 says");
  let puts = 0;
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.put = (...args) => { puts += 1; return put(...args); };
  await writeRules(env);
  assert.equal(puts, 0, "unchanged rules are not written again");
});

test("an accepted recording says when it was accepted: the training waits from then", async () => {
  const { ana, rev, env } = setup();
  const volunteer = await acceptedRecording(ana, rev);
  const key = [...env.TAKES.objects.keys()].find((name) => name.startsWith(`recordings/${volunteer}/`) && name.endsWith("recording.json"));
  const recording = stored(env, key);
  assert.equal(recording.status, "accepted");
  assert.ok(Date.now() - Date.parse(recording.reviewed_at) < 60000);
  assert.deepEqual(stored(env, `volunteers/${volunteer}/consent.json`).accepted, TICKED);
});

test("recording ids are random: they say nothing about when a recording was started", async () => {
  const { ana } = setup();
  await ana("/api/consent", { method: "POST", json: consentForm() });
  const ids = [];
  for (const session of [1, 2]) ids.push((await body(await ana("/api/recordings", { method: "POST", json: { session } }))).id);
  for (const id of ids) assert.match(id, /^r[0-9a-z]{18}$/);
  assert.notEqual(ids[0].slice(0, 9), ids[1].slice(0, 9), "no shared prefix made from the time");
});

// ---- what the second review of December 2026 added ----

test("a withdrawal that comes after the site's own deletion is recorded as one, from then", async () => {
  const { ana, rev, env } = setup();
  const { eraseVolunteer } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org";
  const boss = (path, init = {}) => {
    env.DEV_EMAIL = "boss@example.org";
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
  };
  await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
  const anaId = await acceptedRecording(ana, rev, "Ana");
  await boss("/api/admin/invites", { method: "DELETE", json: { email: "ana@example.org", data: "erase" } });
  await idle();
  const ended = stored(env, `erasures/${anaId}.json`);
  assert.equal(ended.reason, "ended");
  assert.equal(ended.withdrawn_at, undefined);

  // she writes and asks: the admin erases her with admin.js, which is a withdrawal
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const asked = await eraseVolunteer(env, "ana@example.org");
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.equal(marker.reason, "withdrawn");
  assert.equal(marker.erased_at, ended.erased_at, "the data went when it went");
  assert.ok(marker.withdrawn_at > ended.erased_at, "the month for a published model runs from the withdrawal");
  assert.deepEqual(marker.consent, ended.consent, "the proof of consent stays");
  assert.deepEqual([asked.reason, asked.withdrawn_at, asked.notify, asked.proof_kept, asked.deleted], ["withdrawn", marker.withdrawn_at, true, true, 0]);
  const notice = erasureNotice(asked);
  assert.match(notice.text, /the site had deleted it on .*its owner has now asked for the deletion, which withdraws their consent/);
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(oneMonthAfter(marker.withdrawn_at));
  assert.ok(notice.text.includes(`stop offering it by ${day}`));
  const receipt = erasureMail("ana@example.org", asked, { by: "admin" }).text;
  assert.match(receipt, /you withdrew your consent and asked us to delete what we keep about you\. The Quenya Voices account of this e-mail address had already been deleted on/);
  assert.match(receipt, /we stop offering it within one month/);
  assert.doesNotMatch(receipt, /because you did not withdraw/);

  // asked once more: nothing changes, and nobody is told again
  const again = await eraseVolunteer(env, "ana@example.org");
  assert.deepEqual([again.reason, again.withdrawn_at, again.notify], ["withdrawn", marker.withdrawn_at, false]);
  assert.equal(erasureNotice(again), null);
  assert.deepEqual(stored(env, `erasures/${anaId}.json`), marker);
});

test("once the record of a deletion is written nothing stops it: what the storage refuses is finished by the daily clean-up", async (t) => {
  const { ana, rev, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org";
  env.receiptRetryMs = [1, 1];
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-12-01T00:00:00.000Z" } }));
  const anaId = await acceptedRecording(ana, rev, "Ana");
  const waiting = await body(await ana("/api/recordings", { method: "POST", json: { session: 2 } }));
  await ana(`/api/recordings/${waiting.id}/takes/s02_001`, { method: "PUT", body: goodTake() });
  await ana(`/api/recordings/${waiting.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const draft = await body(await ana("/api/recordings", { method: "POST", json: { session: 1 } }));
  await idle();
  env.mails.length = 0;

  // the storage refuses every deletion, and the new invitation list
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const remove = env.TAKES.delete.bind(env.TAKES);
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.delete = async () => { throw new Error("storage: DELETE failed with HTTP 503"); };
  env.TAKES.put = async (key, ...rest) => {
    if (key === "config/invites.json") throw new Error("storage: PUT failed with HTTP 503");
    return put(key, ...rest);
  };
  const answer = await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  assert.equal(answer.status, 200, "its record is written, so the deletion is promised");
  assert.deepEqual(await body(answer), { deleted: true, invitation: "ended", receipt: "e-mailed", pending: true },
    "ended, not removed: her address is still on the list, and counts for nothing");
  env.TAKES.delete = remove;
  env.TAKES.put = put;
  await idle();
  assert.deepEqual(logged, [
    "an erasure could not be finished at once: storage: PUT failed with HTTP 503",
    "an erasure could not be finished at once: storage: DELETE failed with HTTP 503",
    "an erasure could not be finished at once: storage: DELETE failed with HTTP 503",
  ], "the invitation, the sign-ins and the data: each was tried; nothing logged names her");
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.ok(marker.consent, "the proof was taken before anything was deleted");
  assert.ok(env.TAKES.objects.has(`volunteers/${anaId}/consent.json`), "her consent record is still in the storage");
  // she and the admins were told at once, and her receipt says where it stands
  const first = env.mails.find((mail) => mail.to === "ana@example.org").text;
  assert.match(first, /was deleted, as you asked under "Delete my account"\. Keep this e-mail/);
  assert.match(first, /Our storage did not answer for part of it\. What is left there is deleted as soon as it answers again \(the site tries every day\), and leaves the second copy of the storage at the latest 7 days after that\./);
  assert.doesNotMatch(first, /All of it is gone|so this is the last e-mail/);
  assert.match(first, /Once that is done, the site has not kept your e-mail address\. It may then send you one more e-mail to say so; that would be its last\./,
    "her address is still on the invitation list until the clean-up takes it off");
  const told = env.mails.filter((mail) => mail.to === "boss@example.org");
  assert.equal(told.length, 1);
  assert.match(told[0].text, /its owner asked for it, which withdraws their consent\.\n/);

  // her consent is over, although its record is still there: nothing more is recorded, submitted or accepted
  const me = await body(await ana("/api/me"));
  assert.deepEqual([me.consent, me.consent_current], [null, false]);
  assert.equal((await ana("/api/recordings", { method: "POST", json: { session: 2 } })).status, 403);
  assert.equal((await ana(`/api/recordings/${draft.id}/takes/s01_001`, { method: "PUT", body: goodTake() })).status, 403);
  assert.equal((await ana(`/api/recordings/${draft.id}/submit`, { method: "POST", json: { incomplete_ok: true } })).status, 403);
  assert.equal((await ana("/api/me/name", { method: "POST", json: { credit_name: "Ana again" } })).status, 403);
  // what is left of hers is only waiting to be deleted: reviewers neither see nor hear it any more
  assert.equal((await rev(`/api/review/${anaId}/${waiting.id}`, { method: "POST", json: { decision: "accept" } })).status, 404);
  assert.equal((await rev(`/api/review/${anaId}/${waiting.id}`)).status, 404);
  assert.equal((await rev(`/api/review/${anaId}/${waiting.id}/takes/s02_001`)).status, 404);
  const queue = await body(await rev("/api/review"));
  assert.deepEqual(queue.waiting, []);
  assert.deepEqual(queue.accepted.map((entry) => entry.name), [null], "nor her name");
  assert.equal((await body(await ana("/api/me/export"))).consent.email, "ana@example.org", "her own copy still shows what is stored");
  // a take that arrived from elsewhere after the record (admin.js works in a process of its own) is not hers to keep
  const late = { ...stored(env, `recordings/${anaId}/${draft.id}/recording.json`), id: "r0late0late0", created_at: new Date(Date.now() + 1000).toISOString() };
  await env.TAKES.put(`recordings/${anaId}/${late.id}/recording.json`, JSON.stringify(late));

  env.mails.length = 0;
  assert.deepEqual(await finishErasures(env, Date.now() + 3600 * 1000), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(anaId)), [`erasures/${anaId}.json`]);
  assert.deepEqual(stored(env, "config/invites.json").emails, []);
  assert.deepEqual(stored(env, `erasures/${anaId}.json`), marker, "the record is as it was");
  const second = env.mails.find((mail) => mail.to === "ana@example.org").text;
  assert.match(second, /was deleted, as you asked\. It could not all be deleted at that moment: the site finished on \d{1,2} [A-Z][a-z]+ \d{4}\. Keep this e-mail/);
  assert.match(second, /Your recordings and their reviews, if any were still there\./);
  assert.match(second, /All of it is gone from our storage now, and from its second copy at the next nightly run\./);
  assert.match(second, /we stop offering it within one month/);
  const again = env.mails.filter((mail) => mail.to === "boss@example.org");
  assert.equal(again.length, 1, "the admins are told again, in case the first e-mail never left");
  assert.match(again[0].text, /The site finished this deletion on \d{1,2} [A-Z][a-z]+ \d{4}: it could not be finished at once\. If you were told of it before, this is the same one\./);
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 }, "done once");
});

test("a reviewer who deleted their own account keeps signing in; the record of it still runs out", async () => {
  const { rev, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  const { noteSignIn } = await import("../src/auth.js");
  await rev("/api/consent", { method: "POST", json: consentForm() });
  const { volunteer } = await body(await rev("/api/me"));
  const deleted = await body(await rev("/api/me", { method: "DELETE", json: { confirm: "delete" } }));
  assert.equal(deleted.deleted, true);
  await idle();
  const receipt = env.mails.at(-1).text;
  assert.match(receipt, /named in the site's settings as a reviewer or admin, so it can still sign in/);
  assert.match(receipt, /Your address stays in the site's settings/);
  assert.doesNotMatch(receipt, /can no longer sign in|last e-mail/);

  // they sign in again every day: that is no erasure to finish
  const erasedAt = Date.parse(stored(env, `erasures/${volunteer}.json`).erased_at);
  for (const day of [1, 2, 3]) {
    await noteSignIn(env, "rev@example.org", erasedAt + day * DAY);
    assert.deepEqual(await finishErasures(env, erasedAt + day * DAY), { finished: 0, markers: 0 });
    assert.ok(env.TAKES.objects.has(`volunteers/${volunteer}/seen.json`), "the month of their sign-in is theirs to keep");
  }
  assert.deepEqual(await finishErasures(env, erasedAt + 30 * DAY), { finished: 0, markers: 1 });
  assert.ok(!env.TAKES.objects.has(`erasures/${volunteer}.json`));
});

test("a record without a proof of consent runs out also when its volunteer came back", async () => {
  const { ana, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  await startRecording(ana);
  const { volunteer } = await body(await ana("/api/me"));
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  const erasedAt = Date.parse(stored(env, `erasures/${volunteer}.json`).erased_at);
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const recording = await startRecording(ana); // invited again, accepted again, records again
  assert.deepEqual(await finishErasures(env, erasedAt + 5 * DAY), { finished: 0, markers: 0 });
  assert.equal((await body(await ana("/api/recordings"))).recordings[0].id, recording.id, "what she recorded since is not touched");
  assert.deepEqual(await finishErasures(env, erasedAt + 30 * DAY), { finished: 0, markers: 1 });
  assert.ok(!env.TAKES.objects.has(`erasures/${volunteer}.json`));
  assert.equal((await body(await ana("/api/recordings"))).recordings.length, 1);
});

test("a proof of consent from an earlier time counts as kept in the receipt", async () => {
  const { ana, rev, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  const anaId = await acceptedRecording(ana, rev, "Ana");
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await startRecording(ana); // back, with nothing accepted this time
  await idle();
  env.mails.length = 0;
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.equal(marker.consent, undefined);
  assert.equal(marker.earlier.length, 1);
  const receipt = env.mails.at(-1).text;
  assert.doesNotMatch(receipt, /are deleted after 30 days/, "the record holds an earlier proof, so it stays");
  assert.match(receipt, /we stop offering it within one month/);
  assert.match(receipt, /we keep this proof of your consent/);
  assert.match(receipt, /we delete this proof 12 months after your earlier account was deleted, and it leaves the second copy of the storage within 7 days after that\./);
  assert.deepEqual(await finishErasures(env, Date.now() + 360 * DAY), { finished: 0, markers: 0 });
  assert.ok(env.TAKES.objects.has(`erasures/${anaId}.json`));
  assert.deepEqual(await finishErasures(env, Date.now() + 370 * DAY), { finished: 0, markers: 1 }, "and goes when it is over");
});

test("someone whose invitation was ended and whose data was kept is asked by e-mail, and can answer by e-mail", async () => {
  const { ana, env } = setup();
  const { removeInactive } = await import("../src/worker.js");
  const { run } = await import("../admin.js");
  await startRecording(ana, 1, "Ana"); // not invited (any more): she cannot sign in
  const { volunteer } = await body(await ana("/api/me"));
  await idle();
  env.mails.length = 0;
  const now = Date.now();
  assert.deepEqual(await removeInactive(env, now + 1200 * DAY), { warned: 1, erased: 0 });
  const warning = env.mails[0].text;
  assert.match(warning, /TO KEEP YOUR RECORDINGS\nYour invitation was ended, so you cannot sign in\. Write to .* before /);
  assert.doesNotMatch(warning, /Sign in at/);

  // she answers; the admin notes it, which counts like a sign-in
  const realNow = Date.now;
  Date.now = () => now + 1210 * DAY;
  try {
    assert.match(await run(env, ["keep", "ana@example.org"]), /^ana@example\.org: noted, like a sign-in this month\. Their data is kept;/);
    assert.match(await run(env, ["keep", "nobody@example.org"]), /there is nothing to keep/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(stored(env, `volunteers/${volunteer}/seen.json`).warned_at, undefined);
  assert.deepEqual(await removeInactive(env, now + 1240 * DAY), { warned: 0, erased: 0 });
  assert.ok(env.TAKES.objects.has(`volunteers/${volunteer}/consent.json`));
  const exported = await body(await ana("/api/me/export"));
  assert.equal(exported.unused_account_warning_sent_at, null);
});

test("nobody decides on their own recording when another reviewer can", async () => {
  const { rev, env } = setup(); // REVIEWERS: rev and another
  const recording = await startRecording(rev);
  await rev(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await rev(`/api/recordings/${recording.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const { volunteer } = await body(await rev("/api/me"));
  const own = await rev(`/api/review/${volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } });
  assert.equal(own.status, 403);
  assert.match((await body(own)).error, /your own recording: another reviewer decides/);
  const other = (path, init = {}) => {
    env.DEV_EMAIL = "other@example.org";
    if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
    return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
  };
  assert.equal((await other(`/api/review/${volunteer}/${recording.id}`, { method: "POST", json: { decision: "accept" } })).status, 200);

  // a site with one reviewer, the person who runs it, lets them try it out with their own voice
  const single = setup();
  single.env.REVIEWERS = "rev@example.org";
  const second = await startRecording(single.rev);
  await single.rev(`/api/recordings/${second.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  await single.rev(`/api/recordings/${second.id}/submit`, { method: "POST", json: { incomplete_ok: true } });
  const id = (await body(await single.rev("/api/me"))).volunteer;
  assert.equal((await single.rev(`/api/review/${id}/${second.id}`, { method: "POST", json: { decision: "accept" } })).status, 200);
});

test("every record of a deleted account carries the site's mark", async () => {
  const { ana, env } = setup();
  const { erasureMarkKey, erasureMarkTime } = await import("../src/storage.js");
  await startRecording(ana);
  const { volunteer } = await body(await ana("/api/me"));
  const before = Date.now();
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  const { plainMetadata } = env.TAKES.objects.get(`erasures/${volunteer}.json`);
  const at = await erasureMarkTime(await erasureMarkKey(env), volunteer, plainMetadata.erased);
  assert.ok(at >= before && at <= Date.now(), "the mark says when the record was written, and is the site's");
  assert.equal(await erasureMarkTime(await erasureMarkKey(env), "0".repeat(16), plainMetadata.erased), null, "it is for this volunteer only");
});

// ---- what the third review of December 2026 added ----

const asUser = (env, email) => (path, init = {}) => {
  env.DEV_EMAIL = email;
  if (init.json) init = { ...init, body: JSON.stringify(init.json), headers: { "Content-Type": "application/json" } };
  return worker.fetch(new Request(`http://localhost:8787${path}`, asPage(path, init)), env);
};
const pause = () => new Promise((resolve) => { setTimeout(resolve, 5); });

test("someone the site had deleted comes back and then withdraws: the earlier deletion becomes a withdrawal too", async () => {
  const { ana, rev, env } = setup();
  env.ADMINS = "boss@example.org";
  const boss = asUser(env, "boss@example.org");
  await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
  const anaId = await acceptedRecording(ana, rev, "Ana");
  await boss("/api/admin/invites", { method: "DELETE", json: { email: "ana@example.org", data: "erase" } });
  await idle();
  const ended = stored(env, `erasures/${anaId}.json`);
  assert.equal(ended.reason, "ended");

  // invited again, she accepts the terms, records nothing that is accepted, and deletes her account
  await pause();
  await startRecording(ana, 1, "Ana");
  await idle();
  env.mails.length = 0;
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.equal(marker.reason, "withdrawn");
  assert.equal(marker.consent, undefined, "nothing was accepted this time");
  assert.equal(marker.earlier.length, 1);
  assert.equal(marker.earlier[0].reason, "withdrawn", "what the site had deleted before is withdrawn from now");
  assert.equal(marker.earlier[0].withdrawn_at, marker.erased_at);
  assert.equal(marker.earlier[0].erased_at, ended.erased_at);
  assert.deepEqual(marker.earlier[0].consent, ended.consent);
  // the receipt promises a month, and now someone is told to keep the promise
  assert.match(env.mails.find((mail) => mail.to === "ana@example.org").text, /we stop offering it within one month/);
  const notice = env.mails.find((mail) => mail.to === "boss@example.org");
  assert.ok(notice, "the admins are told");
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(oneMonthAfter(marker.erased_at));
  assert.ok(notice.text.includes(`stop offering it by ${day}`));
});

test("a consent to publishing models taken back under earlier terms stays on record through a later deletion", async () => {
  const { ana, rev, env } = setup();
  env.ADMINS = "boss@example.org";
  const boss = asUser(env, "boss@example.org");
  await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
  const anaId = await acceptedRecording(ana, rev, "Ana");
  const consentKey = `volunteers/${anaId}/consent.json`;

  // under the terms of 2026-12-19 and before, the consent to publishing the models could be taken back by itself
  const withdrawnAt = "2026-12-19T10:00:00.000Z";
  await env.TAKES.put(consentKey, JSON.stringify({
    ...stored(env, consentKey), consent_version: "2026-12-19", accepted: { ...EARLIER_TICKED["2026-12-19"], models: false },
    models_changed_at: withdrawnAt, models_withdrawn_at: withdrawnAt,
  }));
  assert.equal((await body(await ana("/api/me"))).consent_current, false, "older terms: accepted again before recording");

  // the site deletes her account for another reason: that she took it back stays in the proof. The texts no longer
  // speak of it: without a yes in step 2 no model is published
  await idle();
  env.mails.length = 0;
  await boss("/api/admin/invites", { method: "DELETE", json: { email: "ana@example.org", data: "erase" } });
  await idle();
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.equal(marker.reason, "ended");
  assert.equal(marker.consent.models_withdrawn_at, withdrawnAt, "the proof keeps it");
  const receipt = env.mails.find((mail) => mail.to === "ana@example.org").text;
  const notice = env.mails.find((mail) => mail.to === "boss@example.org").text;
  assert.match(receipt, /is not published yet, we never publish it/);
  assert.match(notice, /- Never publish a model that learned from these recordings and is not published yet/);
  for (const text of [receipt, notice]) assert.doesNotMatch(text, /taken back|took back/);
});

test("deleting again what was deleted before: a note without a proof gets a new date, the receipt says what went when", async () => {
  const { ana, rev, env } = setup();
  const { eraseVolunteer, finishErasures } = await import("../src/worker.js");
  // ana never accepts the terms and deletes her account; a month later she is invited again and does it again
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-11-01T00:00:00.000Z" } }));
  const first = await eraseVolunteer(env, "ana@example.org", { now: new Date("2026-11-13T09:00:00.000Z") });
  const { volunteer } = await body(await ana("/api/me"));
  assert.equal(first.erased_at, "2026-11-13T09:00:00.000Z");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-12-10T00:00:00.000Z" } }));
  await env.TAKES.put(`volunteers/${volunteer}/seen.json`, JSON.stringify({ month: "2026-12" }));
  const second = await eraseVolunteer(env, "ana@example.org", { now: new Date("2026-12-12T09:00:00.000Z") });
  assert.equal(second.erased_at, "2026-12-12T09:00:00.000Z", "a new deletion: the note is kept its 30 days from now");
  assert.equal(stored(env, `erasures/${volunteer}.json`).erased_at, "2026-12-12T09:00:00.000Z");
  assert.match(erasureMail("ana@example.org", second).text, /^This is a receipt\. On 12 December 2026 at 09:00 UTC/);
  assert.deepEqual(await finishErasures(env, Date.parse("2026-12-13T09:00:00.000Z")), { finished: 0, markers: 0 }, "not deleted a day later");
  // asked once more with nothing left: nothing changes
  const third = await eraseVolunteer(env, "ana@example.org", { now: new Date("2026-12-20T09:00:00.000Z") });
  assert.deepEqual([third.erased_at, third.deleted_at, third.deleted], ["2026-12-12T09:00:00.000Z", "2026-12-12T09:00:00.000Z", 0]);

  // with a proof, the record keeps the time of the first deletion, and the receipt says the recordings went then
  const { bea } = { bea: asUser(env, "bea@example.org") };
  const beaId = await acceptedRecording(bea, rev, "Bea");
  const gone = await eraseVolunteer(env, "bea@example.org", { now: new Date(Date.now() + 1000) });
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["bea@example.org"], invited_at: { "bea@example.org": new Date(Date.now() + 2000).toISOString() } }));
  const later = await eraseVolunteer(env, "bea@example.org", { now: new Date(Date.now() + 86400000) });
  assert.equal(later.erased_at, gone.erased_at);
  assert.equal(stored(env, `erasures/${beaId}.json`).erased_at, gone.erased_at);
  assert.notEqual(later.deleted_at, gone.erased_at, "the receipt is dated when this deletion happened");
  const receipt = erasureMail("bea@example.org", later).text;
  assert.match(receipt, /- Your recordings had already been deleted on \d{1,2} [A-Z][a-z]+ \d{4}\./);
  assert.match(receipt, /- The record of your consent had already been deleted on \d{1,2} [A-Z][a-z]+ \d{4} \(a proof of it is kept, see below\)\./);
  assert.doesNotMatch(receipt, /You had no recordings|Your consent ended/);
  assert.match(receipt, /A reviewer had accepted recordings of yours/);
  // the record says when it was last written, because that is now later than the deletion it stands for
  assert.equal(stored(env, `erasures/${beaId}.json`).written_at, later.deleted_at);
});

test("the daily clean-up never touches what a volunteer recorded since they came back, with or without their consent record", async () => {
  const { ana, rev, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  const anaId = await acceptedRecording(ana, rev, "Ana");
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await pause();
  // she is invited again, accepts again, and a new recording of hers is accepted
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": new Date().toISOString() } }));
  await pause();
  const newId = await acceptedRecording(ana, rev, "Ana");
  assert.equal(newId, anaId);
  const of = () => [...env.TAKES.objects.keys()].filter((key) => key.includes(anaId) && !key.startsWith("erasures/")).sort();
  const before = of();
  assert.ok(before.some((key) => key.startsWith("accepted/")) && before.some((key) => key.endsWith(".wav")));
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 });
  assert.deepEqual(of(), before);

  // her consent record goes missing (a fault, or someone who can write to the storage): her recordings stay
  const record = env.TAKES.objects.get(`erasures/${anaId}.json`);
  await env.TAKES.delete(`volunteers/${anaId}/consent.json`);
  let rewritten = 0;
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.put = (key, ...rest) => { if (key.startsWith("erasures/")) rewritten += 1; return put(key, ...rest); };
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 });
  assert.deepEqual(of(), before.filter((key) => !key.endsWith("consent.json")), "nothing but the consent is gone, and that was not our doing");
  assert.equal(rewritten, 0);
  assert.equal(env.TAKES.objects.get(`erasures/${anaId}.json`), record, "the record and its mark are as they were");
  env.TAKES.put = put;

  // an old consent put back in its place (from before the erasure) is deleted; the recordings still stay
  const erasedAt = stored(env, `erasures/${anaId}.json`).erased_at;
  await env.TAKES.put(`volunteers/${anaId}/consent.json`, JSON.stringify({ email: "ana@example.org", accepted_at: new Date(Date.parse(erasedAt) - 1000).toISOString() }));
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual(of(), before.filter((key) => !key.endsWith("consent.json")));
});

test("someone who is invited again after a deletion that stopped half-way starts from nothing", async () => {
  const { ana, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-11-01T00:00:00.000Z" } }));
  const old = await startRecording(ana);
  await ana(`/api/recordings/${old.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  const { volunteer } = await body(await ana("/api/me"));
  // her erasure stops after its record: the consent, the draft and the invitation are still there (the server
  // stopped at that moment, say)
  await pause();
  const erasedAt = new Date().toISOString();
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: erasedAt, reason: "withdrawn" }));
  // takes whose recording.json went with the part that was deleted
  await env.TAKES.put(`recordings/${volunteer}/r0orphan0old/s01_001.wav`, goodTake(), { customMetadata: { recorded_at: new Date(Date.parse(erasedAt) - 1000).toISOString() } });
  await pause();
  // an admin invites her again before the clean-up has run. The page shows her the terms, because her consent is over
  await changeInvite(env, "ana@example.org", true);
  assert.equal((await body(await ana("/api/me"))).consent, null);
  assert.equal((await body(await ana("/api/recordings"))).recordings.length, 1, "what is not deleted yet is still hers to see");
  await pause();
  const fresh = await startRecording(ana, 1);
  assert.notEqual(fresh.id, old.id, "the draft from before the deletion is not handed back to record into");
  await ana(`/api/recordings/${fresh.id}/takes/s01_002`, { method: "PUT", body: goodTake() });
  const consent = stored(env, `volunteers/${volunteer}/consent.json`);
  assert.ok(consent.accepted_at > erasedAt);
  assert.deepEqual(consent.earlier, [], "the new consent carries nothing of the one that was deleted");
  const hers = () => [...env.TAKES.objects.keys()].filter((key) => key.startsWith(`recordings/${volunteer}/`)).sort();
  assert.deepEqual(hers(), [`recordings/${volunteer}/${fresh.id}/recording.json`, `recordings/${volunteer}/${fresh.id}/s01_002.wav`],
    "accepting again deleted what the deletion still owed, before the new consent was written");
  await idle();
  env.mails.length = 0;
  assert.deepEqual(await finishErasures(env), { finished: 0, markers: 0 }, "nothing is left for the clean-up");
  await idle();
  assert.deepEqual(hers().length, 2, "what she made since stays");
  assert.deepEqual(stored(env, "config/invites.json").emails, ["ana@example.org"], "her new invitation stays");
  assert.equal((await body(await ana("/api/me"))).consent_current, true);
  assert.deepEqual(env.mails, [], "no receipt of a deletion to someone who is back");

  // takes without their recording.json are dated by themselves: the old one goes, hers of today stays
  await env.TAKES.put(`recordings/${volunteer}/r0orphan0old/s01_001.wav`, goodTake(), { customMetadata: { recorded_at: new Date(Date.parse(erasedAt) - 1000).toISOString() } });
  await env.TAKES.delete(`recordings/${volunteer}/${fresh.id}/recording.json`);
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
  assert.deepEqual(hers(), [`recordings/${volunteer}/${fresh.id}/s01_002.wav`]);
});

test("a finished erasure of someone who never accepted the terms does not speak of a consent", async () => {
  const { ana, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  env.receiptRetryMs = [1, 1];
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-11-01T00:00:00.000Z" } }));
  const { volunteer } = await body(await ana("/api/me"));
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: new Date().toISOString(), reason: "withdrawn" }));
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
  await idle();
  const receipt = env.mails.at(-1);
  assert.equal(receipt.to, "ana@example.org");
  assert.doesNotMatch(receipt.text, /Your consent ended|The record of your consent/);
  assert.match(receipt.text, /Your invitation and your sign-ins/);
});

test("a warning about an unused account that is long past is sent again, not acted on", async () => {
  const { ana, env } = setup();
  const { removeInactive } = await import("../src/worker.js");
  await startRecording(ana, 1, "Ana");
  const { volunteer } = await body(await ana("/api/me"));
  await idle();
  env.mails.length = 0;
  const now = Date.now() + 1200 * DAY;
  // a record of a warning from long ago is in the storage (the site was off, or someone put an old record back)
  await env.TAKES.put(`volunteers/${volunteer}/seen.json`, JSON.stringify({ month: "2026-12", warned_at: new Date(now - 200 * DAY).toISOString() }));
  assert.deepEqual(await removeInactive(env, now), { warned: 1, erased: 0 }, "she is told again first");
  assert.ok(env.TAKES.objects.has(`volunteers/${volunteer}/consent.json`));
  assert.deepEqual(await removeInactive(env, now + 29 * DAY), { warned: 0, erased: 0 });
  assert.deepEqual(await removeInactive(env, now + 30 * DAY), { warned: 0, erased: 1 });
});

// ---- what the third independent check of December 2026 added ----

test("a later deletion under a newer invitation is finished too, and the admins hear of the withdrawal whatever fails", async (t) => {
  const { ana, rev, env } = setup();
  const { eraseVolunteer, finishErasures } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org";
  env.receiptRetryMs = [1, 1];
  // an admin ends ana's invitation and erases her data, of which a recording had been accepted
  const anaId = await acceptedRecording(ana, rev, "Ana");
  const first = await eraseVolunteer(env, "ana@example.org", { reason: "ended" });
  await pause();
  // she is invited again and signs in, but does not accept the terms. Then she deletes her account herself
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": new Date().toISOString() } }));
  await env.TAKES.put(`volunteers/${anaId}/seen.json`, JSON.stringify({ month: "2026-12" }));
  await pause();
  await idle();
  env.mails.length = 0;
  t.mock.method(console, "error", () => {});
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.put = async (key, ...rest) => {
    if (key === "config/invites.json") throw new Error("storage: PUT failed with HTTP 503");
    return put(key, ...rest);
  };
  const answer = await body(await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } }));
  env.TAKES.put = put;
  await idle();
  assert.equal(answer.pending, true, "the invitation could not be ended");
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.equal(marker.erased_at, first.erased_at, "the record keeps the time of the deletion: the training counts from it");
  assert.equal(marker.reason, "withdrawn");
  assert.ok(marker.withdrawn_at > first.erased_at);
  assert.equal(marker.written_at, marker.withdrawn_at, "and says when it was last written");
  const told = env.mails.filter((mail) => mail.to === "boss@example.org");
  assert.equal(told.length, 1, "the admins are told at once, before anything else can fail");
  assert.match(told[0].text, /the site had deleted it on \d{1,2} [A-Z][a-z]+ \d{4}; its owner has now asked for the deletion, which withdraws their consent/);

  // her invitation is newer than the first deletion but older than this one: the clean-up ends it
  env.mails.length = 0;
  assert.deepEqual(await finishErasures(env, Date.now() + 1000), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual(stored(env, "config/invites.json").emails, []);
  const receipt = env.mails.find((mail) => mail.to === "ana@example.org").text;
  assert.match(receipt, /you withdrew your consent and asked us to delete what we keep about you\. The Quenya Voices account of this e-mail address had already been deleted on \d{1,2} [A-Z][a-z]+ \d{4}; what was still there went on \d{1,2} [A-Z][a-z]+ \d{4}\. Keep this e-mail/);
  assert.match(receipt, /- The record of your consent had already been deleted on \d{1,2} [A-Z][a-z]+ \d{4} \(a proof of it is kept, see below\)\./);
  assert.match(receipt, /we stop offering it within one month/);
  assert.equal(env.mails.filter((mail) => mail.to === "boss@example.org").length, 1, "and the admins once more");
  assert.deepEqual(await finishErasures(env, Date.now() + 2000), { finished: 0, markers: 0 });
});

test("someone who came back and leaves again: the receipt tells their two times here apart, and the admins are told", async () => {
  const { ana, rev, env } = setup();
  const { eraseVolunteer } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org";
  const anaId = await acceptedRecording(ana, rev, "Ana");
  const first = await eraseVolunteer(env, "ana@example.org", { reason: "ended" });
  await pause();
  await ana("/api/consent", { method: "POST", json: consentForm() }); // back: she accepts again and records nothing
  await pause();
  await idle();
  env.mails.length = 0;
  assert.equal((await body(await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } }))).deleted, true);
  await idle();
  const marker = stored(env, `erasures/${anaId}.json`);
  assert.equal(marker.consent, undefined, "nothing was accepted this time");
  assert.deepEqual(marker.earlier.map((entry) => [entry.erased_at, entry.reason, entry.withdrawn_at]), [[first.erased_at, "withdrawn", marker.erased_at]]);
  const receipt = env.mails.find((mail) => mail.to === "ana@example.org").text;
  assert.match(receipt, /- Your consent ended, and its record was deleted\.\n/, "the proof that is kept is not of this consent");
  assert.match(receipt, /- No recordings from this time\. Those of your earlier time here had been deleted on \d{1,2} [A-Z][a-z]+ \d{4}\./);
  assert.doesNotMatch(receipt, /You had no recordings/);
  assert.match(receipt, /- With that record, what you had agreed to in your earlier time here, and when\. A reviewer had accepted recordings of yours then, so they may be part of a trained model/);
  assert.match(receipt, /we stop offering it within one month/);
  const told = env.mails.filter((mail) => mail.to === "boss@example.org");
  assert.equal(told.length, 1, "what the site had deleted before is withdrawn from now: the admins have a month");
  assert.match(told[0].text, /its owner asked for it, which withdraws their consent/);
});

test("the admins' notice of a withdrawal counts the month from the withdrawal, not from the earlier deletion", () => {
  const text = erasureNotice({ notify: true, reason: "withdrawn", erased_at: "2026-12-19T10:00:00.000Z", withdrawn_at: "2026-12-22T10:00:00.000Z" }).text;
  assert.match(text, /stop offering it by 22 January 2027/);
  assert.match(text, /the site had deleted it on 19 December 2026; its owner has now asked for the deletion/);
});

test("a deletion finished long after it began: the receipt says the second copy takes its week", async (t) => {
  const { ana, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-11-01T00:00:00.000Z" } }));
  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  const { volunteer } = await body(await ana("/api/me"));
  await idle();
  env.mails.length = 0;
  // the server stopped right after it had written the record, and the clean-up did not run for ten days
  await pause();
  const erasedAt = new Date().toISOString();
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: erasedAt, reason: "withdrawn" }));
  t.mock.method(console, "error", () => {});
  assert.deepEqual(await finishErasures(env, Date.parse(erasedAt) + 10 * DAY), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(volunteer)), [`erasures/${volunteer}.json`]);
  assert.equal(env.mails.length, 1);
  assert.match(env.mails[0].text, /It could not all be deleted at that moment: the site finished on /);
  assert.match(env.mails[0].text, /All of it is gone from our storage now, and from its second copy within 7 days\./);
  assert.match(env.mails[0].text, /- Your consent ended, and its record was deleted\.\n/);
});

test("a reviewer's own deletion that the storage refused is finished too, and they are told", async (t) => {
  const { rev, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  env.receiptRetryMs = [1, 1];
  const recording = await startRecording(rev);
  await rev(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  const { volunteer } = await body(await rev("/api/me"));
  await idle();
  env.mails.length = 0;
  t.mock.method(console, "error", () => {});
  const remove = env.TAKES.delete.bind(env.TAKES);
  env.TAKES.delete = async () => { throw new Error("storage: DELETE failed with HTTP 503"); };
  assert.equal((await body(await rev("/api/me", { method: "DELETE", json: { confirm: "delete" } }))).pending, true);
  env.TAKES.delete = remove;
  await idle();
  // A session from before the deletion is still in the storage (it refused to delete it). They are named in
  // the settings, so they sign in again: that is a new session. Their old consent does not count any more.
  const erasedAt = Date.parse(stored(env, `erasures/${volunteer}.json`).erased_at);
  await env.TAKES.put("auth/sessions/old.json", JSON.stringify({ email: "rev@example.org", created_at: new Date(erasedAt - 1000).toISOString(), expires_at: new Date(erasedAt + DAY).toISOString() }));
  await pause();
  await env.TAKES.put("auth/sessions/new.json", JSON.stringify({ email: "rev@example.org", created_at: new Date().toISOString(), expires_at: new Date(Date.now() + DAY).toISOString() }));
  assert.equal((await body(await rev("/api/me"))).consent, null);
  assert.equal((await rev(`/api/recordings/${recording.id}/takes/s01_002`, { method: "PUT", body: goodTake() })).status, 403);
  env.mails.length = 0;
  assert.deepEqual(await finishErasures(env, Date.now() + 1000), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(volunteer)), [`erasures/${volunteer}.json`]);
  assert.ok(!env.TAKES.objects.has("auth/sessions/old.json"), "the sign-in from before ended, as the deletion promised");
  assert.ok(env.TAKES.objects.has("auth/sessions/new.json"), "the one they started since is theirs");
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, "rev@example.org");
  assert.match(env.mails[0].text, /the site finished on /);
  assert.match(env.mails[0].text, /named in the site's settings as a reviewer or admin, so it can still sign in/);
  assert.deepEqual(await finishErasures(env, Date.now() + 2000), { finished: 0, markers: 0 });
});

test("the notice of a deletion reaches each admin: one whose mail fails is tried again, the others get it once", async (t) => {
  const { ana, rev, env } = setup();
  env.ADMINS = "boss@example.org, chief@example.org";
  env.receiptRetryMs = [1, 1];
  await acceptedRecording(ana, rev, "Ana");
  await idle();
  env.mails.length = 0;
  t.mock.method(console, "error", () => {});
  let refused = 0;
  const send = env.sendMail;
  env.sendMail = async (mail) => {
    if (mail.to === "chief@example.org" && refused < 2) { refused += 1; throw Object.assign(new Error("421 try later"), { code: "ECONNECTION" }); }
    return send(mail);
  };
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  const notices = env.mails.filter((mail) => mail.subject === "Quenya Voices: an account with accepted recordings was deleted");
  assert.deepEqual(notices.map((mail) => mail.to).sort(), ["boss@example.org", "chief@example.org"]);
  assert.equal(refused, 2);
});

// ---- what the fourth independent check of December 2026 added ----

test("the invitation a deletion was made under always goes; what is newer than the deletion is never deleted", async (t) => {
  // Bob is a reviewer who is also on the invitation list. He deletes his account while the storage refuses the
  // new list, signs in again (he is named in the settings), accepts the terms and records.
  const { env } = setup();
  const { eraseVolunteer, finishErasures } = await import("../src/worker.js");
  env.REVIEWERS = "rev@example.org, bob@example.org";
  const bob = asUser(env, "bob@example.org");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["bob@example.org"], invited_at: { "bob@example.org": "2026-11-01T00:00:00.000Z" } }));
  await startRecording(bob);
  const { volunteer } = await body(await bob("/api/me"));
  await idle();
  t.mock.method(console, "error", () => {});
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.put = async (key, ...rest) => {
    if (key === "config/invites.json") throw new Error("storage: PUT failed with HTTP 503");
    return put(key, ...rest);
  };
  const erased = await eraseVolunteer(env, "bob@example.org");
  env.TAKES.put = put;
  assert.deepEqual([erased.pending, erased.pending_invitation], [true, true]);
  await pause();
  const again = await startRecording(bob, 2);
  await bob(`/api/recordings/${again.id}/takes/s02_001`, { method: "PUT", body: goodTake() });
  await idle();
  env.mails.length = 0;
  const his = () => [...env.TAKES.objects.keys()].filter((key) => key.includes(volunteer) && !key.startsWith("erasures/")).sort();
  const made = his();
  assert.equal(made.length, 3, "a new consent, a recording and a take");

  assert.deepEqual(await finishErasures(env, Date.now() + DAY), { finished: 1, markers: 0 });
  await idle();
  assert.deepEqual(stored(env, "config/invites.json").emails, [], "the invitation his deletion was to end is ended");
  assert.deepEqual(his(), made, "what he made since is his");
  assert.deepEqual(env.mails, [], "and he is back: no receipt of a deletion");
  // later he is no reviewer any more: nothing of his is deleted because of that old deletion
  env.REVIEWERS = "rev@example.org";
  assert.deepEqual(await finishErasures(env, Date.now() + 2 * DAY), { finished: 0, markers: 0 });
  assert.deepEqual(his(), made);
  assert.deepEqual(env.mails, []);
});

test("a list from before invitations carried their time: what someone made since they came back is kept", async () => {
  // v0.1.0 kept no time with an invitation, and already wrote records of deleted accounts. Ana was deleted,
  // invited again and accepted the terms again, all before the times were kept.
  const { ana, env } = setup();
  const { finishErasures, removeOld, volunteerId } = await import("../src/worker.js");
  const { maySignIn } = await import("../src/auth.js");
  const volunteer = await volunteerId(env, "ana@example.org");
  const erasedAt = new Date(Date.now() - 5 * DAY).toISOString();
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: erasedAt }));
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org", "bea@example.org"], invited_at: {} }));
  const recording = await startRecording(ana);
  await ana(`/api/recordings/${recording.id}/takes/s01_001`, { method: "PUT", body: goodTake() });
  // bea was deleted and never came back: her undated invitation is the one her deletion had to end
  const beaId = await volunteerId(env, "bea@example.org");
  await env.TAKES.put(`erasures/${beaId}.json`, JSON.stringify({ volunteer: beaId, erased_at: erasedAt }));
  await idle();
  env.mails.length = 0;
  const hers = () => [...env.TAKES.objects.keys()].filter((key) => key.includes(volunteer) && !key.startsWith("erasures/")).sort();
  const before = hers();

  const now = Date.now() + 1000;
  assert.deepEqual(await finishErasures(env, now), { finished: 2, markers: 0 });
  await idle();
  assert.deepEqual(hers(), before, "nothing she made since she came back is deleted");
  assert.deepEqual(stored(env, "config/invites.json").emails, [], "an invitation without a date counts as older than the deletion");
  assert.equal(await maySignIn(env, "ana@example.org"), false);
  assert.deepEqual(env.mails.map((mail) => mail.to), ["bea@example.org"], "bea is told that her deletion is finished; ana, who is back, gets no receipt");
  // the admin invites her again, as the README says for an upgrade: she is in, with all of it
  await changeInvite(env, "ana@example.org", true, now + 1000);
  assert.equal(await maySignIn(env, "ana@example.org"), true);
  assert.equal((await body(await ana("/api/recordings"))).recordings.length, 1);
  assert.deepEqual(await finishErasures(env, now + DAY), { finished: 0, markers: 0 });
  assert.deepEqual(hers(), before);
  assert.equal(await removeOld(env, now + DAY), 0);
});

test("the notices to the admins: one that cannot be read, sent or deleted does not hold back the others", async (t) => {
  const { env } = setup();
  const { sendNotices, noticesWaiting } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org, chief@example.org";
  const old = "2026-12-01T00:00:00.000Z";
  const now = Date.parse("2026-12-02T00:00:00.000Z");
  const notice = (to, text = "t") => JSON.stringify({ subject: "s", text, to, created_at: old });
  // the first in the list was sent to everyone and could not be deleted then; the second cannot be read
  await env.TAKES.put("notices/0a.json", notice([]));
  await env.TAKES.put("notices/1b.json", "{ not json");
  await env.TAKES.put("notices/ff.json", notice(["boss@example.org"], "the one that matters"));
  const remove = env.TAKES.delete.bind(env.TAKES);
  env.TAKES.delete = async (keys) => {
    if ([keys].flat().includes("notices/0a.json")) throw new Error("storage: DELETE failed with HTTP 503");
    return remove(keys);
  };
  await assert.rejects(sendNotices(env, now), SyntaxError, "what cannot be read is reported");
  assert.deepEqual(env.mails.map((mail) => [mail.to, mail.text]), [["boss@example.org", "the one that matters"]]);
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.startsWith("notices/")), ["notices/0a.json"],
    "the unreadable one is gone, the sent one is still refused");
  env.mails.length = 0;
  assert.equal(await sendNotices(env, now + DAY), 0, "and reported once only; the one that cannot be deleted is not sent again");
  assert.deepEqual(env.mails, []);
  env.TAKES.delete = remove;
  assert.equal(await sendNotices(env, now + 2 * DAY), 0);
  assert.equal(await noticesWaiting(env), 0);

  // sent now, but the storage refuses to delete it or to mark it: it is not sent again the next day
  await env.TAKES.put("notices/22.json", notice(["chief@example.org"]));
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.delete = async () => { throw new Error("storage: DELETE failed with HTTP 503"); };
  env.TAKES.put = async () => { throw new Error("storage: PUT failed with HTTP 503"); };
  assert.equal(await sendNotices(env, now), 0);
  assert.equal(await sendNotices(env, now + DAY), 0);
  env.TAKES.delete = remove;
  env.TAKES.put = put;
  assert.deepEqual(env.mails.map((mail) => mail.to), ["chief@example.org"], "once");

  // the storage does not answer when a waiting notice is read: it stays, and is sent the next day
  await env.TAKES.put("notices/2a.json", notice(["boss@example.org"], "kept through a bad day"));
  const get = env.TAKES.get.bind(env.TAKES);
  env.TAKES.get = async (key) => {
    if (key === "notices/2a.json") throw new Error("storage: GET failed with HTTP 503");
    return get(key);
  };
  env.mails.length = 0;
  await assert.rejects(sendNotices(env, now), /storage: GET failed with HTTP 503/);
  assert.ok(env.TAKES.objects.has("notices/2a.json"), "not thrown away");
  env.TAKES.get = get;
  assert.equal(await sendNotices(env, now + DAY), 0);
  assert.deepEqual(env.mails.map((mail) => mail.text), ["kept through a bad day"]);
  // nobody is named in ADMINS (a mistake in the settings): what waits keeps waiting
  await env.TAKES.put("notices/2b.json", notice(["boss@example.org"]));
  env.ADMINS = "";
  env.mails.length = 0;
  assert.equal(await sendNotices(env, now), 1);
  assert.ok(env.TAKES.objects.has("notices/2b.json"));
  env.ADMINS = "boss@example.org, chief@example.org";
  assert.equal(await sendNotices(env, now), 0);
  assert.deepEqual(env.mails.map((mail) => mail.to), ["boss@example.org"]);

  // an admin whose mailbox refuses for days: the others are told after three days, with what to do
  t.mock.method(console, "error", () => {});
  await env.TAKES.put("notices/33.json", notice(["chief@example.org"]));
  env.mails.length = 0;
  const send = env.sendMail;
  env.sendMail = async (mail) => {
    if (mail.to === "chief@example.org") throw Object.assign(new Error("550 chief@example.org"), { code: "EENVELOPE" });
    return send(mail);
  };
  assert.equal(await sendNotices(env, Date.parse(old) + 2 * DAY), 1, "still waiting, nothing to report yet");
  await assert.rejects(sendNotices(env, Date.parse(old) + 4 * DAY), (err) => {
    assert.match(err.code, /^the mailbox of an admin has not taken a notice about a deletion for more than 3 days: check ADMINS/);
    assert.doesNotMatch(`${err.code} ${err.message}`, /@/, "no address in what is logged");
    return true;
  });
  assert.equal(await noticesWaiting(env), 1, "it is kept");
});

test("an unused account whose deletion is under way is not warned about", async () => {
  const { ana, env } = setup();
  const { removeInactive } = await import("../src/worker.js");
  await startRecording(ana);
  const { volunteer } = await body(await ana("/api/me"));
  await idle();
  env.mails.length = 0;
  // her deletion wrote its record and stopped; her consent record is still stored. Years pass without a clean-up
  await pause();
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: new Date().toISOString(), reason: "withdrawn" }));
  const later = Date.now() + (site.inactive_account_months + 2) * 31 * DAY;
  assert.deepEqual(await removeInactive(env, later), { warned: 0, erased: 0 });
  assert.deepEqual(env.mails, [], "her receipt said it was the site's last e-mail");
});

test("an invitation made while a deletion is under way is a new one, and stays", async () => {
  const { env } = setup();
  const { eraseVolunteer, finishErasures } = await import("../src/worker.js");
  const begun = Date.now();
  // the admin's invitation lands a moment after the deletion wrote its record
  await changeInvite(env, "ana@example.org", true, begun + 50);
  const erased = await eraseVolunteer(env, "ana@example.org", { now: new Date(begun) });
  assert.equal(erased.pending, undefined);
  assert.deepEqual(stored(env, "config/invites.json").emails, ["ana@example.org"]);
  assert.deepEqual(await finishErasures(env, begun + DAY), { finished: 0, markers: 0 });
  assert.deepEqual(stored(env, "config/invites.json").emails, ["ana@example.org"]);
  // one from before the deletion ends with it
  await changeInvite(env, "bea@example.org", true, begun - 50);
  await eraseVolunteer(env, "bea@example.org", { now: new Date(begun) });
  assert.deepEqual(stored(env, "config/invites.json").emails, ["ana@example.org"]);
});

test("inviting someone who is on the list already is a new invitation, with a new date", async () => {
  const { env } = setup();
  const { removeOld } = await import("../src/worker.js");
  const old = Date.parse("2024-01-01T00:00:00Z");
  await changeInvite(env, "ana@example.org", true, old);
  await changeInvite(env, "bea@example.org", true, old);
  const now = Date.now();
  assert.deepEqual(await changeInvite(env, "ana@example.org", true, now), ["ana@example.org", "bea@example.org"]);
  const list = stored(env, "config/invites.json");
  assert.deepEqual(list.invited_at, { "ana@example.org": new Date(now).toISOString(), "bea@example.org": new Date(old).toISOString() });
  assert.equal(await removeOld(env, now), 1, "the invitation nobody renewed runs out; the renewed one counts from today");
  assert.deepEqual(stored(env, "config/invites.json").emails, ["ana@example.org"]);
});

test("a notice the admins could not be sent is kept, without a name, and sent by the daily clean-up", async (t) => {
  const { ana, rev, env } = setup();
  const { sendNotices, noticesWaiting } = await import("../src/worker.js");
  env.ADMINS = "boss@example.org, chief@example.org";
  env.receiptRetryMs = [1, 1];
  await acceptedRecording(ana, rev, "Ana");
  await idle();
  env.mails.length = 0;
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const send = env.sendMail;
  env.sendMail = async (mail) => {
    if (mail.to === "chief@example.org") throw Object.assign(new Error("550 chief@example.org"), { code: "ECONNECTION" });
    return send(mail);
  };
  await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
  await idle();
  assert.deepEqual(logged, ["the admins could not be told of a deletion: ECONNECTION"]);
  assert.equal(env.mails.filter((mail) => mail.to === "boss@example.org").length, 1);
  assert.equal(await noticesWaiting(env), 1);
  const [key] = [...env.TAKES.objects.keys()].filter((name) => name.startsWith("notices/"));
  const kept = stored(env, key);
  assert.deepEqual(kept.to, ["chief@example.org"], "only who has not got it yet");
  assert.match(kept.text, /stop offering it by /);
  assert.doesNotMatch(JSON.stringify(kept), /ana@example\.org|Ana/, "it names nobody");

  // the clean-up leaves a fresh notice alone (it may still be on its way), and sends it later
  env.sendMail = send;
  env.mails.length = 0;
  assert.equal(await sendNotices(env, Date.now() + 60 * 1000), 1);
  assert.deepEqual(env.mails, []);
  assert.equal(await sendNotices(env, Date.now() + 2 * 3600 * 1000), 0);
  assert.deepEqual(env.mails.map((mail) => mail.to), ["chief@example.org"], "boss had it already");
  assert.equal(await noticesWaiting(env), 0);

  // someone who is no admin any more is not written to; a notice whose admins have all left goes to those of
  // today, because the date in it must reach someone
  await env.TAKES.put("notices/old.json", JSON.stringify({ subject: "s", text: "t", to: ["gone@example.org", "boss@example.org"], created_at: "2026-01-01T00:00:00.000Z" }));
  env.mails.length = 0;
  assert.equal(await sendNotices(env), 0);
  assert.deepEqual(env.mails.map((mail) => mail.to), ["boss@example.org"]);
  await env.TAKES.put("notices/older.json", JSON.stringify({ subject: "s", text: "t", to: ["gone@example.org"], created_at: "2026-01-01T00:00:00.000Z" }));
  env.mails.length = 0;
  assert.equal(await sendNotices(env), 0);
  assert.deepEqual(env.mails.map((mail) => mail.to).sort(), ["boss@example.org", "chief@example.org"]);
  assert.equal(await noticesWaiting(env), 0);
});

test("one deletion the storage keeps refusing does not hold back the others", async (t) => {
  const { ana, bea, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  await startRecording(ana);
  await startRecording(bea);
  const anaId = (await body(await ana("/api/me"))).volunteer;
  const beaId = (await body(await bea("/api/me"))).volunteer;
  await pause();
  const erasedAt = new Date().toISOString();
  for (const volunteer of [anaId, beaId]) {
    await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: erasedAt, reason: "withdrawn" }));
  }
  const first = [anaId, beaId].sort()[0];
  const remove = env.TAKES.delete.bind(env.TAKES);
  env.TAKES.delete = async (keys) => {
    if ([keys].flat().some((key) => key.includes(first))) throw new Error("storage: DELETE failed with HTTP 503");
    return remove(keys);
  };
  await assert.rejects(finishErasures(env), /storage: DELETE failed/, "the failure is still reported");
  env.TAKES.delete = remove;
  const other = first === anaId ? beaId : anaId;
  assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(other)), [`erasures/${other}.json`], "the other one was finished");
  assert.ok([...env.TAKES.objects.keys()].filter((key) => key.includes(first)).length > 1);
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
});

test("a deletion finished close to the end of the copy's week says so", async () => {
  const { ana, env } = setup();
  const { finishErasures } = await import("../src/worker.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org"], invited_at: { "ana@example.org": "2026-11-01T00:00:00.000Z" } }));
  await startRecording(ana);
  const { volunteer } = await body(await ana("/api/me"));
  await idle();
  env.mails.length = 0;
  await pause();
  const erasedAt = new Date().toISOString();
  await env.TAKES.put(`erasures/${volunteer}.json`, JSON.stringify({ volunteer, erased_at: erasedAt, reason: "withdrawn" }));
  // 6 days and 2 hours later: the copy's next nightly run may come after its week for this record is over
  assert.deepEqual(await finishErasures(env, Date.parse(erasedAt) + 6 * DAY + 2 * 3600 * 1000), { finished: 1, markers: 0 });
  await idle();
  assert.match(env.mails[0].text, /All of it is gone from our storage now, and from its second copy within 7 days\./);
});

test("an invitation without a date does not come back to life after its account was deleted", async (t) => {
  const { env } = setup();
  const { eraseVolunteer, finishErasures, removeOld, volunteerId } = await import("../src/worker.js");
  const { maySignIn } = await import("../src/auth.js");
  // two invitations from before the times were kept
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org", "bea@example.org"], invited_at: {} }));
  // ana's account is deleted, and the storage refuses the new invitation list
  t.mock.method(console, "error", () => {});
  const put = env.TAKES.put.bind(env.TAKES);
  env.TAKES.put = async (key, ...rest) => {
    if (key === "config/invites.json") throw new Error("storage: PUT failed with HTTP 503");
    return put(key, ...rest);
  };
  assert.equal((await eraseVolunteer(env, "ana@example.org")).pending_invitation, true);
  env.TAKES.put = put;
  assert.equal(await maySignIn(env, "ana@example.org"), false);
  assert.equal(await maySignIn(env, "bea@example.org"), true);
  // the part of the clean-up that dates old invitations runs although the erasure is not finished yet
  await removeOld(env);
  const list = stored(env, "config/invites.json");
  assert.deepEqual(Object.keys(list.invited_at), ["bea@example.org"], "only the invitation that still stands gets a date");
  assert.equal(await maySignIn(env, "ana@example.org"), false, "hers stays ended");
  assert.deepEqual(await finishErasures(env), { finished: 1, markers: 0 });
  assert.deepEqual(stored(env, "config/invites.json").emails, ["bea@example.org"]);
  assert.ok(await volunteerId(env, "ana@example.org"));
});

test("an unused account that cannot be handled is reported, and does not hold back the others", async (t) => {
  const { ana, bea, env } = setup();
  const { removeInactive } = await import("../src/worker.js");
  await env.TAKES.put("config/invites.json", JSON.stringify({ emails: ["ana@example.org", "bea@example.org"],
    invited_at: { "ana@example.org": new Date().toISOString(), "bea@example.org": new Date().toISOString() } }));
  await startRecording(ana, 1, "Ana");
  await startRecording(bea, 1, "Bea");
  const anaId = (await body(await ana("/api/me"))).volunteer;
  await idle();
  env.mails.length = 0;
  const later = Date.now() + (site.inactive_account_months + 2) * 31 * DAY;
  // the mail server refuses ana's address; its answer names her
  const send = env.sendMail;
  env.sendMail = async (mail) => {
    if (mail.to === "ana@example.org") throw Object.assign(new Error("550 ana@example.org rejected"), { code: "EENVELOPE" });
    return send(mail);
  };
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  // the run fails, so that the daily clean-up tells the admins, as the Privacy Notice says
  await assert.rejects(removeInactive(env, later), { code: "EENVELOPE" });
  assert.deepEqual(env.mails.map((mail) => mail.to), ["bea@example.org"], "the other account was warned all the same");
  assert.deepEqual(logged, ["an unused account could not be handled: EENVELOPE"], "the log names nobody");
  const seenKey = `volunteers/${anaId}/seen.json`;
  assert.ok(!env.TAKES.objects.has(seenKey) || !stored(env, seenKey).warned_at, "she does not count as warned");
  // the next day the mail server takes it: she is warned then, and her 30 days start then
  env.sendMail = send;
  assert.deepEqual(await removeInactive(env, later + DAY), { warned: 1, erased: 0 });
  assert.equal(env.mails.at(-1).to, "ana@example.org");
  assert.deepEqual(await removeInactive(env, later + 2 * DAY), { warned: 0, erased: 0 });
});

// The storage refuses the first write of an object whose name starts with prefix.
function refuseOnce(env, prefix) {
  const put = env.TAKES.put.bind(env.TAKES);
  let refused = false;
  env.TAKES.put = async (key, ...rest) => {
    if (!refused && key.startsWith(prefix)) {
      refused = true;
      throw new Error("storage: PUT failed with HTTP 503");
    }
    return put(key, ...rest);
  };
}

test("a submit or a review that the storage interrupts can be done again", async (t) => {
  t.mock.method(console, "error", () => {});
  const { env, ana, rev } = setup();
  const { id } = await startRecording(ana);
  const { volunteer } = await body(await ana("/api/me"));
  for (const line of ["s01_001", "s01_002", "s01_003"]) {
    await ana(`/api/recordings/${id}/takes/${line}`, { method: "PUT", body: goodTake() });
  }
  const accepted = `accepted/${volunteer}/${id}`;
  const submit = () => ana(`/api/recordings/${id}/submit`, { method: "POST", json: {} });
  const review = (json) => rev(`/api/review/${volunteer}/${id}`, { method: "POST", json });

  refuseOnce(env, "queue/");
  assert.equal((await submit()).status, 500);
  assert.equal((await submit()).status, 200);
  assert.equal((await body(await rev("/api/review"))).waiting.length, 1);

  // the marker is written, the recording is not: sent back after all, it must not count as accepted
  refuseOnce(env, `recordings/${volunteer}/${id}/recording.json`);
  assert.equal((await review({ decision: "accept" })).status, 500);
  const redo = { s01_002: { reason: "noise", note: "a dog barks behind you" } };
  assert.equal((await review({ decision: "redo", redo })).status, 200);
  assert.ok(!env.TAKES.objects.has(accepted));

  await ana(`/api/recordings/${id}/takes/s01_002`, { method: "PUT", body: goodTake() });
  assert.equal((await submit()).status, 200);
  refuseOnce(env, "accepted/");
  assert.equal((await review({ decision: "accept" })).status, 500);
  assert.equal((await review({ decision: "accept" })).status, 200);
  assert.ok(env.TAKES.objects.has(accepted));
});

// ---- the languages of the site ----

// A language that the site need not offer: what is kept with an account stays as it is.
const KEPT = "pt";
const seenOf = (env, volunteer) => stored(env, `volunteers/${volunteer}/seen.json`);
const keepLanguage = (env, volunteer, language, more = {}) => env.TAKES.put(`volunteers/${volunteer}/seen.json`,
  JSON.stringify({ month: "2026-12", ...more, language }));
// Whether an e-mail is a receipt of a deletion in this language: by its subject and its last line, the contact.
function isErasureReceipt(mail, language) {
  const { subject, text } = erasureMail(mail.to, { erased_at: "2026-12-01T00:00:00.000Z", language });
  const last = (lines) => lines.split("\n").at(-1);
  assert.deepEqual([mail.subject, last(mail.text)], [subject, last(text)], language);
}

test("the terms come in the language of the account, or else in the one the page asks for", async () => {
  const { ana, env } = setup();
  let me = await body(await ana("/api/me"));
  assert.equal(me.language, null, "nothing is kept yet");
  assert.deepEqual([me.terms.version, me.terms.intro, me.terms.statements], [site.last_updated, INTRO, STATEMENTS]);
  assert.deepEqual(me.terms, termsIn("en"));
  for (const asked of ["xx", "constructor", ""]) {
    assert.equal((await body(await ana(`/api/me?language=${asked}`))).terms.language, "en", "one that is not offered gives English");
  }
  for (const language of OFFERED) {
    me = await body(await ana(`/api/me?language=${language}`));
    assert.equal(me.language, null, "asking keeps nothing");
    assert.deepEqual(me.terms, termsIn(language));
  }
  for (const language of OFFERED) {
    await keepLanguage(env, me.volunteer, language);
    const kept = await body(await ana(`/api/me?language=${OFFERED.at(-1)}`));
    assert.deepEqual([kept.language, kept.terms.language], [language, language], "the one of the account comes first");
  }
  await keepLanguage(env, me.volunteer, "xx"); // offered once, and not any more
  const gone = await body(await ana(`/api/me?language=${OFFERED.at(-1)}`));
  assert.deepEqual([gone.language, gone.terms.language], ["xx", OFFERED.at(-1)]);
});

test("the language of an account is changed on the page, also before the terms are accepted; the rest of the note stays", async () => {
  const { ana, env } = setup();
  const { volunteer } = await body(await ana("/api/me"));
  const change = (json) => ana("/api/me/language", { method: "POST", json });
  const note = { month: "2026-11", warned_at: "2026-12-01T03:00:00.000Z" };
  for (const language of OFFERED) {
    await keepLanguage(env, volunteer, KEPT, note);
    const changed = await change({ language });
    assert.equal(changed.status, 200);
    assert.deepEqual(await body(changed), { language });
    assert.deepEqual(seenOf(env, volunteer), { ...note, language }, "a warning is not taken back by it: that is for a sign-in");
    assert.equal((await body(await ana("/api/me"))).language, language);
  }
  const before = seenOf(env, volunteer);
  for (const language of ["xx", "__proto__", "", 7, null, ["en"], undefined]) {
    const refused = await change({ language });
    assert.equal(refused.status, 400, String(language));
    assert.equal((await body(refused)).error, "The site is not offered in this language.");
  }
  assert.deepEqual(seenOf(env, volunteer), before);
  // someone without any note yet
  await env.TAKES.delete(`volunteers/${volunteer}/seen.json`);
  await change({ language: "en" });
  assert.deepEqual(seenOf(env, volunteer), { language: "en" });
});

test("the consent is stored, and its receipt sent, in the language in which the terms were shown", async () => {
  for (const language of OFFERED) {
    const { ana, env } = setup();
    const record = await body(await ana("/api/consent", { method: "POST", json: { ...consentForm("Ana"), language } }));
    assert.equal(record.language, language);
    assert.deepEqual(record.intro, termsIn(language).intro);
    assert.deepEqual(record.statements.map(({ text }) => text), termsIn(language).statements.map(({ text }) => text));
    await idle();
    assert.deepEqual(env.mails, [receiptMail(record, "http://localhost:8787")]);
  }
});

test("a consent to other terms than the current ones, or in a language that is not offered, is refused", async () => {
  const { ana, env } = setup();
  const { language: _, ...withoutLanguage } = consentForm();
  const { version: __, ...withoutVersion } = consentForm();
  for (const json of [withoutVersion, { ...consentForm(), version: "2026-12-21" }]) {
    const refused = await ana("/api/consent", { method: "POST", json });
    assert.equal(refused.status, 409);
    assert.equal((await body(refused)).error, "The terms have changed since you opened this page. Reload the page, then read them again.");
  }
  for (const language of ["xx", "toString", 7]) {
    const refused = await ana("/api/consent", { method: "POST", json: { ...consentForm(), language } });
    assert.equal(refused.status, 409);
    assert.equal((await body(refused)).error, "This page is out of date. Reload it, then try again.");
  }
  await idle();
  assert.deepEqual(env.mails, []);
  assert.ok(![...env.TAKES.objects.keys()].some((key) => key.endsWith("/consent.json")), "nothing is stored");
  const record = await body(await ana("/api/consent", { method: "POST", json: withoutLanguage }));
  assert.equal(record.language, "en", "a page from before the languages showed English");
});

test("the language is in the copy of the data, and gone after an erasure, whose receipt is in it", async () => {
  for (const language of OFFERED) {
    const { ana, env } = setup();
    await startRecording(ana, 1, "Ana");
    const { volunteer } = await body(await ana("/api/me"));
    assert.equal((await body(await ana("/api/me/export"))).language, null);
    await keepLanguage(env, volunteer, KEPT);
    assert.equal((await body(await ana("/api/me/export"))).language, KEPT);
    await ana("/api/me/language", { method: "POST", json: { language } });
    await idle();
    env.mails.length = 0;
    await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
    await idle();
    assert.equal(env.mails.length, 1);
    isErasureReceipt(env.mails[0], language);
    assert.deepEqual([...env.TAKES.objects.keys()].filter((key) => key.includes(volunteer)), [`erasures/${volunteer}.json`]);
    assert.deepEqual(Object.keys(stored(env, `erasures/${volunteer}.json`)), ["volunteer", "erased_at", "reason"], "the record does not name it");
    assert.equal((await exportVolunteer(env, "ana@example.org")).language, null);
  }
});

test("what is damaged beside an account stops neither its deletion nor the page", async () => {
  const { ana, env } = setup();
  await startRecording(ana);
  const { volunteer } = await body(await ana("/api/me"));
  await env.TAKES.put(`volunteers/${volunteer}/seen.json`, "{");
  assert.equal((await body(await ana("/api/me"))).language, null);
  assert.equal((await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } })).status, 200);
  await idle();
  assert.equal(env.mails.at(-1).subject, "Quenya Voices: your receipt");
});

test("the warnings and the receipts that follow them are in the language of the account, which stays", async () => {
  const { removeInactive } = await import("../src/worker.js");
  const { noteSignIn } = await import("../src/auth.js");
  for (const language of OFFERED) {
    const { ana, env } = setup();
    await startRecording(ana, 1, "Ana");
    const { volunteer } = await body(await ana("/api/me"));
    await keepLanguage(env, volunteer, language);
    await idle();
    env.mails.length = 0;
    const now = Date.now() + 1200 * DAY;
    assert.deepEqual(await removeInactive(env, now), { warned: 1, erased: 0 });
    const warning = { since: "2026-12", eraseOn: new Date(now + site.inactive_warning_days * DAY).toISOString(), canSignIn: false, language };
    assert.deepEqual(env.mails, [inactivityMail("ana@example.org", warning)]);
    assert.deepEqual(seenOf(env, volunteer), { month: "2026-12", language, warned_at: new Date(now).toISOString() });
    // an answer by e-mail (admin.js keep) takes the warning back, and nothing else
    await noteSignIn(env, "ana@example.org", now);
    assert.deepEqual(seenOf(env, volunteer), { month: new Date(now).toISOString().slice(0, 7), language });
    // silent until the end
    await keepLanguage(env, volunteer, language, { warned_at: new Date(now).toISOString() });
    assert.deepEqual(await removeInactive(env, now + 31 * DAY), { warned: 0, erased: 1 });
    await idle();
    assert.equal(env.mails.length, 2);
    isErasureReceipt(env.mails[1], language);
  }
});

test("without a language of the account, the e-mails are in the one of the consent", async () => {
  const { removeInactive } = await import("../src/worker.js");
  for (const language of OFFERED) {
    const { ana, env } = setup();
    await ana("/api/consent", { method: "POST", json: { ...consentForm(), language } });
    await idle();
    env.mails.length = 0;
    const now = Date.now() + 1200 * DAY;
    await removeInactive(env, now);
    const since = new Date().toISOString().slice(0, 7);
    const eraseOn = new Date(now + site.inactive_warning_days * DAY).toISOString();
    assert.deepEqual(env.mails, [inactivityMail("ana@example.org", { since, eraseOn, canSignIn: false, language })]);
  }
});

test("who is told of an ended invitation, of unused recordings and of a deletion that was finished later reads it in their language", async (t) => {
  const { finishErasures, removeUnused } = await import("../src/worker.js");
  t.mock.method(console, "error", () => {});
  for (const language of OFFERED) {
    const { ana, env } = setup();
    env.ADMINS = "boss@example.org";
    const boss = asUser(env, "boss@example.org");
    await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
    await startRecording(ana, 1, "Ana");
    const { volunteer } = await body(await ana("/api/me"));
    await keepLanguage(env, volunteer, language);
    await idle();
    env.mails.length = 0;
    await boss("/api/admin/invites", { method: "DELETE", json: { email: "ana@example.org", data: "keep" } });
    await idle();
    assert.deepEqual(env.mails, [invitationEndedMail("ana@example.org", language)]);
    const ended = stored(env, `volunteers/${volunteer}/ended.json`).ended_at;
    const now = Date.parse(ended) + 370 * DAY;
    assert.deepEqual(await removeUnused(env, now), { warned: 1, erased: 0 });
    assert.deepEqual(env.mails[1], unusedMail("ana@example.org", {
      since: ended, eraseOn: new Date(now + site.inactive_warning_days * DAY).toISOString(), canSignIn: false, language,
    }));

    // the storage refuses what follows the record of her deletion: the clean-up finishes it, and writes to her
    await boss("/api/admin/invites", { method: "POST", json: { email: "ana@example.org" } });
    await pause();
    const remove = env.TAKES.delete.bind(env.TAKES);
    const put = env.TAKES.put.bind(env.TAKES);
    env.TAKES.delete = async () => { throw new Error("storage: DELETE failed with HTTP 503"); };
    env.TAKES.put = async (key, ...rest) => (key === "config/invites.json"
      ? Promise.reject(new Error("storage: PUT failed with HTTP 503")) : put(key, ...rest));
    await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } });
    env.TAKES.delete = remove;
    env.TAKES.put = put;
    await idle();
    env.mails.length = 0;
    assert.deepEqual(await finishErasures(env, Date.now() + 1000), { finished: 1, markers: 0 });
    await idle();
    assert.equal(env.mails.length, 1);
    assert.equal(env.mails[0].to, "ana@example.org");
    isErasureReceipt(env.mails[0], language);
    assert.ok(!env.TAKES.objects.has(`volunteers/${volunteer}/seen.json`), "the language went with the rest");
  }
});
