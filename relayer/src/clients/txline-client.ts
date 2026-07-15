import { EventEmitter } from "events";
import { TxOddsClient } from "@swingkiddo/txodds-client";
import type {
  FixtureRecord,
  ScoresRecord,
  OddsRecord,
  SseMessage,
} from "@swingkiddo/txodds-client";
import { Config } from "../config";
import {
  normalizeScoresRecord,
  parseRawScoreEventPayload,
  parseScoresUpdatesBody,
} from "../infrastructure/txline/score-mapper";

export interface TxLineSseEvent {
  id?: string;
  event?: string;
  data: string;
  /** Increments when a new underlying SSE connection is established. */
  connectionId: number;
}

export interface TxLineClientEvents {
  connect: [];
  disconnect: [];
  reconnect: [attempt: number];
  error: [error: Error];
  event: [event: TxLineSseEvent];
}

/** The only TxLINE settings required by the REST/SSE client itself. */
export type TxLineConnectionConfig = Pick<Config, "txlineApiHost" | "txlineJwt" | "txlineApiToken">;

export interface AuthenticatedScoreStat {
  key: number;
  value: number;
  period: number;
}

export interface StatValidationResult {
  ts: number;
  statToProve: AuthenticatedScoreStat;
  eventStatRoot: number[];
  summary: {
    fixtureId: number;
    updateStats: { updateCount: number; minTimestamp: number; maxTimestamp: number };
    eventStatsSubTreeRoot: number[];
  };
  statProof: Array<{ hash: number[]; isRightSibling: boolean }>;
  subTreeProof: Array<{ hash: number[]; isRightSibling: boolean }>;
  mainTreeProof: Array<{ hash: number[]; isRightSibling: boolean }>;
  statToProve2?: AuthenticatedScoreStat;
  statProof2?: Array<{ hash: number[]; isRightSibling: boolean }>;
}

export interface StatValidationV3Leaf {
  stat: AuthenticatedScoreStat;
  statProof: Array<{ hash: number[]; isRightSibling: boolean }>;
}

/** Raw JSON shape returned by TxLINE's IDL 1.5.6 V3 endpoint. */
export interface StatValidationV3Result {
  ts?: number;
  eventStatRoot: number[];
  summary: {
    fixtureId: number;
    updateStats: { updateCount: number; minTimestamp: number; maxTimestamp: number };
    eventStatsSubTreeRoot: number[];
  };
  subTreeProof: Array<{ hash: number[]; isRightSibling: boolean }>;
  mainTreeProof: Array<{ hash: number[]; isRightSibling: boolean }>;
  statsToProve: StatValidationV3Leaf[];
  multiproof: {
    indices: number[];
    hashes: Array<{ hash: number[]; isRightSibling: boolean }>;
  };
}

export class TxLineClient extends EventEmitter {
  private client: TxOddsClient;
  private txlineApiHost: string;
  private txlineJwt: string;
  private txlineApiToken: string;
  private _lastEventAt: number = 0;
  private _reconnectAttempts: number = 0;
  private _heartbeatTimer?: ReturnType<typeof setTimeout>;
  private _stopped: boolean = false;
  private stopRequested: boolean = false;
  private activeIterator?: AsyncIterator<SseMessage>;
  private connectionId: number = 0;

  constructor(config: TxLineConnectionConfig) {
    super();
    this.txlineApiHost = config.txlineApiHost.replace(/\/+$/, "");
    this.txlineJwt = config.txlineJwt;
    this.txlineApiToken = config.txlineApiToken;
    this.client = new TxOddsClient(config.txlineApiHost);
    if (config.txlineJwt) {
      this.client.setJwt(config.txlineJwt);
    }
    if (config.txlineApiToken) {
      this.client.setApiToken(config.txlineApiToken);
    }
  }

  get lastEventAt(): number {
    return this._lastEventAt;
  }

  get reconnectAttempts(): number {
    return this._reconnectAttempts;
  }

  async authenticate(): Promise<string> {
    const jwt = await this.client.authenticate();
    this.txlineJwt = jwt;
    return jwt;
  }

  setJwt(jwt: string): void {
    this.txlineJwt = jwt;
    this.client.setJwt(jwt);
  }

  setApiToken(token: string): void {
    this.txlineApiToken = token;
    this.client.setApiToken(token);
  }

  async *streamScores(): AsyncGenerator<TxLineSseEvent> {
    this.stopRequested = false;
    yield* this._streamWithReconnect(() => this.client.streamScores());
  }

  async *streamOdds(): AsyncGenerator<TxLineSseEvent> {
    this.stopRequested = false;
    yield* this._streamWithReconnect(() => this.client.streamOdds());
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this._stopped = true;
    if (this._heartbeatTimer) clearTimeout(this._heartbeatTimer);
    await this.activeIterator?.return?.();
  }

  async getFixtures(competitionId?: number): Promise<FixtureRecord[]> {
    return this.client.getFixturesSnapshot(competitionId);
  }

  async getScoresSnapshot(fixtureId: number): Promise<ScoresRecord[]> {
    const records = await this.client.getScoresSnapshot(fixtureId);
    return records.map((record) => normalizeScoresRecord(parseRawScoreEventPayload(record)));
  }

  async getScoresUpdates(fixtureId: number): Promise<ScoresRecord[]> {
    // The endpoint is documented as JSON, but some TxLINE responses are
    // currently returned with the SSE `data:` framing used by the stream
    // endpoint.  The SDK's JSON-only parser rejects those responses before
    // they reach the reconnect replay path.
    const url = `${this.txlineApiHost}/api/scores/updates/${fixtureId}`;
    const response = await fetch(url, {
      headers: {
        "Content-Type": "application/json",
        ...(this.txlineJwt ? { Authorization: `Bearer ${this.txlineJwt}` } : {}),
        ...(this.txlineApiToken ? { "X-Api-Token": this.txlineApiToken } : {}),
      },
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`TxODDS API ${response.status} on /scores/updates/${fixtureId}: ${body}`);
    }
    return parseScoresUpdatesBody(body);
  }

  async getOddsSnapshot(fixtureId: number): Promise<OddsRecord[]> {
    return this.client.getOddsSnapshot(fixtureId);
  }

  async getStatValidation(
    fixtureId: number,
    seq: number,
    statKey: number,
    statKey2?: number
  ): Promise<StatValidationResult> {
    const params = new URLSearchParams({
      fixtureId: String(fixtureId),
      seq: String(seq),
      statKey: String(statKey),
    });
    if (statKey2 !== undefined) params.set("statKey2", String(statKey2));
    const path = `/api/scores/stat-validation?${params.toString()}`;
    const response = await fetch(`${this.txlineApiHost}${path}`, {
      headers: {
        "Content-Type": "application/json",
        ...(this.txlineJwt ? { Authorization: `Bearer ${this.txlineJwt}` } : {}),
        ...(this.txlineApiToken ? { "X-Api-Token": this.txlineApiToken } : {}),
      },
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`TxODDS API ${response.status} on ${path}: ${body}`);
    }
    try {
      return JSON.parse(body) as StatValidationResult;
    } catch {
      throw new Error(`TxODDS API returned malformed JSON on ${path}`);
    }
  }

  async getStatValidationV3(
    fixtureId: number,
    seq: number,
    statKeys: readonly number[],
  ): Promise<StatValidationV3Result> {
    const params = new URLSearchParams({
      fixtureId: String(fixtureId),
      seq: String(seq),
      statKeys: statKeys.join(","),
    });
    const path = `/api/scores/stat-validation-v3?${params.toString()}`;
    const response = await fetch(`${this.txlineApiHost}${path}`, {
      headers: {
        "Content-Type": "application/json",
        ...(this.txlineJwt ? { Authorization: `Bearer ${this.txlineJwt}` } : {}),
        ...(this.txlineApiToken ? { "X-Api-Token": this.txlineApiToken } : {}),
      },
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`TxODDS API ${response.status} on ${path}: ${body}`);
    }
    try {
      return JSON.parse(body) as StatValidationV3Result;
    } catch {
      throw new Error(`TxODDS API returned malformed JSON on ${path}`);
    }
  }

  private async *_streamWithReconnect(
    streamFn: () => AsyncGenerator<SseMessage>
  ): AsyncGenerator<TxLineSseEvent> {
    this._reconnectAttempts = 0;

    while (!this.stopRequested) {
      this.emit("connect");
      this.connectionId++;

      const sdkStream = streamFn();
      const iterator = sdkStream[Symbol.asyncIterator]();
      this.activeIterator = iterator;

      try {
        while (!this.stopRequested) {
          let result: IteratorResult<SseMessage>;

          try {
            result = await this._withHeartbeat(iterator.next());
          } catch (err) {
            if (err instanceof Error && err.message === "Heartbeat timeout") {
              break;
            }
            throw err;
          }

          if (result.done) break;

          const msg = result.value;
          this._lastEventAt = Date.now();
          this._reconnectAttempts = 0;

          const event: TxLineSseEvent = {
            id: msg.id,
            event: msg.event,
            data: msg.data,
            connectionId: this.connectionId,
          };

          this.emit("event", event);
          yield event;
        }
      } catch (err) {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      } finally {
        this._stopped = true;
        if (this._heartbeatTimer) clearTimeout(this._heartbeatTimer);
        await iterator.return?.(undefined);
        if (this.activeIterator === iterator) this.activeIterator = undefined;
        this._stopped = this.stopRequested;
      }

      if (this.stopRequested) break;
      this.emit("disconnect");

      const delay = this._backoff();
      this._reconnectAttempts++;
      this.emit("reconnect", this._reconnectAttempts);
      await this._sleep(delay);
    }
  }

  private _withHeartbeat<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this._heartbeatTimer = setTimeout(() => {
        if (this._stopped) return;
        reject(new Error("Heartbeat timeout"));
      }, 30000);

      promise.then(
        (val) => {
          clearTimeout(this._heartbeatTimer);
          resolve(val);
        },
        (err) => {
          clearTimeout(this._heartbeatTimer);
          reject(err);
        }
      );
    });
  }

  private _backoff(): number {
    const base = 1000;
    const cap = 30000;
    const delay = Math.min(cap, base * Math.pow(2, this._reconnectAttempts));
    const jitter = delay * 0.5 * Math.random();
    return delay + jitter;
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
