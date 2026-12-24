# Message protocol

Undrop has three message links. All three carry JSON text over a WebSocket,
one JSON object per message, and every object has a `type` field.

```
browser  <- link 1 ->  signaling  <- link 2 ->  coordinator  <- link 3 ->  media server (x3)
                                                     |
                                                   Redis
browser  <------------------ audio as WebRTC packets over UDP ------------>  media server
```

- **Signaling** is the door for browsers. It holds their WebSockets, checks
  what they send, and passes it on. It decides nothing.
- **The coordinator** decides who is in which room and which media server
  carries it, and keeps that in Redis.
- **A media server** carries audio. It does what the coordinator tells it.

The browser never sends a message to a media server. Only audio packets
travel between those two.

The TypeScript types are in `signaling/src/protocol.ts` and
`coordinator/src/protocol.ts`.

## Link 1: browser and signaling

Address: `ws://localhost:8080/ws` (the web server passes it on to signaling).

### Browser to signaling

| Message | Meaning |
|---|---|
| `{"type":"join","room":"demo"}` | Put me in this room. A room name is 1 to 64 letters, digits, `-` or `_`. |
| `{"type":"answer","node":"media-1","sdp":"..."}` | My SDP answer to the offer from this media server. |
| `{"type":"candidate","node":"media-1","candidate":"candidate:...","mid":"audio"}` | One of my ICE candidates, for my connection to this media server. |
| `{"type":"leave"}` | Take me out of the room. Closing the socket means the same. |

### Signaling to browser

| Message | Written by | Meaning |
|---|---|---|
| `{"type":"joined","room":"demo","peerId":"...","node":"media-1","others":0}` | coordinator | You are in. `node` is the media server carrying the call. `others` is how many people were already there. |
| `{"type":"offer","node":"media-1","sdp":"..."}` | coordinator | The SDP offer of that media server. Answer it. |
| `{"type":"candidate","node":"media-1","candidate":"candidate:...","mid":"audio"}` | coordinator | One ICE candidate of that media server. |
| `{"type":"peer-joined"}` | coordinator | The other person entered the room. |
| `{"type":"peer-left"}` | coordinator | The other person left the room. |
| `{"type":"left"}` | signaling | Your leave was done. |
| `{"type":"error","code":"room-full","message":"..."}` | either | Something went wrong. `message` is written for a person to read. |

Error codes from signaling, which leave you where you were: `bad-message`,
`bad-room`, `already-joined`, `not-joined`, `unavailable`.

Error codes from the coordinator, after which you are not in a room:
`room-full`, `unavailable`, `media-lost`, `media-error`.

## Link 2: signaling and coordinator

Address: `ws://coordinator:8082/signaling`, reachable only inside Docker.
Signaling connects and keeps retrying once a second.

### Signaling to coordinator

| Message | Meaning |
|---|---|
| `{"type":"hello","peers":[{"room":"demo","peer":"p1"}]}` | Sent first on every new connection: every peer signaling still has a browser for. |
| `{"type":"join","room":"demo","peer":"p1"}` | A browser wants to enter this room. Signaling made the peer ID, a new one for every join. |
| `{"type":"answer","room":"demo","peer":"p1","node":"media-1","sdp":"..."}` | The browser's SDP answer for that media server. |
| `{"type":"candidate","room":"demo","peer":"p1","node":"media-1","candidate":"...","mid":"audio"}` | One of the browser's ICE candidates. |
| `{"type":"leave","room":"demo","peer":"p1"}` | The browser left, or its connection ended. |

### Coordinator to signaling

There is one message:

```json
{"type":"to-peer","peer":"p1","message":{"type":"offer","node":"media-1","sdp":"..."},"final":false}
```

It means: give `message` to the browser of this peer. Signaling does not
look inside `message`. If `final` is true, the peer is no longer in a room,
and signaling forgets it.

## Link 3: coordinator and media server (the control link)

Address: `ws://media-1:9000` (and `media-2`, `media-3`), reachable only
inside Docker. The coordinator connects to each one and keeps retrying once
a second.

Every message except `hello` names a `room` and a `peer`.

### Coordinator to media server

| Message | Meaning |
|---|---|
| `{"type":"join","room":"demo","peer":"p1"}` | Create a connection for this peer and send me its offer. |
| `{"type":"answer","room":"demo","peer":"p1","sdp":"..."}` | The browser's SDP answer. |
| `{"type":"candidate","room":"demo","peer":"p1","candidate":"candidate:...","mid":"audio"}` | One of the browser's ICE candidates. |
| `{"type":"leave","room":"demo","peer":"p1"}` | Close this peer's connection and forget it. |

### Media server to coordinator

| Message | Meaning |
|---|---|
| `{"type":"hello","node":"media-1","peers":[{"room":"demo","peer":"p1"}]}` | Sent first on every new connection: who it is, and every peer it holds. |
| `{"type":"offer","room":"demo","peer":"p1","sdp":"..."}` | The SDP offer for this peer. |
| `{"type":"candidate","room":"demo","peer":"p1","candidate":"candidate:...","mid":"audio"}` | One ICE candidate of the media server. |
| `{"type":"state","room":"demo","peer":"p1","state":"connected"}` | The peer's connection changed state: `connecting`, `connected`, `disconnected`, `failed` or `closed`. |
| `{"type":"error","room":"demo","peer":"p1","message":"..."}` | A request could not be carried out. |

## Rules

- A room holds at most two peers. The coordinator refuses a third with
  `room-full`. A media server would refuse it too.
- A new room goes to the running media server that carries the fewest rooms.
  When several are equal, the first in the configured order is taken. The
  second person in a room always goes to the media server of the first.
- A media server adds and removes peers only when told to.
- **If a media server's control link closes, the coordinator treats that
  media server as gone.** Its rooms end, and the people in them are told
  with `media-lost`. Rooms on other media servers are not touched.
- **If the coordinator goes away, calls keep running.** Audio does not pass
  through it. A media server that has had no coordinator for 30 seconds
  (`CONTROL_GRACE_SECONDS`) drops its calls, because nobody is left who
  could ever tell it that a call has ended.

## Getting back in step after a restart

The two `hello` messages exist for this. Each lists what the sender really
has, and the coordinator compares it with what it has in Redis.

| The coordinator finds | What it does |
|---|---|
| A peer in its state that signaling does not list | The browser went away meanwhile. The peer is taken out of its room. |
| A peer signaling lists that is not in its state | Tells that browser its call was lost (`unavailable`, final). |
| A peer a media server lists that is not in its state | Sends that media server a `leave` for it. |
| A room it placed on a media server that the media server does not list | The media server restarted and lost the call. The room ends (`media-lost`). |

## What the page may ask the coordinator

`GET /api/state` on the web server is passed on to the coordinator's
`/state`. It is the only part of the coordinator a browser can reach.

```json
{"nodes":[{"id":"media-1","up":true,"rooms":1},{"id":"media-2","up":true,"rooms":0},{"id":"media-3","up":true,"rooms":0}],"room":null}
```

With `?room=demo` the answer also says which media server carries that room:
`"room":{"name":"demo","node":"media-1","people":2}`. Rooms are never
listed. Only someone who already knows a room's name can ask about it.
