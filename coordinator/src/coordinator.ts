import type { BrowserBound, ErrorCode, MediaRequest, PeerEvent, PeerRef } from "./protocol";
import type { Store } from "./store";

export const MAX_PEERS_PER_ROOM = 2;

// A media server is only crashed on request after it has run this long.
// Docker starts a crashed container again at once, but it waits longer and
// longer if the container keeps dying within ten seconds of its start. With
// this rest the crash switch can never push a media server into that.
export const CRASH_REST_MS = 12_000;

// Everything the coordinator knows about one running call. This object, as
// JSON, is exactly what is kept in Redis.
export interface Room {
  name: string;
  // The media server that carries the call.
  primary: string;
  // The peer IDs of the people in the room.
  peers: string[];
}

// The part of a media server connection that the decisions below need.
export interface NodeLink {
  readonly id: string;
  isUp(): boolean;
  // How long it has been connected, in milliseconds. 0 while it is not.
  upForMs(): number;
  // Does nothing while the media server is not connected.
  send(request: MediaRequest): void;
}

// Gives a message to a peer's browser, by way of signaling. With `final`,
// the peer is out of its room.
export type Deliver = (peer: string, message: BrowserBound, final?: boolean) => void;

// Decides which media server carries each call, and remembers it.
//
// Nothing in this class touches a socket. Everything it needs from the
// outside is handed to it, so its rules can be tested without a network.
//
// The methods are asynchronous because they write to the store. The caller
// runs them strictly one after another (see the queue in server.ts), so two
// of them never see the state half changed.
export class Coordinator {
  private readonly rooms = new Map<string, Room>();
  // peer ID -> name of the room it is in
  private readonly roomOfPeer = new Map<string, string>();

  constructor(
    private readonly store: Store,
    // In the order they are tried when several are equally busy.
    private readonly nodes: ReadonlyMap<string, NodeLink>,
    private readonly deliver: Deliver,
  ) {}

  // Reads back the calls that were running before this process started.
  async load(): Promise<number> {
    for (const room of await this.store.loadRooms()) this.remember(room);
    return this.rooms.size;
  }

  // ---- Requests from browsers, by way of signaling ----------------------------

  async join(roomName: string, peer: string): Promise<void> {
    const existing = this.rooms.get(roomName);
    if (existing && existing.peers.length >= MAX_PEERS_PER_ROOM) {
      this.turnAway(peer, "room-full", `Room "${roomName}" already has two people. Try another room name.`);
      return;
    }

    // The second person goes where the first one is. A new room goes to the
    // media server with the fewest calls.
    const primary = existing?.primary ?? this.pickNode();
    const node = primary === null ? undefined : this.nodes.get(primary);
    if (!node?.isUp()) {
      this.turnAway(peer, "unavailable", "No media server is running right now. Try again in a moment.");
      return;
    }

    // Written down first, acted on second. A call that exists but is not in
    // the store would be lost by a restart of the coordinator.
    const room: Room = { name: roomName, primary: node.id, peers: [...(existing?.peers ?? []), peer] };
    if (!(await this.persist(room))) {
      this.turnAway(peer, "unavailable", "The call could not be recorded. Try again in a moment.");
      return;
    }
    this.remember(room);
    console.log(`room=${roomName} peer=${peer} joined on ${node.id} (${room.peers.length} in room)`);

    this.deliver(peer, {
      type: "joined",
      room: roomName,
      peerId: peer,
      node: node.id,
      others: room.peers.length - 1,
    });
    for (const other of existing?.peers ?? []) this.deliver(other, { type: "peer-joined" });

    // The media server answers with an offer for this peer.
    node.send({ type: "join", room: roomName, peer });
  }

  // Takes a peer out of its room. With `problem`, the peer did not ask for
  // this, and its browser is told why.
  async leave(peer: string, problem?: { code: ErrorCode; message: string }): Promise<void> {
    const room = this.roomOf(peer);
    if (!room) return;

    const others = room.peers.filter((other) => other !== peer);
    const next: Room = { ...room, peers: others };
    this.roomOfPeer.delete(peer);
    if (others.length > 0) this.rooms.set(room.name, next);
    else this.rooms.delete(room.name);

    // The peer is gone whether or not the store can be reached. If this
    // write fails, the store is corrected the next time signaling or the
    // media server reports who is really there.
    await this.persist(next);
    console.log(`room=${room.name} peer=${peer} left (${others.length} in room)`);

    this.nodes.get(room.primary)?.send({ type: "leave", room: room.name, peer });
    if (problem) this.deliver(peer, { type: "error", ...problem }, true);
    for (const other of others) this.deliver(other, { type: "peer-left" });
  }

  answer(peer: string, node: string, sdp: string): void {
    const room = this.roomOn(peer, node);
    if (room) this.nodes.get(node)?.send({ type: "answer", room: room.name, peer, sdp });
  }

  candidate(peer: string, node: string, candidate: string, mid: string): void {
    const room = this.roomOn(peer, node);
    if (room) this.nodes.get(node)?.send({ type: "candidate", room: room.name, peer, candidate, mid });
  }

  // Signaling connected and said which peers it still has a browser for.
  // After a restart of either side this brings the two back in step.
  async signalingHello(reported: PeerRef[]): Promise<void> {
    const present = new Set(reported.map((entry) => entry.peer));

    // Their browser went away while we could not be told.
    for (const peer of [...this.roomOfPeer.keys()]) {
      if (!present.has(peer)) await this.leave(peer);
    }
    // Signaling thinks they are in a call that we know nothing about.
    for (const { peer } of reported) {
      if (!this.roomOfPeer.has(peer)) {
        this.turnAway(peer, "unavailable", "The call was lost while the system restarted. Join again.");
      }
    }
  }

  // ---- News from media servers -------------------------------------------------

  // A media server connected and listed the peers it holds.
  async nodeHello(nodeId: string, reported: PeerRef[]): Promise<void> {
    const node = this.nodes.get(nodeId);
    if (!node) return;

    // It holds a peer we did not place there, or that has left since.
    for (const { room, peer } of reported) {
      const known = this.rooms.get(room);
      if (known?.primary !== nodeId || !known.peers.includes(peer)) {
        node.send({ type: "leave", room, peer });
      }
    }

    // We placed a call there that it does not have. It restarted while we
    // could not see it, and the call went with it.
    const held = new Set(reported.map((entry) => `${entry.room}/${entry.peer}`));
    for (const room of this.roomsOn(nodeId)) {
      if (room.peers.some((peer) => !held.has(`${room.name}/${peer}`))) {
        await this.moveRoom(room, "restarted");
      }
    }
  }

  // A media server is gone: its connection closed or it went silent. Every
  // call it carried is moved to another one.
  async nodeDown(nodeId: string): Promise<void> {
    for (const room of this.roomsOn(nodeId)) {
      await this.moveRoom(room, "stopped");
    }
  }

  // Makes the media server that carries a room end its own process.
  // Returns the name of that media server. Returns "no-room" if the room is
  // not known, and "too-soon" if that media server has only just started.
  crashNodeOf(roomName: string): string {
    const node = this.nodes.get(this.rooms.get(roomName)?.primary ?? "");
    if (!node) return "no-room";
    if (node.upForMs() < CRASH_REST_MS) return "too-soon";
    console.log(`room=${roomName} asked for a crash of ${node.id}`);
    node.send({ type: "crash" });
    return node.id;
  }

  async nodeEvent(nodeId: string, event: PeerEvent): Promise<void> {
    const room = this.roomOn(event.peer, nodeId);
    if (room?.name !== event.room) return; // late news about a peer that has left

    switch (event.type) {
      case "offer":
        this.deliver(event.peer, { type: "offer", node: nodeId, sdp: event.sdp });
        return;
      case "candidate":
        this.deliver(event.peer, { type: "candidate", node: nodeId, candidate: event.candidate, mid: event.mid });
        return;
      case "state":
        console.log(`room=${event.room} peer=${event.peer} connection to ${nodeId} is ${event.state}`);
        return;
      case "error":
        await this.leave(event.peer, {
          code: "media-error",
          message: `The media server reported a problem: ${event.message}`,
        });
        return;
    }
  }

  // ---- For the status page --------------------------------------------------------

  // What may be shown to anyone: the media servers and how busy they are.
  // A room is only described to someone who already knows its name.
  snapshot(roomName: string | null) {
    const room = roomName === null ? undefined : this.rooms.get(roomName);
    return {
      nodes: [...this.nodes.values()].map((node) => ({
        id: node.id,
        up: node.isUp(),
        rooms: this.roomsOn(node.id).length,
      })),
      room: room ? { name: room.name, node: room.primary, people: room.peers.length } : null,
    };
  }

  // ---- Helpers ----------------------------------------------------------------------

  // The running media server with the fewest calls. When several are equal,
  // the first in the configured order wins, so placement is predictable.
  // `except` is never chosen.
  private pickNode(except?: string): string | null {
    let best: string | null = null;
    let fewest = Infinity;
    for (const node of this.nodes.values()) {
      if (!node.isUp() || node.id === except) continue;
      const load = this.roomsOn(node.id).length;
      if (load < fewest) {
        best = node.id;
        fewest = load;
      }
    }
    return best;
  }

  private roomsOn(nodeId: string): Room[] {
    return [...this.rooms.values()].filter((room) => room.primary === nodeId);
  }

  private roomOf(peer: string): Room | undefined {
    const name = this.roomOfPeer.get(peer);
    return name === undefined ? undefined : this.rooms.get(name);
  }

  // The peer's room, but only if that room is carried by `nodeId`.
  private roomOn(peer: string, nodeId: string): Room | undefined {
    const room = this.roomOf(peer);
    return room?.primary === nodeId ? room : undefined;
  }

  private remember(room: Room): void {
    this.rooms.set(room.name, room);
    for (const peer of room.peers) this.roomOfPeer.set(peer, room.name);
  }

  // Tells a peer that it is not in a room, and why.
  private turnAway(peer: string, code: ErrorCode, message: string): void {
    this.deliver(peer, { type: "error", code, message }, true);
  }

  // Moves a call to another media server, because the one that carried it
  // has lost it. `what` says what happened to that one, for the people in
  // the call.
  //
  // The new media server is told to expect the same people. It then makes
  // each of them a fresh offer, exactly as it does for a join. Their browsers
  // drop the dead connection and answer the new one. The people stay in the
  // room the whole time: nobody has to press anything.
  private async moveRoom(room: Room, what: string): Promise<void> {
    const from = room.primary;
    const to = this.pickNode(from);
    const node = to === null ? undefined : this.nodes.get(to);
    if (!node) {
      await this.endRoom(room, `Media server ${from} ${what} and no other one is running. The call has ended.`);
      return;
    }

    // Written down first, as for a join. If it cannot be written, the call
    // ends here with a clear reason. Moving it anyway would leave a call
    // that the next coordinator finds on the wrong media server and breaks.
    const moved: Room = { ...room, primary: to! };
    if (!(await this.persist(moved))) {
      await this.endRoom(room, `Media server ${from} ${what} and the move could not be recorded. The call has ended.`);
      return;
    }
    this.rooms.set(room.name, moved);
    console.log(`room=${room.name} moved from ${from} to ${to} (${from} ${what})`);

    // In case the old one is running and still holds its part of the call.
    for (const peer of moved.peers) this.nodes.get(from)?.send({ type: "leave", room: room.name, peer });

    for (const peer of moved.peers) {
      this.deliver(peer, { type: "moved", from, node: to! });
      node.send({ type: "join", room: room.name, peer });
    }
  }

  private async endRoom(room: Room, message: string): Promise<void> {
    this.rooms.delete(room.name);
    for (const peer of room.peers) this.roomOfPeer.delete(peer);
    await this.persist({ ...room, peers: [] });
    console.log(`room=${room.name} ended: ${message}`);

    for (const peer of room.peers) {
      // In case the media server is running and still holds a part of it.
      this.nodes.get(room.primary)?.send({ type: "leave", room: room.name, peer });
      this.turnAway(peer, "media-lost", message);
    }
  }

  // Writes a room to the store. A room without peers is removed from it.
  // Returns false if the store could not be reached.
  private async persist(room: Room): Promise<boolean> {
    try {
      if (room.peers.length > 0) await this.store.save(room);
      else await this.store.remove(room.name);
      return true;
    } catch (error) {
      console.error(`store: could not write room ${room.name}: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }
}
