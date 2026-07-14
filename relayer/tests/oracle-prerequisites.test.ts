import { expect } from "chai";
import { PublicKey } from "@solana/web3.js";
import {
  deriveDailyScoresRootsPda,
  proofEpochDay,
  validateOraclePrerequisites,
} from "../src/infrastructure/solana/oracle-prerequisites";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const TXORACLE = new PublicKey("6pW64gN1s2uqjHkn1unFeEjAwJkPGHoppGvS715wyP2J");

describe("TxOracle daily scores roots prerequisites", () => {
  const timestamp = Date.UTC(2026, 6, 14, 12, 0, 0);

  it("derives the timestamp-bound PDA from the effective TxOracle program", () => {
    const epochDay = proofEpochDay(timestamp);
    const expected = PublicKey.findProgramAddressSync(
      [Buffer.from("daily_scores_roots"), Buffer.from([epochDay & 0xff, epochDay >> 8])],
      TXORACLE,
    )[0];
    expect(deriveDailyScoresRootsPda(TXORACLE, timestamp).equals(expected)).to.equal(true);
  });

  it("checks cluster, executable program, roots owner, and root data", async () => {
    const roots = deriveDailyScoresRootsPda(TXORACLE, timestamp);
    const connection = {
      getGenesisHash: async () => DEVNET_GENESIS,
      getAccountInfo: async (address: PublicKey) => {
        if (address.equals(TXORACLE)) return { owner: PublicKey.default, executable: true, data: Buffer.alloc(1) };
        if (address.equals(roots)) return { owner: TXORACLE, executable: false, data: Buffer.alloc(9) };
        return null;
      },
    };
    const actual = await validateOraclePrerequisites(connection, "devnet", TXORACLE, timestamp);
    expect(actual.equals(roots)).to.equal(true);
  });

  it("rejects a roots account owned by another program", async () => {
    const connection = {
      getGenesisHash: async () => DEVNET_GENESIS,
      getAccountInfo: async (address: PublicKey) => address.equals(TXORACLE)
        ? { owner: PublicKey.default, executable: true, data: Buffer.alloc(1) }
        : { owner: PublicKey.default, executable: false, data: Buffer.alloc(9) },
    };
    await validateOraclePrerequisites(connection, "devnet", TXORACLE, timestamp).then(
      () => expect.fail("owner mismatch should reject"),
      (error: Error) => expect(error.message).to.include("owner"),
    );
  });
});
