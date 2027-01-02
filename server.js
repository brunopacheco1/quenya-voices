// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The web server: the static page (public/) and the API (src/worker.js), on 127.0.0.1:PORT behind Caddy, which
// adds HTTPS (deploy/Caddyfile). For local development: npm run dev, then open http://localhost:8787.
//
// Settings come from the environment (on the server: /etc/quenya-voices.env, see README.md).

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

import worker, {
  checkKey, finishErasures, removeInactive, removeOld, removeOldDrafts, removeUnused, sendNotices, tieOldAccounts,
  writeRules,
} from "./src/worker.js";
import { volunteerEmail } from "./src/auth.js";
import { Limiter } from "./src/limit.js";
import { bucketFromEnvironment } from "./src/storage.js";
import { mailerFromEnvironment, tellAdmins } from "./src/mail.js";
import { sendModelTestMails } from "./src/model-tests.js";
import { sendTrainingMails } from "./src/trainings.js";
import { voiceOf } from "./src/voice.js";
import { LANGUAGES, errorOf, msg } from "./public/lib/i18n.js";

const PUBLIC = fileURLToPath(new URL("./public/", import.meta.url));
// How much of a request the server takes in. Strangers may only send the three small sign-in requests; anything
// else with a body is read only from someone who is signed in; and only a take is large. So nobody can make the
// server hold megabytes without an invitation.
const MAX_TAKE = 13 * 1024 * 1024;
const MAX_OTHER = 256 * 1024;
const MAX_PUBLIC = 4 * 1024;
const PUBLIC_POSTS = new Set(["/api/auth/start", "/api/auth/verify", "/api/auth/signout"]);
const TAKE = /^\/api\/(?:recordings\/[^/]+|review\/[^/]+\/[^/]+)\/takes\/[^/]+$/;
const REFERENCE = /^\/api\/reference\/[^/]+$/;
// A take is held in memory several times over while it is stored or sent back (about 150 MB for the largest
// one). So only a few are handled at once: the others wait their turn before anything of them is read. The page
// sends and plays one at a time; someone who asks for more at once than a page ever does is refused.
const TAKES_AT_ONCE = 4;
const TAKES_PER_PERSON = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".tsv": "text/tab-separated-values; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
};

// What the pages may load: only this site's own files, plus blob: audio (playing takes back) and downloads. Set here
// rather than in Caddy so that npm run dev shows any violation too.
export const CSP = "default-src 'self'; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; "
  + "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

// Static files from public/, as a fetch-style handler (the API reads script.tsv through it too).
export async function serveStatic(request) {
  let path;
  try {
    path = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return new Response("Not found", { status: 404 }); // not a path at all: a broken %-code
  }
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(PUBLIC, path));
  if (!file.startsWith(PUBLIC) || file.split(sep).some((part) => part.startsWith(".") && part.length > 1)) {
    return new Response("Not found", { status: 404 });
  }
  try {
    if (!(await stat(file)).isFile()) throw new Error("not a file");
    return new Response(await readFile(file), {
      headers: {
        "Content-Type": TYPES[extname(file)] || "application/octet-stream",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": CSP,
      },
    });
  } catch {
    // A legal page in a language that is offered no more: receipts still link to it. The English one takes its place.
    const [, language, page] = /^\/([a-z]{2})\/([a-z]+\.html)$/.exec(path) || [];
    if (Object.hasOwn(LANGUAGES, language || "")) return new Response(null, { status: 302, headers: { Location: `/${page}` } });
    return new Response("Not found", { status: 404 });
  }
}

// message: marked with msg() if a volunteer can see it, like the messages of the API (error in src/worker.js).
const refused = (status, message) => Object.assign(new Error(errorOf(message).error), { status, answer: errorOf(message) });

// The body of a request, up to limit bytes. A longer one is read to its end without keeping any of it, so the
// answer (413) still reaches the sender.
function readBody(req, limit) {
  if (Number(req.headers["content-length"] || 0) > limit) {
    req.resume();
    return Promise.reject(refused(413, "Too large"));
  }
  // the sender may have gone while the sign-in was checked
  if (req.destroyed) return Promise.reject(refused(400, "Bad request"));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) chunks.length = 0;
      else chunks.push(chunk);
    });
    req.on("end", () => (size > limit ? reject(refused(413, "Too large")) : resolve(Buffer.concat(chunks))));
    req.on("error", () => reject(refused(400, "Bad request")));
    req.on("close", () => reject(refused(400, "Bad request"))); // gone before the end; after it, this changes nothing
  });
}

// The headers of Node's request as fetch Headers.
function headersOf(req) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) headers.set(name, [value].flat().join(", "));
  return headers;
}

async function send(res, response) {
  const headers = {};
  response.headers.forEach((value, name) => { headers[name] = value; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
}

export async function makeEnv(environment = process.env) {
  const settings = { ...environment };
  // signing in without a code is for local development only
  if (settings.NODE_ENV === "production") delete settings.DEV_EMAIL;
  return {
    ...settings,
    TAKES: await bucketFromEnvironment(environment),
    ASSETS: { fetch: serveStatic },
    sendMail: mailerFromEnvironment(environment),
  };
}

// The visitor's network address: Caddy puts it last in X-Forwarded-For (what a visitor sends in that header
// themselves comes before it, or is dropped). Without Caddy (npm run dev), the address of the connection.
function addressOf(req) {
  const forwarded = [req.headers["x-forwarded-for"]].flat().join(",").split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded.at(-1) || req.socket?.remoteAddress || "";
}

const LIMITED = { "/api/auth/start": "start", "/api/auth/verify": "verify" };

// Turns for the requests that carry a take: at most TAKES_AT_ONCE are handled at once, the others wait; and
// one person gets at most TAKES_PER_PERSON, waiting ones included.
class Turns {
  constructor(atOnce = TAKES_AT_ONCE, perPerson = TAKES_PER_PERSON) {
    this.atOnce = atOnce;
    this.perPerson = perPerson;
    this.running = 0;
    this.waiting = [];
    this.people = new Map(); // person -> how many turns they hold or wait for
  }

  // Resolves with the function that gives the turn back, once it is this request's turn.
  async take(person) {
    const held = this.people.get(person) || 0;
    if (held >= this.perPerson) throw refused(429, msg("Too many recordings at once. Wait for the others to finish."));
    this.people.set(person, held + 1);
    if (this.running < this.atOnce) this.running += 1;
    else await new Promise((resolve) => { this.waiting.push(resolve); });
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const left = this.people.get(person) - 1;
      if (left) this.people.set(person, left);
      else this.people.delete(person);
      const next = this.waiting.shift();
      if (next) next(); // the turn passes on
      else this.running -= 1;
    };
  }
}

// Answers one request of Node's HTTP server.
export function handler(env) {
  const limiter = new Limiter();
  const turns = new Turns();
  return async (req, res) => {
    let giveBack = () => {};
    try {
      // The address exactly as the router will read it, made once: the URL parser resolves "./" and "../", and
      // the Host header is part of what it parses. The limits below look at this same path, or a request
      // written as /api/auth/./verify (or with a path hidden in Host) would be answered but never counted.
      // Caddy keeps the Host header and says in X-Forwarded-Proto that the visitor used HTTPS.
      const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
      let url;
      let path;
      try {
        const parsed = new URL(`${proto}://${req.headers.host || "localhost"}${req.url}`);
        url = parsed.href;
        path = parsed.pathname;
      } catch {
        req.resume();
        throw refused(400, "Bad request");
      }
      // Before anything is read or looked up: has this visitor asked too often? (limit.js)
      const address = addressOf(req);
      const kind = req.method === "POST" ? LIMITED[path] : undefined;
      const over = path.startsWith("/api/") && ((kind && limiter.over(kind, address)) || limiter.over("refused", address));
      if (over) {
        req.resume();
        res.writeHead(429, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(over.seconds) })
          .end(JSON.stringify(errorOf(msg("Too many requests. Try again in {minutes} minutes.", { minutes: Math.ceil(over.seconds / 60) }))));
        return;
      }
      if (kind) limiter.count(kind, address);

      const headers = headersOf(req);
      const reads = req.method !== "GET" && req.method !== "HEAD";
      const carriesTake = (req.method === "PUT" && TAKE.test(path))
        || (req.method === "GET" && (TAKE.test(path) || REFERENCE.test(path)));
      let response;
      try {
        let limit = MAX_PUBLIC;
        const signedInOnly = reads && path.startsWith("/api/") && !PUBLIC_POSTS.has(path);
        if (signedInOnly || carriesTake) {
          // the sign-in is checked before anything is read
          const person = await volunteerEmail(new Request(url, { headers }), env);
          if (!person && signedInOnly) {
            req.resume();
            throw refused(401, msg("Not signed in."));
          }
          if (person && carriesTake) giveBack = await turns.take(person);
          if (signedInOnly) limit = req.method === "PUT" && TAKE.test(path) ? MAX_TAKE : MAX_OTHER;
        }
        let body;
        if (reads) {
          const bytes = await readBody(req, limit);
          if (bytes.length) body = bytes;
        }
        response = await worker.fetch(new Request(url, { method: req.method, headers, body }), env);
      } catch (err) {
        if (err.status === 401) limiter.count("refused", address);
        throw err;
      }
      if (response.status === 401) limiter.count("refused", address);
      await send(res, response);
    } catch (err) {
      if (!err.status) console.error(err);
      // in the API's own form ({error}), so the page shows the sign-in again after a 401
      if (err.status === 429 || err.status === 401) req.resume();
      res.writeHead(err.status || 500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
        .end(JSON.stringify(err.answer || { error: "Server error" }));
    } finally {
      giveBack();
    }
  };
}

// What may be written to the log about something that went wrong: the storage's own short messages, otherwise
// only the kind of error. A message from elsewhere (a mail server, for example) may hold an e-mail address.
const forLog = (err) => (/^storage: /.test(err?.message || "") ? err.message : err?.code || err?.name || "error");

// The daily clean-up: what the Privacy Notice says is kept only for a while, and the e-mails the site sends by itself
// before a series of trainings and in a model test. Each step by itself, so that one that fails does not stop the
// others; the admins are told when one fails.
export async function tidy(env, now = Date.now()) {
  const steps = [
    // first: an interrupted erasure must not wait behind anything, and removeOld below gives undated
    // invitations today's date, which would make an erased person look invited again
    ["erasures to finish", async () => {
      const { finished, markers } = await finishErasures(env, now);
      if (finished) console.log(`finished ${finished} erasures that had stopped half-way`);
      if (markers) console.log(`removed ${markers} records of deleted accounts that are no longer needed`);
    }],
    ["notices to the admins that could not be sent", async () => {
      const waiting = await sendNotices(env, now);
      if (waiting) console.log(`${waiting} notices to the admins are still waiting to be sent`);
    }],
    ["unused invitations, old sign-in codes and sessions", async () => {
      const removed = await removeOld(env, now);
      if (removed) console.log(`removed ${removed} unused invitations`);
    }],
    ["recordings nobody worked on for a long time", async () => {
      const removed = await removeOldDrafts(env, now);
      if (removed) console.log(`removed ${removed} drafts and sent-back recordings nobody recorded in for a long time`);
    }],
    ["model tests", async () => {
      const { asked, reminded, closed, published } = await sendModelTestMails(env, now);
      if (asked || reminded) console.log(`asked ${asked} people about a model, and reminded ${reminded}`);
      if (closed || published) console.log(`told ${closed} people that a model will not be published, and ${published} that one was`);
    }],
    // after the model tests: whoever let their time run out in one gets no notice from now on
    ["notices before a series of trainings", async () => {
      const { notified } = await sendTrainingMails(env, now);
      if (notified) console.log(`told ${notified} people about a new series of trainings`);
    }],
    ["unused recordings", async () => {
      const { warned, erased } = await removeUnused(env, now);
      if (warned) console.log(`warned ${warned} people whose recordings stayed unused for a long time`);
      if (erased) console.log(`erased ${erased} accounts whose recordings stayed unused after the warning`);
    }],
    ["accounts nobody uses", async () => {
      const { warned, erased } = await removeInactive(env, now);
      if (warned) console.log(`warned ${warned} people who have not signed in for a long time`);
      if (erased) console.log(`erased ${erased} accounts nobody signed in to after the warning`);
    }],
  ];
  const failed = [];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (err) {
      console.error(`daily clean-up failed (${name}): ${forLog(err)}`);
      failed.push(`${name}: ${forLog(err)}`);
    }
  }
  if (failed.length) {
    await tellAdmins(env, env.sendMail, "Quenya Voices: the daily clean-up failed",
      `The site's daily clean-up could not finish:\n\n${failed.map((line) => `- ${line}`).join("\n")}\n\n`
      + "Until it works again, data the Privacy Notice says is deleted after a while stays longer, and people may wait "
      + "for an e-mail about a series of trainings or a model test. It is tried again tomorrow, and at the next start. On "
      + "the server: journalctl -u quenya-voices");
  }
  return failed;
}

async function main() {
  const env = await makeEnv();
  // not with a wrong key: every account would look empty (checkKey)
  await checkKey(env);
  await writeRules(env);
  // once, before anybody can sign in: the accounts from before v1.0.0 keep their identifier (addresses.js)
  const tied = await tieOldAccounts(env);
  if (tied !== null) console.log(`tied ${tied} e-mail addresses to the accounts they had`);
  if (env.MODEL_URL && !voiceOf(env)) {
    console.error("MODEL_URL is set, but there is no test voice: MODEL_TOKEN or MODEL_CERT is missing, or one of the three "
      + "cannot be used. Nobody can hear a model.");
  }
  const port = Number(env.PORT || 8787);
  const host = env.HOST || "127.0.0.1";
  const server = createServer(handler(env));
  // Caddy keeps idle connections to this server for two minutes: closing them earlier here would now and then
  // lose a request sent at that very moment. And a request must arrive whole within two minutes, so that
  // connections left open on purpose do not pile up (a take of a full minute is 6 MB).
  server.keepAliveTimeout = 130 * 1000;
  server.requestTimeout = 120 * 1000;
  server.listen(port, host, () => console.log(`Quenya Voices on http://${host}:${port}`));

  const daily = () => tidy(env).catch((err) => console.error(`daily clean-up failed: ${forLog(err)}`));
  daily();
  setInterval(daily, DAY_MS).unref();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
