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
  // True if the people in this room asked for a second, ready connection.
  warm: boolean;
  // The media server that holds that second connection, or null if the room
  // is not warm or no other media server is running right now.
  standby: string | null;
  // The peer IDs of the people in the room.
  peers: string[];
}

// Limits for a system that strangers can reach. 0 means no limit.
export interface Limits {
  // How many calls may run at the same time.
  maxRooms: number;
  // How long one call may last, in milliseconds.
  maxCallMs: number;
}

// The part of a media server connection that the decisions below need.
export interface NodeLink {
  readonly id: string;
  isUp(): boolean;
  // How long it has been connected, in milliseconds. 0 while it is not.
  upForMs(): number;
  // How long ago its last message arrived, in milliseconds. Null while it
  // is not connected.
  silentForMs(): number | null;
  // After this much silence it is treated as gone.
  readonly silenceLimitMs: number;
  // Does nothing while the media server is not connected.
  send(request: MediaRequest): void;
}

// Gives a message to a peer's browser, by way of signaling. With `final`,
// the peer is out of its room.
export type Deliver = (peer: string, message: BrowserBound, final?: boolean) => void;

// Decides which media servers carry each call, and remembers it.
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
  // room name -> when this coordinator first knew the room, for the limit on
  // the length of a call. It is not kept in Redis: after a restart of the
  // coordinator the clock of a running call starts again. For a limit that
  // only exists to stop abuse, that is good enough.
  private readonly knownSince = new Map<string, number>();
  // How many times a room was written to the store or removed from it.
  private writes = 0;

  constructor(
    private readonly store: Store,
    // In the order they are tried when several are equally busy.
    private readonly nodes: ReadonlyMap<string, NodeLink>,
    private readonly deliver: Deliver,
    private readonly limits: Limits = { maxRooms: 0, maxCallMs: 0 },
    // The time in milliseconds. Handed in so that a test can set the clock.
    private readonly now: () => number = Date.now,
  ) {}

  // Reads back the calls that were running before this process started.
  async load(): Promise<number> {
    for (const room of await this.store.loadRooms()) this.remember(room);
    return this.rooms.size;
  }

  // ---- Requests from browsers, by way of signaling ----------------------------

  // `warm` asks for a second, ready connection. It only counts for the first
  // person: a room is warm or not for everyone in it.
  async join(roomName: string, peer: string, warm = false): Promise<void> {
    const existing = this.rooms.get(roomName);
    if (existing && existing.peers.length >= MAX_PEERS_PER_ROOM) {
      this.turnAway(peer, "room-full", `Room "${roomName}" already has two people. Try another room name.`);
      return;
    }

    if (!existing && this.limits.maxRooms > 0 && this.rooms.size >= this.limits.maxRooms) {
      this.turnAway(peer, "unavailable", "Every call slot of this system is in use. Try again in a few minutes.");
      return;
    }

    // The second person goes where the first one is. A new room goes to the
    // media server with the least to do.
    const primary = existing?.primary ?? this.pickNode([]);
    const node = primary === null ? undefined : this.nodes.get(primary);
    if (!node?.isUp()) {
      this.turnAway(peer, "unavailable", "No media server is running right now. Try again in a moment.");
      return;
    }

    // Written down first, acted on second. A call that exists but is not in
    // the store would be lost by a restart of the coordinator.
    const room: Room = existing
      ? { ...existing, peers: [...existing.peers, peer] }
      : { name: roomName, primary: node.id, warm, standby: warm ? this.pickNode([node.id]) : null, peers: [peer] };
    if (!(await this.persist(room))) {
      this.turnAway(peer, "unavailable", "The call could not be recorded. Try again in a moment.");
      return;
    }
    this.remember(room);
    console.log(
      `room=${roomName} peer=${peer} joined on ${room.primary}` +
        `${room.standby ? `, standby ${room.standby}` : ""} (${room.peers.length} in room)`,
    );

    this.deliver(peer, {
      type: "joined",
      room: roomName,
      peerId: peer,
      node: room.primary,
      standby: room.standby,
      others: room.peers.length - 1,
    });
    for (const other of existing?.peers ?? []) this.deliver(other, { type: "peer-joined" });

    // Each media server answers with an offer for this peer.
    for (const id of this.nodesOf(room)) this.nodes.get(id)?.send({ type: "join", room: roomName, peer });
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
    else this.forget(room);

    // The peer is gone whether or not the store can be reached. If this
    // write fails, the store is corrected the next time signaling or the
    // media server reports who is really there.
    await this.persist(next);
    console.log(`room=${room.name} peer=${peer} left (${others.length} in room)`);

    for (const id of this.nodesOf(room)) this.nodes.get(id)?.send({ type: "leave", room: room.name, peer });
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

  // Ends every call that has lasted longer than allowed. Called regularly.
  async endOverdueRooms(): Promise<void> {
    const limit = this.limits.maxCallMs;
    if (limit <= 0) return;
    for (const room of [...this.rooms.values()]) {
      if (this.now() - (this.knownSince.get(room.name) ?? this.now()) < limit) continue;
      const seconds = Math.round(limit / 1000);
      const length = seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`;
      await this.endRoom(room, "time-limit", `This system ends every call after ${length}. You can join again.`);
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
      if (!known || !this.nodesOf(known).includes(nodeId) || !known.peers.includes(peer)) {
        node.send({ type: "leave", room, peer });
      }
    }

    // We placed a call there that it does not have. It restarted while we
    // could not see it, and the call went with it.
    const held = new Set(reported.map((entry) => `${entry.room}/${entry.peer}`));
    for (const room of [...this.rooms.values()]) {
      const missing = room.peers.filter((peer) => !held.has(`${room.name}/${peer}`));
      if (missing.length === 0) continue;
      if (room.primary === nodeId) {
        await this.replacePrimary(room, "restarted");
      } else if (room.standby === nodeId) {
        // It is running and it is only the spare. It is simply told again.
        for (const peer of missing) node.send({ type: "join", room: room.name, peer });
      }
    }

    // A media server that is back can be the spare of rooms that have none.
    for (const room of [...this.rooms.values()]) {
      if (room.warm && room.standby === null && room.primary !== nodeId) await this.giveStandby(room);
    }
  }

  // A media server is gone: its connection closed or it went silent.
  async nodeDown(nodeId: string): Promise<void> {
    for (const room of [...this.rooms.values()]) {
      if (room.primary === nodeId) await this.replacePrimary(room, "stopped");
      else if (room.standby === nodeId) await this.giveStandby({ ...room, standby: null }, nodeId);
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
        rooms: this.loadOf(node.id),
      })),
      room: room ? { name: room.name, node: room.primary, standby: room.standby, people: room.peers.length } : null,
      // So that the page can say what the limits are before someone hits one.
      limits: { rooms: this.limits.maxRooms, callSeconds: Math.round(this.limits.maxCallMs / 1000) },
      // So that the page can draw the heartbeats: how long each media server
      // has been silent, and how much silence it is allowed.
      heartbeats: [...this.nodes.values()].map((node) => ({
        id: node.id,
        silentMs: node.silentForMs(),
        limitMs: node.silenceLimitMs,
      })),
      // And when something was written to the store: this number goes up.
      writes: this.writes,
    };
  }

  // ---- Helpers ----------------------------------------------------------------------

  // The running media server with the least to do. When several are equal,
  // the first in the configured order wins, so placement is predictable.
  // The ones in `except` are never chosen.
  private pickNode(except: string[]): string | null {
    let best: string | null = null;
    let least = Infinity;
    for (const node of this.nodes.values()) {
      if (!node.isUp() || except.includes(node.id)) continue;
      const load = this.loadOf(node.id);
      if (load < least) {
        best = node.id;
        least = load;
      }
    }
    return best;
  }

  // How many rooms a media server works for. Being the spare counts as much
  // as carrying the call: the spare receives and forwards the same audio.
  private loadOf(nodeId: string): number {
    return [...this.rooms.values()].filter((room) => this.nodesOf(room).includes(nodeId)).length;
  }

  // The media servers that hold a connection for every peer of the room.
  private nodesOf(room: Room): string[] {
    return room.standby === null ? [room.primary] : [room.primary, room.standby];
  }

  private roomOf(peer: string): Room | undefined {
    const name = this.roomOfPeer.get(peer);
    return name === undefined ? undefined : this.rooms.get(name);
  }

  // The peer's room, but only if `nodeId` works for that room.
  private roomOn(peer: string, nodeId: string): Room | undefined {
    const room = this.roomOf(peer);
    return room && this.nodesOf(room).includes(nodeId) ? room : undefined;
  }

  private remember(room: Room): void {
    // Rooms written by an earlier version have no spare.
    const complete: Room = { ...room, warm: room.warm ?? false, standby: room.standby ?? null };
    this.rooms.set(complete.name, complete);
    if (!this.knownSince.has(complete.name)) this.knownSince.set(complete.name, this.now());
    for (const peer of complete.peers) this.roomOfPeer.set(peer, complete.name);
  }

  // The opposite of remember(), for a room that has ended.
  private forget(room: Room): void {
    this.rooms.delete(room.name);
    this.knownSince.delete(room.name);
    for (const peer of room.peers) this.roomOfPeer.delete(peer);
  }

  // Tells a peer that it is not in a room, and why.
  private turnAway(peer: string, code: ErrorCode, message: string): void {
    this.deliver(peer, { type: "error", code, message }, true);
  }

  // The media server that carried a room has lost it. `what` says what
  // happened to that one, for the people in the call.
  //
  // A room with a spare continues on the spare. Both people already have a
  // working connection there, so the only thing to do is to say so. This is
  // the warm path.
  //
  // A room without a spare is given to another media server, which is told
  // to expect the same people. It makes each of them a fresh offer, exactly
  // as for a join, and their browsers connect again. This is the cold path.
  //
  // Either way the people stay in the room: nobody has to press anything.
  private async replacePrimary(room: Room, what: string): Promise<void> {
    const from = room.primary;
    const spare = room.standby !== null && this.nodes.get(room.standby)?.isUp() ? room.standby : null;
    const to = spare ?? this.pickNode([from]);
    if (to === null) {
      await this.endRoom(room, "media-lost", `Media server ${from} ${what} and no other one is running. The call has ended.`);
      return;
    }

    // Written down first, as for a join. If it cannot be written, the call
    // ends here with a clear reason. Moving it anyway would leave a call
    // that the next coordinator finds on the wrong media server and breaks.
    const moved: Room = { ...room, primary: to, standby: null };
    if (!(await this.persist(moved))) {
      await this.endRoom(
        room,
        "media-lost",
        `Media server ${from} ${what} and the move could not be recorded. The call has ended.`,
      );
      return;
    }
    this.rooms.set(room.name, moved);
    console.log(`room=${room.name} moved from ${from} to ${to} (${from} ${what}, ${spare ? "warm" : "cold"})`);

    for (const peer of moved.peers) {
      // In case the old one is running and still holds its part of the call.
      this.nodes.get(from)?.send({ type: "leave", room: room.name, peer });
      this.deliver(peer, { type: "moved", from, node: to });
      // On the cold path the new media server has to be told. On the warm
      // path it has been holding these people all along.
      if (spare === null) this.nodes.get(to)?.send({ type: "join", room: room.name, peer });
    }

    // The room has used up its spare. It gets a new one, if it wants one.
    if (moved.warm) await this.giveStandby(moved, from);
  }

  // Gives a warm room that has no spare a new one, if a media server is
  // free for it. `avoid` is one that has just failed this room.
  private async giveStandby(room: Room, avoid?: string): Promise<void> {
    const standby = this.pickNode(avoid === undefined ? [room.primary] : [room.primary, avoid]);
    const next: Room = { ...room, standby };

    // If this cannot be written, the room goes on without a spare. The call
    // itself is not in danger, and the store must not be behind what runs.
    const recorded = await this.persist(next);
    const result: Room = recorded ? next : { ...room, standby: null };
    this.rooms.set(room.name, result);
    console.log(`room=${room.name} standby is now ${result.standby ?? "none"}`);

    for (const peer of result.peers) {
      this.deliver(peer, { type: "standby", node: result.standby });
      if (result.standby !== null) this.nodes.get(result.standby)?.send({ type: "join", room: room.name, peer });
    }
  }

  // Ends a call for everyone in it, and tells them why.
  private async endRoom(room: Room, code: ErrorCode, message: string): Promise<void> {
    this.forget(room);
    await this.persist({ ...room, peers: [] });
    console.log(`room=${room.name} ended: ${message}`);

    for (const peer of room.peers) {
      // In case a media server is running and still holds a part of it.
      for (const id of this.nodesOf(room)) this.nodes.get(id)?.send({ type: "leave", room: room.name, peer });
      this.turnAway(peer, code, message);
    }
  }

  // Writes a room to the store. A room without peers is removed from it.
  // Returns false if the store could not be reached.
  private async persist(room: Room): Promise<boolean> {
    try {
      if (room.peers.length > 0) await this.store.save(room);
      else await this.store.remove(room.name);
      this.writes++;
      return true;
    } catch (error) {
      console.error(`store: could not write room ${room.name}: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }
}
