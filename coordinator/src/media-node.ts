import { WebSocket } from "ws";
import type { MediaEvent, MediaRequest, PeerRef } from "./protocol";

const RETRY_MS = 1000;
// A media server that has not answered this long after the coordinator
// started is treated as down, so calls that were on it are dealt with.
const START_GRACE_MS = 5000;

export interface MediaNodeHandlers {
  // The node connected and listed the peers it holds.
  onHello(peers: PeerRef[]): void;
  // An event about one peer: its offer, a candidate, a state change, an error.
  onEvent(event: Exclude<MediaEvent, { type: "hello" }>): void;
  // The node is gone: its connection closed, or it never answered.
  onDown(): void;
}

// The coordinator's connection to one media server.
//
// The coordinator is the client here: it dials the media server and keeps
// trying until it gets through, so the two can start in any order.
export class MediaNode {
  private socket: WebSocket | null = null;
  private up = false;

  constructor(
    readonly id: string,
    private readonly url: string,
    private readonly handlers: MediaNodeHandlers,
  ) {
    this.connect();
    setTimeout(() => {
      if (!this.up) this.handlers.onDown();
    }, START_GRACE_MS);
  }

  // True once the media server has said hello on a connection that is open.
  isUp(): boolean {
    return this.up;
  }

  send(request: MediaRequest): void {
    if (this.up) this.socket!.send(JSON.stringify(request));
  }

  private connect(): void {
    const socket = new WebSocket(this.url);
    this.socket = socket;

    socket.on("message", (data) => {
      let event: MediaEvent;
      try {
        event = JSON.parse(data.toString()) as MediaEvent;
      } catch {
        console.error(`node ${this.id}: ignored a message that is not JSON`);
        return;
      }

      if (event.type === "hello") {
        if (event.node !== this.id) {
          // A wrong address in MEDIA_NODES. Using it would mix up two servers.
          console.error(`node ${this.id}: ${this.url} says it is "${event.node}", not using it`);
          socket.close();
          return;
        }
        this.up = true;
        console.log(`node ${this.id}: connected, it holds ${event.peers.length} peer(s)`);
        this.handlers.onHello(event.peers);
        return;
      }
      if (this.up) this.handlers.onEvent(event);
    });

    // "error" is always followed by "close", so retrying happens in one place.
    socket.on("error", () => {});

    socket.on("close", () => {
      const wasUp = this.up;
      this.up = false;
      this.socket = null;
      if (wasUp) {
        console.error(`node ${this.id}: connection lost`);
        this.handlers.onDown();
      }
      setTimeout(() => this.connect(), RETRY_MS);
    });
  }
}
