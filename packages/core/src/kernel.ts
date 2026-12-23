import { randomUUID } from "node:crypto";
import { hashCanonical, type JsonObject, type JsonValue } from "@glejt/ledger";
import type * as z from "zod";
import type { Checkpointer } from "./checkpointer.js";
import type { Capability, CheckContext, ErasedCapability, PolicyDecision } from "./capability.js";
import { OutcomeUnknownError } from "./errors.js";
import type { EvidenceDraft, EvidenceRecord, EvidenceType } from "./evidence.js";
import type { AgentIdentity, Principal } from "./identity.js";
import { toJsonValue } from "./json.js";
import { MemoryStore } from "./memory-store.js";
import type { ExecutionState } from "./state.js";
import type {
  ErrorInfo,
  ExecutionRecord,
  IdempotencyRef,
  IdempotencySettlement,
  Store,
} from "./store.js";

/** A request by an agent to perform one operation on a principal's behalf. */
export interface Proposal {
  /** Name of a registered capability. */
  readonly capability: string;
  /** Arguments as produced by the model. Validated before anything else happens. */
  readonly input: unknown;
  readonly principal: Principal;
  readonly agent: AgentIdentity;
  /** The caller's own identifier for this request, kept with the evidence. */
  readonly requestId?: string;
}

export type Outcome =
  | {
      readonly status: "succeeded";
      readonly executionId: string;
      readonly output: JsonValue;
      /** True when this is the stored result of an earlier, identical proposal. */
      readonly replayed: boolean;
    }
  | { readonly status: "denied"; readonly executionId: string; readonly reason: ErrorInfo }
  | {
      readonly status: "awaiting_approval";
      readonly executionId: string;
      readonly approverPermission: string;
      readonly expiresAt: string;
    }
  | { readonly status: "failed"; readonly executionId: string; readonly error: ErrorInfo }
  | { readonly status: "outcome_unknown"; readonly executionId: string; readonly error: ErrorInfo };

export interface KernelOptions {
  /** Defaults to an in-memory store, which loses everything on restart. */
  readonly store?: Store;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Time limit for handlers whose capability sets none. Defaults to 30 seconds. */
  readonly defaultTimeoutMs?: number;
  /** Signs the ledger as it grows. Without one, the ledger is chained but unsigned. */
  readonly checkpointer?: Checkpointer;
}

type RegistrationSettings<TParams extends z.ZodType> =
  undefined extends z.input<TParams>
    ? [settings?: { readonly params?: z.input<TParams> }]
    : [settings: { readonly params: z.input<TParams> }];

interface Registered {
  readonly capability: ErasedCapability;
  readonly params: unknown;
  readonly paramsHash: string;
}

/** Everything the kernel knows about one proposal while it is being handled. */
interface Run {
  readonly executionId: string;
  readonly proposal: Proposal;
  readonly capability: { readonly name: string; readonly version: string | null };
  readonly actionDigest: string | null;
  readonly paramsHash: string | null;
  /** Set while this run holds an idempotency key. */
  readonly idempotency: IdempotencyRef | undefined;
  state: ExecutionState;
}

const TIMED_OUT = Symbol("timed out");
const MAX_MESSAGE_LENGTH = 500;

/**
 * Decides whether a proposed operation may run, runs it, and records evidence
 * of every step. A handler is only ever called from here, after the proposal
 * has been validated and authorized.
 */
export class Kernel {
  readonly #store: Store;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #defaultTimeoutMs: number;
  readonly #checkpointer: Checkpointer | undefined;
  readonly #capabilities = new Map<string, Registered>();

  constructor(options: KernelOptions = {}) {
    this.#store = options.store ?? new MemoryStore();
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.#checkpointer = options.checkpointer;
  }

  /**
   * Makes a capability available to agents. `params` are the organization's
   * settings for it and are validated against the capability's params schema.
   */
  register<TInput extends z.ZodType, TOutput extends z.ZodType, TParams extends z.ZodType>(
    capability: Capability<TInput, TOutput, TParams>,
    ...[settings]: RegistrationSettings<TParams>
  ): void {
    // The one place where the static types are dropped: from here on every value
    // passed to the capability's functions is validated against its schemas first.
    const erased = capability as unknown as ErasedCapability;
    if (this.#capabilities.has(erased.name)) {
      throw new Error(`Capability ${erased.name} is already registered`);
    }

    let params: unknown;
    if (erased.params !== undefined) {
      const parsed = erased.params.safeParse(settings?.params);
      if (!parsed.success) {
        throw new TypeError(
          `Invalid params for capability ${erased.name}: ${describeIssues(parsed.error)}`,
        );
      }
      params = parsed.data;
    } else if (settings?.params !== undefined) {
      throw new TypeError(`Capability ${erased.name} does not take params`);
    }

    const paramsHash = hashCanonical(toJsonValue(params ?? null));
    this.#capabilities.set(erased.name, { capability: erased, params, paramsHash });
  }

  /**
   * Handles one proposal from start to finish. Never throws for a proposal it
   * can refuse: a refusal is a `denied` outcome with evidence. It throws only
   * if the proposal itself is malformed or the store fails.
   */
  async propose(proposal: Proposal): Promise<Outcome> {
    assertWellFormed(proposal);
    try {
      return await this.#decide(proposal);
    } finally {
      // Whatever the outcome, new evidence was written and wants a signature.
      await this.#checkpointer?.notify(proposal.principal.tenantId);
    }
  }

  async #decide(proposal: Proposal): Promise<Outcome> {
    const { principal, agent } = proposal;
    const executionId = this.#newId();

    const registered = this.#capabilities.get(proposal.capability);
    if (registered === undefined) {
      const run = newRun(executionId, proposal, { name: proposal.capability, version: null });
      return this.#refuse(run, "unknown_capability", `No capability named ${proposal.capability}`);
    }
    const { capability, params, paramsHash } = registered;
    const identity = { name: capability.name, version: capability.version };

    const parsed = await safeParse(capability.input, proposal.input);
    if (!parsed.success) {
      const run = newRun(executionId, proposal, identity, null, paramsHash);
      return this.#refuse(run, "invalid_input", parsed.message);
    }
    let input: JsonValue;
    try {
      input = toJsonValue(parsed.data);
    } catch (error) {
      const run = newRun(executionId, proposal, identity, null, paramsHash);
      return this.#refuse(run, "invalid_input", messageOf(error));
    }

    const actionDigest = hashCanonical({
      schema_version: 1,
      tenant_id: principal.tenantId,
      subject: principal.subject,
      agent: { id: agent.id, version: agent.version },
      capability: identity,
      input,
      params_hash: paramsHash,
    });
    const base = newRun(executionId, proposal, identity, actionDigest, paramsHash);

    if (!principal.verified) {
      return this.#refuse(base, "unverified_principal", "The principal is not verified", input);
    }
    const missing = missingPermissions(capability.permissions, principal, agent);
    if (missing !== undefined) {
      return this.#refuse(base, "missing_permission", missing, input);
    }

    const context: CheckContext<unknown, unknown> = {
      input: parsed.data,
      params,
      principal,
      agent,
    };

    let idempotency: IdempotencyRef | undefined;
    if (capability.idempotencyKey !== undefined) {
      let key: unknown;
      try {
        key = capability.idempotencyKey(context);
      } catch (error) {
        return this.#refuse(base, "idempotency_key_error", messageOf(error), input);
      }
      if (typeof key !== "string" || key.length === 0) {
        const message = "idempotencyKey must return a non-empty string";
        return this.#refuse(base, "idempotency_key_error", message, input);
      }
      idempotency = { capability: capability.name, key };
    }

    // Claiming the key and storing the execution happen in one step, so two
    // identical proposals arriving together cannot both get past this point.
    const run: Run = { ...base, idempotency };
    const created = await this.#create(run, input, { risk: capability.risk });
    if (created.status === "replay") {
      return this.#replay(run, created.executionId);
    }
    if (created.status !== "created") {
      const code = `idempotency_${created.status}`;
      const message = `Idempotency key is held by execution ${created.executionId}`;
      return this.#refuse(base, code, message, input, { held_by: created.executionId });
    }

    for (const precondition of capability.preconditions ?? []) {
      let result;
      try {
        result = await precondition.check(context);
      } catch (error) {
        const detail = { precondition: precondition.name };
        return this.#deny(run, "precondition_error", messageOf(error), detail);
      }
      if (!result.ok) {
        const detail = { precondition: precondition.name };
        return this.#deny(run, "precondition_failed", result.reason, detail);
      }
    }

    let decision: PolicyDecision;
    try {
      decision = (await capability.policy?.(context)) ?? { decision: "auto" };
    } catch (error) {
      return this.#deny(run, "policy_error", messageOf(error));
    }

    const checks = {
      permissions: [...capability.permissions],
      preconditions: (capability.preconditions ?? []).map((item) => item.name),
      policy: decision.decision,
    };

    switch (decision.decision) {
      case "deny":
        return this.#deny(run, "policy_denied", decision.reason);

      case "require_approval": {
        if (!(decision.expiresInMs > 0) || decision.approverPermission.length === 0) {
          const message = "Policy returned an incomplete approval requirement";
          return this.#deny(run, "policy_error", message);
        }
        const expiresAt = new Date(this.#now().getTime() + decision.expiresInMs).toISOString();
        await this.#move(run, "awaiting_approval", {
          checks,
          approver_permission: decision.approverPermission,
          expires_at: expiresAt,
        });
        return {
          status: "awaiting_approval",
          executionId,
          approverPermission: decision.approverPermission,
          expiresAt,
        };
      }

      case "auto":
        await this.#move(run, "authorized", { checks });
        return this.#execute(run, registered, parsed.data);
    }
  }

  getExecution(tenantId: string, executionId: string): Promise<ExecutionRecord | undefined> {
    return this.#store.getExecution(tenantId, executionId);
  }

  listEvidence(tenantId: string, executionId: string): Promise<EvidenceRecord[]> {
    return this.#store.listEvidence(tenantId, executionId);
  }

  /** Runs the handler of an authorized execution and records what happened. */
  async #execute(run: Run, registered: Registered, input: unknown): Promise<Outcome> {
    const { capability, params } = registered;
    const { executionId } = run;
    const timeoutMs = capability.limits?.timeoutMs ?? this.#defaultTimeoutMs;
    const controller = new AbortController();

    // The intent is on record before the handler is called. If the process dies
    // in between, the execution is found in `executing` rather than lost.
    await this.#move(run, "executing", { timeout_ms: timeoutMs });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeLimit = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        resolve(TIMED_OUT);
      }, timeoutMs);
    });
    const work = Promise.resolve().then(() =>
      capability.handler(input, {
        executionId,
        idempotencyKey: run.idempotency?.key,
        params,
        principal: run.proposal.principal,
        agent: run.proposal.agent,
        signal: controller.signal,
      }),
    );
    // A handler that fails after its time limit must not crash the process.
    work.catch(() => undefined);

    let result: unknown;
    try {
      result = await Promise.race([work, timeLimit]);
    } catch (error) {
      if (error instanceof OutcomeUnknownError) {
        return await this.#finishUnknown(run, "outcome_unknown", messageOf(error));
      }
      const info = { code: "handler_error", message: messageOf(error) };
      await this.#move(run, "failed", { error: info }, { error: info, settle: "released" });
      return { status: "failed", executionId, error: info };
    } finally {
      clearTimeout(timer);
    }

    if (result === TIMED_OUT) {
      controller.abort(new Error(`Timed out after ${String(timeoutMs)} ms`));
      return this.#finishUnknown(run, "timeout", `No result within ${String(timeoutMs)} ms`);
    }

    // The operation has taken effect by now. If its result cannot be recorded
    // faithfully, the honest state is "unknown", not "failed".
    const parsed = await safeParse(capability.output, result);
    if (!parsed.success) {
      return this.#finishUnknown(run, "invalid_output", parsed.message);
    }
    let output: JsonValue;
    try {
      output = toJsonValue(parsed.data);
    } catch (error) {
      return this.#finishUnknown(run, "invalid_output", messageOf(error));
    }

    const detail = { output_hash: hashCanonical(output) };
    await this.#move(run, "succeeded", detail, { output, settle: "succeeded" });
    return { status: "succeeded", executionId, output, replayed: false };
  }

  async #finishUnknown(run: Run, code: string, message: string): Promise<Outcome> {
    const error = { code, message };
    await this.#move(run, "outcome_unknown", { error }, { error, settle: "outcome_unknown" });
    return { status: "outcome_unknown", executionId: run.executionId, error };
  }

  /** Answers a repeated proposal with the result of the execution that already ran. */
  async #replay(run: Run, originalId: string): Promise<Outcome> {
    const tenantId = run.proposal.principal.tenantId;
    const original = await this.#store.getExecution(tenantId, originalId);
    if (original?.output === undefined) {
      throw new Error(`Execution ${originalId} has no stored result to replay`);
    }
    await this.#store.appendEvidence(
      this.#draft({ ...run, executionId: originalId }, "duplicate_request", {}),
    );
    return {
      status: "succeeded",
      executionId: originalId,
      output: original.output,
      replayed: true,
    };
  }

  /** Records a proposal that is refused before it holds anything, and denies it. */
  async #refuse(
    run: Run,
    code: string,
    message: string,
    input: JsonValue = null,
    detail: JsonObject = {},
  ): Promise<Outcome> {
    const unheld: Run = { ...run, idempotency: undefined };
    await this.#create(unheld, input, {});
    return await this.#deny(unheld, code, message, detail);
  }

  async #deny(run: Run, code: string, message: string, detail: JsonObject = {}): Promise<Outcome> {
    const reason = { code, message };
    await this.#move(run, "denied", { ...detail, reason }, { error: reason, settle: "released" });
    return { status: "denied", executionId: run.executionId, reason };
  }

  #create(run: Run, input: JsonValue, detail: JsonObject) {
    const { principal, agent } = run.proposal;
    const at = this.#now().toISOString();
    const execution: ExecutionRecord = {
      executionId: run.executionId,
      tenantId: principal.tenantId,
      subject: principal.subject,
      agent: { id: agent.id, version: agent.version },
      capability: run.capability,
      actionDigest: run.actionDigest,
      requestId: run.proposal.requestId ?? null,
      idempotencyKey: run.idempotency?.key ?? null,
      state: "proposed",
      input,
      createdAt: at,
      updatedAt: at,
    };
    const inputHash = run.actionDigest === null ? null : hashCanonical(input);
    return this.#store.createExecution({
      execution,
      evidence: this.#draft(run, "proposed", { ...detail, input_hash: inputHash }, at),
      ...(run.idempotency !== undefined && { idempotency: run.idempotency }),
    });
  }

  async #move(
    run: Run,
    to: ExecutionState,
    detail: JsonObject,
    extras: {
      readonly output?: JsonValue;
      readonly error?: ErrorInfo;
      readonly settle?: IdempotencySettlement;
    } = {},
  ): Promise<void> {
    const at = this.#now().toISOString();
    await this.#store.transition(
      {
        tenantId: run.proposal.principal.tenantId,
        executionId: run.executionId,
        from: run.state,
        to,
        at,
        ...(extras.output !== undefined && { output: extras.output }),
        ...(extras.error !== undefined && { error: extras.error }),
        ...(run.idempotency !== undefined &&
          extras.settle !== undefined && {
            idempotency: { ...run.idempotency, settle: extras.settle },
          }),
      },
      this.#draft(run, to, detail, at),
    );
    run.state = to;
  }

  #draft(run: Run, type: EvidenceType, detail: JsonObject, at?: string): EvidenceDraft {
    const { principal, agent, requestId } = run.proposal;
    return {
      schema_version: 1,
      record_id: this.#newId(),
      execution_id: run.executionId,
      type,
      ts: at ?? this.#now().toISOString(),
      tenant_id: principal.tenantId,
      subject: principal.subject,
      agent: { id: agent.id, version: agent.version },
      capability: run.capability,
      action_digest: run.actionDigest,
      params_hash: run.paramsHash,
      request_id: requestId ?? null,
      detail,
    };
  }
}

export function createKernel(options?: KernelOptions): Kernel {
  return new Kernel(options);
}

function newRun(
  executionId: string,
  proposal: Proposal,
  capability: Run["capability"],
  actionDigest: string | null = null,
  paramsHash: string | null = null,
): Run {
  return {
    executionId,
    proposal,
    capability,
    actionDigest,
    paramsHash,
    idempotency: undefined,
    state: "proposed",
  };
}

/** Says which required permissions are not held by both the principal and the agent. */
function missingPermissions(
  required: readonly string[],
  principal: Principal,
  agent: AgentIdentity,
): string | undefined {
  const fromPrincipal = required.filter((item) => !principal.permissions.includes(item));
  const fromAgent = required.filter((item) => !agent.permissions.includes(item));
  const parts = [
    ...(fromPrincipal.length > 0 ? [`principal lacks ${fromPrincipal.join(", ")}`] : []),
    ...(fromAgent.length > 0 ? [`agent lacks ${fromAgent.join(", ")}`] : []),
  ];
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/** Rejects proposals the kernel could not even record, such as one without a tenant. */
function assertWellFormed(proposal: Proposal): void {
  const { principal, agent } = proposal as Partial<Proposal>;
  const problems = [
    isNonEmptyString(proposal.capability) ? undefined : "capability",
    isNonEmptyString(principal?.tenantId) ? undefined : "principal.tenantId",
    isNonEmptyString(principal?.subject) ? undefined : "principal.subject",
    typeof principal?.verified === "boolean" ? undefined : "principal.verified",
    isStringArray(principal?.permissions) ? undefined : "principal.permissions",
    isNonEmptyString(agent?.id) ? undefined : "agent.id",
    isNonEmptyString(agent?.version) ? undefined : "agent.version",
    isStringArray(agent?.permissions) ? undefined : "agent.permissions",
    proposal.requestId === undefined || isNonEmptyString(proposal.requestId)
      ? undefined
      : "requestId",
  ].filter((problem) => problem !== undefined);

  if (problems.length > 0) {
    throw new TypeError(`Malformed proposal: invalid ${problems.join(", ")}`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

type ParseResult =
  | { readonly success: true; readonly data: unknown }
  | { readonly success: false; readonly message: string };

/** Validates a value against a schema. A schema that throws counts as a failed validation. */
async function safeParse(schema: z.ZodType, value: unknown): Promise<ParseResult> {
  try {
    const result = await schema.safeParseAsync(value);
    return result.success
      ? { success: true, data: result.data }
      : { success: false, message: describeIssues(result.error) };
  } catch (error) {
    return { success: false, message: messageOf(error) };
  }
}

function describeIssues(error: z.ZodError): string {
  const text = error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
  return brief(text);
}

function messageOf(error: unknown): string {
  return brief(error instanceof Error ? error.message : String(error));
}

function brief(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}
