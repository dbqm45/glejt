import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { AGENT_AUDIENCE, APPROVER_AUDIENCE, ISSUER, world, type World } from "./testing/world.js";

const LIST_TOOLS = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: {},
};

function mcp(context: World, token?: string) {
  return context.http("POST", "/mcp", {
    ...(token !== undefined && { token }),
    body: LIST_TOOLS,
    headers: { accept: "application/json, text/event-stream" },
  });
}

describe("who is let in", () => {
  it("lets nobody in without a token", async () => {
    const context = await world();

    for (const response of [await mcp(context), await context.http("GET", "/v1/approvals")]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
      expect(response.body).toEqual({
        error: { code: "invalid_token", message: "A valid token for this endpoint is required" },
      });
    }
  });

  it("lets an agent's token in at the agent's door only", async () => {
    const context = await world();
    const token = await context.token();

    expect((await mcp(context, token)).status).toBe(200);
    expect((await context.http("GET", "/v1/approvals", { token })).status).toBe(401);
    expect(
      (
        await context.http("POST", "/v1/approvals/x/approve", {
          token,
          body: { action_digest: "0".repeat(64) },
        })
      ).status,
    ).toBe(401);
  });

  it("lets an approver's token in at the approver's door only", async () => {
    const context = await world();
    const token = await context.approverToken();

    expect((await context.http("GET", "/v1/approvals", { token })).status).toBe(200);
    expect((await mcp(context, token)).status).toBe(401);
  });

  it("lets a token made out to both doors in at neither", async () => {
    const context = await world();
    // Whoever held it could ask for an operation and then approve it.
    const token = await context.token({ aud: [AGENT_AUDIENCE, APPROVER_AUDIENCE] });

    expect((await mcp(context, token)).status).toBe(401);
    expect((await context.http("GET", "/v1/approvals", { token })).status).toBe(401);
    // Being made out to something else as well is fine.
    const shared = await context.token({ aud: [AGENT_AUDIENCE, "another-api"] });
    expect((await mcp(context, shared)).status).toBe(200);
  });

  it("does not take an approver's token for an agent's because it names a known agent", async () => {
    const context = await world();
    const token = await context.approverToken({ client_id: "support-app" });

    expect((await mcp(context, token)).status).toBe(401);
  });

  it.each<[problem: string, claims: Parameters<World["token"]>[0]]>([
    ["has expired", { expiresIn: -60 }],
    ["comes from another issuer", { iss: "https://evil.example.com/" }],
    ["is for another service", { aud: "some-other-api" }],
    ["has no subject", { sub: undefined }],
    ["never expires", { expiresIn: "never" }],
  ])("turns away a token that %s", async (_problem, claims) => {
    const context = await world();

    const response = await mcp(context, await context.token(claims));

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      error: { code: "invalid_token", message: "A valid token for this endpoint is required" },
    });
    // Why exactly is for the operator's log, not for whoever sent the token.
    expect(context.logs.at(-1)).toMatchObject({ level: "warn", code: "invalid_token" });
    expect(context.logs.at(-1)?.["detail"]).toEqual(expect.any(String));
  });

  it("turns away a token signed with a key it does not know", async () => {
    const stranger = await generateKeyPair("ES256");
    const context = await world({ signWith: stranger.privateKey });

    expect((await mcp(context, await context.token())).status).toBe(401);
  });

  it("accepts only the signature algorithms it is configured to accept", async () => {
    const context = await world();
    // The key is right and the signature is valid, but ES256 is not on this server's list.
    const strict = await context.redeployed({
      auth: { ...context.config.auth, algorithms: ["RS256"] },
    });

    expect((await mcp(context, await context.token())).status).toBe(200);
    expect((await mcp(strict, await context.token())).status).toBe(401);
  });

  it("turns away a token that claims to need no signature", async () => {
    const context = await world();
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1_000);
    const unsigned = `${encode({ alg: "none", typ: "JWT" })}.${encode({
      iss: ISSUER,
      aud: AGENT_AUDIENCE,
      sub: "cus_anna",
      tenant_id: "shop_1",
      permissions: ["refund:create"],
      client_id: "support-app",
      exp: now + 300,
    })}.`;

    expect((await mcp(context, unsigned)).status).toBe(401);
  });

  it("turns away a token signed with the public key used as a shared secret", async () => {
    const context = await world();
    const now = Math.floor(Date.now() / 1_000);
    // The classic confusion: HS256 with the published key as the secret.
    const forged = await new SignJWT({
      iss: ISSUER,
      aud: AGENT_AUDIENCE,
      sub: "cus_anna",
      tenant_id: "shop_1",
      permissions: ["refund:create"],
      client_id: "support-app",
    })
      .setProtectedHeader({ alg: "HS256", kid: "key-1" })
      .setExpirationTime(now + 300)
      .sign(new TextEncoder().encode(JSON.stringify(context.jwk)));

    expect((await mcp(context, forged)).status).toBe(401);
  });

  it("turns away a token whose payload was edited after signing", async () => {
    const context = await world();
    const [header, payload, signature] = (await context.token()).split(".");
    const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) as object;
    const edited = Buffer.from(JSON.stringify({ ...claims, tenant_id: "shop_2" })).toString(
      "base64url",
    );

    expect((await mcp(context, `${header ?? ""}.${edited}.${signature ?? ""}`)).status).toBe(401);
  });

  it("turns away a valid token that does not say which tenant it is for", async () => {
    const context = await world();

    const response = await mcp(context, await context.token({ tenant_id: undefined }));

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: "no_tenant" } });
  });

  it("turns away a valid token issued to an agent it does not know", async () => {
    const context = await world();

    for (const client_id of ["some-other-app", undefined]) {
      const response = await mcp(context, await context.token({ client_id }));
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ error: { code: "unknown_agent" } });
    }
  });

  it("finds the agent in the azp claim when there is no client_id", async () => {
    const context = await world();

    const token = await context.token({ client_id: undefined, azp: "support-app" });

    expect((await mcp(context, token)).status).toBe(200);
  });

  it("reads the claims it is configured to read", async () => {
    const standard = await world();
    const custom = await standard.redeployed({
      auth: {
        issuer: ISSUER,
        agentAudience: AGENT_AUDIENCE,
        approverAudience: APPROVER_AUDIENCE,
        jwks: { keys: [standard.jwk] },
        claims: { tenant: "org", permissions: "scope", client: "app" },
      },
    });
    const token = await standard.token({
      tenant_id: undefined,
      permissions: undefined,
      client_id: undefined,
      org: "shop_1",
      scope: "refund:create",
      app: "support-app",
    });

    const client = await custom.agent(token);
    const result = await client.callTool({
      name: "refund_create",
      arguments: { orderId: "ord_1", amount: 50 },
    });

    expect(result.isError).not.toBe(true);
    expect(custom.shops.refunds).toHaveLength(1);
    // The standard names mean nothing to this configuration.
    expect((await mcp(custom, await standard.token())).status).toBe(403);
  });

  it("does not echo the token back or write it down", async () => {
    const context = await world();
    const token = await context.token();
    const client = await context.agent(token);

    await client.callTool({ name: "refund_create", arguments: { orderId: "ord_1", amount: 50 } });

    expect(context.sent.join("\n")).not.toContain(token);
    expect(JSON.stringify(context.logs)).not.toContain(token);
    expect(JSON.stringify(await context.store.exportLedger("shop_1"))).not.toContain(token);
  });
});

describe("other addresses", () => {
  it("says it is alive without asking who is asking", async () => {
    const context = await world();

    await expect(context.http("GET", "/healthz")).resolves.toMatchObject({
      status: 200,
      body: { status: "ok" },
    });
  });

  it("has nothing anywhere else", async () => {
    const context = await world();
    const token = await context.approverToken();

    expect((await context.http("GET", "/")).status).toBe(404);
    expect((await context.http("GET", "/v1/unknown", { token })).status).toBe(404);
    expect(
      (await context.http("POST", "/v1/approvals/%E0%A4%A/reject", { token, body: {} })).status,
    ).toBe(404);
    expect((await context.http("DELETE", "/v1/approvals", { token })).status).toBe(405);
    expect((await context.http("GET", "/v1/approvals/x/approve", { token })).status).toBe(405);
    expect((await context.http("POST", "/healthz")).status).toBe(405);
  });
});
