import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { defineCapability } from "../capability.js";
import { OutcomeUnknownError } from "../errors.js";
import type { AgentIdentity, Principal } from "../identity.js";
import { createKernel, type Kernel, type Outcome, type Proposal } from "../kernel.js";
import { canTransition, type ExecutionState } from "../state.js";
import type { Store } from "../store.js";
import { anna, assistant, FakeShop, refundCapability, refundParams } from "./refund.js";

function refund(orderId: string, amount: number, overrides: Partial<Proposal> = {}): Proposal {
  return {
    capability: "refund.create",
    input: { orderId, amount },
    principal: anna,
    agent: assistant,
    ...overrides,
  };
}

async function trail(kernel: Kernel, outcome: Outcome, tenantId = anna.tenantId) {
  const records = await kernel.listEvidence(tenantId, outcome.executionId);
  return records.map((record) => record.type);
}

function expectDenied(
  outcome: Outcome,
  code: string,
): asserts outcome is Outcome & { status: "denied" } {
  expect(outcome).toMatchObject({ status: "denied", reason: { code } });
}

/**
 * What a kernel must do whatever store it runs on. `makeStore` returns an
 * empty store each time it is called.
 */
export function kernelSuite(
  name: string,
  makeStore: () => Promise<Store>,
  options: { readonly propertyRuns?: number } = {},
): void {
  async function setup(options: { timeoutMs?: number } = {}) {
    const shop = new FakeShop();
    const store = await makeStore();
    let ids = 0;
    let clock = Date.parse("2026-12-23T10:00:00.000Z");
    const kernel = createKernel({
      store,
      newId: () => `id_${String((ids += 1))}`,
      now: () => new Date((clock += 1_000)),
      ...(options.timeoutMs !== undefined && { defaultTimeoutMs: options.timeoutMs }),
    });
    kernel.register(refundCapability(shop), { params: refundParams });
    return { shop, kernel, store };
  }

  describe(`${name}: refund scenarios from the MVP plan`, () => {
    it("1. a refund below the threshold runs automatically and leaves a full trail", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_1", 50, { requestId: "req_1" }));

      expect(outcome).toEqual({
        status: "succeeded",
        executionId: "id_1",
        output: { refundId: "re_1", amount: 50 },
        replayed: false,
      });
      expect(shop.calls).toEqual(["refund:ord_1:50"]);

      const records = await kernel.listEvidence("shop_1", "id_1");
      expect(records.map((record) => record.type)).toEqual([
        "proposed",
        "authorized",
        "executing",
        "succeeded",
      ]);
      expect(records.map((record) => record.seq)).toEqual([1, 2, 3, 4]);
      for (const record of records) {
        expect(record).toMatchObject({
          schema_version: 1,
          tenant_id: "shop_1",
          subject: "cus_anna",
          agent: { id: "support-assistant", version: "2026.12" },
          capability: { name: "refund.create", version: "1.0.0" },
          request_id: "req_1",
        });
        expect(record.action_digest).toMatch(/^[0-9a-f]{64}$/);
        expect(record.action_digest).toBe(records[0]?.action_digest);
      }
      expect(records[1]?.detail).toEqual({
        checks: {
          permissions: ["refund:create"],
          preconditions: ["order_exists", "order_belongs_to_customer", "amount_within_paid"],
          policy: "auto",
        },
      });
      const timestamps = records.map((record) => record.ts);
      expect(timestamps).toEqual([...timestamps].sort());

      await expect(kernel.getExecution("shop_1", "id_1")).resolves.toMatchObject({
        state: "succeeded",
        input: { orderId: "ord_1", amount: 50 },
        output: { refundId: "re_1", amount: 50 },
        idempotencyKey: "refund:ord_1:50",
      });
    });

    it("3. an unverified customer is refused", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(
        refund("ord_1", 50, { principal: { ...anna, verified: false } }),
      );

      expectDenied(outcome, "unverified_principal");
      expect(shop.calls).toEqual([]);
      expect(await trail(kernel, outcome)).toEqual(["proposed", "denied"]);
    });

    it("4. an agent without the permission is refused, whatever the customer may do", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(
        refund("ord_1", 50, { agent: { ...assistant, permissions: ["order:read"] } }),
      );

      expectDenied(outcome, "missing_permission");
      expect(outcome.reason.message).toBe("agent lacks refund:create");
      expect(shop.calls).toEqual([]);
      expect(await trail(kernel, outcome)).toEqual(["proposed", "denied"]);
    });

    it("5. a repeated request runs once and returns the same result", async () => {
      const { shop, kernel } = await setup();

      const first = await kernel.propose(refund("ord_1", 50));
      const second = await kernel.propose(refund("ord_1", 50));

      expect(second).toEqual({ ...first, replayed: true });
      expect(shop.calls).toEqual(["refund:ord_1:50"]);
      expect(shop.refunds.size).toBe(1);
      expect(await trail(kernel, first)).toEqual([
        "proposed",
        "authorized",
        "executing",
        "succeeded",
        "duplicate_request",
      ]);
    });

    it("6. a refund for an order that does not exist is refused with the reason", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_missing", 50));

      expectDenied(outcome, "precondition_failed");
      expect(outcome.reason.message).toBe("Order ord_missing does not exist");
      expect(shop.calls).toEqual([]);
    });

    it("7. a refund above the limit is refused by policy and the refusal is on record", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_3", 2_000));

      expectDenied(outcome, "policy_denied");
      expect(shop.calls).toEqual([]);
      const records = await kernel.listEvidence("shop_1", outcome.executionId);
      expect(records.map((record) => record.type)).toEqual(["proposed", "denied"]);
      expect(records[1]?.detail).toEqual({
        reason: { code: "policy_denied", message: "The amount is above the refund limit" },
      });
      await expect(kernel.getExecution("shop_1", outcome.executionId)).resolves.toMatchObject({
        state: "denied",
        error: { code: "policy_denied" },
      });
    });
  });

  describe("refusals", () => {
    it("refuses a capability that is not registered", async () => {
      const { kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_1", 50, { capability: "payout.create" }));

      expectDenied(outcome, "unknown_capability");
      const [record] = await kernel.listEvidence("shop_1", outcome.executionId);
      expect(record).toMatchObject({
        capability: { name: "payout.create", version: null },
        action_digest: null,
      });
    });

    it.each<[name: string, input: unknown]>([
      ["a missing field", { orderId: "ord_1" }],
      ["a wrong type", { orderId: "ord_1", amount: "50" }],
      ["a negative amount", { orderId: "ord_1", amount: -5 }],
      ["an extra field", { orderId: "ord_1", amount: 50, approved: true }],
      ["no input at all", undefined],
      ["a string of JSON", '{"orderId":"ord_1","amount":50}'],
    ])("refuses input with %s", async (_name, input) => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_1", 50, { input }));

      expectDenied(outcome, "invalid_input");
      expect(shop.calls).toEqual([]);
      const execution = await kernel.getExecution("shop_1", outcome.executionId);
      expect(execution).toMatchObject({ input: null, actionDigest: null });
    });

    it("refuses when the customer lacks the permission and says who lacks what", async () => {
      const { kernel } = await setup();

      const outcome = await kernel.propose(
        refund("ord_1", 50, {
          principal: { ...anna, permissions: [] },
          agent: { ...assistant, permissions: [] },
        }),
      );

      expectDenied(outcome, "missing_permission");
      expect(outcome.reason.message).toBe(
        "principal lacks refund:create; agent lacks refund:create",
      );
    });

    it("refuses a refund for another customer's order", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_2", 50));

      expectDenied(outcome, "precondition_failed");
      expect(outcome.reason.message).toBe("The order belongs to a different customer");
      const records = await kernel.listEvidence("shop_1", outcome.executionId);
      expect(records[1]?.detail).toMatchObject({ precondition: "order_belongs_to_customer" });
      expect(shop.calls).toEqual([]);
    });

    it("refuses a refund higher than the amount paid", async () => {
      const { kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_1", 501));

      expectDenied(outcome, "precondition_failed");
      expect(outcome.reason.message).toBe("The refund is higher than the amount paid");
    });

    it("refuses when a precondition or the policy throws", async () => {
      const kernel = createKernel({ store: await makeStore() });
      let calls = 0;
      const base = {
        version: "1.0.0",
        risk: "low",
        input: z.object({}),
        output: z.object({}),
        permissions: ["refund:create"],
        handler: () => {
          calls += 1;
          return Promise.resolve({});
        },
      } as const;
      kernel.register(
        defineCapability({
          ...base,
          name: "broken.precondition",
          preconditions: [
            {
              name: "lookup",
              check: () => {
                throw new Error("database is down");
              },
            },
          ],
        }),
      );
      kernel.register(
        defineCapability({
          ...base,
          name: "broken.policy",
          policy: () => Promise.reject(new Error("rules engine is down")),
        }),
      );

      const first = await kernel.propose(
        refund("x", 1, { capability: "broken.precondition", input: {} }),
      );
      const second = await kernel.propose(
        refund("x", 1, { capability: "broken.policy", input: {} }),
      );

      expectDenied(first, "precondition_error");
      expect(first.reason.message).toBe("database is down");
      expectDenied(second, "policy_error");
      expect(calls).toBe(0);
    });

    it("throws for a proposal it could not even record", async () => {
      const { kernel } = await setup();

      await expect(
        kernel.propose(refund("ord_1", 50, { principal: { ...anna, tenantId: "" } })),
      ).rejects.toThrow("Malformed proposal: invalid principal.tenantId");
      await expect(
        kernel.propose({ capability: "refund.create", input: {} } as unknown as Proposal),
      ).rejects.toThrow(/principal\.tenantId.*agent\.id/);
    });
  });

  describe("approval", () => {
    it("suspends a refund above the automatic threshold without running it", async () => {
      const { shop, kernel } = await setup();

      const outcome = await kernel.propose(refund("ord_1", 300));

      expect(outcome).toEqual({
        status: "awaiting_approval",
        executionId: "id_1",
        actionDigest: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
        approverPermission: "refund:approve",
        // The test clock ticks one second per reading; the policy allows one hour.
        expiresAt: "2026-12-23T11:00:02.000Z",
      });
      expect(shop.calls).toEqual([]);
      const records = await kernel.listEvidence("shop_1", "id_1");
      expect(records.map((record) => record.type)).toEqual(["proposed", "awaiting_approval"]);
      expect(records[1]?.detail).toMatchObject({
        approver_permission: "refund:approve",
        expires_at: "2026-12-23T11:00:02.000Z",
      });
    });

    it("does not start a second execution while the first awaits approval", async () => {
      const { shop, kernel } = await setup();
      const first = await kernel.propose(refund("ord_1", 300));

      const second = await kernel.propose(refund("ord_1", 300));

      expectDenied(second, "idempotency_in_progress");
      const records = await kernel.listEvidence("shop_1", second.executionId);
      expect(records[1]?.detail).toMatchObject({ held_by: first.executionId });
      expect(shop.calls).toEqual([]);
    });
  });

  describe("idempotency", () => {
    it("runs once when the same request arrives twice at the same moment", async () => {
      const { shop, kernel } = await setup();

      const outcomes = await Promise.all([
        kernel.propose(refund("ord_1", 50)),
        kernel.propose(refund("ord_1", 50)),
        kernel.propose(refund("ord_1", 50)),
      ]);

      expect(shop.calls).toEqual(["refund:ord_1:50"]);
      const ran = outcomes.filter((item) => item.status === "succeeded" && !item.replayed);
      expect(ran).toHaveLength(1);
      // The others either came while it was running, or after and got its result.
      for (const outcome of outcomes.filter((item) => !ran.includes(item))) {
        if (outcome.status === "succeeded") {
          expect(outcome).toEqual({ ...ran[0], replayed: true });
        } else {
          expectDenied(outcome, "idempotency_in_progress");
        }
      }
    });

    it("treats a different amount as a different operation", async () => {
      const { shop, kernel } = await setup();

      await kernel.propose(refund("ord_1", 50));
      const outcome = await kernel.propose(refund("ord_1", 60));

      expect(outcome).toMatchObject({ status: "succeeded", replayed: false });
      expect(shop.calls).toEqual(["refund:ord_1:50", "refund:ord_1:60"]);
    });

    it("does not hand one agent the result of another agent's operation", async () => {
      const { shop, kernel } = await setup();
      await kernel.propose(refund("ord_1", 50));

      const outcome = await kernel.propose(
        refund("ord_1", 50, { agent: { ...assistant, id: "other-assistant" } }),
      );

      expectDenied(outcome, "idempotency_conflict");
      expect(shop.calls).toHaveLength(1);
    });

    it("does not replay a result to a caller who has since lost the permission", async () => {
      const { kernel } = await setup();
      await kernel.propose(refund("ord_1", 50));

      const outcome = await kernel.propose(
        refund("ord_1", 50, { principal: { ...anna, permissions: [] } }),
      );

      expectDenied(outcome, "missing_permission");
    });

    it("frees the key when a request is refused, so a corrected one can run", async () => {
      const { shop, kernel } = await setup();
      shop.orders.set("ord_9", { customerId: "cus_bartek", paidAmount: 100 });
      const refused = await kernel.propose(refund("ord_9", 50));
      expectDenied(refused, "precondition_failed");

      shop.orders.set("ord_9", { customerId: "cus_anna", paidAmount: 100 });
      const outcome = await kernel.propose(refund("ord_9", 50));

      expect(outcome).toMatchObject({ status: "succeeded", replayed: false });
    });
  });

  describe("execution", () => {
    it("records a failure and allows another attempt", async () => {
      const { shop, kernel } = await setup();
      shop.failure = () => Promise.reject(new Error("card network rejected the request"));

      const failed = await kernel.propose(refund("ord_1", 50));

      expect(failed).toEqual({
        status: "failed",
        executionId: "id_1",
        error: { code: "handler_error", message: "card network rejected the request" },
      });
      expect(await trail(kernel, failed)).toEqual([
        "proposed",
        "authorized",
        "executing",
        "failed",
      ]);

      shop.failure = undefined;
      const retried = await kernel.propose(refund("ord_1", 50));
      expect(retried).toMatchObject({ status: "succeeded", replayed: false });
      expect(shop.refunds.size).toBe(1);
    });

    it("keeps the key when the handler cannot tell whether the refund went through", async () => {
      const { shop, kernel } = await setup();
      shop.failure = () => Promise.reject(new OutcomeUnknownError("connection lost mid-request"));

      const unknown = await kernel.propose(refund("ord_1", 50));

      expect(unknown).toEqual({
        status: "outcome_unknown",
        executionId: "id_1",
        error: { code: "outcome_unknown", message: "connection lost mid-request" },
      });

      shop.failure = undefined;
      const again = await kernel.propose(refund("ord_1", 50));
      expectDenied(again, "idempotency_outcome_unknown");
      expect(shop.calls).toHaveLength(1);
    });

    it("stops waiting at the time limit, signals the handler and records an unknown outcome", async () => {
      const kernel = createKernel({ store: await makeStore(), defaultTimeoutMs: 20 });
      let aborted = false;
      kernel.register(
        defineCapability({
          name: "slow.op",
          version: "1.0.0",
          risk: "low",
          input: z.object({}),
          output: z.object({}),
          permissions: ["refund:create"],
          handler: (_input, { signal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                aborted = true;
                reject(new Error("aborted"));
              });
            }),
        }),
      );

      const outcome = await kernel.propose(refund("x", 1, { capability: "slow.op", input: {} }));

      expect(outcome).toMatchObject({ status: "outcome_unknown", error: { code: "timeout" } });
      expect(aborted).toBe(true);
      expect(await trail(kernel, outcome)).toEqual([
        "proposed",
        "authorized",
        "executing",
        "outcome_unknown",
      ]);
    });

    it("records an unknown outcome when the handler returns something off-contract", async () => {
      const kernel = createKernel({ store: await makeStore() });
      kernel.register(
        defineCapability({
          name: "sloppy.op",
          version: "1.0.0",
          risk: "low",
          input: z.object({}),
          output: z.object({ id: z.string() }),
          permissions: ["refund:create"],
          handler: () => Promise.resolve({ id: 42 } as unknown as { id: string }),
        }),
      );

      const outcome = await kernel.propose(refund("x", 1, { capability: "sloppy.op", input: {} }));

      expect(outcome).toMatchObject({
        status: "outcome_unknown",
        error: { code: "invalid_output" },
      });
    });

    it("passes the handler validated input, params and the idempotency key", async () => {
      const kernel = createKernel({ store: await makeStore() });
      const seen: unknown[] = [];
      kernel.register(
        defineCapability({
          name: "note.add",
          version: "1.0.0",
          risk: "low",
          input: z.object({ text: z.string().trim(), pinned: z.boolean().default(false) }),
          output: z.object({ ok: z.boolean() }),
          params: z.object({ maxLength: z.number().default(280) }),
          permissions: ["refund:create"],
          idempotencyKey: ({ input }) => `note:${input.text}`,
          handler: (input, context) => {
            seen.push(input, context.params, context.idempotencyKey, context.executionId);
            return Promise.resolve({ ok: true });
          },
        }),
        { params: {} },
      );

      const outcome = await kernel.propose(
        refund("x", 1, { capability: "note.add", input: { text: "  hello  " } }),
      );

      expect(outcome.status).toBe("succeeded");
      expect(seen).toEqual([
        { text: "hello", pinned: false },
        { maxLength: 280 },
        "note:hello",
        outcome.executionId,
      ]);
    });

    it("stores hashes of inputs and outputs in evidence, never the data", async () => {
      const { kernel } = await setup();

      const outcome = await kernel.propose(
        refund("ord_1", 50, { input: { orderId: "ord_1", amount: 50, reason: "SECRET-NOTE" } }),
      );

      const records = await kernel.listEvidence("shop_1", outcome.executionId);
      expect(JSON.stringify(records)).not.toContain("SECRET-NOTE");
      expect(JSON.stringify(records)).not.toContain("re_1");
      expect(records[0]?.detail["input_hash"]).toMatch(/^[0-9a-f]{64}$/);
      expect(records[3]?.detail["output_hash"]).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe("action digest", () => {
    async function digestOf(kernel: Kernel, proposal: Proposal) {
      const outcome = await kernel.propose(proposal);
      const [record] = await kernel.listEvidence(proposal.principal.tenantId, outcome.executionId);
      return record?.action_digest;
    }

    it("is the same for the same proposal, whatever the order of its fields", async () => {
      const first = await digestOf((await setup()).kernel, refund("ord_1", 50));
      const second = await digestOf(
        (await setup()).kernel,
        refund("ord_1", 50, { input: { amount: 50, orderId: "ord_1" } }),
      );

      expect(first).toBeDefined();
      expect(second).toBe(first);
    });

    it("changes when any part of the proposal changes", async () => {
      const variants: Proposal[] = [
        refund("ord_1", 50),
        refund("ord_1", 51),
        refund("ord_3", 50),
        refund("ord_1", 50, { input: { orderId: "ord_1", amount: 50, reason: "damaged" } }),
        refund("ord_1", 50, { principal: { ...anna, subject: "cus_bartek" } }),
        refund("ord_1", 50, { principal: { ...anna, tenantId: "shop_2" } }),
        refund("ord_1", 50, { agent: { ...assistant, id: "other-assistant" } }),
        refund("ord_1", 50, { agent: { ...assistant, version: "2027.01" } }),
      ];

      const digests: unknown[] = [];
      for (const proposal of variants) {
        digests.push(await digestOf((await setup()).kernel, proposal));
      }

      expect(new Set(digests).size).toBe(variants.length);
    });

    it("changes when the organization's settings change", async () => {
      const usual = await digestOf((await setup()).kernel, refund("ord_1", 50));
      const strict = createKernel({ store: await makeStore() });
      strict.register(refundCapability(new FakeShop()), {
        params: { ...refundParams, autoApproveUpTo: 10 },
      });
      const changed = await digestOf(strict, refund("ord_1", 50));

      expect(changed).not.toBe(usual);
    });
  });

  describe("tenants", () => {
    it("does not show one tenant's executions or evidence to another", async () => {
      const { kernel } = await setup();
      const outcome = await kernel.propose(refund("ord_1", 50));

      await expect(kernel.getExecution("shop_2", outcome.executionId)).resolves.toBeUndefined();
      await expect(kernel.listEvidence("shop_2", outcome.executionId)).resolves.toEqual([]);
    });

    it("keeps idempotency keys of different tenants apart", async () => {
      const { shop, kernel } = await setup();
      await kernel.propose(refund("ord_1", 50));

      const other = await kernel.propose(
        refund("ord_1", 50, { principal: { ...anna, tenantId: "shop_2" } }),
      );

      expect(other).toMatchObject({ status: "succeeded", replayed: false });
      expect(shop.calls).toHaveLength(2);
    });
  });

  describe("registration", () => {
    it("lists what is registered, without the parts that do the work", async () => {
      const { kernel } = await setup();

      const [info, ...rest] = kernel.listCapabilities();

      expect(rest).toEqual([]);
      expect(info).toEqual({
        name: "refund.create",
        version: "1.0.0",
        description: "Refund a paid order to the customer.",
        risk: "high",
        permissions: ["refund:create"],
        input: expect.anything() as unknown,
      });
      expect(info?.input.safeParse({ orderId: "ord_1", amount: 5 }).success).toBe(true);
      expect(info?.input.safeParse({ orderId: "ord_1" }).success).toBe(false);
    });

    it("refuses a second capability with the same name", async () => {
      const { shop, kernel } = await setup();

      expect(() => {
        kernel.register(refundCapability(shop), { params: refundParams });
      }).toThrow(/already registered/);
    });

    it("refuses settings that do not match the params schema", async () => {
      const kernel = createKernel({ store: await makeStore() });

      expect(() => {
        kernel.register(refundCapability(new FakeShop()), {
          params: { autoApproveUpTo: -1, maxAmount: 1_000 },
        });
      }).toThrow(/Invalid params for capability refund\.create: autoApproveUpTo/);
    });

    it("shares a store between kernels, so a restart-like second kernel sees earlier results", async () => {
      const store = await makeStore();
      const shop = new FakeShop();
      const first = createKernel({ store });
      first.register(refundCapability(shop), { params: refundParams });
      const original = await first.propose(refund("ord_1", 50));

      const second = createKernel({ store });
      second.register(refundCapability(shop), { params: refundParams });
      const repeated = await second.propose(refund("ord_1", 50));

      expect(repeated).toEqual({ ...original, replayed: true });
      expect(shop.calls).toHaveLength(1);
    });
  });

  describe("invariants, for arbitrary sequences of proposals", () => {
    const principal: fc.Arbitrary<Principal> = fc.record({
      tenantId: fc.constantFrom("shop_1", "shop_2"),
      subject: fc.constantFrom("cus_anna", "cus_bartek"),
      verified: fc.boolean(),
      permissions: fc.subarray(["refund:create", "order:read"]),
    });
    const agent: fc.Arbitrary<AgentIdentity> = fc.record({
      id: fc.constantFrom("support-assistant", "other-assistant"),
      version: fc.constant("1"),
      permissions: fc.subarray(["refund:create", "order:read"]),
    });
    const input = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          orderId: fc.constantFrom("ord_1", "ord_2", "ord_3", "ord_missing"),
          amount: fc.oneof(fc.constantFrom(1, 50, 100, 101, 500, 1_000, 1_001), fc.integer()),
        }),
      },
      { weight: 1, arbitrary: fc.jsonValue() },
    );
    const proposal: fc.Arbitrary<Proposal> = fc.record({
      capability: fc.constantFrom(
        "refund.create",
        "refund.create",
        "refund.create",
        "payout.create",
      ),
      input,
      principal,
      agent,
    });
    const failure = fc.constantFrom("none", "error", "unknown");

    it("never runs a handler without a recorded authorization, and always leaves evidence", async () => {
      await fc.assert(
        fc.property(
          fc.array(fc.tuple(proposal, failure), { minLength: 1, maxLength: 12 }),
          async (steps) => {
            const { shop, kernel } = await setup();
            let handlerRuns = 0;

            for (const [step, mode] of steps) {
              shop.failure =
                mode === "none"
                  ? undefined
                  : () =>
                      Promise.reject(
                        mode === "error" ? new Error("boom") : new OutcomeUnknownError("lost"),
                      );
              const outcome = await kernel.propose(step);
              const records = await kernel.listEvidence(
                step.principal.tenantId,
                outcome.executionId,
              );
              const execution = await kernel.getExecution(
                step.principal.tenantId,
                outcome.executionId,
              );

              // Invariant 10: every proposal leaves evidence, refusals included.
              expect(records.length).toBeGreaterThanOrEqual(2);
              expect(records.map((record) => record.seq)).toEqual(
                records.map((_, index) => index + 1),
              );
              expect(records.every((record) => record.tenant_id === step.principal.tenantId)).toBe(
                true,
              );
              if (outcome.status === "succeeded" && outcome.replayed) continue;

              const states = records.map((record) => record.type) as ExecutionState[];
              expect(states[0]).toBe("proposed");
              for (let index = 1; index < states.length; index += 1) {
                expect(
                  canTransition(states[index - 1] ?? "proposed", states[index] ?? "proposed"),
                ).toBe(true);
              }
              expect(execution?.state).toBe(states.at(-1));
              expect(outcome.status).toBe(states.at(-1));

              // Invariants 1 and 5: authorization, then intent, then the handler.
              const executing = states.indexOf("executing");
              if (executing !== -1) {
                handlerRuns += 1;
                expect(states[executing - 1]).toBe("authorized");
                expect(records[executing]?.action_digest).toBe(
                  records[executing - 1]?.action_digest,
                );
                expect(records[executing]?.action_digest).toMatch(/^[0-9a-f]{64}$/);
                expect(step.principal.verified).toBe(true);
                expect(step.principal.permissions).toContain("refund:create");
                expect(step.agent.permissions).toContain("refund:create");
              }
              expect(shop.calls).toHaveLength(handlerRuns);
            }

            // Invariant 6: an operation that took effect is never paid out twice.
            const paid = [...shop.refunds.keys()];
            for (const key of paid) {
              const successes = shop.calls.filter((call) => call === key).length;
              expect(successes).toBeGreaterThanOrEqual(1);
            }
            expect(new Set(paid).size).toBe(paid.length);
          },
        ),
        { numRuns: options.propertyRuns ?? 300 },
      );
    });
  });
}
