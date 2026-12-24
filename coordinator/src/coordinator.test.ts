// Tests for the coordinator's rules, with a store and media servers that
// only exist in memory. Run with "npm test" after "npm run build".

import assert from "node:assert/strict";
import { test } from "node:test";
import { Coordinator, type Limits, type NodeLink, type Room } from "./coordinator";
import type { BrowserBound, MediaRequest } from "./protocol";
import type { Store } from "./store";

class FakeStore implements Store {
  readonly rooms = new Map<string, Room>();
  broken = false;

  async loadRooms(): Promise<Room[]> {
    return [...this.rooms.values()];
  }
  async save(room: Room): Promise<void> {
    if (this.broken) throw new Error("store is down");
    this.rooms.set(room.name, room);
  }
  async remove(roomName: string): Promise<void> {
    if (this.broken) throw new Error("store is down");
    this.rooms.delete(roomName);
  }
}

class FakeNode implements NodeLink {
  up = true;
  upFor = 60_000;
  silentFor = 0;
  readonly silenceLimitMs = 1000;
  readonly sent: MediaRequest[] = [];
  constructor(readonly id: string) {}
  isUp(): boolean {
    return this.up;
  }
  upForMs(): number {
    return this.up ? this.upFor : 0;
  }
  silentForMs(): number | null {
    return this.up ? this.silentFor : null;
  }
  send(request: MediaRequest): void {
    if (this.up) this.sent.push(request);
  }
}

interface Delivered {
  peer: string;
  message: BrowserBound;
  final: boolean;
}

// `clock.now` is the time the coordinator sees. A test moves it by hand.
function setUp(store = new FakeStore(), limits: Limits = { maxRooms: 0, maxCallMs: 0 }, clock = { now: 0 }) {
  const nodes = new Map<string, FakeNode>(["media-1", "media-2", "media-3"].map((id) => [id, new FakeNode(id)]));
  const delivered: Delivered[] = [];
  const coordinator = new Coordinator(
    store,
    nodes,
    (peer, message, final) => {
      delivered.push({ peer, message, final: final === true });
    },
    limits,
    () => clock.now,
  );
  // The last message of one type that a peer was sent.
  const last = (peer: string, type: BrowserBound["type"]) =>
    delivered.filter((entry) => entry.peer === peer && entry.message.type === type).at(-1);
  return { store, nodes, delivered, coordinator, last };
}

test("three rooms are spread over three media servers", async () => {
  const { coordinator, store } = setUp();
  await coordinator.join("a", "a1");
  await coordinator.join("b", "b1");
  await coordinator.join("c", "c1");

  assert.equal(store.rooms.get("a")?.primary, "media-1");
  assert.equal(store.rooms.get("b")?.primary, "media-2");
  assert.equal(store.rooms.get("c")?.primary, "media-3");
});

test("the second person goes to the media server of the first", async () => {
  const { coordinator, nodes, last } = setUp();
  await coordinator.join("a", "a1");
  await coordinator.join("b", "b1");
  await coordinator.join("b", "b2");

  assert.deepEqual(last("b2", "joined")?.message, {
    type: "joined",
    room: "b",
    peerId: "b2",
    node: "media-2",
    standby: null,
    others: 1,
  });
  assert.equal(last("b1", "peer-joined")?.message.type, "peer-joined");
  assert.deepEqual(nodes.get("media-2")!.sent, [
    { type: "join", room: "b", peer: "b1" },
    { type: "join", room: "b", peer: "b2" },
  ]);
});

test("a third person is turned away and the room is untouched", async () => {
  const { coordinator, store, last } = setUp();
  await coordinator.join("a", "a1");
  await coordinator.join("a", "a2");
  await coordinator.join("a", "a3");

  const refusal = last("a3", "error");
  assert.equal(refusal?.final, true);
  assert.equal(refusal?.message.type === "error" && refusal.message.code, "room-full");
  assert.deepEqual(store.rooms.get("a")?.peers, ["a1", "a2"]);
});

test("a media server that is down gets no new rooms", async () => {
  const { coordinator, nodes, store } = setUp();
  nodes.get("media-1")!.up = false;
  await coordinator.join("a", "a1");
  assert.equal(store.rooms.get("a")?.primary, "media-2");
});

test("when the last person leaves, the room is gone from the store", async () => {
  const { coordinator, nodes, store, last } = setUp();
  await coordinator.join("a", "a1");
  await coordinator.join("a", "a2");

  await coordinator.leave("a1");
  assert.deepEqual(store.rooms.get("a")?.peers, ["a2"]);
  assert.equal(last("a2", "peer-left")?.message.type, "peer-left");

  await coordinator.leave("a2");
  assert.equal(store.rooms.has("a"), false);
  assert.deepEqual(nodes.get("media-1")!.sent.slice(-2), [
    { type: "leave", room: "a", peer: "a1" },
    { type: "leave", room: "a", peer: "a2" },
  ]);
});

test("a join is refused while the store cannot be written", async () => {
  const { coordinator, nodes, store, last } = setUp();
  store.broken = true;
  await coordinator.join("a", "a1");

  const refusal = last("a1", "error");
  assert.equal(refusal?.message.type === "error" && refusal.message.code, "unavailable");
  assert.equal(nodes.get("media-1")!.sent.length, 0, "no media server may be told about a call that is not recorded");
});

// Marks a media server as gone and tells the coordinator, as its connection does.
async function stop(env: ReturnType<typeof setUp>, nodeId: string): Promise<void> {
  env.nodes.get(nodeId)!.up = false;
  await env.coordinator.nodeDown(nodeId);
}

test("when a media server stops, its calls move to the least busy other one", async () => {
  const env = setUp();
  const { coordinator, store, nodes, last, delivered } = env;
  await coordinator.join("a", "a1");
  await coordinator.join("a", "a2");
  await coordinator.join("b", "b1"); // on media-2
  delivered.length = 0;

  await stop(env, "media-1");

  // media-2 has a call and media-3 has none.
  assert.equal(store.rooms.get("a")?.primary, "media-3");
  assert.deepEqual(store.rooms.get("a")?.peers, ["a1", "a2"]);
  assert.deepEqual(last("a1", "moved")?.message, { type: "moved", from: "media-1", node: "media-3" });
  assert.deepEqual(last("a2", "moved")?.message, { type: "moved", from: "media-1", node: "media-3" });
  assert.deepEqual(nodes.get("media-3")!.sent, [
    { type: "join", room: "a", peer: "a1" },
    { type: "join", room: "a", peer: "a2" },
  ]);
  // Nobody was put out of a room, and the other call heard nothing.
  assert.equal(delivered.some((entry) => entry.final), false);
  assert.equal(delivered.some((entry) => entry.peer === "b1"), false);
});

test("after a move, the old media server is no longer listened to", async () => {
  const env = setUp();
  const { coordinator, nodes, last } = env;
  await coordinator.join("a", "a1");
  await stop(env, "media-1");

  // A late offer from the old one, and an answer meant for it.
  await coordinator.nodeEvent("media-1", { type: "offer", room: "a", peer: "a1", sdp: "old" });
  assert.equal(last("a1", "offer"), undefined);
  coordinator.answer("a1", "media-1", "for the old one");

  await coordinator.nodeEvent("media-2", { type: "offer", room: "a", peer: "a1", sdp: "new" });
  assert.deepEqual(last("a1", "offer")?.message, { type: "offer", node: "media-2", sdp: "new" });
  coordinator.answer("a1", "media-2", "for the new one");
  assert.deepEqual(nodes.get("media-2")!.sent.at(-1), { type: "answer", room: "a", peer: "a1", sdp: "for the new one" });
});

test("a call moves again when the second media server stops too", async () => {
  const env = setUp();
  await env.coordinator.join("a", "a1");
  await stop(env, "media-1");
  await stop(env, "media-2");
  assert.equal(env.store.rooms.get("a")?.primary, "media-3");
  assert.deepEqual(env.last("a1", "moved")?.message, { type: "moved", from: "media-2", node: "media-3" });
});

test("when no other media server is running, the call ends", async () => {
  const env = setUp();
  const { coordinator, store, nodes, last } = env;
  nodes.get("media-2")!.up = false;
  nodes.get("media-3")!.up = false;
  await coordinator.join("a", "a1");

  await stop(env, "media-1");

  const news = last("a1", "error");
  assert.equal(news?.final, true);
  assert.equal(news?.message.type === "error" && news.message.code, "media-lost");
  assert.equal(store.rooms.has("a"), false);
});

test("a move that cannot be recorded ends the call", async () => {
  const env = setUp();
  const { coordinator, store, nodes, last } = env;
  await coordinator.join("a", "a1");
  store.broken = true;

  await stop(env, "media-1");

  assert.equal(last("a1", "error")?.final, true);
  assert.equal(last("a1", "moved"), undefined);
  assert.deepEqual(nodes.get("media-2")!.sent, [], "no media server may be given a call that is not recorded");
});

test("a crash request reaches the media server that carries the room", async () => {
  const { coordinator, nodes } = setUp();
  await coordinator.join("a", "a1");
  await coordinator.join("b", "b1");

  assert.equal(coordinator.crashNodeOf("b"), "media-2");
  assert.deepEqual(nodes.get("media-2")!.sent.at(-1), { type: "crash" });
  assert.equal(coordinator.crashNodeOf("nobody-here"), "no-room");
});

test("a media server that has only just started is not crashed on request", async () => {
  const { coordinator, nodes } = setUp();
  await coordinator.join("a", "a1");
  nodes.get("media-1")!.upFor = 3000;

  assert.equal(coordinator.crashNodeOf("a"), "too-soon");
  assert.equal(nodes.get("media-1")!.sent.some((request) => request.type === "crash"), false);
});

test("a new coordinator picks up the calls of the old one", async () => {
  const first = setUp();
  await first.coordinator.join("a", "a1");
  await first.coordinator.join("a", "a2");

  // A second coordinator with the same store: the first one has "crashed".
  const second = setUp(first.store);
  assert.equal(await second.coordinator.load(), 1);

  // Signaling and the media server both still have the call.
  const everyone = [
    { room: "a", peer: "a1" },
    { room: "a", peer: "a2" },
  ];
  await second.coordinator.signalingHello(everyone);
  await second.coordinator.nodeHello("media-1", everyone);
  assert.equal(second.delivered.length, 0, "nobody in the call may notice the restart");
  assert.deepEqual(second.nodes.get("media-1")!.sent, []);

  // The room is still full, and a new room avoids the busy media server.
  await second.coordinator.join("a", "a3");
  assert.equal(second.last("a3", "error")?.message.type, "error");
  await second.coordinator.join("b", "b1");
  assert.equal(second.store.rooms.get("b")?.primary, "media-2");
});

test("after a restart, peers that left in the meantime are cleaned up", async () => {
  const first = setUp();
  await first.coordinator.join("a", "a1");
  await first.coordinator.join("a", "a2");

  const second = setUp(first.store);
  await second.coordinator.load();

  // a2 closed its tab while there was no coordinator. Signaling knows,
  // the media server still holds both.
  await second.coordinator.signalingHello([{ room: "a", peer: "a1" }]);
  assert.deepEqual(second.store.rooms.get("a")?.peers, ["a1"]);
  assert.equal(second.last("a1", "peer-left")?.message.type, "peer-left");
  assert.deepEqual(second.nodes.get("media-1")!.sent, [{ type: "leave", room: "a", peer: "a2" }]);
});

test("a call is moved off a media server that restarted and lost it", async () => {
  const { coordinator, store, last } = setUp();
  await coordinator.join("a", "a1");

  // It connects again and holds nothing. This happens when it restarted
  // while the coordinator was away and could not see it stop.
  await coordinator.nodeHello("media-1", []);
  assert.equal(store.rooms.get("a")?.primary, "media-2");
  assert.deepEqual(last("a1", "moved")?.message, { type: "moved", from: "media-1", node: "media-2" });
});

test("a media server is told to drop a peer nobody knows", async () => {
  const { coordinator, nodes } = setUp();
  await coordinator.nodeHello("media-2", [{ room: "old", peer: "ghost" }]);
  assert.deepEqual(nodes.get("media-2")!.sent, [{ type: "leave", room: "old", peer: "ghost" }]);
});

// ---- Warm rooms: a second media server holds a ready connection ----------------

test("a warm room gets a primary and a standby on two different media servers", async () => {
  const { coordinator, store, nodes, last } = setUp();
  await coordinator.join("a", "a1", true);

  assert.deepEqual(store.rooms.get("a"), { name: "a", primary: "media-1", warm: true, standby: "media-2", peers: ["a1"] });
  assert.deepEqual(last("a1", "joined")?.message, {
    type: "joined",
    room: "a",
    peerId: "a1",
    node: "media-1",
    standby: "media-2",
    others: 0,
  });
  // Both are told to expect this person, and each will make an offer.
  assert.deepEqual(nodes.get("media-1")!.sent, [{ type: "join", room: "a", peer: "a1" }]);
  assert.deepEqual(nodes.get("media-2")!.sent, [{ type: "join", room: "a", peer: "a1" }]);
  assert.deepEqual(nodes.get("media-3")!.sent, []);
});

test("the second person in a warm room is joined on both, whatever they asked for", async () => {
  const { coordinator, nodes, last } = setUp();
  await coordinator.join("a", "a1", true);
  await coordinator.join("a", "a2", false);

  const joined = last("a2", "joined")?.message;
  assert.equal(joined?.type === "joined" && joined.standby, "media-2");
  assert.deepEqual(nodes.get("media-1")!.sent.at(-1), { type: "join", room: "a", peer: "a2" });
  assert.deepEqual(nodes.get("media-2")!.sent.at(-1), { type: "join", room: "a", peer: "a2" });
});

test("a room that did not ask for a standby has none", async () => {
  const { coordinator, store, nodes } = setUp();
  await coordinator.join("a", "a1", false);
  assert.equal(store.rooms.get("a")?.standby, null);
  assert.deepEqual(nodes.get("media-2")!.sent, []);
});

test("being a standby counts as work when the next room is placed", async () => {
  const { coordinator, store } = setUp();
  await coordinator.join("a", "a1", true); // media-1 carries it, media-2 stands by
  await coordinator.join("b", "b1", true);

  // media-3 has nothing to do. Of the other two, media-1 comes first.
  assert.equal(store.rooms.get("b")?.primary, "media-3");
  assert.equal(store.rooms.get("b")?.standby, "media-1");
});

test("when the primary stops, the standby takes over without being told to join", async () => {
  const env = setUp();
  const { coordinator, store, nodes, last, delivered } = env;
  await coordinator.join("a", "a1", true);
  await coordinator.join("a", "a2", true);
  nodes.get("media-2")!.sent.length = 0;
  delivered.length = 0;

  await stop(env, "media-1");

  // The old standby carries the call now, and media-3 is the new standby.
  assert.deepEqual(store.rooms.get("a"), {
    name: "a",
    primary: "media-2",
    warm: true,
    standby: "media-3",
    peers: ["a1", "a2"],
  });
  for (const peer of ["a1", "a2"]) {
    assert.deepEqual(last(peer, "moved")?.message, { type: "moved", from: "media-1", node: "media-2" });
    assert.deepEqual(last(peer, "standby")?.message, { type: "standby", node: "media-3" });
  }
  // media-2 already holds both people. Nothing is sent to it.
  assert.deepEqual(nodes.get("media-2")!.sent, []);
  assert.deepEqual(nodes.get("media-3")!.sent, [
    { type: "join", room: "a", peer: "a1" },
    { type: "join", room: "a", peer: "a2" },
  ]);
  assert.equal(delivered.some((entry) => entry.final), false);
});

test("when the standby stops, the call is not touched and gets a new standby", async () => {
  const env = setUp();
  const { coordinator, store, nodes, last } = env;
  await coordinator.join("a", "a1", true);

  await stop(env, "media-2");

  assert.equal(store.rooms.get("a")?.primary, "media-1");
  assert.equal(store.rooms.get("a")?.standby, "media-3");
  assert.equal(last("a1", "moved"), undefined);
  assert.deepEqual(last("a1", "standby")?.message, { type: "standby", node: "media-3" });
  assert.deepEqual(nodes.get("media-3")!.sent, [{ type: "join", room: "a", peer: "a1" }]);
});

test("offers and answers are passed for the primary and the standby, and for nobody else", async () => {
  const { coordinator, nodes, last, delivered } = setUp();
  await coordinator.join("a", "a1", true);

  await coordinator.nodeEvent("media-2", { type: "offer", room: "a", peer: "a1", sdp: "from the standby" });
  assert.deepEqual(last("a1", "offer")?.message, { type: "offer", node: "media-2", sdp: "from the standby" });
  coordinator.answer("a1", "media-2", "to the standby");
  assert.deepEqual(nodes.get("media-2")!.sent.at(-1), { type: "answer", room: "a", peer: "a1", sdp: "to the standby" });

  const before = delivered.length;
  await coordinator.nodeEvent("media-3", { type: "offer", room: "a", peer: "a1", sdp: "from a stranger" });
  assert.equal(delivered.length, before);
  coordinator.answer("a1", "media-3", "to a stranger");
  assert.deepEqual(nodes.get("media-3")!.sent, []);
});

test("a warm room that lost its last spare gets one when a media server comes back", async () => {
  const env = setUp();
  const { coordinator, store, nodes, last } = env;
  nodes.get("media-3")!.up = false;
  await coordinator.join("a", "a1", true); // media-1 carries it, media-2 stands by

  await stop(env, "media-1");
  // Only media-2 is left. It carries the call, and there is no standby.
  assert.equal(store.rooms.get("a")?.primary, "media-2");
  assert.equal(store.rooms.get("a")?.standby, null);
  assert.deepEqual(last("a1", "standby")?.message, { type: "standby", node: null });

  // media-3 comes back, empty.
  nodes.get("media-3")!.up = true;
  await coordinator.nodeHello("media-3", []);
  assert.equal(store.rooms.get("a")?.standby, "media-3");
  assert.deepEqual(last("a1", "standby")?.message, { type: "standby", node: "media-3" });
  assert.deepEqual(nodes.get("media-3")!.sent, [{ type: "join", room: "a", peer: "a1" }]);
});

test("a new coordinator knows the standby of every warm call", async () => {
  const first = setUp();
  await first.coordinator.join("a", "a1", true);

  const second = setUp(first.store);
  await second.coordinator.load();
  const everyone = [{ room: "a", peer: "a1" }];
  await second.coordinator.signalingHello(everyone);
  await second.coordinator.nodeHello("media-1", everyone);
  await second.coordinator.nodeHello("media-2", everyone);
  assert.equal(second.delivered.length, 0, "nobody in the call may notice the restart");

  // It still treats media-2 as part of the call.
  second.coordinator.answer("a1", "media-2", "late answer");
  assert.deepEqual(second.nodes.get("media-2")!.sent, [{ type: "answer", room: "a", peer: "a1", sdp: "late answer" }]);
});

test("a standby that restarted and came back empty is simply told again", async () => {
  const { coordinator, store, nodes, last } = setUp();
  await coordinator.join("a", "a1", true);
  nodes.get("media-2")!.sent.length = 0;

  await coordinator.nodeHello("media-2", []);
  assert.equal(store.rooms.get("a")?.standby, "media-2");
  assert.deepEqual(nodes.get("media-2")!.sent, [{ type: "join", room: "a", peer: "a1" }]);
  assert.equal(last("a1", "moved"), undefined);
});

// ---- Limits for a system that strangers can reach -------------------------------

test("with every call slot in use a new room is refused, but a running one can still be joined", async () => {
  const { coordinator, store, last } = setUp(new FakeStore(), { maxRooms: 2, maxCallMs: 0 });
  await coordinator.join("a", "a1");
  await coordinator.join("b", "b1");

  await coordinator.join("c", "c1");
  assert.equal(store.rooms.has("c"), false);
  const refusal = last("c1", "error");
  assert.equal(refusal?.final, true);
  assert.equal(refusal?.message.type === "error" && refusal.message.code, "unavailable");

  // The second person of a running call takes no new slot.
  await coordinator.join("b", "b2");
  assert.deepEqual(store.rooms.get("b")?.peers, ["b1", "b2"]);

  // A slot is free again as soon as a call has ended.
  await coordinator.leave("a1");
  await coordinator.join("c", "c2");
  assert.equal(store.rooms.has("c"), true);
});

test("a call that has lasted too long is ended, and both people are told why", async () => {
  const clock = { now: 1000 };
  const { coordinator, store, nodes, last } = setUp(new FakeStore(), { maxRooms: 0, maxCallMs: 300_000 }, clock);
  await coordinator.join("a", "a1", true);
  await coordinator.join("a", "a2", true);
  clock.now += 200_000;
  await coordinator.join("b", "b1");

  // Not yet: one millisecond is missing.
  clock.now = 1000 + 299_999;
  await coordinator.endOverdueRooms();
  assert.equal(store.rooms.has("a"), true);

  clock.now = 1000 + 300_000;
  await coordinator.endOverdueRooms();
  assert.equal(store.rooms.has("a"), false);
  assert.equal(store.rooms.has("b"), true, "a younger call is not touched");
  for (const peer of ["a1", "a2"]) {
    assert.deepEqual(last(peer, "error"), {
      peer,
      message: {
        type: "error",
        code: "time-limit",
        message: "This system ends every call after 5 minutes. You can join again.",
      },
      final: true,
    });
  }
  // The primary and the standby are both told to let go of both people.
  for (const id of ["media-1", "media-2"]) {
    assert.deepEqual(nodes.get(id)!.sent.slice(-2), [
      { type: "leave", room: "a", peer: "a1" },
      { type: "leave", room: "a", peer: "a2" },
    ]);
  }

  // The same room name can be used again, with a clock of its own.
  await coordinator.join("a", "a3");
  await coordinator.endOverdueRooms();
  assert.equal(store.rooms.has("a"), true);
});

test("without limits nothing is refused and nothing is ended", async () => {
  const clock = { now: 0 };
  const { coordinator, store } = setUp(new FakeStore(), { maxRooms: 0, maxCallMs: 0 }, clock);
  for (const name of ["a", "b", "c", "d", "e"]) await coordinator.join(name, `${name}1`);
  clock.now = 10 * 24 * 3600 * 1000;
  await coordinator.endOverdueRooms();
  assert.equal(store.rooms.size, 5);
});

test("the state says how long each media server has been silent, and nothing for one that is down", async () => {
  const { coordinator, nodes } = setUp();
  nodes.get("media-1")!.silentFor = 120;
  nodes.get("media-2")!.silentFor = 940;
  nodes.get("media-3")!.up = false;

  assert.deepEqual(coordinator.snapshot(null).heartbeats, [
    { id: "media-1", silentMs: 120, limitMs: 1000 },
    { id: "media-2", silentMs: 940, limitMs: 1000 },
    { id: "media-3", silentMs: null, limitMs: 1000 },
  ]);
});

test("the state counts the writes to the store, and a write that failed does not count", async () => {
  const { coordinator, store } = setUp();
  assert.equal(coordinator.snapshot(null).writes, 0);

  await coordinator.join("room", "a1");
  await coordinator.join("room", "a2");
  assert.equal(coordinator.snapshot(null).writes, 2);

  store.broken = true;
  await coordinator.join("other", "b1");
  assert.equal(coordinator.snapshot(null).writes, 2);
});
