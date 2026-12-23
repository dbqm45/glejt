import * as z from "zod";
import { defineCapability } from "../capability.js";
import type { AgentIdentity, Principal } from "../identity.js";

/** A stand-in for a shop's order system and payment provider. */
export class FakeShop {
  readonly orders = new Map<string, { customerId: string; paidAmount: number }>([
    ["ord_1", { customerId: "cus_anna", paidAmount: 500 }],
    ["ord_2", { customerId: "cus_bartek", paidAmount: 80 }],
    ["ord_3", { customerId: "cus_anna", paidAmount: 5_000 }],
  ]);

  /** Refunds actually paid out, by idempotency key. */
  readonly refunds = new Map<string, { orderId: string; amount: number; refundId: string }>();
  /** The idempotency key of every call that reached the payment provider. */
  readonly calls: string[] = [];

  /** Called in place of the normal refund when set. Lets a test make the provider misbehave. */
  failure: (() => Promise<void>) | undefined;

  async refund(orderId: string, amount: number, idempotencyKey: string) {
    this.calls.push(idempotencyKey);
    if (this.failure !== undefined) await this.failure();

    const existing = this.refunds.get(idempotencyKey);
    if (existing !== undefined) return existing;

    const refund = { orderId, amount, refundId: `re_${String(this.refunds.size + 1)}` };
    this.refunds.set(idempotencyKey, refund);
    return refund;
  }
}

export const refundInput = z.strictObject({
  orderId: z.string().min(1),
  amount: z.number().int().positive(),
  reason: z.string().max(200).optional(),
});

/** The refund capability used across the test suite: the plan's acceptance example. */
export function refundCapability(shop: FakeShop, version = "1.0.0") {
  return defineCapability({
    name: "refund.create",
    version,
    description: "Refund a paid order to the customer.",
    risk: "high",
    input: refundInput,
    output: z.strictObject({ refundId: z.string(), amount: z.number() }),
    params: z.strictObject({
      autoApproveUpTo: z.number().nonnegative(),
      maxAmount: z.number().positive(),
    }),
    permissions: ["refund:create"],
    preconditions: [
      {
        name: "order_exists",
        check: ({ input }) =>
          shop.orders.has(input.orderId)
            ? { ok: true }
            : { ok: false, reason: `Order ${input.orderId} does not exist` },
      },
      {
        // Ties the argument to the verified customer: the model cannot pick someone else's order.
        name: "order_belongs_to_customer",
        check: ({ input, principal }) =>
          shop.orders.get(input.orderId)?.customerId === principal.subject
            ? { ok: true }
            : { ok: false, reason: "The order belongs to a different customer" },
      },
      {
        name: "amount_within_paid",
        check: ({ input }) =>
          input.amount <= (shop.orders.get(input.orderId)?.paidAmount ?? 0)
            ? { ok: true }
            : { ok: false, reason: "The refund is higher than the amount paid" },
      },
    ],
    policy: ({ input, params }) => {
      if (input.amount > params.maxAmount) {
        return { decision: "deny", reason: "The amount is above the refund limit" };
      }
      if (input.amount > params.autoApproveUpTo) {
        return {
          decision: "require_approval",
          approverPermission: "refund:approve",
          expiresInMs: 3_600_000,
        };
      }
      return { decision: "auto" };
    },
    idempotencyKey: ({ input }) => `refund:${input.orderId}:${String(input.amount)}`,
    limits: { timeoutMs: 1_000 },
    handler: async (input, context) => {
      const refund = await shop.refund(input.orderId, input.amount, context.idempotencyKey ?? "");
      return { refundId: refund.refundId, amount: refund.amount };
    },
  });
}

export const refundParams = { autoApproveUpTo: 100, maxAmount: 1_000 };

/** A logged-in customer of the shop. */
export const anna: Principal = {
  tenantId: "shop_1",
  subject: "cus_anna",
  verified: true,
  permissions: ["refund:create", "order:read"],
};

export const assistant: AgentIdentity = {
  id: "support-assistant",
  version: "2026.12",
  permissions: ["refund:create", "order:read"],
};
