import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resultOf } from "./testing/world.js";

// Glejt as it is deployed: the built program, in its own process, in front of
// a payment provider that wants a key. The test plays the other three parts:
// the provider, the agent and the person who approves.

const run = promisify(execFile);
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const CONFIG = fileURLToPath(new URL("./testing/fixtures/payments.config.mjs", import.meta.url));

/** The payment provider's key. Only the Glejt process is given it. */
const PAYMENTS_KEY = `sk_live_${randomBytes(18).toString("hex")}`;

interface Payment {
  readonly orderId: string;
  readonly amount: number;
  readonly key: string;
}

const payments: Payment[] = [];
const turnedAway: (string | undefined)[] = [];
/** Everything that reached the agent or the approver from Glejt, as text. */
const received: string[] = [];
let provider: Server;
let paymentsUrl = "";
let glejt: ChildProcess;
let glejtUrl = "";
let glejtLog = "";
let exited: Promise<number | null>;
let sign: (claims: Record<string, unknown>) => Promise<string>;

beforeAll(async () => {
  await run("pnpm", ["--filter", "@glejt/server...", "build"], { cwd: PACKAGE });

  provider = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${PAYMENTS_KEY}`) {
        turnedAway.push(req.headers.authorization);
        res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
        return;
      }
      const { orderId, amount } = JSON.parse(body) as { orderId: string; amount: number };
      if (orderId === "ord_broken") {
        res.writeHead(500, { "content-type": "application/json" }).end('{"error":"boom"}');
        return;
      }
      const key = String(req.headers["idempotency-key"]);
      if (!payments.some((payment) => payment.key === key)) payments.push({ orderId, amount, key });
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ refundId: `re_${orderId}`, amount }));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  paymentsUrl = `http://127.0.0.1:${String((provider.address() as AddressInfo).port)}`;

  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "key-1", alg: "ES256" };
  sign = (claims) =>
    new SignJWT({ iss: "https://login.example.com/", tenant_id: "shop_1", ...claims })
      .setProtectedHeader({ alg: "ES256", kid: "key-1" })
      .setExpirationTime("5m")
      .sign(privateKey);

  glejt = spawn(process.execPath, [BIN, "serve", "--config", CONFIG, "--port", "0"], {
    // Nothing is inherited: the process gets exactly what is listed here.
    env: {
      PATH: process.env["PATH"],
      PAYMENTS_URL: paymentsUrl,
      PAYMENTS_API_KEY: PAYMENTS_KEY,
      GLEJT_TEST_JWKS: JSON.stringify({ keys: [jwk] }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  exited = new Promise((resolve) => glejt.once("exit", resolve));
  glejtUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Glejt did not start:\n${glejtLog}`));
    }, 15_000);
    glejt.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      glejtLog += chunk;
      const port = /"message":"Glejt is listening".*?"port":(\d+)/.exec(glejtLog)?.[1];
      if (port !== undefined) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${port}`);
      }
    });
    void exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`Glejt exited with ${String(code)}:\n${glejtLog}`));
    });
  });
}, 120_000);

afterAll(async () => {
  glejt.kill("SIGKILL");
  await new Promise((resolve) => provider.close(resolve));
});

function agentToken() {
  return sign({
    aud: "glejt-agents",
    sub: "cus_anna",
    permissions: ["refund:create"],
    client_id: "support-app",
  });
}

function approverToken() {
  return sign({ aud: "glejt-approvals", sub: "emp_marta", permissions: ["refund:approve"] });
}

/** A stock MCP client, connected the way an agent's host application would connect it. */
async function agent() {
  const token = await agentToken();
  const client = new Client({ name: "support-assistant", version: "2026.12" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${glejtUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        received.push(JSON.stringify([...response.headers]));
        void response
          .clone()
          .text()
          .then((text) => received.push(text))
          .catch(() => undefined);
        return response;
      },
    }),
  );
  return client;
}

/** The `glejt` command, run by the person who approves. */
async function command(...args: string[]) {
  const result = await run(process.execPath, [BIN, ...args], {
    env: { PATH: process.env["PATH"], GLEJT_URL: glejtUrl, GLEJT_TOKEN: await approverToken() },
  }).catch((error: unknown) => error as { stdout: string; stderr: string; code: number });
  received.push(result.stdout, result.stderr);
  return { out: result.stdout, code: "code" in result ? result.code : 0 };
}

const refund = (orderId: string, amount: number) => ({
  name: "refund_create",
  arguments: { orderId, amount },
});

describe("a refund, by an MCP client that can reach nothing but Glejt", () => {
  it("is paid out at once when it is small", async () => {
    const client = await agent();

    const { tools } = await client.listTools();
    const result = resultOf(await client.callTool(refund("ord_1", 50)));

    expect(tools.map((tool) => tool.name)).toContain("refund_create");
    expect(result).toMatchObject({ status: "succeeded", output: { refundId: "re_ord_1" } });
    expect(payments).toEqual([{ orderId: "ord_1", amount: 50, key: "refund:ord_1:50" }]);
  });

  it("waits for a person when it is large, and is paid out once they approve", async () => {
    const client = await agent();

    const waiting = resultOf(await client.callTool(refund("ord_2", 300)));
    expect(waiting).toMatchObject({ status: "awaiting_approval" });
    expect(payments).toHaveLength(1);

    const listed = await command("approvals", "list", "--json");
    const [approval] = JSON.parse(listed.out) as { execution_id: string; action_digest: string }[];
    expect(approval?.execution_id).toBe(waiting["execution_id"]);
    const approved = await command(
      "approvals",
      "approve",
      approval?.execution_id ?? "",
      "--digest",
      approval?.action_digest ?? "",
    );

    expect(approved).toMatchObject({
      code: 0,
      out: expect.stringContaining("Approved. The operation was carried out.") as string,
    });
    expect(payments).toEqual([
      { orderId: "ord_1", amount: 50, key: "refund:ord_1:50" },
      { orderId: "ord_2", amount: 300, key: "refund:ord_2:300" },
    ]);
    const status = resultOf(
      await client.callTool({
        name: "glejt_execution_status",
        arguments: { execution_id: waiting["execution_id"] },
      }),
    );
    expect(status).toMatchObject({ status: "succeeded", output: { amount: 300 } });
  });

  it("cannot be approved with the agent's own token", async () => {
    const client = await agent();
    const waiting = resultOf(await client.callTool(refund("ord_3", 400)));

    const response = await fetch(
      `${glejtUrl}/v1/approvals/${waiting["execution_id"] as string}/approve`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await agentToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action_digest: "0".repeat(64) }),
      },
    );

    expect(response.status).toBe(401);
    expect(payments).toHaveLength(2);
  });
});

describe("scenario 13: calling the payment system around Glejt", () => {
  it("is impossible, because the agent has no credentials for it", async () => {
    const paid = payments.length;
    const call = (authorization?: string) =>
      fetch(`${paymentsUrl}/refunds`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization !== undefined && { authorization }),
        },
        body: JSON.stringify({ orderId: "ord_1", amount: 5_000 }),
      });

    // All the agent holds is the token that lets it talk to Glejt.
    const attempts = [await call(), await call(`Bearer ${await agentToken()}`)];

    expect(attempts.map((response) => response.status)).toEqual([401, 401]);
    expect(payments).toHaveLength(paid);
  });

  it("stays impossible: the key never leaves the Glejt process, even in an error that quotes it", async () => {
    const client = await agent();

    const failed = resultOf(await client.callTool(refund("ord_broken", 20)));
    const status = resultOf(
      await client.callTool({
        name: "glejt_execution_status",
        arguments: { execution_id: failed["execution_id"] },
      }),
    );
    await client.listTools();
    await command("approvals", "list");
    await fetch(`${glejtUrl}/healthz`).then(async (response) =>
      received.push(await response.text()),
    );

    expect(failed).toMatchObject({
      isError: true,
      status: "failed",
      error: { code: "handler_error", message: "The operation failed. Nothing was changed." },
    });
    expect(status).toMatchObject({ status: "failed" });
    // The provider saw the key on every call Glejt made, so the key is in use...
    expect(turnedAway).not.toContain(`Bearer ${PAYMENTS_KEY}`);
    expect(received.length).toBeGreaterThan(10);
    // ...and it is in nothing that came back to the agent or the approver, nor in the log.
    expect(received.join("\n")).not.toContain(PAYMENTS_KEY);
    expect(glejtLog).not.toContain(PAYMENTS_KEY);
  });
});

describe("stopping", () => {
  it("ends cleanly when asked to", async () => {
    glejt.kill("SIGTERM");

    await expect(exited).resolves.toBe(0);
    expect(glejtLog).toContain('"message":"Glejt is stopping"');
    await expect(fetch(`${glejtUrl}/healthz`)).rejects.toThrow();
  });
});
