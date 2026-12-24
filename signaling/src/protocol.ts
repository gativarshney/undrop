// The messages signaling itself reads or writes are described here.
// The full list, with examples, is in docs/PROTOCOL.md.

// ---- Browser -> signaling -------------------------------------------------

export type BrowserMessage =
  // `warm` asks for a standby: a second media server with a ready connection.
  | { type: "join"; room: string; warm?: boolean }
  // `node` names the media server whose offer is being answered.
  | { type: "answer"; node: string; sdp: string }
  | { type: "candidate"; node: string; candidate: string; mid: string }
  | { type: "leave" };

// ---- Signaling -> browser -------------------------------------------------
//
// Most of what a browser is told is written by the coordinator, and signaling
// passes it on without looking inside (see ToPeer below). These two are the
// only messages signaling writes by itself.

export type ErrorCode = "bad-message" | "bad-room" | "already-joined" | "not-joined" | "unavailable";

export type OwnMessage = { type: "left" } | { type: "error"; code: ErrorCode; message: string };

// ---- Signaling -> coordinator ---------------------------------------------

// One peer in one room. Signaling makes a new peer ID for every join.
export interface PeerRef {
  room: string;
  peer: string;
}

export type CoordinatorRequest =
  // Sent first on every new connection: every peer signaling still holds.
  | { type: "hello"; peers: PeerRef[] }
  | { type: "join"; room: string; peer: string; warm: boolean }
  | { type: "answer"; room: string; peer: string; node: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; node: string; candidate: string; mid: string }
  | { type: "leave"; room: string; peer: string };

// ---- Coordinator -> signaling ---------------------------------------------

// "Give this message to this peer's browser." With `final`, the peer is no
// longer in a room and signaling forgets it.
export interface ToPeer {
  type: "to-peer";
  peer: string;
  message: object;
  final?: boolean;
}
