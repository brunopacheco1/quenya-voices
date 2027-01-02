<!--
SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)

SPDX-License-Identifier: CC-BY-4.0
-->

# Contributing to Quenya Voices

Thank you for wanting to help! The project is coordinated by Bruno Pacheco
([@brunopacheco1](https://github.com/brunopacheco1)), who approves every merge.

## Ways to help

- **Record your voice.** Send the e-mail address you want to sign in with to <privacy@pacheco.lu>. The
  [Volunteer voices](https://github.com/brunopacheco1/quenya-voices/issues/7) issue says what recording involves.
  You first agree to training and testing; a model that learned from your recordings is published only if you, and
  everyone else in it, say yes to that exact model. Never post your e-mail address there: it is public.
- **Report a problem** with the site: open an issue saying what you did, what you expected, and your browser
  and microphone. Never paste recordings, e-mail addresses or other personal data into an issue.
- **Improve the code or the texts** with a pull request.
- **Improve a translation**, or offer a new language: [lang/README.md](lang/README.md) explains how.

## Pull requests

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Keep each pull request to one change, and describe what a volunteer or reviewer will see differently.
3. Run the tests (`npm test`) and the [REUSE](https://reuse.software/) check (`reuse lint`) before you push.
4. Give every new file an SPDX header with its copyright and licence: Apache-2.0 for code, CC-BY-4.0 for
   documentation and page texts. Files that cannot carry a header are listed in [REUSE.toml](REUSE.toml).
5. Never commit secrets (keys, passwords, your `.env`), recordings or personal data. Tests use made-up
   addresses on `example.org`.

### Privacy and legal texts

The site collects voices and e-mail addresses, so it must keep its promises under the GDPR. A change that
affects what is collected, who sees it, how long it is kept or how it is used must update the Privacy Notice,
Cookie Policy, Terms or consent statements (`legal/`, `src/consent.js`) in the same pull request. Then:

1. Set `last_updated` in `site.json` to the day of the release, so that volunteers accept the new version.
2. If it changes what recordings are used for, also set `consent_minimum_version` to that day: recordings of people who
   have not accepted the new version are then left out of training.
3. Change the same place in every translation ([lang/README.md](lang/README.md)).
4. When every text is final, record it: `RECORD_LEGAL=1 node --test test/legal.test.js`.
5. Say so clearly in the pull request description.

The e-mails in `src/consent.js` and the README must say the same as those pages. Consent to training and testing
(step 1) is never a yes to publishing a model (step 2).

### Security

Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) explains, never in an issue or pull request.
Changes to sign-in, storage, encryption or `deploy/` get an extra careful review.

## Code of Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Licence of contributions

By contributing, you agree that your code is released under the Apache License 2.0 and your documentation and
texts under CC BY 4.0, as stated in their SPDX headers.
