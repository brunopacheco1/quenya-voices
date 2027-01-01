// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Keeps the second copy of the storage (src/mirror.js explains what and why). On the server it runs every day
// (deploy/quenya-voices-mirror.timer), with the settings of the site and of the copy:
//
//   sudo node --env-file=/etc/quenya-voices.env --env-file=/etc/quenya-voices-mirror.env mirror.js <command>
//
//   run                      bring the copy up to date
//   check                    say what a run would do, and change nothing
//   key                      print ERASURE_MARK_KEY for /etc/quenya-voices-mirror.env. It is derived from
//                            STORAGE_KEY (so this one command needs the site's settings only) and lets the copy
//                            check which accounts the site deleted, nothing else (src/storage.js).
//   restore [--lost-at <time>] [--keep-tests] [--check]
//                            bring back into the storage what the copy has and the storage lacks. With
//                            --lost-at (for example 2026-12-07T10:00:00Z), what was already missing from the
//                            storage before that time is left out: it was deleted on purpose. It also ends every
//                            model test and every series of trainings without a published model, because a no or a
//                            choice to leave may be lost. --keep-tests leaves those that are still in the storage
//                            alone: only when you know that no answer and no choice is lost.
//
// If a run fails, if many objects have disappeared from the storage at once, or if an object named like the
// record of a deleted account does not carry the site's mark, the admins (ADMINS) get an e-mail, when the site's
// mail settings are there. They also get one whenever a run followed deleted accounts: a deletion nobody asked
// for would otherwise go unseen. The e-mails and the log hold numbers and the error only.

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { mailerFromEnvironment, tellAdmins as tell } from "./src/mail.js";
import { mirror, restore } from "./src/mirror.js";
import { erasureMarkKey, rawBucketFromEnvironment } from "./src/storage.js";

const USAGE = "usage: mirror.js run | check | key | restore [--lost-at <time>] [--keep-tests] [--check]";

const numbers = (result) => Object.entries(result).filter(([name]) => name !== "warning")
  .map(([name, value]) => `${name.replace(/_/g, " ")} ${value}`).join(", ");

// Runs one command; returns {line, warning?, notice?}. markKey: ERASURE_MARK_KEY, for run and check.
export async function run(storage, copy, [command, ...rest], { markKey } = {}) {
  if (command === "run" || command === "check") {
    const result = await mirror(storage, copy, { check: command === "check", markKey });
    const notice = command === "run" && result.erased_accounts
      ? `Last night's run of the second copy followed ${result.erased_accounts} deleted accounts: ${result.erased} of their `
        + "files left the copy for good. If people deleted their accounts, or you erased them, all is well. If nobody "
        + "did, someone changed the storage: look at it now."
      : undefined;
    return { line: `${command === "check" ? "a run would give" : "second copy"}: ${numbers(result)}`, warning: result.warning, notice };
  }
  if (command === "restore") {
    // strict: an option it does not know stops it (a mistyped --check must not start a real restore)
    const { values: { check, "keep-tests": keepTests, "lost-at": time } } = parseArgs({
      args: rest,
      options: { check: { type: "boolean", default: false }, "keep-tests": { type: "boolean", default: false }, "lost-at": { type: "string" } },
    });
    const at = time === undefined ? null : Date.parse(time);
    if (Number.isNaN(at)) throw new Error(USAGE);
    const result = await restore(storage, copy, { lostAt: at, check, keepTests });
    const { tests_ended: tests = [], series_void: series = 0 } = result;
    return { line: `${check ? "a restore would bring back" : "brought back into the storage"}: ${result.restored} objects`
      + (result.left_out ? ` (${result.left_out} left out: deleted before the loss)` : "")
      + (tests.length || series ? `. Without a published model, so they ${check ? "would end" : "ended"}: model tests ${tests.length}, `
        + `series of trainings ${series}. An answer or a choice given after the last copy may be lost. `
        + (tests.length ? `Close these tests with the tool: ${tests.join(", ")}. ` : "")
        + (series ? "Announce a new series before the next training" : "The same models cannot be tested again") : "")
      + (result.deleted ? `. Objects ${check ? "to delete" : "deleted"} from the storage for that: ${result.deleted}` : "")
      + (result.deleted && check ? ". If you know that no answer and no choice is lost, add --keep-tests: then nothing is deleted" : "")
      + (result.notes_left_out ? `. Lost notes of who got the notice of a series, left out: ${result.notes_left_out}. The site tells these `
        + "people again if there is time before the start" : "") };
  }
  throw new Error(USAGE);
}

async function tellAdmins(env, subject, text) {
  if (env.SMTP_HOST) await tell(env, mailerFromEnvironment(env), subject, text);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const storage = rawBucketFromEnvironment(env, "STORAGE");
  const copy = rawBucketFromEnvironment(env, "MIRROR");
  const args = process.argv.slice(2);
  if (args[0] === "key") {
    // needs the site's settings only; the output is one line for /etc/quenya-voices-mirror.env
    try {
      console.log(`ERASURE_MARK_KEY=${await erasureMarkKey(env)}`);
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
  } else if (!storage || !copy) {
    console.error(`${storage ? "MIRROR_ENDPOINT" : "STORAGE_ENDPOINT"} is not set: there is no second copy. `
      + "Fill in /etc/quenya-voices-mirror.env (see README).");
    process.exitCode = 1;
  } else {
    try {
      const { line, warning, notice } = await run(storage, copy, args, { markKey: env.ERASURE_MARK_KEY });
      console.log(line);
      if (warning) {
        console.error(warning);
        await tellAdmins(env, "Quenya Voices: the second copy of the storage needs a look", warning);
      }
      if (notice) await tellAdmins(env, "Quenya Voices: the second copy followed deleted accounts", notice);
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
