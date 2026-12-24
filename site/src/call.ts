// One call: the WebSocket to signaling and the WebRTC connection to the
// media server that carries the call. This file knows nothing about buttons
// or the page.

import { Leg } from "./leg.js";

export type AudioSource = "microphone" | "tone";

// One finished move of the call from a media server that stopped to another.
export interface Move {
  from: string;
  to: string;
  // How long no audio arrived: from the last packet over the old media
  // server to the first packet over the new one. Null if nobody was sending
  // at the time, so there was nothing to interrupt.
  gapMs: number | null;
  // The first part of that silence: from the last packet until this browser
  // was told that the call is being moved. It is the time the system needed
  // to notice. The rest of the gap is the time to connect again.
  noticedMs: number | null;
}

export interface CallHandlers {
  // A short line for the person, for example "Connected".
  onStatus(text: string): void;
  // We are in the room. `node` is the media server carrying the call.
  onJoined(room: string, node: string): void;
  // The other person's audio is ready to play.
  onRemoteAudio(stream: MediaStream): void;
  // The media server `from` stopped. The call is being moved to `to`.
  onMoving(from: string, to: string): void;
  // The move is done and audio is arriving again.
  onMoved(move: Move): void;
  // The call is over. `problem` is set when it ended because of an error.
  onEnded(problem: string | null): void;
}

// What signaling sends us. The full list is in docs/PROTOCOL.md.
type ServerMessage =
  | { type: "joined"; room: string; peerId: string; node: string; others: number }
  // `node` is the media server the offer or candidate comes from.
  | { type: "offer"; node: string; sdp: string }
  | { type: "candidate"; node: string; candidate: string; mid: string }
  // The media server `from` stopped. An offer from `node` follows.
  | { type: "moved"; from: string; node: string }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "left" }
  | { type: "error"; code: string; message: string };

// Opus audio comes as one packet every 20 milliseconds.
const PACKET_MS = 20;
// How often the first packet is looked for after a move.
const WATCH_MS = 20;

export class Call {
  private socket: WebSocket | null = null;
  private leg: Leg | null = null;
  private localAudio: MediaStream | null = null;
  private toneContext: AudioContext | null = null;
  private othersInRoom = 0;

  // True from the moment join() starts until end() has cleaned up.
  private active = false;

  // Set while the call is between two media servers. `silentSince` is when
  // the last audio packet arrived over the old one, `toldAt` when this
  // browser heard about the move. Both are clock times in milliseconds.
  private moving: { from: string; to: string; silentSince: number | null; toldAt: number } | null = null;

  // Every move this call has been through, oldest first.
  private readonly finishedMoves: Move[] = [];

  // Messages are handled one at a time, in the order they arrived, even
  // though handling one takes several asynchronous steps.
  private work: Promise<void> = Promise.resolve();

  // `backendUrl` is the WebSocket address of the signaling server.
  constructor(
    private readonly backendUrl: string,
    private readonly handlers: CallHandlers,
  ) {}

  // Used by the stats panel and by the automated tests.
  peerConnection(): RTCPeerConnection | null {
    return this.leg?.connection ?? null;
  }

  moves(): readonly Move[] {
    return this.finishedMoves;
  }

  async join(room: string, source: AudioSource): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.finishedMoves.length = 0;

    try {
      this.handlers.onStatus(source === "tone" ? "Starting test tone" : "Asking for the microphone");
      this.localAudio = source === "tone" ? this.startTone() : await this.openMicrophone();
    } catch (error) {
      this.end(describe(error));
      return;
    }

    this.handlers.onStatus("Connecting");
    const socket = new WebSocket(this.backendUrl);
    this.socket = socket;

    socket.onopen = () => this.send({ type: "join", room });
    socket.onmessage = (event) => {
      this.work = this.work
        .then(() => {
          // A message that was still waiting when its call ended is dropped,
          // so it can never be applied to a later call.
          if (this.socket !== socket) return;
          return this.handle(JSON.parse(String(event.data)) as ServerMessage);
        })
        .catch((error) => {
          if (this.socket === socket) this.end(`Call setup failed: ${describe(error)}`);
        });
    };
    socket.onclose = () => {
      // Only a surprise if we did not close it ourselves.
      if (this.socket === socket) this.end("The connection to the signaling server was lost.");
    };
  }

  leave(): void {
    this.send({ type: "leave" });
    this.end(null);
  }

  setMuted(muted: boolean): void {
    // A disabled track keeps sending packets, but they carry silence.
    this.localAudio?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
  }

  private async handle(message: ServerMessage): Promise<void> {
    switch (message.type) {
      case "joined":
        this.othersInRoom = message.others;
        this.handlers.onJoined(message.room, message.node);
        return;
      case "offer":
        await this.openLeg(message.node, message.sdp);
        return;
      case "candidate":
        if (this.leg?.node === message.node) {
          await this.leg.addCandidate({ candidate: message.candidate, sdpMid: message.mid });
        }
        return;
      case "moved":
        await this.startMove(message.from, message.node);
        return;
      case "peer-joined":
        this.othersInRoom = 1;
        this.showConnectionState();
        return;
      case "peer-left":
        this.othersInRoom = 0;
        this.showConnectionState();
        return;
      case "error":
        this.end(message.message);
        return;
      case "left":
        return;
    }
  }

  // Answers a media server's offer with a new connection to it.
  private async openLeg(node: string, offerSdp: string): Promise<void> {
    // One connection at a time. A second offer while one is open would be a
    // server bug, not a new call.
    if (!this.localAudio || this.leg) return;

    const leg = new Leg(node, {
      onCandidate: (candidate, mid) => this.send({ type: "candidate", node, candidate, mid }),
      onStream: (stream) => {
        if (this.leg === leg) this.handlers.onRemoteAudio(stream);
      },
      onState: (state) => {
        if (this.leg !== leg) return;
        if (state === "failed") {
          this.send({ type: "leave" });
          this.end("The media connection failed. The media server could not be reached.");
        } else {
          this.showConnectionState();
        }
      },
    });
    this.leg = leg;

    // The answer names the media server it is for.
    this.send({ type: "answer", node, sdp: await leg.accept(offerSdp, this.localAudio) });

    if (this.moving?.to === node) void this.watchForFirstPacket(leg);
  }

  // The media server `from` stopped and the coordinator chose `to`. The
  // connection to `from` is useless now. An offer from `to` is on its way.
  private async startMove(from: string, to: string): Promise<void> {
    // If an earlier move was still under way, the silence began back then.
    const toldAt = this.moving?.toldAt ?? Date.now();
    let silentSince = this.moving?.silentSince ?? null;
    if (this.leg) {
      // The old connection still knows when its last packet came in. That
      // is the start of the silence, and it is read before closing.
      silentSince = (await this.leg.arrival()).newestAt ?? silentSince;
      this.leg.close();
      this.leg = null;
    }

    this.moving = { from, to, silentSince, toldAt };
    this.handlers.onMoving(from, to);
    this.showConnectionState();
  }

  // Waits for audio to arrive over the new media server, then works out how
  // long the silence was.
  private async watchForFirstPacket(leg: Leg): Promise<void> {
    while (this.leg === leg && this.moving) {
      const arrival = await leg.arrival();
      if (this.leg !== leg || !this.moving) return;

      const audioIsBack = arrival.packets > 0 && arrival.newestAt !== null;
      // With nobody else in the room no audio will come. The move is done
      // as soon as the new connection stands.
      const nothingToWaitFor = this.othersInRoom === 0 && leg.connection.connectionState === "connected";

      if (audioIsBack || nothingToWaitFor) {
        const { from, to, silentSince, toldAt } = this.moving;
        let gapMs: number | null = null;
        let noticedMs: number | null = null;
        if (audioIsBack && silentSince !== null) {
          // The counters are read a moment after the first packet came in,
          // and more may have followed. Stepping back one packet length for
          // each of those gives the arrival time of the first.
          const firstAt = arrival.newestAt! - (arrival.packets - 1) * PACKET_MS;
          gapMs = Math.round(firstAt - silentSince);
          noticedMs = Math.round(toldAt - silentSince);
        }

        this.moving = null;
        const move: Move = { from, to, gapMs, noticedMs };
        this.finishedMoves.push(move);
        this.handlers.onMoved(move);
        this.showConnectionState();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, WATCH_MS));
    }
  }

  private showConnectionState(): void {
    if (this.moving) {
      this.handlers.onStatus(
        `Media server ${this.moving.from} stopped. Moving the call to ${this.moving.to}.`,
      );
      return;
    }

    const state = this.leg?.connection.connectionState;
    if (state === "connected") {
      this.handlers.onStatus(
        this.othersInRoom > 0 ? "Connected. The other person is here." : "Connected. Waiting for the other person.",
      );
    } else if (state === "disconnected") {
      this.handlers.onStatus("Connection interrupted, trying to recover");
    } else {
      this.handlers.onStatus("Connecting");
    }
  }

  private async openMicrophone(): Promise<MediaStream> {
    // Browsers only offer the microphone to pages on https or on localhost.
    // On any other address navigator.mediaDevices does not exist at all.
    if (!navigator.mediaDevices) {
      throw new Error(
        "This browser only allows the microphone on https or on http://localhost. " +
          "Open the page on one of those.",
      );
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch {
      throw new Error("The microphone could not be used. Allow it in the browser and try again.");
    }
  }

  // A steady quiet tone, for checking a call without a microphone.
  private startTone(): MediaStream {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const volume = context.createGain();
    const output = context.createMediaStreamDestination();
    oscillator.frequency.value = 440;
    volume.gain.value = 0.1;
    oscillator.connect(volume).connect(output);
    oscillator.start();
    this.toneContext = context;
    return output.stream;
  }

  private send(message: object): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  // Releases everything. Safe to call more than once.
  private end(problem: string | null): void {
    if (!this.active) return;
    this.active = false;

    const socket = this.socket;
    this.socket = null; // set first, so socket.onclose knows this was us
    socket?.close();

    this.leg?.close();
    this.leg = null;
    this.moving = null;

    this.localAudio?.getTracks().forEach((track) => track.stop());
    this.localAudio = null;
    void this.toneContext?.close();
    this.toneContext = null;

    this.othersInRoom = 0;

    this.handlers.onEnded(problem);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
