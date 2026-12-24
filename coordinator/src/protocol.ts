// Every message the coordinator sends or receives is described here.
// The same list, with examples, is in docs/PROTOCOL.md.

// One peer in one room. The peer ID is made by signaling, new for every join.
export interface PeerRef {
  room: string;
  peer: string;
}

// ---- What a browser is told -------------------------------------------------
//
// The coordinator writes these. Signaling passes them on without looking.

export type ErrorCode = "room-full" | "unavailable" | "media-lost" | "media-error" | "time-limit";

export type BrowserBound =
  // `node` is the media server that carries the call. `standby` is the one
  // that holds a second, ready connection, or null if there is none.
  // `others` is how many people were already in the room (0 or 1).
  | { type: "joined"; room: string; peerId: string; node: string; standby: string | null; others: number }
  // An SDP offer from the media server `node`. The answer names the same node.
  | { type: "offer"; node: string; sdp: string }
  | { type: "candidate"; node: string; candidate: string; mid: string }
  // The media server `from` is gone and the call now runs on `node`. If
  // `node` was the standby, the browser already has a connection to it.
  // Otherwise an offer from `node` follows.
  | { type: "moved"; from: string; node: string }
  // The standby is now `node`, and an offer from it follows. Null: the
  // call has no standby at the moment.
  | { type: "standby"; node: string | null }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "error"; code: ErrorCode; message: string };

// ---- Signaling -> coordinator -----------------------------------------------

export type SignalingRequest =
  // Sent first on every new connection: every peer signaling still holds.
  | { type: "hello"; peers: PeerRef[] }
  // `warm` asks for a standby. It counts only for the first person in a room.
  | { type: "join"; room: string; peer: string; warm: boolean }
  | { type: "answer"; room: string; peer: string; node: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; node: string; candidate: string; mid: string }
  | { type: "leave"; room: string; peer: string };

// ---- Coordinator -> signaling -----------------------------------------------

// "Give this message to this peer's browser." With `final`, the peer is no
// longer in a room and signaling forgets it.
export interface ToPeer {
  type: "to-peer";
  peer: string;
  message: BrowserBound;
  final?: boolean;
}

// ---- Coordinator -> media server (the control link) -------------------------

export type MediaRequest =
  | { type: "join"; room: string; peer: string }
  | { type: "answer"; room: string; peer: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; candidate: string; mid: string }
  | { type: "leave"; room: string; peer: string }
  // "End your process now." Only obeyed by a media server started with
  // ALLOW_CRASH=1. For showing what happens to calls when one dies.
  | { type: "crash" };

// ---- Media server -> coordinator --------------------------------------------

export type MediaEvent =
  // Sent first on every new connection: who it is and every peer it holds.
  | { type: "hello"; node: string; peers: PeerRef[] }
  // "I am alive." Sent several times a second.
  | { type: "heartbeat" }
  | PeerEvent;

// News from a media server about one peer.
export type PeerEvent =
  | { type: "offer"; room: string; peer: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; candidate: string; mid: string }
  | { type: "state"; room: string; peer: string; state: string }
  | { type: "error"; room: string; peer: string; message: string };
