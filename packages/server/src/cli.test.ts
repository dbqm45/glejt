import { OutcomeUnknownError } from "@glejt/core";
import {
  createEd25519Signer,
  generateEd25519KeyPair,
  verifyLedger,
  type LedgerExport,
} from "@glejt/ledger";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "./cli.js";
import { listen } from "./http.js";
import { resultOf, world, type World } from "./testing/world.js";

/** Runs the command against a server, as the given person. */
async function glejt(
  context: World | undefined,
  args: string[],
  overrides: Partial<CliIo> & { token?: string } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const { token, ...io } = overrides;
  const bearer = token ?? (await context?.approverToken());
  const code = await runCli(args, {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: { GLEJT_URL: "https://glejt.test", ...(bearer !== undefined && { GLEJT_TOKEN: bearer }) },
    readFile: () => Promise.reject(new Error("no such file")),
    writeFile: () => Promise.reject(new Error("read-only")),
    fetch: (request) =>
      context === undefined ? Promise.reject(new Error("no network")) : context.fetch(request),
    loadConfig: () => Promise.reject(new Error("no config")),
    untilStopped: () => Promise.resolve(),
    ...io,
  });
  return { code, out: out.join(""), err: err.join("") };
}

async function pending(context: World, amount = 300) {
  const client = await context.agent();
  const waiting = resultOf(
    await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount } }),
  );
  const listed = await glejt(context, ["approvals", "list", "--json"]);
  const [approval] = JSON.parse(listed.out) as { execution_id: string; action_digest: string }[];
  if (approval === undefined) throw new Error("nothing is pending");
  expect(approval.execution_id).toBe(waiting["execution_id"]);
  return { id: approval.execution_id, digest: approval.action_digest, client };
}

describe("glejt approvals", () => {
  it("says so when nothing is waiting", async () => {
    const context = await world();

    await expect(glejt(context, ["approvals", "list"])).resolves.toEqual({
      code: 0,
      out: "Nothing is waiting for your decision.\n",
      err: "",
    });
  });

  it("shows what is waiting, in words, with the commands to decide", async () => {
    const context = await world();
    const { id, digest } = await pending(context);

    const { code, out } = await glejt(context, ["approvals", "list"]);

    expect(code).toBe(0);
    expect(out).toContain("1 request is waiting for your decision.");
    expect(out).toContain("What:        refund.create (version 1.0.0)");
    expect(out).toContain('Details:     {"orderId":"ord_1","amount":300}');
    expect(out).toContain("Asked by:    cus_anna, through the agent support-assistant (2026.12)");
    expect(out).toContain(`To approve:  glejt approvals approve ${id} --digest ${digest}`);
    expect(out).toContain(`To reject:   glejt approvals reject ${id}`);
  });

  it("approves, and the operation is carried out", async () => {
    const context = await world();
    const { id, digest } = await pending(context);

    const { code, out } = await glejt(context, ["approvals", "approve", id, "--digest", digest]);

    expect(code).toBe(0);
    expect(out).toBe(
      'Approved. The operation was carried out.\nResult: {"refundId":"re_ord_1_300","amount":300}\n',
    );
    expect(context.shops.refunds).toHaveLength(1);
  });

  it("will not approve without being told which exact request", async () => {
    const context = await world();
    const { id } = await pending(context);

    const { code, err } = await glejt(context, ["approvals", "approve", id]);

    expect(code).toBe(2);
    expect(err).toContain("approve needs --digest");
    expect(context.shops.refunds).toEqual([]);
  });

  it("reports a refusal and exits with 1", async () => {
    const context = await world();
    const { id, digest } = await pending(context);

    const wrong = await glejt(context, ["approvals", "approve", id, "--digest", "0".repeat(64)]);
    const own = await glejt(context, ["approvals", "approve", id, "--digest", digest], {
      token: await context.approverToken({ sub: "cus_anna" }),
    });

    expect(wrong.code).toBe(1);
    expect(wrong.out).toMatch(/^Not approved\.\nReason: .+ \(digest_mismatch\)\n$/);
    expect(own.code).toBe(1);
    expect(own.out).toMatch(/\(self_approval\)/);
    expect(context.shops.refunds).toEqual([]);
  });

  it("says when an approved operation was not carried out after all", async () => {
    const context = await world();
    const { id, digest } = await pending(context);
    context.shops.orders.set("ord_1", { tenantId: "shop_1", customerId: "cus_anna", paid: 10 });

    const { code, out } = await glejt(context, ["approvals", "approve", id, "--digest", digest]);

    expect(code).toBe(1);
    expect(out).toBe(
      "Approved, but the operation was NOT carried out: it is no longer allowed.\n" +
        "Reason: The refund is higher than the amount paid (precondition_failed)\n",
    );
  });

  it("rejects, with a reason", async () => {
    const context = await world();
    const { id } = await pending(context);

    const first = await glejt(context, ["approvals", "reject", id, "--reason", "Duplicate"]);
    const second = await glejt(context, ["approvals", "reject", id]);

    expect(first).toMatchObject({
      code: 0,
      out: "Rejected. The operation will not be carried out.\n",
    });
    expect(second.code).toBe(1);
    expect(second.out).toMatch(/^Not rejected\.\nReason: .+ \(not_awaiting_approval\)\n$/);
    const evidence = await context.kernel.listEvidence("shop_1", id);
    expect(evidence.at(-1)).toMatchObject({ type: "rejected", detail: { reason: "Duplicate" } });
  });

  it("prints the server's answer as JSON when asked", async () => {
    const context = await world();
    const { id, digest } = await pending(context);

    const { out } = await glejt(context, [
      "approvals",
      "approve",
      id,
      "--digest",
      digest,
      "--json",
    ]);

    expect(JSON.parse(out)).toMatchObject({ status: "succeeded", execution_id: id });
  });
});

describe("glejt reconcile", () => {
  async function unknown(context: World) {
    context.shops.failWith = new OutcomeUnknownError("connection lost");
    const client = await context.agent();
    const result = resultOf(
      await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount: 50 } }),
    );
    return result["execution_id"] as string;
  }

  it("records that the operation took effect", async () => {
    const context = await world();
    const id = await unknown(context);

    const { code, out } = await glejt(context, [
      "reconcile",
      id,
      "--succeeded",
      "--output",
      '{"refundId":"re_manual","amount":50}',
    ]);

    expect({ code, out }).toEqual({ code: 0, out: "Recorded: the operation took effect.\n" });
    await expect(context.kernel.getExecution("shop_1", id)).resolves.toMatchObject({
      state: "succeeded",
      output: { refundId: "re_manual" },
    });
  });

  it("records that the operation did not take effect", async () => {
    const context = await world();
    const id = await unknown(context);

    const { code, out } = await glejt(context, ["reconcile", id, "--failed", "--message", "none"]);

    expect(code).toBe(0);
    expect(out).toBe("Recorded: the operation did not take effect. It can be asked for again.\n");
  });

  it("wants exactly one verdict, and a result that is JSON", async () => {
    const context = await world();
    const id = await unknown(context);

    const attempts = [
      ["reconcile", id],
      ["reconcile", id, "--succeeded", "--failed"],
      ["reconcile", id, "--succeeded"],
      ["reconcile", id, "--succeeded", "--output", "{nope"],
      ["reconcile"],
    ];

    for (const attempt of attempts) {
      expect((await glejt(context, attempt)).code).toBe(2);
    }
    await expect(context.kernel.getExecution("shop_1", id)).resolves.toMatchObject({
      state: "outcome_unknown",
    });
  });

  it("reports a result the operation's contract does not allow", async () => {
    const context = await world();
    const id = await unknown(context);

    const { code, out } = await glejt(context, [
      "reconcile",
      id,
      "--succeeded",
      "--output",
      '{"refundId":7}',
    ]);

    expect(code).toBe(1);
    expect(out).toMatch(/^Not recorded\.\nReason: .+ \(invalid_output\)\n$/);
  });
});

describe("glejt ledger export", () => {
  async function busy() {
    const signer = createEd25519Signer(generateEd25519KeyPair().privateKeyPem);
    const context = await world({ ledger: { signer, origin: "glejt.test/shops" } });
    const client = await context.agent();
    await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount: 50 } });
    await client.callTool({ name: "refund_create", arguments: { orderId: "ord_2", amount: 50 } });
    const auditor = await context.approverToken({ sub: "emp_olga", permissions: ["glejt:audit"] });
    return { context, auditor, publicKey: signer.publicKey };
  }

  it("saves a ledger that checks out elsewhere, down to its newest entry", async () => {
    const { context, auditor, publicKey } = await busy();
    const files = new Map<string, string>();

    const { code, out } = await glejt(context, ["ledger", "export", "--out", "ledger.json"], {
      token: auditor,
      writeFile: (path, text) => {
        files.set(path, text);
        return Promise.resolve();
      },
    });

    expect(code).toBe(0);
    expect(out).toContain("Saved 6 ledger entries to ledger.json.");
    expect(out).toContain("glejt-verify ledger.json --key <public key>");
    const report = verifyLedger(JSON.parse(files.get("ledger.json") ?? "") as LedgerExport, {
      publicKey,
    });
    // Nothing was signed yet when the export was asked for; asking signed it.
    expect(report).toMatchObject({ ok: true, entries: 6, coveredEntries: 6 });
  });

  it("prints the ledger when given no file", async () => {
    const { context, auditor } = await busy();

    const { code, out } = await glejt(context, ["ledger", "export"], { token: auditor });

    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ format: "glejt-ledger-export", tenant_id: "shop_1" });
  });

  it("is for people with the audit permission, and only for their own tenant", async () => {
    const { context, auditor } = await busy();

    const approver = await glejt(context, ["ledger", "export"]);
    const agent = await glejt(context, ["ledger", "export"], { token: await context.token() });
    const elsewhere = await glejt(context, ["ledger", "export"], {
      token: await context.approverToken({ tenant_id: "shop_2", permissions: ["glejt:audit"] }),
    });
    const post = await context.http("POST", "/v1/ledger", { token: auditor, body: {} });

    expect(approver).toMatchObject({
      code: 2,
      err: "glejt: Exporting the ledger needs glejt:audit.\n",
    });
    expect(agent.code).toBe(2);
    expect(JSON.parse(elsewhere.out)).toMatchObject({ tenant_id: "shop_2", entries: [] });
    expect(post.status).toBe(405);
  });

  it("asks for the permission the deployment chose", async () => {
    const { context, auditor } = await busy();
    const strict = await context.redeployed({ auditPermission: "ledger:read" });

    const standard = await glejt(strict, ["ledger", "export"], { token: auditor });
    const chosen = await glejt(strict, ["ledger", "export"], {
      token: await context.approverToken({ permissions: ["ledger:read"] }),
    });

    expect(standard.code).toBe(2);
    expect(chosen.code).toBe(0);
  });

  it("still hands the ledger over when it cannot be signed just now", async () => {
    const { context, auditor } = await busy();
    context.store.saveCheckpoint = () => Promise.reject(new Error("disk full"));

    const { code, out } = await glejt(context, ["ledger", "export"], { token: auditor });

    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ checkpoints: [] });
    expect(context.logs.at(-1)).toMatchObject({
      level: "error",
      message: "The ledger could not be signed before export",
    });
  });
});

describe("the token", () => {
  it("is required", async () => {
    const { code, err } = await glejt(undefined, ["approvals", "list"]);

    expect(code).toBe(2);
    expect(err).toContain("No token: set GLEJT_TOKEN or pass --token-file <path>");
  });

  it("can come from a file", async () => {
    const context = await world();
    const token = await context.approverToken();

    const { code } = await glejt(context, ["approvals", "list", "--token-file", "/run/token"], {
      env: { GLEJT_URL: "https://glejt.test" },
      readFile: (path) =>
        path === "/run/token" ? Promise.resolve(`${token}\n`) : Promise.reject(new Error(path)),
    });

    expect(code).toBe(0);
  });

  it("cannot be given on the command line, where other users of the machine could read it", async () => {
    const context = await world();
    const token = await context.approverToken();

    const { code, err } = await glejt(context, ["approvals", "list", "--token", token]);

    expect(code).toBe(2);
    expect(err).toContain("--token");
  });

  it("explains a token the server does not accept", async () => {
    const context = await world();

    const { code, err } = await glejt(context, ["approvals", "list"], {
      token: await context.token(),
    });

    expect(code).toBe(2);
    expect(err).toBe(
      "glejt: A valid token for this endpoint is required. Check that the token is current and was issued for approving, not for an agent.\n",
    );
  });
});

describe("the command itself", () => {
  it("explains itself", async () => {
    const help = await glejt(undefined, ["--help"]);

    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: glejt <command> [options]");
    expect(help.out).toContain("Glejt stands between an AI agent and operations that change");
  });

  it("prints its version", async () => {
    await expect(glejt(undefined, ["--version"])).resolves.toMatchObject({
      code: 0,
      out: "0.0.0\n",
    });
  });

  it("points to the help on a command it does not know", async () => {
    for (const args of [
      [],
      ["launch"],
      ["approvals"],
      ["approvals", "list", "extra"],
      ["--nope"],
    ]) {
      const { code, err } = await glejt(undefined, args, { token: "t" });
      expect(code).toBe(2);
      expect(err).toContain('Run "glejt --help" for how to use it.');
    }
  });

  it("says so when the server cannot be reached or is something else", async () => {
    const unreachable = await glejt(undefined, ["approvals", "list"], { token: "t" });
    const other = await glejt(undefined, ["approvals", "list"], {
      token: "t",
      fetch: () => Promise.resolve(new Response("<html>hello</html>")),
    });

    expect(unreachable).toMatchObject({
      code: 2,
      err: "glejt: Could not reach the server at https://glejt.test (no network)\n",
    });
    expect(other.err).toContain("did not answer with JSON; is it a Glejt server?");
  });

  it("will not send the token over the network unencrypted", async () => {
    const asked: string[] = [];
    const io = {
      token: "t",
      fetch: (request: Request) => {
        asked.push(request.url);
        return Promise.resolve(Response.json({ approvals: [] }));
      },
    };

    const plain = await glejt(
      undefined,
      ["approvals", "list", "--url", "http://glejt.example.com"],
      io,
    );
    const local = await glejt(
      undefined,
      ["approvals", "list", "--url", "http://localhost:9000"],
      io,
    );
    const garbage = await glejt(undefined, ["approvals", "list", "--url", "glejt"], io);

    expect(plain).toMatchObject({
      code: 2,
      err: expect.stringContaining("your token would cross the network unencrypted") as string,
    });
    expect(local.code).toBe(0);
    expect(garbage.err).toContain("glejt is not a URL");
    expect(asked).toEqual(["http://localhost:9000/v1/approvals"]);
  });

  it("uses the local default address when told nothing else", async () => {
    const asked: string[] = [];

    await glejt(undefined, ["approvals", "list"], {
      env: { GLEJT_TOKEN: "t" },
      fetch: (request) => {
        asked.push(request.url);
        return Promise.resolve(Response.json({ approvals: [] }));
      },
    });
    await glejt(undefined, ["approvals", "list", "--url", "https://glejt.example.com/"], {
      token: "t",
      fetch: (request) => {
        asked.push(request.url);
        return Promise.resolve(Response.json({ approvals: [] }));
      },
    });

    expect(asked).toEqual([
      "http://127.0.0.1:8787/v1/approvals",
      "https://glejt.example.com/v1/approvals",
    ]);
  });
});

describe("glejt serve", () => {
  it("serves agents over the network until told to stop", async () => {
    const context = await world();
    let stop = (): void => undefined;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });

    const running = glejt(undefined, ["serve", "--config", "glejt.config.mjs", "--port", "0"], {
      loadConfig: (path) =>
        path === "glejt.config.mjs" ? Promise.resolve(context.config) : Promise.reject(new Error()),
      untilStopped: () => stopped,
    });
    const port = await new Promise<number>((resolve, reject) => {
      const started = Date.now();
      const look = () => {
        const entry = context.logs.find((item) => item.message === "Glejt is listening");
        if (entry !== undefined) resolve(entry["port"] as number);
        else if (Date.now() - started > 5_000) reject(new Error("the server did not start"));
        else setTimeout(look, 10);
      };
      look();
    });
    const base = `http://127.0.0.1:${String(port)}`;

    const health = await fetch(`${base}/healthz`);
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${await context.token()}` } },
      }),
    );
    const result = resultOf(
      await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount: 50 } }),
    );
    await client.close();
    stop();
    const { code } = await running;

    expect(health.status).toBe(200);
    expect(result).toMatchObject({ status: "succeeded" });
    expect(context.shops.refunds).toHaveLength(1);
    expect(code).toBe(0);
    expect(context.logs.at(-1)).toMatchObject({ message: "Glejt is stopping" });
    await expect(fetch(`${base}/healthz`)).rejects.toThrow();
  });

  it("gives up cleanly when it cannot have the port", async () => {
    const closed: string[] = [];
    const context = await world({
      onClose: () => {
        closed.push("closed");
      },
    });
    const taken = await listen(() => Promise.resolve(new Response("other")), {
      host: "127.0.0.1",
      port: 0,
    });

    const { code, err } = await glejt(
      undefined,
      ["serve", "--config", "x.mjs", "--port", String(taken.port)],
      {
        loadConfig: () => Promise.resolve(context.config),
        untilStopped: () => new Promise(() => undefined),
      },
    );
    await taken.close();

    expect(code).toBe(2);
    expect(err).toContain(`Could not listen on 127.0.0.1:${String(taken.port)}`);
    // Housekeeping is stopped and the store released, so the process can end.
    expect(closed).toEqual(["closed"]);
  });

  it("needs a configuration it can use", async () => {
    const missing = await glejt(undefined, ["serve"]);
    const empty = await glejt(undefined, ["serve", "--config", "x.mjs"], {
      loadConfig: () => Promise.resolve(undefined),
    });
    const broken = await glejt(undefined, ["serve", "--config", "x.mjs"], {
      loadConfig: () => Promise.resolve({ register: () => undefined }),
    });
    const port = await glejt(undefined, ["serve", "--config", "x.mjs", "--port", "http"], {
      loadConfig: async () => (await world()).config,
    });

    expect(missing).toMatchObject({
      code: 2,
      err: expect.stringContaining("serve needs --config") as string,
    });
    expect(empty.err).toContain("x.mjs has no default export");
    expect(broken.err).toContain("Invalid Glejt server configuration");
    expect(port.err).toContain("--port must be a port number");
  });
});
