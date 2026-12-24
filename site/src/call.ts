// One call: the WebSocket to signaling and the WebRTC connection to the
// media server. This file knows nothing about buttons or the page.

export type AudioSource = "microphone" | "tone";

export interface CallHandlers {
  // A short line for the person, for example "Connected".
  onStatus(text: string): void;
  // We are in the room. `node` is the media server carrying the call.
  onJoined(room: string, node: string): void;
  // The other person's audio is ready to play.
  onRemoteAudio(stream: MediaStream): void;
  // The call is over. `problem` is set when it ended because of an error.
  onEnded(problem: string | null): void;
}

// What signaling sends us. The full list is in docs/PROTOCOL.md.
type ServerMessage =
  | { type: "joined"; room: string; peerId: string; node: string; others: number }
  // `node` is the media server the offer or candidate comes from.
  | { type: "offer"; node: string; sdp: string }
  | { type: "candidate"; node: string; candidate: string; mid: string }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "left" }
  | { type: "error"; code: string; message: string };

export class Call {
  private socket: WebSocket | null = null;
  private connection: RTCPeerConnection | null = null;
  private localAudio: MediaStream | null = null;
  private toneContext: AudioContext | null = null;
  private othersInRoom = 0;

  // True from the moment join() starts until end() has cleaned up.
  private active = false;

  // Candidates can arrive before the offer has been applied. They wait here.
  private waitingCandidates: RTCIceCandidateInit[] = [];

  // Messages are handled one at a time, in the order they arrived, even
  // though handling one takes several asynchronous steps.
  private work: Promise<void> = Promise.resolve();

  // `backendUrl` is the WebSocket address of the signaling server.
  constructor(
    private readonly backendUrl: string,
    private readonly handlers: CallHandlers,
  ) {}

  // Used by the stats panel and by the automated test.
  peerConnection(): RTCPeerConnection | null {
    return this.connection;
  }

  async join(room: string, source: AudioSource): Promise<void> {
    if (this.active) return;
    this.active = true;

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
        await this.acceptOffer(message.node, message.sdp);
        return;
      case "candidate":
        await this.addCandidate({ candidate: message.candidate, sdpMid: message.mid });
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

  // The media server always makes the offer. We answer it.
  private async acceptOffer(node: string, sdp: string): Promise<void> {
    // One offer per join. A second one would be a server bug, not a new call.
    if (!this.localAudio || this.connection) return;

    // No iceServers: there is no STUN or TURN. The media server tells us
    // directly where it can be reached.
    const connection = new RTCPeerConnection({ iceServers: [] });
    this.connection = connection;

    connection.ontrack = (event) => {
      this.handlers.onRemoteAudio(event.streams[0] ?? new MediaStream([event.track]));
    };
    connection.onicecandidate = (event) => {
      // The last event has an empty candidate. It only means "no more".
      if (event.candidate?.candidate) {
        this.send({
          type: "candidate",
          node,
          candidate: event.candidate.candidate,
          mid: event.candidate.sdpMid ?? "audio",
        });
      }
    };
    connection.onconnectionstatechange = () => {
      if (this.connection !== connection) return;
      if (connection.connectionState === "failed") {
        this.send({ type: "leave" });
        this.end("The media connection failed. The media server could not be reached.");
      } else {
        this.showConnectionState();
      }
    };

    await connection.setRemoteDescription({ type: "offer", sdp });

    // The offer contains one audio line that both sends and receives.
    // Adding our track to it is what makes our audio flow to the server.
    for (const track of this.localAudio.getAudioTracks()) {
      connection.addTrack(track, this.localAudio);
    }

    const answer = await connection.createAnswer();
    await connection.setLocalDescription(answer);
    // The answer names the media server it is for.
    this.send({ type: "answer", node, sdp: answer.sdp ?? "" });

    const waiting = this.waitingCandidates;
    this.waitingCandidates = [];
    for (const candidate of waiting) await this.addCandidate(candidate);
  }

  private async addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (!this.connection?.remoteDescription) {
      this.waitingCandidates.push(candidate);
      return;
    }
    try {
      await this.connection.addIceCandidate(candidate);
    } catch (error) {
      // One unusable candidate is not fatal. Others may still work.
      console.warn("Ignored a candidate from the server:", candidate.candidate, error);
    }
  }

  private showConnectionState(): void {
    const state = this.connection?.connectionState;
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

    this.connection?.close();
    this.connection = null;

    this.localAudio?.getTracks().forEach((track) => track.stop());
    this.localAudio = null;
    void this.toneContext?.close();
    this.toneContext = null;

    this.waitingCandidates = [];
    this.othersInRoom = 0;

    this.handlers.onEnded(problem);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
