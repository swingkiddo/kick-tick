import { useEffect, useState } from 'react';
import { PublicKey } from '@solana/web3.js';
import { CONFIG } from '@/lib/constants';
import { createRpcConnection } from '@/lib/rpc';

const RPC_URL = CONFIG.rpcUrl;
const PROGRAM_ID = new PublicKey(CONFIG.kicktickProgramId);

function deriveConfigPda(programId: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("config")], programId);
}

interface ConfigData {
  admin: string;
  relayer: string;
  txoracleProgramId: string;
  dailyScoresMerkleRoots: string;
  minLiquidity: bigint;
  dustRecipient: string;
}

export default function AdminConfig() {
  const [config, setConfig] = useState<ConfigData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    async function fetchConfig() {
      try {
        const conn = createRpcConnection(RPC_URL, "confirmed");
        const [configPda] = deriveConfigPda(PROGRAM_ID);
        const acc = await conn.getAccountInfo(configPda);
        if (!cancelled) {
          if (acc) {
            const data = acc.data;
            if (data.length !== 242) {
              throw new Error(`Incompatible Config account layout: expected 242 bytes without finality_delay, received ${data.length}.`);
            }
            const admin = new PublicKey(data.slice(8, 40)).toBase58();
            const relayer = new PublicKey(data.slice(40, 72)).toBase58();
            const txoracleProgramId = new PublicKey(data.slice(72, 104)).toBase58();
            const dailyScoresMerkleRoots = new PublicKey(data.slice(104, 136)).toBase58();
            const minLiquidity = data.readBigUInt64LE(136);
            const dustRecipient = new PublicKey(data.slice(210, 242)).toBase58();
            setConfig({ admin, relayer, txoracleProgramId, dailyScoresMerkleRoots, minLiquidity, dustRecipient });
          }
          setLoading(false);
        }
      } catch (err) {
        console.error('Failed to fetch config:', err);
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    }
    fetchConfig();
    return () => { cancelled = true; };
  }, []);

  if (loading) return <div className="text-gray-400">Loading config...</div>;
  if (error) return <div className="text-red-400">{error}</div>;
  if (!config) return <div className="text-red-400">Config PDA not found. Run init_config first.</div>;

  return (
    <div>
      <h1 className="text-2xl font-bold mb-6">Configuration</h1>
      <div className="card p-4 max-w-lg">
        <dl className="space-y-4">
          <div>
            <dt className="text-xs text-gray-400 mb-1">Admin Wallet</dt>
            <dd className="font-mono text-sm text-teal">{config.admin}</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-400 mb-1">Relayer</dt>
            <dd className="font-mono text-sm text-teal">{config.relayer}</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-400 mb-1">TxOracle Program ID</dt>
            <dd className="font-mono text-sm text-teal">{config.txoracleProgramId}</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-400 mb-1">daily_scores_merkle_roots</dt>
            <dd className="font-mono text-sm text-teal">{config.dailyScoresMerkleRoots}</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-400 mb-1">Min Liquidity</dt>
            <dd className="font-mono text-sm">{Number(config.minLiquidity) / 1e9} SOL</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-400 mb-1">Dust Recipient</dt>
            <dd className="font-mono text-sm text-teal">{config.dustRecipient}</dd>
          </div>
        </dl>
      </div>
    </div>
  );
}
