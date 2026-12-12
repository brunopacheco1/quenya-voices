// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// For the admin, on the server: answers a request for someone's data, or for its erasure, when that person cannot
// do it under My data themselves (their invitation was removed, or they lost their mailbox). Check first that
// the request really comes from that person. It is a command on the server rather than a page of the site, so
// that a stolen admin sign-in cannot erase or read anybody.
//
//   sudo node --env-file=/etc/quenya-voices.env admin.js show              what is kept, in numbers
//   sudo node --env-file=/etc/quenya-voices.env admin.js export <folder>   their data and recordings
//   sudo node --env-file=/etc/quenya-voices.env admin.js erase --yes       erase them (cannot be undone)
//   sudo node --env-file=/etc/quenya-voices.env admin.js keep              they asked to keep their data in use
//
// Each command asks for the person's e-mail address. It is not given on the command line: the server keeps a
// list of the commands run with sudo, and the shell keeps its history, so the address would stay there after the
// erasure it was typed for.
//
// export writes my-data.json and every take, decrypted, into <folder> (which must not exist yet): send it to the
// person safely and delete it. erase does what Delete my account does, and e-mails the same receipt to that
// address. Add --no-receipt when the person no longer has that mailbox: whoever reads it now must not learn
// from us that its former owner took part. Then answer the person yourself, where they wrote from.
// erase also records a withdrawal for someone the site had already deleted (their invitation was ended, or
// nobody used the account) and who now asks: from then, a published model must go within a month.
// keep is for someone whose invitation was ended while their data was kept: they cannot sign in, so when the
// e-mail about an unused account reaches them, they answer by e-mail. keep notes that answer like a sign-in.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { erasureMail, erasureNotice } from "./src/consent.js";
import { validEmail } from "./src/invites.js";
import { mailerFromEnvironment } from "./src/mail.js";
import { noteSignIn } from "./src/auth.js";
import { idle } from "./src/background.js";
import { bucketFromEnvironment } from "./src/storage.js";
import { eraseVolunteer, exportVolunteer, volunteerId } from "./src/worker.js";

const USAGE = "usage: admin.js show | export <folder> | erase --yes [--no-receipt] | keep   (each asks for the e-mail address)";

const COMMANDS = ["show", "export", "erase", "keep"];

const summary = (data) => `${data.consent ? `accepted the terms on ${data.consent.accepted_at}` : "never accepted the terms"}; `
  + `${data.invited_at ? `invited on ${data.invited_at}` : "no dated invitation"}; `
  + `${data.recordings.length} recordings with ${data.recordings.reduce((n, r) => n + r.takes.length, 0)} takes `
  + `(${data.recordings.map((r) => r.status).join(", ") || "none"}); ${data.sign_ins.length} open sign-ins`;

// Runs one command for the person with this address; returns the line to print. env needs STORAGE_KEY and
// TAKES, and sendMail for erase.
export async function run(env, [command, address, ...rest]) {
  const email = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (!COMMANDS.includes(command) || !validEmail(email)) throw new Error(USAGE);
  const data = await exportVolunteer(env, email);
  if (command === "show") return `${email}: ${summary(data)}`;

  if (command === "keep") {
    if (!data.consent) return `${email}: never accepted the terms, or was erased: there is nothing to keep.`;
    await noteSignIn(env, email);
    return `${email}: noted, like a sign-in this month. Their data is kept in use; the next e-mail about an unused `
      + "account goes out after the time the Privacy Notice gives.";
  }

  if (command === "export") {
    const [folder] = rest;
    if (!folder) throw new Error(USAGE);
    await mkdir(folder, { recursive: false, mode: 0o700 });
    const volunteer = await volunteerId(env, email);
    let takes = 0;
    for (const recording of data.recordings) {
      const name = `session-${recording.session}-${recording.id}`;
      await mkdir(join(folder, name), { mode: 0o700 });
      for (const take of recording.takes) {
        const object = await env.TAKES.get(`recordings/${volunteer}/${recording.id}/${take.id}.wav`);
        if (!object) continue;
        await writeFile(join(folder, name, `${take.id}.wav`), object.body, { mode: 0o600 });
        take.file = `${name}/${take.id}.wav`;
        delete take.url; // the site's address of the take only works for its owner, signed in
        takes += 1;
      }
    }
    await writeFile(join(folder, "my-data.json"), JSON.stringify(data, null, 2), { mode: 0o600 });
    return `${email}: my-data.json and ${takes} takes written to ${folder}. Send it safely, then delete the folder.`;
  }

  if (!rest.includes("--yes")) {
    return `${email}: ${summary(data)}.\nNothing was erased. To erase all of it and end the invitation, add --yes. `
      + "They get a receipt at that address; add --no-receipt if they no longer have that mailbox.";
  }
  const erased = await eraseVolunteer(env, email);
  // With accepted recordings among it, there is work left for the admins: eraseVolunteer e-mails them, and the
  // same words are printed here. This command tries the e-mail once; what it could not send stays in the storage
  // and is sent by the site's daily clean-up, unless the storage refused that too.
  const outcome = await erased.told;
  await idle();
  const todo = erasureNotice(erased)?.text.split("\n").filter((line) => line.startsWith("- ")).join("\n");
  const told = outcome?.sent ? "the admins were e-mailed this too"
    : outcome?.nobody ? "no admin is named in ADMINS, so nobody else was told"
      : outcome?.kept ? "the admins could NOT all be e-mailed now: the site tries again at its daily clean-up, so tell them yourself if it is urgent"
        : "the admins could NOT be e-mailed, and the notice could not be kept for the site to send later: tell them yourself";
  const done = `${email}: erased (${erased.deleted} stored objects deleted, invitation and sign-ins ended).`
    + `${erased.withdrawn_at && erased.withdrawn_at !== erased.erased_at
      ? ` The site had already deleted the account on ${erased.erased_at.slice(0, 10)}; this records their withdrawal.` : ""}`
    + `${erased.pending ? " The storage did not answer for part of it: the site's daily clean-up finishes it (journalctl -u quenya-voices)." : ""}`
    + `${todo ? `\nA reviewer had accepted recordings of theirs (${told}):\n${todo}\n` : ""}`;
  if (rest.includes("--no-receipt")) return `${done} No receipt was sent: tell them yourself.`;
  try {
    await env.sendMail(erasureMail(email, erased, { by: "admin" }));
    return `${done} A receipt was e-mailed to them.`;
  } catch (err) {
    // the code only: the message of a mail error may hold the address, which is no longer kept anywhere
    return `${done} The receipt could not be e-mailed (${err?.code || err?.name || "error"}): tell them yourself.`;
  }
}

// The address, typed when asked (or piped in), never an argument: see the top of this file.
async function askAddress() {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await lines.question("E-mail address of the person: ")).trim();
  } finally {
    lines.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (rest.some((argument) => argument.includes("@"))) {
      throw new Error("Do not give the address on the command line: it would stay in the server's list of commands "
        + `and in the shell's history. Run the command without it, and type the address when asked.\n${USAGE}`);
    }
    if (!COMMANDS.includes(command)) throw new Error(USAGE);
    const env = {
      ...process.env,
      TAKES: await bucketFromEnvironment(process.env),
      sendMail: (mail) => mailerFromEnvironment(process.env)(mail), // made only when a receipt is sent
      receiptRetryMs: [], // one try: this command does not wait for a mail server that is down
    };
    console.log(await run(env, [command, await askAddress(), ...rest]));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
