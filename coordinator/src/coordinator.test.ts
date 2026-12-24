// Tests for the coordinator's rules, with a store and media servers that
// only exist in memory. Run with "npm test" after "npm run build".

import assert from "node:assert/strict";
import { test } from "node:test";
import { Coordinator, type NodeLink, type Room } from "./coordinator";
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
  readonly sent: MediaRequest[] = [];
  constructor(readonly id: string) {}
  isUp(): boolean {
    return this.up;
  }
  upForMs(): number {
    return this.up ? this.upFor : 0;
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

function setUp(store = new FakeStore()) {
  const nodes = new Map<string, FakeNode>(["media-1", "media-2", "media-3"].map((id) => [id, new FakeNode(id)]));
  const delivered: Delivered[] = [];
  const coordinator = new Coordinator(store, nodes, (peer, message, final) => {
    delivered.push({ peer, message, final: final === true });
  });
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
