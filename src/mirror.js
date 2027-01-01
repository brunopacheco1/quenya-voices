// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The second copy of the storage, in another bucket (the "copy"), so that losing the storage does not lose the
// recordings and the proofs of consent. mirror.js runs it every day (deploy/quenya-voices-mirror.timer).
//
// Objects are copied as they are stored: encrypted, with their sealed metadata, under the same names. So this
// needs no STORAGE_KEY and never sees a recording, and whoever holds the copy can read as little as whoever
// holds the storage. A restored object opens with the same STORAGE_KEY only: the copy does not replace the copy
// of that key in the password manager.
//
// What a run does:
// 1. Deletes at once, in the copy, what a volunteer whose account was deleted had: whatever is gone from the
//    storage and belongs to a volunteer whose erasure record (erasures/<volunteer>.json) carries the site's mark
//    (storage.js: a keyed hash that this job checks with ERASURE_MARK_KEY) and was written since the last run,
//    or in the last backup_keep_days. So "Delete my account" reaches the copy at the next run, also when the
//    erasure was still under way while a run listed the storage: the run after it catches the rest.
//    This job cannot open a record (it has no STORAGE_KEY). The mark is what tells a record the site wrote from
//    an object that someone who broke into the storage gave that name, to make the copy delete a volunteer's
//    recordings at once: such an object deletes nothing, and the admins are told that it appeared. An older
//    record does nothing either: once that week is over, someone who came back after deleting their account is
//    protected like everyone.
//    Only an erasure itself writes a record with a new time (eraseVolunteer). The site's daily clean-up, which finishes
//    what an interrupted erasure left, does not write it again; when it takes a proof of consent out of one after its
//    time, the mark keeps the time it had. So nothing can be made to look like a new erasure.
// 2. Deletes anything else that is gone from the storage (a deleted draft, a queue marker) only later: at most
//    backup_keep_days (site.json) after it left the storage, as people are told. The copy cannot know when that
//    was, only at which run it first saw the object missing, up to a day afterwards. So it lets the object go
//    at the run that comes backup_keep_days minus one day after that (keepFor). The job starts at the same
//    minute every night (quenya-voices-mirror.timer) for that reason. Until then the object can be brought back
//    (restore): that is what protects against a mistake or a fault that deletes things in the storage. If the
//    job does not run for some days, what left the storage meanwhile stays in the copy that much longer: the
//    days count from the run that sees it missing, so that a loss can still be noticed.
//    The copy remembers since when each object is missing, and when it last ran, in mirror/missing.json.
// 3. Copies every object that is new or was written again (another size or ETag), the records included: after
//    the deletions, so that a run that stops half-way does them again next time.
// 4. Stops without touching the copy if the storage is empty while the copy is not: that is a lost storage, not
//    a deletion to follow.
// Sign-in codes and sessions (auth/) are not copied: they are short-lived, and bringing back a session that
// was ended would sign someone in again.
//
// What it does not protect against: an object that is overwritten with something wrong is copied like any other
// change (there are no old versions, on purpose: what is erased must be gone), and a lost STORAGE_KEY.

import site from "../site.json" with { type: "json" };
import { erasureMarkTime } from "./storage.js";

const STATE = "mirror/missing.json";
const NOT_COPIED = ["auth/", "mirror/"];
const OF_VOLUNTEER = /^(?:volunteers|recordings|queue|accepted)\/([0-9a-f]{16})\//;
const TEST_INVITATION = /^volunteers\/[0-9a-f]{16}\/model-tests\/([^/]+)\/invited\.json$/;
const TRAINING_NOTICE = /^volunteers\/[0-9a-f]{16}\/trainings\/([^/]+)\/mails\.json$/;
const TRAINING = /^trainings\/([^/]+)\.json$/;
const PUBLISHED = /^model-tests\/([^/]+)-[0-9a-f]{8}-published\.json$/; // the series of a published model
const ERASURE = /^erasures\/([0-9a-f]{16})\.json$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// How long the copy keeps an object after the run that first saw it missing (milliseconds). The object had left
// the storage up to a day before that run, and may stay keepDays in all: one day less, then. Two hours less
// again, so that a run that starts earlier in the night than the one that saw it missing (that one was late,
// after the machine had been off, say) still lets it go, and it does not wait another day. With less than two
// days there is no time left to bring anything back.
export const keepFor = (keepDays) => Math.max((keepDays - 1) * DAY_MS - 2 * HOUR_MS, 0);
const AT_ONCE = 8;

const copied = (key) => !NOT_COPIED.some((prefix) => key.startsWith(prefix));

// Every object of a bucket: Map(key -> {size, etag}).
async function everything(bucket) {
  const objects = new Map();
  let cursor;
  do {
    const page = await bucket.list({ prefix: "", cursor });
    for (const object of page.objects) objects.set(object.key, { size: object.size, etag: object.etag });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

// Without an ETag (a folder, in development) nothing can be told apart: copy again.
const same = (a, b) => Boolean(a && b) && a.size === b.size && a.etag !== undefined && a.etag === b.etag;

async function each(items, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

// Copies objects from one bucket to the other as they are; returns how many (one that vanished meanwhile is
// left out).
async function copyObjects(from, to, keys) {
  let done = 0;
  await each(keys, async (key) => {
    const object = await from.get(key);
    if (!object) return;
    await to.put(key, object.body, { customMetadata: object.customMetadata || {} });
    done += 1;
  });
  return done;
}

// What the copy remembers: {missing: {key: since when it is missing}, lastRun: when the last run ended (ms, or
// null), repaired}. The copy keeps this as plain text, so whoever can write there could change it: a time that
// cannot be read, or that lies in the future, counts as now (repaired: true, so that it is written back). That
// only keeps an object longer, never shorter.
async function readState(copy, now) {
  const object = await copy.get(STATE);
  if (!object) return { missing: {}, lastRun: null, repaired: false };
  let stored;
  try {
    stored = await object.json();
    if (!stored || typeof stored !== "object") throw new Error("not a list");
  } catch {
    return { missing: {}, lastRun: null, repaired: true }; // unreadable: every missing object starts its waiting time again
  }
  let repaired = false;
  const missing = {};
  for (const [key, since] of Object.entries(stored.missing || {})) {
    const good = typeof since === "string" && Date.parse(since) <= now;
    missing[key] = good ? since : new Date(now).toISOString();
    repaired ||= !good;
  }
  const last = typeof stored.last_run === "string" ? Date.parse(stored.last_run) : NaN;
  return { missing, lastRun: last <= now ? last : null, repaired };
}

// The volunteers whose erasure record in the storage is the site's and recent: written since the copy's last
// run (with a day to spare), or within keepDays. Only the records in `keys` are read. Returns {erased: Set of
// volunteer ids, unmarked: how many of the records that are new to the copy do not carry the site's mark}.
async function readErasures(storage, keys, newKeys, { markKey, now, keepDays, lastRun }) {
  const erased = new Set();
  let unmarked = 0;
  await each(keys, async (key) => {
    const volunteer = ERASURE.exec(key)[1];
    const object = await storage.get(key);
    const at = object ? await erasureMarkTime(markKey, volunteer, object.customMetadata?.erased) : null;
    // a mark from the future is not the site's clock
    const recent = at !== null && at <= now + DAY_MS
      && (now - at <= keepDays * DAY_MS || (lastRun !== null && at >= lastRun - DAY_MS));
    if (recent) erased.add(volunteer);
    else if (at === null && object && newKeys.has(key)) unmarked += 1;
  });
  return { erased, unmarked };
}

// One run (see above). markKey: ERASURE_MARK_KEY. check: only look, change nothing. Returns what was done, in
// numbers: {copied, erased, erased_accounts, expired, waiting, newly_missing, in_copy, warning?}.
export async function mirror(storage, copy, {
  now = Date.now(), keepDays = site.backup_keep_days, check = false, markKey,
} = {}) {
  if (!markKey) {
    throw new Error("ERASURE_MARK_KEY is not set: without it the copy cannot tell which accounts the site deleted. "
      + "Print it with: mirror.js key (see README), and put it into /etc/quenya-voices-mirror.env");
  }
  // said now, not at the first record that needs it
  if (Buffer.from(markKey, "base64").byteLength !== 32) {
    throw new Error("ERASURE_MARK_KEY is not what mirror.js key prints (32 bytes, base64-encoded): nothing was changed in the copy");
  }
  const inStorage = await everything(storage);
  const inCopy = await everything(copy);
  const kept = [...inCopy.keys()].filter(copied);
  if (inStorage.size === 0 && kept.length > 0) {
    throw new Error(`the storage is empty, but the copy holds ${kept.length} objects: nothing was changed in the copy. `
      + "If the storage was lost, bring it back with: mirror.js restore (see README)");
  }

  const changed = [...inStorage.keys()].filter((key) => copied(key) && !same(inStorage.get(key), inCopy.get(key)));
  const { missing: before, lastRun, repaired } = await readState(copy, now);
  // what the copy has of volunteers and the storage no longer has; and the records worth reading: those of
  // these volunteers, and those that are new to the copy
  const gone = kept.filter((key) => !inStorage.has(key));
  const goneOf = new Set(gone.map((key) => OF_VOLUNTEER.exec(key)?.[1]).filter(Boolean));
  const newRecords = new Set(changed.filter((key) => ERASURE.test(key)));
  const toRead = [...inStorage.keys()].filter((key) => ERASURE.test(key) && (newRecords.has(key) || goneOf.has(ERASURE.exec(key)[1])));
  const { erased: erasedVolunteers, unmarked } = await readErasures(storage, toRead, newRecords, { markKey, now, keepDays, lastRun });

  const missing = {};
  const erased = [];
  const erasedAccounts = new Set();
  const expired = [];
  let newlyMissing = 0;
  for (const key of gone) {
    const volunteer = OF_VOLUNTEER.exec(key)?.[1];
    if (volunteer && erasedVolunteers.has(volunteer)) {
      erased.push(key);
      erasedAccounts.add(volunteer);
      continue;
    }
    const since = before[key] || new Date(now).toISOString();
    if (!before[key]) newlyMissing += 1;
    if (now - Date.parse(since) >= keepFor(keepDays)) expired.push(key);
    else missing[key] = since;
  }

  const result = {
    copied: changed.length,
    erased: erased.length,
    erased_accounts: erasedAccounts.size,
    expired: expired.length,
    waiting: Object.keys(missing).length,
    newly_missing: newlyMissing,
    in_copy: kept.length,
  };
  const warnings = [];
  if (unmarked) {
    warnings.push(`${unmarked} new ${unmarked === 1 ? "object is" : "objects are"} named like the record of a deleted account `
      + "without carrying the site's mark, so nothing was deleted in the copy because of them. Either someone else "
      + "wrote to the storage: look at it now (see README, the second copy). Or ERASURE_MARK_KEY in the copy's settings "
      + "is not this site's (after a new STORAGE_KEY, print it again with: mirror.js key).");
  }
  if (newlyMissing > 100 && newlyMissing > kept.length / 4) {
    // Many objects gone at once that no erasure explains: worth a look while they can still be brought back.
    warnings.push(`${newlyMissing} of the ${kept.length} objects in the copy have disappeared from the storage since the last run, `
      + `and no deleted account explains it. The copy keeps them for about ${Math.max(keepDays - 1, 0)} more days. If you did not expect this, `
      + "see README (restore) before then.");
  }
  if (warnings.length) result.warning = warnings.join("\n\n");
  if (check) return result;

  const deleted = [...erased, ...expired];
  for (let i = 0; i < deleted.length; i += 1000) await copy.delete(deleted.slice(i, i + 1000));
  result.copied = await copyObjects(storage, copy, changed);
  // written last: a run that stopped before this point is not a run the next one may count from
  await copy.put(STATE, JSON.stringify({ missing, last_run: new Date(now).toISOString() }, null, 1));
  result.in_copy = kept.length - deleted.length + changed.filter((key) => !inCopy.has(key)).length;
  return result;
}

// Brings back into the storage every object the copy has and the storage lacks. Nothing in the storage is
// overwritten, and the copy is not changed. lostAt (a time): objects that were already missing from
// the storage before then were deleted on purpose (a draft someone deleted) and are not brought back. What tied
// an e-mail address to an account (addresses/, see addresses.js) and had left the storage before the loss is never
// brought back, also without lostAt: its address was changed, or its account deleted, and it must not lead there
// again. (Should one have been lost by the fault itself, the site ties the address again from the account's
// consent.)
//
// A no, a yes taken back or a choice to leave that came after the last nightly run may be lost too, and nothing shows it.
// So a restore ends whatever could count without it, also what is still in the storage (the only thing a restore deletes):
// - Every model test whose model was not published: its invitations (volunteers/<volunteer>/model-tests/<test>/invited.json)
//   go. Without them the outcome is no, for good (verdict in model-tests.js), and the same model is never tested again.
// - Every series of trainings of which no model was published: its record (trainings/<series>.json) goes. Without it the
//   site sends no notice (trainings.js), and the tool starts no training. The tool names a test <series>-<8 hex>, which is
//   how a published one is found here, where no record can be opened.
// The answers, the choices and the notes of who got a notice do come back: they are proofs, and alone they
// make no test and no series count.
//
// keepTests: for a small loss (a draft deleted by mistake), when the maintainer knows that no answer and no choice is lost.
// Then nothing is deleted, but lost invitations and records of series still stay out. So does the lost note of who got the
// notice of a series whose record stays: a choice may have been lost beside it, and without the note the series does not
// use that person's recordings.
//
// Returns {restored, left_out}, and when there are any: tests_ended (the names of the tests that nobody had closed yet; they
// name no person), and how many: series_void, notes_left_out, and deleted (objects deleted from the storage for that).
export async function restore(storage, copy, { lostAt = null, check = false, keepTests = false, now = Date.now() } = {}) {
  const inStorage = await everything(storage);
  const inCopy = await everything(copy);
  // the wrong bucket, say: nothing could come back, and the tests must not end for that
  if (![...inCopy.keys()].some(copied)) throw new Error("the copy is empty: there is nothing to bring back, and nothing was changed");
  const { missing: missingSince } = await readState(copy, now);
  const isKnown = (key) => inStorage.has(key) || inCopy.has(key);
  const publishedSeries = new Set([...inStorage.keys(), ...inCopy.keys()].map((key) => PUBLISHED.exec(key)?.[1]));
  const tests = new Set(); // those that were still open: whoever runs this has to close them
  const series = new Set();
  // Whether a test or a series without a published model counts because of this object. Notes which one.
  const mustGo = (key) => {
    const test = TEST_INVITATION.exec(key)?.[1];
    const name = TRAINING.exec(key)?.[1];
    if (test && !isKnown(`model-tests/${test}-published.json`)) {
      if (!isKnown(`model-tests/${test}-closed.json`)) tests.add(test);
    } else if (name && !publishedSeries.has(name)) series.add(name);
    else return false;
    return true;
  };
  const isNoteOfKept = (key) => {
    const name = keepTests && TRAINING_NOTICE.exec(key)?.[1];
    return Boolean(name) && inStorage.has(`trainings/${name}.json`) && !publishedSeries.has(name);
  };
  const toDelete = keepTests ? [] : [...inStorage.keys()].filter(mustGo);
  const wanted = [];
  let leftOut = 0;
  let notes = 0;
  for (const key of inCopy.keys()) {
    if (!copied(key) || inStorage.has(key) || mustGo(key)) continue;
    const before = missingSince[key] && (lostAt === null ? key.startsWith("addresses/") : Date.parse(missingSince[key]) < lostAt);
    if (isNoteOfKept(key)) notes += 1;
    else if (before) leftOut += 1;
    else wanted.push(key);
  }
  // first, so that an old yes that comes back never meets its invitation, also when this stops half-way
  if (!check) await storage.delete(toDelete);
  return {
    restored: check ? wanted.length : await copyObjects(copy, storage, wanted),
    left_out: leftOut,
    ...(tests.size ? { tests_ended: [...tests].sort() } : {}),
    ...(series.size ? { series_void: series.size } : {}),
    ...(notes ? { notes_left_out: notes } : {}),
    ...(toDelete.length ? { deleted: toDelete.length } : {}),
  };
}
