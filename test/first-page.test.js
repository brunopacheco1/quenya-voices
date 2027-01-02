// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// What somebody sees first after the sign-in, and the menu. The pages themselves need a browser.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { LINKS, firstPage } from "../public/lib/first-page.js";
import { messagesOf, textsOfPage } from "../lang/texts.js";
import { LANGUAGES } from "../public/lib/i18n.js";
import { menuLabel } from "../public/model-test.js";

const read = (path) => readFile(new URL(`../public/${path}`, import.meta.url), "utf8");

test("the first page: what a link names, then a model test that waits, then the terms, then the recordings", async () => {
  const first = (hash, waits, needsConsent) => firstPage(hash, { waiting: async () => waits, needsConsent });
  for (const needsConsent of [true, false]) {
    for (const hash of ["", "#", "#my-dat", "#deleted"]) {
      assert.equal(await first(hash, true, needsConsent), "model-test", "also before new terms");
      assert.equal(await first(hash, false, needsConsent), needsConsent ? "consent" : "home");
    }
    for (const [page, hash] of Object.entries(LINKS)) {
      assert.equal(await firstPage(hash, { waiting: () => assert.fail("a link does not wait for the model tests"), needsConsent }), page);
    }
  }
  assert.match(await read("app.js"), /firstPage\(location\.hash, \{ waiting: \(\) => app\.pages\.comesFirst\(\), needsConsent: app\.needsConsent \}\)/);
});

test("no name in the class of the page stands for two things: the later one would hide the other", async () => {
  const app = await read("app.js");
  const names = [...app.slice(app.indexOf("class App {"), app.indexOf("// ---- sign-in ----")).matchAll(/^ {2}(?:async |get )?([a-zA-Z]+)\(.*?\) \{/gm)].map(([, name]) => name);
  assert.ok(names.length > 30);
  assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
});

test("signing out takes the mark out of the address, so that the next sign-in starts at the first page", async () => {
  const [, signOut] = /\$\("nav-signout"\)\.onclick = ([^]*?)\n {4}\};/.exec(await read("app.js"));
  assert.match(signOut, /history\.replaceState\(null, "", location\.pathname\);\s*location\.reload\(\);$/);
});

test("the menu: the order is fixed, with the model test first, and it says in words that an answer is needed", async () => {
  const [nav] = /<nav id="nav"[^]*?<\/nav>/.exec(await read("index.html"));
  assert.deepEqual([...nav.matchAll(/<button id="nav-([a-z-]+)"[^>]*>([^<]+)</g)].map(([, id, label]) => [id, label]), [
    ["model-test", "Model test"], ["home", "Your recordings"], ["next-training", "Next training"], ["account", "My data"],
    ["invites", "Invitations"], ["signout", "Sign out"]]);
  assert.deepEqual([menuLabel(true), menuLabel(false)], ["Model test (answer needed)", "Model test"]);
  assert.match(await read("model-test.js"), /\$\("nav-model-test"\)\.textContent = menuLabel\(waiting\.length > 0\);/);
});

test("the word to type before the account is deleted is the one its label names, and the English word always works", async () => {
  const label = textsOfPage(await read("index.html"), "index.html").find(({ key }) => key.startsWith("Type <b>"));
  assert.equal(label.key, "Type <b>delete</b> to confirm");
  for (const language of Object.keys(LANGUAGES)) {
    const { [label.key]: translated, delete: word } = messagesOf(language);
    if (translated && word) assert.ok(translated.includes(`<b>${word}</b>`), language);
  }
  const app = await read("app.js");
  assert.ok(app.includes('[t("delete").toLowerCase(), "delete"].includes(typed)'));
  assert.ok(app.includes('JSON.stringify({ confirm: "delete" })'));
});

test("the screens for reviewers and admins are in English: marked so, and without texts to translate", async () => {
  const html = await read("index.html");
  for (const [id, tag] of [["invites", "section"], ["reviewer-home", "div"], ["review", "section"]]) {
    const start = html.indexOf(`<${tag} id="${id}" lang="en" hidden>`);
    assert.ok(start > 0, id);
    const end = html.indexOf(`\n${" ".repeat(start - html.lastIndexOf("\n", start) - 1)}</${tag}>`, start);
    assert.ok(end > start, id);
    assert.doesNotMatch(html.slice(start, end), /data-t/, id);
  }
});

test("a check code that is also the name of something built in is shown as it is", async () => {
  const app = await read("app.js");
  assert.match(app, /Object\.hasOwn\(CHECK_NAMES, code\)/);
});

test("the page sends the language of what it showed: the terms, the sign-in and the choice of a language", async () => {
  const app = await read("app.js");
  assert.match(app, /const \{ version, language, wording_id: wordingId, intro, statements \} = this\.me\.terms;/);
  assert.match(app, /JSON\.stringify\(\{ credit_name: [^}]*, accepted, version, language, wording_id: wordingId \}\)/);
  assert.match(app, /post\("\/api\/auth\/start", \{ email, language: t\.language \}\)/);
  assert.match(app, /language: t\.language, chosen: isChosen\(\) \}/);
});
