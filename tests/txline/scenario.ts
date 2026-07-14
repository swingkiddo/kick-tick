export interface TxLineScenario {
  fixtures: unknown[];
  snapshots: Record<string, unknown[]>;
  updates: Record<string, unknown[]>;
  proofs?: Record<string, unknown>;
}

export interface PublishedScoreEvent { id: string; event?: string; data: unknown; }
