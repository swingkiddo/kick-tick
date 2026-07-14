import { createHash } from "crypto";
import { Keypair } from "@solana/web3.js";

/** Test-only stable keys; never use this derivation outside a local validator. */
export function deterministicKeypair(name: string): Keypair {
  if (!name) throw new Error("wallet name is required");
  return Keypair.fromSeed(createHash("sha256").update(`kicktick-test-wallet:${name}`).digest());
}
