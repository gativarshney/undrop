import { WebSocket } from "ws";
import type { MediaRequest, MediaEvent, PeerEvent, PeerRef } from "./protocol";

const RETRY_MS = 1000;
// A media server that has not answered this long after the coordinator
// started is treated as down, so calls that were on it are dealt with.
const START_GRACE_MS = 5000;

export interface MediaNodeHandlers {
  // The node connected and listed the peers it holds.
  onHello(peers: PeerRef[]): void;
  // An event about one peer: its offer, a candidate, a state change, an error.
  onEvent(event: PeerEvent): void;
  // The node is gone: its connection closed, it went silent, or it never
  // answered.
  onDown(): void;
}

// The coordinator's connection to one media server.
//
// The coordinator is the client here: it dials the media server and keeps
// trying until it gets through, so the two can start in any order.
//
// There are two ways to learn that a media server is gone. If its process
// dies, the operating system closes the connection and that is seen at once.
// If it freezes, or its machine or network is cut off, the connection stays
// open and simply goes quiet. For that case the media server sends a
// heartbeat several times a second, and one that has been silent for
// `silenceLimitMs` is treated as gone.
export class MediaNode {
  private socket: WebSocket | null = null;
  private up = false;
  private upSince = 0;
  private lastHeardAt = 0;
  private silenceTimer: NodeJS.Timeout | undefined;

  constructor(
    readonly id: string,
    private readonly url: string,
    readonly silenceLimitMs: number,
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

  upForMs(): number {
    return this.up ? Date.now() - this.upSince : 0;
  }

  silentForMs(): number | null {
    return this.up ? Date.now() - this.lastHeardAt : null;
  }

  send(request: MediaRequest): void {
    if (this.up) this.socket!.send(JSON.stringify(request));
  }

  // Starts the countdown again. Called for every message that arrives.
  private heard(socket: WebSocket): void {
    this.lastHeardAt = Date.now();
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      console.error(`node ${this.id}: silent for ${this.silenceLimitMs} ms, treating it as gone`);
      // Not close(): that would wait for an answer from the other side,
      // and the other side is not answering.
      socket.terminate();
    }, this.silenceLimitMs);
  }

  private connect(): void {
    // A frozen media server accepts the connection and then says nothing.
    // The handshake limit keeps such an attempt from hanging for ever.
    const socket = new WebSocket(this.url, { handshakeTimeout: RETRY_MS });
    this.socket = socket;

    socket.on("message", (data) => {
      this.heard(socket);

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
        this.upSince = Date.now();
        console.log(`node ${this.id}: connected, it holds ${event.peers.length} peer(s)`);
        this.handlers.onHello(event.peers);
        return;
      }
      if (event.type === "heartbeat") return; // it has done its job above
      if (this.up) this.handlers.onEvent(event);
    });

    // "error" is always followed by "close", so retrying happens in one place.
    socket.on("error", () => {});

    socket.on("close", () => {
      clearTimeout(this.silenceTimer);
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
