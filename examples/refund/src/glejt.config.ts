import { readFileSync } from "node:fs";
import { createEd25519Signer, FileCheckpointSink } from "@glejt/ledger";
import { defineConfig } from "@glejt/server";
import { ASSISTANT_APP, ASSISTANT_DOOR, ISSUER, STAFF_DOOR } from "./identity.js";
import { refundCapability } from "./refund.js";
import { shopApi } from "./shop.js";

// This file is what `glejt serve --config` runs: the whole Glejt deployment
// of the example shop. It is the only place that is given the shop's key.

function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set. Start the example with "pnpm demo" or "pnpm start".`);
  }
  return value;
}

const data = setting("GLEJT_EXAMPLE_DATA");
const shop = shopApi({ url: setting("SHOP_URL"), apiKey: setting("SHOP_API_KEY") });

export default defineConfig({
  name: "example-shop",

  register: (kernel) => {
    kernel.register(refundCapability(shop), {
      // The rules as the shop's owner set them.
      params: { autoApproveUpTo: 200, neverAbove: 5000, approvalWindowMinutes: 15 },
    });
  },

  // Who signs the tokens, and which tokens open which door. A real deployment
  // would point `jwksUri` at its login system instead of reading a file.
  auth: {
    issuer: ISSUER,
    agentAudience: ASSISTANT_DOOR,
    approverAudience: STAFF_DOOR,
    jwks: JSON.parse(readFileSync(`${data}/login-system-public-keys.json`, "utf8")) as {
      keys: Record<string, unknown>[];
    },
  },

  // The assistants that may connect, and the most each may ever do.
  agents: [
    {
      clientId: ASSISTANT_APP,
      id: "support-assistant",
      version: "1.0",
      permissions: ["refund:create"],
    },
  ],

  // The record is signed as it grows, and a copy of each signature goes to a
  // file. In production that copy belongs somewhere this server cannot change.
  ledger: {
    signer: createEd25519Signer(readFileSync(`${data}/ledger-private-key.pem`, "utf8")),
    origin: "example-shop.test/glejt",
    sinks: [new FileCheckpointSink(`${data}/checkpoints-outside-copy.jsonl`)],
  },

  // No `store` is set, so everything is kept in memory and a restart forgets
  // it. A real deployment passes `new PostgresStore(...)` from @glejt/store-postgres.

  listen: { port: Number(process.env["GLEJT_PORT"] ?? 8787) },
  maintenance: { soleInstance: true },
});
