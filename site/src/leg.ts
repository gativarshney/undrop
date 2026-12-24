// One "leg" of a call: the WebRTC connection between this browser and one
// media server. A call has one leg to its primary media server and, if it is
// a warm call, a second one to its standby.

export interface LegHandlers {
  // One of our ICE candidates, to be sent to the media server of this leg.
  onCandidate(candidate: string, mid: string): void;
  // The other person's audio, as this media server passes it on.
  onStream(stream: MediaStream): void;
  // The connection changed state: "connecting", "connected", "failed", ...
  onState(state: RTCPeerConnectionState): void;
}

// What the browser has counted for the audio on a leg, in both directions.
export interface Arrival {
  // How many audio packets have arrived.
  packets: number;
  // How many audio packets this browser has sent on the leg.
  sent: number;
  // When the newest one arrived, in milliseconds since 1970, or null if
  // none has arrived yet. The browser stamps each packet as it comes in.
  newestAt: number | null;
  // When the browser made this count, on the same clock. The browser keeps
  // a count for up to 50 ms and hands out the same one again, so this can
  // be a little in the past.
  readAt: number;
}

export class Leg {
  readonly connection: RTCPeerConnection;

  // The counters as they were when the call last looked. The call refreshes
  // this many times a second.
  latest: Arrival = { packets: 0, sent: 0, newestAt: null, readAt: 0 };
  // Since when audio has been coming in without a break. Null while silent.
  steadySince: number | null = null;

  // Candidates can arrive before the offer has been applied. They wait here.
  private waitingCandidates: RTCIceCandidateInit[] = [];

  constructor(
    // The name of the media server at the other end, for example "media-1".
    readonly node: string,
    handlers: LegHandlers,
  ) {
    // No iceServers: there is no STUN or TURN. The media server tells us
    // directly where it can be reached.
    this.connection = new RTCPeerConnection({ iceServers: [] });

    this.connection.ontrack = (event) => {
      handlers.onStream(event.streams[0] ?? new MediaStream([event.track]));
    };
    this.connection.onicecandidate = (event) => {
      // The last event has an empty candidate. It only means "no more".
      if (event.candidate?.candidate) {
        handlers.onCandidate(event.candidate.candidate, event.candidate.sdpMid ?? "audio");
      }
    };
    this.connection.onconnectionstatechange = () => handlers.onState(this.connection.connectionState);
  }

  // The media server always makes the offer. This applies it, adds our
  // microphone, and returns the answer to send back.
  async accept(offerSdp: string, localAudio: MediaStream): Promise<string> {
    await this.connection.setRemoteDescription({ type: "offer", sdp: offerSdp });

    // The offer contains one audio line that both sends and receives.
    // Adding our track to it is what makes our audio flow to the server.
    for (const track of localAudio.getAudioTracks()) {
      this.connection.addTrack(track, localAudio);
    }

    const answer = await this.connection.createAnswer();
    await this.connection.setLocalDescription(answer);

    const waiting = this.waitingCandidates;
    this.waitingCandidates = [];
    for (const candidate of waiting) await this.addCandidate(candidate);

    return answer.sdp ?? "";
  }

  async addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (!this.connection.remoteDescription) {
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

  // Reads the browser's own counters for the audio arriving on this leg.
  async arrival(): Promise<Arrival> {
    const arrival: Arrival = { packets: 0, sent: 0, newestAt: null, readAt: Date.now() };
    const report = await this.connection.getStats();
    report.forEach((record) => {
      if (record.type === "inbound-rtp" && record.kind === "audio") {
        arrival.packets = record.packetsReceived ?? 0;
        arrival.newestAt = record.lastPacketReceivedTimestamp ?? null;
        arrival.readAt = record.timestamp;
      } else if (record.type === "outbound-rtp" && record.kind === "audio") {
        arrival.sent = record.packetsSent ?? 0;
      }
    });
    return arrival;
  }

  close(): void {
    this.connection.close();
  }
}
