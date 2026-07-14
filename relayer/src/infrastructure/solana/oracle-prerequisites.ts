import { BN } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";

const MILLISECONDS_PER_DAY = 86_400_000;
const DAILY_SCORES_ROOTS_SEED = "daily_scores_roots";

const CLUSTERS: Record<string, { genesisHash: string; txoracleProgramId: string }> = {
  devnet: {
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    txoracleProgramId: "6pW64gN1s2uqjHkn1unFeEjAwJkPGHoppGvS715wyP2J",
  },
  "mainnet-beta": {
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    txoracleProgramId: "9ExbZjAapQww1vfcisDmrngPinHTEfpjYRWMunJgcKaA",
  },
  mainnet: {
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    txoracleProgramId: "9ExbZjAapQww1vfcisDmrngPinHTEfpjYRWMunJgcKaA",
  },
};

export interface OraclePrerequisiteConnection {
  getGenesisHash(): Promise<string>;
  getAccountInfo(address: PublicKey, commitment?: "confirmed"): Promise<{
    owner: PublicKey;
    executable: boolean;
    data: Buffer;
  } | null>;
}

export function proofEpochDay(proofTimestampMs: number): number {
  if (!Number.isSafeInteger(proofTimestampMs) || proofTimestampMs < 0) {
    throw new Error(`proof timestamp must be a non-negative safe integer in milliseconds`);
  }
  const epochDay = Math.floor(proofTimestampMs / MILLISECONDS_PER_DAY);
  if (epochDay > 0xffff) throw new Error(`proof timestamp is outside the u16 epoch-day range`);
  return epochDay;
}

export function deriveDailyScoresRootsPda(
  txoracleProgramId: PublicKey,
  proofTimestampMs: number,
): PublicKey {
  const epochDay = proofEpochDay(proofTimestampMs);
  return PublicKey.findProgramAddressSync(
    [Buffer.from(DAILY_SCORES_ROOTS_SEED), new BN(epochDay).toArrayLike(Buffer, "le", 2)],
    txoracleProgramId,
  )[0];
}

export async function validateOraclePrerequisites(
  connection: OraclePrerequisiteConnection,
  network: string,
  effectiveTxoracleProgramId: PublicKey,
  proofTimestampMs: number,
): Promise<PublicKey> {
  const cluster = CLUSTERS[network.toLowerCase()];
  if (!cluster) throw new Error(`unsupported Solana network for TxOracle validation: ${network}`);

  const genesisHash = await connection.getGenesisHash();
  if (genesisHash !== cluster.genesisHash) {
    throw new Error(`Solana RPC cluster does not match configured network ${network}`);
  }
  if (effectiveTxoracleProgramId.toBase58() !== cluster.txoracleProgramId) {
    throw new Error(`effective TxOracle program does not match configured network ${network}`);
  }

  const roots = deriveDailyScoresRootsPda(effectiveTxoracleProgramId, proofTimestampMs);
  const [programInfo, rootsInfo] = await Promise.all([
    connection.getAccountInfo(effectiveTxoracleProgramId, "confirmed"),
    connection.getAccountInfo(roots, "confirmed"),
  ]);
  if (!programInfo?.executable) {
    throw new Error(`effective TxOracle program is missing or not executable`);
  }
  if (!rootsInfo) {
    throw new Error(`daily scores roots account ${roots.toBase58()} is missing for proof timestamp ${proofTimestampMs}`);
  }
  if (!rootsInfo.owner.equals(effectiveTxoracleProgramId)) {
    throw new Error(`daily scores roots account owner does not match effective TxOracle program`);
  }
  if (rootsInfo.data.length <= 8) {
    throw new Error(`daily scores roots account has no root data for proof timestamp ${proofTimestampMs}`);
  }
  return roots;
}
