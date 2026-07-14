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

export function isParticipantProofBlockedError(error: unknown): error is ParticipantProofBlockedError {
  return error instanceof ParticipantProofBlockedError;
}
