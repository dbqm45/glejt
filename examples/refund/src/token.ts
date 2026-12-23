import { isPerson } from "./identity.js";
import { dataDirectory, prepare } from "./stage.js";

// Prints a token for one of the example's people, valid for two hours, so
// that an MCP client of your own can connect to the running example.
//
//   pnpm token anna

const [name = ""] = process.argv.slice(2);
if (!isPerson(name)) {
  process.stderr.write("Usage: pnpm token <anna|bartek|zofia|marta|olga>\n");
  process.exit(2);
}
const login = await prepare(dataDirectory("live"));
process.stdout.write(`${await login.tokenFor(name, "2h")}\n`);
