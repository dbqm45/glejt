import { OutcomeUnknownError } from "@glejt/core";
import { describe, expect, it } from "vitest";
import { STATUS_TOOL } from "./mcp.js";
import { resultOf, world, type World } from "./testing/world.js";

/** Anna asks for a refund that needs approval. */
async function pending(context: World, amount = 300) {
  const client = await context.agent();
  const waiting = resultOf(
    await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount } }),
  );
  expect(waiting["status"]).toBe("awaiting_approval");
  const token = await context.approverToken();
  const listed = await context.http("GET", "/v1/approvals", { token });
  const [approval] = listed.body["approvals"] as Record<string, string>[];
  return {
    client,
    token,
    executionId: waiting["execution_id"] as string,
    digest: approval?.["action_digest"] ?? "",
    approval,
  };
}

describe("approving over HTTP", () => {
  it("shows an approver what is waiting, with everything needed to decide", async () => {
    const context = await world();
    const { approval, executionId } = await pending(context);

    expect(approval).toEqual({
      execution_id: executionId,
      approval_request_id: expect.any(String) as string,
      capability: { name: "refund.create", version: "1.0.0" },
      input: { orderId: "ord_1", amount: 300 },
      requested_by: "cus_anna",
      agent: { id: "support-assistant", version: "2026.12" },
      action_digest: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      approver_permission: "refund:approve",
      requested_at: expect.any(String) as string,
      expires_at: expect.any(String) as string,
    });
  });

  it("carries the operation out once approved, and the agent can see that", async () => {
    const context = await world();
    const { client, token, executionId, digest } = await pending(context);
    expect(context.shops.refunds).toEqual([]);

    const approved = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    expect(approved).toMatchObject({
      status: 200,
      body: {
        status: "succeeded",
        execution_id: executionId,
        output: { refundId: "re_ord_1_300", amount: 300 },
      },
    });
    expect(context.shops.refunds).toEqual([
      { tenantId: "shop_1", orderId: "ord_1", amount: 300, key: "refund:ord_1:300" },
    ]);
    const status = resultOf(
      await client.callTool({ name: STATUS_TOOL, arguments: { execution_id: executionId } }),
    );
    expect(status).toMatchObject({ status: "succeeded", output: { amount: 300 } });
    const evidence = await context.kernel.listEvidence("shop_1", executionId);
    expect(evidence[2]).toMatchObject({
      type: "authorized",
      detail: { approval: { approved_by: "emp_marta" } },
    });
    await expect(context.http("GET", "/v1/approvals", { token })).resolves.toMatchObject({
      body: { approvals: [] },
    });
  });

  it("refuses an approval that names a different request", async () => {
    const context = await world();
    const { token, executionId } = await pending(context);

    const wrong = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: "0".repeat(64) },
    });
    const missing = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: {},
    });

    expect(wrong).toMatchObject({
      status: 409,
      body: { status: "refused", reason: { code: "digest_mismatch" } },
    });
    expect(missing).toMatchObject({ status: 422, body: { error: { code: "invalid_request" } } });
    expect(context.shops.refunds).toEqual([]);
  });

  it("does not let the requester approve their own request, even with an approver's token", async () => {
    const context = await world();
    const { executionId, digest } = await pending(context);
    const annaAsApprover = await context.approverToken({ sub: "cus_anna" });

    const listed = await context.http("GET", "/v1/approvals", { token: annaAsApprover });
    const approved = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token: annaAsApprover,
      body: { action_digest: digest },
    });

    expect(listed.body).toEqual({ approvals: [] });
    expect(approved).toMatchObject({
      status: 403,
      body: { status: "refused", reason: { code: "self_approval" } },
    });
    expect(context.shops.refunds).toEqual([]);
  });

  it("does not let someone without the permission decide", async () => {
    const context = await world();
    const { executionId, digest } = await pending(context);
    const token = await context.approverToken({ sub: "emp_ola", permissions: ["order:read"] });

    const approved = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });
    const rejected = await context.http("POST", `/v1/approvals/${executionId}/reject`, {
      token,
      body: {},
    });

    for (const response of [approved, rejected]) {
      expect(response).toMatchObject({
        status: 403,
        body: { status: "refused", reason: { code: "missing_permission" } },
      });
    }
    expect(context.shops.refunds).toEqual([]);
  });

  it("hides one tenant's requests from another tenant's approver", async () => {
    const context = await world();
    const { executionId, digest } = await pending(context);
    const outsider = await context.approverToken({ tenant_id: "shop_2" });

    const listed = await context.http("GET", "/v1/approvals", { token: outsider });
    const approved = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token: outsider,
      body: { action_digest: digest },
    });
    const rejected = await context.http("POST", `/v1/approvals/${executionId}/reject`, {
      token: outsider,
      body: {},
    });

    expect(listed.body).toEqual({ approvals: [] });
    for (const response of [approved, rejected]) {
      expect(response).toMatchObject({
        status: 404,
        body: { status: "refused", reason: { code: "not_found" } },
      });
    }
    expect(context.shops.refunds).toEqual([]);
  });

  it("rejects a request, which then is never carried out", async () => {
    const context = await world();
    const { client, token, executionId, digest } = await pending(context);

    const rejected = await context.http("POST", `/v1/approvals/${executionId}/reject`, {
      token,
      body: { reason: "Already replaced the item" },
    });
    const late = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    expect(rejected).toMatchObject({ status: 200, body: { status: "rejected" } });
    expect(late).toMatchObject({
      status: 409,
      body: { status: "refused", reason: { code: "not_awaiting_approval" } },
    });
    expect(context.shops.refunds).toEqual([]);
    const status = resultOf(
      await client.callTool({ name: STATUS_TOOL, arguments: { execution_id: executionId } }),
    );
    expect(status).toMatchObject({
      status: "rejected",
      reason: { code: "rejected", message: "Already replaced the item" },
    });
  });

  it("does not carry out an approved operation that is no longer allowed", async () => {
    const context = await world();
    const { token, executionId, digest } = await pending(context);
    context.shops.orders.set("ord_1", { tenantId: "shop_1", customerId: "cus_anna", paid: 100 });

    const approved = await context.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    expect(approved).toMatchObject({
      status: 200,
      body: {
        status: "denied",
        reason: {
          code: "precondition_failed",
          message: "The refund is higher than the amount paid",
        },
      },
    });
    expect(context.shops.refunds).toEqual([]);
  });

  it("uses the agent's permissions as configured when the approval comes, not as they were", async () => {
    const context = await world();
    const { executionId, digest, token } = await pending(context);
    const demoted = await context.redeployed({
      agents: [
        { clientId: "support-app", id: "support-assistant", version: "2026.12", permissions: [] },
      ],
    });

    const approved = await demoted.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    expect(approved).toMatchObject({
      status: 200,
      body: { status: "denied", reason: { code: "missing_permission" } },
    });
    expect(context.shops.refunds).toEqual([]);
  });

  it("does not carry out what an agent asked for once the agent is no longer configured", async () => {
    const context = await world();
    const { executionId, digest, token } = await pending(context);
    const without = await context.redeployed({
      agents: [{ clientId: "other-app", id: "other-agent", version: "1", permissions: [] }],
    });

    const approved = await without.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    expect(approved).toMatchObject({
      status: 200,
      body: { status: "denied", reason: { code: "identity_revoked" } },
    });
    expect(context.shops.refunds).toEqual([]);
  });

  it("does not carry out what an earlier version of the agent asked for", async () => {
    const context = await world();
    const { executionId, digest, token } = await pending(context);
    const upgraded = await context.redeployed({
      agents: [
        {
          clientId: "support-app",
          id: "support-assistant",
          version: "2027.01",
          permissions: ["refund:create"],
        },
      ],
    });

    const approved = await upgraded.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    // What was approved names the agent and its version. That agent is gone.
    expect(approved).toMatchObject({
      status: 200,
      body: { status: "denied", reason: { code: "identity_revoked" } },
    });
    expect(context.shops.refunds).toEqual([]);
  });

  it("uses the person's current permissions when the deployment can look them up", async () => {
    const context = await world();
    const { executionId, digest, token } = await pending(context);
    const later = await context.redeployed({
      // Anna's account was closed while her request waited.
      refreshPrincipal: (principal) => (principal.subject === "cus_anna" ? undefined : principal),
    });

    const approved = await later.http("POST", `/v1/approvals/${executionId}/approve`, {
      token,
      body: { action_digest: digest },
    });

    expect(approved).toMatchObject({
      status: 200,
      body: { status: "denied", reason: { code: "identity_revoked" } },
    });
    expect(context.shops.refunds).toEqual([]);
  });

  it("keeps the details to itself when the store fails", async () => {
    const context = await world();
    const token = await context.approverToken();
    context.store.listAwaitingApproval = () =>
      Promise.reject(new Error("connect failed: postgres://glejt:hunter2@db/glejt"));

    const response = await context.http("GET", "/v1/approvals", { token });

    expect(response).toMatchObject({
      status: 500,
      body: { error: { code: "internal_error", message: "Glejt could not process the request" } },
    });
    expect(context.sent.join("\n")).not.toContain("hunter2");
    expect(context.logs.at(-1)).toMatchObject({ level: "error", message: "Request failed" });
  });

  it("answers a malformed request without touching anything", async () => {
    const context = await world();
    const { token, executionId } = await pending(context);
    const path = `/v1/approvals/${executionId}/approve`;

    const answers = [
      await context.http("POST", path, { token, body: "{not json" }),
      await context.http("POST", path, { token, body: "[1]" }),
      await context.http("POST", path, { token, body: { action_digest: 5 } }),
      await context.http("POST", `/v1/approvals/${executionId}/reject`, {
        token,
        body: { reason: 5 },
      }),
      await context.http("POST", path, {
        token,
        body: "action_digest=abc",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
      await context.http("POST", path, { token, body: { pad: "x".repeat(1_100_000) } }),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([400, 422, 422, 422, 415, 413]);
    expect(context.shops.refunds).toEqual([]);
    await expect(context.kernel.getExecution("shop_1", executionId)).resolves.toMatchObject({
      state: "awaiting_approval",
    });
  });
});

describe("reconciling over HTTP", () => {
  async function unknown() {
    const context = await world();
    context.shops.failWith = new OutcomeUnknownError("connection lost");
    const client = await context.agent();
    const result = resultOf(
      await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount: 50 } }),
    );
    expect(result["status"]).toBe("outcome_unknown");
    const path = `/v1/executions/${result["execution_id"] as string}/reconcile`;
    return { context, client, path, token: await context.approverToken() };
  }

  it("records that the operation took effect", async () => {
    const { context, client, path, token } = await unknown();

    const recorded = await context.http("POST", path, {
      token,
      body: { result: { status: "succeeded", output: { refundId: "re_manual", amount: 50 } } },
    });

    expect(recorded).toMatchObject({ status: 200, body: { status: "succeeded" } });
    const again = resultOf(
      await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount: 50 } }),
    );
    expect(again).toMatchObject({
      status: "succeeded",
      replayed: true,
      output: { refundId: "re_manual" },
    });
  });

  it("records that the operation did not take effect", async () => {
    const { context, path, token } = await unknown();

    const recorded = await context.http("POST", path, {
      token,
      body: { result: { status: "failed", message: "No such refund at the provider" } },
    });

    expect(recorded).toMatchObject({
      status: 200,
      body: { status: "failed", error: { code: "reconciled_failed" } },
    });
  });

  it("asks for the permission the deployment chose", async () => {
    const first = await unknown();
    const context = await first.context.redeployed({ reconcilePermission: "payments:reconcile" });
    const body = { result: { status: "failed" } };

    const standard = await context.http("POST", first.path, { token: first.token, body });
    const chosen = await context.http("POST", first.path, {
      token: await context.approverToken({ permissions: ["payments:reconcile"] }),
      body,
    });

    expect(standard.status).toBe(403);
    expect(chosen).toMatchObject({ status: 200, body: { status: "failed" } });
  });

  it("needs the permission, a known execution and a result that fits", async () => {
    const { context, path, token } = await unknown();
    const failed = { result: { status: "failed" } };

    const answers = [
      await context.http("POST", path, {
        token: await context.approverToken({ permissions: ["refund:approve"] }),
        body: failed,
      }),
      await context.http("POST", path, {
        token: await context.approverToken({ tenant_id: "shop_2" }),
        body: failed,
      }),
      await context.http("POST", "/v1/executions/nope/reconcile", { token, body: failed }),
      await context.http("POST", path, {
        token,
        body: { result: { status: "succeeded", output: { refundId: 7 } } },
      }),
      await context.http("POST", path, { token, body: { result: { status: "maybe" } } }),
      await context.http("POST", path, { token, body: {} }),
      await context.http("POST", path, {
        token,
        body: { result: { status: "failed", message: 1 } },
      }),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([403, 404, 404, 422, 422, 422, 422]);
  });
});
