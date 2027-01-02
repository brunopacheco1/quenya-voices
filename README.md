<!--
SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)

SPDX-License-Identifier: CC-BY-4.0
-->

# Quenya Voices

Quenya Voices is a crowdsourced project: invited volunteers record Quenya, Tolkien's High-elven, and their
recordings together train a computer voice. This is its website, where they record in the browser, with nothing to
install. The training is done with [Quenya-TTS](https://github.com/brunopacheco1/Quenya-TTS). The aim is a public
model that anyone can download and use. The recordings themselves are not an open data set: the site never publishes
them.

Volunteers decide in two steps, and are asked for two consents. Step 1, before they record: they agree to training and
testing. Step 2, before a model is published: everyone whose recordings trained it hears it, and says yes or no to that
exact model; without a yes from all of them it is not published. Before each series of trainings they also get a notice by
e-mail. They do not have to do anything then, and can leave their recordings out. Step 1 is on the site. Step 2 and the
notice are built but not released, and no real volunteer or model has gone through them. So for now nothing can be
published, and no training may use volunteers' recordings (see [the rules](#what-it-does) below).

It runs on Gcore, in Luxembourg: a small Node.js server behind Caddy serves the page and its API, and Gcore's
object storage keeps the recordings, encrypted by the server before they are stored. A second bucket, in
another country (Gcore, Portugal), holds a copy of those encrypted objects.

## Want to record?

Recording is by invitation: send the e-mail address you want to sign in with to <privacy@pacheco.lu>. The
[Volunteer voices](https://github.com/brunopacheco1/quenya-voices/issues/7) issue says what recording involves.
Never post your e-mail address there: it is public.

## Related project

- [Quenya-TTS](https://github.com/brunopacheco1/Quenya-TTS): the recording script, the pronunciation rules
  (`quenya_g2p`) and the training code. It downloads the accepted recordings with `python -m quenya_tts.volunteers`.

## The recording site

### What it does

- **Sign-in by invitation.** Only invited e-mail addresses get in, with a one-time code the site e-mails them.
  Admins invite people on the site's *Invitations* page; ending an invitation signs that person out. If they
  had accepted the terms, the admin chooses whether their data is erased or kept, and the site tells them by
  e-mail, with how to use their rights from then on. An invitation whose owner never accepts the terms is removed
  after `unused_invitation_months` (6, in `site.json`); inviting someone who is on the list already renews the
  invitation, with today's date. A sign-in lasts 30 days, and 1 day for reviewers and admins. Before signing in, a visitor can ask for 10 codes and try 20 codes an hour; the site counts that per
  network address, in memory only (`src/limit.js`).
- **Consent first, in two steps.** Recordings are used only to train and test models and are never published;
  volunteers can download their own and publish them themselves. This is step 1: before recording, volunteers tick
  three statements, each by itself (`src/consent.js`): that they are 18 or older and the voice is their own
  (`own_voice`); their consent to training and testing, with the two automatic checks, and with the other volunteers of the
  same model hearing it (`train_and_test`); and that they accept the [Terms](legal/terms.html) (`terms`). It is not a
  yes to publishing: that is step 2, asked for each model by itself (see the rules below). The consent is
  withdrawn by deleting the account; after that the project stops offering a published model, but copies other
  people already have cannot be taken back. The
  [Privacy Notice](legal/privacy.html) is linked above the boxes. When those pages change, everyone accepts
  again before recording; *My data* and *Sign out* stay within reach without accepting anything. Each time, the
  site e-mails the volunteer a receipt: what they agreed to and when, a link to *My data* to withdraw, and their
  other rights. Deleting the account e-mails a second receipt: what was deleted and what is still kept.
- **Languages.** English is the main language. Others can be offered (`languages` in `site.json`; [how](lang/README.md)):
  the page, the consent, the legal pages and the e-mails are then in the volunteer's language. What they read aloud is
  always Quenya. A language is switched on as a whole, after somebody who speaks it has read all of it. Before the
  sign-in the page follows the browser, or the choice in the header; after it, the language is kept with the account
  (`seen.json`) for the page and the e-mails. Every consent, answer and choice is stored with the wording that was shown
  and its language. Review notes, the meanings of the lines, and the screens for reviewers and admins are not translated;
  the invitation text on the *Invitations* page is.
- **Microphone check** at each visit. Three seconds of silence and one sentence measure the room noise and the
  voice level. The check also notices a Bluetooth-like microphone that cuts high sounds, and a browser that still
  applies noise suppression. The check stays in the browser: its results are not sent or stored.
- **Recordings.** One session of the script (100 lines) is one recording. Volunteers record line by line (Space
  to record and stop), or pick lines from a summary of all lines. Every take is checked as soon as it stops. A
  take that is empty, clipped or almost silent is refused. Noise, a cut-off start or end, long pauses, and a length
  that does not fit the text are kept, flagged, and shown. Each take is uploaded as an uncompressed 48 kHz WAV,
  recorded with echo cancellation, noise suppression and automatic gain switched off. Volunteers can play every
  take back, redo it, stop, and go on later. Under each line there is a pronunciation hint in IPA from
  Quenya-TTS's `quenya_g2p`, and *Listen* plays a computer reading if one was uploaded. That reading is made
  only by a published model: today the pretrained ToucanTTS model, which learned from no volunteer's recordings.
  Each take is kept with the text of its line as the volunteer was shown it. For that, the page sends with every
  take the checksum of the script it shows: a page that was opened before a release changed the script is asked
  to reload before it can save a take. A draft nobody recorded in for `unused_draft_months` (12, in `site.json`)
  is deleted, and so is a recording a reviewer sent back that nobody recorded in for `unused_redo_months` (12).
- **Submissions.** A recording can be submitted complete or not; the page warns about missing lines. A submitted
  recording is locked. Recording the same session again starts a new, separate submission.
- **Review.** Reviewers (the `REVIEWERS` e-mails) see a queue of submissions. They accept a recording, or send
  named lines back with a reason and a short note on what to change. Only those lines open again for the
  volunteer; every other line is accepted and locked. Reviewers reach a recording only while it waits for
  review. Volunteers never see each other's recordings, and do not see who reviewed theirs.
- **Transparency.** Each volunteer sees their accepted, waiting and draft minutes. The public
  [progress page](legal/stats.html) shows the total accepted minutes against the training minimum, and the earliest
  first-training date.
- **What waits comes first** (built, not released). Whoever signs in without a link in the address sees a model test that
  needs their answer at once, the one that closes soonest on top, with the day by which the answer is needed and a button
  to go on to their recordings. This comes even before new terms, because step 2 needs none. The menu says *Model test
  (answer needed)* until they have answered.
- **The notice before a training** (built, not released): a box on the start page with the day the next series can start and
  the button *Leave me out this time*, and the page behind the e-mail (`#next-training`), where leaving stays possible after
  the start too. Until the start it can be undone. It is information, not a question: nobody has to do anything.
- **The model test, step 2** (built, not released): the page behind the e-mail about a model (`#model-test`). The
  volunteer types a sentence of at most 100 characters and hears the model read it, at most 20 times an hour and 60
  a day. The site reads one sentence at a time for everybody, and up to five more wait. Yes and no look the same and
  none is chosen in advance; yes works only after one sentence was heard, and no always. After a no, the volunteer
  chooses to keep the recordings for later models or to delete the account. Whoever let their time run out finds the button
  *Use my recordings again* there, on the start page and under *My data*. A yes can be taken back there and under
  *My data*, also after the publication. Neither the sentence nor the audio is stored, on the servers or in the
  browser. Both pages work without accepting new terms first, and each answer and choice gets a receipt by e-mail.
- **GDPR self-service** under *My data*: download everything as JSON, download all recordings as a ZIP, correct
  the credited name, and delete the account. Deleting removes
  everything from the storage and ends the invitation. It also leaves a marker without the e-mail address (when,
  and why: withdrawn, invitation ended, account not used, or recordings not used), so that Quenya-TTS's
  `quenya_tts.volunteers download` deletes local copies too. If recordings of that volunteer had been accepted,
  the marker keeps what they had agreed to and when, and their answers about models, as the proof of consent for models
  already trained; if not,
  the marker is deleted after `erasure_marker_days` (30). For as long as the marker is kept, what ties the
  person's address to it is kept too: a keyed hash of the address, no address. The marker is written first, and it is what ends the
  account, at that moment: the consent (nothing more is recorded, submitted, reviewed or accepted under it),
  the invitation and every sign-in from before it, even if the storage then refuses part of the deletion. The
  receipt says so when that happens, and the daily clean-up removes what is left. Only a new invitation lets
  that person in again.
- **Nothing is kept for ever.** Someone who has not signed in for `inactive_account_months` (36) gets an e-mail,
  and `inactive_warning_days` (30) later their account is deleted like any other, with the same receipt, unless
  they signed in. The site keeps only the month of the last sign-in for this. All these times are in `site.json`,
  and the Privacy Notice shows them.

The rules promised on the site; the numbers are in `site.json`:

- **What is used**: only recordings a reviewer accepted, each only `recording_wait_days` (30) after that. Volunteers
  whose consent is older than `consent_minimum_version` (2027-01-01) are left out.
- **The notice** (built, not released; `src/trainings.js`): `training_notice_days` (14) before a new series of trainings can
  start, every volunteer with accepted recordings who can sign in gets one e-mail. They do not have to do anything:
  training rests on step 1 alone. Nobody gets it less than `training_notice_minimum_days` (7) before the start, and
  whoever has not got it by then is not in the series. Anyone can leave their recordings out of the series, at any time:
  every download after that leaves them out, also for a training that repeats it. Until the start they can undo it. It
  counts for that series only. A repeated training, with fewer people, sends no new notice. **There is only one series at a
  time**: the one announced last. Every other one is over. The tool announces none while a model test is open, and it ends a
  series without a published model only when told to (`--replace`). It writes the end into the record of the old one (`ended_at`), so that it never comes
  back. **Until this is released and
  people got the notice, start no training on volunteers' recordings**: the Terms and the Privacy Notice promise it. In
  Quenya-TTS, `python -m quenya_tts.model_tests announce --series <name>` announces a series, and
  `download --for-training` refuses before its first day.
- **Recordings that are paused** (built, not released; `pauseOf` in `src/answers.js`): whoever let their own time run out in a
  model test without an answer. No training uses their recordings and no notice goes to them, until they say that we can use
  them again: with the button *Use my recordings again*, or by choosing to keep their recordings for later models after a no
  or a yes taken back in another model test. Signing in is not enough, and neither is the answer about another model itself,
  a yes or a no. Someone who said no and was never silent is not paused: if the training of that model is repeated, it leaves
  them out, and the next series may use them, after the notice. Quenya-TTS has the same rule, and both test suites run
  the same cases (`test/pause-cases.json`).
- **Recordings that stay unused** (built, not released; `removeUnused` in `src/worker.js`): after
  `unused_recordings_months` (12) their owner gets a warning by e-mail, and `inactive_warning_days` (30) later the
  account is deleted. This covers only people whose recordings are paused, from the day that test closed, and people whose
  invitation was ended while their data was kept, from that day. *Use my recordings again*, or choosing to keep
  the recordings as above, ends it. It starts again when they write that they want them kept (`admin.js keep`). Signing in
  does not change it. Nobody is warned or deleted while they are in a model test that is open, or while their yes stands for a model that waits for its publication or is
  published. During a pause of the project no new series is announced. A model test that was already open runs to its end,
  unless you close it before, and this rule applies to it as usual.
- **When training starts**: once all accepted speech together reaches `minimum_training_minutes` (60), and then
  `training_wait_days` (30) more. `python -m quenya_tts.volunteers download --for-training` refuses to run before.
- **Who must be in a model**: at least `minimum_volunteers` (5), and none of them with more than
  `maximum_share_percent` (50) of the speech. No exceptions.
- **Two automatic checks** before any volunteer listens, both in the training run of Quenya-TTS. The voice comparison:
  audio made with the model must not sound like any volunteer it learned from. The imitation check: the model must not
  imitate any of them much better than the model the training started from. It is a simple check, and cannot rule out that
  someone imitates a volunteer with a published model. No real model has gone through it yet.
- **The model test, step 2** (built, not released; `src/model-tests.js`): everyone whose recordings trained a model
  gets an e-mail, types sentences, hears the model read them, and says yes or no to that exact file. Each has
  `model_test_days` (30) to answer, counted from that e-mail, with two reminders, and no answer counts as no. For
  each day on which the daily step finds the test voice not ready, or a reading had failed through our fault,
  whoever has not answered gets one more day. One missing yes, a deleted account or an ended invitation (also after
  a yes), and the model is not published. A no does not end the test: it goes on for everyone until nobody has time
  left, at most twice `model_test_days` after its opening, and until their own time is over whoever said no can change it
  to yes. Nobody is told that somebody said no. A
  deleted account or an ended invitation ends the test at once, and so does the tool (`close`). The model may be trained
  again without the people who said no, took back a yes or let their own time run out. Whoever still had time when the
  test ended stays in, and everyone left is asked again: a yes never counts for another model. The model runs on a second
  private machine, never on the web server (`src/voice.js` is the site's side of it), and neither the sentences nor the
  audio are stored. A yes can be taken back at any time: before the publication that stops the model, after it the project
  stops offering the model within one month.
- **What is published**: nothing made with a model before the model. The model and audio made with it are published
  together, only with a yes from everyone in it, and not before everyone's `model_test_days` are over. They will be
  offered for download from Gcore, as the Privacy Notice says; the storage and the download page are not built yet.
- **Until step 2 is released and a model has everyone's yes, publish nothing.** The Terms and the Privacy Notice
  promise it. An e-mail sent by hand does not replace it. `python -m quenya_tts.model_tests may-publish` in
  Quenya-TTS says whether a model file has it, right before a publication. Everyone's yes is not enough: the README of
  Quenya-TTS lists the rest, under "What is published, and when". One part of it is the consultation of the CNPD before
  the first publication.
- **Models that are not published** are deleted at the latest `unpublished_model_months` (12) after their training,
  and `replaced_model_days` (30) after a newer one replaced them. No code does this: do it by hand (see *Running it*).

The site writes the rules for the training into the storage at every start (`stats/rules.json`), which is where
Quenya-TTS reads them.

### What it costs

Prices from Gcore's pricing pages on 2026-10-18; check them again before relying on them.

| Part | Price | Here |
|---|---|---|
| Virtual machine (1 vCPU, 2 GB, Luxembourg-2) | about €18 a month (2026-12-07), plus its disk and IP | runs the site |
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
2. **Machine**: *Cloud → Virtual Instances → Create*, region **Luxembourg-2**, Ubuntu 24.04, the smallest x86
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
   curl -fsSLO https://raw.githubusercontent.com/brunopacheco1/quenya-voices/<commit>/deploy/setup.sh
   sudo bash setup.sh voices.pacheco.lu v1.0.0 <commit>
   ```

   with the release tag to deploy in place of `v1.0.0`, and in place of `<commit>` the commit that tag points to
   in your own checkout (`git rev-parse v1.0.0^{commit}`). The script runs as root, and a tag on GitHub can be
   moved by whoever controls the repository there: with the commit, a moved tag stops the deploy before
   anything of it runs. Only tags are deployed, never a branch. It installs Node.js, Caddy (from Caddy's own
   package repository) and the site, starts them, and checks that the site answers. Caddy gets the HTTPS
   certificate by itself.
6. **Settings**: fill in `/etc/quenya-voices.env` (`sudo nano /etc/quenya-voices.env`; the template explains
   each line), then `sudo systemctl restart quenya-voices`. Fill in `/etc/quenya-voices-mirror.env` with the
   second bucket, then try it: `sudo systemctl start quenya-voices-mirror` and
   `journalctl -u quenya-voices-mirror -n 5` must show a line starting with `second copy:`. The copy's settings
   also need `ERASURE_MARK_KEY`, which `mirror.js key` prints from the site's settings (the template says how):
   without it the copy does not run. If you can, give the copy job a key of the first storage that can only
   read (the template says how). Make the encryption key with
   `openssl rand -base64 32` and keep a copy in your password manager: without it nobody can read the recordings,
   not even for training. The site refuses to start with another key than the one its storage was written
   with: a slip there would make every account look empty.
7. **Legal details**: fill in `site.json`, especially `contact_email` and `backup_provider` (the deploy stops
   without them), and check the texts in `legal/`. They are a careful draft, not legal advice.

Updating later: the same two lines with the new tag and its commit deploy that release and restart the site;
the settings stay. The tag is required: only what you released goes live, not whatever was merged last. Logs:
`journalctl -u quenya-voices`. (This deployment's own scripts, in `quenya-voices-infra`, do both steps and take
the commit from your checkout: `scripts/deploy.sh v1.2.0`, then `scripts/configure.sh` for the settings.)

Security fixes: Ubuntu's and Caddy's install by themselves every day (`unattended-upgrades`), and when one of
them needs it, the machine restarts by itself at 05:30 (its own clock). Node.js and the
npm packages change only with a release. The Node.js version is named in `deploy/node.Dockerfile` (the site does
not run in Docker; that file is how Dependabot can follow Node.js). Every week Dependabot opens pull requests for
new releases of Node.js, of the npm packages and of the workflow actions; the tests run on exactly that Node.js
version. Merge them, release, and deploy: `deploy/install-node.sh` then installs that version, and only a
download signed by one of the keys of the people who sign Node.js releases now. The script takes those keys
from a fixed version of their repository; the tests run it too (`--check`), so a release signed with a newer
key shows as a failed test, with what to change. So a security fix reaches the server only after those three
steps: do not let a Dependabot pull request for Node.js wait. Before the major version reaches its end of life
(https://nodejs.org/en/about/previous-releases), change it in `deploy/node.Dockerfile` yourself, and the
versions in `.github/workflows/test.yml` (its jobs are named after them, so the checks that `main` requires
change too) and `package.json` if needed.

Protect what gets deployed: on GitHub, give `main` a ruleset (no force pushes or deletions, changes only through
pull requests whose tests pass) and protect the `v*` tags the same way, so that a release cannot be moved.

The machine keeps no data of its own (everything is in the object storage), so it needs no backups: a new machine
with the same settings is the same site.

Every day, and at every start, the site cleans up (`tidy` in `server.js`): unused invitations, old drafts and
sent-back recordings, expired sign-in codes and sessions, accounts nobody uses (see above), and erasures that
stopped half-way, which it finishes: it deletes what is from before the erasure (data, sign-ins, the invitation it
was made under), and leaves alone what someone who was invited again has made since. It also asks and reminds people
in a model test, tells them what came of a model, sends the notice before a series of trainings, ends accounts whose recordings
stayed unused, and sends the notices to the admins that could not be sent before. If a step fails, the admins get an
e-mail: until it works again, data stays longer than the Privacy Notice says, and people may wait for an e-mail.

The site takes in a few takes at a time and makes the others wait (`TAKES_AT_ONCE` in `server.js`), and its
service has a memory limit (`deploy/quenya-voices.service`, for a machine of 2 GB): on a larger machine, raise
both.

#### The second copy

Every night `mirror.js` brings the second bucket up to date (`quenya-voices-mirror.timer`; `src/mirror.js` says
exactly how). It copies the objects as they are stored, encrypted, and never has `STORAGE_KEY`.

- What a volunteer who deleted their account had leaves the copy at the next run: within a day. The copy job has
  no `STORAGE_KEY`, so it cannot open the site's record of a deleted account. It checks a mark the site puts
  next to each record instead (a keyed hash; `ERASURE_MARK_KEY` in the copy's settings, printed by
  `mirror.js key`), and follows a record for a week after it was written. An object that someone who broke into
  the storage gave the name of such a record deletes nothing, and the admins are told that it appeared. An old
  record does nothing either: once that week is over, someone who came back after deleting their account is
  protected like everyone.
- Anything else that disappears from the storage (a deleted draft) is deleted from the copy at most
  `backup_keep_days` (7, in `site.json`) after it left the storage. The copy cannot know when that was, only
  which nightly run first saw it missing, up to a day later: it counts six days from that run. That is the
  time you have to notice a fault. The job starts at 03:00 sharp for that count; if it does not run for some
  days, what left the storage meanwhile stays in the copy that much longer.
- If the storage is suddenly empty, the run stops and changes nothing.
- If a run fails, many objects disappear at once, or an object named like a record lacks the site's mark, the
  admins get an e-mail. They also get one whenever a run followed deleted accounts, with how many: a deletion
  nobody asked for would otherwise go unseen. Nobody is
  told if the machine itself is off: look at `systemctl list-timers quenya-voices-mirror.timer` now and then.

To see what a run would do, without changing anything:

```
cd /opt/quenya-voices
sudo node --env-file=/etc/quenya-voices.env --env-file=/etc/quenya-voices-mirror.env mirror.js check
```

**Bringing the storage back** after a loss: create the bucket again if it is gone, with the same settings, then

```
sudo systemctl stop quenya-voices-mirror.timer
sudo node --env-file=/etc/quenya-voices-mirror.env --env-file=/etc/quenya-voices.env mirror.js restore --check
sudo node --env-file=/etc/quenya-voices-mirror.env --env-file=/etc/quenya-voices.env mirror.js restore
sudo systemctl restart quenya-voices && sudo systemctl start quenya-voices-mirror.timer
```

Mind the order of the two files here, the other way round than for `check`: a restore writes to the first
storage, so the site's own keys must win over a read-only key in the copy's file (the file read last wins). It
copies back what the copy has and the storage lacks, overwrites nothing, and deletes only what the next paragraphs say.
If only part was lost, add `--lost-at 2026-12-07T10:00:00Z` (when it happened): what volunteers had deleted before
then is left out.
What tied an e-mail address to an account and had left the storage before the loss is always left out (a change
of address, a deleted account): it must not lead there again. One that the fault itself lost is tied again from
the account's consent, at the next sign-in or the next daily clean-up.

A no, a yes taken back or a choice to leave that came after the last copy may be lost, and nothing shows it. So a restore
ends whatever could count without it, also when only part of the storage was lost:

- **Every model test whose model was not published.** Lost invitations stay out, and those still in the storage are deleted
  from it. Its outcome is then "no", for good. The command names those that were still open: close each with `python -m
  quenya_tts.model_tests close`. The same model cannot be tested again: it takes a new series, a new training and a new test.
- **Every series of trainings without a published model.** Its record (`trainings/<series>.json`) stays out, or is deleted
  from the storage. The site sends no notice about it any more, and the tools refuse it. Announce a new series, with a new
  name, before the next training (`announce`).

The answers, the choices and the notes of who got a notice come back: they are proofs. Published models and their series
stay as they are. `--check` says how many tests and series would end, and how many objects would be deleted from the
storage for that. Nobody hears from the site that a test or a series ended this way: write to the volunteers yourself.

For a small loss, such as a draft deleted by mistake, add `--keep-tests`: then a restore deletes nothing from the storage,
and the tests and series there go on. Use it only if you know that no answer and no choice can be gone. Lost invitations and
records of series still stay out. If the record of the last series was lost, no series is left, because the one before it ended
when the last one was announced: announce a new one. Lost notes of who got the notice of a series that goes on stay out too: the site tells these
people again if there are still `training_notice_minimum_days` (7) before the start.

Everyone signs in again afterwards (sign-ins are not copied). Try a restore once, into an empty test bucket,
before you need it.

What the copy cannot do:

- It is as old as its last run: what was recorded since is lost, and an account deleted since comes back with
  a restore. Volunteers who asked for erasure by e-mail in those hours must be erased again (`admin.js erase`),
  and an address changed in those hours must be changed again (`admin.js address`);
  one who used *Delete my account* in those hours cannot be known.
- It does not know that someone took back a yes to a published model in those hours. The admins got an e-mail about it at
  once, which names nobody: take that model down all the same.
- It does not know about a model that was published in those hours, if the note of it is lost too: its test ends like the
  others. Nobody can take back a yes to it on the site then: they must write to you.
- An object overwritten with something wrong is copied like any change: there are no old versions, on purpose.
- It does not replace the copy of `STORAGE_KEY` in your password manager: without that key the storage and its
  copy are both unreadable.
- It is with the same provider, in another country: it covers a fault, a mistake or a break-in on the storage,
  not the loss of the Gcore account itself. That is not far-fetched: Gcore's documentation says an account's
  object storage is deleted 48 hours after a failed payment (and can be brought back by hand for 14 days). Keep
  a second payment method or a prepaid balance there, and billing alerts. Only a copy with another provider
  would cover the rest (another endpoint in `/etc/quenya-voices-mirror.env`, another name in `site.json`).
- Someone who becomes root on the machine can read the keys of both.

Caddy keeps no list of requests. Its own errors about a request, and requests that arrive under another name
than the site's, would name the visitor's address: both are kept out of its log too, and its admin interface
is switched off (`deploy/Caddyfile`). Look for problems in `journalctl -u quenya-voices`.

### Running it

- **Invite**: *Invitations* on the site (admins), then send the invitation text it shows: the site does not send
  invitations.
- **A request from someone who cannot sign in** (their invitation was removed, or they lost their mailbox): once
  you are sure the request comes from that person, answer it on the server with `admin.js`:

  ```
  cd /opt/quenya-voices
  sudo node --env-file=/etc/quenya-voices.env admin.js show                # what is kept, in numbers
  sudo node --env-file=/etc/quenya-voices.env admin.js export /root/copy   # their data and recordings
  sudo node --env-file=/etc/quenya-voices.env admin.js erase --yes         # what Delete my account does
  sudo node --env-file=/etc/quenya-voices.env admin.js keep                # they asked to keep their data
  sudo node --env-file=/etc/quenya-voices.env admin.js take-back           # which models they said yes to
  sudo node --env-file=/etc/quenya-voices.env admin.js take-back <test> --yes   # take back their yes to a model
  sudo node --env-file=/etc/quenya-voices.env admin.js leave-out           # which series of trainings they can leave
  sudo node --env-file=/etc/quenya-voices.env admin.js leave-out [<series>] --yes   # leave them out of one
  ```

  Each command asks for the person's e-mail address. Do not put it on the command line: the server keeps a list of
  the commands run with `sudo`, and the shell keeps its history, so the address would stay there after the erasure
  it was typed for. `export` writes the recordings decrypted: send the folder to the person safely, then delete it.
  `erase` e-mails the person the same receipt as *Delete my account*; add `--no-receipt` when they no longer have
  that mailbox (whoever reads it now must not learn from the site that they took part), and answer them yourself.
  `erase` also records the withdrawal of someone whose account the site had already deleted (their invitation was
  ended, or nobody used the account) and who now asks: from then, a published model that learned from them must go
  within a month. `keep` is for someone whose invitation you ended while keeping their data: they cannot sign in, so
  they answer the warning about an unused account, or about unused recordings, by e-mail. `keep` notes that answer
  like a sign-in, and the months of both rules start again. Someone who can sign in may answer the warning about
  unused recordings by e-mail too. The recordings stay unused: to have them used again, they press the button on the site. These are commands on the server, not pages of the
  site, so that an admin's sign-in on the site cannot show or export anybody's consent and recordings. `take-back`
  is for someone who asks by e-mail to take back a yes to a model, and `leave-out` for someone who asks to be left out of a
  training: it takes the series that was announced last, if it is not over for them. There is only one at a time, so it
  refuses any other name. If none is running or planned, it says so and changes nothing. Both e-mail them the receipt, and `--no-receipt` works as
  for `erase`. A yes to a model stands until it is taken back, also when they leave a series. The
  site's one page for admins, *Invitations*, invites people and ends invitations; ending
  the invitation of someone who accepted the terms erases their data or keeps it, as the admin chooses (see *Ending
  an invitation* below).
- **A change of e-mail address**: nobody can change the address of an account on the site, and *My data* and
  the Privacy Notice say so. The person asks you by e-mail, from the address the account has; only such a
  request gets a change. Make it on the server:

  ```
  cd /opt/quenya-voices
  sudo node --env-file=/etc/quenya-voices.env admin.js address         # shows the account, changes nothing
  sudo systemctl stop quenya-voices
  sudo node --env-file=/etc/quenya-voices.env admin.js address --yes   # changes it
  sudo systemctl start quenya-voices
  ```

  With `--yes` it runs only while the site is stopped: the storage has no atomic updates, so the site and the
  command could each write what the other had just changed. The site is down for those few seconds.

  It asks for the address the account has and then for the new one; as above, not on the command line. Their
  consent, recordings and credited name stay as they are: a person's files are named with an identifier, not
  with their address, and only what ties the address to that identifier changes. The invitation passes to
  the new address, the old address is signed out and can no longer be used for the account, and both addresses
  get an e-mail, always. If the command stops half-way, run it again with the same two addresses; the same if
  the daily clean-up reports "a change of address is unfinished" (an older consent was put back, by a restore
  say). Someone who never accepted the terms has nothing to carry over: end their invitation and invite the new
  address. If the old address is named in `ADMINS` or `REVIEWERS`, change that setting too.

  For someone who no longer has the mailbox of that address there is no change of address for now
  ([#25](https://github.com/brunopacheco1/quenya-voices/issues/25)); the Privacy Notice, the Terms, *My data* and
  the receipt of a consent say so. Answer such a request all the same, within a month: say why, and that they
  may complain to the CNPD, or to the authority where they live, or go to court (GDPR art. 12(4)).
- **When an account with accepted recordings is deleted**, the admins get an e-mail that names nobody and says what
  is left to do: train the next voice without those recordings, never publish a model that learned from them and is
  not published yet, and, if the person withdrew their consent (they deleted the account, or asked you to), stop
  offering a published model that learned from them within one month, as the Privacy Notice promises. The date is in
  the e-mail. An account the site deleted for lack of use, or whose invitation you ended, is not a withdrawal: a
  published model may stay unless the person asks.
  The e-mail is sent as soon as the deletion is on record, and tried again if the mail server is down. Until
  every admin has it, it is kept in the storage (`notices/`; it names nobody), and the daily clean-up sends what
  is left, also after a restart. If the daily clean-up had to finish that deletion, it sends the e-mail once
  more, and says that it is the same one. `admin.js erase` sends it too: it tries once, says so if it could
  not, and leaves the rest to the site. If an admin's mailbox refuses a notice for more than three days, the
  daily clean-up reports that to all admins, so that someone passes it on; a notice whose admins have all left
  `ADMINS` goes to whoever is an admin then.
- **Models that are not published**: the Privacy Notice says that a trained model that is not published is
  deleted at the latest `unpublished_model_months` (12) after its training, and `replaced_model_days` (30)
  after a newer model replaced it. This is done by hand: after each training, look through the folder of your
  runs and `Models/` in your Quenya-TTS checkout, and delete the model files that are due.
- **Proofs of consent without a published model**: the daily clean-up deletes the proof in the record of a deleted
  account `unpublished_model_months` (12) after the deletion, if no model with a yes in that proof was ever
  published, as the Privacy Notice and the deletion receipt say (built, not released). It knows of a publication
  only from `python -m quenya_tts.model_tests published`: run that right after every publication.
- **A series of trainings and a model test** (built, not released). The commands are in Quenya-TTS (`python -m
  quenya_tts.model_tests`: `announce`, `announced`, `open`, `status`, `may-publish`, `published`, `close`); its documentation
  says when to use which. The site notices what they wrote at its next daily step, or when it is restarted, and
  sends the e-mails. The second private machine with the model is declared in `quenya-voices-infra`
  (`scripts/test-machine.sh`), which also gives the site `MODEL_URL`, `MODEL_TOKEN` and `MODEL_CERT`
  (`deploy/quenya-voices.env.example` explains them). Without a test voice that is ready, the site asks nobody and
  no days run. The admins get e-mails with numbers only: how many people are silent after 20 days, when the test
  voice has a fault, and by which day a published model must go because a yes was taken back. If something stored about
  one person in a test cannot be read, the admins hear of it every day: the others can still answer, but the model
  cannot get its yes until that is repaired.
- **Ending an invitation** of someone who accepted the terms: the *Invitations* page asks whether their data is
  erased or kept. Either way they can no longer sign in, and the site tells them so by e-mail. Kept recordings are
  unused from that day: they go into no training, and a model with them that is not published yet is not published,
  even if that person had said yes to it. The rule for unused recordings covers them (a warning after 12 months,
  then the account is deleted 30 days later unless they write and you run `admin.js keep`; not while a model they said
  yes to is published), and so does the rule for
  unused accounts, whichever comes first. The site notes the day an invitation ended (`ended.json`). A model test
  that person was in, whose model is not published yet, ends for good: a new invitation does not bring it back.
- **Taking a reviewer or an admin out of the settings**: they sign in because `REVIEWERS` or `ADMINS` names them, so the site
  does not notice when that ends. If they have recordings here, a training that they got the notice of would still use them,
  although the Privacy Notice says that we use only recordings of people who can sign in. So first change the setting and
  restart the site. Then either invite them on the *Invitations* page, if they stay a volunteer, or invite them there and end
  that invitation at once: that asks what happens to their data, and notes the day.
- **Reviewing your own recording** works only while you are the site's only reviewer. As soon as `REVIEWERS`
  names someone else, another reviewer decides on it.

The commands with `python -m quenya_tts` run in a [Quenya-TTS](https://github.com/brunopacheco1/Quenya-TTS)
checkout, inside its `.venv`.

- **Listen button**: the computer readings are made and uploaded in two steps, one session at a time. Make them
  on a machine with the reader, where the storage settings below cannot be read (another computer, or another
  user account of yours): `python -m quenya_tts.volunteers references --session 1 -o ~/references`. Then bring
  the folder to the shell that has the storage settings, and upload it:
  `python -m quenya_tts.volunteers references --session 1 -o ~/references --upload`. The upload makes no reading
  and loads no speech model, and it stops if a reading is missing. The reader does not start where the storage's
  keys are set. The readings are always made with the pretrained multilingual ToucanTTS model, which no
  volunteer's recordings trained: the command accepts no `--model`.
- **Training data**: until the notice is released and the first day of an announced series has come, start no training on volunteers'
  recordings (see the rules above). This includes a test with your own voice (`--no-release` in Quenya-TTS): the texts
  make no exception. For the download, copy the
  five storage settings from `/etc/quenya-voices.env` (`STORAGE_ENDPOINT`, `STORAGE_REGION`,
  `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `STORAGE_KEY`) into a file only you can read, for example `~/.quenya-voices-storage.env` (`chmod 600`), on an encrypted disk. Do not type them after
  `export` in the terminal: the shell would keep the key in its history. Then:

  ```
  set -a; . ~/.quenya-voices-storage.env; set +a
  python -m quenya_tts.volunteers download -o ~/volunteers --for-training --series <name>
  ```

  It prints a `prepare_corpus` command for each accepted recording it may use (see the training rules above).
  Run the download before every training,
  because it also deletes the local copies of volunteers who asked for erasure. Treat that folder as the only
  copy outside the storage: any other backup must be refreshed the same way, to keep the erasure promise.

  The recommended way is `python -m quenya_tts.gcore train` in Quenya-TTS: it creates a Gcore GPU machine in the
  EU for one training, fetches the recordings there with this token, and deletes the machine afterwards.
  Recordings never go to Kaggle, which is for development on public data only. If you download them elsewhere,
  keep the folder on an encrypted disk (FileVault on macOS, BitLocker or LUKS elsewhere) and delete it after
  training: the Privacy Notice promises temporary, encrypted copies only.
- **Changing the legal texts**: edit `legal/` (or the statements in `src/consent.js`, or a value in `site.json`
  that the pages show) and the translations ([lang/README.md](lang/README.md)), set `last_updated` in `site.json` to the day of the release, and deploy. Everyone is
  asked to accept again before recording. The tests fail until the date has changed, and then until you record
  the texts as that version: `RECORD_LEGAL=1 node --test test/legal.test.js`. If the change is one that the
  training must not go on without (what the recordings are used for, say), also set `consent_minimum_version`
  to that date: recordings of volunteers who have not accepted it yet are then left out of training.
- **Upgrading from a release before v1.0.0**: from v1.0.0 the deletion of an account ends every invitation
  that is not newer than it. The invitation list kept no dates in v0.1.0, and an invitation without a date
  counts as older; and before v1.0.0 a deletion that stopped half-way could leave its invitation in use. So if
  someone had deleted their account and come back before the upgrade, invite them again after it (the
  *Invitations* page; inviting someone who is on the list already renews the invitation): the first clean-up
  takes an invitation that has no date, or is older than the deletion, off the list. Nothing they made since
  they came back is deleted. The clean-up names nobody in the log, so note who is on the *Invitations* page
  before you upgrade, and compare afterwards. Someone who has accepted the terms again gets no e-mail about
  it; someone who was invited again and had not accepted them yet gets a receipt that says their old deletion
  is finished. When the clean-up takes such an invitation off, recordings of theirs had been accepted before
  the deletion, and v0.2.0 made it, the admins get its notice now, for the first time (no earlier release
  sent one). It carries the old date, so the day it gives for taking a model down may have passed already.
  For other deletions made before v1.0.0 no notice comes: v0.1.0 kept no proof of consent, and one that
  v0.2.0 finished leaves nothing for the clean-up to do. One more thing happens by itself: before v1.0.0 a
  person's files were named with a keyed hash of their address, and from v1.0.0 a new account gets a random
  identifier. At its first start, v1.0.0 ties every address it knows (the invitation list, `ADMINS`,
  `REVIEWERS` and the consent records) to the account it had. Those accounts keep their names, nothing is
  moved, and the log says how many addresses were tied.

### Developing

```
cp .env.example .env   # add a STORAGE_KEY; DEV_EMAIL signs you in on localhost without a code
npm install
npm run dev            # http://localhost:8787; recordings go to .data/, encrypted
npm run texts -- pt    # what is missing in a translation (lang/README.md)
npm test               # the checks, the reviews, the sign-in, the storage, the API, the model test, the server, the second copy
```

A `.data/` folder written before the storage format `QVE2` (each object sealed with its own name) cannot be read
any more: delete it. Quenya-TTS's `quenya_tts/volunteers.py` must read and write the same format.

Empty `DEV_EMAIL` to try the sign-in itself: the codes are printed in the terminal instead of e-mailed.

To try the notice and the model test, a stand-in takes the place of the second machine: it answers with a tone, not a
voice. Start it with the checksum of a model that does not exist (64 characters, the same as below):

```
node test/voice-stand-in.js /tmp/voice.sock $(printf 'ab%.0s' {1..32})
```

Add `MODEL_URL=unix:/tmp/voice.sock` to `.env`, run `npm run dev`, open the site and accept the terms. Then write
what the training tools would write, for yourself alone, in another terminal:

```
node --env-file=.env --input-type=module <<'END'
import { volunteerOf } from "./src/addresses.js";
import { bucketFromEnvironment } from "./src/storage.js";
if (process.env.STORAGE_ENDPOINT) throw new Error("This is for the local folder only, never for a real storage.");
const env = { ...process.env, TAKES: await bucketFromEnvironment(process.env) };
const me = await volunteerOf(env, env.DEV_EMAIL);
if (!me) throw new Error("Open the site and accept the terms first.");
const days = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString();
const put = (key, value) => env.TAKES.put(key, JSON.stringify(value));
const test = { test: "try", series: "try", model_sha256: "ab".repeat(32), opened_at: days(0) };
await env.TAKES.put(`accepted/${me}/try`, "", { customMetadata: { seconds: "60" } });
await put("trainings/try.json", { series: "try", opened_at: days(-1), starts_at: days(13) });
await put(`volunteers/${me}/model-tests/try/invited.json`, test);
await put("model-tests/try.json", { ...test, volunteers: 1, seconds: 60, results: { comparison: { passed: true } } });
END
```

Restart the site to get its e-mails, which the terminal prints instead of sending, and reload the page: the model test opens
first, and *Next training* is in the menu. To start again, stop the site and delete `.data/`. The stand-in tests the pages and the
answers, not the sound: only the real service in Quenya-TTS (`python -m quenya_tts.serve`) reads with a model.

Layout: `public/` is the page (`app.js`; `model-test.js` for the notice and the model test; `lib/` is shared with
the server: script parsing, WAV encoding, quality checks, review rules, ZIP). `server.js` serves it and the API,
`admin.js` answers data requests on the server, and `mirror.js` keeps the second copy of the storage
(`src/mirror.js`); `src/` holds the API (`worker.js`), sign-in (`auth.js`, `invites.js`, `mail.js`), the limits per
visitor (`limit.js`), storage and encryption (`storage.js`, which also fills every answer up to one size, so that its
size does not show what it says), the consent text (`consent.js`), the notice
before a training (`trainings.js`), the model test (`model-tests.js`, with the texts of both in `model-test-mails.js`), what the two share
(`answers.js`) and the site's side of
the test voice (`voice.js`). `deploy/` has the machine's setup. `legal/` holds the legal pages and the progress
page. `lang/` holds the translations, `public/lib/i18n.js` looks them up for the page and the server
(`src/languages.js`), and `public/lib/language.js` puts the page into a language. `build.py` writes `public/script.tsv`
(with IPA), the filled-in legal pages and the languages that are offered.

#### The recording script

The lines come from Quenya-TTS (`recording/script.tsv`), and the IPA hints from its `quenya_g2p`. `build.py`
downloads both from the commit named in `QUENYA_TTS_REF`, checks each file against its SHA-256 in
`QUENYA_TTS_FILES` (it runs `quenya_g2p`, also on the server), and keeps them in `.cache/`. A new
`QUENYA_TTS_REF` needs the new checksums. To build from a local
Quenya-TTS checkout instead, set `QUENYA_TTS_DIR=/path/to/Quenya-TTS`. Update `QUENYA_TTS_REF` with care: once
volunteers have recorded, a line id must keep meaning the same text.

The training tools give each take the text that their own `recording/script.tsv` has for its line id, and they
make the readings behind *Listen* from it. So the site and the training tools must use the same script: when the
script or `quenya_g2p` changes in Quenya-TTS, move `QUENYA_TTS_REF` to that commit and release the site before
the training tools download recordings or upload readings again. Takes already recorded for a line whose text
changed keep the old words: delete them, or have them recorded again, before the next training. And make the
readings of the lines that changed again in a new output folder: `volunteers references` keeps a file it already
finds there, and would upload the old reading.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security or
privacy problem, see [SECURITY.md](SECURITY.md).

## Licence

The code is under the [Apache License 2.0](LICENSE). Documentation and the texts of the site's pages are under
[CC BY 4.0](LICENSES/CC-BY-4.0.txt). Every file states its licence in an SPDX header or in
[REUSE.toml](REUSE.toml), following the [REUSE](https://reuse.software/) specification.

The volunteers' recordings are not part of this repository, and the site never publishes them: they are used only
to train and test models. Published voices are artificial ones and are licensed to forbid imitating real people, and the
project's own tools watermark the audio they make (see Quenya-TTS).
