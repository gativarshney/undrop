// The moving layer of the picture: the cords between the parts, the audio
// in them, and the short pulses for heartbeats and messages. The parts
// themselves are ordinary page elements. This file only reads where they
// are, so the layout can change in CSS without touching it.
//
// Nothing here decides what happens. It draws what it is told.

import { PACKET_MS } from "./loudness.js";

// How the two cords of one media server look.
//   "none"      it is gone: the cords have dropped out of it
//   "possible"  the call could go this way, but nothing is plugged in
//   "standby"   audio flows here too, ready to be used
//   "played"    this is the audio that is heard
export type AudioLook = "none" | "possible" | "standby" | "played";

export interface AudioPath {
  look: AudioLook;
  // Your audio is going out to this media server.
  out: boolean;
  // The media server is passing it on to the other person.
  onward: boolean;
  // The other person's audio is coming in from this media server.
  in: boolean;
}

export interface Point {
  x: number;
  y: number;
}

// Something short that went from one part to another: a heartbeat or a
// message. Both take about a millisecond in the real system. A pulse is
// only there so that the eye can see that it happened, and which way.
interface Pulse {
  from: string;
  to: string;
  startedAt: number;
  kind: "heartbeat" | "message";
}

// How far audio moves on screen in one millisecond.
const PIXELS_PER_MS = 0.2;
// The outline of a cord is a chain of points this many pixels apart.
const STEP = 2;
// How long a cord takes to fall when its media server is gone.
const FALL_MS = 420;
// How long a pulse takes to cross the picture, whatever the distance.
const SWEEP_MS = 170;
// How long the trail of a message stays after it arrived.
const LINGER_MS = 420;

export class Flow {
  // The clock the audio moves by, in milliseconds. The simulation swaps in
  // a slower one, and with it the audio runs in slow motion.
  clock: () => number = () => performance.now();
  // How loud each person was at a given time, from 0 to 1.
  mine: (at: number) => number = () => 0.3;
  theirs: (at: number) => number = () => 0.3;
  // Called after the parts were measured again.
  onMeasured: () => void = () => {};

  // Two layers. The lines and the audio are drawn under the parts. The
  // line the heartbeats take runs over the media servers, so it is drawn
  // above them, together with everything that travels.
  private readonly under: CanvasRenderingContext2D;
  private readonly over: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;
  private readonly boxes = new Map<string, DOMRect>();
  private servers: string[] = [];
  private readonly audio = new Map<string, AudioPath>();
  private pulses: Pulse[] = [];
  private colours: Record<string, string> = {};
  // How far inside a media server's left edge the heartbeat line runs.
  private rail = 15;
  // Half the thickness of a cord: when it is quiet, and what loud audio adds.
  private thin = 5;
  private swell = 32;
  // media server -> when its cords fell out
  private readonly fellAt = new Map<string, number>();
  private readonly calm = matchMedia("(prefers-reduced-motion: reduce)");
  private scheduled = false;
  // Whether any of the picture is on screen. Nothing is drawn while it is not.
  private seen = true;

  constructor(
    private readonly root: HTMLElement,
    private readonly lines: HTMLCanvasElement,
    private readonly traffic: HTMLCanvasElement,
  ) {
    this.under = lines.getContext("2d")!;
    this.over = traffic.getContext("2d")!;
    new ResizeObserver(() => this.measure()).observe(root);
    new IntersectionObserver((entries) => {
      this.seen = entries.at(-1)!.isIntersecting;
      this.redraw();
    }).observe(root);
    document.addEventListener("visibilitychange", () => this.redraw());
    this.calm.addEventListener("change", () => this.redraw());
    void document.fonts.ready.then(() => this.measure());
    this.measure();
  }

  // Whether the picture is as narrow as a phone.
  get narrow(): boolean {
    return this.width < 600;
  }

  // The parts that stand for the media servers, from top to bottom.
  setServers(parts: string[]): void {
    this.servers = parts;
    this.redraw();
  }

  setAudio(server: string, path: AudioPath): void {
    const before = this.audio.get(server)?.look;
    if (path.look !== "none") this.fellAt.delete(server);
    // Only a cord that was plugged in can fall out.
    else if (before === "played" || before === "standby") this.fellAt.set(server, performance.now());
    this.audio.set(server, path);
    this.redraw();
  }

  // A heartbeat went from this media server to the coordinator.
  heartbeat(server: string): void {
    this.add({ from: server, to: "coordinator", startedAt: performance.now(), kind: "heartbeat" });
  }

  // A message went from one part to another. `arrived` says that it is
  // already there: the page only learns of a message for it when it comes
  // in. Its trail is then drawn at once, and nothing that the message
  // causes can be seen before the message itself.
  message(from: string, to: string, arrived: boolean): void {
    this.add({ from, to, startedAt: performance.now() - (arrived ? SWEEP_MS : 0), kind: "message" });
  }

  // Nothing more comes from this part. What was on its way is dropped.
  silence(part: string): void {
    this.pulses = this.pulses.filter((pulse) => pulse.from !== part);
  }

  // The middle of the line on which the other person's audio comes in from
  // a media server.
  incomingMiddle(server: string): Point | null {
    const line = this.audioLine("you", server);
    return line ? { x: (line[0].x + line[1].x) / 2, y: (line[0].y + line[1].y) / 2 } : null;
  }

  // Where a part is, measured from the corner of the picture.
  box(part: string): DOMRect | null {
    return this.boxes.get(part) ?? null;
  }

  private add(pulse: Pulse): void {
    // With motion switched off nothing travels. The lines and the labels
    // still say what state everything is in.
    if (this.calm.matches || !this.seen || document.visibilityState !== "visible") return;
    this.pulses.push(pulse);
    this.redraw();
  }

  // Reads the size of the picture and where each part is.
  private measure(): void {
    const frame = this.root.getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    this.width = frame.width;
    this.height = frame.height;
    for (const canvas of [this.lines, this.traffic]) {
      canvas.width = Math.round(frame.width * scale);
      canvas.height = Math.round(frame.height * scale);
    }
    this.under.setTransform(scale, 0, 0, scale, 0, 0);
    this.over.setTransform(scale, 0, 0, scale, 0, 0);

    this.boxes.clear();
    for (const part of this.root.querySelectorAll<HTMLElement>("[data-part]")) {
      const box = part.getBoundingClientRect();
      this.boxes.set(part.dataset.part!, new DOMRect(box.x - frame.x, box.y - frame.y, box.width, box.height));
    }
    const style = getComputedStyle(this.root);
    for (const name of ["ink", "ground", "plate"]) {
      this.colours[name] = style.getPropertyValue(`--${name}`).trim();
    }
    this.rail = parseFloat(style.getPropertyValue("--rail")) || 15;
    this.thin = this.narrow ? 4 : 5;
    this.swell = this.narrow ? 24 : 32;
    this.redraw();
    this.onMeasured();
  }

  private redraw(): void {
    if (this.scheduled || !this.seen || document.visibilityState !== "visible") return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.draw();
      // Keep going for as long as something is moving.
      const flowing = [...this.audio.values()].some((path) => path.look !== "possible" && (path.out || path.in));
      const falling = [...this.fellAt.values()].some((at) => performance.now() - at < FALL_MS);
      if (!this.calm.matches && (flowing || falling || this.pulses.length > 0)) this.redraw();
    });
  }

  private draw(): void {
    const pen = this.under;
    pen.clearRect(0, 0, this.width, this.height);
    pen.lineCap = "round";
    pen.lineJoin = "round";

    // The thin lines: who talks to whom about the call. The one the
    // heartbeats take passes behind the media servers.
    pen.strokeStyle = this.colours.ink!;
    pen.lineWidth = 2;
    trace(pen, this.route("you", "coordinator"));
    trace(pen, this.route("other", "coordinator"));
    trace(pen, this.route("coordinator", "redis"));
    trace(pen, this.route(this.servers.at(-1) ?? "", "coordinator"));

    const top = this.over;
    top.clearRect(0, 0, this.width, this.height);
    top.lineCap = "round";

    const now = this.clock();
    for (const server of this.servers) this.drawAudio(server, now);

    const real = performance.now();
    this.pulses = this.pulses.filter((pulse) => this.drawPulse(pulse, real));
  }

  // The two cords of one media server, the audio in them, and the sockets
  // they go into.
  private drawAudio(server: string, now: number): void {
    const path = this.audio.get(server);
    const left = this.audioLine("you", server);
    const right = this.audioLine(server, "other");
    if (!path || !left || !right) return;

    const plugged = path.look === "played" || path.look === "standby";
    if (plugged) {
      const played = path.look === "played";
      const first = length(left);
      const second = length(right);
      // Your audio travels to the right and shapes the upper edge. Theirs
      // travels to the left and shapes the lower one.
      this.cord(left, played, now, path.out ? 0 : null, path.in ? second : null);
      this.cord(right, played, now, path.onward ? first : null, path.in ? 0 : null);
    } else if (this.fellAt.has(server)) {
      this.fallen(left[0], left[1], this.fellAt.get(server)!);
      this.fallen(right[1], right[0], this.fellAt.get(server)!);
    }
    for (const [index, end] of [left[0], left[1], right[0], right[1]].entries()) {
      // A cord that fell out still hangs from the person.
      const person = index === 0 || index === 3;
      this.socket(end, plugged || (person && this.fellAt.has(server)));
    }
  }

  // One cord. Its thickness at each point is how loud the audio was that is
  // passing there. `mine` and `theirs` say how far that audio had already
  // travelled when it entered this cord. Null: none is moving that way.
  private cord(line: [Point, Point], solid: boolean, now: number, mine: number | null, theirs: number | null): void {
    const [from, to] = line;
    const long = length(line);
    // Without motion the shape stands still, as if time had stopped.
    const time = this.calm.matches ? 0 : now;
    const upper = (at: number): number =>
      this.thin + (mine === null ? 0 : this.swell * smooth(this.mine, time - (mine + at) / PIXELS_PER_MS)) * taper(at, long);
    const lower = (at: number): number =>
      this.thin + (theirs === null ? 0 : this.swell * smooth(this.theirs, time - (theirs + long - at) / PIXELS_PER_MS)) * taper(at, long);

    const pen = this.under;
    pen.beginPath();
    pen.moveTo(from.x, from.y - this.thin);
    for (let at = STEP; at < long; at += STEP) pen.lineTo(from.x + at, from.y - upper(at));
    pen.lineTo(to.x, to.y - this.thin);
    pen.lineTo(to.x, to.y + this.thin);
    for (let at = long - STEP; at > 0; at -= STEP) pen.lineTo(from.x + at, from.y + lower(at));
    pen.lineTo(from.x, from.y + this.thin);
    pen.closePath();
    // The audio that is heard fills its cord. The standby's is hollow.
    pen.fillStyle = solid ? this.colours.ink! : this.colours.plate!;
    pen.fill();
    pen.strokeStyle = this.colours.ink!;
    pen.lineWidth = 2;
    pen.stroke();
  }

  // A cord whose media server is gone: it hangs from the person, and the
  // plug at its end is out of the socket.
  private fallen(from: Point, socket: Point, at: number): void {
    const done = this.calm.matches ? 1 : Math.min(1, (performance.now() - at) / FALL_MS);
    const away = Math.sign(socket.x - from.x);
    const reach = Math.min(64, Math.abs(socket.x - from.x) * 0.45);
    // It lets go slowly and then falls faster, as things do.
    const share = done * done;
    const end = {
      x: socket.x + (from.x + away * reach - socket.x) * share,
      y: socket.y + 34 * share,
    };
    const pen = this.under;
    pen.strokeStyle = this.colours.ink!;
    pen.lineWidth = this.thin * 2;
    pen.beginPath();
    pen.moveTo(from.x, from.y);
    pen.quadraticCurveTo(from.x + (end.x - from.x) * 0.85, from.y, end.x, end.y);
    pen.stroke();
    // The bare metal tip.
    pen.lineWidth = 3;
    pen.beginPath();
    pen.moveTo(end.x, end.y);
    pen.lineTo(end.x + away * 4, end.y + 15);
    pen.stroke();
  }

  private socket(at: Point, plugged: boolean): void {
    const pen = this.over;
    pen.fillStyle = plugged ? this.colours.ink! : this.colours.plate!;
    pen.strokeStyle = this.colours.ink!;
    pen.lineWidth = 2;
    pen.beginPath();
    pen.arc(at.x, at.y, this.thin + 4, 0, Math.PI * 2);
    pen.fill();
    pen.stroke();
    if (!plugged) return;
    pen.fillStyle = this.colours.ground!;
    pen.beginPath();
    pen.arc(at.x, at.y, 3, 0, Math.PI * 2);
    pen.fill();
  }

  // Returns false once the pulse is over.
  private drawPulse(pulse: Pulse, now: number): boolean {
    const route = this.route(pulse.from, pulse.to);
    if (!route) return false;
    const long = lengthOf(route);
    const since = now - pulse.startedAt;
    const head = Math.min(1, since / SWEEP_MS) * long;
    const arrivedFor = since - SWEEP_MS;
    const message = pulse.kind === "message";
    if (arrivedFor > (message ? LINGER_MS : 0)) return false;

    // A message leaves a trail along its whole way, which fades once it
    // has arrived. A heartbeat is only a dot.
    const strength = message && arrivedFor > 0 ? 1 - arrivedFor / LINGER_MS : 1;
    const pen = this.over;
    pen.globalAlpha = strength;
    if (message) {
      pen.strokeStyle = this.colours.ink!;
      pen.lineWidth = 6;
      const passed = route.filter((_, index) => lengthOf(route.slice(0, index + 1)) < head);
      const tip = pointAt(route, head);
      trace(pen, tip ? [...passed, tip] : passed);
    }
    const tip = pointAt(route, head);
    if (tip) {
      // White with a black rim, so that it is seen on every ground.
      pen.fillStyle = this.colours.plate!;
      pen.strokeStyle = this.colours.ink!;
      pen.lineWidth = 2.5;
      pen.beginPath();
      pen.arc(tip.x, tip.y, message ? 7 : 5.5, 0, Math.PI * 2);
      pen.fill();
      pen.stroke();
    }
    pen.globalAlpha = 1;
    return true;
  }

  // The straight way between a person and a media server, from left to
  // right. A person is as tall as all the servers together, so every line
  // runs level.
  private audioLine(from: string, to: string): [Point, Point] | null {
    const a = this.boxes.get(from);
    const b = this.boxes.get(to);
    if (!a || !b) return null;
    const server = from === "you" ? b : a;
    const y = server.y + server.height / 2;
    return [
      { x: a.x + a.width, y },
      { x: b.x, y },
    ];
  }

  // The way from one part to another for everything that is not audio.
  //
  // The two people reach the coordinator through signaling, which is drawn
  // as a long bar across the top: up into the bar, along it, and down.
  // The media servers stand in a column under the coordinator and share
  // one line up to it, which runs along their left side.
  private route(from: string, to: string): Point[] | null {
    const a = this.boxes.get(from);
    const b = this.boxes.get(to);
    const bar = this.boxes.get("signaling");
    if (!a || !b || !bar) return null;
    const middle = (box: DOMRect): number => box.x + box.width / 2;

    if (to === "coordinator" && (from === "you" || from === "other")) {
      const height = bar.y + bar.height / 2;
      return [
        { x: middle(a), y: a.y },
        { x: middle(a), y: height },
        { x: middle(b), y: height },
        { x: middle(b), y: b.y },
      ];
    }
    if (from === "coordinator" && (to === "you" || to === "other")) return this.route(to, from)!.reverse();
    if (from === "coordinator" && to === "redis") {
      const height = a.y + a.height / 2;
      return [
        { x: a.x + a.width, y: height },
        { x: b.x, y: height },
      ];
    }
    if (to === "coordinator") {
      return [
        { x: a.x + this.rail, y: a.y + a.height / 2 },
        { x: a.x + this.rail, y: b.y + b.height },
      ];
    }
    return null;
  }
}

function trace(pen: CanvasRenderingContext2D, route: Point[] | null): void {
  if (!route) return;
  pen.beginPath();
  route.forEach((point, index) => (index === 0 ? pen.moveTo(point.x, point.y) : pen.lineTo(point.x, point.y)));
  pen.stroke();
}

function length(line: [Point, Point]): number {
  return Math.hypot(line[1].x - line[0].x, line[1].y - line[0].y);
}

function lengthOf(route: Point[]): number {
  let long = 0;
  for (let index = 1; index < route.length; index++) {
    long += Math.hypot(route[index]!.x - route[index - 1]!.x, route[index]!.y - route[index - 1]!.y);
  }
  return long;
}

// The point `travelled` pixels along a route, or null beyond its end.
function pointAt(route: Point[], travelled: number): Point | null {
  if (travelled < 0) return route[0]!;
  for (let index = 1; index < route.length; index++) {
    const from = route[index - 1]!;
    const to = route[index]!;
    const long = Math.hypot(to.x - from.x, to.y - from.y);
    if (travelled <= long + 0.01) {
      const share = long === 0 ? 0 : Math.min(1, travelled / long);
      return { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share };
    }
    travelled -= long;
  }
  return null;
}

// A cord is thin at both ends, where it goes into a socket.
function taper(at: number, long: number): number {
  return Math.min(1, Math.min(at, long - at) / 18);
}

// Loudness is known once for every packet. Between two of them the cord
// goes evenly from one to the other, so that it has no steps.
function smooth(level: (at: number) => number, at: number): number {
  const share = (((at % PACKET_MS) + PACKET_MS) % PACKET_MS) / PACKET_MS;
  return level(at) * (1 - share) + level(at + PACKET_MS) * share;
}
