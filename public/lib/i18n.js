// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The languages of the site, for the page and the server. English is the main language: the English text stands in the
// code, and is the key under which lang/<language>.json holds its translation. When the English changes, so does its
// key, and the old translation no longer fits: npm test then says what is missing. lang/README.md explains how to add
// or change a text.
//
//   t("Submit for review")                                          a text
//   t("{done} of {total} lines recorded", { done, total })          with values: always a whole sentence, never pieces
//   t.n("{count} line", "{count} lines", count)                     one or more; the key is the second text
//   t.of(text)                                                      a text that stands elsewhere, marked there with msg()
//   msg("Not recorded yet."), msg("At most {max}.", { max })        marks a text that is translated later: a message of
//                                                                   the server, which the page translates
//
// What is read aloud is always Quenya, and never translated. The screens for reviewers and admins, and the e-mails to
// admins, are in English only.

// tag: for dates, numbers, plurals and the lang attribute. name: in the language itself. first: how a date writes the first
// day of a month, where the language has its own form for it. build.py has the same list for the legal pages.
export const LANGUAGES = {
  en: { tag: "en-GB", name: "English" },
  pt: { tag: "pt-BR", name: "Português (Brasil)", first: "1º" },
  fr: { tag: "fr", name: "Français", first: "1er" },
  de: { tag: "de", name: "Deutsch" },
};

// The text with its values filled in. A name without a value stays as it is, so that the mistake shows.
export const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(values, name) ? String(values[name]) : whole));

// A text of the server with its values, which the page translates (errorOf).
export const msg = (text, values) => (values ? { text, values } : text);

// What goes into an answer of the server for such a text: the English sentence, and what the page needs to translate it.
export const errorOf = (message) => (typeof message === "string" ? { error: message }
  : { error: fill(message.text, message.values), template: message.text, values: message.values });

// The function that gives the texts in one language. messages: what lang/<language>.json holds. What is missing there is
// given in English; for a language that is offered nothing is missing (test/languages.test.js).
export function translator(language = "en", messages = {}) {
  const { tag, first } = LANGUAGES[language];
  const plurals = new Intl.PluralRules(tag);
  const format = (options) => {
    const made = new Intl.DateTimeFormat(tag, options);
    return (time) => made.formatToParts(new Date(time))
      .map(({ type, value }) => (type === "day" && value === "1" && first ? first : value)).join("");
  };
  const own = (english) => (Object.hasOwn(messages, english) ? messages[english] : undefined);
  const t = (english, values) => fill(own(english) || english, values);
  t.of = t;
  t.n = (one, other, count, values = {}) => {
    const forms = own(other) || (plurals.select(count) === "one" ? { one } : { other });
    return fill(forms[plurals.select(count)] || forms.other || other, { count, ...values });
  };
  // "8 December 2026", in the reader's own time zone
  t.date = format({ day: "numeric", month: "long", year: "numeric" });
  t.dateAndTime = format({ dateStyle: "long", timeStyle: "short" });
  // the same in UTC, for the e-mails
  t.day = format({ day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  t.month = format({ month: "long", year: "numeric", timeZone: "UTC" });
  t.when = (time) => t("{day} at {time} UTC", { day: t.day(time), time: new Date(time).toISOString().slice(11, 16) });
  t.number = (value, digits = 0) => new Intl.NumberFormat(tag, {
    minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false,
  }).format(Number(value.toFixed(digits))); // rounds as toFixed does
  // the address of a page like "privacy.html" in this language, seen from the start page
  t.page = (name) => (language === "en" ? name : `${language}/${name}`);
  // the address of the start page for an e-mail, with the mark of a page ("#my-data"), which opens in this language
  t.home = (origin, mark = "") => (language === "en" ? `${origin}${mark && "/"}${mark}` : `${origin}/?lang=${language}${mark}`);
  t.language = language;
  t.tag = tag;
  return t;
}

// ---- The language of the page that is open ----

let current = translator();

// The functions of translator, always in the language that is in use now.
export const t = Object.assign((english, values) => current(english, values), Object.fromEntries(
  ["of", "n", "date", "dateAndTime", "day", "month", "when", "number", "page"].map((name) => [name, (...args) => current[name](...args)]),
));
Object.defineProperties(t, { language: { get: () => current.language }, tag: { get: () => current.tag } });

// For the screens that are in English only.
export const english = translator();

export const use = (language, messages) => { current = translator(language, messages); };

// The first language that is offered of those a visitor prefers (navigator.languages: "pt-PT", "en"), or English.
export const firstOffered = (preferred, offered) => (preferred || []).map((tag) => String(tag).toLowerCase().split("-")[0])
  .find((language) => offered.includes(language)) || "en";

// How a text of a page is written as a key: on one line.
export const keyOf = (html) => html.replace(/\s+/g, " ").trim();
