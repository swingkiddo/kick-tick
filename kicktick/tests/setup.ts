/**
 * Compatibility entrypoint for the existing Anchor test command.
 *
 * The shared bootstrap lives in the repository-level tests area so future
 * relayer integration suites can reuse it without importing contract tests.
 */
export * from '../../tests/solana/anchor-environment';

import { createCompatibilitySetup } from '../../tests/solana/anchor-environment';

const compatibility = createCompatibilitySetup();

export const setupReady = compatibility.setupReady;
export const setupExports = compatibility.setupExports;
export const createFundedTokenAccount = compatibility.createFundedTokenAccount;
export const tokenBalance = compatibility.tokenBalance;

after(async () => compatibility.environment.stop());
