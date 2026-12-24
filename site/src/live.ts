// The live page: the picture and the controls, driven by a real call and by
// what the coordinator reports. Nothing here is acted out. Every line that
// lights up and every number comes from the system itself.

import { apiUrl } from "./backend.js";
import { Call, SILENT_MS, type AudioSource, type Move } from "./call.js";
import { listenTo, Loudness } from "./loudness.js";
import { emptyState, type Scene } from "./scene.js";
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

// What the coordinator tells anyone who asks. See docs/PROTOCOL.md.
interface SystemState {
  nodes: { id: string; up: boolean; rooms: number }[];
  limits?: { rooms: number; callSeconds: number };
  heartbeats?: { id: string; silentMs: number | null; limitMs: number }[];
  writes?: number;
}

// How often the coordinator is asked. Heartbeats are 250 ms apart, so this
// sees nearly every one of them.
const ASK_MS = 250;
// How often the audio counters of the call are read for the picture.
const LOOK_MS = 50;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The page is missing #${id}`);
  return found as T;
}

export function startLive(backend: string, scene: Scene): void {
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
  // "?room=name" fills in the room, for the second tab opened from the first.
  roomInput.value = query.get("room") ?? roomInput.value;
  const otherLink = element<HTMLAnchorElement>("open-other");

  const state = emptyState("live");
  let muted = false;
  let statsTimer: number | undefined;
  let lookTimer: number | undefined;
  // The room this tab is in, or null.
  let currentRoom: string | null = null;

  // One player per media server that holds the call. They all run all the
  // time, and all but one are silenced. Changing which one is heard is then
  // a matter of flipping two switches, with nothing to start up.
  const players = new Map<string, HTMLAudioElement>();

  // ---- What the coordinator reports ------------------------------------------

  let system: SystemState | null = null;
  let asking = false;
  // When each media server was last heard from, so that every heartbeat is
  // drawn once.
  const lastHeard = new Map<string, number>();
  // A media server this page was just told is gone. The coordinator's own
  // report follows a moment later, and until then this bridges the gap.
  const goneUntil = new Map<string, number>();

  async function ask(): Promise<void> {
    if (asking || document.visibilityState !== "visible") return;
    asking = true;
    const askedAt = Date.now();
    let report: SystemState;
    try {
      // A coordinator that hangs must not freeze the picture.
      const response = await fetch(apiUrl(backend, "state"), { cache: "no-store", signal: AbortSignal.timeout(1000) });
      if (!response.ok) throw new Error(String(response.status));
      report = (await response.json()) as SystemState;
    } catch {
      state.coordinator = false;
      paint();
      return;
    } finally {
      asking = false;
    }
    state.coordinator = true;
    const now = Date.now();

    // The answer was written at some moment between asking and now. Only
    // what is new even if it was written at once counts as a new sign of life.
    for (const { id, silentMs } of report.heartbeats ?? []) {
      if (silentMs === null) continue;
      if (askedAt - silentMs > (lastHeard.get(id) ?? 0)) scene.heartbeat(id);
      lastHeard.set(id, Math.max(now - silentMs, lastHeard.get(id) ?? 0));
    }
    // Seen up to a quarter of a second late. The write itself came before
    // the messages it belongs to.
    if (system?.writes !== undefined && report.writes !== undefined && report.writes > system.writes) scene.wrote();

    // A media server that was down and is up again: the end of the story.
    for (const node of report.nodes) {
      const before = system?.nodes.find((candidate) => candidate.id === node.id);
      if (storyOpen && before && !before.up && node.up) {
        scene.happened(`${node.id} is running again`, now, null, true);
        storyOpen = false;
      }
    }
    system = report;
    paint();
  }

  // Puts everything that is known into the picture.
  function paint(): void {
    const now = Date.now();
    state.servers = (system?.nodes ?? []).map((node) => ({
      id: node.id,
      up: node.up && !((goneUntil.get(node.id) ?? 0) > now),
      calls: node.rooms,
      // Without an answer nobody knows when it was last heard.
      silentMs: state.coordinator ? (system?.heartbeats?.find((heartbeat) => heartbeat.id === node.id)?.silentMs ?? null) : null,
    }));
    state.limitMs = system?.heartbeats?.[0]?.limitMs ?? 1000;
    state.writes = system?.writes ?? null;
    scene.show(state);
    otherLink.hidden = state.you !== "in" || state.other;

    element("limits-note").textContent = describeLimits(system?.limits);
    // No answer at all, ever: say so, and offer the simulation.
    document.body.dataset.reach = system === null && !state.coordinator ? "none" : "ok";
  }

  // ---- How loud the two people are, for the bars on the lines ---------------

  const mine = new Loudness();
  const theirs = new Loudness();
  let context: AudioContext | null = null;
  let readMine: (() => number) | null = null;
  const readTheirs = new Map<string, () => number>();
  scene.flow.mine = (at) => mine.at(at, 0.15);
  scene.flow.theirs = (at) => theirs.at(at, 0.15);

  function listen(): void {
    if (currentRoom === null) return;
    const now = performance.now();
    if (readMine) mine.note(now, muted ? 0 : readMine());
    const reader = readTheirs.get(state.playing ?? "") ?? readTheirs.values().next().value;
    if (reader) theirs.note(now, reader());
    requestAnimationFrame(listen);
  }

  // ---- The story of one failure ----------------------------------------------

  // True from the first sign that a media server is gone until it is back.
  let storyOpen = false;
  // True while the call acts on the coordinator's word that a media server
  // is gone. A switch in that time is not this page's own doing.
  let told = false;
  function openStory(): void {
    if (storyOpen) return;
    storyOpen = true;
    scene.story();
  }

  // ---- The call -----------------------------------------------------------------

  const call = new Call(backend, {
    onStatus(text) {
      statusLine.textContent = text;
      // There is audio to send, so the microphone was allowed.
      if (state.you === "asking" && call.sending()) state.you = "connecting";
      paint();
    },
    onJoined(room) {
      currentRoom = room;
      state.you = "in";
      statusLine.textContent = `Joined room "${room}". Setting up audio.`;
      // The second person sends a test tone, so one microphone is enough and
      // the two tabs cannot whistle at each other.
      const second = new URL(location.href);
      second.searchParams.set("room", room);
      second.searchParams.set("source", "tone");
      otherLink.href = second.href;
      setInCall(true);
      // The button that was pressed is gone, and with it the keyboard focus.
      if (document.activeElement === document.body) leaveButton.focus({ preventScroll: true });
      statsTimer = window.setInterval(showStats, 1000);
      lookTimer = window.setInterval(look, LOOK_MS);

      const sending = call.sending();
      if (context && sending) readMine = listenTo(context, sending);
      requestAnimationFrame(listen);
      paint();
    },
    onServers(primary, standby, standbyReady) {
      nodeValue.textContent = primary;
      standbyValue.textContent = standby === null ? "none" : `${standby}, ${standbyReady ? "ready" : "connecting"}`;
      told = false;
      if (storyOpen && standby !== null && standby !== state.standby) scene.happened(`New standby: ${standby}`, Date.now());
      if (storyOpen && standby !== null && standbyReady && !state.standbyReady) {
        scene.happened("The new standby is ready", Date.now());
      }
      state.primary = primary;
      state.standby = standby;
      state.standbyReady = standbyReady;
      paint();
    },
    onAudio(node, stream) {
      const old = players.get(node);
      if (old) {
        old.srcObject = null;
        players.delete(node);
      }
      readTheirs.delete(node);
      if (stream === null) return;

      const player = new Audio();
      player.srcObject = stream;
      player.muted = node !== state.playing;
      players.set(node, player);
      if (context) readTheirs.set(node, listenTo(context, stream));
      void player.play().catch(() => {
        statusLine.textContent = "The browser blocked audio playback. Click anywhere on the page.";
        document.addEventListener("click", () => void player.play().catch(() => {}), { once: true });
      });
    },
    onPlaying(node) {
      // This page stopped listening to the primary without being told to:
      // it heard nothing from it, and its standby had audio.
      const before = state.playing;
      if (!told && before !== null && node !== null && before === state.primary && node === state.standby) {
        openStory();
        scene.happened(`This page hears nothing from ${before} and switches to ${node}`, Date.now());
      }
      // And the other way round: the primary had audio again after all.
      if (!told && storyOpen && before !== null && node !== null && before === state.standby && node === state.primary) {
        scene.happened(`${node} has audio again, back to it`, Date.now());
        storyOpen = false;
      }
      for (const [name, player] of players) player.muted = name !== node;
      state.playing = node;
      paint();
    },
    onMoved(move) {
      movesValue.textContent = String(call.moves().length);
      gapValue.textContent = move.gapMs === null ? "no audio before it" : String(move.gapMs);
      howValue.textContent = move.how === "standby" ? "switched to the standby" : "built a new connection";

      if (move.lastAudioAt !== null && move.gapMs !== null) {
        openStory();
        scene.countFrom(move.lastAudioAt);
        scene.happened(`Last audio over ${move.from}`, move.lastAudioAt);
        scene.happened(`Audio is back, over ${move.to}`, move.lastAudioAt + move.gapMs);
        scene.gap(move.to, move.gapMs);
      }
      paint();
    },
    onOther(present) {
      state.other = present;
      paint();
    },
    onSignal(direction, type) {
      // Candidates come in bursts and say nothing a person needs to see.
      if (type !== "candidate") scene.message("you", direction);
      if (direction === "down" && type === "moved" && state.primary !== null) {
        // This runs before the call acts on the message, so `primary` is
        // still the media server that is gone.
        goneUntil.set(state.primary, Date.now() + 600);
        told = true;
        openStory();
        scene.happened(`The coordinator says ${state.primary} is gone`, Date.now());
      }
    },
    onEnded(problem) {
      window.clearInterval(statsTimer);
      window.clearInterval(lookTimer);
      for (const server of state.servers) scene.audio(server.id, { out: false, onward: false, in: false });
      currentRoom = null;
      readMine = null;
      readTheirs.clear();
      storyOpen = false;
      Object.assign(state, { you: "away", other: false, primary: null, standby: null, standbyReady: false, playing: null });
      setInCall(false);
      if (document.activeElement === document.body) joinButton.focus({ preventScroll: true });
      statusLine.textContent = problem ?? "You left the room.";
      paint();
    },
  });

  // Reads the audio counters of every connection and lights the lines that
  // really carry audio at this moment.
  const lastSent = new Map<string, { count: number; at: number }>();
  async function look(): Promise<void> {
    const legs = await call.traffic();
    const now = Date.now();
    for (const { node, arrival } of legs) {
      const before = lastSent.get(node);
      if (!before || arrival.sent !== before.count) lastSent.set(node, { count: arrival.sent, at: now });
      const out = arrival.sent > 0 && now - lastSent.get(node)!.at < 2 * SILENT_MS;
      const incoming = arrival.newestAt !== null && arrival.readAt - arrival.newestAt < SILENT_MS;
      // What this page sends is passed on if the media server is alive and
      // somebody is there. That its audio arrives here shows it is alive.
      // Which media server the other browser plays is not known here.
      scene.audio(node, { out, onward: out && incoming && state.other, in: incoming });
    }
    for (const server of state.servers) {
      if (!legs.some((leg) => leg.node === server.id)) scene.audio(server.id, { out: false, onward: false, in: false });
    }
  }

  function setInCall(inCall: boolean): void {
    roomInput.disabled = inCall;
    warmBox.disabled = inCall;
    joinButton.disabled = inCall;
    leaveButton.disabled = !inCall;
    muteButton.disabled = !inCall;
    crashButton.disabled = !inCall;
    document.body.dataset.call = inCall ? "on" : "off";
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
    // A browser only lets a page listen to audio after a click. This is one.
    context ??= new AudioContext();
    scene.story();
    crashNote.textContent = "";
    state.you = source === "tone" ? "connecting" : "asking";
    paint();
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
    storyOpen = false;
    openStory();
    scene.happened(`You asked ${state.primary} to stop`);
    const refused = (why: string): void => {
      crashNote.textContent = why;
      storyOpen = false;
      scene.story();
    };
    try {
      const url = `${apiUrl(backend, "crash")}?room=${encodeURIComponent(currentRoom)}`;
      const response = await fetch(url, { method: "POST" });
      const answer = (await response.json()) as { node?: string; error?: string };
      if (response.ok) crashNote.textContent = `Asked ${answer.node} to end its process.`;
      else refused(answer.error ?? `The request failed (${response.status}).`);
    } catch {
      refused("The coordinator could not be reached.");
    }
  });

  const { host } = new URL(backend);
  element("mode-label").textContent = `Live system at ${host}${source === "tone" ? ". Test tone." : ""}`;
  element("backend-host").textContent = host;

  window.undrop = {
    peerConnection: () => call.peerConnection(),
    connections: () => call.connections(),
    moves: () => call.moves(),
    falseAlarms: () => call.falseAlarms(),
    playing: () => state.playing,
  };
  setInCall(false);
  paint();
  void ask();
  window.setInterval(ask, ASK_MS);
}

// A public system limits what a visitor can use up. The page says so before
// someone runs into it.
function describeLimits(limits: SystemState["limits"]): string {
  const parts: string[] = [];
  if (limits?.callSeconds) {
    const minutes = limits.callSeconds / 60;
    parts.push(`ends every call after ${Number.isInteger(minutes) ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${limits.callSeconds} seconds`}`);
  }
  if (limits?.rooms) parts.push(`carries at most ${limits.rooms} ${limits.rooms === 1 ? "call" : "calls"} at a time`);
  return parts.length === 0 ? "" : `This system ${parts.join(" and ")}.`;
}
