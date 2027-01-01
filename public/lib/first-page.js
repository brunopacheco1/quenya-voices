// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Which page opens first after the sign-in, and the marks in the address that open one (app.js).

// The pages our e-mails link to. The address keeps the mark while such a page is open, so a reload, or signing in
// again after the sign-in has expired, comes back to it. "Sign out" takes it away.
export const LINKS = { account: "#my-data", "next-training": "#next-training", "model-test": "#model-test" };

// The page that the mark in the address names, or undefined.
export const linkedPage = (hash) => Object.keys(LINKS).find((page) => LINKS[page] === hash);

// The page to open. A link in our e-mails goes straight to what it names. Without one, a model test that waits for an
// answer comes first, also before new terms: step 2 needs none. waiting(): whether there is one; it is not asked when
// there is a link, so that My data opens also when the site cannot say.
export async function firstPage(hash, { waiting, needsConsent }) {
  return linkedPage(hash) || (await waiting() ? "model-test" : needsConsent ? "consent" : "home");
}
