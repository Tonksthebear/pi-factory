/** A refusal the caller can act on: an agent gets it as a tool error, a person as a command error. */
export class FactoryError extends Error {
  override name = "FactoryError";
}

/** A refusal by the self-judging rules (refuseOwn, refuseLoosening) or by role: the caller may not do this. */
export class Forbidden extends FactoryError {
  override name = "Forbidden";
}

/** Raised when a never-admitted message is sent to a thread already sealed as retired. */
export class RetiredThreadError extends FactoryError {
  override name = "RetiredThreadError";
  constructor(readonly threadId: string) {
    super(`Thread ${threadId} is retired and cannot accept new messages.`);
  }
}
