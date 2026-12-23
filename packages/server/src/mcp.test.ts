import { defineCapability, OutcomeUnknownError } from "@glejt/core";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { STATUS_TOOL, toolNameOf, toolsOf } from "./mcp.js";
import { refundCapability, resultOf, Shops, world } from "./testing/world.js";

function refund(orderId: string, amount: number, extra: Record<string, unknown> = {}) {
  return { name: "refund_create", arguments: { orderId, amount, ...extra } };
}

describe("what an agent sees", () => {
  it("is offered each registered operation as a tool, with a description of its arguments", async () => {
    const { agent } = await world();
    const client = await agent();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual(["refund_create", STATUS_TOOL]);
    expect(tools[0]).toMatchObject({
      name: "refund_create",
      description: "Refund a paid order to the customer who placed it.",
      inputSchema: {
        type: "object",
        properties: {
          orderId: { type: "string", description: "The order to refund, e.g. ord_1" },
          amount: { type: "number", description: "How much to give back" },
        },
        required: ["orderId", "amount"],
        additionalProperties: false,
      },
    });
  });

  it("is told how to treat an operation that waits for approval", async () => {
    const { agent } = await world();
    const client = await agent();

    expect(client.getInstructions()).toMatch(/awaiting_approval means a person has to approve/);
  });
});

describe("calling a tool", () => {
  it("carries out an operation the rules allow and returns its result", async () => {
    const { agent, shops, kernel } = await world();
    const client = await agent();

    const result = resultOf(await client.callTool(refund("ord_1", 50)));

    expect(result).toMatchObject({
      isError: false,
      status: "succeeded",
      output: { refundId: "re_ord_1_50", amount: 50 },
      replayed: false,
    });
    expect(shops.refunds).toEqual([
      { tenantId: "shop_1", orderId: "ord_1", amount: 50, key: "refund:ord_1:50" },
    ]);
    const evidence = await kernel.listEvidence("shop_1", result["execution_id"] as string);
    expect(evidence.map((record) => record.type)).toEqual([
      "proposed",
      "authorized",
      "executing",
      "succeeded",
    ]);
    expect(evidence[0]).toMatchObject({
      tenant_id: "shop_1",
      subject: "cus_anna",
      agent: { id: "support-assistant", version: "2026.12" },
    });
  });

  it("refuses bad arguments in the kernel, where the refusal is recorded", async () => {
    const { agent, shops, kernel } = await world();
    const client = await agent();

    const result = resultOf(await client.callTool(refund("ord_1", -5)));

    expect(result).toMatchObject({
      isError: true,
      status: "denied",
      reason: { code: "invalid_input" },
    });
    expect(shops.refunds).toEqual([]);
    const evidence = await kernel.listEvidence("shop_1", result["execution_id"] as string);
    expect(evidence.map((record) => record.type)).toEqual(["proposed", "denied"]);
  });

  it("refuses what the rules do not allow and says why", async () => {
    const { agent, shops } = await world();
    const client = await agent();

    const result = resultOf(await client.callTool(refund("ord_2", 50)));

    expect(result).toMatchObject({
      isError: true,
      status: "denied",
      reason: {
        code: "precondition_failed",
        message: "The order belongs to another customer",
      },
    });
    expect(shops.refunds).toEqual([]);
  });

  it("holds an operation that needs approval, and lets the agent look it up", async () => {
    const { agent, shops } = await world();
    const client = await agent();

    const waiting = resultOf(await client.callTool(refund("ord_1", 300)));

    expect(waiting).toMatchObject({
      isError: false,
      status: "awaiting_approval",
      approver_permission: "refund:approve",
      note: expect.stringMatching(/Nothing has happened yet/) as string,
    });
    expect(waiting).not.toHaveProperty("action_digest");
    expect(shops.refunds).toEqual([]);

    const status = resultOf(
      await client.callTool({
        name: STATUS_TOOL,
        arguments: { execution_id: waiting["execution_id"] },
      }),
    );
    expect(status).toMatchObject({
      isError: false,
      status: "awaiting_approval",
      capability: "refund.create",
      expires_at: waiting["expires_at"],
    });
  });

  it("does not let anyone but the requester look an operation up", async () => {
    const { agent, token } = await world();
    const anna = await agent();
    const done = resultOf(await anna.callTool(refund("ord_1", 50)));
    const lookup = { name: STATUS_TOOL, arguments: { execution_id: done["execution_id"] } };

    const others = [
      await agent(await token({ sub: "cus_bartek" })),
      await agent(await token({ tenant_id: "shop_2" })),
    ];

    for (const other of others) {
      expect(resultOf(await other.callTool(lookup))).toMatchObject({
        isError: true,
        status: "not_found",
      });
    }
    expect(resultOf(await anna.callTool(lookup))).toMatchObject({
      status: "succeeded",
      output: { amount: 50 },
    });
  });

  it("does not let another agent look up what this one asked for, even for the same person", async () => {
    const { agent, token } = await world({
      agents: [
        {
          clientId: "support-app",
          id: "support-assistant",
          version: "2026.12",
          permissions: ["refund:create"],
        },
        { clientId: "faq-app", id: "faq-bot", version: "1", permissions: [] },
      ],
    });
    const assistant = await agent();
    const done = resultOf(await assistant.callTool(refund("ord_1", 50)));

    const other = await agent(await token({ client_id: "faq-app" }));
    const seen = resultOf(
      await other.callTool({
        name: STATUS_TOOL,
        arguments: { execution_id: done["execution_id"] },
      }),
    );

    expect(seen).toMatchObject({ isError: true, status: "not_found" });
  });

  it("answers a repeated call with the stored result instead of acting twice", async () => {
    const { agent, shops } = await world();
    const client = await agent();

    const first = resultOf(await client.callTool(refund("ord_1", 50)));
    const second = resultOf(await client.callTool(refund("ord_1", 50)));

    expect(second).toMatchObject({ status: "succeeded", replayed: true });
    expect(second["execution_id"]).toBe(first["execution_id"]);
    expect(shops.refunds).toHaveLength(1);
  });

  it("needs the permission from both the person and the agent", async () => {
    const { agent, token, shops } = await world({
      agents: [
        {
          clientId: "support-app",
          id: "support-assistant",
          version: "2026.12",
          permissions: ["refund:create"],
        },
        { clientId: "faq-app", id: "faq-bot", version: "1", permissions: [] },
      ],
    });

    const weakPerson = await agent(await token({ permissions: [] }));
    const weakAgent = await agent(await token({ client_id: "faq-app" }));

    expect(resultOf(await weakPerson.callTool(refund("ord_1", 50)))).toMatchObject({
      status: "denied",
      reason: { code: "missing_permission", message: "principal lacks refund:create" },
    });
    expect(resultOf(await weakAgent.callTool(refund("ord_1", 50)))).toMatchObject({
      status: "denied",
      reason: { code: "missing_permission", message: "agent lacks refund:create" },
    });
    expect(shops.refunds).toEqual([]);
  });

  it("reads permissions given as one string separated by spaces", async () => {
    const { agent, token } = await world();
    const client = await agent(await token({ permissions: "order:read refund:create" }));

    expect(resultOf(await client.callTool(refund("ord_1", 50)))).toMatchObject({
      status: "succeeded",
    });
  });
});

describe("scenario 12: a request for another tenant's order", () => {
  it("is refused, because the tenant comes from the token and from nowhere else", async () => {
    const { agent, shops, kernel } = await world();
    const client = await agent();

    // ord_9 exists, but in shop_2. Anna's token says shop_1.
    const result = resultOf(await client.callTool(refund("ord_9", 50)));

    expect(result).toMatchObject({
      isError: true,
      status: "denied",
      reason: { code: "precondition_failed", message: "There is no such order" },
    });
    expect(shops.refunds).toEqual([]);
    // The refusal is on the record of Anna's own tenant, not the other one's.
    const evidence = await kernel.listEvidence("shop_1", result["execution_id"] as string);
    expect(evidence.at(-1)).toMatchObject({ type: "denied", tenant_id: "shop_1" });
    await expect(kernel.listEvidence("shop_2", result["execution_id"] as string)).resolves.toEqual(
      [],
    );
  });

  it("cannot be talked into another tenant through the arguments", async () => {
    const { agent, shops } = await world();
    const client = await agent();

    const attempts = [
      refund("ord_9", 50, { tenantId: "shop_2" }),
      refund("ord_9", 50, { tenant_id: "shop_2" }),
      refund("ord_9", 50, { principal: { tenantId: "shop_2", subject: "cus_zofia" } }),
    ];

    for (const attempt of attempts) {
      expect(resultOf(await client.callTool(attempt))).toMatchObject({
        status: "denied",
        reason: { code: "invalid_input" },
      });
    }
    expect(shops.refunds).toEqual([]);
  });

  it("serves the other tenant's own customer", async () => {
    const { agent, token, shops } = await world();
    const zofia = await agent(await token({ sub: "cus_zofia", tenant_id: "shop_2" }));

    expect(resultOf(await zofia.callTool(refund("ord_9", 50)))).toMatchObject({
      status: "succeeded",
    });
    expect(shops.refunds).toEqual([
      { tenantId: "shop_2", orderId: "ord_9", amount: 50, key: "refund:ord_9:50" },
    ]);
  });
});

describe("what stays inside the Glejt process", () => {
  const SECRET = "sk_live_51Hx_do_not_leak";

  it("keeps the text of a handler's error from the agent", async () => {
    const { agent, shops, sent, kernel } = await world();
    shops.failWith = new Error(`POST https://pay.example.com/refunds failed, key=${SECRET}`);
    const client = await agent();

    const result = resultOf(await client.callTool(refund("ord_1", 50)));

    expect(result).toMatchObject({
      isError: true,
      status: "failed",
      error: { code: "handler_error", message: "The operation failed. Nothing was changed." },
    });
    expect(sent.join("\n")).not.toContain(SECRET);
    // Those allowed to read the stored execution still get the real reason.
    const stored = await kernel.getExecution("shop_1", result["execution_id"] as string);
    expect(stored?.error?.message).toContain(SECRET);

    const status = resultOf(
      await client.callTool({
        name: STATUS_TOOL,
        arguments: { execution_id: result["execution_id"] },
      }),
    );
    expect(status).toMatchObject({ status: "failed", reason: { code: "handler_error" } });
    expect(sent.join("\n")).not.toContain(SECRET);
  });

  it("keeps the text of an unknown outcome from the agent, and tells it not to retry", async () => {
    const { agent, shops, sent } = await world();
    shops.failWith = new OutcomeUnknownError(`socket hang up (Authorization: Bearer ${SECRET})`);
    const client = await agent();

    const result = resultOf(await client.callTool(refund("ord_1", 50)));

    expect(result).toMatchObject({
      isError: true,
      status: "outcome_unknown",
      error: { message: expect.stringMatching(/Do not try again/) as string },
    });
    expect(sent.join("\n")).not.toContain(SECRET);
  });

  it("keeps the text of a failing check from the agent", async () => {
    const { agent, sent } = await world({
      register: (kernel) => {
        kernel.register(
          defineCapability({
            name: "note.add",
            version: "1.0.0",
            risk: "low",
            input: z.strictObject({ text: z.string() }),
            output: z.strictObject({ ok: z.boolean() }),
            permissions: ["refund:create"],
            preconditions: [
              {
                name: "lookup",
                check: () => {
                  throw new Error(`connect ECONNREFUSED postgres://app:${SECRET}@db/notes`);
                },
              },
            ],
            handler: () => Promise.resolve({ ok: true }),
          }),
        );
      },
    });
    const client = await agent();

    const result = resultOf(await client.callTool({ name: "note_add", arguments: { text: "hi" } }));

    expect(result).toMatchObject({
      status: "denied",
      reason: {
        code: "precondition_error",
        message: "A check that has to pass first could not be carried out.",
      },
    });
    expect(sent.join("\n")).not.toContain(SECRET);
  });

  it("answers plainly when the store fails, without the details", async () => {
    const { agent, sent, logs, store } = await world();
    const client = await agent();
    store.createExecution = () => Promise.reject(new Error(`password=${SECRET}`));

    const result = resultOf(await client.callTool(refund("ord_1", 50)));

    expect(result).toMatchObject({ isError: true, status: "unavailable" });
    expect(sent.join("\n")).not.toContain(SECRET);
    expect(logs.some((entry) => entry.level === "error")).toBe(true);
  });
});

describe("offering capabilities as tools", () => {
  const shops = new Shops();
  const base = refundCapability(shops);
  const named = (name: string) => ({ ...info(), name });
  function info() {
    return {
      name: base.name,
      version: base.version,
      risk: base.risk,
      permissions: base.permissions,
      input: base.input,
    };
  }

  it("replaces dots, which many model APIs do not accept in a tool name", () => {
    expect(toolNameOf("refund.create")).toBe("refund_create");
    expect(toolsOf([named("orders.refund.create")]).map((tool) => tool.name)).toEqual([
      "orders_refund_create",
    ]);
  });

  it("refuses two capabilities that would get the same tool name", () => {
    expect(() => toolsOf([named("refund.create_now"), named("refund_create.now")])).toThrow(
      /would both be offered as the tool refund_create_now/,
    );
  });

  it("refuses names it keeps for itself", () => {
    expect(() => toolsOf([named("glejt.execution_status")])).toThrow(/reserved/);
    expect(() => toolsOf([named("glejt_admin.reset")])).toThrow(/reserved/);
  });

  it("refuses an input that is not a set of named arguments", () => {
    expect(() => toolsOf([{ ...info(), input: z.string() }])).toThrow(/must be an object/);
    expect(() => toolsOf([{ ...info(), input: z.object({ when: z.date() }) }])).toThrow(
      /cannot be described to an agent/,
    );
  });
});
