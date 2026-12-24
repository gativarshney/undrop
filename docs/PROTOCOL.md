# Message protocol

Undrop has two message links. Both carry JSON text over a WebSocket, one
JSON object per message, and every object has a `type` field.

```
browser  <-- link 1 -->  signaling  <-- link 2 (control link) -->  media server
browser  <----------- audio as WebRTC packets over UDP ---------->  media server
```

The browser never sends a message to the media server. Only audio packets
travel between those two.

The TypeScript types for every message are in `signaling/src/protocol.ts`.

## Link 1: browser and signaling

Address: `ws://localhost:8080/ws` (the web server passes it on to signaling).

### Browser to signaling

| Message | Meaning |
|---|---|
| `{"type":"join","room":"demo"}` | Put me in this room. A room name is 1 to 64 letters, digits, `-` or `_`. |
| `{"type":"answer","sdp":"..."}` | My SDP answer to the offer I was sent. |
| `{"type":"candidate","candidate":"candidate:...","mid":"audio"}` | One of my ICE candidates. |
| `{"type":"leave"}` | Take me out of the room. Closing the socket means the same. |

### Signaling to browser

| Message | Meaning |
|---|---|
| `{"type":"joined","room":"demo","peerId":"...","node":"media-1","others":0}` | You are in. `node` is the media server carrying the call. `others` is how many people were already there. |
| `{"type":"offer","sdp":"..."}` | The media server's SDP offer. Answer it. |
| `{"type":"candidate","candidate":"candidate:...","mid":"audio"}` | One of the media server's ICE candidates. |
| `{"type":"peer-joined"}` | The other person entered the room. |
| `{"type":"peer-left"}` | The other person left the room. |
| `{"type":"left"}` | Your leave was done. |
| `{"type":"error","code":"room-full","message":"..."}` | Something went wrong. `message` is written for a person to read. |

Error codes: `bad-message`, `bad-room`, `already-joined`, `not-joined`,
`room-full`, `media-unavailable`, `media-lost`, `media-error`.

## Link 2: signaling and media server (the control link)

Address: `ws://media-server:9000`, reachable only inside Docker. Signaling
connects and keeps retrying once a second until it gets through.

Every message except `hello` names a `room` and a `peer`. The peer ID is made
by signaling, a new one for every join.

### Signaling to media server

| Message | Meaning |
|---|---|
| `{"type":"join","room":"demo","peer":"p1"}` | Create a connection for this peer and send me its offer. |
| `{"type":"answer","room":"demo","peer":"p1","sdp":"..."}` | The browser's SDP answer. |
| `{"type":"candidate","room":"demo","peer":"p1","candidate":"candidate:...","mid":"audio"}` | One of the browser's ICE candidates. |
| `{"type":"leave","room":"demo","peer":"p1"}` | Close this peer's connection and forget it. |

### Media server to signaling

| Message | Meaning |
|---|---|
| `{"type":"hello","node":"media-1"}` | Sent once, right after signaling connects. Carries the node ID. |
| `{"type":"offer","room":"demo","peer":"p1","sdp":"..."}` | The SDP offer for this peer. |
| `{"type":"candidate","room":"demo","peer":"p1","candidate":"candidate:...","mid":"audio"}` | One ICE candidate of the media server. |
| `{"type":"state","room":"demo","peer":"p1","state":"connected"}` | The peer's connection changed state: `connecting`, `connected`, `disconnected`, `failed` or `closed`. |
| `{"type":"error","room":"demo","peer":"p1","message":"..."}` | A request could not be carried out. |

### Rules of the control link

- The media server adds and removes peers only when told to. It never drops a
  peer by itself.
- If the control link closes, the media server drops every call, and
  signaling tells every browser that its call has ended.
- A room holds at most two peers. Signaling refuses a third with `room-full`.
  The media server would refuse it too.

## Where a coordinator fits later

`pickMediaServer()` in `signaling/src/server.ts` is the one function that
decides which media server carries a room. Today it returns the only one.
With several media servers, each has its own control link and node ID, and
only that function changes.
