/**
 * Thrown by a capability handler when it cannot tell whether the operation
 * took effect, for example after a network error in the middle of a call.
 *
 * Any other error thrown by a handler means the operation definitely did not
 * take effect and may be attempted again.
 */
export class OutcomeUnknownError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OutcomeUnknownError";
  }
}

/**
 * Thrown by a store when an execution is no longer in the state the caller
 * expected, because something else changed it first.
 */
export class StateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateConflictError";
  }
}
