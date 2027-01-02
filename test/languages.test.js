// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The languages of the site (public/lib/i18n.js, lang/README.md). A language that is switched on in site.json must be whole:
// every text and every legal page, made from the English as it is now. One that is not switched on yet may have gaps:
// "npm run texts -- <language>" lists them.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { LANGUAGES, errorOf, fill, firstOffered, msg, translator } from "../public/lib/i18n.js";
import { labelsMissing, problemsIn, textsOfPage, textsOfScript } from "../lang/texts.js";
import { OFFERED } from "../src/languages.js";
import site from "../site.json" with { type: "json" };

test("every language that is switched on is whole", () => {
  assert.ok(site.languages.includes("en"), "English is always there");
  for (const language of site.languages) {
    assert.ok(Object.hasOwn(LANGUAGES, language), language);
    if (language !== "en") assert.deepEqual(problemsIn(language), [], LANGUAGES[language].name);
  }
});

test("the English of each text is found where it stands, also when it is written in parts", () => {
  const found = textsOfScript('const a = t("One " + "whole\\u00a0text with {x}.", { x });\n// t("not this")\nb(t.n("{count} line",\n  "{count} lines", n), msg(\'say "no"\'));', "x.js");
  assert.deepEqual(found, [{ key: "One whole\u00a0text with {x}.", where: "x.js:1" }, { key: "{count} lines", one: "{count} line", where: "x.js:3" },
    { key: 'say "no"', where: "x.js:4" }]);
  // the same text in single quotes, whatever is escaped in it
  const [single] = textsOfScript(String.raw`t('It\'s \"so\" \\ "so"\u00a0too')`, "x.js");
  assert.equal(single.key, 'It\'s "so" \\ "so"\u00a0too');
  assert.throws(() => textsOfScript("t(name)", "x.js"), /x\.js:1/);
  assert.throws(() => textsOfScript('t("a" + name)', "x.js"), /x\.js:1/);
  assert.deepEqual(textsOfPage('<p data-t>Two\n   <b>bold</b> <a href="terms.html">links</a></p><input data-t-label aria-label="Name">', "x.html").map(({ key }) => key),
    ['Two <b>bold</b> <a href="terms.html">links</a>', "Name"]);
});

test("texts, values, plurals, dates and numbers in a language, and English for what is missing", () => {
  const t = translator("pt", { "Read {name}.": "Leia {name}.", "{count} lines": { one: "{count} linha", other: "{count} linhas" } });
  assert.equal(t("Read {name}.", { name: "$& {x}" }), "Leia $& {x}.");
  assert.equal(t("Not there."), "Not there.");
  assert.deepEqual([0, 1, 2].map((count) => t.n("{count} line", "{count} lines", count)), ["0 linha", "1 linha", "2 linhas"], "0 is one in Brazilian Portuguese");
  assert.deepEqual([0, 1, 2].map((count) => translator().n("{count} line", "{count} lines", count)), ["0 lines", "1 line", "2 lines"]);
  assert.equal(t.day("2027-01-01T12:00:00Z"), "1º de janeiro de 2027");
  assert.equal(t.day("2027-01-11T12:00:00Z"), "11 de janeiro de 2027");
  assert.equal(translator("fr").day("2027-01-01T12:00:00Z"), "1er janvier 2027");
  assert.equal(translator("de").day("2027-01-01T12:00:00Z"), "1. Januar 2027");
  assert.equal(translator().when("2026-12-08T14:05:00.000Z"), "8 December 2026 at 14:05 UTC");
  assert.equal(t.number(1234.56, 1), "1234,6");
  assert.equal(t.page("terms.html"), "pt/terms.html");
  assert.equal(translator().page("terms.html"), "terms.html");
  assert.deepEqual([t.home("https://a.b"), t.home("https://a.b", "#my-data")], ["https://a.b/?lang=pt", "https://a.b/?lang=pt#my-data"]);
  assert.deepEqual([translator().home("https://a.b"), translator().home("https://a.b", "#my-data")], ["https://a.b", "https://a.b/#my-data"]);
  for (const word of ["constructor", "__proto__", "toString"]) assert.equal(t.of(word), word, "no text of ours");
});

test("a message of the server holds the English sentence, and what the page needs to translate it", () => {
  assert.deepEqual(errorOf(msg("Not found.")), { error: "Not found." });
  assert.deepEqual(errorOf(msg("At most {max}.", { max: 5 })), { error: "At most 5.", template: "At most {max}.", values: { max: 5 } });
  assert.equal(fill("{toString} {a}", { a: 0 }), "{toString} 0");
});

test("a visitor gets the first of their languages that is offered", () => {
  assert.equal(firstOffered(["pt-PT", "en"], ["en", "pt"]), "pt");
  assert.equal(firstOffered(["sv", "de-CH", "en"], ["en", "pt", "de"]), "de");
  assert.equal(firstOffered(["en-US", "pt"], ["en", "pt"]), "en");
  assert.equal(firstOffered(["sv"], ["en", "pt"]), "en");
  assert.equal(firstOffered(undefined, ["en"]), "en");
});

test("a button is quoted as it stands on the page", () => {
  const messages = { "My data": "Meus dados" };
  assert.deepEqual(labelsMissing('See "My data".', "Veja “Meus dados”.", messages), []);
  assert.deepEqual(labelsMissing("See <i>My data</i>.", "Veja <i>Dados</i>.", messages), ["My data"]);
});

test("build.py names and dates the languages as the page does", async () => {
  const build = await readFile(new URL("../build.py", import.meta.url), "utf8");
  for (const [language, { tag, name }] of Object.entries(LANGUAGES)) assert.ok(build.includes(`"${language}": ("${tag}", "${name}"`), language);
  for (const language of OFFERED) {
    const page = await readFile(new URL(`../public/${translator(language).page("privacy.html")}`, import.meta.url), "utf8").catch(() => null);
    if (page) assert.ok(page.includes(translator(language).day(`${site.last_updated}T00:00:00Z`)), language);
  }
});
