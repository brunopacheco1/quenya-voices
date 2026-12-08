// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Work that goes on after an answer has left: sending an e-mail must not change the answer or how long it takes.
// And work that must not overlap (oneAtATime): the storage has no atomic updates.

const running = new Set();

// Runs work() without making anyone wait for it. If it fails, `failure` is logged with the error's code only:
// never its message, which may hold an e-mail address.
export function later(work, failure) {
  const task = Promise.resolve().then(work)
    .catch((err) => console.error(`${failure}: ${err?.code || err?.name || "error"}`))
    .finally(() => running.delete(task));
  running.add(task);
}

// Runs fn after every earlier call with the same key has finished. This holds because the site runs as a single
// process (deploy/). Never ask for a key inside fn that another caller may hold while asking for this one.
const queues = new Map();
export async function oneAtATime(key, fn) {
  const run = (queues.get(key) || Promise.resolve()).then(fn, fn);
  const done = run.then(() => {}, () => {});
  queues.set(key, done);
  try {
    return await run;
  } finally {
    if (queues.get(key) === done) queues.delete(key);
  }
}

// Whether a call with this key would have to wait now.
export const busy = (key) => queues.has(key);

// Runs work(); while it fails, waits each of the delays (milliseconds) in turn and tries again. The last failure
// is thrown.
export async function withRetries(work, delays) {
  for (const delay of delays) {
    try {
      return await work();
    } catch {
      await new Promise((resolve) => { setTimeout(resolve, delay); });
    }
  }
  return work();
}

// Waits until all of it is done (the tests do).
export async function idle() {
  while (running.size) await Promise.all(running);
}
