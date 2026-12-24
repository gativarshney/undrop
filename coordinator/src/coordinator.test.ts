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
  readonly sent: MediaRequest[] = [];
  constructor(readonly id: string) {}
  isUp(): boolean {
    return this.up;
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

test("when a media server stops, only its calls end", async () => {
  const { coordinator, store, last } = setUp();
  await coordinator.join("a", "a1");
  await coordinator.join("b", "b1");

  await coordinator.nodeDown("media-1");

  const news = last("a1", "error");
  assert.equal(news?.final, true);
  assert.equal(news?.message.type === "error" && news.message.code, "media-lost");
  assert.equal(store.rooms.has("a"), false);
  assert.equal(store.rooms.has("b"), true);
  assert.equal(last("b1", "error"), undefined);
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

test("a media server that restarted and lost a call ends that call", async () => {
  const { coordinator, store, last } = setUp();
  await coordinator.join("a", "a1");

  // It connects again and holds nothing.
  await coordinator.nodeHello("media-1", []);
  assert.equal(store.rooms.has("a"), false);
  assert.equal(last("a1", "error")?.final, true);
});

test("a media server is told to drop a peer nobody knows", async () => {
  const { coordinator, nodes } = setUp();
  await coordinator.nodeHello("media-2", [{ room: "old", peer: "ghost" }]);
  assert.deepEqual(nodes.get("media-2")!.sent, [{ type: "leave", room: "old", peer: "ghost" }]);
});
