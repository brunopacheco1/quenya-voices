<!--
SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)

SPDX-License-Identifier: CC-BY-4.0
-->

# Quenya Voices

A website where invited volunteers record their voice reading Quenya, Tolkien's High-elven, in the browser,
with nothing to install. The recordings train open Quenya text-to-speech voices in
[Quenya-TTS](https://github.com/brunopacheco1/Quenya-TTS).

It runs on Gcore, in Luxembourg: a small Node.js server behind Caddy serves the page and its API, and Gcore's
object storage keeps the recordings, encrypted by the server before they are stored. A second bucket, with
another provider, holds a copy of those encrypted objects.

## Want to record?

Recording is by invitation. Say hello in the [Volunteer voices](https://github.com/brunopacheco1/quenya-voices/issues/7) issue.

## Related project

- [Quenya-TTS](https://github.com/brunopacheco1/Quenya-TTS): the recording script, the pronunciation rules
  (`quenya_g2p`) and the training code. It downloads the accepted recordings with `python -m quenya_tts.volunteers`.

## The recording site

### What it does

- **Sign-in by invitation.** Only invited e-mail addresses get in, with a one-time code the site e-mails them.
  Admins invite people on the site's *Invitations* page; removing an invitation signs that person out. An
  invitation whose owner never accepts the terms is removed after `unused_invitation_months` (6, in `site.json`).
  A sign-in lasts 30 days, and 1 day for reviewers and admins. Before signing in, a visitor can ask for 10 codes
  and try 20 codes an hour; the site counts that per network address, in memory only (`src/limit.js`).
- **Consent first.** Recordings are used only to train open voices and are never published; volunteers can
  download their own and publish them themselves. Before recording, volunteers confirm they are 18 or older, that a
  trained model may still sound somewhat like them, and accept the
  [Terms](legal/terms.html) and [Privacy Notice](legal/privacy.html). When those pages change, everyone accepts
  again before recording. Each time, the site e-mails the volunteer a receipt: what they agreed to and when, a
  link to *My data* to withdraw, and their other rights. Deleting the account e-mails a second receipt: what was
  deleted and what is still kept.
- **Microphone check** at each visit. Three seconds of silence and one sentence measure the room noise and the
  voice level. The check also notices a Bluetooth-like microphone that cuts high sounds, and a browser that still
  applies noise suppression. The check stays in the browser: its results are not sent or stored.
- **Recordings.** One session of the script (100 lines) is one recording. Volunteers record line by line (Space
  to record and stop), or pick lines from a summary of all lines. Every take is checked as soon as it stops. A
  take that is empty, clipped or almost silent is refused. Noise, a cut-off start or end, long pauses, and a length
  that does not fit the text are kept, flagged, and shown. Each take is uploaded as an uncompressed 48 kHz WAV,
  recorded with echo cancellation, noise suppression and automatic gain switched off. Volunteers can play every
  take back, redo it, stop, and go on later. Under each line there is a pronunciation hint in IPA from
  Quenya-TTS's `quenya_g2p`, and *Listen* plays a computer reading if one was uploaded. A draft nobody recorded
  in for `unused_draft_months` (12, in `site.json`) is deleted.
- **Submissions.** A recording can be submitted complete or not; the page warns about missing lines. A submitted
  recording is locked. Recording the same session again starts a new, separate submission.
- **Review.** Reviewers (the `REVIEWERS` e-mails) see a queue of submissions. They accept a recording, or send
  named lines back with a reason and a short note on what to change. Only those lines open again for the
  volunteer; every other line is accepted and locked. Reviewers reach a recording only while it waits for
  review. Volunteers never see each other's recordings, and do not see who reviewed theirs.
- **Transparency.** Each volunteer sees their accepted, waiting and draft minutes. The public
  [progress page](legal/stats.html) shows the total accepted minutes against the training minimum, and the earliest
  first-training date.
- **GDPR self-service** under *My data*: download everything as JSON, download all recordings as a ZIP, correct
  the credited name, and delete the account. Deleting removes everything from the storage and ends the
  invitation. It also leaves a marker without the e-mail address, so that Quenya-TTS's `quenya_tts.volunteers download` deletes
  local copies too. If recordings of that volunteer had been accepted, the marker keeps what they had agreed to
  and when, as the proof of consent for models already trained.

Training rules, as promised on the site: recordings are used only if a reviewer accepted them. Training waits
until all accepted speech together reaches `minimum_training_minutes` (60 by default, in `site.json`). The first
training then waits `training_wait_days` more (30). `python -m quenya_tts.volunteers download --for-training`
refuses to run before then.

### What it costs

Prices from Gcore's pricing pages on 2026-10-18; check them again before relying on them.

| Part | Price | Here |
|---|---|---|
| Virtual machine (1 vCPU, 2 GB, Luxembourg) | about €2–5 a month with its disk and IP | runs the site |
| Object storage, S3 Standard Luxembourg-2 | €0.04 per GB a month, €0.03 per 10,000 requests, €0.02 per GB downloaded | 48 kHz 16-bit mono WAV is about 345 MB per hour of speech: 30 hours cost about €0.40 a month |
| Sign-in codes and receipts (consent, deletion) | Brevo free plan: 300 e-mails a day, €0 | a few e-mails per volunteer |
| Second copy of the storage, S3 Fast Sines-2 | see Gcore's pricing page: S3 Fast has its own price | the same amount of data as the object storage |

### Setting it up (once)

You need a Gcore account, a Brevo account (free) to send the sign-in codes and receipts, and a domain name (for example
`voices.pacheco.lu`).

1. **Storage**: in Gcore, *Cloud → Object Storage → Create storage*, type S3, location **Luxembourg-2**. Create a
   bucket `quenya-recordings` in it, keep it private, and note the access key and secret key. Leave object
   versioning off: what a volunteer erases must really be gone, and no old copy of an object may come back.

   **Second copy**: create a second storage the same way, location **Sines-2** (Portugal; Gcore's other S3
   locations in the European Union are all *S3 Fast*, in Sines), with a bucket `quenya-recordings-copy` in it,
   private and without versioning. Note its own access key and secret key for step 6: the site never gets
   them. `site.json` names who holds the copy and where (`backup_provider`), because the Privacy Notice tells
   volunteers: change it there if the copy ever moves.
2. **Machine**: *Cloud → Virtual Instances → Create*, region **Luxembourg**, Ubuntu 24.04, the smallest shared
   flavor (1 vCPU, 2 GB), a public IP, and your SSH key. In its security group, allow ports 80 and 443 from
   everywhere, and 22 from your own address only.
3. **DNS**: an `A` record from the site's address to the machine's IP (for `pacheco.lu`, at its DNS provider).
4. **E-mail**: in Brevo, *Settings → Senders & IP → Domains*, add `pacheco.lu` and create the
   DNS records Brevo shows (a Brevo code, DKIM and DMARC), copying the values from Brevo. Then add the sender
   (for example `noreply@pacheco.lu`), and in *Settings → SMTP & API* create an SMTP key: the login shown there
   and that key go in `SMTP_USER` and `SMTP_PASSWORD` in step 6. Sign Brevo's data processing agreement if your
   account asks for it. Then, in *Settings → Transactional emails → Retention rules*, keep the logs of all
   senders for **1 month** (the shortest Brevo offers) and choose **Never store previews**: without a rule,
   Brevo keeps the list of everyone the site e-mailed for ever, also after they deleted their account. The
   Privacy Notice promises one month.
5. **Install**: on the machine,

   ```
   curl -fsSLO https://raw.githubusercontent.com/brunopacheco1/quenya-voices/v1.0.0/deploy/setup.sh
   sudo bash setup.sh voices.pacheco.lu v1.0.0
   ```

   with the release tag to deploy in place of `v1.0.0`. It installs Node.js, Caddy (from Caddy's own package
   repository) and the site, and starts them. Caddy gets the HTTPS certificate by itself.
6. **Settings**: fill in `/etc/quenya-voices.env` (`sudo nano /etc/quenya-voices.env`; the template explains
   each line), then `sudo systemctl restart quenya-voices`. Fill in `/etc/quenya-voices-mirror.env` with the
   second bucket, then try it: `sudo systemctl start quenya-voices-mirror` and
   `journalctl -u quenya-voices-mirror -n 5` must show a line starting with `second copy:`. Make the encryption key with
   `openssl rand -base64 32` and keep a copy in your password manager: without it nobody can read the recordings,
   not even for training.
7. **Legal details**: fill in `site.json`, especially `contact_email` and `backup_provider` (the deploy stops
   without them), and check the texts in `legal/`. They are a careful draft, not legal advice.

Updating later: `sudo bash /opt/quenya-voices/deploy/setup.sh voices.pacheco.lu v1.2.0` deploys that release
tag and restarts the site; the settings stay. The tag is required: only what you released goes live, not whatever
was merged last. Logs: `journalctl -u quenya-voices`.

Security fixes: Ubuntu's and Caddy's install by themselves every day (`unattended-upgrades`). Node.js and the
npm packages change only with a release. The Node.js version is named in `deploy/node.Dockerfile` (the site does
not run in Docker; that file is how Dependabot can follow Node.js). Every week Dependabot opens pull requests for
new releases of Node.js, of the npm packages and of the workflow actions; the tests run on exactly that Node.js
version. Merge them, release, and deploy: `deploy/install-node.sh` then installs that version, and only a
download that the Node.js release keys signed. So a security fix reaches the server only after those three
steps: do not let a Dependabot pull request for Node.js wait. Before the major version reaches its end of life
(https://nodejs.org/en/about/previous-releases), change it in `deploy/node.Dockerfile` yourself, and the
versions in `.github/workflows/test.yml` (its jobs are named after them, so the checks that `main` requires
change too) and `package.json` if needed.

Protect what gets deployed: on GitHub, give `main` a ruleset (no force pushes or deletions, changes only through
pull requests whose tests pass) and protect the `v*` tags the same way, so that a release cannot be moved.

The machine keeps no data of its own (everything is in the object storage), so it needs no backups: a new machine
with the same settings is the same site. Unused invitations and old drafts (see above) and expired sign-in
codes and sessions are deleted every day.

#### The second copy

Every night `mirror.js` brings the second bucket up to date (`quenya-voices-mirror.timer`; `src/mirror.js` says
exactly how). It copies the objects as they are stored, encrypted, and never has `STORAGE_KEY`.

- What a volunteer who deleted their account had leaves the copy at the next run: within a day.
- Anything else that disappears from the storage (a deleted draft) stays in the copy for `backup_keep_days` (7,
  in `site.json`) and is then deleted there too. Those days are the time you have to notice a fault.
- If the storage is suddenly empty, the run stops and changes nothing.
- If a run fails, or many objects disappear at once, the admins get an e-mail. Nobody is told if the machine
  itself is off: look at `systemctl list-timers quenya-voices-mirror.timer` now and then.

To see what a run would do, without changing anything:

```
cd /opt/quenya-voices
sudo node --env-file=/etc/quenya-voices.env --env-file=/etc/quenya-voices-mirror.env mirror.js check
```

**Bringing the storage back** after a loss: create the bucket again if it is gone, with the same settings, then

```
sudo systemctl stop quenya-voices-mirror.timer
sudo node --env-file=/etc/quenya-voices.env --env-file=/etc/quenya-voices-mirror.env mirror.js restore --check
sudo node --env-file=/etc/quenya-voices.env --env-file=/etc/quenya-voices-mirror.env mirror.js restore
sudo systemctl restart quenya-voices && sudo systemctl start quenya-voices-mirror.timer
```

It copies back what the copy has and the storage lacks, and overwrites nothing. If only part was lost, add
`--lost-at 2026-12-07T10:00:00Z` (when it happened): what volunteers had deleted before then is left out.
Everyone signs in again afterwards (sign-ins are not copied). Try a restore once, into an empty test bucket,
before you need it.

What the copy cannot do:

- It is as old as its last run: what was recorded since is lost, and an account deleted since comes back with
  a restore. Volunteers who asked for erasure by e-mail in those hours must be erased again (`admin.js erase`);
  one who used *Delete my account* in those hours cannot be known.
- An object overwritten with something wrong is copied like any change: there are no old versions, on purpose.
- It does not replace the copy of `STORAGE_KEY` in your password manager: without that key the storage and its
  copy are both unreadable.
- It is with the same provider, in another country: it covers a fault, a mistake or a break-in on the storage,
  not the loss of the Gcore account itself. That was judged unlikely; only a copy with another provider would
  cover it (another endpoint in `/etc/quenya-voices-mirror.env`, another name in `site.json`).
- Someone who becomes root on the machine can read the keys of both.

Caddy keeps no list of requests, and its own errors about a request (which would name the visitor's address)
are kept out of its log too (`deploy/Caddyfile`): look for problems in `journalctl -u quenya-voices`.

### Running it

- **Invite**: *Invitations* on the site (admins), then send the invitation text it shows. The site itself
  only sends sign-in codes and the receipts of consent and of deletion.
- **A request from someone who cannot sign in** (their invitation was removed, or they lost their mailbox): once
  you are sure the request comes from that person, answer it on the server with `admin.js`:

  ```
  cd /opt/quenya-voices
  sudo node --env-file=/etc/quenya-voices.env admin.js show   ana@example.org           # what is kept, in numbers
  sudo node --env-file=/etc/quenya-voices.env admin.js export ana@example.org /root/ana # their data and recordings
  sudo node --env-file=/etc/quenya-voices.env admin.js erase  ana@example.org --yes     # what Delete my account does
  ```

  `export` writes the recordings decrypted: send the folder to the person safely, then delete it. `erase`
  e-mails the person the same receipt as *Delete my account*; add `--no-receipt` when they no longer have that
  mailbox (whoever reads it now must not learn from the site that they took part), and answer them yourself. This is a
  command on the server, not a page of the site, so that a stolen admin sign-in cannot read or erase anybody.

The commands with `python -m quenya_tts` run in a [Quenya-TTS](https://github.com/brunopacheco1/Quenya-TTS)
checkout, inside its `.venv`.

- **Listen button**: generate and upload computer readings, one session at a time, on a machine with the reader:
  `python -m quenya_tts.volunteers references --session 1 -o ~/references --upload`. This needs the storage
  settings below.
- **Training data**: copy the five storage settings from `/etc/quenya-voices.env` (`STORAGE_ENDPOINT`,
  `STORAGE_REGION`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `STORAGE_KEY`) into a file only you can
  read, for example `~/.quenya-voices-storage.env` (`chmod 600`), on an encrypted disk. Do not type them after
  `export` in the terminal: the shell would keep the key in its history. Then:

  ```
  set -a; . ~/.quenya-voices-storage.env; set +a
  python -m quenya_tts.volunteers download -o ~/volunteers --for-training
  ```

  It prints a `prepare_corpus` command for each accepted recording. Run the download before every training,
  because it also deletes the local copies of volunteers who asked for erasure. Treat that folder as the only
  copy outside the storage: any other backup must be refreshed the same way, to keep the erasure promise.

  The recommended way is `python -m quenya_tts.gcore train` in Quenya-TTS: it creates a Gcore GPU machine in the
  EU for one training, fetches the recordings there with this token, and deletes the machine afterwards.
  Recordings never go to Kaggle, which is for development on public data only. If you download them elsewhere,
  keep the folder on an encrypted disk (FileVault on macOS, BitLocker or LUKS elsewhere) and delete it after
  training: the Privacy Notice promises temporary, encrypted copies only.
- **Changing the legal texts**: edit `legal/`, set `last_updated` in `site.json` to the new date, and deploy.
  Everyone is asked to accept again before recording.

### Developing

```
cp .env.example .env   # add a STORAGE_KEY; DEV_EMAIL signs you in on localhost without a code
npm install
npm run dev            # http://localhost:8787; recordings go to .data/, encrypted
npm test               # unit tests of the checks, the reviews, the sign-in, the storage, the API and the server
```

A `.data/` folder written before the storage format `QVE2` (each object sealed with its own name) cannot be read
any more: delete it. Quenya-TTS's `quenya_tts/volunteers.py` must read and write the same format.

Empty `DEV_EMAIL` to try the sign-in itself: the codes are printed in the terminal instead of e-mailed.

Layout: `public/` is the page (`app.js`; `lib/` is shared with the server: script parsing, WAV encoding, quality
checks, review rules, ZIP). `server.js` serves it and the API, `admin.js` answers data requests on the server, and
`mirror.js` keeps the second copy of the storage (`src/mirror.js`); `src/` holds the API (`worker.js`), sign-in
(`auth.js`, `invites.js`, `mail.js`), the limits per visitor (`limit.js`), storage and encryption (`storage.js`)
and the consent text (`consent.js`). `deploy/` has the machine's setup. `legal/` holds the legal pages and the progress page. `build.py` writes `public/script.tsv`
(with IPA) and the filled-in legal pages.

#### The recording script

The lines come from Quenya-TTS (`recording/script.tsv`), and the IPA hints from its `quenya_g2p`. `build.py`
downloads both from the commit named in `QUENYA_TTS_REF`, checks each file against its SHA-256 in
`QUENYA_TTS_FILES` (it runs `quenya_g2p`, also on the server), and keeps them in `.cache/`. A new
`QUENYA_TTS_REF` needs the new checksums. To build from a local
Quenya-TTS checkout instead, set `QUENYA_TTS_DIR=/path/to/Quenya-TTS`. Update `QUENYA_TTS_REF` with care: once
volunteers have recorded, a line id must keep meaning the same text.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security or
privacy problem, see [SECURITY.md](SECURITY.md).

## Licence

The code is under the [Apache License 2.0](LICENSE). Documentation and the texts of the site's pages are under
[CC BY 4.0](LICENSES/CC-BY-4.0.txt). Every file states its licence in an SPDX header or in
[REUSE.toml](REUSE.toml), following the [REUSE](https://reuse.software/) specification.

The volunteers' recordings are not part of this repository, and the site never publishes them: they are used only
for training. Published models speak with an artificial voice, are licensed to forbid imitating real people, and
watermark everything they produce (see Quenya-TTS).
