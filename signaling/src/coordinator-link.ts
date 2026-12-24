import { WebSocket } from "ws";
import type { CoordinatorRequest, PeerRef, ToPeer } from "./protocol";

const RETRY_MS = 1000;

export interface CoordinatorLinkHandlers {
  // Every peer signaling holds right now. Sent each time the link comes up.
  currentPeers(): PeerRef[];
  onMessage(message: ToPeer): void;
}

// The connection from signaling to the coordinator.
//
// Signaling dials and keeps trying until it gets through, so the two can
// start in any order and either one can be restarted.
export class CoordinatorLink {
  private socket: WebSocket | null = null;

  constructor(
    private readonly url: string,
    private readonly handlers: CoordinatorLinkHandlers,
  ) {
    this.connect();
  }

  isUp(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  send(request: CoordinatorRequest): void {
    if (this.isUp()) this.socket!.send(JSON.stringify(request));
  }

  private connect(): void {
    const socket = new WebSocket(this.url);
    this.socket = socket;

    socket.on("open", () => {
      console.log(`coordinator link: connected to ${this.url}`);
      // The coordinator may have restarted, or we may have. Either way it
      // must hear who is really here before anything else.
      this.send({ type: "hello", peers: this.handlers.currentPeers() });
    });

    socket.on("message", (data) => {
      try {
        this.handlers.onMessage(JSON.parse(data.toString()) as ToPeer);
      } catch {
        console.error("coordinator link: ignored a message that is not JSON");
      }
    });

    // "error" is always followed by "close", so retrying happens in one place.
    socket.on("error", () => {});

    socket.on("close", () => {
      if (this.socket === socket && socket.readyState === WebSocket.CLOSED) {
        console.error("coordinator link: not connected, retrying");
      }
      this.socket = null;
      setTimeout(() => this.connect(), RETRY_MS);
    });
  }
}
