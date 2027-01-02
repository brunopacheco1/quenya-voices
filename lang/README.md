<!--
SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)

SPDX-License-Identifier: CC-BY-4.0
-->

# The languages of the site

English is the main language. Its texts stand in the code and in `legal/`. Every other language has:

- `lang/<language>.json`: the texts of the pages, the e-mails and the consent. The key is the English text itself;
- `legal/<language>/`: the Privacy Notice, the Terms, the Cookie Policy and the Progress page;
- `lang/<language>.md`: its words and style, for whoever translates.

What is read aloud stays Quenya. The screens for reviewers and admins, and the e-mails to admins, are in English only.

## Adding or changing a text

1. Write the English where it is used: `t("Submit for review")`, or `data-t` on an element of `public/index.html`.
   `public/lib/i18n.js` has the other forms (values, plurals, messages of the server).
   Always a whole sentence with its values, `t("{done} of {total} lines recorded", { done, total })`, never pieces put
   together: other languages have another order.
2. `npm run texts -- pt --write` puts the new text into `lang/pt.json`, empty, and takes out what is no longer used.
   A changed English text is a new one. It prints the translations it takes out, to copy from.
3. Fill in the empty ones. A plural needs `"one"` and `"other"`. Keep the `{values}`, tags and links.
4. `npm run texts -- pt` lists what is still missing. Do the same for each language, then run `npm test`.

`npm run dev` shows every language that has a file here, also while it has gaps: a missing text is shown in English.
`npm test` refuses gaps only in the languages that are switched on.

## Changing a legal page

Change `legal/<page>.html` and the same place in each `legal/<language>/<page>.html`. Then note that they fit again:
`npm run texts -- pt --checked <page>.html`. The date and the record of the texts: see CONTRIBUTING.md.

There is one date for all languages (`last_updated` in `site.json`):

- a translation said something else than the English: set a new date, so that everyone accepts again;
- a spelling mistake or a clumsy sentence: keep the date, and record the texts on purpose
  (`RECORD_LEGAL=1 node --test test/legal.test.js`).

`npm test` fails until one of the two is done, for the legal pages and the consent of every language that is switched on.

## Switching a language on

People agree to these texts, so a person who speaks the language reads all of it first. Then add it to `languages` in
`site.json`. A language is on as a whole, with its legal pages and e-mails, or not at all.

## A new language

Add it to `LANGUAGES` in `public/lib/i18n.js` and in `build.py`, and its folder to `.gitignore`. Run
`npm run texts -- <language> --write`, translate the file, and copy and translate the four pages of `legal/`. Each page
starts with the line `Translated from legal/<page> with the SHA-256 ...`, as those in `legal/pt/`:
`npm run texts -- <language> --checked <page>.html` puts in the number. Keep references such as art. 6(1)(f) exactly as in
the English.
