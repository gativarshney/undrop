// One call: the WebSocket to signaling and the WebRTC connections to the
// media servers that hold the call. This file knows nothing about buttons
// or the page.
//
// A call always has a primary media server. A warm call also has a standby:
// a second media server with a second, complete connection. The microphone
// is sent to both all the time, and both send back the other person's
// audio. Only one of the two is played. If the primary goes silent, the
// standby is played instead, and nothing has to be set up first.

import { Leg, type Arrival } from "./leg.js";

export type AudioSource = "microphone" | "tone";

// One finished move of the call from a media server that stopped to another.
export interface Move {
  from: string;
  to: string;
  // "standby": the second connection was already there and took over.
  // "reconnect": a new connection had to be built first.
  how: "standby" | "reconnect";
  // How long no audio could be played: from the last packet over the old
  // media server until audio from the new one was there. Null if nobody was
  // sending at the time, so there was nothing to interrupt.
  gapMs: number | null;
  // The first part of that silence: until this browser knew that the old
  // media server was gone, because it was told or because it saw for itself.
  noticedMs: number | null;
  // When that last packet over the old media server arrived, in
  // milliseconds since 1970. Null like gapMs.
  lastAudioAt: number | null;
}

export interface CallHandlers {
  // A short line for the person, for example "Connected".
  onStatus(text: string): void;
  // We are in the room.
  onJoined(room: string): void;
  // Which media servers hold the call now. `standbyReady` says whether the
  // connection to the standby is up and could take over.
  onServers(primary: string, standby: string | null, standbyReady: boolean): void;
  // The audio that arrives over one media server, or null when that
  // connection is gone.
  onAudio(node: string, stream: MediaStream | null): void;
  // The media server whose audio is to be heard. All others stay silent.
  onPlaying(node: string | null): void;
  // A move is done and audio is arriving again.
  onMoved(move: Move): void;
  // The other person came into the room or left it.
  onOther(present: boolean): void;
  // A message went up to signaling or came down from it. Only for the
  // picture of the system, which shows them travelling.
  onSignal(direction: "up" | "down", type: string): void;
  // The call is over. `problem` is set when it ended because of an error.
  onEnded(problem: string | null): void;
}

// What signaling sends us. The full list is in docs/PROTOCOL.md.
type ServerMessage =
  | { type: "joined"; room: string; peerId: string; node: string; standby: string | null; others: number }
  // `node` is the media server the offer or candidate comes from.
  | { type: "offer"; node: string; sdp: string }
  | { type: "candidate"; node: string; candidate: string; mid: string }
  // The media server `from` is gone. `node` is the primary now.
  | { type: "moved"; from: string; node: string }
  // The standby is now `node`, or there is none.
  | { type: "standby"; node: string | null }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "left" }
  | { type: "error"; code: string; message: string };

// Opus audio comes as one packet every 20 milliseconds.
const PACKET_MS = 20;
// How often the connections are looked at.
const WATCH_MS = 20;
// A connection whose newest packet is older than this counts as silent.
// Five packets are missing by then.
export const SILENT_MS = 100;
// The browser hands out the same statistics for up to this long.
const STATS_KEPT_MS = 50;

export class Call {
  private socket: WebSocket | null = null;
  private localAudio: MediaStream | null = null;
  private toneContext: AudioContext | null = null;
  private othersInRoom = 0;

  // True from the moment join() starts until end() has cleaned up.
  private active = false;

  // One connection per media server that holds the call, by its name.
  private readonly legs = new Map<string, Leg>();
  private primary: string | null = null;
  private standby: string | null = null;
  // The connection whose audio is being played.
  private playing: Leg | null = null;

  // Set from the moment the played connection is given up until the move
  // is recorded. `silentSince` is when its last audio packet arrived,
  // `noticedAt` when this browser knew it was gone. Clock times in ms.
  private moving: { from: string; silentSince: number | null; noticedAt: number; how: Move["how"] } | null = null;

  // Every move this call has been through, oldest first.
  private readonly finishedMoves: Move[] = [];
  // How often this browser switched to the standby and then back, because
  // the primary was only silent for a moment.
  private falseAlarmCount = 0;
  private watchTimer: number | undefined;
  private watchQueued = false;

  // Messages are handled one at a time, in the order they arrived, even
  // though handling one takes several asynchronous steps.
  private work: Promise<void> = Promise.resolve();

  // `backendUrl` is the WebSocket address of the signaling server.
  constructor(
    private readonly backendUrl: string,
    private readonly handlers: CallHandlers,
  ) {}

  // The audio this browser sends, for showing how loud it is.
  sending(): MediaStream | null {
    return this.localAudio;
  }

  // The connection being played. Used by the stats panel and by the tests.
  peerConnection(): RTCPeerConnection | null {
    return this.playing?.connection ?? null;
  }

  // Every connection of the call. Used to measure what a standby costs.
  connections(): RTCPeerConnection[] {
    return [...this.legs.values()].map((leg) => leg.connection);
  }

  moves(): readonly Move[] {
    return this.finishedMoves;
  }

  falseAlarms(): number {
    return this.falseAlarmCount;
  }

  // The audio counters of every connection, read now. Only for the picture
  // of the system, which shows on which connections audio is moving.
  async traffic(): Promise<{ node: string; arrival: Arrival }[]> {
    const legs = [...this.legs.values()];
    return Promise.all(legs.map(async (leg) => ({ node: leg.node, arrival: await leg.arrival() })));
  }

  // `warm` asks for a standby. It only counts for the first person in a room.
  async join(room: string, source: AudioSource, warm: boolean): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.finishedMoves.length = 0;
    this.falseAlarmCount = 0;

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

    socket.onopen = () => this.send({ type: "join", room, warm });
    socket.onmessage = (event) => {
      this.enqueue(socket, () => this.handle(JSON.parse(String(event.data)) as ServerMessage));
    };
    socket.onclose = () => {
      // Only a surprise if we did not close it ourselves.
      if (this.socket === socket) this.end("The connection to the signaling server was lost.");
    };
    this.watchTimer = window.setInterval(() => {
      // Never more than one look waiting in the queue.
      if (this.watchQueued) return;
      this.watchQueued = true;
      this.enqueue(socket, () => this.watch().finally(() => (this.watchQueued = false)));
    }, WATCH_MS);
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

  // Runs `task` after everything that was queued before it. A task that was
  // still waiting when its call ended is dropped, so it can never touch a
  // later call.
  private enqueue(socket: WebSocket, task: () => Promise<void>): void {
    this.work = this.work
      .then(() => (this.socket === socket ? task() : undefined))
      .catch((error) => {
        if (this.socket === socket) this.end(`Call setup failed: ${describe(error)}`);
      });
  }

  private async handle(message: ServerMessage): Promise<void> {
    this.handlers.onSignal("down", message.type);
    switch (message.type) {
      case "joined":
        this.othersInRoom = message.others;
        this.handlers.onOther(message.others > 0);
        this.primary = message.node;
        this.standby = message.standby;
        this.handlers.onJoined(message.room);
        this.showServers();
        return;
      case "offer":
        await this.openLeg(message.node, message.sdp);
        return;
      case "candidate":
        await this.legs.get(message.node)?.addCandidate({ candidate: message.candidate, sdpMid: message.mid });
        return;
      case "moved":
        await this.primaryChanged(message.from, message.node);
        return;
      case "standby":
        this.standby = message.node;
        this.closeUnusedLegs();
        this.showServers();
        return;
      case "peer-joined":
        this.othersInRoom = 1;
        this.handlers.onOther(true);
        this.showStatus();
        return;
      case "peer-left":
        this.othersInRoom = 0;
        this.handlers.onOther(false);
        this.showStatus();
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
    const wanted = node === this.primary || node === this.standby;
    if (!this.localAudio || !wanted) return;

    // An offer from a media server we already have a connection to means
    // that it started over. The old connection leads nowhere now.
    const stale = this.legs.get(node);
    if (stale) {
      if (this.playing === stale) this.play(null);
      stale.close();
      this.handlers.onAudio(node, null);
    }

    const leg = new Leg(node, {
      onCandidate: (candidate, mid) => this.send({ type: "candidate", node, candidate, mid }),
      onStream: (stream) => {
        if (this.legs.get(node) === leg) this.handlers.onAudio(node, stream);
      },
      onState: (state) => {
        if (this.legs.get(node) !== leg) return;
        if (state === "failed" && this.legs.size === 1) {
          this.send({ type: "leave" });
          this.end("The media connection failed. The media server could not be reached.");
          return;
        }
        this.showStatus();
        this.showServers();
      },
    });
    this.legs.set(node, leg);

    // With nothing to listen to yet, this connection is the one to play.
    if (this.playing === null && node === this.primary) this.play(leg);

    // The answer names the media server it is for.
    this.send({ type: "answer", node, sdp: await leg.accept(offerSdp, this.localAudio) });
  }

  // The coordinator says: the media server `from` is gone, and `to` is the
  // primary now.
  private async primaryChanged(from: string, to: string): Promise<void> {
    const noticedAt = Date.now();
    this.primary = to;
    if (this.standby === to) this.standby = null; // a new standby is announced separately

    const old = this.legs.get(from);
    const spare = this.legs.get(to) ?? null;
    // A move may already be under way: this browser switched by itself a
    // moment ago, or two media servers failed in a row. The silence began
    // back then, and that start is kept.
    const earlier = this.moving;

    if ((old && this.playing === old) || earlier) {
      // First the audio, then the bookkeeping: with a standby there is
      // something to play at once.
      this.play(spare);

      // The connection we were listening to is gone. Its counters say when
      // its last packet came in. That is the start of the silence.
      const lastPacketAt = earlier || !old ? null : (await this.arrivalAfter(old, noticedAt)).newestAt;
      this.moving = {
        from: earlier?.from ?? from,
        silentSince: earlier ? earlier.silentSince : lastPacketAt,
        noticedAt: earlier?.noticedAt ?? noticedAt,
        how: spare ? "standby" : "reconnect",
      };
    }

    this.closeUnusedLegs();
    this.showServers();
    this.showStatus();
  }

  // Reads a connection's counters, and makes sure they were counted after
  // the moment `since`. Without this, a count from just before the last
  // packets could be handed out again, and the silence would look longer
  // than it was.
  private async arrivalAfter(leg: Leg, since: number): Promise<Arrival> {
    for (;;) {
      const arrival = await leg.arrival();
      if (arrival.readAt >= since || Date.now() - since > 2 * STATS_KEPT_MS) return arrival;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  // Looks at the connections, many times a second. It does two things.
  //
  // It switches to the standby when the played connection has gone silent
  // and the standby has not. This does not wait for anyone's permission:
  // the audio is already arriving over the standby, so playing it is safe
  // whether or not the primary is really dead.
  //
  // And it notices the moment audio is back after a move, and records how
  // long the silence was.
  private async watch(): Promise<void> {
    const primary = this.legs.get(this.primary ?? "");
    const standby = this.legs.get(this.standby ?? "");
    if (this.playing === null && primary) this.play(primary);

    // A call with one connection has nothing to switch to. Its counters
    // are only needed while it is being moved.
    if (this.legs.size < 2 && !this.moving) return;

    // Judged at the moment the count was made, not now, because the count
    // can be a little old.
    const fresh = (leg: Leg): boolean =>
      leg.latest.newestAt !== null && leg.latest.readAt - leg.latest.newestAt < SILENT_MS;
    for (const leg of this.legs.values()) {
      leg.latest = await leg.arrival();
      if (!fresh(leg)) leg.steadySince = null;
      else leg.steadySince ??= leg.latest.readAt;
    }
    // One packet on the standby is not enough to leave the primary. When
    // the other person joins, their first packet reaches the two
    // connections a few milliseconds apart, and the standby can be first.
    // The standby must have had audio for as long as the primary had none.
    const steady = (leg: Leg): boolean =>
      leg.steadySince !== null && leg.latest.readAt - leg.steadySince >= SILENT_MS;

    // With nobody else in the room silence is normal. It says nothing about
    // the primary.
    const expectAudio = this.othersInRoom > 0;

    if (primary && standby && expectAudio && this.playing === primary && !fresh(primary) && steady(standby)) {
      // The primary is silent and the standby has audio. `silentSince` is
      // null if the primary never delivered anything.
      this.moving = { from: primary.node, silentSince: primary.latest.newestAt, noticedAt: Date.now(), how: "standby" };
      this.play(standby);
    } else if (primary && this.moving?.from === primary.node && fresh(primary)) {
      // False alarm: the primary has audio again. No move happened.
      this.moving = null;
      this.falseAlarmCount++;
      this.play(primary);
    }

    this.finishMove();
  }

  // Records the move once it is certain and audio from the new primary is
  // there to be played.
  private finishMove(): void {
    const moving = this.moving;
    const leg = this.playing;
    if (!moving || !leg || leg.node !== this.primary || moving.from === this.primary) return;

    const { packets, newestAt } = leg.latest;
    const audioIsThere = packets > 0 && newestAt !== null;
    // With nobody else in the room no audio will come. The move is done as
    // soon as the connection stands.
    const nothingToWaitFor = this.othersInRoom === 0 && leg.connection.connectionState === "connected";
    if (!audioIsThere && !nothingToWaitFor) return;

    let gapMs: number | null = null;
    let noticedMs: number | null = null;
    // Without another person there was no audio to interrupt, and the time
    // since the last packet is only the time since they left.
    if (audioIsThere && moving.silentSince !== null && this.othersInRoom > 0) {
      // On a standby, audio was arriving all along, so the silence ended
      // the moment we started to play it. On a new connection it ended
      // when its first packet came in. The counters are read a little
      // after that, and stepping back one packet length for every packet
      // counted since gives the arrival time of the first.
      const firstAt = newestAt! - (packets - 1) * PACKET_MS;
      const backAt = Math.max(firstAt, moving.noticedAt);
      gapMs = Math.round(backAt - moving.silentSince);
      noticedMs = Math.round(moving.noticedAt - moving.silentSince);
    }

    this.moving = null;
    const lastAudioAt = gapMs === null ? null : moving.silentSince;
    const move: Move = { from: moving.from, to: leg.node, how: moving.how, gapMs, noticedMs, lastAudioAt };
    this.finishedMoves.push(move);
    this.handlers.onMoved(move);
    this.showStatus();
  }

  private play(leg: Leg | null): void {
    if (this.playing === leg) return;
    this.playing = leg;
    this.handlers.onPlaying(leg?.node ?? null);
  }

  // Closes every connection to a media server that no longer holds the call.
  private closeUnusedLegs(): void {
    for (const [node, leg] of this.legs) {
      if (node === this.primary || node === this.standby) continue;
      // If it was the one being played, the primary's is played instead,
      // as soon as there is one.
      if (this.playing === leg) this.play(this.legs.get(this.primary ?? "") ?? null);
      leg.close();
      this.legs.delete(node);
      this.handlers.onAudio(node, null);
    }
  }

  private showServers(): void {
    if (this.primary === null) return;
    const ready = this.legs.get(this.standby ?? "")?.connection.connectionState === "connected";
    this.handlers.onServers(this.primary, this.standby, ready);
  }

  private showStatus(): void {
    if (this.moving && this.playing === null) {
      this.handlers.onStatus(`Media server ${this.moving.from} stopped. Moving the call to ${this.primary}.`);
      return;
    }

    const state = this.playing?.connection.connectionState;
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

  private send(message: { type: string; [field: string]: unknown }): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
      this.handlers.onSignal("up", message.type);
    }
  }

  // Releases everything. Safe to call more than once.
  private end(problem: string | null): void {
    if (!this.active) return;
    this.active = false;

    window.clearInterval(this.watchTimer);
    this.watchQueued = false;
    const socket = this.socket;
    this.socket = null; // set first, so socket.onclose knows this was us
    socket?.close();

    for (const [node, leg] of this.legs) {
      leg.close();
      this.handlers.onAudio(node, null);
    }
    this.legs.clear();
    this.playing = null;
    this.primary = null;
    this.standby = null;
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
