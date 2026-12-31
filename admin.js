// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// For the admin, on the server: answers a request for someone's data, or for its erasure, when that person cannot
// do it under My data themselves (their invitation was removed, or they lost their mailbox). And changes the
// e-mail address of an account, which nobody can do on the site. Check first that the request really comes from
// that person. It is a command on the server rather than a page of the site, so that an admin's sign-in on the
// site cannot show or export anybody's consent and recordings, or hand an account to another address. (Erasing
// is not only here: an admin who ends, on the site, the invitation of someone who accepted the terms chooses
// there whether their data is erased or kept.)
//
//   sudo node --env-file=/etc/quenya-voices.env admin.js show              what is kept, in numbers
//   sudo node --env-file=/etc/quenya-voices.env admin.js export <folder>   their data and recordings
//   sudo node --env-file=/etc/quenya-voices.env admin.js erase --yes       erase them (cannot be undone)
//   sudo node --env-file=/etc/quenya-voices.env admin.js keep              they asked to keep their data
//   sudo node --env-file=/etc/quenya-voices.env admin.js address --yes     give their account another address
//                                                                          (with the site stopped, see below)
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
// nobody used the account) and who now asks: from then, a published model must go within a month. (One that is not
// published yet is never published once an account in it is gone, whoever deleted it.)
// keep is for someone whose invitation was ended while their data was kept: they cannot sign in, so when an e-mail
// warns them that their account will be deleted (nobody used it, or their recordings stayed unused for 12 months),
// they answer by e-mail. keep notes that answer like a sign-in. Their recordings stay unused all the same: they
// cannot sign in to say yes to a model. (The warning about unused recordings comes with step 2 of the consent; its
// clock must then start again at this answer.)
// address is for someone who asked by e-mail, from the address their account has, to use another one: a change
// of address is only made here, on such a request. For someone who no longer has that mailbox there is none for
// now. It asks for the address the account has and then for the new one. Their consent, recordings and name stay
// as they are; the old address can no longer be used for the account, and both addresses are told by e-mail,
// always. Without --yes it changes nothing and shows the account. With --yes it runs only while the site is
// stopped (sudo systemctl stop quenya-voices, and start it again afterwards): the storage has no atomic updates,
// so the site and this command could each write what the other had just changed. If it stops half-way, run it
// again with the same two addresses.

import { mkdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { addressChangedMail, addressLeftMail, erasureMail, erasureNotice } from "./src/consent.js";
import { validEmail } from "./src/invites.js";
import { mailerFromEnvironment } from "./src/mail.js";
import { noteSignIn } from "./src/auth.js";
import { idle } from "./src/background.js";
import { bucketFromEnvironment } from "./src/storage.js";
import { changeAddress, eraseVolunteer, exportVolunteer, findVolunteer, tieOldAccounts } from "./src/worker.js";

const USAGE = "usage: admin.js show | export <folder> | erase --yes [--no-receipt] | keep | address --yes"
  + "   (each asks for the e-mail address)";

// The commands, with the options each one takes.
const OPTIONS = { show: [], export: [], erase: ["--yes", "--no-receipt"], keep: [], address: ["--yes"] };

// Stops at a command or an option it does not know: a mistyped --no-receipt must not send the receipt.
function checkUsage(command, rest) {
  if (!Object.hasOwn(OPTIONS, command)) throw new Error(USAGE);
  const unknown = rest.find((argument) => !OPTIONS[command].includes(argument));
  // export takes a folder
  if (unknown && (command !== "export" || unknown.startsWith("-"))) {
    throw new Error(`${command} has no option ${unknown}.\n${USAGE}`);
  }
}

const summary = (data) => `${data.consent ? `accepted the terms on ${data.consent.accepted_at}` : "never accepted the terms"}; `
  + `${data.invited_at ? `invited on ${data.invited_at}` : "no dated invitation"}; `
  + `${data.recordings.length} recordings with ${data.recordings.reduce((n, r) => n + r.takes.length, 0)} takes `
  + `(${data.recordings.map((r) => r.status).join(", ") || "none"}); ${data.sign_ins.length} open sign-ins`;

// Runs one command for the person with this address; returns the line to print. env needs STORAGE_KEY and
// TAKES, and sendMail for erase and address. to: the new address, for address.
export async function run(env, [command, address, ...rest], { to } = {}) {
  const email = typeof address === "string" ? address.trim().toLowerCase() : "";
  checkUsage(command, rest);
  if (!validEmail(email)) throw new Error(USAGE);
  const data = await exportVolunteer(env, email);
  if (command === "show") return `${email}: ${summary(data)}`;

  if (command === "address") {
    const fresh = typeof to === "string" ? to.trim().toLowerCase() : "";
    if (!validEmail(fresh)) throw new Error(USAGE);
    if (!rest.includes("--yes")) {
      return `${email}: ${summary(data)}.\nNothing was changed. To give this account the address ${fresh}, add --yes. `
        + `Both addresses get an e-mail. Do it only on a request that came from ${email}.`;
    }
    const changed = await changeAddress(env, email, fresh);
    if (changed.error) return `${email}: nothing was changed. ${changed.error}`;
    // This command tries each e-mail once. The address is not in what is printed about a failure: the message
    // of a mail error may hold it, and the old one is no longer kept anywhere.
    const told = [];
    const mails = [["the new address", addressChangedMail(fresh, changed)],
      ["the old address", addressLeftMail(email, changed)]];
    for (const [who, mail] of mails) {
      try {
        await env.sendMail(mail);
        told.push(`${who} was e-mailed`);
      } catch (err) {
        told.push(`${who} could NOT be e-mailed (${err?.code || err?.name || "error"}): tell them yourself`);
      }
    }
    return `${email}: the account has the address ${fresh} now. Their consent, recordings and name are as they were; `
      + `the old address can no longer be used for it (${told.join("; ")}).`
      + `${changed.invited || changed.was_invited ? "" : "\nThe new address is not invited, as the old one was not: invite it on the site if this person is to sign in."}`
      + `${changed.still_listed ? "\nThe old address is named in ADMINS or REVIEWERS: change the site's settings to the new one, or the old one keeps signing in, as someone new, and the new one cannot." : ""}`;
  }

  if (command === "keep") {
    if (!data.consent) return `${email}: never accepted the terms, or was erased: there is nothing to keep.`;
    await noteSignIn(env, email);
    return `${email}: noted, like a sign-in this month. Their data is kept; the next e-mail about an unused account `
      + "goes out after the time the Privacy Notice gives.";
  }

  if (command === "export") {
    const [folder] = rest;
    if (!folder) throw new Error(USAGE);
    await mkdir(folder, { recursive: false, mode: 0o700 });
    const volunteer = await findVolunteer(env, email);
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

// Whether the site answers on this machine, where the site's settings say it listens. A change of address is
// made while it is stopped (see the top of this file). Anything but a refused connection counts as an answer.
export function siteAnswers(env) {
  return new Promise((resolve) => {
    const socket = connect({ host: env.HOST || "127.0.0.1", port: Number(env.PORT || 8787) });
    socket.setTimeout(3000);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("timeout", () => { socket.destroy(); resolve(true); });
    socket.once("error", (err) => resolve(err.code !== "ECONNREFUSED"));
  });
}

// The addresses, typed when asked (or piped in, one on each line), never arguments: see the top of this file.
// Returns [the person's address, the new one (only when asked for)].
async function askAddresses(withNew) {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  // The lines are taken one after the other as they come: piped in, the second is there before it is asked for,
  // and a question put only then would never be answered.
  const answers = lines[Symbol.asyncIterator]();
  const ask = async (question) => {
    process.stderr.write(question);
    const { value, done } = await answers.next();
    return done ? "" : value.trim();
  };
  try {
    const address = await ask("E-mail address of the person: ");
    return [address, withNew ? await ask("Their new e-mail address: ") : undefined];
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
    checkUsage(command, rest); // before the site is stopped and the addresses are typed for nothing
    const env = {
      ...process.env,
      TAKES: await bucketFromEnvironment(process.env),
      sendMail: (mail) => mailerFromEnvironment(process.env)(mail), // made only when a receipt is sent
      receiptRetryMs: [], // one try: this command does not wait for a mail server that is down
    };
    if (command === "address" && rest.includes("--yes") && await siteAnswers(process.env)) {
      throw new Error("The site is running. A change of address is made while it is stopped, so that nothing "
        + "changes the account meanwhile:\n  sudo systemctl stop quenya-voices\n  (this command again)\n"
        + "  sudo systemctl start quenya-voices");
    }
    // what the site does at its first start of v1.0.0, in case this runs before it (addresses.js); once only
    await tieOldAccounts(env);
    const [address, to] = await askAddresses(command === "address");
    console.log(await run(env, [command, address, ...rest], { to }));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
