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
