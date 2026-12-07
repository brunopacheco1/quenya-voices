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

import worker, { removeOld } from "./src/worker.js";
import { volunteerEmail } from "./src/auth.js";
import { bucketFromEnvironment } from "./src/storage.js";
import { mailerFromEnvironment } from "./src/mail.js";

const PUBLIC = fileURLToPath(new URL("./public/", import.meta.url));
// How much of a request the server takes in. Only a take is large, and only signed-in people may send one: so
// nobody else can make the server hold megabytes, and what it holds for strangers stays small.
const MAX_TAKE = 13 * 1024 * 1024;
const MAX_OTHER = 256 * 1024;
const TAKE_UPLOAD = /^\/api\/recordings\/[^/]+\/takes\/[^/]+$/;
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
  let path = decodeURIComponent(new URL(request.url).pathname);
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
    return new Response("Not found", { status: 404 });
  }
}

const refused = (status, message) => Object.assign(new Error(message), { status });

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

// Node's request -> a fetch Request. Caddy keeps the Host header and says in X-Forwarded-Proto that the visitor
// used HTTPS.
async function toRequest(req, env) {
  const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  const host = req.headers.host || "localhost";
  const url = `${proto}://${host}${req.url}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) headers.set(name, [value].flat().join(", "));
  let body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    let limit = MAX_OTHER;
    if (req.method === "PUT" && TAKE_UPLOAD.test(new URL(url).pathname)) {
      // the sign-in is checked before the take is read
      if (!(await volunteerEmail(new Request(url, { headers }), env))) {
        req.resume();
        throw refused(401, "Not signed in.");
      }
      limit = MAX_TAKE;
    }
    const bytes = await readBody(req, limit);
    if (bytes.length) body = bytes;
  }
  return new Request(url, { method: req.method, headers, body });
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

// Answers one request of Node's HTTP server.
export function handler(env) {
  return async (req, res) => {
    try {
      await send(res, await worker.fetch(await toRequest(req, env), env));
    } catch (err) {
      if (!err.status) console.error(err);
      // in the API's own form ({error}), so the page shows the sign-in again after a 401
      res.writeHead(err.status || 500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
        .end(JSON.stringify({ error: err.status ? err.message : "Server error" }));
    }
  };
}

async function main() {
  const env = await makeEnv();
  const port = Number(env.PORT || 8787);
  const host = env.HOST || "127.0.0.1";
  createServer(handler(env)).listen(port, host, () => console.log(`Quenya Voices on http://${host}:${port}`));

  const tidy = () => removeOld(env).then((n) => n && console.log(`removed ${n} unused invitations`))
    .catch((err) => console.error("daily clean-up failed:", err));
  tidy();
  setInterval(tidy, DAY_MS).unref();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
