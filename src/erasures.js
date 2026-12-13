// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The record of a deleted account, erasures/<volunteer>.json, and what it ends.
//
// eraseVolunteer (worker.js) writes the record before it deletes anything, and the storage can refuse any step
// after that. So the record itself is what ends the account, at the moment it is written: a consent accepted
// before it (standingConsent in worker.js), an invitation made before it and a session started before it
// (maySignIn in auth.js) do not count any more, also while the storage still holds them. What is newer than the
// record belongs to someone who came back. The daily clean-up (finishErasures in worker.js) only removes what
// is left.

// When a record was last written by an erasure that had something to do. A later erasure of the same account can
// keep the first erased_at (the month for a published model runs from it), and then notes its own time as
// written_at. Whether someone came back is counted from this later time, here and on the training side
// (record_time in quenya_tts.volunteers).
export const writtenAt = (record) => record.written_at || record.erased_at;

// The record of this volunteer's deleted account, or null.
export async function erasureOf(env, volunteer) {
  return (await (await env.TAKES.get(`erasures/${volunteer}.json`))?.json()) ?? null;
}

// Whether something with this time (ISO) is from after the deletion this record stands for: true also when
// there is no record. A time that is missing or cannot be read is not after anything.
export const isAfter = (record, time) => !record || Date.parse(time) > Date.parse(writtenAt(record));
