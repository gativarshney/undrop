import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { MediaLink } from "./media-link";
import type { BrowserMessage, ErrorCode, MediaEvent, ServerMessage } from "./protocol";

const PORT = Number(process.env.PORT ?? 8081);
const MEDIA_SERVER_URL = process.env.MEDIA_SERVER_URL ?? "ws://media-server:9000";

const MAX_PEERS_PER_ROOM = 2;
const ROOM_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const PING_INTERVAL_MS = 20_000;
// The largest message a browser may send. An SDP answer is about 1 KB.
const MAX_MESSAGE_BYTES = 64 * 1024;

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
}

// room name -> (peer ID -> client)
const rooms = new Map<string, Map<string, Client>>();

const media = new MediaLink(MEDIA_SERVER_URL, {
  onEvent: handleMediaEvent,
  onDown: handleMediaDown,
});

// The one place that decides which media server carries a room. Today there
// is one media server. A coordinator will later choose between several here.
function pickMediaServer(_room: string): MediaLink {
  return media;
}

// ---- Sending ----------------------------------------------------------------

function send(client: Client, message: ServerMessage): void {
  if (client.socket.readyState === WebSocket.OPEN) {
    client.socket.send(JSON.stringify(message));
  }
}

function sendError(client: Client, code: ErrorCode, message: string): void {
  send(client, { type: "error", code, message });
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
      join(client, message.room);
      return;
    case "leave":
      leave(client);
      send(client, { type: "left" });
      return;
    case "answer":
    case "candidate":
      relayToMedia(client, message);
      return;
    default:
      sendError(client, "bad-message", "Unknown message type.");
  }
}

function join(client: Client, room: unknown): void {
  if (client.room !== null) {
    sendError(client, "already-joined", "You are already in a room. Leave it first.");
    return;
  }
  if (typeof room !== "string" || !ROOM_NAME.test(room)) {
    sendError(client, "bad-room", "A room name is 1 to 64 letters, digits, - or _.");
    return;
  }

  const link = pickMediaServer(room);
  const node = link.nodeId();
  if (!link.isUp() || node === null) {
    sendError(client, "media-unavailable", "The media server is not reachable. Try again in a moment.");
    return;
  }

  const members = rooms.get(room) ?? new Map<string, Client>();
  if (members.size >= MAX_PEERS_PER_ROOM) {
    sendError(client, "room-full", `Room "${room}" already has two people. Try another room name.`);
    return;
  }

  const peerId = randomUUID();
  const others = [...members.values()];
  members.set(peerId, client);
  rooms.set(room, members);
  client.room = room;
  client.peerId = peerId;

  console.log(`room=${room} peer=${peerId} joined (${members.size} in room)`);
  send(client, { type: "joined", room, peerId, node, others: others.length });
  for (const other of others) send(other, { type: "peer-joined" });

  // The media server answers with an offer for this peer.
  link.send({ type: "join", room, peer: peerId });
}

// Takes the client out of its room, if it is in one. Called for a "leave"
// message and also whenever a connection ends for any reason: a closed tab,
// a reload, or a network drop.
function leave(client: Client): void {
  const { room, peerId } = client;
  if (room === null || peerId === null) return;

  client.room = null;
  client.peerId = null;

  const members = rooms.get(room);
  if (members) {
    members.delete(peerId);
    if (members.size === 0) rooms.delete(room);
    for (const other of members.values()) send(other, { type: "peer-left" });
  }

  console.log(`room=${room} peer=${peerId} left`);
  pickMediaServer(room).send({ type: "leave", room, peer: peerId });
}

function relayToMedia(
  client: Client,
  message: Extract<BrowserMessage, { type: "answer" | "candidate" }>,
): void {
  const { room, peerId } = client;
  if (room === null || peerId === null) {
    sendError(client, "not-joined", "Join a room first.");
    return;
  }

  const link = pickMediaServer(room);
  if (message.type === "answer" && typeof message.sdp === "string") {
    link.send({ type: "answer", room, peer: peerId, sdp: message.sdp });
  } else if (
    message.type === "candidate" &&
    typeof message.candidate === "string" &&
    typeof message.mid === "string"
  ) {
    link.send({ type: "candidate", room, peer: peerId, candidate: message.candidate, mid: message.mid });
  } else {
    sendError(client, "bad-message", "That message is missing a field.");
  }
}

// ---- Events from the media server ----------------------------------------------

function handleMediaEvent(event: Exclude<MediaEvent, { type: "hello" }>): void {
  const client = rooms.get(event.room)?.get(event.peer);
  if (!client) return; // about a peer that has already left

  switch (event.type) {
    case "offer":
      send(client, { type: "offer", sdp: event.sdp });
      return;
    case "candidate":
      send(client, { type: "candidate", candidate: event.candidate, mid: event.mid });
      return;
    case "state":
      console.log(`room=${event.room} peer=${event.peer} media connection ${event.state}`);
      return;
    case "error":
      sendError(client, "media-error", `The media server reported a problem: ${event.message}`);
      return;
  }
}

// The media server went away, and its calls with it. Tell everyone and forget
// the rooms. There is no media server left to send "leave" to.
function handleMediaDown(): void {
  for (const members of rooms.values()) {
    for (const client of members.values()) {
      client.room = null;
      client.peerId = null;
      sendError(client, "media-lost", "The media server stopped. The call has ended.");
    }
  }
  rooms.clear();
}

// ---- Servers --------------------------------------------------------------------

const http = createServer((request, response) => {
  // Docker uses this to know when signaling is ready to take calls.
  if (request.url === "/healthz") {
    const up = media.isUp();
    response.writeHead(up ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: up, node: media.nodeId() }));
    return;
  }
  response.writeHead(404).end();
});

const wss = new WebSocketServer({ server: http, path: "/ws", maxPayload: MAX_MESSAGE_BYTES });

wss.on("connection", (socket) => {
  const client: Client = { socket, room: null, peerId: null, alive: true };

  socket.on("message", (data) => handleBrowserMessage(client, data.toString()));
  socket.on("pong", () => {
    client.alive = true;
  });
  socket.on("close", () => leave(client));
  socket.on("error", (error) => console.error(`browser socket error: ${error.message}`));

  // Each connection gets its own ping timer. A tab that lost its network
  // never says goodbye, so a missed pong is how we notice and clean up.
  const pingTimer = setInterval(() => {
    if (!client.alive) {
      socket.terminate(); // fires "close", which calls leave()
      return;
    }
    client.alive = false;
    socket.ping();
  }, PING_INTERVAL_MS);
  socket.on("close", () => clearInterval(pingTimer));
});

http.listen(PORT, () => {
  console.log(`signaling listening on port ${PORT}, media server at ${MEDIA_SERVER_URL}`);
});

// Docker stops a container with SIGTERM. Without this, Node ignores it when
// it runs as the first process in the container and the stop takes 10 seconds.
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
