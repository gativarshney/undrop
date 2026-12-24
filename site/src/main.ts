// Connects the page (buttons, text, the live numbers) to a Call.
// The ".js" in the imports is what the browser will load after compiling.
//
// The page has two faces. With a backend to talk to it shows the real call
// controls. Without one it keeps showing the simulation, which is the default
// in the HTML and is marked there as a simulation.

import { apiUrl, findBackend } from "./backend.js";
import { Call, type AudioSource, type Move } from "./call.js";
import { copyDrawing, ServerMap } from "./servers.js";
import { readAudioStats } from "./stats.js";

// A handle for the automated test and for the browser console.
declare global {
  interface Window {
    undrop?: {
      peerConnection(): RTCPeerConnection | null;
      connections(): RTCPeerConnection[];
      moves(): readonly Move[];
      falseAlarms(): number;
      // The media server whose audio is being played, or null.
      playing(): string | null;
    };
  }
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The page is missing #${id}`);
  return found as T;
}

function startLive(backend: string): void {
  const roomInput = element<HTMLInputElement>("room");
  const warmBox = element<HTMLInputElement>("warm");
  const joinButton = element<HTMLButtonElement>("join");
  const leaveButton = element<HTMLButtonElement>("leave");
  const muteButton = element<HTMLButtonElement>("mute");
  const crashButton = element<HTMLButtonElement>("crash-server");
  const crashNote = element<HTMLParagraphElement>("crash-note");
  const statusLine = element<HTMLParagraphElement>("status");
  const nodeValue = element<HTMLElement>("node");
  const standbyValue = element<HTMLElement>("standby");
  const movesValue = element<HTMLElement>("stat-moves");
  const gapValue = element<HTMLElement>("stat-gap");
  const howValue = element<HTMLElement>("stat-how");
  const statValues = {
    sent: element<HTMLElement>("stat-sent"),
    received: element<HTMLElement>("stat-received"),
    jitter: element<HTMLElement>("stat-jitter"),
    lost: element<HTMLElement>("stat-lost"),
  };

  const query = new URLSearchParams(location.search);
  // "?source=tone" sends a test tone instead of the microphone.
  const source: AudioSource = query.get("source") === "tone" ? "tone" : "microphone";
  // "?standby=off" starts with the standby switched off.
  warmBox.checked = query.get("standby") !== "off";

  let muted = false;
  let statsTimer: number | undefined;
  // The room this tab is in, or null. The server map asks for it.
  let currentRoom: string | null = null;

  // One player per media server that holds the call. They all run all the
  // time, and all but one are silenced. Changing which one is heard is then
  // a matter of flipping two switches, with nothing to start up.
  const players = new Map<string, HTMLAudioElement>();
  let heard: string | null = null;

  const liveServers = element<HTMLElement>("live-servers");
  copyDrawing(element<HTMLElement>("failover"), liveServers);
  const serverMap = new ServerMap(
    liveServers,
    element<HTMLElement>("server-list"),
    element<HTMLElement>("limits-note"),
    apiUrl(backend, "state"),
    () => currentRoom,
  );

  const call = new Call(backend, {
    onStatus(text) {
      statusLine.textContent = text;
    },
    onJoined(room) {
      currentRoom = room;
      void serverMap.refresh();
      statusLine.textContent = `Joined room "${room}". Setting up audio.`;
      setInCall(true);
      statsTimer = window.setInterval(showStats, 1000);
    },
    onServers(primary, standby, standbyReady) {
      nodeValue.textContent = primary;
      standbyValue.textContent = standby === null ? "none" : `${standby}, ${standbyReady ? "ready" : "connecting"}`;
      void serverMap.refresh();
    },
    onAudio(node, stream) {
      const old = players.get(node);
      if (old) {
        old.srcObject = null;
        players.delete(node);
      }
      if (stream === null) return;

      const player = new Audio();
      player.srcObject = stream;
      player.muted = node !== heard;
      players.set(node, player);
      void player.play().catch(() => {
        statusLine.textContent = "The browser blocked audio playback. Click anywhere on the page.";
      });
    },
    onPlaying(node) {
      heard = node;
      for (const [name, player] of players) player.muted = name !== node;
    },
    onMoved(move) {
      movesValue.textContent = String(call.moves().length);
      gapValue.textContent = move.gapMs === null ? "nobody was talking" : String(move.gapMs);
      howValue.textContent = move.how === "standby" ? "switched to the standby" : "built a new connection";
      void serverMap.refresh();
    },
    onEnded(problem) {
      window.clearInterval(statsTimer);
      statsTimer = undefined;
      currentRoom = null;
      heard = null;
      void serverMap.refresh();
      setInCall(false);
      statusLine.textContent = problem ?? "You left the room.";
    },
  });

  function setInCall(inCall: boolean): void {
    roomInput.disabled = inCall;
    warmBox.disabled = inCall;
    joinButton.disabled = inCall;
    leaveButton.disabled = !inCall;
    muteButton.disabled = !inCall;
    crashButton.disabled = !inCall;
    if (!inCall) {
      muted = false;
      muteButton.textContent = "Mute";
      muteButton.setAttribute("aria-pressed", "false");
      nodeValue.textContent = "none";
      standbyValue.textContent = "none";
      movesValue.textContent = "0";
      gapValue.textContent = "none yet";
      howValue.textContent = "none yet";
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
    void call.join(room, source, warmBox.checked);
  });

  leaveButton.addEventListener("click", () => call.leave());

  muteButton.addEventListener("click", () => {
    muted = !muted;
    call.setMuted(muted);
    muteButton.textContent = muted ? "Unmute" : "Mute";
    muteButton.setAttribute("aria-pressed", String(muted));
  });

  // Asks the coordinator to make the media server that carries this call end
  // its process. What happens next is not acted out by the page: it is the
  // system reacting to a server that is really gone.
  crashButton.addEventListener("click", async () => {
    if (currentRoom === null) return;
    crashNote.textContent = "";
    try {
      const url = `${apiUrl(backend, "crash")}?room=${encodeURIComponent(currentRoom)}`;
      const response = await fetch(url, { method: "POST" });
      const answer = (await response.json()) as { node?: string; error?: string };
      crashNote.textContent = response.ok
        ? `Asked ${answer.node} to end its process.`
        : (answer.error ?? `The request failed (${response.status}).`);
    } catch {
      crashNote.textContent = "The coordinator could not be reached.";
    }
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

  window.undrop = {
    peerConnection: () => call.peerConnection(),
    connections: () => call.connections(),
    moves: () => call.moves(),
    falseAlarms: () => call.falseAlarms(),
    playing: () => heard,
  };
  setInCall(false);
  serverMap.start();
}

const backend = findBackend();
if (backend !== null) startLive(backend);
