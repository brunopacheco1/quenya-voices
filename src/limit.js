// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// How often one visitor may ask for what costs something before signing in: sign-in codes, tries of a code, and
// requests that are refused because nobody is signed in (each one makes the server ask the storage).
//
// Visitors are told apart by their network address. The counts live in memory only, under a keyed hash of the
// address made with a key that is new at every start of the server: no address is kept or written anywhere, and
// a count is gone when its time is over or the server restarts. The Privacy Notice says so.

import { createHmac, randomBytes } from "node:crypto";

const HOUR_MS = 60 * 60 * 1000;

// [requests, milliseconds] for each kind.
export const LIMITS = {
  start: [10, HOUR_MS], // asking for a sign-in code
  verify: [20, HOUR_MS], // trying a code
  refused: [120, 10 * 60 * 1000], // requests answered with 401
};

// The part of an address that stands for one visitor: an IPv4 address, or the first half (/64) of an IPv6
// address, which is what one household or one phone gets.
export function visitorOf(address) {
  const text = String(address || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (mapped) return mapped[1];
  if (!text.includes(":")) return text;
  const [head, tail] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = text.includes("::") ? [...front, ...new Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

export class Limiter {
  constructor(limits = LIMITS) {
    this.limits = limits;
    this.key = randomBytes(32);
    this.counts = new Map(); // kind:hash -> {count, until}
    this.swept = 0;
  }

  entry(kind, address, now) {
    if (now - this.swept > 60 * 1000) { // drop the counts whose time is over
      this.swept = now;
      for (const [name, entry] of this.counts) if (entry.until <= now) this.counts.delete(name);
    }
    const name = `${kind}:${createHmac("sha256", this.key).update(visitorOf(address)).digest("base64")}`;
    const entry = this.counts.get(name);
    if (entry && entry.until > now) return entry;
    const fresh = { count: 0, until: now + this.limits[kind][1] };
    this.counts.set(name, fresh);
    return fresh;
  }

  // Whether this visitor has used up this kind; seconds: after how long to try again.
  over(kind, address, now = Date.now()) {
    const entry = this.entry(kind, address, now);
    return entry.count >= this.limits[kind][0] ? { seconds: Math.ceil((entry.until - now) / 1000) } : null;
  }

  // Counts one request of this kind.
  count(kind, address, now = Date.now()) {
    this.entry(kind, address, now).count += 1;
  }
}
