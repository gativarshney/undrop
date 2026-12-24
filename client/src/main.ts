// Connects the page (buttons, text, the stats panel) to a Call.
// The ".js" in the import is what the browser will load after compiling.

import { Call, type AudioSource } from "./call.js";
import { readAudioStats } from "./stats.js";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The page is missing #${id}`);
  return found as T;
}

const roomInput = element<HTMLInputElement>("room");
const joinButton = element<HTMLButtonElement>("join");
const leaveButton = element<HTMLButtonElement>("leave");
const muteButton = element<HTMLButtonElement>("mute");
const statusLine = element<HTMLParagraphElement>("status");
const nodeValue = element<HTMLElement>("node");
const remoteAudio = element<HTMLAudioElement>("remote-audio");
const statValues = {
  sent: element<HTMLElement>("stat-sent"),
  received: element<HTMLElement>("stat-received"),
  jitter: element<HTMLElement>("stat-jitter"),
  lost: element<HTMLElement>("stat-lost"),
};

// "?source=tone" sends a test tone instead of the microphone.
const source: AudioSource =
  new URLSearchParams(location.search).get("source") === "tone" ? "tone" : "microphone";

let muted = false;
let statsTimer: number | undefined;

const call = new Call({
  onStatus(text) {
    statusLine.textContent = text;
  },
  onJoined(room, node) {
    nodeValue.textContent = node;
    statusLine.textContent = `Joined room "${room}". Setting up audio.`;
    setInCall(true);
    statsTimer = window.setInterval(showStats, 1000);
  },
  onRemoteAudio(stream) {
    remoteAudio.srcObject = stream;
    void remoteAudio.play().catch(() => {
      statusLine.textContent = "The browser blocked audio playback. Click anywhere on the page.";
    });
  },
  onEnded(problem) {
    window.clearInterval(statsTimer);
    statsTimer = undefined;
    remoteAudio.srcObject = null;
    setInCall(false);
    statusLine.textContent = problem ?? "You left the room.";
  },
});

function setInCall(inCall: boolean): void {
  document.body.dataset.state = inCall ? "in-call" : "idle";
  roomInput.disabled = inCall;
  joinButton.disabled = inCall;
  leaveButton.disabled = !inCall;
  muteButton.disabled = !inCall;
  if (!inCall) {
    muted = false;
    muteButton.textContent = "Mute";
    muteButton.setAttribute("aria-pressed", "false");
    nodeValue.textContent = "none";
    for (const value of Object.values(statValues)) value.textContent = "0";
  }
}

async function showStats(): Promise<void> {
  const connection = call.peerConnection();
  if (!connection) return;

  const stats = await readAudioStats(connection);
  statValues.sent.textContent = String(stats.packetsSent ?? 0);
  statValues.received.textContent = String(stats.packetsReceived ?? 0);
  statValues.lost.textContent = String(stats.packetsLost ?? 0);
  statValues.jitter.textContent = stats.jitterMs === null ? "0" : stats.jitterMs.toFixed(1);
}

element<HTMLFormElement>("join-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const room = roomInput.value.trim();
  if (!room) {
    statusLine.textContent = "Type a room name first.";
    roomInput.focus();
    return;
  }
  joinButton.disabled = true; // re-enabled by onEnded if the join fails
  void call.join(room, source);
});

leaveButton.addEventListener("click", () => call.leave());

muteButton.addEventListener("click", () => {
  muted = !muted;
  call.setMuted(muted);
  muteButton.textContent = muted ? "Unmute" : "Mute";
  muteButton.setAttribute("aria-pressed", String(muted));
});

if (source === "tone") {
  element<HTMLElement>("source-note").textContent =
    "Test tone mode: this tab sends a steady tone instead of your microphone.";
}

// A handle for the automated test and for the browser console.
declare global {
  interface Window {
    undrop: { peerConnection(): RTCPeerConnection | null };
  }
}
window.undrop = { peerConnection: () => call.peerConnection() };

setInCall(false);
statusLine.textContent = "Not in a room.";
