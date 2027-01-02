// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Where the site keeps everything: an S3 bucket (Gcore object storage in Luxembourg), or a folder for local
// development. Both offer the small interface the API uses:
//   get(key)                                -> {key, size, body, customMetadata, json(), text()} or null
//   put(key, bytes | string, {customMetadata, plainMetadata})   (plainMetadata: Encrypted only, see there)
//   delete(key | [keys])
//   list({prefix, cursor, include})         -> {objects: [{key, size, customMetadata?}], truncated, cursor}
// Encrypted wraps either one: every object, and its metadata, is encrypted with AES-256-GCM before it leaves the
// server, with a key only the server and the training script have (STORAGE_KEY). Each object is sealed together
// with its own name, so one that was moved or copied to another name inside the storage does not open. The
// storage sees only the object names, which hold no e-mail addresses: a person's objects carry a random
// identifier, and where a name stands for an address it is a keyed hash of it (pseudonym), which cannot be
// recomputed from the address without STORAGE_KEY (addresses.js).

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { AwsClient } from "aws4fetch";

const toBytes = (value) => typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);

function stored(key, bytes, customMetadata) {
  return {
    key,
    size: bytes.byteLength,
    body: bytes,
    customMetadata,
    text: async () => new TextDecoder().decode(bytes),
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
  };
}

// The object with this name, read as JSON, or null. env.TAKES is the site's storage. Without the filling that
// writePadded adds: so nothing that is read, exported or kept as proof has it.
export async function readJson(env, key) {
  const value = (await (await env.TAKES.get(key))?.json()) ?? null;
  if (value && Object.hasOwn(value, "pad")) delete value.pad;
  return value;
}

// Whether reading an object failed because of what it holds (damaged, or not written by this site), and not because the
// storage did not answer.
export const cannotBeRead = (err) => err instanceof SyntaxError
  || /^not an encrypted object|^a stored \w+ does not open|^a stored object has no sealed metadata/.test(err?.message || "");

// Encryption hides what an object says, but not how long it is: a yes and a no have words of different lengths, so the
// size alone would show whoever sees the list of the storage, or of its second copy, what someone answered. So every
// answer, and every note the site keeps beside the answers (mails.json, heard.json), is filled up to this many bytes
// before it is encrypted, with a field "pad" that means nothing. That is about twice the longest one; one that is longer
// all the same is filled up to the next multiple. Quenya-TTS does the same with what it writes for each person
// (padded in quenya_tts.model_tests), and ignores the field too.
export const PADDED_TO = 4096;

export async function writePadded(env, key, value) {
  const { pad: _, ...record } = value;
  const filled = (length) => JSON.stringify({ ...record, pad: " ".repeat(length) }, null, 2);
  const bytes = Buffer.byteLength(filled(0));
  await env.TAKES.put(key, filled(Math.ceil(bytes / PADDED_TO) * PADDED_TO - bytes));
}

// Every object whose name starts with prefix, over all the pages of the listing.
export async function listAll(env, prefix, options = {}) {
  const objects = [];
  let cursor;
  do {
    const page = await env.TAKES.list({ prefix, cursor, ...options });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

// Runs fn over items, at most limit at a time.
async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

const xmlValues = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((m) => m[1]);
const xmlText = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// An S3 bucket, with path-style addressing. Metadata travels as x-amz-meta-* headers; S3 listings do not return
// it, so list({include: ["customMetadata"]}) fetches it with HEAD requests and keeps it in memory: this server is
// the only one writing metadata, so what it wrote or read stays true.
export class S3Bucket {
  constructor({ endpoint, region, bucket, accessKeyId, secretAccessKey }, fetchImpl = fetch) {
    this.base = `${endpoint.replace(/\/$/, "")}/${bucket}`;
    this.client = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3" });
    this.fetchImpl = fetchImpl;
    this.metadata = new Map();
  }

  url(key, query = "") {
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}${query}`;
  }

  // A request to the storage. An object that is not there answers 404, which reading, looking up and deleting one
  // object take as "no such object" (absentOk). A bucket that is not there answers 404 too, with NoSuchBucket: that
  // is always an error, and so is any 404 to a write or a listing. Otherwise a write into a bucket that is gone (a
  // restore before the bucket is made again, a second copy whose bucket was deleted, the site after its storage
  // was lost) would count as done, and a listing of it as empty. A HEAD answer has no body to tell the two apart;
  // it only ever looks up one object, in a bucket that other requests have already reached.
  async request(url, init = {}, { absentOk = false } = {}) {
    const response = await this.fetchImpl(await this.client.sign(url, init));
    if (response.ok) return response;
    const method = init.method || "GET";
    let noBucket = false;
    if (response.status === 404) {
      noBucket = method !== "HEAD" && /<Code>NoSuchBucket<\/Code>/.test(await response.text().catch(() => ""));
      if (absentOk && !noBucket) return response;
    }
    throw new Error(`storage: ${method} failed with HTTP ${response.status}${noBucket ? " (no such bucket)" : ""}`);
  }

  static metadataOf(headers) {
    const meta = {};
    for (const [name, value] of headers) {
      if (name.toLowerCase().startsWith("x-amz-meta-")) meta[name.slice(11).toLowerCase()] = value;
    }
    return meta;
  }

  async get(key) {
    const response = await this.request(this.url(key), {}, { absentOk: true });
    if (response.status === 404) return null;
    const customMetadata = S3Bucket.metadataOf(response.headers);
    this.metadata.set(key, customMetadata);
    return stored(key, new Uint8Array(await response.arrayBuffer()), customMetadata);
  }

  async put(key, value, { customMetadata = {} } = {}) {
    const headers = { "Content-Type": "application/octet-stream" };
    for (const [name, meta] of Object.entries(customMetadata)) headers[`x-amz-meta-${name.toLowerCase()}`] = meta;
    await this.request(this.url(key), { method: "PUT", headers, body: toBytes(value) });
    this.metadata.set(key, { ...customMetadata });
  }

  async delete(keys) {
    await mapLimited([keys].flat(), 16, async (key) => {
      await this.request(this.url(key), { method: "DELETE" }, { absentOk: true });
      this.metadata.delete(key);
    });
  }

  async head(key) {
    if (!this.metadata.has(key)) {
      const response = await this.request(this.url(key), { method: "HEAD" }, { absentOk: true });
      if (response.status === 404) return undefined;
      this.metadata.set(key, S3Bucket.metadataOf(response.headers));
    }
    return this.metadata.get(key);
  }

  async list({ prefix = "", cursor, include = [] } = {}) {
    const params = new URLSearchParams({ "list-type": "2", prefix });
    if (cursor) params.set("continuation-token", cursor);
    const xml = await (await this.request(`${this.base}?${params}`)).text();
    const truncated = xmlValues(xml, "IsTruncated")[0] === "true";
    // etag: the storage's checksum of the object as stored, which changes whenever the object is written again
    const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, entry]) => {
      const etag = xmlValues(entry, "ETag").map(xmlText)[0]?.replace(/"/g, "");
      return { key: xmlText(xmlValues(entry, "Key")[0]), size: Number(xmlValues(entry, "Size")[0]), ...(etag ? { etag } : {}) };
    });
    if (include.includes("customMetadata")) {
      await mapLimited(objects, 16, async (object) => { object.customMetadata = await this.head(object.key); });
    }
    return { objects, truncated, cursor: truncated ? xmlText(xmlValues(xml, "NextContinuationToken")[0]) : undefined };
  }
}

// A folder on disk, for local development (npm run dev): <folder>/<key>, with metadata in <folder>/.meta/<key>.
export class FileBucket {
  constructor(folder) {
    this.folder = folder;
  }

  path(key, meta = false) {
    if (key.split("/").some((part) => part === ".." || part === "")) throw new Error(`bad key: ${key}`);
    return join(this.folder, ...(meta ? [".meta"] : []), ...key.split("/"));
  }

  async get(key) {
    try {
      const bytes = new Uint8Array(await readFile(this.path(key)));
      const meta = JSON.parse(await readFile(this.path(key, true), "utf8").catch(() => "{}"));
      return stored(key, bytes, meta);
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async put(key, value, { customMetadata = {} } = {}) {
    for (const [path, data] of [[this.path(key), toBytes(value)], [this.path(key, true), JSON.stringify(customMetadata)]]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    }
  }

  async delete(keys) {
    for (const key of [keys].flat()) {
      await rm(this.path(key), { force: true });
      await rm(this.path(key, true), { force: true });
    }
  }

  async list({ prefix = "", include = [] } = {}) {
    const entries = await readdir(this.folder, { recursive: true, withFileTypes: true }).catch(() => []);
    const keys = entries.filter((entry) => entry.isFile())
      .map((entry) => relative(this.folder, join(entry.parentPath, entry.name)).split(sep).join("/"))
      .filter((key) => !key.startsWith(".meta/") && key.startsWith(prefix)).sort();
    const objects = await Promise.all(keys.map(async (key) => {
      const object = await this.get(key);
      return { key, size: object.size, ...(include.includes("customMetadata") ? { customMetadata: object.customMetadata } : {}) };
    }));
    return { objects, truncated: false };
  }
}

// Format of an encrypted object: "QVE2", a 12-byte random IV, then the AES-256-GCM ciphertext with its 16-byte tag.
// Metadata is sealed the same way into one base64 value. quenya_tts/volunteers.py reads the same format.
//
// The name of the object is authenticated with it (AES-GCM's additional data): "object:<name>" for the object and
// "metadata:<name>" for its metadata. Without that, someone who can write to the storage but has no key could
// still copy a sealed object to another name: a session record to a session of their own, or one volunteer's take
// into another's recording. With it, such a copy fails to open. (An older copy put back under the same name
// would still open: the storage must not keep old versions, see README.)
const MAGIC = new TextEncoder().encode("QVE2");
const context = (kind, name) => new TextEncoder().encode(`${kind}:${name}`);
export const OVERHEAD = MAGIC.length + 12 + 16;

export async function importKey(base64) {
  const raw = Uint8Array.from(Buffer.from(base64 || "", "base64"));
  if (raw.byteLength !== 32) throw new Error("STORAGE_KEY must be 32 random bytes, base64-encoded (openssl rand -base64 32)");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// kind: "object" or "metadata"; name: the object's name (its key in the storage).
export async function seal(key, bytes, kind, name) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const algorithm = { name: "AES-GCM", iv, additionalData: context(kind, name) };
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(algorithm, key, bytes));
  const out = new Uint8Array(OVERHEAD - 16 + ciphertext.byteLength);
  out.set(MAGIC);
  out.set(iv, MAGIC.length);
  out.set(ciphertext, MAGIC.length + 12);
  return out;
}

export async function unseal(key, bytes, kind, name) {
  if (bytes.byteLength < OVERHEAD || MAGIC.some((byte, i) => bytes[i] !== byte)) throw new Error("not an encrypted object");
  const iv = bytes.subarray(MAGIC.length, MAGIC.length + 12);
  const algorithm = { name: "AES-GCM", iv, additionalData: context(kind, name) };
  try {
    return new Uint8Array(await crypto.subtle.decrypt(algorithm, key, bytes.subarray(MAGIC.length + 12)));
  } catch {
    // no name here: it may hold a volunteer's id
    throw new Error(`a stored ${kind} does not open: wrong key, changed, or moved from another name`);
  }
}

// A keyed hash of text (hex HMAC-SHA256), with a key derived from STORAGE_KEY: names an object after an e-mail
// address without revealing it, even to someone who knows the address.
const pseudonymKeys = new Map();
export async function pseudonym(env, text) {
  if (!pseudonymKeys.has(env.STORAGE_KEY)) {
    pseudonymKeys.set(env.STORAGE_KEY, (async () => {
      await importKey(env.STORAGE_KEY); // the same check of the key
      const raw = await crypto.subtle.importKey("raw", Buffer.from(env.STORAGE_KEY, "base64"), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode("quenya-voices pseudonyms") },
        raw, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"],
      );
    })());
  }
  const key = await pseudonymKeys.get(env.STORAGE_KEY).catch((err) => {
    pseudonymKeys.delete(env.STORAGE_KEY);
    throw err;
  });
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}


// ---- The site's mark on its records of deleted accounts (erasures/<volunteer>.json) ----
//
// The second copy of the storage (mirror.js) deletes what a deleted account had as soon as it sees that account's
// record. It has no STORAGE_KEY, so it cannot open the record: without a mark it could not tell a record the
// site wrote from an object that someone who broke into the storage gave that name, to make the copy delete a
// volunteer's recordings at once. So the site puts a mark next to each record, readable without STORAGE_KEY:
// the time the record was written, and a keyed hash (HMAC-SHA256) of the volunteer's id and that time. The key
// of that hash is derived from STORAGE_KEY, one way (ERASURE_MARK_KEY: "mirror.js key" prints it for the copy's
// settings). Whoever has it can check and make marks, and nothing else: it opens no object and names nobody.

// The key for the marks, base64: 32 bytes derived from STORAGE_KEY.
export async function erasureMarkKey(env) {
  await importKey(env.STORAGE_KEY); // the same check of the key
  const raw = await crypto.subtle.importKey("raw", Buffer.from(env.STORAGE_KEY, "base64"), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode("quenya-voices erasure marks") },
    raw, 256,
  );
  return Buffer.from(bits).toString("base64");
}

async function markHash(markKey, volunteer, time) {
  const raw = Buffer.from(markKey || "", "base64");
  if (raw.byteLength !== 32) throw new Error("ERASURE_MARK_KEY must be the 32 bytes that \"mirror.js key\" prints, base64-encoded");
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`erasure:${volunteer}:${time}`));
  return Buffer.from(digest).toString("base64url");
}

// The mark for a record written at `time` (ISO): "<time> <hash>".
export async function erasureMark(markKey, volunteer, time) {
  return `${time} ${await markHash(markKey, volunteer, time)}`;
}

// When the record of this volunteer was written (milliseconds), if the mark is the site's; otherwise null.
export async function erasureMarkTime(markKey, volunteer, mark) {
  const [time, hash, ...rest] = typeof mark === "string" ? mark.split(" ") : [];
  if (!time || !hash || rest.length || Number.isNaN(Date.parse(time))) return null;
  const expected = await markHash(markKey, volunteer, time);
  // both are hashes of fixed length: comparing them tells nothing about the key
  if (expected.length !== hash.length) return null;
  let different = 0;
  for (let i = 0; i < expected.length; i += 1) different |= expected.charCodeAt(i) ^ hash.charCodeAt(i);
  return different === 0 ? Date.parse(time) : null;
}

export class Encrypted {
  constructor(inner, key) {
    this.inner = inner;
    this.key = key;
  }

  // Every object the site (or the training script) writes carries sealed metadata, even when it is empty. One
  // without it was changed inside the storage: that is an error, not "no metadata" (accepted seconds would
  // silently count as zero).
  async openMetadata(meta, key) {
    if (!meta?.sealed) throw new Error("a stored object has no sealed metadata: changed, or not written by the site");
    return JSON.parse(new TextDecoder().decode(await unseal(this.key, Buffer.from(meta.sealed, "base64"), "metadata", key)));
  }

  async get(key) {
    const object = await this.inner.get(key);
    if (!object) return null;
    return stored(key, await unseal(this.key, object.body, "object", key), await this.openMetadata(object.customMetadata, key));
  }

  // plainMetadata is stored next to the sealed metadata, readable by whoever can read the storage: only for what
  // must be read without STORAGE_KEY and says nothing about anyone (the mark on an erasure record).
  async put(key, value, { customMetadata = {}, plainMetadata = {} } = {}) {
    const sealed = Buffer.from(await seal(this.key, toBytes(JSON.stringify(customMetadata)), "metadata", key)).toString("base64");
    await this.inner.put(key, await seal(this.key, toBytes(value), "object", key), { customMetadata: { ...plainMetadata, sealed } });
  }

  delete(keys) {
    return this.inner.delete(keys);
  }

  async list(options = {}) {
    const page = await this.inner.list(options);
    const objects = await Promise.all(page.objects.map(async (object) => ({
      key: object.key,
      size: object.size - OVERHEAD,
      ...("customMetadata" in object ? { customMetadata: await this.openMetadata(object.customMetadata, object.key) } : {}),
    })));
    return { ...page, objects };
  }
}

// A bucket as it is, without the encryption, from the settings that start with `name`: an S3 bucket when
// <name>_ENDPOINT is set, a local folder when <name>_DIR is, otherwise null. STORAGE is the site's storage,
// MIRROR its second copy (mirror.js), which copies the objects as they are stored: encrypted.
export function rawBucketFromEnvironment(env, name = "STORAGE") {
  if (env[`${name}_ENDPOINT`]) {
    return new S3Bucket({
      endpoint: env[`${name}_ENDPOINT`],
      region: env[`${name}_REGION`],
      bucket: env[`${name}_BUCKET`] || "quenya-recordings",
      accessKeyId: env[`${name}_ACCESS_KEY_ID`],
      secretAccessKey: env[`${name}_SECRET_ACCESS_KEY`],
    });
  }
  return env[`${name}_DIR`] ? new FileBucket(env[`${name}_DIR`]) : null;
}

// The bucket from the environment: Gcore object storage when STORAGE_ENDPOINT is set, otherwise a local folder
// (STORAGE_DIR, default .data/). Always encrypted with STORAGE_KEY.
export async function bucketFromEnvironment(env) {
  const inner = rawBucketFromEnvironment(env) || new FileBucket(".data");
  return new Encrypted(inner, await importKey(env.STORAGE_KEY));
}
