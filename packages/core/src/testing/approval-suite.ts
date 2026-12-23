import { describe, expect, it } from "vitest";
import * as z from "zod";
import { defineCapability } from "../capability.js";
import { OutcomeUnknownError } from "../errors.js";
import type { Principal } from "../identity.js";
import { createKernel, type Kernel, type KernelOptions, type Proposal } from "../kernel.js";
import type { Store } from "../store.js";
import { anna, assistant, FakeShop, refundCapability, refundParams } from "./refund.js";

/** A shop employee who may approve refunds. */
const marta: Principal = {
  tenantId: "shop_1",
  subject: "emp_marta",
  verified: true,
  permissions: ["refund:approve", "glejt:reconcile"],
};

function refund(orderId: string, amount: number, overrides: Partial<Proposal> = {}): Proposal {
  return {
    capability: "refund.create",
    input: { orderId, amount },
    principal: anna,
    agent: assistant,
    ...overrides,
  };
}

/** A store whose process "dies" at a chosen moment: the chosen writes never happen. */
function dyingAt(
  store: Store,
  moment: "before_decision" | "before_start" | "after_handler",
): Store {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property !== "transition") {
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      }
      const transition: Store["transition"] = (request, evidence) => {
        const dies =
          moment === "before_decision"
            ? request.from === "proposed"
            : moment === "before_start"
              ? request.to === "executing"
              : request.from === "executing";
        return dies
          ? Promise.reject(new Error("the process was killed"))
          : target.transition(request, evidence);
      };
      return transition;
    },
  });
}

/** A store in which someone edited the stored arguments of every execution. */
function withEditedInput(store: Store, input: unknown): Store {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property !== "getExecution") {
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      }
      const getExecution: Store["getExecution"] = async (tenantId, executionId) => {
        const record = await target.getExecution(tenantId, executionId);
        return record === undefined ? undefined : { ...record, input: input as never };
      };
      return getExecution;
    },
  });
}

/**
 * Approvals and recovery, on any store. `makeStore` returns an empty store;
 * `reopen` returns a second handle on the same data, as a restarted process
 * would get.
 */
export function approvalSuite(
  name: string,
  makeStore: () => Promise<Store>,
  reopen: (store: Store) => Promise<Store> = (store) => Promise.resolve(store),
): void {
  async function world() {
    const store = await makeStore();
    const shop = new FakeShop();
    let ids = 0;
    let clock = Date.parse("2026-12-23T10:00:00.000Z");
    const boot = (
      options: KernelOptions & { params?: typeof refundParams; shop?: FakeShop } = {},
    ): Kernel => {
      const { params, shop: otherShop, ...rest } = options;
      const kernel = createKernel({
        store,
        newId: () => `id_${String((ids += 1))}`,
        now: () => new Date((clock += 1_000)),
        ...rest,
      });
      kernel.register(refundCapability(otherShop ?? shop), { params: params ?? refundParams });
      return kernel;
    };
    return {
      store,
      shop,
      boot,
      kernel: boot(),
      /** Lets time pass. */
      wait: (ms: number) => {
        clock += ms;
      },
    };
  }

  async function pending(kernel: Kernel, amount = 300, orderId = "ord_1") {
    const outcome = await kernel.propose(refund(orderId, amount));
    if (outcome.status !== "awaiting_approval") {
      throw new Error(`Expected the refund to wait for approval, got ${outcome.status}`);
    }
    return outcome;
  }

  async function types(kernel: Kernel, executionId: string, tenantId = "shop_1") {
    return (await kernel.listEvidence(tenantId, executionId)).map((record) => record.type);
  }

  describe(`${name}: scenario 2, a refund above the threshold`, () => {
    it("waits, then runs once a second person approves it", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel);
      expect(shop.calls).toEqual([]);

      const outcome = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toEqual({
        status: "succeeded",
        executionId: waiting.executionId,
        output: { refundId: "re_1", amount: 300 },
        replayed: false,
      });
      expect(shop.calls).toEqual(["refund:ord_1:300"]);

      const records = await kernel.listEvidence("shop_1", waiting.executionId);
      expect(records.map((record) => record.type)).toEqual([
        "proposed",
        "awaiting_approval",
        "authorized",
        "executing",
        "succeeded",
      ]);
      const [, asked, authorized] = records;
      expect(asked?.detail).toMatchObject({
        approver_permission: "refund:approve",
        expires_at: waiting.expiresAt,
      });
      expect(authorized?.detail).toMatchObject({
        approval: {
          approval_request_id: asked?.detail["approval_request_id"],
          policy_decision_id: asked?.record_id,
          approved_by: "emp_marta",
        },
        checks: { policy: "require_approval" },
      });
      expect(new Set(records.map((record) => record.action_digest))).toEqual(
        new Set([waiting.actionDigest]),
      );
    });

    it("can be approved after a restart, by a process that never saw the proposal", async () => {
      const { kernel, store, boot, shop } = await world();
      const waiting = await pending(kernel);

      const restarted = boot({ store: await reopen(store) });
      const outcome = await restarted.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toMatchObject({ status: "succeeded", output: { amount: 300 } });
      expect(shop.calls).toEqual(["refund:ord_1:300"]);
    });

    it("answers a repeated proposal with the stored result once approved and run", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel);
      const first = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      const again = await kernel.propose(refund("ord_1", 300));

      expect(again).toEqual({ ...first, replayed: true });
      expect(shop.calls).toHaveLength(1);
    });

    it("runs once when two people approve at the same moment", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel);
      const decision = { executionId: waiting.executionId, actionDigest: waiting.actionDigest };

      const outcomes = await Promise.all([
        kernel.approve({ ...decision, approver: marta }),
        kernel.approve({ ...decision, approver: { ...marta, subject: "emp_ola" } }),
      ]);

      expect(shop.calls).toEqual(["refund:ord_1:300"]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["refused", "succeeded"]);
      expect(outcomes.find((outcome) => outcome.status === "refused")).toMatchObject({
        reason: {
          code: expect.stringMatching(/^(already_decided|not_awaiting_approval)$/) as string,
        },
      });
    });

    it("shows the request to people who can decide on it, and only to them", async () => {
      const { kernel } = await world();
      const waiting = await pending(kernel);

      const forMarta = await kernel.listPendingApprovals(marta);

      expect(forMarta).toEqual([
        {
          executionId: waiting.executionId,
          approvalRequestId: expect.any(String) as string,
          capability: { name: "refund.create", version: "1.0.0" },
          input: { orderId: "ord_1", amount: 300 },
          requestedBy: "cus_anna",
          agent: { id: "support-assistant", version: "2026.12" },
          actionDigest: waiting.actionDigest,
          approverPermission: "refund:approve",
          requestedAt: expect.any(String) as string,
          expiresAt: waiting.expiresAt,
        },
      ]);
      const others: Principal[] = [
        { ...marta, permissions: ["order:read"] },
        { ...marta, verified: false },
        { ...marta, tenantId: "shop_2" },
        { ...anna, permissions: ["refund:approve"] },
      ];
      for (const person of others) {
        await expect(kernel.listPendingApprovals(person)).resolves.toEqual([]);
      }
    });
  });

  describe(`${name}: who may approve`, () => {
    it.each<[name: string, approver: Principal, code: string]>([
      ["the requester", { ...anna, permissions: ["refund:approve"] }, "self_approval"],
      ["someone without the permission", { ...marta, permissions: [] }, "missing_permission"],
    ])(
      "refuses %s, records the attempt and leaves the request open",
      async (_name, approver, code) => {
        const { kernel, shop } = await world();
        const waiting = await pending(kernel);

        const outcome = await kernel.approve({
          executionId: waiting.executionId,
          approver,
          actionDigest: waiting.actionDigest,
        });

        expect(outcome).toMatchObject({ status: "refused", reason: { code } });
        expect(shop.calls).toEqual([]);
        const records = await kernel.listEvidence("shop_1", waiting.executionId);
        expect(records.at(-1)).toMatchObject({
          type: "decision_refused",
          detail: { action: "approve", attempted_by: approver.subject, reason: { code } },
        });
        await expect(kernel.getExecution("shop_1", waiting.executionId)).resolves.toMatchObject({
          state: "awaiting_approval",
        });
        await expect(
          kernel.approve({
            executionId: waiting.executionId,
            approver: marta,
            actionDigest: waiting.actionDigest,
          }),
        ).resolves.toMatchObject({ status: "succeeded" });
      },
    );

    it("refuses someone who is not verified, without looking anything up or writing anything", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel);
      const stranger = { ...marta, verified: false };

      const outcomes = [
        await kernel.approve({
          executionId: waiting.executionId,
          approver: stranger,
          actionDigest: waiting.actionDigest,
        }),
        await kernel.reject({ executionId: waiting.executionId, approver: stranger }),
        await kernel.approve({ executionId: "no_such_id", approver: stranger, actionDigest: "x" }),
        await kernel.reconcile({
          executionId: waiting.executionId,
          resolver: stranger,
          result: { status: "failed" },
        }),
      ];

      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({
          status: "refused",
          reason: { code: "unverified_principal" },
        });
      }
      expect(shop.calls).toEqual([]);
      expect(await types(kernel, waiting.executionId)).toEqual(["proposed", "awaiting_approval"]);
    });

    it("treats another tenant's approver as if the request did not exist", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel);
      const outsider = { ...marta, tenantId: "shop_2" };

      const approved = await kernel.approve({
        executionId: waiting.executionId,
        approver: outsider,
        actionDigest: waiting.actionDigest,
      });
      const rejected = await kernel.reject({
        executionId: waiting.executionId,
        approver: outsider,
      });
      const unknown = await kernel.approve({
        executionId: "no_such_id",
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      for (const outcome of [approved, rejected, unknown]) {
        expect(outcome).toMatchObject({ status: "refused", reason: { code: "not_found" } });
      }
      expect(shop.calls).toEqual([]);
      expect(await types(kernel, waiting.executionId)).toEqual(["proposed", "awaiting_approval"]);
      await expect(kernel.listEvidence("shop_2", waiting.executionId)).resolves.toEqual([]);
    });

    it("refuses a decision on something that is not waiting", async () => {
      const { kernel } = await world();
      const done = await kernel.propose(refund("ord_1", 50));

      const outcome = await kernel.approve({
        executionId: done.executionId,
        approver: marta,
        actionDigest: "0".repeat(64),
      });

      expect(outcome).toMatchObject({
        status: "refused",
        reason: {
          code: "not_awaiting_approval",
          message: "The execution is succeeded, so there is nothing to decide",
        },
      });
    });

    it("throws for an approver it could not even identify", async () => {
      const { kernel } = await world();

      await expect(
        kernel.approve({
          executionId: "x",
          approver: { ...marta, tenantId: "" },
          actionDigest: "0".repeat(64),
        }),
      ).rejects.toThrow("Invalid approver.tenantId");
    });
  });

  describe(`${name}: scenario 11, the amount changes after approval`, () => {
    it("does not let the approval of one amount cover another", async () => {
      const { kernel, shop } = await world();
      const approved = await pending(kernel, 300);
      await kernel.approve({
        executionId: approved.executionId,
        approver: marta,
        actionDigest: approved.actionDigest,
      });

      const changed = await pending(kernel, 400);
      const reused = await kernel.approve({
        executionId: changed.executionId,
        approver: marta,
        actionDigest: approved.actionDigest,
      });

      expect(changed.actionDigest).not.toBe(approved.actionDigest);
      expect(reused).toMatchObject({ status: "refused", reason: { code: "digest_mismatch" } });
      expect(shop.calls).toEqual(["refund:ord_1:300"]);
      expect(await types(kernel, changed.executionId)).toEqual([
        "proposed",
        "awaiting_approval",
        "decision_refused",
      ]);

      // A new approval, for the new amount, is what it takes.
      await expect(
        kernel.approve({
          executionId: changed.executionId,
          approver: marta,
          actionDigest: changed.actionDigest,
        }),
      ).resolves.toMatchObject({ status: "succeeded", output: { amount: 400 } });
    });

    it("refuses to run when the stored amount was edited after the request was made", async () => {
      const { kernel, store, boot, shop } = await world();
      const waiting = await pending(kernel, 300);

      const tampered = boot({ store: withEditedInput(store, { orderId: "ord_1", amount: 499 }) });
      const outcome = await tampered.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toMatchObject({ status: "denied", reason: { code: "proposal_changed" } });
      expect(shop.calls).toEqual([]);
      const records = await kernel.listEvidence("shop_1", waiting.executionId);
      expect(records.at(-1)).toMatchObject({
        type: "denied",
        detail: { stage: "approval", reason: { code: "proposal_changed" } },
      });
    });

    it("refuses to run when the organization's settings changed while it waited", async () => {
      const { kernel, boot, shop } = await world();
      const waiting = await pending(kernel, 300);

      const reconfigured = boot({ params: { ...refundParams, maxAmount: 250 } });
      const outcome = await reconfigured.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toMatchObject({ status: "denied", reason: { code: "proposal_changed" } });
      expect(shop.calls).toEqual([]);
    });
  });

  describe(`${name}: checking again before running`, () => {
    it("refuses when the facts changed while the request waited", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel, 300);
      // In the meantime the order was partly refunded some other way.
      shop.orders.set("ord_1", { customerId: "cus_anna", paidAmount: 200 });

      const outcome = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toEqual({
        status: "denied",
        executionId: waiting.executionId,
        reason: {
          code: "precondition_failed",
          message: "The refund is higher than the amount paid",
        },
      });
      expect(shop.calls).toEqual([]);
      const records = await kernel.listEvidence("shop_1", waiting.executionId);
      expect(records.at(-1)?.detail).toMatchObject({
        stage: "approval",
        precondition: "amount_within_paid",
      });
    });

    it("frees the idempotency key when the approved request is refused after all", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel, 300);
      shop.orders.set("ord_1", { customerId: "cus_anna", paidAmount: 200 });
      await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      shop.orders.set("ord_1", { customerId: "cus_anna", paidAmount: 500 });
      const again = await kernel.propose(refund("ord_1", 300));

      expect(again.status).toBe("awaiting_approval");
    });

    it("uses the requester's current permissions when it can look them up", async () => {
      const { kernel: first, boot, shop } = await world();
      const waiting = await pending(first, 300);
      const lookups: string[] = [];

      const kernel = boot({
        refreshIdentity: ({ principal, agent }) => {
          lookups.push(principal.subject);
          return { principal: { ...principal, permissions: [] }, agent };
        },
      });
      const outcome = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(lookups).toEqual(["cus_anna"]);
      expect(outcome).toMatchObject({
        status: "denied",
        reason: { code: "missing_permission", message: "principal lacks refund:create" },
      });
      expect(shop.calls).toEqual([]);
    });

    it.each<[name: string, refresh: NonNullable<KernelOptions["refreshIdentity"]>, code: string]>([
      ["the requester no longer exists", () => undefined, "identity_revoked"],
      [
        "the lookup returns somebody else",
        ({ principal, agent }) => ({ principal: { ...principal, subject: "cus_other" }, agent }),
        "identity_changed",
      ],
      [
        "the lookup fails",
        () => Promise.reject(new Error("directory unavailable")),
        "identity_error",
      ],
    ])("refuses when %s", async (_name, refreshIdentity, code) => {
      const { kernel: first, boot, shop } = await world();
      const waiting = await pending(first, 300);

      const outcome = await boot({ refreshIdentity }).approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toMatchObject({ status: "denied", reason: { code } });
      expect(shop.calls).toEqual([]);
    });

    it("passes the handler the current identity", async () => {
      const store = await makeStore();
      const seen: unknown[] = [];
      const capability = defineCapability({
        name: "note.add",
        version: "1.0.0",
        risk: "low",
        input: z.object({ text: z.string() }),
        output: z.object({ ok: z.boolean() }),
        permissions: ["refund:create"],
        policy: () => ({
          decision: "require_approval",
          approverPermission: "refund:approve",
          expiresInMs: 60_000,
        }),
        handler: (input, context) => {
          seen.push(input, context.principal.permissions, context.idempotencyKey);
          return Promise.resolve({ ok: true });
        },
      });
      const kernel = createKernel({
        store,
        refreshIdentity: ({ principal, agent }) => ({
          principal: { ...principal, permissions: [...principal.permissions, "extra"] },
          agent,
        }),
      });
      kernel.register(capability);
      const waiting = await kernel.propose(
        refund("x", 1, { capability: "note.add", input: { text: "hello" } }),
      );
      if (waiting.status !== "awaiting_approval") throw new Error(waiting.status);

      const outcome = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome.status).toBe("succeeded");
      expect(seen).toEqual([
        { text: "hello" },
        ["refund:create", "order:read", "extra"],
        undefined,
      ]);
    });

    it("refuses when the capability was replaced by another version", async () => {
      const { kernel: first, store, shop } = await world();
      const waiting = await pending(first, 300);
      const upgraded = createKernel({ store, now: () => new Date("2026-12-23T10:00:30.000Z") });
      upgraded.register(refundCapability(shop, "2.0.0"), { params: refundParams });

      const outcome = await upgraded.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toMatchObject({ status: "denied", reason: { code: "capability_changed" } });
      expect(shop.calls).toEqual([]);
    });
  });

  describe(`${name}: rejecting`, () => {
    it("closes the request without running it and frees the key", async () => {
      const { kernel, shop } = await world();
      const waiting = await pending(kernel);

      const outcome = await kernel.reject({
        executionId: waiting.executionId,
        approver: marta,
        reason: "The customer already got a replacement",
      });

      expect(outcome).toEqual({ status: "rejected", executionId: waiting.executionId });
      expect(shop.calls).toEqual([]);
      const records = await kernel.listEvidence("shop_1", waiting.executionId);
      expect(records.map((record) => record.type)).toEqual([
        "proposed",
        "awaiting_approval",
        "rejected",
      ]);
      expect(records.at(-1)?.detail).toMatchObject({
        rejected_by: "emp_marta",
        reason: "The customer already got a replacement",
      });
      await expect(kernel.getExecution("shop_1", waiting.executionId)).resolves.toMatchObject({
        state: "rejected",
        error: { code: "rejected", message: "The customer already got a replacement" },
      });

      const approved = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });
      expect(approved).toMatchObject({
        status: "refused",
        reason: { code: "not_awaiting_approval" },
      });
      await expect(kernel.propose(refund("ord_1", 300))).resolves.toMatchObject({
        status: "awaiting_approval",
      });
    });

    it("needs the same permission as approving", async () => {
      const { kernel } = await world();
      const waiting = await pending(kernel);

      const outcome = await kernel.reject({
        executionId: waiting.executionId,
        approver: { ...marta, permissions: [] },
      });

      expect(outcome).toMatchObject({ status: "refused", reason: { code: "missing_permission" } });
      expect((await kernel.listEvidence("shop_1", waiting.executionId)).at(-1)).toMatchObject({
        type: "decision_refused",
        detail: { action: "reject" },
      });
    });
  });

  describe(`${name}: scenario 8, the approval request expires`, () => {
    it("does not run when approved too late", async () => {
      const { kernel, shop, wait } = await world();
      const waiting = await pending(kernel);
      wait(3_600_000);

      const outcome = await kernel.approve({
        executionId: waiting.executionId,
        approver: marta,
        actionDigest: waiting.actionDigest,
      });

      expect(outcome).toEqual({ status: "expired", executionId: waiting.executionId });
      expect(shop.calls).toEqual([]);
      expect(await types(kernel, waiting.executionId)).toEqual([
        "proposed",
        "awaiting_approval",
        "expired",
      ]);
      await expect(kernel.getExecution("shop_1", waiting.executionId)).resolves.toMatchObject({
        state: "expired",
        error: { code: "expired" },
      });
    });

    it("still runs when approved just in time", async () => {
      const { kernel, wait } = await world();
      const waiting = await pending(kernel);
      wait(3_590_000);

      await expect(
        kernel.approve({
          executionId: waiting.executionId,
          approver: marta,
          actionDigest: waiting.actionDigest,
        }),
      ).resolves.toMatchObject({ status: "succeeded" });
    });

    it("closes expired requests in the background and frees their keys", async () => {
      const { kernel, shop, wait } = await world();
      const old = await pending(kernel, 300);
      wait(3_000_000);
      const recent = await pending(kernel, 400);
      wait(700_000);

      await expect(kernel.expireApprovals()).resolves.toBe(1);
      await expect(kernel.expireApprovals()).resolves.toBe(0);

      await expect(kernel.getExecution("shop_1", old.executionId)).resolves.toMatchObject({
        state: "expired",
      });
      await expect(kernel.getExecution("shop_1", recent.executionId)).resolves.toMatchObject({
        state: "awaiting_approval",
      });
      await expect(kernel.listPendingApprovals(marta)).resolves.toHaveLength(1);
      expect(shop.calls).toEqual([]);
      await expect(kernel.propose(refund("ord_1", 300))).resolves.toMatchObject({
        status: "awaiting_approval",
      });
    });

    it("hides an expired request from approvers even before it is closed", async () => {
      const { kernel, wait } = await world();
      await pending(kernel);
      wait(3_600_000);

      await expect(kernel.listPendingApprovals(marta)).resolves.toEqual([]);
    });
  });

  describe(`${name}: scenario 9, a restart in the middle of an execution`, () => {
    it("does not refund twice when the process dies right after paying", async () => {
      const { store, boot, shop, wait } = await world();
      const dying = boot({ store: dyingAt(store, "after_handler") });

      await expect(dying.propose(refund("ord_1", 50))).rejects.toThrow("the process was killed");
      expect(shop.refunds.size).toBe(1);
      wait(60_000);

      const restarted = boot({ store: await reopen(store) });
      const report = await restarted.recover();

      expect(report).toMatchObject({ resumed: 0, retried: 1, unknown: 0, denied: 0, skipped: 0 });
      expect(report.outcomes).toEqual([
        {
          status: "succeeded",
          executionId: expect.any(String) as string,
          output: { refundId: "re_1", amount: 50 },
          replayed: false,
        },
      ]);
      // The handler ran twice under the same key; the payment provider paid once.
      expect(shop.calls).toEqual(["refund:ord_1:50", "refund:ord_1:50"]);
      expect(shop.refunds.size).toBe(1);

      const [outcome] = report.outcomes;
      const records = await restarted.listEvidence("shop_1", outcome?.executionId ?? "");
      expect(records.map((record) => record.type)).toEqual([
        "proposed",
        "authorized",
        "executing",
        "executing",
        "succeeded",
      ]);
      expect(records[3]?.detail).toMatchObject({ retry: true });
      await expect(restarted.propose(refund("ord_1", 50))).resolves.toMatchObject({
        status: "succeeded",
        replayed: true,
      });
      await expect(restarted.recover()).resolves.toMatchObject({ retried: 0, outcomes: [] });
    });

    it("runs an operation that was authorized but never started", async () => {
      const { store, boot, shop, wait } = await world();
      const dying = boot({ store: dyingAt(store, "before_start") });

      await expect(dying.propose(refund("ord_1", 50))).rejects.toThrow("the process was killed");
      expect(shop.calls).toEqual([]);
      wait(60_000);

      const report = await boot({ store: await reopen(store) }).recover();

      expect(report).toMatchObject({ resumed: 1, retried: 0 });
      expect(report.outcomes[0]).toMatchObject({ status: "succeeded" });
      expect(shop.calls).toEqual(["refund:ord_1:50"]);
    });

    it("closes a proposal that was never decided on, so it can be made again", async () => {
      const { store, boot, shop, wait } = await world();
      const dying = boot({ store: dyingAt(store, "before_decision") });
      await expect(dying.propose(refund("ord_1", 50))).rejects.toThrow("the process was killed");
      await expect(boot().propose(refund("ord_1", 50))).resolves.toMatchObject({
        status: "denied",
        reason: { code: "idempotency_in_progress" },
      });
      wait(120_000);

      const report = await boot({ store: await reopen(store) }).recover();

      expect(report).toMatchObject({ denied: 1, resumed: 0, retried: 0 });
      expect(report.outcomes[0]).toMatchObject({
        status: "denied",
        reason: { code: "interrupted" },
      });
      expect(shop.calls).toEqual([]);
      await expect(boot().propose(refund("ord_1", 50))).resolves.toMatchObject({
        status: "succeeded",
      });
    });

    it("checks an authorized operation again before running it after a restart", async () => {
      const { store, boot, shop, wait } = await world();
      const dying = boot({ store: dyingAt(store, "before_start") });
      await expect(dying.propose(refund("ord_1", 50))).rejects.toThrow();
      shop.orders.delete("ord_1");
      wait(60_000);

      const report = await boot({ store: await reopen(store) }).recover();

      expect(report).toMatchObject({ resumed: 0, denied: 1 });
      expect(report.outcomes[0]).toMatchObject({
        status: "denied",
        reason: { code: "precondition_failed" },
      });
      expect(shop.calls).toEqual([]);
    });

    it("does not run an interrupted operation again when it has no idempotency key", async () => {
      const store = await makeStore();
      let calls = 0;
      const capability = () =>
        defineCapability({
          name: "email.send",
          version: "1.0.0",
          risk: "low",
          input: z.object({ to: z.string() }),
          output: z.object({ sent: z.boolean() }),
          permissions: ["refund:create"],
          handler: () => {
            calls += 1;
            return Promise.resolve({ sent: true });
          },
        });
      const dying = createKernel({ store: dyingAt(store, "after_handler") });
      dying.register(capability());
      const proposal = refund("x", 1, { capability: "email.send", input: { to: "anna" } });
      await expect(dying.propose(proposal)).rejects.toThrow("the process was killed");
      expect(calls).toBe(1);

      const restarted = createKernel({ store: await reopen(store) });
      restarted.register(capability());
      const report = await restarted.recover({ soleInstance: true });

      expect(calls).toBe(1);
      expect(report).toMatchObject({ retried: 0, unknown: 1 });
      expect(report.outcomes[0]).toMatchObject({
        status: "outcome_unknown",
        error: {
          code: "interrupted",
          message: "The process stopped while the operation was running",
        },
      });
    });

    it("leaves alone what another process may still be running", async () => {
      const { store, boot, shop } = await world();
      const dying = boot({ store: dyingAt(store, "after_handler") });
      await expect(dying.propose(refund("ord_1", 50))).rejects.toThrow();

      // No time has passed: the deadline of the execution is still ahead.
      const cautious = await boot().recover();
      expect(cautious).toMatchObject({ retried: 0, resumed: 0, unknown: 0, outcomes: [] });
      expect(shop.calls).toHaveLength(1);

      // A process that knows it is the only one does not have to wait.
      const sole = await boot().recover({ soleInstance: true });
      expect(sole).toMatchObject({ retried: 1 });
    });

    it("does not retry under settings that differ from those the operation started with", async () => {
      const { store, boot, shop, wait } = await world();
      const dying = boot({ store: dyingAt(store, "after_handler") });
      await expect(dying.propose(refund("ord_1", 50))).rejects.toThrow();
      wait(60_000);

      const reconfigured = boot({ params: { ...refundParams, maxAmount: 10 } });
      const report = await reconfigured.recover();

      expect(report).toMatchObject({ retried: 0, unknown: 1 });
      expect(shop.calls).toHaveLength(1);
    });
  });

  describe(`${name}: reconciling an unknown outcome`, () => {
    async function unknown() {
      const context = await world();
      context.shop.failure = () => Promise.reject(new OutcomeUnknownError("connection lost"));
      const outcome = await context.kernel.propose(refund("ord_1", 50));
      context.shop.failure = undefined;
      expect(outcome.status).toBe("outcome_unknown");
      return { ...context, executionId: outcome.executionId };
    }

    it("records that the operation did take effect, and replays its result from then on", async () => {
      const { kernel, shop, executionId } = await unknown();

      const outcome = await kernel.reconcile({
        executionId,
        resolver: marta,
        result: { status: "succeeded", output: { refundId: "re_manual", amount: 50 } },
      });

      expect(outcome).toEqual({
        status: "succeeded",
        executionId,
        output: { refundId: "re_manual", amount: 50 },
        replayed: false,
      });
      const records = await kernel.listEvidence("shop_1", executionId);
      expect(records.at(-1)).toMatchObject({
        type: "succeeded",
        detail: { reconciled_by: "emp_marta" },
      });
      await expect(kernel.propose(refund("ord_1", 50))).resolves.toMatchObject({
        status: "succeeded",
        output: { refundId: "re_manual" },
        replayed: true,
      });
      expect(shop.calls).toHaveLength(1);
    });

    it("records that the operation did not take effect, so it can be tried again", async () => {
      const { kernel, shop, executionId } = await unknown();

      const outcome = await kernel.reconcile({
        executionId,
        resolver: marta,
        result: { status: "failed", message: "The provider shows no such refund" },
      });

      expect(outcome).toEqual({
        status: "failed",
        executionId,
        error: { code: "reconciled_failed", message: "The provider shows no such refund" },
      });
      await expect(kernel.propose(refund("ord_1", 50))).resolves.toMatchObject({
        status: "succeeded",
        replayed: false,
      });
      expect(shop.calls).toHaveLength(2);
    });

    it("needs the reconcile permission, and records an attempt without it", async () => {
      const { kernel, executionId } = await unknown();

      const outcome = await kernel.reconcile({
        executionId,
        resolver: { ...marta, permissions: ["refund:approve"] },
        result: { status: "failed" },
      });

      expect(outcome).toMatchObject({
        status: "refused",
        reason: {
          code: "missing_permission",
          message: "Reconciling needs the permission glejt:reconcile",
        },
      });
      expect((await kernel.listEvidence("shop_1", executionId)).at(-1)).toMatchObject({
        type: "decision_refused",
        detail: { action: "reconcile", attempted_by: "emp_marta" },
      });
      await expect(kernel.getExecution("shop_1", executionId)).resolves.toMatchObject({
        state: "outcome_unknown",
      });
    });

    it("refuses a result that does not fit the capability's output", async () => {
      const { kernel, executionId } = await unknown();

      const outcome = await kernel.reconcile({
        executionId,
        resolver: marta,
        result: { status: "succeeded", output: { refundId: 7 } },
      });

      expect(outcome).toMatchObject({ status: "refused", reason: { code: "invalid_output" } });
      await expect(kernel.getExecution("shop_1", executionId)).resolves.toMatchObject({
        state: "outcome_unknown",
      });
    });

    it("refuses when there is nothing to reconcile, or the resolver is from another tenant", async () => {
      const { kernel, executionId } = await unknown();
      const done = await kernel.propose(refund("ord_1", 60));

      await expect(
        kernel.reconcile({
          executionId: done.executionId,
          resolver: marta,
          result: { status: "failed" },
        }),
      ).resolves.toMatchObject({ status: "refused", reason: { code: "not_outcome_unknown" } });
      await expect(
        kernel.reconcile({
          executionId,
          resolver: { ...marta, tenantId: "shop_2" },
          result: { status: "failed" },
        }),
      ).resolves.toMatchObject({ status: "refused", reason: { code: "not_found" } });
    });
  });
}
