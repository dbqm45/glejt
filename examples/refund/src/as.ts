import { runCli } from "@glejt/server";
import { isPerson, PEOPLE } from "./identity.js";
import { dataDirectory, prepare } from "./stage.js";

// Runs a `glejt` command as a member of staff, with a token from the stand-in
// login system. Needs `pnpm start` in another terminal.
//
//   pnpm as marta approvals list
//   pnpm as marta approvals approve <id> --digest <digest>
//   pnpm as olga ledger export --out .data/live/ledger.json

const [name = "", ...command] = process.argv.slice(2);
if (!isPerson(name) || !PEOPLE[name].staff) {
  process.stderr.write("Usage: pnpm as <marta|olga> <glejt command>\n");
  process.exit(2);
}
const login = await prepare(dataDirectory("live"));
process.exitCode = await runCli(command, {
  env: {
    GLEJT_URL: process.env["GLEJT_URL"] ?? "http://127.0.0.1:8787",
    GLEJT_TOKEN: await login.tokenFor(name),
  },
});
