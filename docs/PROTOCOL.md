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
- **The coordinator** decides who is in which room and which media servers
  work for it, and keeps that in Redis.
- **A media server** carries audio. It does what the coordinator tells it.

The browser never sends a message to a media server. Only audio packets
travel between those two.

A room has a **primary** media server, which carries the call. A room can
also have a **standby**: a second media server that holds a second,
complete connection to every person in the room. Messages name the media
server they are about in `node`, so a browser can keep both apart.

The TypeScript types are in `signaling/src/protocol.ts` and
`coordinator/src/protocol.ts`.

## Link 1: browser and signaling

Address: `ws://localhost:8080/ws` (the web server passes it on to signaling).

Signaling can be told to accept fewer connections. Two settings are off
unless they are set, and one rule is always on:

- `ALLOWED_ORIGINS`: the web pages that may connect, separated by commas.
  A connection from any other page, or one that names no page at all, is
  refused with HTTP 403.
- `MAX_CLIENTS`: how many connections may be open at once. One more is
  refused with HTTP 503.
- A connection that is in no room is closed within a minute. It is
  checked every 20 seconds and closed at the third check in a row that
  finds it in no room. This one is always on.

### Browser to signaling

| Message | Meaning |
|---|---|
| `{"type":"join","room":"demo","warm":true}` | Put me in this room. A room name is 1 to 64 letters, digits, `-` or `_`. `warm` asks for a standby. It may be left out, which means no. It only counts for the first person in a room. |
| `{"type":"answer","node":"media-1","sdp":"..."}` | My SDP answer to the offer from this media server. |
| `{"type":"candidate","node":"media-1","candidate":"candidate:...","mid":"audio"}` | One of my ICE candidates, for my connection to this media server. |
| `{"type":"leave"}` | Take me out of the room. Closing the socket means the same. |

Signaling closes a connection that sends a message of more than 64 KB.

### Signaling to browser

| Message | Written by | Meaning |
|---|---|---|
| `{"type":"joined","room":"demo","peerId":"...","node":"media-1","standby":"media-2","others":0}` | coordinator | You are in. `node` is the primary. `standby` is the standby, or `null` if the room has none. `others` is how many people were already there. |
| `{"type":"offer","node":"media-1","sdp":"..."}` | coordinator | The SDP offer of that media server. Answer it. One comes from the primary and one from the standby. An offer from a media server you are already connected to means it started over: drop the old connection to it and answer the new offer. |
| `{"type":"candidate","node":"media-1","candidate":"candidate:...","mid":"audio"}` | coordinator | One ICE candidate of that media server. |
| `{"type":"moved","from":"media-1","node":"media-2"}` | coordinator | The media server `from` is gone. `node` is the primary now. Drop the connection to `from`. If `node` was your standby, you already have a connection to it, and it is no longer your standby. Otherwise an `offer` from `node` follows. You are still in the room. |
| `{"type":"standby","node":"media-3"}` | coordinator | Your standby is now `node`, and an `offer` from it follows. With `null`: the room has no standby at the moment. Drop the connection to any media server that is neither primary nor standby. |
| `{"type":"peer-joined"}` | coordinator | The other person entered the room. |
| `{"type":"peer-left"}` | coordinator | The other person left the room. |
| `{"type":"left"}` | signaling | Your leave was done. |
| `{"type":"error","code":"room-full","message":"..."}` | either | Something went wrong. `message` is written for a person to read. |

Error codes from signaling, which leave you where you were: `bad-message`,
`bad-room`, `already-joined`, `not-joined`, `unavailable`.

Error codes from the coordinator, after which you are not in a room:
`room-full`, `unavailable`, `media-lost`, `media-error`, `time-limit`.

`time-limit` means the call ran for as long as this system allows
(`MAX_CALL_SECONDS` of the coordinator). `unavailable` is also the answer
to a new room when the system already runs as many calls as it allows
(`MAX_ROOMS`). Joining a room that exists is never refused for that
reason. Both limits are off unless they are set.

## Link 2: signaling and coordinator

Address: `ws://coordinator:8082/signaling`, reachable only inside Docker.
Signaling connects and keeps retrying once a second.

### Signaling to coordinator

| Message | Meaning |
|---|---|
| `{"type":"hello","peers":[{"room":"demo","peer":"p1"}]}` | Sent first on every new connection: every peer signaling still has a browser for. |
| `{"type":"join","room":"demo","peer":"p1","warm":true}` | A browser wants to enter this room. Signaling made the peer ID, a new one for every join. `warm` is what the browser asked for. |
| `{"type":"answer","room":"demo","peer":"p1","node":"media-1","sdp":"..."}` | The browser's SDP answer for that media server. |
| `{"type":"candidate","room":"demo","peer":"p1","node":"media-1","candidate":"...","mid":"audio"}` | One of the browser's ICE candidates. |
| `{"type":"leave","room":"demo","peer":"p1"}` | The browser left, or its connection ended. |

### Coordinator to signaling

There is one message:

```json
{"type":"to-peer","peer":"p1","message":{"type":"offer","node":"media-1","sdp":"..."}}
```

It means: give `message` to the browser of this peer. Signaling does not
look inside `message`. With `"final":true` next to `message`, the peer is
no longer in a room, and signaling forgets it. The field `final` is only
present when it is true.

## Link 3: coordinator and media server (the control link)

Address: `ws://media-1:9000` (and `media-2`, `media-3`), reachable only
inside Docker. The coordinator connects to each one and keeps retrying once
a second.

Every message except `hello`, `heartbeat` and `crash` names a `room` and a
`peer`.

### Coordinator to media server

| Message | Meaning |
|---|---|
| `{"type":"join","room":"demo","peer":"p1"}` | Create a connection for this peer and send me its offer. A media server is not told whether it is the primary or the standby of a room. It does the same work for both. |
| `{"type":"answer","room":"demo","peer":"p1","sdp":"..."}` | The browser's SDP answer. |
| `{"type":"candidate","room":"demo","peer":"p1","candidate":"candidate:...","mid":"audio"}` | One of the browser's ICE candidates. |
| `{"type":"leave","room":"demo","peer":"p1"}` | Close this peer's connection and forget it. |
| `{"type":"crash"}` | End your process now, with no cleanup. Only obeyed by a media server started with `ALLOW_CRASH=1`. It exists to show a failure. |

### Media server to coordinator

| Message | Meaning |
|---|---|
| `{"type":"hello","node":"media-1","peers":[{"room":"demo","peer":"p1"}]}` | Sent first on every new connection: who it is, and every peer it holds. |
| `{"type":"heartbeat"}` | "I am alive." Sent every 250 ms (`HEARTBEAT_MS`). |
| `{"type":"offer","room":"demo","peer":"p1","sdp":"..."}` | The SDP offer for this peer. |
| `{"type":"candidate","room":"demo","peer":"p1","candidate":"candidate:...","mid":"audio"}` | One ICE candidate of the media server. |
| `{"type":"state","room":"demo","peer":"p1","state":"connected"}` | The peer's connection changed state: `connecting`, `connected`, `disconnected`, `failed` or `closed`. |
| `{"type":"error","room":"demo","peer":"p1","message":"..."}` | A request could not be carried out. |

## Rules

- A room holds at most two peers. The coordinator refuses a third with
  `room-full`. A media server would refuse it too.
- A new room goes to the running media server that works for the fewest
  rooms. Being the standby of a room counts as much as carrying it. When
  several are equal, the first in the configured order is taken. The
  second person in a room always goes where the first is.
- **A room is warm if its first person asked for it.** A warm room gets a
  standby, picked by the same placement rule from the other media
  servers. Every person in the room is joined on the primary and on the
  standby, sends their audio to both, and receives the other person's
  audio from both. If no second media server is running, the room has no
  standby until one comes back.
- A media server adds and removes peers only when told to.
- **A media server is treated as gone in three cases.** Its control link
  closes, which is what a dead process looks like. Or nothing arrives from
  it for 1000 ms (`HEARTBEAT_TIMEOUT_MS`), which is what a frozen process
  or a cut network looks like. In the second case the coordinator closes
  the link itself. Or the coordinator has just started, and the media
  server has still not said `hello` 5 seconds after the coordinator first
  tried to connect to it (`START_GRACE_MS` in
  `coordinator/src/media-node.ts`). The third case is for the rooms that
  a restarted coordinator read from Redis: they do not wait longer than
  that for a media server that is not there.
- **A room whose primary is gone is moved.** If the room has a standby that
  is running, the standby becomes the primary. The coordinator writes that
  to Redis and tells every peer `moved`. Nothing is sent to the media
  server: it holds everyone already. This is the warm path. Otherwise the
  coordinator picks another running media server by the placement rule,
  writes the room with its new primary to Redis, tells every peer `moved`,
  and sends the new media server a `join` for every peer. From there it is
  a normal call setup: offer, answer, candidates. This is the cold path.
  Either way the old media server gets a `leave` for every peer only if
  its link is open at that moment. That is the case when it restarted and
  has just said `hello`. Otherwise it is told when it connects again: its
  `hello` lists the peers it still holds, and it gets a `leave` for each
  one whose room it no longer works for.
- **A warm room that has no standby is given one** as soon as a media
  server is free for it: after its standby became the primary, after its
  standby failed, or when a media server comes back. The coordinator writes
  it to Redis, tells every peer `standby`, and sends the new standby a
  `join` for every peer. If Redis cannot be written, the room goes on
  without a standby. A standby that stops or goes silent never interrupts
  the call. An `error` that a standby reports for a peer is handled like
  one from the primary: that peer is taken out of the room with
  `media-error`.
- **A browser may switch to its standby before it is told.** The audio
  arrives over both connections. If the primary's has been silent for
  100 ms and the standby's has not stopped in that time, the browser
  plays the standby's. That changes nothing for anyone else. The room has
  a new primary only when the coordinator says `moved`.
- Offers and candidates from a media server that is neither primary nor
  standby of the room are dropped by the coordinator, and so are answers
  and candidates meant for it. A browser therefore never gets an old offer
  after a `moved`.
- If no other media server is running, or the move cannot be written to
  Redis, the room ends, and the people in it are told with `media-lost`.
- Rooms on other media servers are not touched by any of this.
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
| A room whose primary does not list it | The media server restarted and lost the call while the coordinator could not see it. The room is moved, as above. |
| A room whose standby does not list it | The standby restarted. It is sent the `join` messages again. The call is not touched. |
| A warm room without a standby, and a media server that just connected | The room is given a standby by the placement rule. Usually that is the media server that just connected. |

## What the page may ask the coordinator

`GET /api/state` on the web server is passed on to the coordinator's
`/state`.

```json
{"nodes":[{"id":"media-1","up":true,"rooms":1},{"id":"media-2","up":true,"rooms":0},{"id":"media-3","up":true,"rooms":0}],"room":null,"limits":{"rooms":0,"callSeconds":0},"heartbeats":[{"id":"media-1","silentMs":112,"limitMs":1000},{"id":"media-2","silentMs":31,"limitMs":1000},{"id":"media-3","silentMs":204,"limitMs":1000}],"writes":4}
```

`limits` is what this system allows: how many calls at once, and how long
one may last. 0 means no limit. The page shows them.

`rooms` counts the rooms a media server works for, as primary or as
standby.

`heartbeats` is for the picture on the page. `silentMs` is how long ago the
coordinator last got a message from that media server, in milliseconds. It
is `null` while the media server is not connected. `limitMs` is how much
silence is allowed before the coordinator gives up on it.

`writes` counts how many times the coordinator has written a room to Redis
or removed one, since it started. The page uses it to show a write: when
it asks again and the number has gone up, it draws one.

With `?room=demo` the answer also says which media servers work for that
room: `"room":{"name":"demo","node":"media-1","standby":"media-2","people":2}`.
`standby` is `null` if there is none. Rooms are never listed. Only someone
who already knows a room's name can ask about it.

`POST /api/crash?room=demo` is passed on to the coordinator's `/crash`. It
makes the primary media server of that room end its process, and answers
`{"node":"media-1"}`. It is how the page shows a real failure.

| Answer | Meaning |
|---|---|
| 200 | The media server was told to crash. |
| 403 | The coordinator was not started with `ALLOW_CRASH=1`. |
| 404 | No call is running in that room. |
| 429 | The last crash was less than two seconds ago, or that media server connected to the coordinator less than twelve seconds ago. |

These two addresses are the only parts of the coordinator a browser can
reach.

`GET /api/health` on the web server is passed on to signaling's
`/healthz`, not to the coordinator. Signaling answers 200 while it has its
link to the coordinator, and 503 while it has not.
