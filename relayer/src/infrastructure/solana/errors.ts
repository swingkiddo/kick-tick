export class AnchorClientError extends Error {
  constructor(message: string, public readonly logs?: string[]) {
    super(message);
    this.name = "AnchorClientError";
  }
}

export class PositionLayoutVersionError extends AnchorClientError {
  constructor(actualLength: number) {
    super(`incompatible Position account layout: expected version with 126 bytes, received ${actualLength}`);
    this.name = "PositionLayoutVersionError";
  }
}

export class ConfigLayoutVersionError extends AnchorClientError {
  constructor(actualLength: number) {
    super(`incompatible Config account layout: expected 242 bytes without finality_delay, received ${actualLength}`);
    this.name = "ConfigLayoutVersionError";
  }
}
