import { WebSocket } from "ws";
import { waitFor } from "../shared/wait";

export class TestWsClient {
  private readonly messages: Array<{ type: string; data?: unknown }> = [];
  private socket?: WebSocket;

  async connect(url: string): Promise<void> {
    const socket = new WebSocket(url); this.socket = socket;
    socket.on("message", raw => { try { this.messages.push(JSON.parse(raw.toString())); } catch { /* test client records JSON only */ } });
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  }
  send(message: unknown): void { this.socket?.send(JSON.stringify(message)); }
  async next(type: string, timeoutMs = 15_000): Promise<{ type: string; data?: unknown }> {
    await waitFor(() => this.messages.some(message => message.type === type), { timeoutMs, description: `WebSocket ${type}` });
    const index = this.messages.findIndex(message => message.type === type);
    return this.messages.splice(index, 1)[0];
  }

  async nextMatching(
    type: string,
    predicate: (message: { type: string; data?: unknown }) => boolean,
    timeoutMs = 15_000,
  ): Promise<{ type: string; data?: unknown }> {
    await waitFor(() => this.messages.some(message => message.type === type && predicate(message)), {
      timeoutMs,
      description: `matching WebSocket ${type}`,
    });
    const index = this.messages.findIndex(message => message.type === type && predicate(message));
    return this.messages.splice(index, 1)[0];
  }
  close(): void { this.socket?.close(); }
}
