// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// A stand-in for the reading service of a model test: the same protocol (src/voice.js), but the "voice" is a tone.
// For the tests, and for trying the page without a model:
//
//   node test/voice-stand-in.js /tmp/voice.sock <SHA-256 of the model in model-tests/<test>.json>
//
// and in .env: MODEL_URL=unix:/tmp/voice.sock (npm run dev only: a site in production refuses such an address).
// Nothing it is sent is printed or stored.

import { createHash, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { fileURLToPath } from "node:url";

const RATE = 24000;
const MAX_BODY = 2048;
const MAX_TEXT = 100;
const LABEL = "AI-generated speech made with Quenya-TTS (stand-in: a tone)";

const chunk = (id, data) => {
  const head = Buffer.alloc(8);
  head.write(id, 0, "ascii");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
};

// A WAV file with a tone: longer for a longer text, higher or lower for another one.
export function tone(text, { label = true, seconds = 0.3 + text.length / 50 } = {}) {
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(1, 2);
  format.writeUInt32LE(RATE, 4);
  format.writeUInt32LE(RATE * 2, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  const hz = 220 + 10 * ([...text].reduce((sum, char) => sum + char.codePointAt(0), 0) % 40);
  const sound = Buffer.alloc(Math.round(RATE * seconds) * 2);
  for (let i = 0; i < sound.length / 2; i++) sound.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * hz * i / RATE)), i * 2);
  const info = label ? [chunk("LIST", Buffer.concat([Buffer.from("INFO"), chunk("ICMT", Buffer.from(`${LABEL}\0`))]))] : [];
  const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", format), ...info, chunk("data", sound)]);
  return chunk("RIFF", body);
}

const same = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

// Starts the service. at: {unix: path}, or {cert, key} (PEM) for HTTPS on a free port of 127.0.0.1. model: the
// SHA-256 it says it reads with. token: refused without it, if given. Faults to test with, which can be changed while it
// runs (service.faults): delay (milliseconds for a reading), starting, playsModel (reads with another model than asked),
// noLabel, crash, stopped (the service gave up by itself), cutOff, notSound, huge, mute (never answers anything). Returns {url, faults, requests: the
// readings begun, most: the most at once, close}.
export async function standIn({ unix, cert, key, model, token = "", ...faults }) {
  const service = { faults, requests: 0, most: 0 };
  let reading = 0;
  const answer = (res, status, body, type = "application/json", said = model) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "Content-Type": type, "Content-Length": bytes.length, "Cache-Control": "no-store", "X-Model-Sha256": said, Connection: "close",
    });
    if (service.faults.cutOff && type === "audio/wav") res.write(bytes.subarray(0, bytes.length / 2), () => res.destroy());
    else res.end(bytes);
  };
  const read = async (req, res) => {
    const chunks = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > MAX_BODY) return answer(res, 413, { error: "too_large" });
      chunks.push(part);
    }
    let form;
    try {
      form = JSON.parse(Buffer.concat(chunks));
    } catch { /* refused below */ }
    if (typeof form?.text !== "string" || [...form.text].length > MAX_TEXT) return answer(res, 400, { error: "form" });
    if (service.faults.starting) return answer(res, 503, { error: "loading" });
    if (form.model !== model) return answer(res, 409, { error: "model" });
    if (reading) return answer(res, 503, { error: "busy" }); // one at a time: the queue is the site's
    service.requests += 1;
    reading += 1;
    service.most = Math.max(service.most, reading);
    // like a real model, it goes on to the end when the site has given up
    if (service.faults.delay) await new Promise((resolve) => { setTimeout(resolve, service.faults.delay); });
    reading -= 1;
    if (service.faults.stopped) return answer(res, 504, { error: "slow" });
    if (service.faults.crash) return answer(res, 500, { error: "failed" });
    if (service.faults.notSound) return answer(res, 200, Buffer.from("not a sound"), "audio/wav");
    const sound = tone(form.text, { label: !service.faults.noLabel, ...(service.faults.huge ? { seconds: 60 } : {}) });
    return answer(res, 200, sound, "audio/wav", service.faults.playsModel ?? model);
  };
  const handle = (req, res) => {
    if (service.faults.mute) return undefined;
    if (token && !same(req.headers.authorization || "", `Bearer ${token}`)) return answer(res, 401, { error: "token" });
    if (req.method === "GET" && req.url === "/v1/status") return answer(res, 200, { ready: !service.faults.starting, busy: reading > 0 });
    if (req.method === "POST" && req.url === "/v1/read") return read(req, res).catch(() => res.destroy());
    return answer(res, 404, { error: "path" });
  };
  const server = cert ? createHttpsServer({ cert, key }, handle) : createHttpServer(handle);
  if (unix) await rm(unix, { force: true });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(unix ? { path: unix } : { port: 0, host: "127.0.0.1" }, resolve);
  });
  service.url = unix ? `unix:${unix}` : `https://127.0.0.1:${server.address().port}`;
  service.close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  return service;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [unix, model] = process.argv.slice(2);
  if (!unix || !/^[0-9a-f]{64}$/.test(model || "")) {
    console.error("usage: node test/voice-stand-in.js <path of a socket> <SHA-256 of the model file>");
    process.exit(1);
  }
  const { url } = await standIn({ unix, model });
  console.log(`a tone instead of a voice: MODEL_URL=${url}`);
}
