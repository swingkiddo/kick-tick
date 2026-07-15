import fs from "fs";
import path from "path";
import type { TxLineSseEvent } from "../clients/txline-client";

export const TARGET_FIXTURE_ID = 18237038;

export interface RecorderLifecycle {
  lifecycle: "start" | "connect" | "disconnect" | "reconnect" | "upstream_error" | "graceful_stop";
  connectionId?: number;
  attempt?: number;
  error?: string;
}

export interface RecorderEntry {
  receivedAt: string;
  type: "message" | "lifecycle";
  connectionId?: number;
  upstream?: { id?: string; event?: string };
  rawData?: string;
  fixtureId?: number;
  seq?: number;
  action?: string;
  isTargetFixture?: boolean;
  jsonError?: string;
  lifecycle?: RecorderLifecycle["lifecycle"];
  attempt?: number;
  error?: string;
}

type RawPayload = Record<string, unknown>;

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Append-only capture of the Scores SSE stream. Writes are synchronous so a
 * received message reaches disk before any best-effort JSON interpretation.
 */
export class SseRecorder {
  readonly filePath: string;

  constructor(logDirectory: string, private readonly now: () => Date = () => new Date()) {
    fs.mkdirSync(logDirectory, { recursive: true });
    this.filePath = path.join(logDirectory, `recorder-${this.timestampForFile(this.now())}.ndjson`);
  }

  recordMessage(message: TxLineSseEvent): RecorderEntry {
    const entry: RecorderEntry = {
      receivedAt: this.now().toISOString(),
      type: "message",
      connectionId: message.connectionId,
      upstream: { ...(message.id === undefined ? {} : { id: message.id }), ...(message.event === undefined ? {} : { event: message.event }) },
      rawData: message.data,
    };

    try {
      const parsed = JSON.parse(message.data) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("TxLINE SSE payload must be a JSON object");
      }
      const payload = parsed as RawPayload;
      const fixtureId = finiteNumber(payload.FixtureId ?? payload.fixtureId);
      const seq = finiteNumber(payload.Seq ?? payload.seq);
      const action = payload.Action ?? payload.action;
      if (fixtureId !== undefined) entry.fixtureId = fixtureId;
      if (seq !== undefined) entry.seq = seq;
      if (typeof action === "string") entry.action = action;
      entry.isTargetFixture = fixtureId === TARGET_FIXTURE_ID;
    } catch (error) {
      entry.jsonError = error instanceof Error ? error.message : String(error);
    }

    this.append(entry);
    return entry;
  }

  recordLifecycle(lifecycle: RecorderLifecycle): RecorderEntry {
    const entry: RecorderEntry = {
      receivedAt: this.now().toISOString(),
      type: "lifecycle",
      lifecycle: lifecycle.lifecycle,
      ...(lifecycle.connectionId === undefined ? {} : { connectionId: lifecycle.connectionId }),
      ...(lifecycle.attempt === undefined ? {} : { attempt: lifecycle.attempt }),
      ...(lifecycle.error === undefined ? {} : { error: lifecycle.error }),
    };
    this.append(entry);
    return entry;
  }

  private append(entry: RecorderEntry): void {
    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    // Heartbeats prove the connection is alive, but are high-frequency transport
    // noise. Keep them in the capture file without flooding container logs.
    if (entry.type === "message" && entry.upstream?.event === "heartbeat") return;
    const detail = entry.type === "message"
      ? `event=${entry.upstream?.event ?? "message"} connection=${entry.connectionId} fixture=${entry.fixtureId ?? "unknown"} seq=${entry.seq ?? "unknown"}`
      : `${entry.lifecycle}${entry.connectionId === undefined ? "" : ` connection=${entry.connectionId}`}`;
    console.log(`[recorder] ${detail}`);
  }

  private timestampForFile(date: Date): string {
    return date.toISOString().replace(/[:.]/g, "-");
  }
}
