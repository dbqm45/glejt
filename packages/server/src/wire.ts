import type { DecisionOutcome, ErrorInfo, ExecutionRecord, PendingApproval } from "@glejt/core";

/**
 * Error codes whose message was written by the kernel, by the author of a
 * capability (a failed precondition, a policy's reason) or by a person
 * deciding (a rejection). These are meant to be read by whoever asked.
 */
const AUTHORED = new Set([
  "invalid_input",
  "unknown_capability",
  "unverified_principal",
  "missing_permission",
  "precondition_failed",
  "policy_denied",
  "identity_revoked",
  "identity_changed",
  "capability_changed",
  "proposal_changed",
  "rejected",
  "expired",
  "reconciled_failed",
  "not_found",
  "not_awaiting_approval",
  "not_outcome_unknown",
  "already_decided",
  "digest_mismatch",
  "self_approval",
]);

const CHECK_BY_HAND = "Do not try again; a person has to check.";

/**
 * What is said instead of a message that came from something that threw: a
 * handler, a precondition, a policy, a lookup. Such text can carry anything,
 * including a password from a connection string, so it stays inside the Glejt
 * process. The full message is in the stored execution.
 */
const INSTEAD: Readonly<Record<string, string>> = {
  handler_error: "The operation failed. Nothing was changed.",
  outcome_unknown: `It is not known whether the operation took effect. ${CHECK_BY_HAND}`,
  timeout: `The operation did not finish in time, so it is not known whether it took effect. ${CHECK_BY_HAND}`,
  invalid_output: `The operation ran but its result could not be recorded. ${CHECK_BY_HAND}`,
  interrupted: `The operation was interrupted, so it is not known whether it took effect. ${CHECK_BY_HAND}`,
  precondition_error: "A check that has to pass first could not be carried out.",
  policy_error: "The rules for this operation could not be evaluated.",
  idempotency_key_error: "The request could not be told apart from earlier ones.",
  identity_error: "The requester's current permissions could not be looked up.",
};

/**
 * An error as it may be shown outside the Glejt process. Only messages known
 * to be written for the reader pass; a code this list has not heard of gets a
 * general sentence, so a new kind of error cannot leak by default.
 */
export function publicError(error: ErrorInfo): ErrorInfo {
  const authored =
    AUTHORED.has(error.code) ||
    (error.code.startsWith("idempotency_") && error.code !== "idempotency_key_error");
  return {
    code: error.code,
    message: authored
      ? error.message
      : (INSTEAD[error.code] ?? "The operation could not be completed."),
  };
}

export type WireOutcome = Record<string, unknown> & { status: string; execution_id: string };

/** An outcome in the form sent over HTTP and MCP. */
export function outcomeToWire(outcome: DecisionOutcome): WireOutcome {
  const base = { status: outcome.status, execution_id: outcome.executionId };
  switch (outcome.status) {
    case "succeeded":
      return { ...base, output: outcome.output, replayed: outcome.replayed };
    case "denied":
    case "refused":
      return { ...base, reason: publicError(outcome.reason) };
    case "awaiting_approval":
      return {
        ...base,
        approver_permission: outcome.approverPermission,
        expires_at: outcome.expiresAt,
      };
    case "failed":
    case "outcome_unknown":
      return { ...base, error: publicError(outcome.error) };
    case "rejected":
    case "expired":
      return base;
  }
}

/** A stored execution as its requester may see it. */
export function executionToWire(record: ExecutionRecord): WireOutcome {
  return {
    status: record.state,
    execution_id: record.executionId,
    capability: record.capability.name,
    requested_at: record.createdAt,
    updated_at: record.updatedAt,
    ...(record.state === "succeeded" && record.output !== undefined && { output: record.output }),
    ...(record.state === "awaiting_approval" &&
      record.approval !== undefined && { expires_at: record.approval.expiresAt }),
    ...(record.error !== undefined &&
      record.state !== "succeeded" && { reason: publicError(record.error) }),
  };
}

export function pendingToWire(pending: PendingApproval): Record<string, unknown> {
  return {
    execution_id: pending.executionId,
    approval_request_id: pending.approvalRequestId,
    capability: pending.capability,
    input: pending.input,
    requested_by: pending.requestedBy,
    agent: pending.agent,
    action_digest: pending.actionDigest,
    approver_permission: pending.approverPermission,
    requested_at: pending.requestedAt,
    expires_at: pending.expiresAt,
  };
}
