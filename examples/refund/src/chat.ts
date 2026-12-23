import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { claudeAssistant, connectToGlejt, scriptedAssistant } from "./assistant.js";
import { isPerson, PEOPLE } from "./identity.js";
import { dataDirectory, prepare } from "./stage.js";

// Talk to the assistant as a customer. Needs `pnpm start` in another terminal.
//
//   pnpm chat                    the scripted assistant, as Anna
//   pnpm chat --as bartek        as another customer
//   pnpm chat --claude           Claude as the assistant (needs Claude API access)
//   pnpm chat --claude --model claude-sonnet-5-6

const { values } = parseArgs({
  options: {
    as: { type: "string", default: "anna" },
    claude: { type: "boolean", default: false },
    model: { type: "string" },
  },
});
if (!isPerson(values.as) || PEOPLE[values.as].staff) {
  process.stderr.write("--as takes a customer: anna, bartek or zofia\n");
  process.exit(2);
}

const login = await prepare(dataDirectory("live"));
const url = process.env["GLEJT_URL"] ?? "http://127.0.0.1:8787";
const glejt = await connectToGlejt({ url, token: await login.tokenFor(values.as) }).catch(() => {
  process.stderr.write(`Could not reach Glejt at ${url}. Is "pnpm start" running?\n`);
  process.exit(2);
});
const assistant = values.claude
  ? claudeAssistant(glejt, values.model === undefined ? {} : { model: values.model })
  : scriptedAssistant(glejt);

process.stdout.write(
  `You are ${values.as}, a customer of ${PEOPLE[values.as].shop}. ` +
    `Ask for a refund, for example: "80 zł for order 1001". Ctrl+C ends the chat.\n\n`,
);
const terminal = createInterface({ input: process.stdin, output: process.stdout, prompt: "You: " });
terminal.prompt();
// One message at a time, in the order they were typed, until the input ends.
for await (const message of terminal) {
  if (message.trim() !== "") {
    const answer = await assistant.answer(message);
    for (const call of answer.calls) {
      process.stdout.write(
        `  [asked Glejt: ${call.tool} ${JSON.stringify(call.arguments)} -> ${String(call.result["status"])}]\n`,
      );
    }
    process.stdout.write(`Assistant: ${answer.reply}\n\n`);
  }
  terminal.prompt();
}
process.stdout.write("\n");
await glejt.close();
