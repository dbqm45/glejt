import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { startShop } from "./shop.js";
import { dataDirectory, prepare, startGlejt } from "./stage.js";

// Keeps the shop's systems and Glejt running, so that you can talk to the
// assistant (`pnpm chat`) and act as a member of staff (`pnpm as marta ...`).

const directory = dataDirectory("live");
// Glejt keeps this example's record in memory, so each start begins empty.
// Files left by an earlier start would describe a record that no longer exists.
await rm(directory, { recursive: true, force: true });
await prepare(directory);
const shopApiKey = `shop_key_${randomBytes(18).toString("hex")}`;
const shop = await startShop({ apiKey: shopApiKey });
const glejt = await startGlejt({ directory, shopUrl: shop.url, shopApiKey, port: 8787 });

process.stdout.write(
  [
    `The shop's systems are running at ${shop.url} (they answer only to their key).`,
    `Glejt is running at ${glejt.url} and is the only program that has that key.`,
    "",
    "In another terminal, from examples/refund:",
    "  pnpm chat                      talk to the assistant as the customer Anna",
    "  pnpm as marta approvals list   see what waits for approval, as Marta",
    "  pnpm as olga ledger export --out .data/live/ledger.json",
    "                                 save the record, as the auditor Olga",
    "",
    "Press Ctrl+C to stop. Nothing is kept: the next start begins empty.",
    "",
  ].join("\n"),
);

await new Promise<void>((resolve) => {
  process.once("SIGINT", resolve);
  process.once("SIGTERM", resolve);
});
await glejt.stop();
await shop.close();
process.stdout.write(
  `\nStopped. The shop paid out ${String(shop.refunds.length)} refund(s) in this session.\n`,
);
