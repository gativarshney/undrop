// Every message that crosses a process boundary is described here.
// The same list, with examples, is in docs/PROTOCOL.md.

// ---- Browser -> signaling -------------------------------------------------

export type BrowserMessage =
  | { type: "join"; room: string }
  | { type: "answer"; sdp: string }
  | { type: "candidate"; candidate: string; mid: string }
  | { type: "leave" };

// ---- Signaling -> browser -------------------------------------------------

export type ErrorCode =
  | "bad-message"
  | "bad-room"
  | "already-joined"
  | "not-joined"
  | "room-full"
  | "media-unavailable"
  | "media-lost"
  | "media-error";

export type ServerMessage =
  // `node` is the ID of the media server that carries this call.
  // `others` is how many people were already in the room (0 or 1).
  | { type: "joined"; room: string; peerId: string; node: string; others: number }
  | { type: "offer"; sdp: string }
  | { type: "candidate"; candidate: string; mid: string }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "left" }
  | { type: "error"; code: ErrorCode; message: string };

// ---- Signaling -> media server (the control link) -------------------------

export type MediaRequest =
  | { type: "join"; room: string; peer: string }
  | { type: "answer"; room: string; peer: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; candidate: string; mid: string }
  | { type: "leave"; room: string; peer: string };

// ---- Media server -> signaling --------------------------------------------

export type MediaEvent =
  | { type: "hello"; node: string }
  | { type: "offer"; room: string; peer: string; sdp: string }
  | { type: "candidate"; room: string; peer: string; candidate: string; mid: string }
  | { type: "state"; room: string; peer: string; state: string }
  | { type: "error"; room: string; peer: string; message: string };
