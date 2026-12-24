import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { Coordinator, type Deliver } from "./coordinator";
import { MediaNode } from "./media-node";
import type { SignalingRequest, ToPeer } from "./protocol";
import { RedisStore } from "./store";

const PORT = Number(process.env.PORT ?? 8082);
const REDIS_URL = process.env.REDIS_URL ?? "redis://redis:6379";
// The media servers, as "id=address" pairs separated by commas.
const MEDIA_NODES = process.env.MEDIA_NODES ?? "media-1=ws://media-1:9000";
// A media server that says nothing for this long is treated as gone. Media
// servers send a heartbeat every 250 ms unless told otherwise.
const HEARTBEAT_TIMEOUT_MS = Number(process.env.HEARTBEAT_TIMEOUT_MS ?? 1000);
// ALLOW_CRASH=1 switches on "POST /crash?room=name", which makes the media
// server carrying that room end its process. It is for showing a failure.
const ALLOW_CRASH = process.env.ALLOW_CRASH === "1";
// The shortest time between two such crashes. Together with the rest every
// media server gets after a start (CRASH_REST_MS in coordinator.ts), this
// keeps the switch from being used to hold all of them down.
const CRASH_PAUSE_MS = 2000;
// Limits for a system that strangers can reach. 0 means no limit, which is
// right on your own computer.
const MAX_ROOMS = Number(process.env.MAX_ROOMS ?? 0);
const MAX_CALL_SECONDS = Number(process.env.MAX_CALL_SECONDS ?? 0);

// ---- One thing at a time ------------------------------------------------------
//
// Messages arrive from signaling and from every media server at any moment,
// and handling one can involve waiting for Redis. Each is put in this queue
// and handled only when the one before it is completely done. The decisions
// in coordinator.ts can then be read as if nothing else ever happens in
// between.

let work: Promise<void> = Promise.resolve();

function enqueue(task: () => Promise<void> | void): void {
  work = work.then(task).catch((error) => console.error("a task failed:", error));
}

// ---- Wiring ---------------------------------------------------------------------

// The one connection from signaling, or null while there is none.
let signaling: WebSocket | null = null;

const deliver: Deliver = (peer, message, final) => {
  if (signaling?.readyState !== WebSocket.OPEN) return;
  const envelope: ToPeer = { type: "to-peer", peer, message, final };
  signaling.send(JSON.stringify(envelope));
};

const store = new RedisStore(REDIS_URL);
const nodes = new Map<string, MediaNode>();
const coordinator = new Coordinator(store, nodes, deliver, {
  maxRooms: MAX_ROOMS,
  maxCallMs: MAX_CALL_SECONDS * 1000,
});

function handleSignaling(request: SignalingRequest): Promise<void> | void {
  switch (request.type) {
    case "hello":
      return coordinator.signalingHello(request.peers);
    case "join":
      return coordinator.join(request.room, request.peer, request.warm === true);
    case "leave":
      return coordinator.leave(request.peer);
    case "answer":
      return coordinator.answer(request.peer, request.node, request.sdp);
    case "candidate":
      return coordinator.candidate(request.peer, request.node, request.candidate, request.mid);
  }
}

// ---- Servers ----------------------------------------------------------------------

let lastCrashAt = 0;

const http = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://coordinator");
  const reply = (status: number, body: object) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  };

  // Whoever asks must name the room, and a room name is only known to the
  // people in that call.
  if (url.pathname === "/crash" && request.method === "POST") {
    if (!ALLOW_CRASH) return reply(403, { error: "The crash switch is off on this system." });
    if (Date.now() - lastCrashAt < CRASH_PAUSE_MS) return reply(429, { error: "Wait a moment before the next crash." });
    const node = coordinator.crashNodeOf(url.searchParams.get("room") ?? "");
    if (node === "no-room") return reply(404, { error: "No call is running in that room." });
    if (node === "too-soon") {
      return reply(429, { error: "That media server has only just started. Try again in a few seconds." });
    }
    lastCrashAt = Date.now();
    return reply(200, { node });
  }

  if (url.pathname === "/healthz") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  // The media servers and how busy they are. With "?room=name", also which
  // media server carries that room.
  if (url.pathname === "/state") {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(coordinator.snapshot(url.searchParams.get("room"))));
    return;
  }
  response.writeHead(404).end();
});

// Signaling connects here. Only one connection is used: a new one replaces
// the old one.
const wss = new WebSocketServer({ server: http, path: "/signaling" });

wss.on("connection", (socket) => {
  signaling?.close();
  signaling = socket;
  console.log("signaling connected");

  socket.on("message", (data) => {
    let request: SignalingRequest;
    try {
      request = JSON.parse(data.toString()) as SignalingRequest;
    } catch {
      console.error("ignored a message from signaling that is not JSON");
      return;
    }
    enqueue(() => handleSignaling(request));
  });
  socket.on("error", (error) => console.error(`signaling socket error: ${error.message}`));
  socket.on("close", () => {
    if (signaling !== socket) return;
    signaling = null;
    // The calls stay. Signaling says who is still there when it is back.
    console.log("signaling disconnected");
  });
});

async function main(): Promise<void> {
  // Nothing is decided before the calls of an earlier run have been read
  // back. Until then no port is open, so nobody can ask.
  await store.connect();
  const found = await coordinator.load();
  console.log(`state loaded from ${REDIS_URL}: ${found} running call(s)`);

  for (const entry of MEDIA_NODES.split(",")) {
    const separator = entry.indexOf("=");
    const id = entry.slice(0, separator).trim();
    const url = entry.slice(separator + 1).trim();
    if (separator < 1 || !url) throw new Error(`MEDIA_NODES entry "${entry}" is not "id=address"`);

    nodes.set(
      id,
      new MediaNode(id, url, HEARTBEAT_TIMEOUT_MS, {
        onHello: (peers) => enqueue(() => coordinator.nodeHello(id, peers)),
        onEvent: (event) => enqueue(() => coordinator.nodeEvent(id, event)),
        onDown: () => enqueue(() => coordinator.nodeDown(id)),
      }),
    );
  }

  // Like every other change, ending a call that ran too long waits its
  // turn in the queue.
  if (MAX_CALL_SECONDS > 0) setInterval(() => enqueue(() => coordinator.endOverdueRooms()), 1000);

  http.listen(PORT, () => {
    console.log(
      `coordinator listening on port ${PORT}, media servers: ${[...nodes.keys()].join(", ")}, ` +
        `heartbeat limit ${HEARTBEAT_TIMEOUT_MS} ms, crash switch ${ALLOW_CRASH ? "on" : "off"}, ` +
        `at most ${MAX_ROOMS || "any number of"} calls, each at most ${MAX_CALL_SECONDS || "any number of"} seconds`,
    );
  });
}

main().catch((error) => {
  console.error("fatal:", error);
  process.exit(1);
});

// Docker stops a container with SIGTERM. Without this, Node ignores it when
// it runs as the first process in the container and the stop takes 10 seconds.
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
