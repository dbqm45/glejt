import { randomUUID } from "node:crypto";
import { hashCanonical, type JsonObject, type JsonValue } from "@glejt/ledger";
import type * as z from "zod";
import type { Checkpointer } from "./checkpointer.js";
import type {
  Capability,
  CheckContext,
  ErasedCapability,
  PolicyDecision,
  Risk,
} from "./capability.js";
import { OutcomeUnknownError, StateConflictError } from "./errors.js";
import type { EvidenceDraft, EvidenceRecord, EvidenceType } from "./evidence.js";
import type { AgentIdentity, Principal } from "./identity.js";
import { toJsonValue } from "./json.js";
import { MemoryStore } from "./memory-store.js";
import type { ExecutionState } from "./state.js";
import type {
  ApprovalRequest,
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
      /** Binds an approval to exactly this proposal. The approver must repeat it. */
      readonly actionDigest: string;
      readonly approverPermission: string;
      readonly expiresAt: string;
    }
  | { readonly status: "rejected"; readonly executionId: string }
  | { readonly status: "expired"; readonly executionId: string }
  | { readonly status: "failed"; readonly executionId: string; readonly error: ErrorInfo }
  | { readonly status: "outcome_unknown"; readonly executionId: string; readonly error: ErrorInfo };

/**
 * The answer to a human decision (approve, reject, reconcile). `refused`
 * means the decision itself was not accepted and the execution is unchanged.
 */
export type DecisionOutcome =
  | Outcome
  | { readonly status: "refused"; readonly executionId: string; readonly reason: ErrorInfo };

export interface ApprovalDecision {
  readonly executionId: string;
  /** The person approving. Must hold the required permission and must not be the requester. */
  readonly approver: Principal;
  /** The digest of the proposal the approver looked at. */
  readonly actionDigest: string;
}

export interface RejectionDecision {
  readonly executionId: string;
  readonly approver: Principal;
  readonly reason?: string;
}

export interface Reconciliation {
  readonly executionId: string;
  /** The person who checked what really happened. Needs the reconcile permission. */
  readonly resolver: Principal;
  readonly result:
    | { readonly status: "succeeded"; readonly output: unknown }
    | { readonly status: "failed"; readonly message?: string };
}

/** An execution waiting for a human decision, as shown to someone who may decide. */
export interface PendingApproval {
  readonly executionId: string;
  readonly approvalRequestId: string;
  readonly capability: { readonly name: string; readonly version: string };
  readonly input: JsonValue;
  readonly requestedBy: string;
  readonly agent: { readonly id: string; readonly version: string };
  readonly actionDigest: string;
  readonly approverPermission: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

export interface RecoveryOptions {
  /** How long past its time limit a running execution must be before it counts as abandoned. Defaults to 5 seconds. */
  readonly graceMs?: number;
  /** How long an execution that has not started running may sit untouched before it counts as abandoned. Defaults to 1 minute. */
  readonly idleMs?: number;
  /**
   * Set when no other process can be running executions on this store. Every
   * unfinished execution is then treated as abandoned, whatever its deadline.
   */
  readonly soleInstance?: boolean;
  /** Most executions to handle in one call. Defaults to 100. */
  readonly limit?: number;
}

export interface RecoveryReport {
  /** Authorized but never started: checked again and run. */
  readonly resumed: number;
  /** Interrupted while running, with an idempotency key: run again under the same key. */
  readonly retried: number;
  /** Interrupted while running, without an idempotency key: left for a person to reconcile. */
  readonly unknown: number;
  /** Closed without running: never decided on, or no longer allowed when checked again. */
  readonly denied: number;
  /** Changed by someone else in the meantime. */
  readonly skipped: number;
  readonly outcomes: readonly Outcome[];
}

export type Identity = { readonly principal: Principal; readonly agent: AgentIdentity };

/** What a registered capability looks like from outside: enough to offer it to an agent. */
export interface CapabilityInfo {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly risk: Risk;
  readonly permissions: readonly string[];
  /** Schema of the arguments. */
  readonly input: z.ZodType;
}

export interface KernelOptions {
  /** Defaults to an in-memory store, which loses everything on restart. */
  readonly store?: Store;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Time limit for handlers whose capability sets none. Defaults to 30 seconds. */
  readonly defaultTimeoutMs?: number;
  /** Signs the ledger as it grows. Without one, the ledger is chained but unsigned. */
  readonly checkpointer?: Checkpointer;
  /**
   * Looks up what a principal and agent are allowed to do right now. Called
   * before an execution that waited (for approval, or across a restart) is
   * run. Return undefined if either no longer exists. Without this hook, the
   * permissions recorded when the operation was proposed are used.
   */
  readonly refreshIdentity?: (
    identity: Identity,
  ) => Identity | undefined | Promise<Identity | undefined>;
  /** Permission needed to reconcile an execution with an unknown outcome. Defaults to `glejt:reconcile`. */
  readonly reconcilePermission?: string;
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

/** Everything the kernel knows about one execution while it is working on it. */
interface Run {
  readonly executionId: string;
  readonly tenantId: string;
  principal: Principal;
  agent: AgentIdentity;
  readonly capability: { readonly name: string; readonly version: string | null };
  readonly actionDigest: string | null;
  readonly paramsHash: string | null;
  readonly requestId: string | null;
  /** Set while this run holds an idempotency key. */
  readonly idempotency: IdempotencyRef | undefined;
  state: ExecutionState;
  rev: number;
}

type Problem = { readonly code: string; readonly message: string; readonly detail?: JsonObject };

type Checks = {
  readonly permissions: string[];
  readonly preconditions: string[];
  readonly policy: PolicyDecision["decision"];
};

const TIMED_OUT = Symbol("timed out");
const MAX_MESSAGE_LENGTH = 500;
const END_OF_TIME = "9999-12-31T23:59:59.999Z";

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
  readonly #refreshIdentity: KernelOptions["refreshIdentity"];
  readonly #reconcilePermission: string;
  readonly #capabilities = new Map<string, Registered>();

  constructor(options: KernelOptions = {}) {
    this.#store = options.store ?? new MemoryStore();
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.#checkpointer = options.checkpointer;
    this.#refreshIdentity = options.refreshIdentity;
    this.#reconcilePermission = options.reconcilePermission ?? "glejt:reconcile";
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

  /** The registered capabilities, in the order they were registered. */
  listCapabilities(): CapabilityInfo[] {
    return [...this.#capabilities.values()].map(({ capability }) => ({
      name: capability.name,
      version: capability.version,
      ...(capability.description !== undefined && { description: capability.description }),
      risk: capability.risk,
      permissions: [...capability.permissions],
      input: capability.input,
    }));
  }

  /**
   * Handles one proposal from start to finish. Never throws for a proposal it
   * can refuse: a refusal is a `denied` outcome with evidence. It throws only
   * if the proposal itself is malformed or the store fails.
   */
  async propose(proposal: Proposal): Promise<Outcome> {
    assertWellFormed(proposal);
    return this.#signing(proposal.principal.tenantId, () => this.#decide(proposal));
  }

  /**
   * Approves an execution that waits for approval, then runs it.
   *
   * The approval is for one exact proposal: the approver passes the digest of
   * what they looked at, and everything is checked again before the handler
   * runs. If the proposal, the organization's settings or the facts the
   * preconditions rely on changed in the meantime, nothing is executed.
   */
  async approve(decision: ApprovalDecision): Promise<DecisionOutcome> {
    assertPrincipal(decision.approver, "approver");
    return this.#signing(decision.approver.tenantId, () => this.#approve(decision));
  }

  /** Rejects an execution that waits for approval. It will not run. */
  async reject(decision: RejectionDecision): Promise<DecisionOutcome> {
    assertPrincipal(decision.approver, "approver");
    return this.#signing(decision.approver.tenantId, () => this.#reject(decision));
  }

  /**
   * Executions the given person may approve right now: waiting, not expired,
   * requested by someone else, and needing a permission the person holds.
   */
  async listPendingApprovals(approver: Principal): Promise<PendingApproval[]> {
    assertPrincipal(approver, "approver");
    if (!approver.verified) return [];
    const now = this.#now().toISOString();
    const waiting = await this.#store.listAwaitingApproval(approver.tenantId);
    return waiting.flatMap((record) => {
      const { approval, actionDigest, capability } = record;
      if (approval === undefined || actionDigest === null || capability.version === null) return [];
      if (approval.expiresAt <= now || record.principal.subject === approver.subject) return [];
      if (!approver.permissions.includes(approval.approverPermission)) return [];
      return [
        {
          executionId: record.executionId,
          approvalRequestId: approval.requestId,
          capability: { name: capability.name, version: capability.version },
          input: record.input,
          requestedBy: record.principal.subject,
          agent: { id: record.agent.id, version: record.agent.version },
          actionDigest,
          approverPermission: approval.approverPermission,
          requestedAt: record.createdAt,
          expiresAt: approval.expiresAt,
        },
      ];
    });
  }

  /**
   * Closes approval requests whose time has run out, for all tenants. Returns
   * how many were closed. A request that expired is never executed, whether
   * or not this has run: approving it checks the time as well.
   */
  async expireApprovals(limit = 100): Promise<number> {
    const due = await this.#store.listExpiredApprovals(this.#now().toISOString(), limit);
    let expired = 0;
    for (const record of due) {
      if (await this.#settled(() => this.#expire(runOf(record)))) expired += 1;
    }
    await this.#notify(due.map((record) => record.tenantId));
    return expired;
  }

  /**
   * Picks up executions that a stopped process left unfinished.
   *
   * One that was never decided on is closed, so the same proposal can be made
   * again. One that was authorized but never started is checked again and run. One
   * that was interrupted while running is run again only if its capability
   * has an idempotency key, so the downstream system can tell it is the same
   * operation. Otherwise it becomes `outcome_unknown` for a person to
   * reconcile, because running it again could apply its effect twice.
   */
  async recover(options: RecoveryOptions = {}): Promise<RecoveryReport> {
    const now = this.#now().getTime();
    const before = (ms: number) =>
      options.soleInstance ? END_OF_TIME : new Date(now - ms).toISOString();
    const abandoned = await this.#store.listRecoverable(
      {
        deadlineBefore: before(options.graceMs ?? 5_000),
        idleBefore: before(options.idleMs ?? 60_000),
      },
      options.limit ?? 100,
    );

    const counts = { resumed: 0, retried: 0, unknown: 0, denied: 0, skipped: 0 };
    const outcomes: Outcome[] = [];
    for (const record of abandoned) {
      try {
        const { kind, outcome } = await this.#recoverOne(record);
        counts[kind] += 1;
        outcomes.push(outcome);
      } catch (error) {
        if (!(error instanceof StateConflictError)) throw error;
        counts.skipped += 1;
      }
    }
    await this.#notify(abandoned.map((record) => record.tenantId));
    return { ...counts, outcomes };
  }

  /**
   * Records what really happened to an execution whose outcome is unknown,
   * after a person has checked the downstream system.
   */
  async reconcile(reconciliation: Reconciliation): Promise<DecisionOutcome> {
    assertPrincipal(reconciliation.resolver, "resolver");
    return this.#signing(reconciliation.resolver.tenantId, () => this.#reconcile(reconciliation));
  }

  getExecution(tenantId: string, executionId: string): Promise<ExecutionRecord | undefined> {
    return this.#store.getExecution(tenantId, executionId);
  }

  listEvidence(tenantId: string, executionId: string): Promise<EvidenceRecord[]> {
    return this.#store.listEvidence(tenantId, executionId);
  }

  async #decide(proposal: Proposal): Promise<Outcome> {
    const principal = snapshotPrincipal(proposal.principal);
    const agent = snapshotAgent(proposal.agent);
    const base = {
      executionId: this.#newId(),
      tenantId: principal.tenantId,
      principal,
      agent,
      requestId: proposal.requestId ?? null,
    };

    const registered = this.#capabilities.get(proposal.capability);
    if (registered === undefined) {
      const run = newRun(base, { name: proposal.capability, version: null });
      return this.#refuse(run, "unknown_capability", `No capability named ${proposal.capability}`);
    }
    const { capability, params, paramsHash } = registered;
    const identity = { name: capability.name, version: capability.version };

    const parsed = await safeParse(capability.input, proposal.input);
    if (!parsed.success) {
      const run = newRun(base, identity, null, paramsHash);
      return this.#refuse(run, "invalid_input", parsed.message);
    }
    let input: JsonValue;
    try {
      input = toJsonValue(parsed.data);
    } catch (error) {
      const run = newRun(base, identity, null, paramsHash);
      return this.#refuse(run, "invalid_input", messageOf(error));
    }

    const actionDigest = digestOf(principal, agent, identity, input, paramsHash);
    const unheld = newRun(base, identity, actionDigest, paramsHash);

    const forbidden = permissionProblem(capability, principal, agent);
    if (forbidden !== undefined) {
      return this.#refuse(unheld, forbidden.code, forbidden.message, input);
    }

    // From here on every function of the capability sees the validated input in
    // its JSON form: exactly what was hashed and what is stored for a later run.
    const context: CheckContext<unknown, unknown> = { input, params, principal, agent };

    let idempotency: IdempotencyRef | undefined;
    if (capability.idempotencyKey !== undefined) {
      let key: unknown;
      try {
        key = capability.idempotencyKey(context);
      } catch (error) {
        return this.#refuse(unheld, "idempotency_key_error", messageOf(error), input);
      }
      if (typeof key !== "string" || key.length === 0) {
        const message = "idempotencyKey must return a non-empty string";
        return this.#refuse(unheld, "idempotency_key_error", message, input);
      }
      idempotency = { capability: capability.name, key };
    }

    // Claiming the key and storing the execution happen in one step, so two
    // identical proposals arriving together cannot both get past this point.
    const run: Run = { ...unheld, idempotency };
    const created = await this.#create(run, input, { risk: capability.risk });
    if (created.status === "replay") {
      return this.#replay(run, created.executionId);
    }
    if (created.status !== "created") {
      const code = `idempotency_${created.status}`;
      const message = `Idempotency key is held by execution ${created.executionId}`;
      return this.#refuse(unheld, code, message, input, { held_by: created.executionId });
    }

    const checked = await this.#check(capability, context);
    if ("code" in checked) return this.#deny(run, checked);
    const { decision, checks } = checked;

    if (decision.decision === "require_approval") {
      const at = this.#now();
      const approval: ApprovalRequest = {
        requestId: this.#newId(),
        approverPermission: decision.approverPermission,
        expiresAt: new Date(at.getTime() + decision.expiresInMs).toISOString(),
        policyDecisionId: this.#newId(),
      };
      const detail = {
        checks,
        approval_request_id: approval.requestId,
        approver_permission: approval.approverPermission,
        expires_at: approval.expiresAt,
      };
      await this.#move(run, "awaiting_approval", detail, {
        approval,
        recordId: approval.policyDecisionId,
        at,
      });
      return {
        status: "awaiting_approval",
        executionId: run.executionId,
        actionDigest,
        approverPermission: approval.approverPermission,
        expiresAt: approval.expiresAt,
      };
    }

    await this.#move(run, "authorized", { checks });
    return this.#execute(run, registered, input);
  }

  async #approve(decision: ApprovalDecision): Promise<DecisionOutcome> {
    const { executionId, approver } = decision;
    if (!approver.verified) return refusal(executionId, UNVERIFIED);
    const record = await this.#store.getExecution(approver.tenantId, executionId);
    const waiting = awaitingApproval(record);
    if ("code" in waiting) return refusal(executionId, waiting);
    const { approval } = waiting;
    const run = runOf(waiting.record);

    if (approval.expiresAt <= this.#now().toISOString()) {
      const expired = await this.#settled(() => this.#expire(run));
      return expired ? { status: "expired", executionId } : refusal(executionId, ALREADY_DECIDED);
    }

    const unfit =
      approverProblem(approval, approver) ??
      (approver.subject === run.principal.subject
        ? { code: "self_approval", message: "The requester cannot approve their own request" }
        : undefined) ??
      (decision.actionDigest !== run.actionDigest
        ? {
            code: "digest_mismatch",
            message: "The approval is for a different proposal than the one that is waiting",
          }
        : undefined);
    if (unfit !== undefined) {
      return this.#refuseDecision(run, "approve", approver, unfit);
    }

    // The approval is in order. Whether the operation is still allowed is a
    // separate question, answered with today's facts rather than yesterday's.
    const fresh = await this.#revalidate(run, waiting.record);
    if ("code" in fresh) {
      const denied = await this.#settled(() => this.#deny(run, { ...fresh, stage: "approval" }));
      return denied?.value ?? refusal(executionId, ALREADY_DECIDED);
    }

    const detail = {
      checks: fresh.checks,
      approval: {
        approval_request_id: approval.requestId,
        policy_decision_id: approval.policyDecisionId,
        approved_by: approver.subject,
      },
    };
    const authorized = await this.#settled(() => this.#move(run, "authorized", detail));
    if (!authorized) return refusal(executionId, ALREADY_DECIDED);
    return this.#execute(run, fresh.registered, waiting.record.input);
  }

  async #reject(decision: RejectionDecision): Promise<DecisionOutcome> {
    const { executionId, approver } = decision;
    if (!approver.verified) return refusal(executionId, UNVERIFIED);
    const record = await this.#store.getExecution(approver.tenantId, executionId);
    const waiting = awaitingApproval(record);
    if ("code" in waiting) return refusal(executionId, waiting);
    const run = runOf(waiting.record);

    const unfit = approverProblem(waiting.approval, approver);
    if (unfit !== undefined) return this.#refuseDecision(run, "reject", approver, unfit);

    const detail = {
      approval_request_id: waiting.approval.requestId,
      rejected_by: approver.subject,
      ...(decision.reason !== undefined && { reason: brief(decision.reason) }),
    };
    const error = {
      code: "rejected",
      message: brief(decision.reason ?? "Rejected by an approver"),
    };
    const rejected = await this.#settled(() =>
      this.#move(run, "rejected", detail, { error, settle: "released" }),
    );
    return rejected ? { status: "rejected", executionId } : refusal(executionId, ALREADY_DECIDED);
  }

  async #reconcile(reconciliation: Reconciliation): Promise<DecisionOutcome> {
    const { executionId, resolver, result } = reconciliation;
    if (!resolver.verified) return refusal(executionId, UNVERIFIED);
    const record = await this.#store.getExecution(resolver.tenantId, executionId);
    if (record === undefined) return refusal(executionId, NOT_FOUND);
    if (record.state !== "outcome_unknown") {
      return refusal(executionId, {
        code: "not_outcome_unknown",
        message: `The execution is ${record.state}, so there is nothing to reconcile`,
      });
    }
    const run = runOf(record);

    if (!resolver.permissions.includes(this.#reconcilePermission)) {
      return this.#refuseDecision(run, "reconcile", resolver, {
        code: "missing_permission",
        message: `Reconciling needs the permission ${this.#reconcilePermission}`,
      });
    }

    if (result.status === "failed") {
      const error = {
        code: "reconciled_failed",
        message: brief(result.message ?? "Confirmed that the operation did not take effect"),
      };
      const detail = { reconciled_by: resolver.subject, error };
      const done = await this.#settled(() =>
        this.#move(run, "failed", detail, { error, settle: "released" }),
      );
      return done
        ? { status: "failed", executionId, error }
        : refusal(executionId, ALREADY_DECIDED);
    }

    const registered = this.#capabilities.get(run.capability.name);
    const parsed =
      registered?.capability.version === run.capability.version
        ? await safeParse(registered.capability.output, result.output)
        : { success: false as const, message: "The capability is not registered in this version" };
    let output: JsonValue | undefined;
    let invalid = parsed.success ? undefined : parsed.message;
    if (parsed.success) {
      try {
        output = toJsonValue(parsed.data);
      } catch (error) {
        invalid = messageOf(error);
      }
    }
    if (output === undefined) {
      return this.#refuseDecision(run, "reconcile", resolver, {
        code: "invalid_output",
        message: invalid ?? "The output is not valid",
      });
    }

    const detail = { reconciled_by: resolver.subject, output_hash: hashCanonical(output) };
    const stored = output;
    const done = await this.#settled(() =>
      this.#move(run, "succeeded", detail, { output: stored, settle: "succeeded" }),
    );
    return done
      ? { status: "succeeded", executionId, output, replayed: false }
      : refusal(executionId, ALREADY_DECIDED);
  }

  async #recoverOne(
    record: ExecutionRecord,
  ): Promise<{ kind: "resumed" | "retried" | "unknown" | "denied"; outcome: Outcome }> {
    const run = runOf(record);

    if (record.state === "proposed") {
      // No decision was reached and nothing ran. Closing it frees its idempotency key.
      const problem = {
        code: "interrupted",
        message: "The process stopped before the proposal was decided on",
        stage: "recovery",
      };
      return { kind: "denied", outcome: await this.#deny(run, problem) };
    }

    if (record.state === "authorized") {
      // The handler never started, so this is no different from a first run.
      const fresh = await this.#revalidate(run, record);
      if ("code" in fresh) {
        return { kind: "denied", outcome: await this.#deny(run, { ...fresh, stage: "recovery" }) };
      }
      return {
        kind: "resumed",
        outcome: await this.#execute(run, fresh.registered, record.input),
      };
    }

    const registered = this.#capabilities.get(run.capability.name);
    if (
      registered?.capability.version === run.capability.version &&
      registered.paramsHash === run.paramsHash &&
      run.idempotency !== undefined
    ) {
      return { kind: "retried", outcome: await this.#execute(run, registered, record.input) };
    }
    const message = "The process stopped while the operation was running";
    return { kind: "unknown", outcome: await this.#finishUnknown(run, "interrupted", message) };
  }

  /**
   * Checks an execution that has been waiting against the present: the same
   * capability and settings, the stored proposal untouched, the requester
   * still allowed, the preconditions still true and the policy still willing.
   */
  async #revalidate(
    run: Run,
    record: ExecutionRecord,
  ): Promise<{ registered: Registered; checks: Checks } | (Problem & { code: string })> {
    const registered = this.#capabilities.get(run.capability.name);
    if (registered?.capability.version !== run.capability.version) {
      return {
        code: "capability_changed",
        message: `Capability ${run.capability.name} is no longer registered in version ${String(run.capability.version)}`,
      };
    }
    const { capability, params, paramsHash } = registered;
    const identity = { name: capability.name, version: capability.version };

    // Recomputed from what is stored now. A changed argument, identity or
    // setting gives a different digest than the one that was approved.
    if (
      digestOf(run.principal, run.agent, identity, record.input, paramsHash) !== run.actionDigest
    ) {
      return {
        code: "proposal_changed",
        message: "The proposal or the organization's settings changed after it was made",
      };
    }

    if (this.#refreshIdentity !== undefined) {
      let current: Identity | undefined;
      try {
        current = await this.#refreshIdentity({ principal: run.principal, agent: run.agent });
      } catch (error) {
        return { code: "identity_error", message: messageOf(error) };
      }
      if (current === undefined) {
        return { code: "identity_revoked", message: "The requester or the agent no longer exists" };
      }
      const principal = snapshotPrincipal(current.principal);
      const agent = snapshotAgent(current.agent);
      const same =
        principal.tenantId === run.principal.tenantId &&
        principal.subject === run.principal.subject &&
        agent.id === run.agent.id &&
        agent.version === run.agent.version;
      if (!same) {
        return { code: "identity_changed", message: "The refreshed identity is a different one" };
      }
      run.principal = principal;
      run.agent = agent;
    }

    const forbidden = permissionProblem(capability, run.principal, run.agent);
    if (forbidden !== undefined) return forbidden;

    const context = { input: record.input, params, principal: run.principal, agent: run.agent };
    const checked = await this.#check(capability, context);
    return "code" in checked ? checked : { registered, checks: checked.checks };
  }

  /** Runs the preconditions and the policy of a capability. */
  async #check(
    capability: ErasedCapability,
    context: CheckContext<unknown, unknown>,
  ): Promise<{ decision: PolicyDecision; checks: Checks } | Problem> {
    for (const precondition of capability.preconditions ?? []) {
      const detail = { precondition: precondition.name };
      let result;
      try {
        result = await precondition.check(context);
      } catch (error) {
        return { code: "precondition_error", message: messageOf(error), detail };
      }
      if (!result.ok) return { code: "precondition_failed", message: result.reason, detail };
    }

    let decision: PolicyDecision;
    try {
      decision = (await capability.policy?.(context)) ?? { decision: "auto" };
    } catch (error) {
      return { code: "policy_error", message: messageOf(error) };
    }
    if (decision.decision === "deny") return { code: "policy_denied", message: decision.reason };
    if (
      decision.decision === "require_approval" &&
      (!(decision.expiresInMs > 0) || decision.approverPermission.length === 0)
    ) {
      return {
        code: "policy_error",
        message: "Policy returned an incomplete approval requirement",
      };
    }
    return {
      decision,
      checks: {
        permissions: [...capability.permissions],
        preconditions: (capability.preconditions ?? []).map((item) => item.name),
        policy: decision.decision,
      },
    };
  }

  /** Runs the handler of an authorized execution and records what happened. */
  async #execute(run: Run, registered: Registered, input: JsonValue): Promise<Outcome> {
    const { capability, params } = registered;
    const { executionId } = run;
    const timeoutMs = capability.limits?.timeoutMs ?? this.#defaultTimeoutMs;
    const controller = new AbortController();

    // The intent is on record before the handler is called. If the process dies
    // in between, the execution is found in `executing` rather than lost.
    const at = this.#now();
    await this.#move(
      run,
      "executing",
      { timeout_ms: timeoutMs, ...(run.state === "executing" && { retry: true }) },
      { deadlineAt: new Date(at.getTime() + timeoutMs).toISOString(), at },
    );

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
        principal: run.principal,
        agent: run.agent,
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

  async #expire(run: Run): Promise<void> {
    const error = {
      code: "expired",
      message: "Nobody decided before the approval request expired",
    };
    await this.#move(run, "expired", {}, { error, settle: "released" });
  }

  /** Answers a repeated proposal with the result of the execution that already ran. */
  async #replay(run: Run, originalId: string): Promise<Outcome> {
    const original = await this.#store.getExecution(run.tenantId, originalId);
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
    return await this.#deny(unheld, { code, message, detail });
  }

  async #deny(run: Run, problem: Problem & { readonly stage?: string }): Promise<Outcome> {
    const reason = { code: problem.code, message: problem.message };
    const detail = {
      ...problem.detail,
      ...(problem.stage !== undefined && { stage: problem.stage }),
      reason,
    };
    await this.#move(run, "denied", detail, { error: reason, settle: "released" });
    return { status: "denied", executionId: run.executionId, reason };
  }

  /** Records that someone tried to decide on an execution and was not allowed to. */
  async #refuseDecision(
    run: Run,
    action: "approve" | "reject" | "reconcile",
    by: Principal,
    reason: ErrorInfo,
  ): Promise<DecisionOutcome> {
    const detail = { action, attempted_by: by.subject, reason };
    await this.#store.appendEvidence(this.#draft(run, "decision_refused", detail));
    return refusal(run.executionId, reason);
  }

  #create(run: Run, input: JsonValue, detail: JsonObject) {
    const at = this.#now().toISOString();
    const execution: ExecutionRecord = {
      executionId: run.executionId,
      tenantId: run.tenantId,
      principal: run.principal,
      agent: run.agent,
      capability: run.capability,
      actionDigest: run.actionDigest,
      paramsHash: run.paramsHash,
      requestId: run.requestId,
      idempotencyKey: run.idempotency?.key ?? null,
      state: "proposed",
      rev: 0,
      input,
      createdAt: at,
      updatedAt: at,
    };
    const inputHash = run.actionDigest === null ? null : hashCanonical(input);
    return this.#store.createExecution({
      execution,
      evidence: this.#draft(run, "proposed", { ...detail, input_hash: inputHash }, { at }),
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
      readonly approval?: ApprovalRequest;
      readonly deadlineAt?: string;
      readonly recordId?: string;
      readonly at?: Date;
    } = {},
  ): Promise<void> {
    const at = (extras.at ?? this.#now()).toISOString();
    await this.#store.transition(
      {
        tenantId: run.tenantId,
        executionId: run.executionId,
        from: run.state,
        to,
        expectedRev: run.rev,
        at,
        ...(extras.output !== undefined && { output: extras.output }),
        ...(extras.error !== undefined && { error: extras.error }),
        ...(extras.approval !== undefined && { approval: extras.approval }),
        ...(extras.deadlineAt !== undefined && { deadlineAt: extras.deadlineAt }),
        ...(run.idempotency !== undefined &&
          extras.settle !== undefined && {
            idempotency: { ...run.idempotency, settle: extras.settle },
          }),
      },
      this.#draft(run, to, detail, {
        at,
        ...(extras.recordId !== undefined && { recordId: extras.recordId }),
      }),
    );
    run.state = to;
    run.rev += 1;
  }

  #draft(
    run: Run,
    type: EvidenceType,
    detail: JsonObject,
    options: { readonly at?: string; readonly recordId?: string } = {},
  ): EvidenceDraft {
    return {
      schema_version: 1,
      record_id: options.recordId ?? this.#newId(),
      execution_id: run.executionId,
      type,
      ts: options.at ?? this.#now().toISOString(),
      tenant_id: run.tenantId,
      subject: run.principal.subject,
      agent: { id: run.agent.id, version: run.agent.version },
      capability: run.capability,
      action_digest: run.actionDigest,
      params_hash: run.paramsHash,
      request_id: run.requestId,
      detail,
    };
  }

  /**
   * Runs a step that may lose a race against another decision on the same
   * execution. Returns undefined if it lost; the execution is then untouched.
   */
  async #settled<T>(step: () => Promise<T>): Promise<{ readonly value: T } | undefined> {
    try {
      return { value: await step() };
    } catch (error) {
      if (error instanceof StateConflictError) return undefined;
      throw error;
    }
  }

  /** Runs an operation, then lets the checkpointer know the tenant's ledger has grown. */
  async #signing<T>(tenantId: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      await this.#checkpointer?.notify(tenantId);
    }
  }

  async #notify(tenantIds: readonly string[]): Promise<void> {
    for (const tenantId of new Set(tenantIds)) await this.#checkpointer?.notify(tenantId);
  }
}

export function createKernel(options?: KernelOptions): Kernel {
  return new Kernel(options);
}

const NOT_FOUND: ErrorInfo = { code: "not_found", message: "No such execution" };
// An unverified person's claim to belong to a tenant is not trusted either, so
// nothing is looked up and nothing is written on their behalf.
const UNVERIFIED: ErrorInfo = {
  code: "unverified_principal",
  message: "The person deciding is not verified",
};
const ALREADY_DECIDED: ErrorInfo = {
  code: "already_decided",
  message: "Someone else decided on this execution first",
};

function refusal(executionId: string, reason: ErrorInfo): DecisionOutcome {
  return { status: "refused", executionId, reason: { code: reason.code, message: reason.message } };
}

function newRun(
  base: Pick<Run, "executionId" | "tenantId" | "principal" | "agent" | "requestId">,
  capability: Run["capability"],
  actionDigest: string | null = null,
  paramsHash: string | null = null,
): Run {
  return {
    ...base,
    capability,
    actionDigest,
    paramsHash,
    idempotency: undefined,
    state: "proposed",
    rev: 0,
  };
}

/** Picks a stored execution back up. */
function runOf(record: ExecutionRecord): Run {
  return {
    executionId: record.executionId,
    tenantId: record.tenantId,
    principal: record.principal,
    agent: record.agent,
    capability: record.capability,
    actionDigest: record.actionDigest,
    paramsHash: record.paramsHash,
    requestId: record.requestId,
    idempotency:
      record.idempotencyKey === null
        ? undefined
        : { capability: record.capability.name, key: record.idempotencyKey },
    state: record.state,
    rev: record.rev,
  };
}

/**
 * The hash that stands for "this exact operation": who asks, through which
 * agent, for what, with which arguments, under which settings.
 */
function digestOf(
  principal: Principal,
  agent: AgentIdentity,
  capability: { readonly name: string; readonly version: string },
  input: JsonValue,
  paramsHash: string,
): string {
  return hashCanonical({
    schema_version: 1,
    tenant_id: principal.tenantId,
    subject: principal.subject,
    agent: { id: agent.id, version: agent.version },
    capability: { name: capability.name, version: capability.version },
    input,
    params_hash: paramsHash,
  });
}

function awaitingApproval(
  record: ExecutionRecord | undefined,
): { record: ExecutionRecord; approval: ApprovalRequest } | ErrorInfo {
  // An execution of another tenant is reported exactly like one that does not exist.
  if (record === undefined) return NOT_FOUND;
  if (record.state !== "awaiting_approval" || record.approval === undefined) {
    return {
      code: "not_awaiting_approval",
      message: `The execution is ${record.state}, so there is nothing to decide`,
    };
  }
  return { record, approval: record.approval };
}

function approverProblem(approval: ApprovalRequest, approver: Principal): ErrorInfo | undefined {
  if (!approver.permissions.includes(approval.approverPermission)) {
    return {
      code: "missing_permission",
      message: `Deciding needs the permission ${approval.approverPermission}`,
    };
  }
  return undefined;
}

/** Says why the principal and agent may not use the capability, if they may not. */
function permissionProblem(
  capability: ErasedCapability,
  principal: Principal,
  agent: AgentIdentity,
): ErrorInfo | undefined {
  if (!principal.verified) {
    return { code: "unverified_principal", message: "The principal is not verified" };
  }
  const required = capability.permissions;
  const fromPrincipal = required.filter((item) => !principal.permissions.includes(item));
  const fromAgent = required.filter((item) => !agent.permissions.includes(item));
  const parts = [
    ...(fromPrincipal.length > 0 ? [`principal lacks ${fromPrincipal.join(", ")}`] : []),
    ...(fromAgent.length > 0 ? [`agent lacks ${fromAgent.join(", ")}`] : []),
  ];
  return parts.length > 0 ? { code: "missing_permission", message: parts.join("; ") } : undefined;
}

/** Keeps only the fields that make up a principal, so nothing else gets stored. */
function snapshotPrincipal(principal: Principal): Principal {
  return {
    tenantId: principal.tenantId,
    subject: principal.subject,
    verified: principal.verified,
    permissions: [...principal.permissions],
  };
}

function snapshotAgent(agent: AgentIdentity): AgentIdentity {
  return { id: agent.id, version: agent.version, permissions: [...agent.permissions] };
}

/** Rejects proposals the kernel could not even record, such as one without a tenant. */
function assertWellFormed(proposal: Proposal): void {
  const { principal, agent } = proposal as Partial<Proposal>;
  const problems = [
    isNonEmptyString(proposal.capability) ? undefined : "capability",
    ...principalProblems(principal, "principal"),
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

function assertPrincipal(principal: Principal, role: string): void {
  const problems = principalProblems(principal, role);
  if (problems.length > 0) throw new TypeError(`Invalid ${problems.join(", ")}`);
}

function principalProblems(principal: Principal | undefined, role: string): string[] {
  return [
    isNonEmptyString(principal?.tenantId) ? undefined : `${role}.tenantId`,
    isNonEmptyString(principal?.subject) ? undefined : `${role}.subject`,
    typeof principal?.verified === "boolean" ? undefined : `${role}.verified`,
    isStringArray(principal?.permissions) ? undefined : `${role}.permissions`,
  ].filter((problem) => problem !== undefined);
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
