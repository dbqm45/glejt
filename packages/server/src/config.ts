import type { CheckpointerOptions, Kernel, Principal, Store } from "@glejt/core";
import type { JSONWebKeySet } from "jose";

/** An agent that may connect, and what it may do at most. */
export interface AgentConfig {
  /** The value of the client claim in the tokens this agent presents. */
  readonly clientId: string;
  readonly id: string;
  readonly version: string;
  /** What the agent may do. An operation needs the permission from both the agent and the person. */
  readonly permissions: readonly string[];
}

export interface AuthConfig {
  /** Who issues the tokens: the `iss` claim every token must carry. */
  readonly issuer: string;
  /** The `aud` claim of tokens that agents present to carry out operations. */
  readonly agentAudience: string;
  /**
   * The `aud` claim of tokens that people present to approve, reject and
   * reconcile. It must differ from `agentAudience`, so that a token handed to
   * an agent can never be used to approve what the agent asked for.
   */
  readonly approverAudience: string;
  /** Where the issuer publishes its public keys. Give this or `jwks`. */
  readonly jwksUri?: string;
  /** The issuer's public keys, given directly. Give this or `jwksUri`. */
  readonly jwks?: JSONWebKeySet;
  /** Accepted signature algorithms. Defaults to RS256, PS256, ES256 and EdDSA. */
  readonly algorithms?: readonly string[];
  /** How far the issuer's clock and ours may disagree. Defaults to 5 seconds. */
  readonly clockToleranceSeconds?: number;
  /** Names of the claims that are not standard. */
  readonly claims?: {
    /** The tenant the person belongs to. Defaults to `tenant_id`. */
    readonly tenant?: string;
    /** The person's permissions: a list, or one string separated by spaces. Defaults to `permissions`. */
    readonly permissions?: string;
    /** Which agent the token was issued to. Defaults to `client_id`, then `azp`. */
    readonly client?: string;
  };
}

export interface LogEntry {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly [detail: string]: unknown;
}

export interface ServerConfig {
  /** Name shown to MCP clients. Defaults to `glejt`. */
  readonly name?: string;
  /** Where executions and the ledger are kept. Defaults to memory, which a restart empties. */
  readonly store?: Store;
  /** Signs the ledger as it grows. Without it the ledger is chained but unsigned. */
  readonly ledger?: Omit<CheckpointerOptions, "store">;
  /** Registers the operations agents may ask for. */
  readonly register: (kernel: Kernel) => void;
  readonly auth: AuthConfig;
  readonly agents: readonly AgentConfig[];
  /**
   * Looks up what a person may do right now. Called before an operation that
   * waited (for approval, or across a restart) is carried out. Return
   * undefined if the person no longer exists. Without it, the permissions
   * from the token the operation was proposed with are used.
   */
  readonly refreshPrincipal?: (
    principal: Principal,
  ) => Principal | undefined | Promise<Principal | undefined>;
  /** Permission needed to reconcile an unknown outcome. Defaults to `glejt:reconcile`. */
  readonly reconcilePermission?: string;
  /** Permission needed to export the ledger for checking. Defaults to `glejt:audit`. */
  readonly auditPermission?: string;
  readonly listen?: {
    /** Defaults to `127.0.0.1`: reachable from this machine only. */
    readonly host?: string;
    /** Defaults to 8787. */
    readonly port?: number;
  };
  readonly maintenance?: {
    /** How often expired requests are closed and abandoned operations picked up. Defaults to 30 seconds. */
    readonly intervalMs?: number;
    /** Set when no other Glejt process uses the same store. Unfinished operations are then picked up at once. */
    readonly soleInstance?: boolean;
  };
  /** Receives log entries. Defaults to one line of JSON per entry on stderr. */
  readonly log?: (entry: LogEntry) => void;
  /** Called on shutdown, after the server has stopped: the place to close the store. */
  readonly onClose?: () => void | Promise<void>;
}

const SAFE_ALGORITHMS = new Set([
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
]);
export const DEFAULT_ALGORITHMS: readonly string[] = ["RS256", "PS256", "ES256", "EdDSA"];
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k"];

/**
 * Checks a server configuration and returns it. Use it for the default
 * export of the file given to `glejt serve --config`.
 */
export function defineConfig(config: ServerConfig): ServerConfig {
  const problems = configProblems(config);
  if (problems.length > 0) {
    throw new TypeError(`Invalid Glejt server configuration:\n- ${problems.join("\n- ")}`);
  }
  return config;
}

function configProblems(config: ServerConfig): string[] {
  const problems: string[] = [];
  const candidate = config as Partial<ServerConfig> | null | undefined;
  if (typeof candidate !== "object" || candidate === null) return ["it must be an object"];
  if (typeof candidate.register !== "function") problems.push("register must be a function");

  const { auth, agents } = candidate;
  if (typeof auth !== "object") {
    problems.push("auth is required");
  } else {
    for (const field of ["issuer", "agentAudience", "approverAudience"] as const) {
      if (!nonEmpty(auth[field])) problems.push(`auth.${field} must be a non-empty string`);
    }
    if (nonEmpty(auth.agentAudience) && auth.agentAudience === auth.approverAudience) {
      problems.push(
        "auth.agentAudience and auth.approverAudience must differ, or a token given to an agent could approve the agent's own requests",
      );
    }
    if ((auth.jwksUri === undefined) === (auth.jwks === undefined)) {
      problems.push("auth needs exactly one of jwksUri and jwks");
    }
    if (auth.jwksUri !== undefined) problems.push(...jwksUriProblems(auth.jwksUri));
    if (auth.jwks !== undefined) problems.push(...jwksProblems(auth.jwks));
    for (const algorithm of auth.algorithms ?? []) {
      if (!SAFE_ALGORITHMS.has(algorithm)) {
        problems.push(
          `auth.algorithms: ${algorithm} is not accepted; only public-key signatures are`,
        );
      }
    }
    if (auth.algorithms?.length === 0) problems.push("auth.algorithms must not be empty");
  }

  if (!Array.isArray(agents) || agents.length === 0) {
    problems.push("agents must list at least one agent");
  } else {
    const seen = new Set<string>();
    for (const [index, agent] of (agents as Partial<AgentConfig>[]).entries()) {
      for (const field of ["clientId", "id", "version"] as const) {
        if (!nonEmpty(agent[field])) problems.push(`agents[${String(index)}].${field} is required`);
      }
      if (
        !Array.isArray(agent.permissions) ||
        !agent.permissions.every((item) => typeof item === "string")
      ) {
        problems.push(`agents[${String(index)}].permissions must be a list of strings`);
      }
      if (nonEmpty(agent.clientId)) {
        if (seen.has(agent.clientId)) {
          problems.push(`agents: client id ${agent.clientId} appears more than once`);
        }
        seen.add(agent.clientId);
      }
    }
  }

  const port = candidate.listen?.port;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
    problems.push("listen.port must be a port number");
  }
  const interval = candidate.maintenance?.intervalMs;
  if (interval !== undefined && !(interval >= 1_000)) {
    problems.push("maintenance.intervalMs must be at least 1000");
  }
  return problems;
}

function jwksUriProblems(uri: string): string[] {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return ["auth.jwksUri must be a URL"];
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && local)) return [];
  // Keys fetched over plain HTTP could be swapped on the way by whoever sits in between.
  return ["auth.jwksUri must use https (plain http is accepted for localhost only)"];
}

function jwksProblems(jwks: JSONWebKeySet): string[] {
  const keys: unknown = (jwks as Partial<JSONWebKeySet> | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0)
    return ["auth.jwks.keys must list at least one key"];
  const problems: string[] = [];
  for (const [index, key] of (keys as Record<string, unknown>[]).entries()) {
    if (key["kty"] === "oct" || PRIVATE_JWK_MEMBERS.some((member) => member in key)) {
      problems.push(
        `auth.jwks.keys[${String(index)}] is a secret or private key; only public keys belong here`,
      );
    }
  }
  return problems;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
