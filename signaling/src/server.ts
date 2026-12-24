import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CoordinatorLink } from "./coordinator-link";
import type { BrowserMessage, ErrorCode, OwnMessage, ToPeer } from "./protocol";

// Signaling is the door for browsers. It holds one WebSocket per browser tab,
// checks what the browser sends, and passes it on to the coordinator. It
// decides nothing about calls: who may join, and which media server carries
// a room, is the coordinator's business.

const PORT = Number(process.env.PORT ?? 8081);
const COORDINATOR_URL = process.env.COORDINATOR_URL ?? "ws://coordinator:8082/signaling";

const ROOM_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const PING_INTERVAL_MS = 20_000;
// The largest message a browser may send. An SDP answer is about 1 KB.
const MAX_MESSAGE_BYTES = 64 * 1024;

// Two settings for a system that strangers can reach. Left out, there is
// no limit, which is right on your own computer.
//
// The web pages that may connect, as origins separated by commas, for
// example "https://undrop.vercel.app". A browser always says which page a
// WebSocket comes from, so this keeps other websites from using this
// server through their visitors. A program that is not a browser can say
// anything, so it is not a lock.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter((origin) => origin !== "");
// How many browser tabs may be connected at the same time.
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS ?? 0);
// The page connects and joins at once. A connection that is in no room for
// this many pings in a row is not the page, and is closed.
const IDLE_PINGS = 3;

// One browser tab that is connected to us.
interface Client {
  socket: WebSocket;
  // Both are null until the client joins a room. A fresh peer ID is made for
  // every join, so late messages about an earlier join can never be mistaken
  // for the current one.
  room: string | null;
  peerId: string | null;
  // False if the last ping was not answered. Used to find dead connections.
  alive: boolean;
  // How many pings in a row found this client in no room.
  idlePings: number;
}

// peer ID -> client, for every client that is in a room
const peers = new Map<string, Client>();

const coordinator = new CoordinatorLink(COORDINATOR_URL, {
  currentPeers: () => [...peers].map(([peer, client]) => ({ room: client.room!, peer })),
  onMessage: handleCoordinatorMessage,
});

// ---- Sending ----------------------------------------------------------------

function send(client: Client, message: object): void {
  if (client.socket.readyState === WebSocket.OPEN) {
    client.socket.send(JSON.stringify(message));
  }
}

function sendOwn(client: Client, message: OwnMessage): void {
  send(client, message);
}

function sendError(client: Client, code: ErrorCode, message: string): void {
  sendOwn(client, { type: "error", code, message });
}

// ---- Messages from a browser -------------------------------------------------

function handleBrowserMessage(client: Client, raw: string): void {
  let message: BrowserMessage;
  try {
    message = JSON.parse(raw) as BrowserMessage;
  } catch {
    sendError(client, "bad-message", "That message is not valid JSON.");
    return;
  }

  switch (message?.type) {
    case "join":
      join(client, message.room, message.warm === true);
      return;
    case "leave":
      leave(client);
      sendOwn(client, { type: "left" });
      return;
    case "answer":
    case "candidate":
      relay(client, message);
      return;
    default:
      sendError(client, "bad-message", "Unknown message type.");
  }
}

function join(client: Client, room: unknown, warm: boolean): void {
  if (client.room !== null) {
    sendError(client, "already-joined", "You are already in a room. Leave it first.");
    return;
  }
  if (typeof room !== "string" || !ROOM_NAME.test(room)) {
    sendError(client, "bad-room", "A room name is 1 to 64 letters, digits, - or _.");
    return;
  }
  if (!coordinator.isUp()) {
    sendError(client, "unavailable", "The system is starting. Try again in a moment.");
    return;
  }

  const peerId = randomUUID();
  client.room = room;
  client.peerId = peerId;
  peers.set(peerId, client);

  // The coordinator answers with "joined", or with an error that ends it.
  coordinator.send({ type: "join", room, peer: peerId, warm });
}

// Takes the client out of its room, if it is in one. Called for a "leave"
// message and also whenever a connection ends for any reason: a closed tab,
// a reload, or a network drop.
function leave(client: Client): void {
  const { room, peerId } = client;
  if (room === null || peerId === null) return;

  forget(client);
  // If the coordinator cannot be reached right now, it learns of this from
  // the list of peers it is sent when the link is back.
  coordinator.send({ type: "leave", room, peer: peerId });
}

function forget(client: Client): void {
  if (client.peerId !== null) peers.delete(client.peerId);
  client.room = null;
  client.peerId = null;
}

function relay(client: Client, message: Extract<BrowserMessage, { type: "answer" | "candidate" }>): void {
  const { room, peerId } = client;
  if (room === null || peerId === null) {
    sendError(client, "not-joined", "Join a room first.");
    return;
  }

  if (message.type === "answer" && typeof message.node === "string" && typeof message.sdp === "string") {
    coordinator.send({ type: "answer", room, peer: peerId, node: message.node, sdp: message.sdp });
  } else if (
    message.type === "candidate" &&
    typeof message.node === "string" &&
    typeof message.candidate === "string" &&
    typeof message.mid === "string"
  ) {
    coordinator.send({
      type: "candidate",
      room,
      peer: peerId,
      node: message.node,
      candidate: message.candidate,
      mid: message.mid,
    });
  } else {
    sendError(client, "bad-message", "That message is missing a field.");
  }
}

// ---- Messages from the coordinator ---------------------------------------------

function handleCoordinatorMessage(envelope: ToPeer): void {
  if (envelope.type !== "to-peer") return;

  const client = peers.get(envelope.peer);
  if (!client) return; // about a peer that has already left

  if (envelope.final) forget(client);
  send(client, envelope.message);
}

// ---- Servers --------------------------------------------------------------------

const http = createServer((request, response) => {
  // Docker uses this to know when signaling is ready to take calls.
  if (request.url === "/healthz") {
    const up = coordinator.isUp();
    response.writeHead(up ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: up }));
    return;
  }
  response.writeHead(404).end();
});

const wss = new WebSocketServer({
  server: http,
  path: "/ws",
  maxPayload: MAX_MESSAGE_BYTES,
  // Asked before a connection is accepted.
  verifyClient: ({ origin }, answer) => {
    if (ALLOWED_ORIGINS.length > 0 && !ALLOWED_ORIGINS.includes(origin)) {
      answer(false, 403, "This page may not use this server.");
    } else if (MAX_CLIENTS > 0 && wss.clients.size >= MAX_CLIENTS) {
      answer(false, 503, "Too many people are connected. Try again later.");
    } else {
      answer(true);
    }
  },
});

wss.on("connection", (socket) => {
  const client: Client = { socket, room: null, peerId: null, alive: true, idlePings: 0 };

  socket.on("message", (data) => handleBrowserMessage(client, data.toString()));
  socket.on("pong", () => {
    client.alive = true;
  });
  socket.on("close", () => leave(client));
  socket.on("error", (error) => console.error(`browser socket error: ${error.message}`));

  // Each connection gets its own ping timer. A tab that lost its network
  // never says goodbye, so a missed pong is how we notice and clean up.
  const pingTimer = setInterval(() => {
    client.idlePings = client.room === null ? client.idlePings + 1 : 0;
    if (!client.alive || client.idlePings >= IDLE_PINGS) {
      socket.terminate(); // fires "close", which calls leave()
      return;
    }
    client.alive = false;
    socket.ping();
  }, PING_INTERVAL_MS);
  socket.on("close", () => clearInterval(pingTimer));
});

http.listen(PORT, () => {
  console.log(
    `signaling listening on port ${PORT}, coordinator at ${COORDINATOR_URL}, ` +
      `pages allowed: ${ALLOWED_ORIGINS.join(" ") || "any"}, at most ${MAX_CLIENTS || "any number of"} connections`,
  );
});

// Docker stops a container with SIGTERM. Without this, Node ignores it when
// it runs as the first process in the container and the stop takes 10 seconds.
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
