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
// 1. Copies every object that is new or was written again (another size or ETag).
// 2. Deletes at once, in the copy, what a volunteer who deleted their account had: whatever is gone from the
//    storage and belongs to a volunteer with an erasure marker (erasures/<volunteer>.json). So "Delete my
//    account" reaches the copy within a day.
// 3. Deletes anything else that is gone from the storage (a deleted draft, a queue marker) only backup_keep_days
//    (site.json) after it was first seen missing. Until then it can be brought back (restore): that is what
//    protects against a mistake or a fault that deletes things in the storage. The copy remembers since when
//    each object is missing in mirror/missing.json.
// 4. Stops without touching the copy if the storage is empty while the copy is not: that is a lost storage, not
//    a deletion to follow.
// Sign-in codes and sessions (auth/) are not copied: they are short-lived, and bringing back a session that
// was ended would sign someone in again.
//
// What it does not protect against: an object that is overwritten with something wrong is copied like any other
// change (there are no old versions, on purpose: what is erased must be gone), and a lost STORAGE_KEY.

import site from "../site.json" with { type: "json" };

const STATE = "mirror/missing.json";
const NOT_COPIED = ["auth/", "mirror/"];
const OF_VOLUNTEER = /^(?:volunteers|recordings|queue|accepted)\/([0-9a-f]{16})\//;
const ERASURE = /^erasures\/([0-9a-f]{16})\.json$/;
const DAY_MS = 24 * 60 * 60 * 1000;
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

async function readState(copy) {
  const object = await copy.get(STATE);
  if (!object) return {};
  try {
    return (await object.json()).missing || {};
  } catch {
    return {}; // unreadable: every missing object starts its waiting time again, which only keeps it longer
  }
}

// One run (see above). check: only look, change nothing. Returns what was done, in numbers:
// {copied, erased, expired, waiting, newly_missing, in_copy, warning?}.
export async function mirror(storage, copy, { now = Date.now(), keepDays = site.backup_keep_days, check = false } = {}) {
  const inStorage = await everything(storage);
  const inCopy = await everything(copy);
  const kept = [...inCopy.keys()].filter(copied);
  if (inStorage.size === 0 && kept.length > 0) {
    throw new Error(`the storage is empty, but the copy holds ${kept.length} objects: nothing was changed in the copy. `
      + "If the storage was lost, bring it back with: mirror.js restore (see README)");
  }

  const changed = [...inStorage.keys()].filter((key) => copied(key) && !same(inStorage.get(key), inCopy.get(key)));
  const erasedVolunteers = new Set([...inStorage.keys()].map((key) => ERASURE.exec(key)?.[1]).filter(Boolean));
  const before = await readState(copy);
  const missing = {};
  const erased = [];
  const expired = [];
  let newlyMissing = 0;
  for (const key of kept) {
    if (inStorage.has(key)) continue;
    const volunteer = OF_VOLUNTEER.exec(key)?.[1];
    if (volunteer && erasedVolunteers.has(volunteer)) {
      erased.push(key);
      continue;
    }
    const since = before[key] || new Date(now).toISOString();
    if (!before[key]) newlyMissing += 1;
    if (now - Date.parse(since) >= keepDays * DAY_MS) expired.push(key);
    else missing[key] = since;
  }

  const result = {
    copied: changed.length,
    erased: erased.length,
    expired: expired.length,
    waiting: Object.keys(missing).length,
    newly_missing: newlyMissing,
    in_copy: kept.length,
  };
  // Many objects gone at once that no erasure explains: worth a look while they can still be brought back.
  if (newlyMissing > 100 && newlyMissing > kept.length / 4) {
    result.warning = `${newlyMissing} of the ${kept.length} objects in the copy have disappeared from the storage since the last run, `
      + `and no deleted account explains it. The copy keeps them for ${keepDays} more days. If you did not expect this, `
      + "see README (restore) before then.";
  }
  if (check) return result;

  result.copied = await copyObjects(storage, copy, changed);
  const gone = [...erased, ...expired];
  for (let i = 0; i < gone.length; i += 1000) await copy.delete(gone.slice(i, i + 1000));
  if (JSON.stringify(missing) !== JSON.stringify(before)) {
    await copy.put(STATE, JSON.stringify({ missing }, null, 1));
  }
  result.in_copy = kept.length - gone.length + changed.filter((key) => !inCopy.has(key)).length;
  return result;
}

// Brings back into the storage every object the copy has and the storage lacks. Nothing in the storage is
// overwritten or deleted, and the copy is not changed. lostAt (a time): objects that were already missing from
// the storage before then were deleted on purpose (a draft someone deleted) and are not brought back.
// Returns {restored, left_out}.
export async function restore(storage, copy, { lostAt = null, check = false } = {}) {
  const inStorage = await everything(storage);
  const inCopy = await everything(copy);
  const missingSince = await readState(copy);
  const wanted = [];
  let leftOut = 0;
  for (const key of inCopy.keys()) {
    if (!copied(key) || inStorage.has(key)) continue;
    if (lostAt !== null && missingSince[key] && Date.parse(missingSince[key]) < lostAt) leftOut += 1;
    else wanted.push(key);
  }
  return { restored: check ? wanted.length : await copyObjects(copy, storage, wanted), left_out: leftOut };
}
