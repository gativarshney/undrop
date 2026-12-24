// The picture of the whole system: two people, signaling, the coordinator,
// Redis and the three media servers. It is given facts and shows them. The
// live page and the simulation both drive this same picture, each with its
// own source of facts.

import { Flow, type AudioLook } from "./flow.js";

export interface ServerState {
  id: string;
  up: boolean;
  // How many calls it works for.
  calls: number;
  // How long ago the coordinator last heard from it, or null if unknown.
  silentMs: number | null;
}

export interface SceneState {
  mode: "live" | "simulation";
  you: "away" | "asking" | "connecting" | "in";
  // The other person is in the call.
  other: boolean;
  // The coordinator answers.
  coordinator: boolean;
  servers: ServerState[];
  // After this much silence the coordinator gives up on a media server.
  limitMs: number;
  primary: string | null;
  standby: string | null;
  standbyReady: boolean;
  // The media server whose audio is being heard.
  playing: string | null;
  // How many times the coordinator has written to Redis, or null if unknown.
  writes: number | null;
}

export function emptyState(mode: SceneState["mode"]): SceneState {
  return {
    mode,
    you: "away",
    other: false,
    coordinator: true,
    servers: [],
    limitMs: 1000,
    primary: null,
    standby: null,
    standbyReady: false,
    playing: null,
    writes: null,
  };
}

// A heartbeat comes every 250 ms. A media server counts as late once one is
// clearly overdue.
const LATE_MS = 400;

// One line of the list of what happened. `at` is a time in milliseconds,
// or null for something that has no exact time.
interface Entry {
  text: string;
  at: number | null;
  // Shown in place of the time. Null means: show the time. An empty text
  // is for something that happened but was not timed.
  label: string | null;
  // The time is only known to about a quarter of a second.
  rough: boolean;
}

export class Scene {
  readonly flow: Flow;
  private state = emptyState("simulation");
  private readonly parts = new Map<string, HTMLElement>();
  private readonly serverParts: HTMLElement[];
  private readonly ears: HTMLElement[];
  // media server name -> the part of the picture that stands for it
  private readonly partOf = new Map<string, string>();
  // part -> what it is doing now, for its card
  private readonly nowLines = new Map<string, string>();
  private readonly card: HTMLElement;
  private readonly said: HTMLElement;
  private readonly caption: HTMLElement;
  private opened: HTMLElement | null = null;
  private pinned = false;
  private entries: Entry[] = [];
  private zero: number | null = null;
  private gapOn: string | null = null;
  // media server name -> whether audio is moving on its connection
  private readonly flowing = new Map<string, { out: boolean; onward: boolean; in: boolean }>();

  constructor(
    private readonly root: HTMLElement,
    private readonly kill: HTMLButtonElement,
    private readonly gapLabel: HTMLElement,
    private readonly events: HTMLElement,
  ) {
    this.flow = new Flow(root, root.querySelector(".lines")!, root.querySelector(".traffic")!);
    this.flow.onMeasured = () => this.placeGap();
    this.card = root.querySelector<HTMLElement>(".card")!;
    this.said = root.querySelector<HTMLElement>(".said")!;
    this.caption = root.querySelector<HTMLElement>(".caption")!;
    this.serverParts = [...root.querySelectorAll<HTMLElement>("[data-part^='server-']")];
    this.ears = [...root.querySelectorAll<HTMLElement>(".ears li")];

    for (const part of root.querySelectorAll<HTMLElement>("[data-part]")) {
      this.parts.set(part.dataset.part!, part);
      const button = part.querySelector<HTMLButtonElement>(".part-open")!;
      // Only a mouse hovers. A finger opens the card with a tap, below.
      part.addEventListener("pointerenter", (event) => {
        if (event.pointerType === "mouse") this.open(part, false);
      });
      part.addEventListener("pointerleave", () => this.close(false));
      button.addEventListener("focus", () => this.open(part, false));
      button.addEventListener("blur", () => this.close(true));
      // A click keeps the card open, which is what a finger needs.
      button.addEventListener("click", () => (this.pinned && this.opened === part ? this.close(true) : this.open(part, true)));
    }
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") this.close(true);
    });
    // A card that was opened with a click closes with a click anywhere else.
    document.addEventListener("pointerdown", (event) => {
      if (this.pinned && !this.opened?.contains(event.target as Node)) this.close(true);
    });
  }

  show(state: SceneState): void {
    this.state = state;
    this.root.dataset.mode = state.mode;
    const live = state.mode === "live";

    state.servers.forEach((server, index) => {
      const part = this.serverParts[index];
      if (!part) return;
      this.partOf.set(server.id, part.dataset.part!);
      part.dataset.node = server.id;
      part.querySelector(".part-tech")!.textContent = server.id;
    });
    this.flow.setServers(this.serverParts.map((part) => part.dataset.part!));

    this.set("you", state.you === "in" ? "in" : state.you === "away" ? "away" : "busy", YOU[state.you], this.youNow());
    this.set(
      "other",
      state.other ? "in" : "away",
      state.other ? "in the call" : "not here",
      state.other ? "In the call." : live ? "Nobody yet. Open this page in a second tab to be them." : "Not in the call.",
    );
    this.set(
      "signaling",
      state.you === "in" ? "in" : "away",
      "",
      state.you === "in" ? "Connected. It passes the messages of this call." : "Waiting. It connects when a call starts.",
    );
    const running = state.servers.filter((server) => server.up).length;
    this.set(
      "coordinator",
      state.coordinator ? "in" : "down",
      state.coordinator ? "" : "not answering",
      state.coordinator
        ? `Hears from ${running} of ${state.servers.length} audio servers.`
        : "Not answering. A call that is running goes on without it.",
    );
    this.set(
      "redis",
      "in",
      state.writes === null ? "" : state.writes === 1 ? "1 write" : `${state.writes} writes`,
      state.writes === null ? "Unknown." : `Written to ${state.writes === 1 ? "once" : `${state.writes} times`} since the coordinator started.`,
    );

    state.servers.forEach((server, index) => {
      const role = this.role(server);
      const part = this.part(server.id);
      const heard = server.up && server.silentMs !== null ? ` Last heard from ${Math.round(server.silentMs)} ms ago.` : "";
      this.set(part, role, this.words(server, role), this.words(server, role) + "." + heard);
      // A media server that is gone sends nothing more.
      if (!server.up) this.flow.silence(part);
      this.flow.setAudio(part, { look: this.look(server), out: false, onward: false, in: false, ...this.flowing.get(server.id) });

      // The coordinator's view of this media server, inside the coordinator.
      const ear = this.ears[index];
      if (!ear) return;
      const used = !server.up ? 1 : isLate(server) ? Math.min(1, server.silentMs! / state.limitMs) : 0;
      // Without an answer from the coordinator nobody knows what it hears.
      ear.style.setProperty("--used", String(state.coordinator ? used : 0));
    });

    // The button that stops a media server sits on the one carrying the call.
    const carrying = state.you === "in" && state.primary !== null ? this.parts.get(this.part(state.primary)) : undefined;
    const place = carrying?.querySelector("dt");
    if (place && this.kill.parentElement !== place) {
      // Moving a button drops the keyboard focus, so it is given back.
      const focused = document.activeElement === this.kill;
      place.append(this.kill);
      if (focused) this.kill.focus({ preventScroll: true });
    }
    this.kill.hidden = !carrying;

    if (this.opened) this.fill(this.opened);
    this.caption.textContent = this.now();
  }

  // What is going on, in one line for somebody who sees the picture for the
  // first time.
  private now(): string {
    const { you, other, coordinator, servers, primary, standby, standbyReady, playing } = this.state;
    if (you === "asking") return "Waiting for you to allow the microphone.";
    if (you === "connecting") return "Connecting you.";
    if (you === "away") {
      if (!coordinator || servers.length === 0) return "";
      return `No call yet. ${servers.filter((server) => server.up).length} of ${servers.length} audio servers are running.`;
    }
    if (!other) return "You are alone in this room.";
    if (playing === null || !this.flowing.get(playing)?.in) return "Silence. No audio gets through.";
    if (playing !== primary) return `${playing} took over. No audio came from ${primary}.`;
    if (standby === null) return `${playing} carries the call. No server stands by.`;
    return standbyReady
      ? `${playing} carries the call. ${standby} has the same audio, ready to take over.`
      : `${playing} carries the call. ${standby} is getting ready to stand by.`;
  }

  // Whether audio is moving on the connection to one media server.
  audio(server: string, flowing: { out: boolean; onward: boolean; in: boolean }): void {
    this.flowing.set(server, flowing);
    const known = this.state.servers.find((candidate) => candidate.id === server);
    if (known) this.flow.setAudio(this.part(server), { look: this.look(known), ...flowing });
    this.caption.textContent = this.now();
  }

  // The coordinator got a heartbeat from this media server.
  heartbeat(server: string): void {
    this.flow.heartbeat(this.part(server));
    const ear = this.ears[this.state.servers.findIndex((candidate) => candidate.id === server)];
    if (!ear) return;
    // Starts the short flash again.
    ear.classList.remove("beat");
    void ear.offsetWidth;
    ear.classList.add("beat");
  }

  // A message between a person and the coordinator, by way of signaling.
  // One that comes down is only known once it has arrived.
  message(who: "you" | "other", direction: "up" | "down"): void {
    if (direction === "up") this.flow.message(who, "coordinator", false);
    else this.flow.message("coordinator", who, true);
  }

  // The coordinator wrote something to Redis.
  wrote(): void {
    this.flow.message("coordinator", "redis", false);
  }

  // ---- The list of what happened ---------------------------------------------

  // Starts a new list.
  story(): void {
    this.entries = [];
    this.zero = null;
    this.gapOn = null;
    this.gapLabel.hidden = true;
    this.said.replaceChildren();
    this.list();
  }

  // `at` puts it in its place in the list. Without `label` the list shows
  // how long after the last audio it happened. `rough` is for something the
  // page only saw when it next asked, so its time is not exact.
  happened(text: string, at: number | null = null, label: string | null = null, rough = false): void {
    this.entries.push({ text, at, label, rough });
    this.list();
    // A screen reader is told each step once. The list itself is written
    // again with every step.
    const line = document.createElement("p");
    line.textContent = label ? `${text}, ${label}` : text;
    this.said.append(line);
  }

  // Times in the list are counted from this moment: the last audio before
  // the silence.
  countFrom(at: number): void {
    this.zero = at;
    this.list();
  }

  // The length of the silence, written on the line the audio came back on.
  gap(server: string, ms: number): void {
    this.gapOn = this.part(server);
    this.gapLabel.querySelector("b")!.textContent = `${ms} ms`;
    this.gapLabel.hidden = false;
    this.placeGap();
  }

  private placeGap(): void {
    if (this.gapOn === null) return;
    // On the line itself. On a phone that line is too short to carry a
    // label, so it stands right under the media servers.
    const you = this.flow.box("you");
    const place =
      this.flow.narrow && you
        ? { x: this.root.clientWidth / 2, y: you.y + you.height + 38 }
        : this.flow.incomingMiddle(this.gapOn);
    if (!place) return;
    // Never over the edge of the picture.
    const half = this.gapLabel.offsetWidth / 2 + 4;
    const x = Math.max(half, Math.min(this.root.clientWidth - half, place.x));
    this.gapLabel.style.left = `${x}px`;
    this.gapLabel.style.top = `${place.y}px`;
  }

  private list(): void {
    // In the order it happened. Sorting keeps two things in the same
    // millisecond in the order they were reported.
    const when = (entry: Entry): number => (entry.at === null ? -Infinity : Math.round(entry.at - (this.zero ?? 0)));
    // `|| 0`: two things without a time subtract to NaN.
    const ordered = [...this.entries].sort((a, b) => when(a) - when(b) || 0);

    this.events.replaceChildren(
      ...ordered.map((entry) => {
        const item = document.createElement("li");
        const what = document.createElement("span");
        what.textContent = entry.text;
        const time = document.createElement("b");
        time.textContent = entry.label ?? (entry.at === null || this.zero === null ? "" : since(entry.at - this.zero, entry.rough));
        item.append(what, time);
        return item;
      }),
    );
    this.events.hidden = this.entries.length === 0;
  }

  // ---- The parts ---------------------------------------------------------------

  // The part of the picture that stands for a media server.
  private part(server: string): string {
    return this.partOf.get(server) ?? server;
  }

  private role(server: ServerState): string {
    const state = this.state;
    if (!server.up) return "down";
    // Silent: its heartbeat is late, or this page gave up listening to it.
    const left = server.id === state.primary && state.playing !== null && state.playing !== server.id;
    if (isLate(server) || left) return "silent";
    if (server.id === state.primary) return "carrying";
    if (server.id === state.standby) return "standby";
    return "idle";
  }

  private words(server: ServerState, role: string): string {
    const call = this.state.mode === "live" ? "your call" : "the call";
    switch (role) {
      case "down":
        return "Gone";
      case "silent":
        return isLate(server) ? "Not answering" : "No audio from it";
      case "carrying":
        return `Carrying ${call}`;
      case "standby":
        return this.state.standbyReady ? `Standing by for ${call}` : `Connecting to ${call}`;
      default:
        if (server.calls === 0) return "Running, no calls";
        return server.calls === 1 ? "Running, 1 call" : `Running, ${server.calls} calls`;
    }
  }

  private look(server: ServerState): AudioLook {
    const state = this.state;
    if (state.you !== "in") return "possible";
    if (!server.up) return "none";
    if (server.id === state.playing) return "played";
    if (server.id === state.primary || server.id === state.standby) return "standby";
    return "possible";
  }

  private youNow(): string {
    const state = this.state;
    if (state.you !== "in") return YOU_NOW[state.you];
    return state.playing === null || !state.other ? "In the call. Nothing to hear yet." : `In the call. Hearing the audio from ${state.playing}.`;
  }

  private set(partName: string, look: string, words: string, nowLine: string): void {
    const part = this.parts.get(partName);
    if (!part) return;
    part.dataset.look = look;
    part.querySelector(".part-state")!.textContent = words;
    this.nowLines.set(partName, nowLine);
  }

  private open(part: HTMLElement, pin: boolean): void {
    if (this.pinned && !pin) return;
    this.unmark();
    this.opened = part;
    this.pinned = pin;
    const button = part.querySelector(".part-open")!;
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-describedby", "card-does card-made");
    this.fill(part);
    // The card has a fixed place under the picture, where it covers nothing.
    this.card.hidden = false;
  }

  private close(force: boolean): void {
    if (this.pinned && !force) return;
    this.unmark();
    this.opened = null;
    this.pinned = false;
    this.card.hidden = true;
  }

  private unmark(): void {
    const button = this.opened?.querySelector(".part-open");
    button?.setAttribute("aria-expanded", "false");
    button?.removeAttribute("aria-describedby");
  }

  // What a part does and what it is written in are on the part itself, in
  // the HTML. Only its state right now comes from here.
  private fill(part: HTMLElement): void {
    this.card.querySelector(".card-name")!.textContent = part.querySelector<HTMLElement>(".part-open")!.innerText.replace(/\s+/g, " ");
    this.card.querySelector(".card-does")!.textContent = part.dataset.does ?? "";
    this.card.querySelector(".card-made")!.textContent = part.dataset.made ?? "";
    this.card.querySelector(".card-live")!.textContent = this.nowLines.get(part.dataset.part!) ?? "";
  }
}

function isLate(server: ServerState): boolean {
  return server.up && server.silentMs !== null && server.silentMs > LATE_MS;
}

function since(ms: number, rough: boolean): string {
  const rounded = Math.round(ms);
  if (rounded === 0) return "0 ms";
  const sign = rounded > 0 ? "+" : "\u2212";
  const size = Math.abs(rounded);
  if (rough) return `about ${sign}${(size / 1000).toFixed(1)} s`;
  return size < 2000 ? `${sign}${size} ms` : `${sign}${(size / 1000).toFixed(1)} s`;
}

const YOU: Record<SceneState["you"], string> = {
  away: "not in a call",
  asking: "microphone?",
  connecting: "connecting",
  in: "in the call",
};

const YOU_NOW: Record<SceneState["you"], string> = {
  away: "Not in a call.",
  asking: "Waiting for you to allow the microphone.",
  connecting: "Connecting.",
  in: "In the call.",
};
