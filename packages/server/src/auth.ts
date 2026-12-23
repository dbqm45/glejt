import type { AgentIdentity, Principal } from "@glejt/core";
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { DEFAULT_ALGORITHMS, type AgentConfig, type AuthConfig } from "./config.js";

/** Why a request was not let in. `detail` is for the log, never for the caller. */
export interface AuthFailure {
  readonly ok: false;
  readonly status: 401 | 403;
  readonly code: string;
  readonly message: string;
  readonly detail?: string;
}

export interface Authenticated {
  readonly ok: true;
  readonly principal: Principal;
  readonly claims: JWTPayload;
}

/**
 * Turns a bearer token into a verified identity. Everything the kernel is
 * told about who is asking comes from here; nothing comes from the request
 * body or from the agent.
 */
export class Authenticator {
  readonly #auth: AuthConfig;
  readonly #agents: ReadonlyMap<string, AgentConfig>;
  readonly #keys: JWTVerifyGetKey;

  constructor(auth: AuthConfig, agents: readonly AgentConfig[]) {
    this.#auth = auth;
    this.#agents = new Map(agents.map((agent) => [agent.clientId, agent]));
    this.#keys =
      auth.jwks !== undefined
        ? createLocalJWKSet(auth.jwks)
        : createRemoteJWKSet(new URL(auth.jwksUri ?? ""));
  }

  /** Verifies the request's token for the given audience and reads the person from it. */
  async authenticate(request: Request, audience: string): Promise<Authenticated | AuthFailure> {
    const header = request.headers.get("authorization");
    const token = header === null ? undefined : /^Bearer +([^\s]+)$/i.exec(header)?.[1];
    if (token === undefined) return unauthorized("No bearer token was sent");

    let claims: JWTPayload;
    try {
      const verified = await jwtVerify(token, this.#keys, {
        issuer: this.#auth.issuer,
        audience,
        algorithms: [...(this.#auth.algorithms ?? DEFAULT_ALGORITHMS)],
        clockTolerance: this.#auth.clockToleranceSeconds ?? 5,
        requiredClaims: ["exp", "sub"],
      });
      claims = verified.payload;
    } catch (error) {
      return unauthorized(error instanceof Error ? error.message : String(error));
    }

    // A token good at both doors would let whoever holds it ask for an
    // operation and then approve it. Such a token is good at neither.
    const other =
      audience === this.#auth.agentAudience
        ? this.#auth.approverAudience
        : this.#auth.agentAudience;
    if ([claims.aud].flat().includes(other)) {
      return unauthorized("The token is made out to both agents and approvers");
    }

    const tenantId = claims[this.#auth.claims?.tenant ?? "tenant_id"];
    if (typeof tenantId !== "string" || tenantId.length === 0) {
      return forbidden("no_tenant", "The token does not say which tenant the person belongs to");
    }
    if (typeof claims.sub !== "string" || claims.sub.length === 0) {
      return unauthorized("The token has no subject");
    }
    return {
      ok: true,
      claims,
      principal: {
        tenantId,
        subject: claims.sub,
        verified: true,
        permissions: permissionsOf(claims[this.#auth.claims?.permissions ?? "permissions"]),
      },
    };
  }

  /** The agent a token was issued to, as configured here. The token does not get to describe it. */
  agentOf(claims: JWTPayload): AgentIdentity | AuthFailure {
    const name = this.#auth.claims?.client;
    const clientId = name !== undefined ? claims[name] : (claims["client_id"] ?? claims["azp"]);
    const agent = typeof clientId === "string" ? this.#agents.get(clientId) : undefined;
    if (agent === undefined) {
      return forbidden("unknown_agent", "The token was not issued to an agent this server knows");
    }
    return { id: agent.id, version: agent.version, permissions: [...agent.permissions] };
  }

  /** The agent as configured right now, or undefined if it is no longer configured. */
  currentAgent(agent: AgentIdentity): AgentIdentity | undefined {
    for (const candidate of this.#agents.values()) {
      if (candidate.id === agent.id && candidate.version === agent.version) {
        return {
          id: candidate.id,
          version: candidate.version,
          permissions: [...candidate.permissions],
        };
      }
    }
    return undefined;
  }
}

function permissionsOf(claim: unknown): string[] {
  if (typeof claim === "string") return claim.split(" ").filter((item) => item.length > 0);
  if (Array.isArray(claim)) return claim.filter((item) => typeof item === "string");
  return [];
}

// Callers are told only that the token was not accepted. Which check failed is
// useful to an attacker and goes to the log instead.
function unauthorized(detail: string): AuthFailure {
  return {
    ok: false,
    status: 401,
    code: "invalid_token",
    message: "A valid token for this endpoint is required",
    detail,
  };
}

function forbidden(code: string, message: string): AuthFailure {
  return { ok: false, status: 403, code, message };
}
