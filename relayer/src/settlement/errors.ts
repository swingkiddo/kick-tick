export type ParticipantProofBlockReason =
  | "missing"
  | "zero"
  | "double"
  | "opposite_participant"
  | "contradictory";

/** A proof was fetched, but it cannot safely resolve the triggering event. */
export class ParticipantProofBlockedError extends Error {
  readonly name = "ParticipantProofBlockedError";

  constructor(
    readonly reason: ParticipantProofBlockReason,
    message: string,
  ) {
    super(message);
  }
}

/** No exact proof-capable sequence was observed at the market boundary. */
export class ProofSequenceUnavailableError extends Error {
  readonly name = "ProofSequenceUnavailableError";
}

export function isParticipantProofBlockedError(error: unknown): error is ParticipantProofBlockedError {
  return error instanceof ParticipantProofBlockedError;
}

export function isProofSequenceUnavailableError(error: unknown): error is ProofSequenceUnavailableError {
  return error instanceof ProofSequenceUnavailableError;
}
