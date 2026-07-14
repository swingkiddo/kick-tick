/** Deterministic identifiers for an isolated E2E session. */
export class DeterministicAllocator {
  private nextValue: bigint;

  constructor(namespace: number, start = 1n) {
    if (!Number.isSafeInteger(namespace) || namespace <= 0) throw new Error("namespace must be a positive safe integer");
    this.nextValue = BigInt(namespace) * 1_000_000n + start;
  }

  next(): bigint { return this.nextValue++; }
}
