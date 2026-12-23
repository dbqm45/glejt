import { defineCapability } from "@glejt/core";
import * as z from "zod";
import type { ShopApi } from "./shop.js";

/** What the shop's owner gets to decide. The values live in glejt.config.ts. */
export const refundRules = z.strictObject({
  /** Refunds up to this amount go through without asking anyone. */
  autoApproveUpTo: z.number().nonnegative(),
  /** Refunds above this amount are never made through the assistant. */
  neverAbove: z.number().positive(),
  /** How long a refund waits for a person before it lapses. */
  approvalWindowMinutes: z.number().positive(),
});

/**
 * The one thing the assistant may ask for: money back for an order.
 *
 * Everything below is checked by Glejt each time, whatever the assistant
 * says or was talked into. The assistant never sees this code or the key.
 */
export function refundCapability(shop: ShopApi) {
  return defineCapability({
    name: "refund.create",
    version: "1.0.0",
    description:
      "Give money back to the customer you are talking with, for one of their own orders.",
    risk: "high",
    input: z.strictObject({
      orderId: z.string().regex(/^\d{1,10}$/, "An order number is digits only, e.g. 1001"),
      amount: z.number().positive().describe("How much to give back, in złoty"),
    }),
    output: z.strictObject({
      refundId: z.string(),
      shop: z.string(),
      orderId: z.string(),
      amount: z.number(),
    }),
    params: refundRules,
    // Both the customer and the assistant must be allowed to ask for refunds.
    permissions: ["refund:create"],

    // Facts that must hold. Who the customer is comes from their login, never
    // from what the assistant wrote.
    preconditions: [
      {
        name: "the_order_is_the_customers_own",
        check: async ({ input, principal }) => {
          const order = await shop.getOrder(principal.tenantId, input.orderId);
          // Someone else's order and a missing order get the same answer, so
          // that asking cannot be used to find out which orders exist.
          return order?.customerId === principal.subject
            ? { ok: true }
            : { ok: false, reason: "This customer has no such order" };
        },
      },
      {
        name: "the_amount_was_paid_and_not_yet_refunded",
        check: async ({ input, principal }) => {
          const order = await shop.getOrder(principal.tenantId, input.orderId);
          const left = order === undefined ? 0 : order.paid - order.refunded;
          return input.amount <= left
            ? { ok: true }
            : { ok: false, reason: `Only ${String(left)} zł of this order can still be refunded` };
        },
      },
    ],

    // The shop's rule about who decides.
    policy: ({ input, params }) => {
      if (input.amount > params.neverAbove) {
        return {
          decision: "deny",
          reason: `Refunds above ${String(params.neverAbove)} zł are not made through the assistant`,
        };
      }
      if (input.amount > params.autoApproveUpTo) {
        return {
          decision: "require_approval",
          approverPermission: "refund:approve",
          expiresInMs: params.approvalWindowMinutes * 60_000,
        };
      }
      return { decision: "auto" };
    },

    // "The same refund" is the same order and amount: asked twice, paid once.
    idempotencyKey: ({ input, principal }) =>
      `refund:${principal.tenantId}:${input.orderId}:${String(input.amount)}`,

    // The only place where money moves, and the only code that uses the key.
    handler: (input, context) =>
      shop.refund(context.principal.tenantId, input, context.idempotencyKey ?? context.executionId),
  });
}
