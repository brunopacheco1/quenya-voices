// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/worker.js";
import { idle } from "../src/background.js";
import site from "../site.json" with { type: "json" };
import { encodeWav } from "../public/lib/audio.js";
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
    return worker.fetch(new Request(`http://localhost:8787${path}`, init), env);
  };
  return { env, ana: as("ana@example.org"), bea: as("bea@example.org"), rev: as("rev@example.org") };
}

const goodTake = () => encodeWav(take([[0.4, "silence"], [1, "speech"], [0.6, "silence"]]), RATE);
const body = async (response) => response.json();

async function startRecording(call, session = 1, creditName = undefined) {
  await call("/api/consent", { method: "POST", json: { credit_name: creditName, agree: true } });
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
  await ana("/api/consent", { method: "POST", json: { agree: true } });
  const from = (origin) => worker.fetch(new Request("http://localhost:8787/api/recordings", {
    method: "POST", headers: { "Content-Type": "text/plain", ...(origin ? { Origin: origin } : {}) }, body: '{"session":1}',
  }), env);
  assert.equal((await from("https://evil.pacheco.lu")).status, 403);
  assert.equal((await from("null")).status, 403);
  assert.equal((await from("http://localhost:8787")).status, 201, "the site itself");
  const read = await worker.fetch(new Request("http://localhost:8787/api/me", { headers: { Origin: "https://evil.example" } }), env);
  assert.equal(read.status, 200, "reading is not refused: the cookie and CORS already protect it");
});

test("volunteer ids are keyed hashes: the e-mail and its plain hash cannot be found in the storage", async () => {
  const { env, ana } = setup();
  const me = await body(await ana("/api/me"));
  assert.match(me.volunteer, /^[0-9a-f]{16}$/);
  const { createHash } = await import("node:crypto");
  assert.notEqual(me.volunteer, createHash("sha256").update("ana@example.org").digest("hex").slice(0, 16));
  const other = { ...env, STORAGE_KEY: Buffer.alloc(32, 1).toString("base64") };
  const { volunteerId } = await import("../src/worker.js");
  assert.notEqual(await volunteerId(other, "ana@example.org"), me.volunteer, "depends on the key");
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
  assert.equal((await ana("/api/consent", { method: "POST", json: { credit_name: "Ana" } })).status, 400, "must agree");
  const consent = await ana("/api/consent", { method: "POST", json: { licence: "CC-BY-4.0", credit_name: " Ana  Silva ", agree: true } });
  const record = await body(consent);
  assert.equal(record.credit_name, "Ana Silva");
  assert.equal(record.licence, "training-only", "a requested open licence is ignored");
  assert.equal((await ana("/api/consent", { method: "POST", json: { agree: true } })).status, 409);
  me = await body(await ana("/api/me"));
  assert.equal(me.consent_current, true);
});

test("accepting the terms e-mails a receipt: what was agreed, how to withdraw, and the other rights", async (t) => {
  const { ana, env } = setup();
  await ana("/api/consent", { method: "POST", json: { credit_name: "Ana" } });
  await idle();
  assert.equal(env.mails.length, 0, "no consent, no receipt");

  const record = await body(await ana("/api/consent", { method: "POST", json: { credit_name: "Ana Silva", agree: true } }));
  await idle();
  assert.equal(env.mails.length, 1);
  const { to, subject, text } = env.mails[0];
  assert.equal(to, "ana@example.org");
  assert.match(subject, /receipt/);
  for (const part of [
    record.accepted_at.slice(0, 10), `version ${site.last_updated}`, "Name to credit you by: Ana Silva",
    "I am 18 or older, and the voice I record is my own.",
    "Terms (http://localhost:8787/terms.html)", "Privacy Notice (http://localhost:8787/privacy.html)",
    'http://localhost:8787/#my-data (sign in, then "Delete my account")', "Models already trained stay as they are",
    "See and download everything", "Correct the name", "restrict", "object",
    site.supervisory_authority_url, site.contact_email, site.controller,
  ]) assert.ok(text.includes(part), `the receipt says: ${part}`);
  assert.doesNotMatch(text, /\]\(/, "links are written out, not in the page's markup");

  // a mail server that fails does not undo or refuse the consent, and its error is logged without the address
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const { bea } = { bea: (path, init) => { env.DEV_EMAIL = "bea@example.org"; return worker.fetch(new Request(`http://localhost:8787${path}`, init), env); } };
  env.sendMail = async () => { throw Object.assign(new Error("550 bea@example.org rejected"), { code: "EENVELOPE" }); };
  const answer = await bea("/api/consent", { method: "POST", body: JSON.stringify({ agree: true }) });
  assert.equal(answer.status, 201);
  await idle();
  assert.deepEqual(logged, ["a consent receipt could not be sent: EENVELOPE"]);
  assert.equal((await body(await bea("/api/me"))).consent_current, true);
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
  const back = await ana(`/api/recordings/${recording.id}/takes/s01_002`);
  assert.equal(back.headers.get("Content-Type"), "audio/wav");

  const view = await body(await ana(`/api/recordings/${recording.id}`));
  assert.deepEqual(view.takes.map((t) => t.id), ["s01_001", "s01_002"]);

  const incomplete = await ana(`/api/recordings/${recording.id}/submit`, { method: "POST", json: {} });
  assert.equal(incomplete.status, 409);
  assert.deepEqual((await body(incomplete)).missing, ["s01_003"]);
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
  const clipped = encodeWav(take([[0.4, "silence"], [1, "speech", 2], [0.6, "silence"]]).map((x) => Math.max(-1, Math.min(1, x))), RATE);
  assert.equal((await put("s01_001", clipped)).status, 422);
  const flagged = await put("s01_001", goodTake(), { "X-Take-Checks": "cut_end <script> noisy cut_end" });
  assert.equal((await body(flagged)).checks, "cut_end noisy");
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
  const { ana, rev } = setup();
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
  assert.equal((await rev(`${path}/takes/s01_002`)).headers.get("Content-Type"), "audio/wav");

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
  assert.deepEqual(data.sign_ins, []);
  assert.equal(data.mic_checks, undefined);

  assert.equal((await ana("/api/me", { method: "DELETE", json: {} })).status, 400);
  const deleted = await body(await ana("/api/me", { method: "DELETE", json: { confirm: "delete" } }));
  assert.equal(deleted.invitation, "removed");
  const left = [...env.TAKES.objects.keys()];
  assert.equal(left.length, 1);
  assert.match(left[0], /^erasures\/[0-9a-f]{16}\.json$/);
  const marker = JSON.parse(new TextDecoder().decode(env.TAKES.objects.get(left[0]).bytes));
  assert.deepEqual(Object.keys(marker), ["volunteer", "erased_at"], "nothing was accepted, so nothing else is kept");
  assert.equal((await body(await ana("/api/me"))).consent, null);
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
  assert.deepEqual([...env.TAKES.objects.keys()].filter((k) => !k.startsWith("stats/")), [`erasures/${me.volunteer}.json`]);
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
  assert.deepEqual(second.earlier, [{ erased_at: first.erased_at, consent: first.consent }]);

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
  const renewed = await body(await ana("/api/consent", { method: "POST", json: { agree: true } }));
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
  const renewed = await body(await ana("/api/consent", { method: "POST", json: { agree: true } }));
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
