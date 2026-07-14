import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { AddressInfo } from "net";
import { TEST_API_TOKEN, TEST_JWT } from "../shared/test-data";
import { waitFor } from "../shared/wait";
import type { PublishedScoreEvent, TxLineScenario } from "./scenario";

type SseClient = ServerResponse<IncomingMessage>;

/** Local REST/SSE replacement for the subset of TxLINE used by the relayer. */
export class MockTxLineServer {
  private server?: Server;
  private readonly clients = new Set<SseClient>();
  private readonly requestPaths: string[] = [];
  private scenario: TxLineScenario = { fixtures: [], snapshots: {}, updates: {} };

  get url(): string {
    if (!this.server?.address()) throw new Error("Mock TxLINE server is not running");
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get sseClientCount(): number { return this.clients.size; }
  get requests(): readonly string[] { return this.requestPaths; }

  async waitForSseClient(timeoutMs = 15_000): Promise<void> {
    await waitFor(() => this.clients.size > 0, {
      timeoutMs,
      description: "TxLINE mock SSE client connection",
    });
  }

  async start(scenario: TxLineScenario): Promise<void> {
    if (this.server) return;
    this.scenario = scenario;
    this.server = createServer((request, response) => this.handle(request, response));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
  }

  async stop(): Promise<void> {
    for (const client of this.clients) client.end();
    this.clients.clear();
    if (!this.server) return;
    const server = this.server; this.server = undefined;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }

  publish(event: PublishedScoreEvent): void {
    const payload = `id: ${event.id}\nevent: ${event.event ?? "scores"}\ndata: ${JSON.stringify(event.data)}\n\n`;
    for (const client of this.clients) client.write(payload);
  }

  heartbeat(): void { for (const client of this.clients) client.write("event: heartbeat\ndata: {}\n\n"); }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://localhost");
    this.requestPaths.push(url.pathname);
    if (url.pathname.includes("auth") || url.pathname.includes("authenticate")) return this.json(response, { jwt: TEST_JWT, token: TEST_JWT, accessToken: TEST_JWT });
    if (!this.authorized(request)) return this.json(response, { error: "missing or invalid TxLINE test credentials" }, 401);
    if (url.pathname.includes("/stream")) {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      response.write(": connected\n\n"); this.clients.add(response);
      request.once("close", () => this.clients.delete(response));
      return;
    }
    if (url.pathname.includes("fixtures")) return this.json(response, this.scenario.fixtures);
    const fixtureId = this.fixtureId(url.pathname);
    if (url.pathname.includes("stat-validation")) return this.json(response, this.scenario.proofs?.[url.searchParams.toString()] ?? {});
    if (url.pathname.includes("updates")) return this.json(response, this.scenario.updates[String(fixtureId)] ?? []);
    if (url.pathname.includes("scores")) return this.json(response, this.scenario.snapshots[String(fixtureId)] ?? []);
    return this.json(response, { ok: true });
  }

  private authorized(request: IncomingMessage): boolean {
    return request.headers.authorization === `Bearer ${TEST_JWT}` && request.headers["x-api-token"] === TEST_API_TOKEN;
  }
  private fixtureId(pathname: string): number { return Number(pathname.split("/").filter(Boolean).at(-1) ?? 0); }
  private json(response: ServerResponse, value: unknown, status = 200): void { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); }
}
