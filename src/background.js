// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Work that goes on after an answer has left: sending an e-mail must not change the answer or how long it takes.

const running = new Set();

// Runs work() without making anyone wait for it. If it fails, `failure` is logged with the error's code only:
// never its message, which may hold an e-mail address.
export function later(work, failure) {
  const task = Promise.resolve().then(work)
    .catch((err) => console.error(`${failure}: ${err?.code || err?.name || "error"}`))
    .finally(() => running.delete(task));
  running.add(task);
}

// Waits until all of it is done (the tests do).
export async function idle() {
  while (running.size) await Promise.all(running);
}
