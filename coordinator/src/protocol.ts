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

export type ErrorCode = "room-full" | "unavailable" | "media-lost" | "media-error";

export type BrowserBound =
  // `node` is the media server that carries the call.
  // `others` is how many people were already in the room (0 or 1).
  | { type: "joined"; room: string; peerId: string; node: string; others: number }
  // An SDP offer from the media server `node`. The answer names the same node.
  | { type: "offer"; node: string; sdp: string }
  | { type: "candidate"; node: string; candidate: string; mid: string }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "error"; code: ErrorCode; message: string };

// ---- Signaling -> coordinator -----------------------------------------------

export type SignalingRequest =
  // Sent first on every new connection: every peer signaling still holds.
  | { type: "hello"; peers: PeerRef[] }
  | { type: "join"; room: string; peer: string }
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
  | { type: "leave"; room: string; peer: string };

// ---- Media server -> coordinator --------------------------------------------

export type MediaEvent =
  // Sent first on every new connection: who it is and every peer it holds.
  | { type: "hello"; node: string; peers: PeerRef[] }
  | { type: "offer"; room: string; peer: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; candidate: string; mid: string }
  | { type: "state"; room: string; peer: string; state: string }
  | { type: "error"; room: string; peer: string; message: string };
