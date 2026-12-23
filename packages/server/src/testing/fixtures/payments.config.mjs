// A Glejt server in front of a payment provider. Used by process.test.ts,
// which runs it as a separate process: the only one that is given the
// provider's key.
import process from "node:process";
import { defineCapability } from "@glejt/core";
import { defineConfig } from "@glejt/server";
import * as z from "zod";

const paymentsUrl = process.env.PAYMENTS_URL;
const paymentsKey = process.env.PAYMENTS_API_KEY;

const refund = defineCapability({
  name: "refund.create",
  version: "1.0.0",
  description: "Refund a paid order.",
  risk: "high",
  input: z.strictObject({ orderId: z.string().min(1), amount: z.number().positive() }),
  output: z.strictObject({ refundId: z.string(), amount: z.number() }),
  params: z.strictObject({ autoApproveUpTo: z.number() }),
  permissions: ["refund:create"],
  policy: ({ input, params }) =>
    input.amount > params.autoApproveUpTo
      ? { decision: "require_approval", approverPermission: "refund:approve", expiresInMs: 600_000 }
      : { decision: "auto" },
  idempotencyKey: ({ input }) => `refund:${input.orderId}:${String(input.amount)}`,
  handler: async (input, context) => {
    const response = await globalThis.fetch(`${paymentsUrl}/refunds`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${paymentsKey}`,
        "content-type": "application/json",
        "idempotency-key": context.idempotencyKey,
      },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      // The kind of message a careless client library produces: it quotes the request.
      throw new Error(
        `POST ${paymentsUrl}/refunds answered ${String(response.status)} (Authorization: Bearer ${paymentsKey})`,
      );
    }
    return response.json();
  },
});

export default defineConfig({
  register: (kernel) => {
    kernel.register(refund, { params: { autoApproveUpTo: 100 } });
  },
  auth: {
    issuer: "https://login.example.com/",
    agentAudience: "glejt-agents",
    approverAudience: "glejt-approvals",
    jwks: JSON.parse(process.env.GLEJT_TEST_JWKS ?? "{}"),
  },
  agents: [
    {
      clientId: "support-app",
      id: "support-assistant",
      version: "2026.12",
      permissions: ["refund:create"],
    },
  ],
  maintenance: { soleInstance: true },
});
