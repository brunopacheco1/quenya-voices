// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// For the admin, on the server: answers a request for someone's data, or for its erasure, when that person cannot
// do it under My data themselves (their invitation was removed, or they lost their mailbox). Check first that
// the request really comes from that person. It is a command on the server rather than a page of the site, so
// that a stolen admin sign-in cannot erase or read anybody.
//
//   sudo node --env-file=/etc/quenya-voices.env admin.js show   <e-mail>            what is kept, in numbers
//   sudo node --env-file=/etc/quenya-voices.env admin.js export <e-mail> <folder>   their data and recordings
//   sudo node --env-file=/etc/quenya-voices.env admin.js erase  <e-mail> --yes      erase them (cannot be undone)
//
// export writes my-data.json and every take, decrypted, into <folder> (which must not exist yet): send it to the
// person safely and delete it. erase does what Delete my account does.
//
// Once, when updating a site that ran release v0.1.0 (see README, "Updating from v0.1.0"):
//
//   sudo node --env-file=/etc/quenya-voices.env admin.js upgrade-storage
//
// It seals everything stored in the old format again, each object with its own name, and deletes the microphone
// check results, which the site no longer keeps.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { validEmail } from "./src/invites.js";
import { bucketFromEnvironment } from "./src/storage.js";
import { eraseVolunteer, exportVolunteer, volunteerId } from "./src/worker.js";

const USAGE = "usage: admin.js show <e-mail> | export <e-mail> <folder> | erase <e-mail> --yes | upgrade-storage";

const summary = (data) => `${data.consent ? `accepted the terms on ${data.consent.accepted_at}` : "never accepted the terms"}; `
  + `${data.invited_at ? `invited on ${data.invited_at}` : "no dated invitation"}; `
  + `${data.recordings.length} recordings with ${data.recordings.reduce((n, r) => n + r.takes.length, 0)} takes `
  + `(${data.recordings.map((r) => r.status).join(", ") || "none"}); ${data.sign_ins.length} open sign-ins`;

// Runs one command; returns the line to print. env needs STORAGE_KEY and TAKES.
export async function run(env, [command, address, ...rest]) {
  if (command === "upgrade-storage") {
    const { upgraded, current, deleted } = await env.TAKES.upgrade({ drop: ["mic-checks/"] });
    return `Storage upgraded: ${upgraded} objects sealed again with their names, ${current} already were, `
      + `${deleted} microphone check results deleted. Now restart the site: sudo systemctl restart quenya-voices`;
  }
  const email = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (!["show", "export", "erase"].includes(command) || !validEmail(email)) throw new Error(USAGE);
  const data = await exportVolunteer(env, email);
  if (command === "show") return `${email}: ${summary(data)}`;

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
    return `${email}: ${summary(data)}.\nNothing was erased. To erase all of it and end the invitation, add --yes.`;
  }
  const deleted = await eraseVolunteer(env, email);
  return `${email}: erased (${deleted} stored objects deleted, invitation and sign-ins ended).`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const env = { ...process.env, TAKES: await bucketFromEnvironment(process.env) };
    console.log(await run(env, process.argv.slice(2)));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
