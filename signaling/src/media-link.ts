import { WebSocket } from "ws";
import type { MediaEvent, MediaRequest } from "./protocol";

const RETRY_MS = 1000;

export interface MediaLinkHandlers {
  // An event about one peer: its offer, a candidate, a state change, an error.
  onEvent(event: Exclude<MediaEvent, { type: "hello" }>): void;
  // The link went down. Every call that ran on this media server is gone.
  onDown(): void;
}

// The connection from signaling to one media server.
//
// Signaling is the client here: it dials the media server and keeps trying
// until it gets through, so the two can start in any order.
export class MediaLink {
  // Set when the media server says hello, cleared when the link drops.
  private node: string | null = null;
  private socket: WebSocket | null = null;

  constructor(
    private readonly url: string,
    private readonly handlers: MediaLinkHandlers,
  ) {
    this.connect();
  }

  // True once the media server has introduced itself.
  isUp(): boolean {
    return this.node !== null && this.socket?.readyState === WebSocket.OPEN;
  }

  nodeId(): string | null {
    return this.node;
  }

  send(request: MediaRequest): void {
    if (this.isUp()) this.socket!.send(JSON.stringify(request));
  }

  private connect(): void {
    const socket = new WebSocket(this.url);
    this.socket = socket;

    socket.on("message", (data) => {
      let event: MediaEvent;
      try {
        event = JSON.parse(data.toString()) as MediaEvent;
      } catch {
        console.error("media link: ignored a message that is not JSON");
        return;
      }

      if (event.type === "hello") {
        this.node = event.node;
        console.log(`media link: connected to node ${event.node} at ${this.url}`);
        return;
      }
      this.handlers.onEvent(event);
    });

    // "error" is always followed by "close", so retrying happens in one place.
    socket.on("error", () => {});

    socket.on("close", () => {
      const wasUp = this.node !== null;
      this.node = null;
      this.socket = null;
      if (wasUp) {
        console.error("media link: lost, retrying");
        this.handlers.onDown();
      }
      setTimeout(() => this.connect(), RETRY_MS);
    });
  }
}
