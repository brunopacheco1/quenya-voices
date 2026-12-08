// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Keeps the second copy of the storage (src/mirror.js explains what and why). On the server it runs every day
// (deploy/quenya-voices-mirror.timer), with the settings of the site and of the copy:
//
//   sudo node --env-file=/etc/quenya-voices.env --env-file=/etc/quenya-voices-mirror.env mirror.js <command>
//
//   run                      bring the copy up to date
//   check                    say what a run would do, and change nothing
//   restore [--lost-at <time>] [--check]
//                            bring back into the storage what the copy has and the storage lacks. With
//                            --lost-at (for example 2026-12-07T10:00:00Z), what was already missing from the
//                            storage before that time is left out: it was deleted on purpose.
//
// If a run fails, or many objects have disappeared from the storage at once, the admins (ADMINS) get an e-mail,
// when the site's mail settings are there. The e-mail and the log hold numbers and the error only.

import { fileURLToPath } from "node:url";

import { mailerFromEnvironment } from "./src/mail.js";
import { mirror, restore } from "./src/mirror.js";
import { rawBucketFromEnvironment } from "./src/storage.js";

const USAGE = "usage: mirror.js run | check | restore [--lost-at <time>] [--check]";

const numbers = (result) => Object.entries(result).filter(([name]) => name !== "warning")
  .map(([name, value]) => `${name.replace(/_/g, " ")} ${value}`).join(", ");

// Runs one command; returns {line, warning?}.
export async function run(storage, copy, [command, ...rest]) {
  if (command === "run" || command === "check") {
    const result = await mirror(storage, copy, { check: command === "check" });
    return { line: `${command === "check" ? "a run would give" : "second copy"}: ${numbers(result)}`, warning: result.warning };
  }
  if (command === "restore") {
    const at = rest.includes("--lost-at") ? Date.parse(rest[rest.indexOf("--lost-at") + 1]) : null;
    if (Number.isNaN(at)) throw new Error(USAGE);
    const check = rest.includes("--check");
    const result = await restore(storage, copy, { lostAt: at, check });
    return { line: `${check ? "a restore would bring back" : "brought back into the storage"}: ${result.restored} objects`
      + (result.left_out ? ` (${result.left_out} left out: deleted before the loss)` : "") };
  }
  throw new Error(USAGE);
}

async function tellAdmins(env, subject, text) {
  const admins = (env.ADMINS || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (!admins.length || !env.SMTP_HOST) return;
  try {
    const send = mailerFromEnvironment(env);
    for (const to of admins) await send({ to, subject, text });
  } catch (err) {
    console.error(`the admins could not be told by e-mail: ${err?.code || err?.name || "error"}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const storage = rawBucketFromEnvironment(env, "STORAGE");
  const copy = rawBucketFromEnvironment(env, "MIRROR");
  const args = process.argv.slice(2);
  if (!storage || !copy) {
    console.error(`${storage ? "MIRROR_ENDPOINT" : "STORAGE_ENDPOINT"} is not set: there is no second copy. `
      + "Fill in /etc/quenya-voices-mirror.env (see README).");
    process.exitCode = 1;
  } else {
    try {
      const { line, warning } = await run(storage, copy, args);
      console.log(line);
      if (warning) {
        console.error(warning);
        await tellAdmins(env, "Quenya Voices: many recordings disappeared from the storage", warning);
      }
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
      if (args[0] === "run") {
        await tellAdmins(env, "Quenya Voices: the second copy of the storage failed",
          `The daily run that keeps the second copy of the storage failed:\n\n${err.message}\n\n`
          + "Until it works again, the copy gets older, and deleted accounts stay in it. On the server: journalctl -u quenya-voices-mirror");
      }
    }
  }
}
