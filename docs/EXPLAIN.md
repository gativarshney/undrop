# From clicking Join to hearing audio

This follows one person, Alice, from the moment she clicks Join until she
hears Bob. For each step it says what happens, where the code is, and what
would break without that step.

The message formats are in [PROTOCOL.md](PROTOCOL.md). The packets can be
watched with the method in [WIRESHARK.md](WIRESHARK.md).

## The parts

```
 Alice's browser                                             Bob's browser
      |  ^                                                       |  ^
      |  |  WebSocket, JSON (setup messages)                     |  |
      v  |                                                       v  |
   web server (nginx)  ---->  signaling (Node)  <----  web server (nginx)
                                   |  ^
                                   |  |  WebSocket, JSON
                                   v  |
                              coordinator (Node)  <---->  Redis
                               |  ^
                               |  |  WebSocket, JSON (the control link), one per media server
                               v  |
   audio over UDP  ---->  media-1   media-2   media-3  (C++)  <----  audio over UDP
```

There are two different roads. Setup messages travel over WebSockets,
through signaling and the coordinator. Audio travels over UDP, straight
between each browser and a media server. The two browsers never talk to
each other, and audio never passes through signaling or the coordinator.

The steps below follow one connection to one media server. A call normally
has two of them, to two media servers, built the same way at the same
time. The second one is the standby, and it has its own section further
down.

Each part has one job:

- **Signaling** is the door for browsers. It keeps their WebSockets and
  passes messages on. It decides nothing.
- **The coordinator** decides who is in which room and which media servers
  work for it, and writes that to Redis.
- **A media server** carries the audio of the calls it is given.

## Step 1. Signaling: asking to join

**What happens.** Alice clicks Join. The page opens her microphone, then
opens a WebSocket to `/ws` and sends `{"type":"join","room":"demo"}`.

Signaling checks the room name, makes a new random ID for Alice, and passes
the request to the coordinator. The coordinator checks that the room has
fewer than two people and picks a media server: the one Bob is already on,
or for a new room the one with the fewest calls. It writes the room to
Redis, answers `joined` with the name of the media server (`media-1`), and
tells that media server `{"type":"join","room":"demo","peer":"<id>"}` over
the control link.

**Where.**

- Page: the submit handler in `site/src/main.ts` calls `Call.join()` in
  `site/src/call.ts`. The microphone is opened in `openMicrophone()`.
- Web server: `site/nginx.conf` passes `/ws` on to signaling.
- Signaling: `handleBrowserMessage()` and `join()` in
  `signaling/src/server.ts`. The request leaves through
  `CoordinatorLink.send()` in `signaling/src/coordinator-link.ts`.
- Coordinator: `handleSignaling()` in `coordinator/src/server.ts` puts the
  request in the queue. `Coordinator.join()` in
  `coordinator/src/coordinator.ts` decides, with `pickNode()` for a new
  room. `RedisStore.save()` in `coordinator/src/store.ts` writes the room.
  The message to the media server leaves through `MediaNode.send()` in
  `coordinator/src/media-node.ts`.
- Media server: `ControlLink::accept()` in
  `media-server/src/control_link.cpp` receives it and calls
  `MediaServer::handle()`, which calls `MediaServer::join()` in
  `media-server/src/media_server.cpp`.

**Why it exists.** WebRTC can carry audio, but two machines cannot start a
WebRTC connection without first swapping some text: what they can send, where
they can be reached, and a fingerprint for the encryption. WebRTC does not
say how to swap it. Signaling is that missing piece. Without it the browser
and the media server would know nothing about each other.

**Why the browser does not talk to the media server directly.** There are
several media servers, and the coordinator picks one. Because browsers only
ever talk to signaling, that choice is made, and can later be changed, in
one place.

**Why the room is written to Redis before anyone is told.** If the
coordinator crashed right after telling Alice she is in, a new coordinator
would know nothing about her call. Written first, the call is on record
before it exists anywhere else.

## Step 2. The SDP offer and answer

**What happens.** The media server creates a connection object for Alice and
writes an **offer**. An offer is a block of text in a format called SDP. The
important lines of a real one:

```
m=audio 40001 UDP/TLS/RTP/SAVPF 111        one audio stream, payload type 111
a=mid:audio                                its name
a=sendrecv                                 it both sends and receives
a=rtpmap:111 opus/48000/2                  111 means Opus
a=fmtp:111 minptime=10;useinbandfec=1      settings for the Opus encoder
a=ssrc:3178879969 cname:undrop             "my packets to you will carry this SSRC"
a=ice-ufrag:PXk8                           ICE username   (used in step 3)
a=ice-pwd:pZKSoN2z...                      ICE password   (used in step 3)
a=fingerprint:sha-256 2F:76:DC:...         hash of my certificate (used in step 4)
a=setup:actpass                            I can be DTLS client or server
```

The offer goes media server -> signaling -> Alice's browser. The browser
reads it, attaches the microphone to the audio line, and writes an
**answer**: the same kind of text with its own ICE username and password,
its own fingerprint, `a=setup:active` (it will start the DTLS handshake), and
the SSRC it will send with. The answer goes back the same way.

**Where.**

- Media server: `MediaServer::createPeer()` builds the connection and the
  audio line. `setLocalDescription()` at the end of `MediaServer::join()`
  makes the offer, and the `onLocalDescription` callback in `createPeer()`
  sends it. The answer is applied in `MediaServer::answer()`.
- Coordinator: `Coordinator.nodeEvent()` adds the name of the media server
  to the offer and hands it to signaling for Alice. `Coordinator.answer()`
  passes her answer to that same media server.
- Signaling: `handleCoordinatorMessage()` gives the offer to the browser,
  and `relay()` passes the answer on. The answer carries the media server's
  name, so it reaches the one that made the offer.
- Page: `Call.acceptOffer()` in `site/src/call.ts`.

**Why it exists.** The two sides must agree before the first packet: which
codec, which payload type number means that codec, and how to recognise each
other's packets. Without the offer and answer, a packet with "payload type
111" would be meaningless bytes.

**Why the server makes the offer.** Whoever offers picks the numbers. The
server gives every browser the same offer, so every browser uses payload type
111 for Opus and no extra header fields. That is what lets a packet from
Alice be passed to Bob without changing its contents.

## Step 3. ICE: finding a path

**What happens.** Each side tells the other where it might be reachable.
Each such address is a **candidate**. Then both sides send small test
packets (STUN binding requests) to the other's candidates. A pair of
addresses that gets an answer is a working path.

The media server gives two candidates, both with its own UDP port (40001 for `media-1`, used in the examples here):

- `172.18.0.2`, the container's own address. Only reachable inside Docker.
- `127.0.0.1`, added on purpose. Docker publishes port 40001 there, so a
  browser on the host can reach it.

The browser tries both and uses what works.

**What the browser sends, and the mDNS finding.** Chromium does not put its
real local address in its candidate. For privacy it sends a random name:

```
candidate:502414417 1 udp 2113937151 4783f614-e89a-426e-a771-c265fe7e3900.local 50816 typ host
```

A `.local` name can only be looked up on the local network (the system is
called mDNS). What happened was checked in both setups, and it differs:

- **Test browser in a container.** The media server cannot look the name up.
  The connection still forms, because ICE does not need the name: the
  browser sends its test packet to `172.18.0.2:40001`, the media server sees
  where that packet came from, and uses that address. An address learned this
  way is called a **peer reflexive** candidate. The media server's log shows
  the path it ended up with, for example
  `path was local 172.18.0.2:40001 to remote 172.18.0.4:44335`.
- **Browser on Windows, with Docker Desktop.** Here the lookup worked.
  Running `getent hosts <name>.local` inside the media server container
  returned the PC's own network address. So the media server could also send
  its test packets straight to the browser. A packet capture shows both
  paths: the first test packets and the DTLS handshake go through
  `127.0.0.1:40001`, and a moment later the audio moves to the direct path.
  Both paths worked. The call does not depend on the lookup: the path through
  `127.0.0.1` was already working before the second one was found.

This was seen on one machine. On another setup the lookup may fail, and then
the first case applies.

**Where.**

- Media server: the port and the shared-port setting are at the top of
  `MediaServer::createPeer()`. The extra `127.0.0.1` candidate is sent in the
  `onLocalDescription` callback. The library's own candidates are sent in
  `onLocalCandidate`. Candidates from the browser arrive in
  `MediaServer::candidate()`. The addresses come from `ADVERTISED_IPS`, read
  in `media-server/src/config.cpp`.
- Page: `onicecandidate` in `Call.acceptOffer()` sends the browser's
  candidates. `Call.addCandidate()` applies the server's.

**Why it exists.** A machine often does not know which of its addresses the
other side can reach. A container knows only its container address. ICE
solves that by trying. Without ICE the browser would send audio to
`172.18.0.2`, which does not exist from Windows, and nothing would arrive.

**Why one port.** All calls on one media server share its one UDP port. Every STUN test packet
carries the two ICE usernames from the SDP, and the library uses them to
sort packets into the right connection. One port means Docker can publish
it before any call exists.

## Step 4. DTLS: agreeing on keys

**What happens.** Over the path that ICE found, the two sides do a DTLS
handshake. DTLS is the same idea as the lock in `https`, made to work over
UDP. Each side shows a certificate. Each side checks that the certificate's
hash equals the `a=fingerprint` line it received in the SDP. Then both
compute the same secret keys without ever sending them.

In a capture the handshake is four steps: Client Hello, Server Hello with
the certificate, the client's certificate and key exchange, and Finished.
The browser is the client.

**Where.** Entirely inside libdatachannel and the browser. No code in this
repository takes part. The only link to our code is the fingerprint line,
which travelled in the SDP through signaling in step 2.

**Why it exists.** Two reasons. Without keys, anyone on the path could
listen. And without the fingerprint check, anyone on the path could pretend
to be the media server. The fingerprint came over the signaling road and the
certificate comes over the audio road, so an attacker would have to control
both.

## Step 5. SRTP: encrypted audio packets

**What happens.** Alice's browser now sends an audio packet every 20
milliseconds. Each one is an RTP packet: a 12 byte header and about 80 bytes
of Opus audio. Before sending, the audio part is encrypted and a signature
is added, using the keys from step 4. That is SRTP. The header stays
readable.

When a packet reaches the media server, the library checks the signature and
decrypts it. Our code receives a plain RTP packet.

Beside the audio run small report packets (RTCP), encrypted the same way.
When Alice's browser sends a sender report, the media server answers with a
receiver report. That answer is what lets the browser show a round trip time.

**Where.** Encryption and decryption are inside libdatachannel. The report
handling is the `RtcpReceivingSession` attached to the track in
`MediaServer::createPeer()`.

**Why it exists.** Without SRTP the audio would cross the network as plain
Opus that anyone could record and play. Browsers refuse to do WebRTC without
it.

**Note.** The media server decrypts every packet and encrypts it again for
the other person. The call is encrypted on each hop, not from end to end.
The media server could listen. Every media server of this kind works like
that.

## Step 6. RTP forwarding

**What happens.** This is the part of the media server that this project
wrote. For each decrypted packet from Alice:

1. Find the room, and in it the other person (Bob).
2. If Bob's connection is not ready yet, drop the packet.
3. Rewrite three fields in the packet's header (see below).
4. Hand the packet to Bob's connection. The library encrypts it with Bob's
   keys and sends it.

The Opus audio inside is never decoded or changed.

**Where.**

- The track's `onMessage` callback in `MediaServer::createPeer()` calls
  `Room::forward()` in `media-server/src/room.cpp`.
- The rewriting is `RtpRewriter::rewrite()` in
  `media-server/src/rtp_rewriter.hpp`, with a unit test in
  `media-server/tests/rtp_rewriter_test.cpp`.

**What is rewritten, and the finding about SSRC and payload type.**

Every RTP packet carries an **SSRC** (a number that names its stream), a
**sequence number** and a **timestamp**. Alice's browser picks its own SSRC
and random starting numbers. Bob's browser was told in its offer to expect
one particular SSRC from the server.

Three versions of the forwarding code were run against the same five tests:

| What the server did | Result |
|---|---|
| Forwarded packets completely unchanged | All 5 tests passed |
| Rewrote only the SSRC | 1 test failed. The log filled with `SRTP protect error, status=10` |
| Rewrote SSRC, sequence number and timestamp (the code in the repository) | All 5 tests passed |

What this shows:

- **Payload type** needs no change. The server offered 111 to both browsers,
  so both use 111.
- **Chromium accepts an SSRC it was not told about**, as long as the payload
  type is one it knows. So forwarding unchanged works in this test. But when
  the sender changed (one person left and another joined), the listening
  browser's packet counter started again from zero: it treated the audio as
  a brand new stream. This depends on how one browser behaves.
- **Rewriting only the SSRC is the dangerous middle.** The new sender starts
  its sequence numbers somewhere random. If that is lower than the last
  number already sent under the same SSRC, the encryption layer sees what
  looks like an old packet being sent again and refuses it. That is the
  `status=10` error. It failed in one test and not another only because the
  starting numbers are random.
- **Rewriting all three** gives the listener one stream that continues
  without a jump, whoever is sending. In the test, the listener's counter
  kept counting across the change of sender.

The full rewrite is kept because it does not depend on a browser's
tolerance, and because later phases move a call between media servers, where
one continuous stream matters even more.

**Why it exists.** This step is the media server's whole job. Without it
each browser would send audio that nobody receives.

## Step 7. Playing it

**What happens.** Bob's browser receives the packets, checks and decrypts
them, puts them in the right order using the sequence numbers, decodes the
Opus, and plays it through an `<audio>` element. The stats panel reads the
browser's own counters once a second.

**Where.** `ontrack` in `Call.acceptOffer()` hands the stream to the page.
`onRemoteAudio` in `site/src/main.ts` plays it. `readAudioStats()` in
`site/src/stats.ts` reads the numbers.

## Leaving

Pressing Leave, closing the tab, reloading, or losing the network all end the
same way: the WebSocket to signaling closes, and `leave()` in
`signaling/src/server.ts` runs. It tells the coordinator, where
`Coordinator.leave()` removes the person from the room, updates Redis, tells
the other person (`peer-left`), and tells the media server, where
`MediaServer::leave()` closes that connection. When the last person leaves,
the room is removed from Redis. A browser that vanishes without closing
anything is found by a ping every 20 seconds.

The media server never removes anyone by itself. It is told. That keeps one
place in charge of who is in a call.

## Which media server carries a call

There are three media servers, `media-1`, `media-2` and `media-3`. They run
the same program and differ only in name and UDP port (40001, 40002, 40003).

A new room goes to the running media server that works for the fewest
rooms. When several are equal, the first one in the list wins, so on an
idle system the first room goes to `media-1`. The second person in a room
always goes where the first one is, because a media server can only pass
audio between people it holds itself.

That media server is the room's **primary**. If the first person asked for
it, the room also gets a **standby**: the least busy of the other media
servers. Being a standby counts as work, the same as carrying a call,
because a standby receives and forwards the same audio.

The code is `pickNode()` and `loadOf()` in `coordinator/src/coordinator.ts`.

## What is in Redis

One entry per running call, written by the coordinator:

```
undrop:room:demo   {"name":"demo","primary":"media-1","warm":true,"standby":"media-2","peers":["<alice>","<bob>"]}
undrop:rooms       the set of all room names
```

You can look while a call is running:

```
docker compose exec redis redis-cli smembers undrop:rooms
docker compose exec redis redis-cli get undrop:room:demo
```

**Why it exists.** The coordinator keeps the same facts in its own memory,
and reads Redis only when it starts. Redis is what makes a start after a
crash different from a first start: the new coordinator knows every call
the old one placed.

## When something stops

**The coordinator stops.** Calls keep running, because audio does not pass
through it. Nobody can join or leave until it is back. When it starts again
it reads the rooms from Redis. Signaling and every media server then connect
to it and each sends a `hello` that lists the peers it really holds. The
coordinator compares the lists with what Redis said and repairs the
differences, for example a person who closed their tab in the meantime.
This is `Coordinator.signalingHello()` and `Coordinator.nodeHello()`.

**A media server fails.** The calls it carried are moved to another media
server. The next two sections follow that step by step, first for a call
without a standby and then for a call with one.

**A media server is left without a coordinator.** It keeps its calls for 30
seconds and then drops them. With no coordinator, nobody could ever tell it
that a call has ended.

## When a media server fails: moving the call

Alice and Bob are talking through `media-1`. It dies. This is what happens
until they hear each other again. Nobody presses anything.

This section is about a call **without a standby**. It is the slower way,
and it is also what a call with a standby falls back to if its standby is
gone too.

### 1. Noticing

There are two ways a media server can be gone, and they look different.

**Its process died.** The operating system closes every connection the
process had, within milliseconds. The coordinator's control link to
`media-1` closes, and that is all the coordinator needs to know. This is
the `close` handler in `coordinator/src/media-node.ts`.

**It froze, or its network was cut.** Nothing closes. The connection just
goes quiet, and a quiet connection looks exactly like an idle one. For this
case every media server sends `{"type":"heartbeat"}` every 250 ms, from the
loop at the end of `main()` in `media-server/src/main.cpp`. The coordinator
restarts a timer on every message. If 1000 ms pass with nothing, it closes
the link itself (`MediaNode.heard()`), which leads to the same place as the
first case.

Both end in `Coordinator.nodeDown()`.

**Why not let the browsers notice?** A browser also sees that its audio
stopped. But silence alone does not tell it why: the other person's
browser may have stopped sending, or the network had a bad moment. And a
browser with one connection has nowhere to go until someone picks a new
media server for the whole room. So here the coordinator decides. With a
standby this changes, as the next section shows.

### 2. Choosing a new media server

`Coordinator.replacePrimary()` in `coordinator/src/coordinator.ts` picks
the least busy running media server, the same rule as for a new call, but
never the one that just failed. Say it picks `media-2`.

It writes the room to Redis with `media-2` as its media server, before
telling anyone. If there is no other media server, or Redis cannot be
written, the call ends and both people are told why.

### 3. Telling everyone

Three kinds of message go out, for each person in the room:

- To the browser: `{"type":"moved","from":"media-1","node":"media-2"}`.
- To `media-2`: `{"type":"join","room":"demo","peer":"<id>"}`. This is the
  same message as for a normal join. `media-2` does not know it is taking
  over a call.
- To `media-1`: a `leave`, in case it is alive after all and still holds
  the call. A media server that was only frozen needs this when it wakes up.

### 4. The browser connects again

In `site/src/call.ts`, `Call.primaryChanged()` handles `moved`. It reads
from the old connection when the last audio packet arrived, then closes
that connection. The room, the signaling WebSocket and the microphone stay
as they are.

`media-2` now sends an offer, exactly as in steps 2 to 5 at the top of this
document: offer and answer, ICE, DTLS, SRTP. `Call.openLeg()` answers it
with a new connection. Each connection to one media server lives in its own
object, a `Leg` in `site/src/leg.ts`, so nothing of the old one can leak
into the new one.

This is called a **cold reconnect**: nothing was prepared before the
failure, so the whole connection is built after it.

### 5. Audio is back

Bob's browser sends audio to `media-2` as soon as its new connection
stands, and `media-2` forwards it to Alice as soon as hers stands. So Alice
hears Bob again only when both have finished connecting.

`Call.watch()` looks at the new connection 50 times a second. When its
first audio packet is there, `Call.finishMove()` works out how long the
silence was. The page shows that number, and the measurements in
[RESULTS.md](RESULTS.md) are made of it.

### What can go wrong on the way

- **The old media server sends something late.** The coordinator drops
  offers and candidates from a media server the room has left, in
  `Coordinator.nodeEvent()`. So a browser never gets an old offer after a
  `moved`.
- **The new media server dies too.** The room is moved again, the same way.
- **The frozen media server wakes up.** It connects to the coordinator
  again and lists the people it still holds. The coordinator sees that the
  room is elsewhere now and tells it to drop them (`Coordinator.nodeHello()`).
- **The crashed media server starts again.** Docker restarts it. It comes
  back empty and gets new calls like any other.

## The standby: a second connection that is already there

The cold reconnect has two slow parts. Building a connection takes a
fixed list of steps. And a frozen media server is only noticed after a
full second of silence. The standby removes both.

### What a call with a standby looks like

When Alice joins a warm room, the coordinator answers with two names:

```json
{"type":"joined","room":"demo","peerId":"...","node":"media-1","standby":"media-2","others":0}
```

It sends a `join` for her to both media servers. Each makes her an offer,
and her browser answers both. So steps 2 to 5 at the top of this document
run twice, side by side, and she ends up with two complete connections.
The same happens for Bob.

From then on:

- Alice's microphone is sent over both connections.
- `media-1` forwards it to Bob, and so does `media-2`. Bob receives
  Alice's audio twice.
- Bob's browser plays one of the two and keeps the other silent.

The media servers do not know which of them is the primary. They get the
same messages and do the same work. Only the coordinator and the browsers
know, and the C++ code did not change for this at all.

In the browser, `Call` in `site/src/call.ts` keeps a map of connections by
media server name, and `site/src/main.ts` keeps one audio player for each.
Both players run all the time. The one that is not chosen is muted. So
switching is two mute switches, and no player has to start.

### When the primary crashes

The coordinator notices as before: the control link closes. Then
`replacePrimary()` sees that the room has a standby that is running:

1. It writes the room to Redis with `media-2` as primary.
2. It tells both browsers `{"type":"moved","from":"media-1","node":"media-2"}`.
3. It sends **nothing** to `media-2`. It has held both people all along.

In the browser, `primaryChanged()` finds that it already has a connection
to `media-2`. It unmutes that player, mutes the other, and closes the dead
connection. There is no offer, no ICE, no DTLS. They happened minutes ago.

### When the primary freezes

This is where the standby helps most. The coordinator still needs up to a
second to be sure, and it should: moving calls because of a short hiccup
would be worse than waiting.

The browser does not have to wait for it. `Call.watch()` reads the
counters of both connections 50 times a second. If no packet has arrived
over the primary for 100 ms, and packets kept arriving over the standby
for all of that time, it plays the standby. Nobody is asked.

"For all of that time" matters. The first version of this rule said
"packets are arriving over the standby", and one packet was enough. That
was a bug. When the second person joins, their first packet reaches the
two connections a few milliseconds apart. If the standby's came first,
the page saw "primary silent, standby has audio" and played the standby,
for the rest of the call, without knowing it. Nobody heard a difference,
because both carry the same audio. But from then on a frozen standby
would have meant real silence, and a failed primary was not counted as a
move. The measurement found it: one trial waited for a move that the page
never reported. Now each connection remembers since when its audio has
been coming without a break (`Leg.steadySince`), and the standby is only
played once that is at least as long as the primary's silence.

Why is that safe, when the coordinator must be so careful? Because the
browser's switch changes nothing for anybody else, and it can be undone.
Both connections carry the same call. If the primary was only slow and its
audio comes back, the browser goes back to it and counts a false alarm. If
it really is dead, the coordinator's `moved` arrives a moment later and
makes it official. The move is only recorded then.

And the silence itself gives the browser an answer it did not have before.
With one connection, silence could mean "the other person stopped
sending". With two, silence on one and audio on the other can only mean
that one media server has a problem.

### After the switch

The room has used up its standby, so `giveStandby()` picks a new one from
the media servers that are left, writes it to Redis, and tells both
browsers `{"type":"standby","node":"media-3"}`. `media-3` gets a `join`
for each person and makes them offers. A few hundred milliseconds later
the call is as safe as it was before. The test crashes two primaries in a
row to check that.

If the **standby** fails instead, the call is not touched at all. The room
just gets a new standby the same way.

### What it costs

Everything is sent twice and received twice, and two media servers work
for one call instead of one. For audio that is small. For video it would
not be, and a real system would think harder about it. The measured
traffic is in [RESULTS.md](RESULTS.md).

### What a small detail in the measurement teaches

A browser does not count packets fresh every time it is asked. Chromium
keeps a statistics report for up to 50 ms and hands the same one out
again. With the counters read 50 times a second, most readings are a
little old. An old reading's "last packet" can be two packets behind the
truth, and the silence of a switch is only a few tens of milliseconds
long, so that error would have been as big as the result. Every reading
therefore carries the time it was made (`Arrival.readAt` in
`site/src/leg.ts`), and `Call.arrivalAfter()` waits for one made after the
move began. It waits after the audio is switched, never before.

### Trying it

On the page at `http://localhost:8080`, in a call between two tabs, press
**Crash the media server carrying this call**. With the box "Keep a second
connection ready on another server" ticked, the standby takes over. Untick
it in both tabs before joining to see a cold reconnect instead. The page
shows the silence and which of the two happened. The page asks the coordinator, the coordinator
tells that media server to end its process, and the media server calls
`_Exit`, which stops it on the spot with no cleanup (`MediaServer::crash()`).
Everything after that is the system reacting to a real failure.

To freeze one instead, find it in the drawing and run for example
`docker compose pause media-1`, and later `docker compose unpause media-1`.

## What RTCP does and does not do here

- The media server answers each browser's sender reports with receiver
  reports. So a browser knows the round trip time to the media server and
  how many of its packets arrived there.
- Receiver reports from a listening browser are read by the library and
  dropped. Nothing acts on them.
- Sender reports are not passed from one browser to the other. The listening
  browser therefore has no `remote-outbound-rtp` statistics. Audio plays
  without them.
- The numbers in the stats panel (packets received, packets lost, jitter)
  are measured by the browser itself from the packets it gets, so they work.
