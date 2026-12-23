/** The person or system on whose behalf an operation is proposed. */
export interface Principal {
  readonly tenantId: string;
  readonly subject: string;
  /** True only when the host has authenticated this subject. */
  readonly verified: boolean;
  readonly permissions: readonly string[];
}

/** The agent that proposes an operation on a principal's behalf. */
export interface AgentIdentity {
  readonly id: string;
  readonly version: string;
  /** Permissions this agent may exercise. It can never exceed the principal's own. */
  readonly permissions: readonly string[];
}
