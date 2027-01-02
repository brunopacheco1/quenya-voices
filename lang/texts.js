// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Finds every text that is translated, and compares the translations with it. test/languages.test.js uses it, and on the
// command line it helps whoever translates (lang/README.md):
//
//   npm run texts -- pt            what is missing in Portuguese, what is left over, and which pages are out of date
//   npm run texts -- pt --write    also puts the missing texts into lang/pt.json, empty, and takes out what is left over
//                                  (it prints that: the translation of a text that was changed is a good start)
//   npm run texts -- pt --checked terms.html    notes that legal/pt/terms.html fits the English page as it is now

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { LANGUAGES, keyOf } from "../public/lib/i18n.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const names = (folder, end) => readdirSync(new URL(`../${folder}/`, import.meta.url)).filter((name) => name.endsWith(end)).sort()
  .map((name) => `${folder}/${name}`);

// ---- Finding the texts ----

const CALL = /(?<![\w$.])(?:t|msg)(\.n)?\(\s*/g;
const LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/y;

// One escape or " of a text in single quotes, as it is written in double quotes.
const inDoubleQuotes = (found) => ({ "\\'": "'", '"': '\\"' })[found] ?? found;

// The string that starts at `at`, also one written in parts with +: {value, end}, or null when there is none.
function literalAt(source, at) {
  let value = "";
  for (let end = at; ;) {
    LITERAL.lastIndex = end;
    const found = LITERAL.exec(source);
    if (!found) return null;
    const [quoted] = found;
    value += quoted[0] === '"' ? JSON.parse(quoted) : JSON.parse(`"${quoted.slice(1, -1).replace(/\\.|"/g, inDoubleQuotes)}"`);
    end += quoted.length;
    const plus = /\s*\+\s*/y;
    plus.lastIndex = end;
    if (!plus.test(source)) return { value, end };
    end = plus.lastIndex;
  }
}

// The texts in a script: [{key, one (only for a plural), where}]. t() and msg() take a text written out on the spot.
export function textsOfScript(source, where) {
  const code = source.replace(/^\s*\/\/.*$/gm, (line) => " ".repeat(line.length));
  return [...code.matchAll(CALL)].map((call) => {
    const place = `${where}:${source.slice(0, call.index).split("\n").length}`;
    const first = literalAt(code, call.index + call[0].length);
    if (!first) throw new Error(`${place}: write the text out here, or use t.of() for one that is marked with msg() elsewhere`);
    if (!call[1]) {
      if (!/^\s*[,)]/.test(code.slice(first.end))) throw new Error(`${place}: the text is put together with something else. Write one whole text with {values}`);
      return { key: first.value, where: place };
    }
    const second = literalAt(code, first.end + /^\s*,\s*/.exec(code.slice(first.end))[0].length);
    if (!second) throw new Error(`${place}: t.n() needs both texts, for one and for more`);
    return { key: second.value, one: first.value, where: place };
  });
}

const ATTRIBUTES = { "data-t-title": "title", "data-t-label": "aria-label", "data-t-placeholder": "placeholder" };

// The texts in index.html: what is inside an element with data-t, and the attributes named above.
export function textsOfPage(source, where) {
  const html = source.replace(/<!--.*?-->/gs, (comment) => comment.replace(/[^\n]/g, " "));
  const found = [];
  for (const open of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    const [whole, tag, attributes] = open;
    const place = `${where}:${html.slice(0, open.index).split("\n").length}`;
    for (const [mark, attribute] of Object.entries(ATTRIBUTES)) {
      if (!new RegExp(`\\s${mark}(?=\\s|$)`).test(attributes)) continue;
      const value = new RegExp(`\\s${attribute}="([^"]*)"`).exec(attributes)?.[1];
      if (!value) throw new Error(`${place}: ${mark} without ${attribute}`);
      found.push({ key: keyOf(value), where: place });
    }
    if (!/\sdata-t(?=\s|$)/.test(attributes)) continue;
    const start = open.index + whole.length;
    let depth = 1;
    const tags = new RegExp(`<(/?)${tag}\\b[^>]*>`, "g");
    tags.lastIndex = start;
    let end;
    while (depth) {
      end = tags.exec(html);
      if (!end) throw new Error(`${place}: <${tag}> is not closed`);
      depth += end[1] ? -1 : 1;
    }
    found.push({ key: keyOf(html.slice(start, end.index)), where: place });
  }
  return found;
}

// The values of site.json that are words: shown on the legal pages and in the e-mails.
const SITE_WORDS = ["controller_address", "country", "mail_provider", "mailbox_provider", "backup_provider"];

function textsOfSite() {
  const site = JSON.parse(read("site.json"));
  return [...SITE_WORDS.map((name) => site[name]), ...site.speech_targets.flatMap(({ name, about }) => [name, about])]
    .filter(Boolean).map((key) => ({ key, where: "site.json" }));
}

// Every text, once: Map(key -> {key, one, where: [places]}), in the order in which they stand in the files.
export function allTexts() {
  const scripts = [...names("public", ".js"), ...names("public/lib", ".js"), ...names("src", ".js"), "server.js"];
  const found = [...textsOfPage(read("public/index.html"), "public/index.html"),
    ...scripts.filter((path) => path !== "public/lib/i18n.js").flatMap((path) => textsOfScript(read(path), path)),
    { key: "{day} at {time} UTC", where: "public/lib/i18n.js" }, ...textsOfSite()];
  const texts = new Map();
  for (const { key, one, where } of found) {
    const known = texts.get(key);
    if (known && known.one !== one) throw new Error(`${where}: "${key}" stands at ${known.where[0]} with another text for one`);
    if (known) known.where.push(where);
    else texts.set(key, { key, one, where: [where] });
  }
  return texts;
}

// ---- Comparing a language with them ----

export const LEGAL_PAGES = names("legal", ".html").map((path) => path.slice("legal/".length));
export const messagesOf = (language) => (existsSync(new URL(`./${language}.json`, import.meta.url)) ? JSON.parse(read(`lang/${language}.json`)) : {});
export const pageOf = (language, name) => read(language === "en" ? `legal/${name}` : `legal/${language}/${name}`);
const hasPage = (language, name) => existsSync(new URL(`../legal/${language}/${name}`, import.meta.url));

const sorted = (matches) => [...matches].map(([whole]) => whole).sort().join(" ");
const valuesIn = (text) => sorted(text.matchAll(/\{\w+\}/g));
const tagsIn = (text) => sorted(text.matchAll(/<\/?[a-z][^>]*>/g));
const linksIn = (text) => sorted(text.matchAll(/(?<=\])\([^)]*\)/g));

// What is wrong with the translation of one text, in words, or null.
function problemOf({ one }, english, given) {
  if (!given) return "missing";
  if (Boolean(one) !== (typeof given === "object")) return one ? 'needs {"one": ..., "other": ...}' : "is one text, not several";
  const forms = one ? [["one", given.one], ["other", given.other], ["many", given.many]] : [["", given]];
  for (const [form, text] of forms) {
    if (form === "many" && text === undefined) continue;
    if (!text) return `missing${form && ` for "${form}"`}`;
    // for exactly one thing a language may leave the number out, as English does
    const wanted = form === "one" ? valuesIn(one) : valuesIn(english);
    if (valuesIn(text) !== wanted && !(form === "one" && valuesIn(text) === valuesIn(english))) return `other {values} than the English: ${valuesIn(text) || "none"}`;
    if (tagsIn(text) !== tagsIn(english)) return "other tags than the English";
    if (linksIn(text) !== linksIn(english)) return "other links than the English";
  }
  return null;
}

const QUOTED = /["“«„]([^"”»“]+)["”»“]|<i>([^<]+)<\/i>/g;
const quotedIn = (text) => [...text.matchAll(QUOTED)].map(([, quoted, slanted]) => keyOf(quoted ?? slanted));

// The buttons and pages (“Leave me out this time”, <i>My data</i>) that a text quotes and its translation does not quote as
// they stand on the page: [label].
export const labelsMissing = (english, given, messages) => quotedIn(english).filter((label) => messages[label]
  && !quotedIn(given).some((quoted) => quoted === messages[label]));

// What is found outside the comments of a page.
const outside = (html, wanted) => sorted([...html.matchAll(new RegExp(`<!--.*?-->|(${wanted.source})`, "gs"))].filter(([, found]) => found));
const shape = (html) => ({
  tags: outside(html, /<\/?[a-z][a-z0-9]*/),
  values: outside(html, /\{\{\w+\}\}/),
  links: sorted(html.matchAll(/(?:href|src)="[^"]*"/g)),
  numbers: outside(html, /\bart\. \d+(?:\(\d+\))*(?:\([a-z]\))?/),
});

export const checksumOf = (text) => createHash("sha256").update(text).digest("hex");
const MARK = /Translated from legal\/\S+ with the SHA-256 (\S+)/;

// Everything that is wrong with a language: [sentence]. Empty when it can be offered.
export function problemsIn(language, texts = allTexts()) {
  const messages = messagesOf(language);
  const problems = [];
  for (const [key, text] of texts) {
    const problem = problemOf(text, key, messages[key]);
    if (problem) problems.push(`lang/${language}.json: "${key}" (${text.where[0]}): ${problem}`);
    else {
      for (const label of labelsMissing(key, Object.values(Object(messages[key])).join(typeof messages[key] === "string" ? "" : " "), messages)) {
        problems.push(`lang/${language}.json: "${key}": quotes “${label}” otherwise than the page names it (${messages[label]})`);
      }
    }
  }
  for (const key of Object.keys(messages)) if (!texts.has(key)) problems.push(`lang/${language}.json: "${key}" is not used any more`);
  for (const name of LEGAL_PAGES) {
    const path = `legal/${language}/${name}`;
    if (!hasPage(language, name)) {
      problems.push(`${path}: missing`);
      continue;
    }
    const [source, page] = [pageOf("en", name), pageOf(language, name)];
    if (MARK.exec(page)?.[1] !== checksumOf(source)) problems.push(`${path}: the English page has changed since (npm run texts -- ${language} --checked ${name})`);
    // a translated page lies one folder deeper, and the legal pages beside it
    const [wanted, found] = [shape(source.replace(/((?:href|src)=")(?=[\w-]+\.(?:css|js)")/g, "$1../")), shape(page)];
    for (const what of Object.keys(wanted)) if (wanted[what] !== found[what]) problems.push(`${path}: other ${what} than the English page`);
    if (!page.includes(`<html lang="${LANGUAGES[language].tag}">`)) problems.push(`${path}: the lang of <html> is not ${LANGUAGES[language].tag}`);
    for (const label of labelsMissing(source, page, messages)) problems.push(`${path}: quotes “${label}” otherwise than the site names it (${messages[label]})`);
  }
  return problems;
}

// lang/<language>.json with every text in the order of the files: what is translated stays, what is missing is empty.
export function completed(language, texts = allTexts()) {
  const messages = messagesOf(language);
  return Object.fromEntries([...texts].map(([key, { one }]) => [key, messages[key] || (one ? { one: "", other: "" } : "")]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [language, option, page] = process.argv.slice(2);
  if (!Object.hasOwn(LANGUAGES, language || "") || language === "en" || ![undefined, "--write", "--checked"].includes(option)
    || (option === "--checked" && !LEGAL_PAGES.includes(page))) {
    console.error("usage: npm run texts -- <language> [--write | --checked <page>.html]");
    process.exit(1);
  }
  if (option === "--write") {
    const texts = allTexts();
    for (const [key, old] of Object.entries(messagesOf(language))) if (!texts.has(key) && old) console.log("taken out:", JSON.stringify({ [key]: old }, null, 2));
    writeFileSync(new URL(`./${language}.json`, import.meta.url), `${JSON.stringify(completed(language), null, 2)}\n`);
  } else if (option === "--checked") {
    const file = new URL(`../legal/${language}/${page}`, import.meta.url);
    const text = readFileSync(file, "utf8");
    if (!MARK.test(text)) throw new Error(`legal/${language}/${page} has no line "Translated from legal/${page} with the SHA-256 ..."`);
    writeFileSync(file, text.replace(MARK, `Translated from legal/${page} with the SHA-256 ${checksumOf(pageOf("en", page))}`));
  }
  const problems = problemsIn(language);
  console.log(problems.length ? problems.join("\n") : `Nothing is missing in ${LANGUAGES[language].name}.`);
  console.log(`${allTexts().size} texts and ${LEGAL_PAGES.length} pages; ${problems.length} problems.`);
}
