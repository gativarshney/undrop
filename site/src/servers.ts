// Shows the media servers as they really are, by asking the coordinator once
// a second. The picture is the same drawing the simulation uses, so the two
// faces of the page look alike, but here every state comes from the system.

interface SystemState {
  nodes: { id: string; up: boolean; rooms: number }[];
  // Present only when the question named a room that exists.
  // `standby` is the media server that holds a second, ready connection.
  room: { name: string; node: string; standby: string | null; people: number } | null;
  // What this system allows. 0 means no limit.
  limits?: { rooms: number; callSeconds: number };
}

const REFRESH_MS = 1000;

export class ServerMap {
  private readonly nodes: SVGElement[];
  private readonly lines: SVGElement[];

  constructor(
    figure: HTMLElement,
    private readonly list: HTMLElement,
    // Where the limits of this system are written, if it has any.
    private readonly limitsNote: HTMLElement,
    private readonly stateUrl: string,
    // The room this tab is in, or null.
    private readonly currentRoom: () => string | null,
  ) {
    this.nodes = [...figure.querySelectorAll<SVGElement>(".node")];
    this.lines = [...figure.querySelectorAll<SVGElement>(".line")];
  }

  start(): void {
    void this.refresh();
    window.setInterval(() => void this.refresh(), REFRESH_MS);
  }

  // Asks now instead of at the next tick. Used right after joining or leaving.
  async refresh(): Promise<void> {
    const room = this.currentRoom();
    try {
      const query = room === null ? "" : `?room=${encodeURIComponent(room)}`;
      const response = await fetch(this.stateUrl + query, { cache: "no-store" });
      if (!response.ok) throw new Error(`status ${response.status}`);
      this.draw((await response.json()) as SystemState);
    } catch {
      // The coordinator is not answering. Calls do not depend on it, so the
      // last picture stays and only this line changes.
      this.list.dataset.stale = "true";
    }
  }

  private draw(state: SystemState): void {
    delete this.list.dataset.stale;
    this.limitsNote.textContent = describeLimits(state.limits);
    const carrying = state.room?.node ?? null;
    const spare = state.room?.standby ?? null;

    state.nodes.forEach((node, index) => {
      // "standby" is the drawing's word for a server that is simply running.
      // "spare" is the one that stands by for this call.
      const shape = !node.up ? "down" : node.id === carrying ? "carrying" : node.id === spare ? "spare" : "standby";
      this.nodes[index]?.setAttribute("data-state", shape);
      this.lines[index]?.toggleAttribute("data-on", shape === "carrying");
      this.lines[index]?.toggleAttribute("data-spare", shape === "spare");
    });

    // The same facts as text, for anyone who cannot see the drawing.
    const rows = state.nodes.map((node) => {
      const row = document.createElement("div");
      row.dataset.node = node.id;
      const name = document.createElement("dt");
      name.textContent = node.id;
      const what = document.createElement("dd");
      what.textContent = describe(node, carrying, spare);
      row.append(name, what);
      return row;
    });
    this.list.replaceChildren(...rows);
  }
}

function describe(node: SystemState["nodes"][number], carrying: string | null, spare: string | null): string {
  if (!node.up) return "Stopped";
  if (node.id === carrying) return "Carrying your call";
  if (node.id === spare) return "Standing by for your call";
  if (node.rooms === 0) return "Running, no calls";
  return node.rooms === 1 ? "Running, 1 call" : `Running, ${node.rooms} calls`;
}

// A public system limits what a visitor can use up. The page says so before
// someone runs into it.
function describeLimits(limits: SystemState["limits"]): string {
  const parts: string[] = [];
  if (limits?.callSeconds) {
    const minutes = limits.callSeconds / 60;
    parts.push(`ends every call after ${Number.isInteger(minutes) ? `${minutes} minutes` : `${limits.callSeconds} seconds`}`);
  }
  if (limits?.rooms) parts.push(`carries at most ${limits.rooms} ${limits.rooms === 1 ? "call" : "calls"} at a time`);
  return parts.length === 0 ? "" : `This system ${parts.join(" and ")}.`;
}

// Copies the simulation's drawing into the live part of the page and labels
// its three servers 1, 2 and 3.
export function copyDrawing(from: HTMLElement, into: HTMLElement): void {
  const drawing = from.querySelector("svg")!.cloneNode(true) as SVGElement;
  drawing.removeAttribute("aria-labelledby");
  drawing.setAttribute(
    "aria-label",
    "The three media servers. The lit one carries your call. One with a bright ring stands by for it.",
  );
  drawing.querySelectorAll("title, desc").forEach((element) => element.remove());
  drawing.querySelectorAll(".letter").forEach((letter, index) => {
    letter.textContent = String(index + 1);
  });
  into.prepend(drawing);
  // Switches the drawing from its looping animation to showing given states.
  into.classList.add("is-interactive");
}
