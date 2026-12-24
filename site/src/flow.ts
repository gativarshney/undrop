// The moving layer of the picture: the lines between the parts, the audio
// on them, and the short pulses for heartbeats and messages. The parts
// themselves are ordinary page elements. This file only reads where they
// are, so the layout can change in CSS without touching it.
//
// Nothing here decides what happens. It draws what it is told.

import { PACKET_MS } from "./loudness.js";

// How the audio lines to one media server look.
//   "possible"  the call could go this way, but does not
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

// How far audio moves on screen in one millisecond. One audio packet is
// 20 ms long, so the bars of the audio are 9 pixels apart.
const PIXELS_PER_MS = 0.45;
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
  private barLength = 14;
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
    for (const name of ["line", "voice", "beat", "message", "part"]) {
      this.colours[name] = style.getPropertyValue(`--${name}`).trim();
    }
    this.rail = parseFloat(style.getPropertyValue("--rail")) || 15;
    this.barLength = this.narrow ? 9 : 14;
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
      if (!this.calm.matches && (flowing || this.pulses.length > 0)) this.redraw();
    });
  }

  private draw(): void {
    const pen = this.under;
    pen.clearRect(0, 0, this.width, this.height);
    pen.lineCap = "round";

    // The quiet lines: who talks to whom about the call.
    pen.strokeStyle = this.colours.line!;
    pen.lineWidth = 1;
    pen.setLineDash([2, 5]);
    trace(pen, this.route("you", "coordinator"));
    trace(pen, this.route("other", "coordinator"));
    trace(pen, this.route("coordinator", "redis"));
    pen.setLineDash([]);

    const now = this.clock();
    for (const server of this.servers) this.drawAudio(server, now);

    // Above the parts: the line the heartbeats take, with a small mark
    // where each media server is joined to it, and everything that travels.
    const top = this.over;
    top.clearRect(0, 0, this.width, this.height);
    top.lineCap = "round";
    top.strokeStyle = this.colours.line!;
    top.lineWidth = 1;
    top.setLineDash([2, 5]);
    trace(top, this.route(this.servers.at(-1) ?? "", "coordinator"));
    top.setLineDash([]);
    for (const server of this.servers) {
      const start = this.route(server, "coordinator")?.[0];
      if (!start) continue;
      top.fillStyle = this.colours.part!;
      top.beginPath();
      top.arc(start.x, start.y, 3, 0, Math.PI * 2);
      top.fill();
      top.stroke();
    }

    const real = performance.now();
    this.pulses = this.pulses.filter((pulse) => this.drawPulse(pulse, real));
  }

  // The two audio lines of one media server, and the audio on them.
  private drawAudio(server: string, now: number): void {
    const path = this.audio.get(server);
    const toServer = this.audioLine("you", server);
    const toOther = this.audioLine(server, "other");
    if (!path || path.look === "none" || !toServer || !toOther) return;

    const pen = this.under;
    const played = path.look === "played";
    pen.strokeStyle = path.look === "possible" ? this.colours.line! : this.colours.voice!;
    pen.lineWidth = played ? 1.5 : 1;
    pen.setLineDash(path.look === "possible" ? [1, 7] : played ? [] : [5, 5]);
    pen.globalAlpha = path.look === "possible" ? 1 : played ? 0.55 : 0.4;
    trace(pen, toServer);
    trace(pen, toOther);
    pen.setLineDash([]);
    pen.globalAlpha = played ? 1 : 0.45;

    if (path.look !== "possible") {
      // Your audio: out to the media server, then on to the other person.
      if (path.out) this.bars(toServer[0], toServer[1], 0, this.mine, now);
      if (path.onward) this.bars(toOther[0], toOther[1], length(toServer), this.mine, now);
      // Their audio: in to the media server, then on to you.
      if (path.in) {
        this.bars(toOther[1], toOther[0], 0, this.theirs, now);
        this.bars(toServer[1], toServer[0], length(toOther), this.theirs, now);
      }
    }
    pen.globalAlpha = 1;
  }

  // Audio travelling from `from` to `to`: one bar for every 20 ms, the length
  // of one packet, as tall as the audio was loud then. The bars follow the
  // clock, they are not counted packets. `before` is how far the audio had already
  // travelled when it reached `from`.
  private bars(from: Point, to: Point, before: number, level: (at: number) => number, now: number): void {
    const long = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    const along = { x: (to.x - from.x) / long, y: (to.y - from.y) / long };
    // To the left of the direction of travel. The two directions keep to
    // their own side of the line, like traffic on a road.
    const side = { x: along.y, y: -along.x };
    // Without motion the bars stand still, as if time had stopped.
    const time = this.calm.matches ? 0 : now;
    const newest = Math.floor(time / PACKET_MS) * PACKET_MS;

    const pen = this.under;
    pen.strokeStyle = this.colours.voice!;
    pen.lineWidth = 1.5;
    pen.beginPath();
    for (let sentAt = newest; ; sentAt -= PACKET_MS) {
      const travelled = (time - sentAt) * PIXELS_PER_MS - before;
      if (travelled > long) break;
      if (travelled < 0) continue;
      const x = from.x + along.x * travelled;
      const y = from.y + along.y * travelled;
      const tall = 2 + level(sentAt) * this.barLength;
      pen.moveTo(x + side.x * 3, y + side.y * 3);
      pen.lineTo(x + side.x * (3 + tall), y + side.y * (3 + tall));
    }
    pen.stroke();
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
    // has arrived. A heartbeat is a short streak.
    const tail = message ? long : 30;
    const strength = message && arrivedFor > 0 ? 1 - arrivedFor / LINGER_MS : 1;
    const pen = this.over;
    pen.strokeStyle = pen.fillStyle = message ? this.colours.message! : this.colours.beat!;
    pen.lineWidth = message ? 1.5 : 2;

    const step = 5;
    for (let at = Math.max(0, head - tail); at < head; at += step) {
      const from = pointAt(route, at);
      const to = pointAt(route, Math.min(head, at + step));
      if (!from || !to) break;
      // Brightest at the head.
      pen.globalAlpha = strength * (0.1 + 0.75 * (1 - (head - at) / tail));
      pen.beginPath();
      pen.moveTo(from.x, from.y);
      pen.lineTo(to.x, to.y);
      pen.stroke();
    }
    const tip = pointAt(route, head);
    if (tip) {
      pen.globalAlpha = strength;
      pen.beginPath();
      pen.arc(tip.x, tip.y, message ? 3 : 2.5, 0, Math.PI * 2);
      pen.fill();
    }
    pen.globalAlpha = 1;
    return true;
  }

  // The straight audio line between a person and a media server.
  private audioLine(from: string, to: string): [Point, Point] | null {
    const a = this.boxes.get(from);
    const b = this.boxes.get(to);
    if (!a || !b) return null;
    const start = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
    const end = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    return [edge(a, start, end), edge(b, end, start)];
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
      const start = { x: middle(a), y: a.y + a.height / 2 };
      const end = { x: middle(b), y: b.y + b.height / 2 };
      return [edge(a, start, end), edge(b, end, start)];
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

// Where the straight line from `inside` towards `target` leaves the box,
// a few pixels out so that lines do not touch the parts.
function edge(box: DOMRect, inside: Point, target: Point): Point {
  const dx = target.x - inside.x;
  const dy = target.y - inside.y;
  const gap = 6;
  const toSide = dx === 0 ? Infinity : (box.width / 2 + gap) / Math.abs(dx);
  const toTop = dy === 0 ? Infinity : (box.height / 2 + gap) / Math.abs(dy);
  const share = Math.min(toSide, toTop, 1);
  return { x: inside.x + dx * share, y: inside.y + dy * share };
}
