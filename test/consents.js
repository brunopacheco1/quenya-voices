// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// The consent forms of the tests: the one the page sends now, and the ones of earlier terms. The ids are written
// out here, not taken from src/consent.js, so that a test fails when one of them changes.

import site from "../site.json" with { type: "json" };

// Every box of step 1, ticked.
export const TICKED = { own_voice: true, train_and_test: true, terms: true };

// What the page in English sends to accept the terms (POST /api/consent). creditName: left out when there is none.
export const consentForm = (creditName) => ({
  ...(creditName === undefined ? {} : { credit_name: creditName }), accepted: { ...TICKED }, version: site.last_updated, language: "en",
});

// Every box of earlier terms, ticked. Those consents covered publishing too, so none of them counts as step 1.
export const EARLIER_TICKED = {
  "2026-12-19": { own_voice: true, training: true, terms: true, models: true },
  "2026-12-21": { own_voice: true, open_model: true, terms: true },
};
