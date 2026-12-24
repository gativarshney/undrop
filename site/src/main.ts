// Connects the page (buttons, text, the live numbers) to a Call.
// The ".js" in the imports is what the browser will load after compiling.
//
// The page has two faces. With a backend to talk to it shows the real call
// controls. Without one it keeps showing the simulation, which is the default
// in the HTML and is marked there as a simulation.

import { findBackend, stateUrl } from "./backend.js";
import { Call, type AudioSource } from "./call.js";
import { copyDrawing, ServerMap } from "./servers.js";
import { readAudioStats } from "./stats.js";

// A handle for the automated test and for the browser console.
declare global {
  interface Window {
    undrop?: { peerConnection(): RTCPeerConnection | null };
  }
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The page is missing #${id}`);
  return found as T;
}

function startLive(backend: string): void {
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
  // The room this tab is in, or null. The server map asks for it.
  let currentRoom: string | null = null;

  const liveServers = element<HTMLElement>("live-servers");
  copyDrawing(element<HTMLElement>("failover"), liveServers);
  const serverMap = new ServerMap(
    liveServers,
    element<HTMLElement>("server-list"),
    stateUrl(backend),
    () => currentRoom,
  );

  const call = new Call(backend, {
    onStatus(text) {
      statusLine.textContent = text;
    },
    onJoined(room, node) {
      nodeValue.textContent = node;
      currentRoom = room;
      void serverMap.refresh();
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
      currentRoom = null;
      void serverMap.refresh();
      setInCall(false);
      statusLine.textContent = problem ?? "You left the room.";
    },
  });

  function setInCall(inCall: boolean): void {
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
    joinButton.disabled = true; // switched back on by onEnded if the join fails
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

  // Swap the simulation for the real controls, and say where they connect.
  element<HTMLElement>("backend-host").textContent = new URL(backend).host;
  element<HTMLElement>("simulation").hidden = true;
  element<HTMLElement>("run-it").hidden = true;
  element<HTMLElement>("live").hidden = false;
  document.body.dataset.mode = "live";

  window.undrop = { peerConnection: () => call.peerConnection() };
  setInCall(false);
  serverMap.start();
}

const backend = findBackend();
if (backend !== null) startLive(backend);
