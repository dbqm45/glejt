import {
  createCheckpointer,
  createKernel,
  MemoryStore,
  type Checkpointer,
  type Kernel,
  type Principal,
} from "@glejt/core";
import { Authenticator, type AuthFailure } from "./auth.js";
import { defineConfig, type LogEntry, type ServerConfig } from "./config.js";
import { createMcp, type McpIdentity } from "./mcp.js";
import { VERSION } from "./version.js";
import { outcomeToWire, pendingToWire } from "./wire.js";

/**
 * Glejt as a service, without the network: a function from request to
 * response, plus the housekeeping that has to run beside it.
 */
export interface GlejtApp {
  readonly kernel: Kernel;
  /** Answers one HTTP request. Never throws. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Picks up what an earlier process left unfinished and starts the periodic housekeeping. */
  start(): Promise<void>;
  /** One round of housekeeping: closes expired requests, picks up abandoned operations. */
  maintain(): Promise<void>;
  /** Stops housekeeping, signs what is still unsigned and calls `onClose`. */
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1_048_576;
const APPROVAL = /^\/v1\/approvals\/([^/]+)\/(approve|reject)$/;
const RECONCILE = /^\/v1\/executions\/([^/]+)\/reconcile$/;

export function createApp(input: ServerConfig): GlejtApp {
  const config = defineConfig(input);
  const log = config.log ?? logToStderr;
  const authenticator = new Authenticator(config.auth, config.agents);

  const store = config.store ?? new MemoryStore();
  if (config.store === undefined) {
    log({
      level: "warn",
      message:
        "No store is configured: everything is kept in memory and lost when the process stops",
    });
  }
  let checkpointer: Checkpointer | undefined;
  if (config.ledger !== undefined) {
    checkpointer = createCheckpointer({ ...config.ledger, store });
  } else {
    log({
      level: "warn",
      message: "No ledger signing is configured: the evidence is chained but not signed",
    });
  }

  const kernel = createKernel({
    store,
    ...(checkpointer !== undefined && { checkpointer }),
    ...(config.reconcilePermission !== undefined && {
      reconcilePermission: config.reconcilePermission,
    }),
    // An operation that waited is carried out with today's permissions: the
    // agent's from this configuration, the person's from wherever the
    // deployment keeps them.
    refreshIdentity: async ({ principal, agent }) => {
      const currentAgent = authenticator.currentAgent(agent);
      if (currentAgent === undefined) return undefined;
      const currentPrincipal =
        config.refreshPrincipal === undefined
          ? principal
          : await config.refreshPrincipal(principal);
      return currentPrincipal === undefined
        ? undefined
        : { principal: currentPrincipal, agent: currentAgent };
    },
  });
  config.register(kernel);
  if (kernel.listCapabilities().length === 0) {
    throw new Error("The configuration registers no capabilities, so there is nothing to serve");
  }

  const mcp = createMcp({
    kernel,
    name: config.name ?? "glejt",
    version: VERSION,
    identityOf: (extra) => extra?.["glejt"] as McpIdentity | undefined,
    log,
  });

  async function serveMcp(request: Request): Promise<Response> {
    const who = await authenticator.authenticate(request, config.auth.agentAudience);
    if (!who.ok) return refuse(who, request);
    const agent = authenticator.agentOf(who.claims);
    if ("ok" in agent) return refuse(agent, request);
    const identity: McpIdentity = { principal: who.principal, agent };
    // The token itself is not passed on: nothing past this point needs it.
    return mcp.fetch(request, {
      authInfo: { token: "", clientId: agent.id, scopes: [], extra: { glejt: identity } },
    });
  }

  async function serveApprovals(request: Request, url: URL): Promise<Response> {
    const who = await authenticator.authenticate(request, config.auth.approverAudience);
    if (!who.ok) return refuse(who, request);
    const person: Principal = who.principal;

    if (url.pathname === "/v1/approvals") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      const pending = await kernel.listPendingApprovals(person);
      return json(200, { approvals: pending.map(pendingToWire) });
    }

    if (url.pathname === "/v1/ledger") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      const needed = config.auditPermission ?? "glejt:audit";
      if (!person.permissions.includes(needed)) {
        return problem(403, "missing_permission", `Exporting the ledger needs ${needed}`);
      }
      // Sign what is still unsigned first, so the export can be checked up to its last entry.
      try {
        await checkpointer?.checkpoint(person.tenantId);
      } catch (error) {
        log({ level: "error", message: "The ledger could not be signed before export", error });
      }
      return json(200, await store.exportLedger(person.tenantId));
    }

    const approval = APPROVAL.exec(url.pathname);
    const reconcile = RECONCILE.exec(url.pathname);
    if (approval === null && reconcile === null) return notFound();
    if (request.method !== "POST") return methodNotAllowed("POST");
    const body = await readJson(request);
    if (body instanceof Response) return body;

    const executionId = idOf(approval?.[1] ?? reconcile?.[1]);
    if (executionId === undefined) return notFound();

    if (approval !== null) {
      if (approval[2] === "reject") {
        const reason = body["reason"];
        if (reason !== undefined && typeof reason !== "string") {
          return problem(422, "invalid_request", "reason must be a string");
        }
        const outcome = await kernel.reject({
          executionId,
          approver: person,
          ...(reason !== undefined && { reason }),
        });
        return decision(outcome);
      }
      const actionDigest = body["action_digest"];
      if (typeof actionDigest !== "string" || actionDigest.length === 0) {
        return problem(
          422,
          "invalid_request",
          "action_digest is required: it names the exact request you are approving",
        );
      }
      return decision(await kernel.approve({ executionId, approver: person, actionDigest }));
    }

    const result = body["result"];
    const status = isRecord(result) ? result["status"] : undefined;
    if (!isRecord(result) || (status !== "succeeded" && status !== "failed")) {
      return problem(422, "invalid_request", 'result.status must be "succeeded" or "failed"');
    }
    if (status === "failed") {
      const message = result["message"];
      if (message !== undefined && typeof message !== "string") {
        return problem(422, "invalid_request", "result.message must be a string");
      }
      return decision(
        await kernel.reconcile({
          executionId,
          resolver: person,
          result: { status, ...(message !== undefined && { message }) },
        }),
      );
    }
    return decision(
      await kernel.reconcile({
        executionId,
        resolver: person,
        result: { status, output: result["output"] },
      }),
    );
  }

  function refuse(failure: AuthFailure, request: Request): Response {
    log({
      level: "warn",
      message: "Request not let in",
      path: new URL(request.url).pathname,
      code: failure.code,
      ...(failure.detail !== undefined && { detail: failure.detail }),
    });
    return problem(
      failure.status,
      failure.code,
      failure.message,
      failure.status === 401 ? { "www-authenticate": 'Bearer error="invalid_token"' } : {},
    );
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  async function maintain(): Promise<void> {
    const expired = await kernel.expireApprovals();
    const report = await kernel.recover({
      ...(config.maintenance?.soleInstance === true && { soleInstance: true }),
    });
    const picked = report.outcomes.length + report.skipped;
    if (expired > 0 || picked > 0) {
      log({
        level: "info",
        message: "Housekeeping",
        expired,
        resumed: report.resumed,
        retried: report.retried,
        unknown: report.unknown,
        denied: report.denied,
        skipped: report.skipped,
      });
    }
  }

  function schedule(): void {
    if (closed) return;
    timer = setTimeout(() => {
      maintain()
        .catch((error: unknown) => {
          log({ level: "error", message: "Housekeeping failed", error });
        })
        .finally(schedule);
    }, config.maintenance?.intervalMs ?? 30_000);
  }

  return {
    kernel,

    fetch: async (request) => {
      try {
        const url = new URL(request.url);
        if (url.pathname === "/healthz") {
          return request.method === "GET" ? json(200, { status: "ok" }) : methodNotAllowed("GET");
        }
        if (url.pathname === "/mcp") return await serveMcp(request);
        if (url.pathname.startsWith("/v1/")) return await serveApprovals(request, url);
        return notFound();
      } catch (error) {
        log({ level: "error", message: "Request failed", error });
        return problem(500, "internal_error", "Glejt could not process the request");
      }
    },

    start: async () => {
      await maintain();
      schedule();
    },

    maintain,

    close: async () => {
      closed = true;
      clearTimeout(timer);
      await mcp.close();
      await checkpointer?.close();
      await config.onClose?.();
    },
  };
}

/** HTTP status for the answer to a decision. A decision that was accepted is 200, whatever came of it. */
function decision(outcome: Parameters<typeof outcomeToWire>[0]): Response {
  if (outcome.status !== "refused") return json(200, outcomeToWire(outcome));
  const status = REFUSAL_STATUS[outcome.reason.code] ?? 409;
  return json(status, outcomeToWire(outcome));
}

const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  not_found: 404,
  missing_permission: 403,
  self_approval: 403,
  unverified_principal: 403,
  invalid_output: 422,
  // digest_mismatch, not_awaiting_approval, not_outcome_unknown, already_decided: 409
};

/** The execution id from a path segment, or undefined if the segment is not properly encoded. */
function idOf(segment: string | undefined): string | undefined {
  try {
    return segment === undefined ? undefined : decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    return problem(415, "unsupported_media_type", "Send the request body as application/json");
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return problem(413, "too_large", "The request body is too large");
  let text: string;
  try {
    text = await request.text();
  } catch {
    return problem(400, "invalid_request", "The request body could not be read");
  }
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    return problem(413, "too_large", "The request body is too large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return problem(400, "invalid_request", "The request body is not valid JSON");
  }
  return isRecord(parsed)
    ? parsed
    : problem(422, "invalid_request", "The request body must be a JSON object");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

function problem(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return json(status, { error: { code, message } }, headers);
}

function notFound(): Response {
  return problem(404, "not_found", "There is nothing at this address");
}

function methodNotAllowed(allow: string): Response {
  return problem(405, "method_not_allowed", `Use ${allow} here`, { allow });
}

/** One line of JSON per entry. Errors are written out, since `JSON.stringify` would drop them. */
export function logToStderr(entry: LogEntry): void {
  const line = JSON.stringify(
    { time: new Date().toISOString(), ...entry },
    (_key, value: unknown) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value,
  );
  process.stderr.write(`${line}\n`);
}
