// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The language of the page that is open: which one to start with, and index.html in it (i18n.js has the texts).
//
// Which one: for whoever is signed in, the language kept with their account (app.js). Before that, the one chosen in this
// tab, or named in the address (?lang=pt, as on the links from the legal pages and in the invitation text); else the
// first of the browser's languages that is offered; else English. The choice is kept for this tab only (sessionStorage),
// so that a reload, and the page after "Sign out" or "Delete my account", stay in it.

import { LANGUAGES, firstOffered, keyOf, t, use } from "./i18n.js";

const fileOf = async (name) => {
  const response = await fetch(new URL(`../lang/${name}.json`, import.meta.url));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

// The texts of a language, for translator() in i18n.js.
export const messagesIn = async (language) => (language === "en" ? {} : fileOf(language));

// The languages that are offered, English first, or null when the list cannot be had: the site then works in English.
export const offeredLanguages = () => fileOf("index").then(({ offered }) => offered.filter((one) => Object.hasOwn(LANGUAGES, one)), () => null);

const inTab = (action) => {
  try {
    return action(window.sessionStorage);
  } catch {
    return null; // the browser refuses storage: the choice then lasts until the page is left
  }
};

// What this tab keeps: "pt", or "pt,chosen" once the person has picked it before signing in, which then counts more than
// the language kept with their account.
const kept = () => (inTab((storage) => storage.getItem("language")) || "").split(",");
export const isChosen = () => kept()[0] === t.language && kept()[1] === "chosen";

// The language to start with, before anyone is known to be signed in.
export function languageToStart(offered) {
  const asked = new URLSearchParams(location.search).get("lang");
  return [asked, kept()[0]].find((one) => offered.includes(one)) || firstOffered(navigator.languages, offered);
}

// Puts the page into this language. chosen: the person has just picked it, before signing in. If its texts cannot be had,
// the page stays as it is, and this says so: false.
export async function showIn(language, { chosen = kept()[0] === language && kept()[1] === "chosen" } = {}) {
  let messages;
  try {
    messages = await messagesIn(language);
  } catch {
    return false;
  }
  use(language, messages);
  inTab((storage) => storage.setItem("language", chosen ? `${language},chosen` : language));
  translatePage();
  return true;
}

const ATTRIBUTES = { tTitle: "title", tLabel: "aria-label", tPlaceholder: "placeholder" };
const keys = new WeakMap(); // element -> {name: its English text}, so that the language can change again

// Translates what stands in index.html: the inside of each element with data-t, and the attributes named by data-t-title,
// data-t-label and data-t-placeholder. The translations are files of this site, like the page itself, and
// test/languages.test.js checks that their tags are those of the English text: so they may hold HTML.
export function translatePage() {
  document.documentElement.lang = t.tag;
  for (const node of document.querySelectorAll("[data-t], [data-t-title], [data-t-label], [data-t-placeholder]")) {
    if (!keys.has(node)) keys.set(node, {});
    const english = keys.get(node);
    if ("t" in node.dataset) {
      english.html ??= keyOf(node.innerHTML);
      node.innerHTML = t.of(english.html);
    }
    for (const [mark, attribute] of Object.entries(ATTRIBUTES)) {
      if (!(mark in node.dataset)) continue;
      english[attribute] ??= keyOf(node.getAttribute(attribute));
      node.setAttribute(attribute, t.of(english[attribute]));
    }
  }
  // the legal pages in this language
  for (const link of document.querySelectorAll('a[href$=".html"]')) link.setAttribute("href", t.page(link.getAttribute("href").split("/").at(-1)));
}
