import dotenv from "dotenv";
import path from "path";
import { TxLineClient } from "./clients/txline-client";
import { SseRecorder } from "./recorder/sse-recorder";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

interface RecorderConfig {
  txlineApiHost: string;
  txlineJwt: string;
  txlineApiToken: string;
}

function loadRecorderConfig(): RecorderConfig {
  const txlineApiHost = process.env.TXLINE_API_HOST || "https://txline-dev.txodds.com";
  const txlineApiToken = process.env.TXLINE_API_TOKEN || "";
  if (!txlineApiToken) throw new Error("TXLINE_API_TOKEN is required for the SSE recorder");
  return { txlineApiHost, txlineJwt: process.env.TXLINE_JWT || "", txlineApiToken };
}

async function main(): Promise<void> {
  const config = loadRecorderConfig();
  // TxLineClient only consumes these three fields for Scores SSE. Keeping the
  // recorder config separate prevents keypair, RPC, SQLite, and market setup.
  const client = new TxLineClient(config);
  const recorder = new SseRecorder(process.env.RECORDER_LOG_DIR || path.resolve(__dirname, "../logs"));
  let currentConnectionId = 0;
  let stopping = false;

  recorder.recordLifecycle({ lifecycle: "start" });
  console.log(`[recorder] writing ${recorder.filePath}`);

  // Guest JWTs are short-lived and deliberately not persisted by the recorder.
  // The API token is supplied from .env; obtaining this read-only JWT neither
  // activates that token nor requires a keypair, RPC, or an on-chain request.
  if (!config.txlineJwt) {
    console.log("[recorder] obtaining TxLINE guest JWT...");
    client.setJwt(await client.authenticate());
    console.log("[recorder] guest JWT obtained");
  }

  client.on("connect", () => {
    currentConnectionId += 1;
    recorder.recordLifecycle({ lifecycle: "connect", connectionId: currentConnectionId });
  });
  client.on("disconnect", () => recorder.recordLifecycle({ lifecycle: "disconnect", connectionId: currentConnectionId }));
  client.on("reconnect", (attempt: number) => recorder.recordLifecycle({ lifecycle: "reconnect", connectionId: currentConnectionId, attempt }));
  client.on("error", (error: Error) => recorder.recordLifecycle({ lifecycle: "upstream_error", connectionId: currentConnectionId, error: error.message }));

  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    recorder.recordLifecycle({ lifecycle: "graceful_stop", connectionId: currentConnectionId, error: signal });
    await client.stop();
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));

  for await (const event of client.streamScores()) recorder.recordMessage(event);
}

main().catch((error) => {
  console.error("[recorder] fatal", error);
  process.exitCode = 1;
});
