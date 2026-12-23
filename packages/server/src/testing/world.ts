import { defineCapability, MemoryStore, type Kernel, type Store } from "@glejt/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import * as z from "zod";
import { createApp, type GlejtApp } from "../app.js";
import type { LogEntry, ServerConfig } from "../config.js";

export const ISSUER = "https://login.example.com/";
export const AGENT_AUDIENCE = "glejt-agents";
export const APPROVER_AUDIENCE = "glejt-approvals";

/** A payment provider and order system serving several shops. */
export class Shops {
  readonly orders = new Map<string, { tenantId: string; customerId: string; paid: number }>([
    ["ord_1", { tenantId: "shop_1", customerId: "cus_anna", paid: 500 }],
    ["ord_2", { tenantId: "shop_1", customerId: "cus_bartek", paid: 80 }],
    ["ord_9", { tenantId: "shop_2", customerId: "cus_zofia", paid: 900 }],
  ]);
  readonly refunds: { tenantId: string; orderId: string; amount: number; key: string }[] = [];
  /** Makes the next refund fail the way a real client library might: with its secrets in the message. */
  failWith: Error | undefined;
  /** How long a refund may wait for approval. */
  approvalWindowMs = 3_600_000;

  refund(tenantId: string, orderId: string, amount: number, key: string) {
    if (this.failWith !== undefined) {
      const error = this.failWith;
      this.failWith = undefined;
      return Promise.reject(error);
    }
    if (!this.refunds.some((refund) => refund.key === key)) {
      this.refunds.push({ tenantId, orderId, amount, key });
    }
    return Promise.resolve({ refundId: `re_${orderId}_${String(amount)}`, amount });
  }
}

export function refundCapability(shops: Shops) {
  return defineCapability({
    name: "refund.create",
    version: "1.0.0",
    description: "Refund a paid order to the customer who placed it.",
    risk: "high",
    input: z.strictObject({
      orderId: z.string().min(1).describe("The order to refund, e.g. ord_1"),
      amount: z.number().positive().describe("How much to give back"),
    }),
    output: z.strictObject({ refundId: z.string(), amount: z.number() }),
    params: z.strictObject({ autoApproveUpTo: z.number().nonnegative() }),
    permissions: ["refund:create"],
    preconditions: [
      {
        name: "order_exists",
        // The tenant comes from the verified token. An order of another shop
        // is simply not there, whatever the arguments say.
        check: ({ input, principal }) =>
          shops.orders.get(input.orderId)?.tenantId === principal.tenantId
            ? { ok: true }
            : { ok: false, reason: "There is no such order" },
      },
      {
        name: "order_belongs_to_customer",
        check: ({ input, principal }) =>
          shops.orders.get(input.orderId)?.customerId === principal.subject
            ? { ok: true }
            : { ok: false, reason: "The order belongs to another customer" },
      },
      {
        name: "amount_within_paid",
        check: ({ input }) =>
          input.amount <= (shops.orders.get(input.orderId)?.paid ?? 0)
            ? { ok: true }
            : { ok: false, reason: "The refund is higher than the amount paid" },
      },
    ],
    policy: ({ input, params }) =>
      input.amount > params.autoApproveUpTo
        ? {
            decision: "require_approval",
            approverPermission: "refund:approve",
            expiresInMs: shops.approvalWindowMs,
          }
        : { decision: "auto" },
    idempotencyKey: ({ input }) => `refund:${input.orderId}:${String(input.amount)}`,
    handler: (input, context) =>
      shops.refund(
        context.principal.tenantId,
        input.orderId,
        input.amount,
        context.idempotencyKey ?? "",
      ),
  });
}

/** Claims to put in a token. One set to undefined is left out. */
export interface TokenClaims {
  sub?: string | undefined;
  tenant_id?: string | undefined;
  permissions?: string[] | string | undefined;
  client_id?: string | undefined;
  aud?: string | string[] | undefined;
  iss?: string | undefined;
  /** Seconds from now; negative for a token that has already expired, "never" for one with no expiry. */
  expiresIn?: number | "never";
  [claim: string]: unknown;
}

export interface World {
  readonly app: GlejtApp;
  /** The configuration the server was made from. */
  readonly config: ServerConfig;
  readonly kernel: Kernel;
  readonly shops: Shops;
  readonly store: Store;
  readonly logs: LogEntry[];
  readonly jwk: JWK;
  /** Everything the server has sent back so far, as text. */
  readonly sent: string[];
  /** Signs a token. Without arguments: Anna, a customer of shop_1, through the support assistant. */
  readonly token: (claims?: TokenClaims) => Promise<string>;
  /** A token for Marta, who may approve refunds in shop_1. */
  readonly approverToken: (claims?: TokenClaims) => Promise<string>;
  /** Sends a request to the server, the way the network would deliver it. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Calls the HTTP API. */
  readonly http: (
    method: string,
    path: string,
    options?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>;
  /** Connects a stock MCP client, as an agent would. */
  readonly agent: (token?: string) => Promise<Client>;
  /** The same data, shops and keys behind a server configured differently: a redeploy. */
  readonly redeployed: (overrides: Partial<ServerConfig>) => Promise<World>;
}

interface Shared {
  readonly publicKey: CryptoKey;
  readonly privateKey: CryptoKey;
  readonly shops: Shops;
  readonly store: Store;
}

export async function world(
  overrides: Partial<ServerConfig> & {
    register?: (kernel: Kernel, shops: Shops) => void;
    signWith?: CryptoKey;
  } = {},
  shared?: Shared,
): Promise<World> {
  const { publicKey, privateKey } =
    shared ?? (await generateKeyPair("ES256", { extractable: true }));
  const jwk = { ...(await exportJWK(publicKey)), kid: "key-1", alg: "ES256", use: "sig" };
  const shops = shared?.shops ?? new Shops();
  const store = overrides.store ?? shared?.store ?? new MemoryStore();
  const logs: LogEntry[] = [];
  const sent: string[] = [];
  const { register, signWith, ...config } = overrides;

  const resolved: ServerConfig = {
    store,
    auth: {
      issuer: ISSUER,
      agentAudience: AGENT_AUDIENCE,
      approverAudience: APPROVER_AUDIENCE,
      jwks: { keys: [jwk] },
    },
    agents: [
      {
        clientId: "support-app",
        id: "support-assistant",
        version: "2026.12",
        permissions: ["refund:create"],
      },
    ],
    log: (entry) => logs.push(entry),
    ...config,
    register: (kernel) => {
      if (register !== undefined) register(kernel, shops);
      else kernel.register(refundCapability(shops), { params: { autoApproveUpTo: 100 } });
    },
  };
  const app = createApp(resolved);

  const token = async (claims: TokenClaims = {}) => {
    const { expiresIn = 300, ...rest } = claims;
    const now = Math.floor(Date.now() / 1_000);
    const payload = {
      iss: ISSUER,
      aud: AGENT_AUDIENCE,
      sub: "cus_anna",
      tenant_id: "shop_1",
      permissions: ["refund:create"],
      client_id: "support-app",
      ...rest,
    };
    // A claim set to undefined is left out of the token altogether.
    const present = Object.fromEntries(
      Object.entries(payload).filter(([, value]) => value !== undefined),
    );
    const jwt = new SignJWT(present)
      .setProtectedHeader({ alg: "ES256", kid: "key-1" })
      .setIssuedAt(now);
    if (expiresIn !== "never") jwt.setExpirationTime(now + expiresIn);
    return jwt.sign(signWith ?? privateKey);
  };

  const fetch = async (request: Request) => {
    const response = await app.fetch(request);
    sent.push(await response.clone().text(), JSON.stringify([...response.headers]));
    return response;
  };

  return {
    app,
    config: resolved,
    kernel: app.kernel,
    shops,
    store,
    logs,
    jwk,
    sent,
    token,
    approverToken: (claims = {}) =>
      token({
        aud: APPROVER_AUDIENCE,
        sub: "emp_marta",
        permissions: ["refund:approve", "glejt:reconcile"],
        client_id: undefined,
        ...claims,
      }),
    fetch,
    http: async (method, path, options = {}) => {
      const response = await fetch(
        new Request(`http://glejt.test${path}`, {
          method,
          headers: {
            ...(options.token !== undefined && { authorization: `Bearer ${options.token}` }),
            ...(options.body !== undefined && { "content-type": "application/json" }),
            ...options.headers,
          },
          ...(options.body !== undefined && {
            body: typeof options.body === "string" ? options.body : JSON.stringify(options.body),
          }),
        }),
      );
      const text = await response.text();
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = { text };
      }
      return { status: response.status, body, headers: response.headers };
    },
    agent: async (bearer) => {
      const authorization = `Bearer ${bearer ?? (await token())}`;
      const transport = new StreamableHTTPClientTransport(new URL("http://glejt.test/mcp"), {
        fetch: (input, init) => fetch(new Request(input, init)),
        requestInit: { headers: { authorization } },
      });
      const client = new Client({ name: "test-agent", version: "1.0.0" });
      await client.connect(transport);
      return client;
    },
    redeployed: (changes) => world(changes, { publicKey, privateKey, shops, store }),
  };
}

/** The JSON a tool call came back with. */
export function resultOf(result: unknown): Record<string, unknown> & { isError: boolean } {
  const { structuredContent, isError, content } = result as {
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    content?: { type: string; text?: string }[];
  };
  const text = content?.find((item) => item.type === "text")?.text;
  const fromText = text === undefined ? {} : (JSON.parse(text) as Record<string, unknown>);
  return { ...fromText, ...structuredContent, isError: isError === true };
}
