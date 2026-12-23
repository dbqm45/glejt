import type * as z from "zod";
import type { AgentIdentity, Principal } from "./identity.js";

export type Risk = "low" | "medium" | "high";

/** What a precondition, policy or idempotency-key function gets to look at. */
export interface CheckContext<TInput, TParams> {
  readonly input: TInput;
  /** Organization-specific settings for this capability, such as limits. */
  readonly params: TParams;
  readonly principal: Principal;
  readonly agent: AgentIdentity;
}

export type PreconditionResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * A check that must pass before the operation may run. Preconditions are where
 * arguments get tied to verified facts, e.g. "this order belongs to this
 * customer". A schema alone cannot express that.
 */
export interface Precondition<TInput, TParams> {
  readonly name: string;
  readonly check: (
    context: CheckContext<TInput, TParams>,
  ) => PreconditionResult | Promise<PreconditionResult>;
}

export type PolicyDecision =
  | { readonly decision: "auto" }
  | {
      readonly decision: "require_approval";
      /** Permission a human must hold to approve. */
      readonly approverPermission: string;
      readonly expiresInMs: number;
    }
  | { readonly decision: "deny"; readonly reason: string };

export interface HandlerContext<TParams> {
  readonly executionId: string;
  /**
   * Stable key for this operation. Pass it to the downstream system so that a
   * retry cannot apply the same effect twice.
   */
  readonly idempotencyKey: string | undefined;
  readonly params: TParams;
  readonly principal: Principal;
  readonly agent: AgentIdentity;
  /** Aborted when the time limit is reached. */
  readonly signal: AbortSignal;
}

export interface CapabilityDefinition<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TParams extends z.ZodType,
> {
  /** Dotted lowercase name, e.g. `refund.create`. */
  readonly name: string;
  /** Semantic version of this contract, e.g. `1.0.0`. */
  readonly version: string;
  readonly description?: string;
  readonly risk: Risk;
  readonly input: TInput;
  readonly output: TOutput;
  /** Schema of the organization-specific settings. Omit if there are none. */
  readonly params?: TParams;
  /** Permissions that both the principal and the agent must hold. */
  readonly permissions: readonly string[];
  readonly preconditions?: readonly Precondition<z.output<TInput>, z.output<TParams>>[];
  /** Decides between automatic execution, human approval and denial. Defaults to automatic. */
  readonly policy?: (
    context: CheckContext<z.output<TInput>, z.output<TParams>>,
  ) => PolicyDecision | Promise<PolicyDecision>;
  /** Identifies "the same operation". Required for high-risk capabilities. */
  readonly idempotencyKey?: (context: CheckContext<z.output<TInput>, z.output<TParams>>) => string;
  readonly limits?: { readonly timeoutMs?: number };
  /**
   * Performs the operation. Throw `OutcomeUnknownError` if it is unclear
   * whether the effect happened; any other error means it did not.
   */
  readonly handler: (
    input: z.output<TInput>,
    context: HandlerContext<z.output<TParams>>,
  ) => Promise<z.input<TOutput>>;
}

declare const capabilityBrand: unique symbol;

/** A validated capability contract, as returned by `defineCapability`. */
export type Capability<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
  TParams extends z.ZodType = z.ZodType,
> = CapabilityDefinition<TInput, TOutput, TParams> & { readonly [capabilityBrand]: true };

/**
 * A capability as the kernel sees it once its type parameters are gone. The
 * kernel validates input, params and output against the capability's own
 * schemas before and after calling any of these functions.
 */
export interface ErasedCapability {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly risk: Risk;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  readonly params?: z.ZodType;
  readonly permissions: readonly string[];
  readonly preconditions?: readonly Precondition<unknown, unknown>[];
  readonly policy?: (
    context: CheckContext<unknown, unknown>,
  ) => PolicyDecision | Promise<PolicyDecision>;
  readonly idempotencyKey?: (context: CheckContext<unknown, unknown>) => string;
  readonly limits?: { readonly timeoutMs?: number };
  readonly handler: (input: unknown, context: HandlerContext<unknown>) => Promise<unknown>;
}

const NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * Declares an operation an agent may propose, together with the rules for
 * allowing it. Throws a `TypeError` if the contract is incomplete.
 */
export function defineCapability<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TParams extends z.ZodType = z.ZodUndefined,
>(
  definition: CapabilityDefinition<TInput, TOutput, TParams>,
): Capability<TInput, TOutput, TParams> {
  const { name, version, permissions, risk, idempotencyKey, limits } = definition;

  if (!NAME_PATTERN.test(name)) {
    throw new TypeError(
      `Invalid capability name "${name}": use dotted lowercase, e.g. "refund.create"`,
    );
  }
  if (!VERSION_PATTERN.test(version)) {
    throw new TypeError(`Capability ${name}: version must look like "1.0.0", got "${version}"`);
  }
  if (permissions.length === 0 || permissions.some((permission) => permission.length === 0)) {
    throw new TypeError(`Capability ${name}: at least one non-empty permission is required`);
  }
  if (risk === "high" && idempotencyKey === undefined) {
    throw new TypeError(`Capability ${name}: a high-risk capability must define idempotencyKey`);
  }
  if (limits?.timeoutMs !== undefined && !(limits.timeoutMs > 0)) {
    throw new TypeError(`Capability ${name}: limits.timeoutMs must be greater than 0`);
  }
  const preconditionNames = (definition.preconditions ?? []).map((item) => item.name);
  if (new Set(preconditionNames).size !== preconditionNames.length) {
    throw new TypeError(`Capability ${name}: precondition names must be unique`);
  }

  return Object.freeze({ ...definition }) as Capability<TInput, TOutput, TParams>;
}
