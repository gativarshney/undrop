# Decisions

Every real choice in this project is written down here: what was chosen, what
was rejected, and why. Newest entries are at the bottom of each section.

## Website

### 2026-12-24: The website is plain HTML, CSS and one small script

- **Chosen:** three static files in `site/` (`index.html`, `styles.css`,
  `failover.js`). No framework and no build step.
- **Rejected:** Next.js, or any other framework with a build.
- **Why:** the site is one page of text and one diagram. It has no data to
  load and no second page to route to, so a framework would add a build, a
  `node_modules` folder and regular dependency updates without giving anything
  back. Static files also keep the Vercel setup as it is: Vercel serves
  `site/` as it stands and every push to `main` is live in a few seconds.
- **Cost:** if the site later needs many pages or live data (for example,
  measured results pulled from a file), this choice should be looked at again.

### 2026-12-24: The diagram on the website is a drawing, not a live demo

- **Chosen:** the "crash the server" button on the site only changes a
  drawing in the browser. The pauses in it are fixed numbers in
  `site/failover.js`.
- **Rejected:** connecting the page to a real running system.
- **Why:** there is no public server to connect to, and the system itself is
  not built yet. The page says clearly that it is a drawing and that the
  pauses are not measurements, so it does not claim a result.

## Repository

### 2026-12-24: Text files use LF line endings on every machine

- **Chosen:** a `.gitattributes` file with `* text=auto eol=lf`.
- **Rejected:** leaving line endings to each machine's git settings.
- **Why:** the files are copied into Linux containers. On Windows, git can
  check files out with CRLF line endings, and a config file or script with
  CRLF can fail inside a container in ways that are hard to spot.

## Media server

### 2026-12-24: libdatachannel v0.25.0, built in its own Docker layer

- **Chosen:** the Dockerfile clones libdatachannel at tag `v0.25.0`, checks
  that the commit is `af4d275e6a61ba3da7ed83dec8d2edb63f51a2bc`, builds it
  and installs it. Our CMake project then finds it with `find_package`.
- **Rejected:** a git submodule, and CMake `FetchContent`.
- **Why:** the library takes a few minutes to compile. As its own Docker
  layer it is compiled once and cached, and a change to our code rebuilds in
  seconds. With `FetchContent` the library would be part of our build and
  would be recompiled whenever our source layer changes. A submodule would
  put a second repository inside this one for no gain.
- **Why the commit check:** a tag can be moved later. A commit hash cannot.

### 2026-12-24: C++17, Debian bookworm, OpenSSL, the library as a shared object

- **Chosen:** `debian:bookworm-slim` for build and run, the library's default
  build (shared library, OpenSSL, its bundled libjuice, usrsctp and libsrtp).
  The final image has no compiler and runs as user `nobody`.
- **Rejected:** Alpine (musl libc is one more thing that can differ), static
  linking, and the library's other TLS and ICE back ends.
- **Why:** the defaults are what the library's own tests use.

### 2026-12-24: The media server makes the SDP offer, the browser answers

- **Chosen:** on "join" the server creates the connection and the offer.
- **Rejected:** the browser makes the offer.
- **Why:** the one who offers picks the numbers. The server offers Opus as
  payload type 111 and no RTP header extensions to every browser, so both
  sides of a call use the same payload type and a packet can be forwarded
  without touching it. It also matches how the library's own SFU example
  works.

### 2026-12-24: One audio track per browser, used in both directions

- **Chosen:** each browser's connection has a single `sendrecv` audio line.
- **Rejected:** one line for sending and another for receiving.
- **Why:** one line is the smallest possible SDP, and nothing has to be
  renegotiated when the other person joins or leaves. The connection simply
  starts or stops getting packets.

### 2026-12-24: One fixed UDP port (40000) for all calls

- **Chosen:** `portRangeBegin = portRangeEnd = 40000` with
  `enableIceUdpMux = true`. All connections share the port. The library sorts
  incoming packets by the ICE username in them.
- **Rejected:** a range of ports, one per connection.
- **Why:** Docker has to publish the port before any call exists, so the
  number must be known in advance. One port is also one firewall rule.

### 2026-12-24: Extra candidates are added for the advertised addresses

- **Chosen:** the media server sends its real ICE candidates (the
  container's own IP) and adds one more candidate for every address in
  `ADVERTISED_IPS`, by default `127.0.0.1`, all with port 40000.
- **Rejected:** (1) rewriting candidates in the signaling server, (2)
  replacing the real candidate instead of adding to it, (3) advertising a
  host name such as the compose service name.
- **Why:** two kinds of browser must work. A browser on Windows can only
  reach the port that Docker publishes on `127.0.0.1`. The test browser runs
  in a container and reaches the media server at its container IP. Sending
  both candidates lets ICE try both and keep the one that answers, so both
  cases work at the same time with no setting to change. The address belongs
  to the media server's own configuration because later there will be several
  media servers, each with its own address. An ICE candidate carries an IP
  address, so a host name was not used.

### 2026-12-24: Forwarded RTP gets a new SSRC, sequence number and timestamp

- **Chosen:** `RtpRewriter` rewrites three header fields of every forwarded
  packet so that each browser receives one stream with one SSRC and numbers
  that never jump. The audio itself (the Opus payload) is not touched.
- **Rejected:** (1) forwarding packets unchanged, (2) rewriting only the
  SSRC, as the library's example does.
- **Why:** each browser is told in the offer to expect one SSRC. The sending
  browser picks its own SSRC and random starting numbers. When a person
  leaves and another joins, the numbering starts somewhere else. If the new
  sequence number is lower than the last one sent, SRTP sees a replayed
  packet and refuses to encrypt it: libdatachannel's `sendMedia` throws on
  that error. Renumbering removes the problem. There is a unit test for it
  in `media-server/tests/rtp_rewriter_test.cpp`.

### 2026-12-24: RTCP is handled per hop and is not forwarded

- **Chosen:** the library's `RtcpReceivingSession` sits on every track. When
  a browser sends an RTCP sender report, the server answers it with a
  receiver report. Receiver reports from the listening browser are read and
  dropped. Sender reports are not forwarded to the listener.
- **Rejected:** forwarding RTCP from end to end with rewritten SSRCs and
  timestamps.
- **Why:** it is the smallest thing that keeps each browser's statistics
  working for its own hop, and an audio call needs no more to play.
- **Cost:** the listening browser gets no sender reports, so its
  `remote-outbound-rtp` statistics are missing. The server does nothing with
  loss reports. This should be looked at again when recovery is measured.

### 2026-12-24: The media server is told who is in a call, it never decides

- **Chosen:** peers are added on "join" and removed on "leave". If a
  browser's connection fails, the server reports the state and keeps the peer
  until it is told to remove it. If the control link itself is lost, the
  server drops every call.
- **Rejected:** the media server removing peers by itself after a timeout.
- **Why:** there must be one place that knows who is in a call. Today that
  is signaling, later the coordinator. Two places deciding would disagree.

### 2026-12-24: The control link is a WebSocket with JSON, and signaling dials it

- **Chosen:** the media server listens on TCP 9000 with the WebSocket server
  that libdatachannel already contains. Signaling connects to it. Messages
  are JSON text, described in `docs/PROTOCOL.md`. JSON is parsed with
  nlohmann/json from the Debian package.
- **Rejected:** the media server dialing signaling, gRPC, plain HTTP, and a
  hand-made TCP format.
- **Why:** no extra library is needed, the messages can be read by eye in
  the logs, and retrying a connection is easier to write in TypeScript than
  in C++. A coordinator will later keep a list of media server addresses and
  dial each one the same way. Port 9000 is not published outside Docker.

### 2026-12-24: Locking and object lifetime rules in the media server

- **Chosen:** one mutex guards the map of rooms and each room has its own
  mutex. The packet path takes only the room's mutex, and only long enough to
  renumber the packet and pick the target. Encrypting and sending happen
  outside any lock. Library callbacks capture room and peer IDs as strings,
  never a pointer to a `Peer`. Connections are closed and destroyed on the
  control thread, never inside their own callbacks.
- **Rejected:** one big lock around everything.
- **Why:** packets arrive on the library's threads while joins and leaves
  arrive on another. A big lock would make every packet wait for every other
  packet, and holding a lock while calling into the library invites
  deadlocks.

## Signaling server

### 2026-12-24: Node 24, TypeScript, and the `ws` package as the only dependency

- **Chosen:** a single Node process with `ws` for WebSockets. Versions are
  pinned exactly in `package.json` and in `package-lock.json`.
- **Rejected:** socket.io (its own protocol on top of WebSocket, not needed
  here) and a web framework such as Express (there is one HTTP route).
- **Why:** the server relays about ten kinds of small messages. Fewer parts
  means every line can be read and explained.

### 2026-12-24: The two-person limit is enforced in signaling

- **Chosen:** signaling counts the people in a room and answers a third join
  with the error `room-full` and a sentence a person can read.
- **Rejected:** letting the media server be the only one to refuse.
- **Why:** signaling is the one that talks to the browser, so it can give a
  clear message at once. The media server also refuses a third peer, as a
  second check.

### 2026-12-24: A new peer ID for every join

- **Chosen:** signaling makes a random UUID each time a browser joins, even
  if the same tab left a moment ago.
- **Rejected:** one ID per browser connection.
- **Why:** messages about an earlier join can still be on their way. With a
  fresh ID they match nobody and are dropped, so they can never be applied to
  the new connection by mistake.

### 2026-12-24: One function chooses the media server

- **Chosen:** `pickMediaServer(room)` in `signaling/src/server.ts`.
- **Why:** Phase 2 adds more media servers and a coordinator. This is the one
  place that has to change then.

### 2026-12-24: Dead browser connections are found with a ping every 20 seconds

- **Chosen:** signaling pings each browser socket every 20 seconds and closes
  one that did not answer the previous ping. Any close, for any reason, runs
  the same `leave` code.
- **Rejected:** relying on the browser to say goodbye.
- **Why:** a closed tab or a reload closes the socket, but a laptop that
  loses its network says nothing. The ping finds those within 40 seconds.
  The pings also keep the socket from looking idle to the web server in
  front of it.

### 2026-12-24: If the media server goes away, its calls end

- **Chosen:** when the control link drops, signaling sends every browser the
  error `media-lost` and forgets the rooms.
- **Rejected:** trying to rebuild the calls.
- **Why:** rebuilding calls after a crash is the whole subject of Phases 3
  and 4. Phase 1 only makes sure nothing is left half alive.

### 2026-12-24: Signaling is "healthy" only when it can reach the media server

- **Chosen:** `GET /healthz` answers 200 only while the control link is up.
  Docker Compose waits for that before it starts the web server.
- **Why:** it gives a correct start order without any sleep or retry in the
  compose file.

## Browser client

### 2026-12-24: Plain TypeScript and HTML, compiled with `tsc`, no bundler

- **Chosen:** three TypeScript files compiled to JavaScript modules that the
  browser loads directly.
- **Rejected:** a framework, and a bundler such as Vite or esbuild.
- **Why:** the page has one form and one panel. With no bundler, the files
  the browser runs match the source files one to one.

### 2026-12-24: The page and the signaling WebSocket share one address

- **Chosen:** nginx serves the page on port 8080 and passes `/ws` on to the
  signaling container.
- **Rejected:** publishing a second port for signaling.
- **Why:** the browser then needs one TCP address, `http://localhost:8080`.
  A browser only allows the microphone on `https` or on `http://localhost`,
  and this keeps everything on localhost. Signaling is still its own process
  in its own container.

### 2026-12-24: A test tone mode, `?source=tone`

- **Chosen:** with `?source=tone` in the address, the page sends a steady
  440 Hz tone made in the browser instead of the microphone.
- **Why:** a call can then be checked on a machine with no microphone, and
  two tabs can be told apart from silence without talking into them.

### 2026-12-24: Mute keeps the packets flowing

- **Chosen:** Mute sets `enabled = false` on the microphone track. The
  browser keeps sending packets, but they carry silence.
- **Rejected:** removing the track or changing the SDP.
- **Why:** nothing has to be renegotiated, and the counters in the stats
  panel keep rising, which shows that the connection is alive.

### 2026-12-24: Messages are handled strictly in order

- **Chosen:** the client handles one signaling message at a time and keeps
  candidates that arrive before the offer has been applied.
- **Why:** applying the offer takes several asynchronous steps. Without the
  queue, a candidate could be handled in the middle of them and be lost.

### 2026-12-24: No automatic reconnect in Phase 1

- **Chosen:** if the connection fails, the page says so and returns to the
  "not in a room" state.
- **Why:** reconnecting is Phase 3. A hidden retry here would blur what the
  later phases measure.

## Docker Compose

### 2026-12-24: Two published ports, both on 127.0.0.1

- **Chosen:** `127.0.0.1:8080` (TCP, page and signaling) and
  `127.0.0.1:40000` (UDP, audio).
- **Rejected:** publishing on all network interfaces, which is Docker's
  default when no address is given.
- **Why:** nothing here has a login. Binding to 127.0.0.1 keeps it reachable
  from this machine only.

### 2026-12-24: Start order comes from health checks

- **Chosen:** the web server waits for signaling to be healthy, and
  signaling is healthy only when its link to the media server is up.
- **Rejected:** fixed sleeps.
- **Why:** the stack is ready exactly when `docker compose up --wait`
  returns, on a fast or a slow machine.

### 2026-12-24: A failed microphone request ends the join cleanly

- **Chosen:** `Call` keeps one flag, `active`, that is true from the start of
  `join()` until `end()` has cleaned up. Every way a join can fail goes
  through `end()`, which always tells the page.
- **Rejected:** working out "was there a call?" from whether the socket or
  the microphone stream exists.
- **Why:** the first version did the second thing. If the microphone could
  not be opened, neither existed yet, so the page was never told and stayed
  on "Asking for the microphone" with Join switched off. The automated test
  found it. There is now a test for a refused microphone.

## Tests

### 2026-12-24: Playwright with Chromium and a fake microphone

- **Chosen:** `@playwright/test` 1.66.1 in the official Playwright Docker
  image, which already contains Chromium. Chromium is started with
  `--use-fake-device-for-media-stream` (a fake microphone that beeps) and
  `--use-fake-ui-for-media-stream` (answers the permission question).
- **Rejected:** installing browsers on the developer's machine, and testing
  the servers with hand-written fake WebRTC clients.
- **Why:** a real browser is the only client that matters. In a container the
  test runs the same on any machine and installs nothing on it.

### 2026-12-24: What "hearing each other" means in the test

- **Chosen:** the test reads the browser's own statistics (`getStats`). For
  10 seconds, once a second, the count of received audio packets must be
  higher than at the sample before. At the end, `totalAudioEnergy` must be
  above zero and must have risen.
- **Rejected:** only checking that the connection state is "connected", or
  only checking the packet count at the end.
- **Why:** a connection can be "connected" while no audio flows, and a single
  final count would hide a pause in the middle. Audio energy above zero shows
  the packets carry sound and not silence.

### 2026-12-24: No retries, one test at a time

- **Chosen:** `retries: 0` and `workers: 1`.
- **Why:** a test that passes only on a second try is a failure that should
  be seen. Running one at a time keeps the timing of one test from disturbing
  another.

### 2026-12-24: The test browser shares the web server's network

- **Chosen:** the `tests` service has `network_mode: "service:client"`, so
  the browser opens `http://localhost:8080`, the same address a person uses.
- **Rejected:** (1) opening `http://client:8080` with Chromium's
  `--unsafely-treat-insecure-origin-as-secure` flag, (2) serving the page
  over https with a self-signed certificate.
- **Why:** a browser offers the microphone only to pages on https or on
  localhost. Option 1 was tried first: with Chromium 161 in the Playwright
  image the page was still not treated as secure and `navigator.mediaDevices`
  did not exist. Option 2 adds certificates that nothing else needs.
- **Cost:** in the test, audio goes from container to container. The path
  through the port that Docker publishes on 127.0.0.1, which a browser on
  the host uses, is not covered by the automated test. It was checked by
  hand.

### 2026-12-24: The test is a compose service with a profile

- **Chosen:** `tests` is in `docker-compose.yml` under the profile `test`,
  and is run with `docker compose run --rm tests`.
- **Why:** `docker compose up` does not start it, but running it brings up
  everything it needs and waits for the health checks.

## Changes after reviewing the first version

### 2026-12-24: Opus is asked for as mono speech, not stereo music

- **Chosen:** the offer lists Opus with `minptime=10;useinbandfec=1`.
- **Rejected:** libdatachannel's default Opus settings, which add `stereo=1`
  and `maxaveragebitrate=96000`.
- **Why:** this is a voice call. A packet capture of the first version showed
  269 bytes of audio in each packet, about 107 kbit/s in each direction,
  because the default settings invite the browser to send stereo at a high
  bitrate. Speech needs far less. It will also matter when many calls are run
  at once in a later phase.

### 2026-12-24: A new room enters the map only together with its first peer

- **Chosen:** `MediaServer::join` builds the peer first and puts a new room in
  the map only after the peer was added to it.
- **Why:** in the first version the room was put in the map first. If
  building the peer had thrown an exception, an empty room would have stayed
  in the map for ever.

### 2026-12-24: A replaced control connection is ignored

- **Chosen:** when a new signaling connection arrives, messages still coming
  from the old one are dropped.
- **Why:** the old connection's calls are dropped at that moment. A late
  "join" from it would create a peer that nobody would ever remove.

### 2026-12-24: Browser messages are limited to 64 KB

- **Chosen:** signaling sets `maxPayload` to 64 KB on its WebSocket server.
- **Rejected:** the `ws` default of 100 MB.
- **Why:** the largest real message, an SDP answer, is about 1 KB. There is
  no reason to let anyone make the server hold 100 MB for one message.

### 2026-12-24: The client ties every message to the call it came from

- **Chosen:** a queued message is handled only if its WebSocket is still the
  current one, and a second offer during one call is ignored.
- **Why:** messages are handled one at a time from a queue. Without the check
  a message that was still waiting when a call ended could, in theory, be
  applied to the next call.

### 2026-12-24: The full RTP rewrite stays, after testing two simpler versions

- **Chosen:** keep rewriting SSRC, sequence number and timestamp.
- **Tested and rejected:** (1) forwarding packets unchanged, (2) rewriting
  only the SSRC. Each was built and run against the same five tests.
- **What was seen:** unchanged forwarding passed all five tests. Chromium
  accepts an SSRC it was not told about when the payload type is known, but
  it treats a new sender as a new stream and its counters start again.
  Rewriting only the SSRC failed one test with `SRTP protect error,
  status=10`: a new sender's sequence number was lower than the last one
  sent, and the encryption layer refused it as a repeat.
- **Why keep the full rewrite:** it does not lean on one browser's tolerance,
  the listener gets one unbroken stream, and later phases move a call from
  one media server to another, where an unbroken stream matters more.

### 2026-12-24: The connection does not depend on resolving the browser's `.local` name

- **Chosen:** nothing is done to resolve or replace the browser's mDNS
  candidate. The media server's own candidates are enough.
- **What was seen:** in the container test the name cannot be resolved, and
  the media server learns the browser's address from the first test packet
  it receives. On Windows with Docker Desktop the name did resolve, and ICE
  ended up on a direct path. In both cases the call formed.
- **Why:** ICE only needs one side to be able to reach the other.

## One web page for the whole product

### 2026-12-24: The site and the call page are the same page

- **Chosen:** the call page moved from `client/` into `site/`. There is one
  page. It explains the project and it is the page calls are made from.
  Docker serves it at `http://localhost:8080`, and the same files are
  published at https://undrop.vercel.app.
- **Rejected:** keeping a landing page and a separate call page.
- **Why:** a visitor should be able to use the product on the site, not only
  read about it. With one page there is one copy of the call code, and what
  the public sees can never drift away from what is tested.

### 2026-12-24: The backend address comes from one small file

- **Chosen:** `site/static/config.js` sets `window.UNDROP_BACKEND`. Empty
  means "no backend". `"same-origin"` means the page was served next to a
  backend. A `wss://` address means a public backend. The Docker image puts
  its own copy of the file in place (`site/docker/config.js`).
- **Rejected:** building the address into the compiled code, and one build
  per place.
- **Why:** the compiled files are then identical everywhere. Pointing the
  public page at a public server later is a one line change.

### 2026-12-24: `?backend=` in the address bar only accepts this computer

- **Chosen:** `?backend=ws://localhost:8080/ws` lets the public page talk to
  a system on the visitor's own computer. Any other host is ignored.
- **Rejected:** accepting any address there.
- **Why:** a link is easy to send to someone. If any address were accepted,
  a crafted link to the real site could send that person's microphone to a
  stranger's server while the page looked genuine.

### 2026-12-24: Without a backend the page shows a simulation, and says so

- **Chosen:** with no backend the page shows the drawing of a call moving
  between servers, under a line that starts with the word "Simulation". With
  a backend that section is replaced by the real controls under a line that
  starts with "Live".
- **Rejected:** hiding the interactive part until a public server exists, and
  showing the drawing without a label.
- **Why:** a visitor should see the idea at once, and must never mistake a
  drawing for the running system. The page also lists what was really
  tested, with the date, and what is not built.

### 2026-12-24: The public site is built by `npm run build`

- **Chosen:** `site/vercel.json` tells the host to run `npm run build` and
  publish `site/dist`. The build copies `site/static` and compiles
  `site/src` with `tsc`. The Docker image runs the same command.
- **Rejected:** committing compiled JavaScript, and writing the page's code
  in plain JavaScript to avoid a build.
- **Why:** compiled files in the repository go stale and hide the real
  source. TypeScript catches mistakes in the call code before a browser
  runs it.

## Coordinator, three media servers and Redis

### 2026-12-24: The coordinator is its own service, written in TypeScript

- **Chosen:** a separate `coordinator/` service in TypeScript. It is the only
  thing that talks to the media servers. Signaling keeps the browsers'
  WebSockets and passes everything on.
- **Rejected:** putting the decisions inside signaling. Writing the
  coordinator in C++ or Go.
- **Why separate:** the two have different jobs and fail differently.
  Signaling holds one socket per browser, so restarting it cuts every browser
  off. The coordinator holds no browser socket, so it can be restarted while
  calls run, and that is tested.
- **Why TypeScript:** the coordinator only moves small JSON messages and
  never touches an audio packet, so speed is not the concern. It shares its
  message style with signaling, and one less language keeps the project
  readable.

### 2026-12-24: Signaling passes the coordinator's messages on unread

- **Chosen:** the coordinator sends `{"type":"to-peer","peer":...,"message":...}`
  and signaling gives `message` to that browser without looking inside. A
  `final` flag says the peer is out of its room.
- **Rejected:** one message type on this link for each thing a browser can
  be told.
- **Why:** every new thing the coordinator wants to tell a browser would
  otherwise need a change in signaling too. Now signaling does not change
  when the coordinator learns something new.

### 2026-12-24: Offers, answers and candidates name their media server

- **Chosen:** `offer`, `answer` and `candidate` carry a `node` field in both
  directions.
- **Rejected:** leaving it out while a browser has one connection.
- **Why:** an answer must reach the media server whose offer it answers.
  With several media servers the browser has to say which one it means.
  The later phases, where a browser talks to two media servers, need it too.

### 2026-12-24: Call state is one JSON string per room in Redis

- **Chosen:** `undrop:room:<name>` holds the room as JSON (name, media
  server, peer IDs). The set `undrop:rooms` holds all room names. Both are
  written in one `MULTI`, so they change together.
- **Rejected:** a Redis hash per room plus a set of peers. Scanning for keys
  instead of keeping an index set.
- **Why:** a room is small and is always read and written whole. One value
  cannot be half written. `SCAN` over all keys gets slower as Redis fills,
  and the set gives the list directly.

### 2026-12-24: Write to Redis first, then act

- **Chosen:** on a join the coordinator writes the room's new state to Redis
  and only then tells the media server and the browser. If the write fails,
  the join is refused with `unavailable`.
- **Rejected:** acting first and writing afterwards. Queueing writes while
  Redis is down.
- **Why:** a call that runs but is not in Redis would be lost by a restart
  of the coordinator, which is exactly what Redis is there to prevent.
  A leave is different: the person is gone whether or not Redis answers, so
  it is carried out anyway and the store is corrected at the next `hello`.

### 2026-12-24: One coordinator, so no lease or lock in Redis

- **Chosen:** exactly one coordinator writes the state. It handles one
  message at a time through a queue, so two changes never overlap.
- **Rejected:** leases, locks or compare-and-set on every write.
- **Why:** those protect against two writers. There is one. Adding them now
  would be code that nothing exercises. The cost is plain: while the
  coordinator is down, nobody can join or leave, although running calls
  continue. A second coordinator would need this decision reopened.

### 2026-12-24: Redis commands fail fast

- **Chosen:** the Redis client's offline queue is off, and every command has
  a one second limit.
- **Rejected:** the client's default, which keeps commands and sends them
  when Redis is back.
- **Why:** the coordinator handles one message at a time. A command that
  waits for a Redis that is down would stop every other call too. And a
  join that is carried out a minute late is worse than one that is refused.

### 2026-12-24: Redis keeps nothing on disk

- **Chosen:** Redis runs with `--save "" --appendonly no`.
- **Rejected:** snapshots or an append-only file.
- **Why:** the state describes calls that are running right now. It has to
  outlive the coordinator, not Redis. After a restart of Redis the old state
  would describe calls nobody can be sure still exist.

### 2026-12-24: New rooms go to the media server with the fewest rooms

- **Chosen:** least rooms first. When several are equal, the first in the
  order of `MEDIA_NODES`.
- **Rejected:** round robin, random choice, and hashing the room name.
- **Why:** round robin and random do not look at what is already running,
  so they can pile calls on one server after some rooms end. Hashing the
  room name makes placement change for every room when a server is added or
  lost. Counting is simple, and the fixed tie rule makes placement
  predictable, which the tests rely on.

### 2026-12-24: Three media servers, each with its own UDP port

- **Chosen:** `media-1`, `media-2`, `media-3` from the same image, on UDP
  ports 40001, 40002 and 40003, each published on 127.0.0.1.
- **Rejected:** two media servers. One shared port behind a UDP load
  balancer.
- **Why three:** with two, the server that takes over a call has no spare
  behind it. The later phase with a warm second line needs a third to become
  the next spare.
- **Why separate ports:** a browser must reach one specific media server,
  the one that holds its call. A different port per server is the simplest
  way to say which one, and needs no extra part in between.

### 2026-12-24: A lost coordinator does not end calls

- **Chosen:** when its control link closes, a media server keeps its calls.
  After 30 seconds without a coordinator (`CONTROL_GRACE_SECONDS`) it drops
  them.
- **Rejected:** dropping every call at once when the link closes, which is
  what the first version did. Keeping calls for ever.
- **Why:** audio does not pass through the coordinator, so its restart is no
  reason to cut anyone off. But a media server left alone for good would
  carry calls that nobody can end, so there is a limit.

### 2026-12-24: A closed control link means the media server is gone

- **Chosen:** the coordinator treats a media server as down the moment its
  control link closes, and ends that server's rooms.
- **Rejected:** waiting a few seconds to see if the link comes back.
- **Why:** when a process dies, the operating system closes its sockets at
  once, so this is the fastest sign of a crash there is. Waiting would only
  delay the news. If the media server was in fact alive, it is told to drop
  those calls when it connects again.

### 2026-12-24: Both sides say what they hold when they connect

- **Chosen:** signaling and each media server send a `hello` with the full
  list of their peers on every new connection. The coordinator compares it
  with its own state and corrects the differences.
- **Rejected:** assuming that nothing changed while a link was down.
  Replaying missed messages.
- **Why:** a browser can close its tab while the coordinator is restarting,
  and a media server can restart too. Comparing full lists repairs every
  such case with one rule, and needs no memory of what was missed.

### 2026-12-24: The page can ask about media servers, but not list rooms

- **Chosen:** `/api/state` shows each media server, whether it is up, and
  how many rooms it carries. A room is described only when its name is given.
- **Rejected:** listing all rooms.
- **Why:** a room has no password. A public list of room names would be an
  invitation to walk into other people's calls.

### 2026-12-24: The coordinator's rules have unit tests that run in the build

- **Chosen:** `coordinator/src/coordinator.ts` touches no socket. Its store
  and media servers are handed to it, and `coordinator.test.ts` replaces
  them with ones in memory. The tests run during `docker build` with Node's
  built-in test runner.
- **Rejected:** testing these rules only through browsers.
- **Why:** cases like "a peer left while the coordinator was restarting"
  are hard to produce with real browsers and take milliseconds here. A
  failed test stops the image from being built.

### 2026-12-24: A closed control socket is kept until the next one arrives

- **Chosen:** when the coordinator's connection closes, the media server
  only marks the link as unattended. The socket object is released later,
  when a new connection replaces it or the server stops.
- **Rejected:** releasing the socket inside its own "closed" callback, which
  is what the code did before.
- **Why:** releasing the last reference destroys the socket, and the library
  destroys a socket's callbacks with it. Inside the "closed" callback that
  means the running function destroys itself. The media server crashed with
  a segmentation fault in 2 of 3 cases when the coordinator was killed.
  Docker restarted it at once, so nothing looked wrong except that every
  call on it was gone. The test that restarts the coordinator during a call
  found this, and it now also checks that no media server was restarted.

### 2026-12-24: Tests reach Docker through its socket

- **Chosen:** the test container gets `/var/run/docker.sock` mounted, and
  `tests/docker.ts` asks Docker to kill, start or restart a container.
- **Rejected:** a "please crash" message built into the services. Running
  the failure steps by hand.
- **Why:** a process that is killed from outside has no chance to clean up,
  which is what a real crash looks like. A crash the process performs itself
  could behave more politely than a real one without anyone noticing.
  The socket gives full control over Docker, so it is mounted only into the
  test container, which is never part of the running system.

## Noticing a dead media server and moving its calls

### 2026-12-24: A heartbeat every 250 ms, and 1000 ms of silence means gone

- **Chosen:** every media server sends `{"type":"heartbeat"}` on its control
  link every 250 ms (`HEARTBEAT_MS`). The coordinator restarts a timer on
  every message from a media server. If the timer reaches 1000 ms
  (`HEARTBEAT_TIMEOUT_MS`), it closes the link and treats that media server
  as gone.
- **Rejected:** only watching for a closed connection, as before. WebSocket
  ping and pong frames. The coordinator asking and the media server
  answering. TCP keepalive.
- **Why:** a closed connection only shows a process that died. A process
  that hangs, or a machine whose network is cut, keeps its connection open
  and just goes quiet. That case needs a clock. A message the media server
  sends by itself is the simplest thing that proves its main loop is still
  turning: it comes from the same loop that already wakes up to check for
  the stop signal. Ping frames are answered inside the WebSocket library,
  on a thread that can still work while the rest is stuck. Asking and
  answering needs twice the messages for the same information. TCP
  keepalive is tuned in seconds to minutes, not in parts of a second.
  1000 ms allows three heartbeats to be lost or late before a call is
  moved, because a move that was not needed costs a gap in the audio.

### 2026-12-24: A closed connection still counts at once

- **Chosen:** when the control link closes, the coordinator acts
  immediately and does not wait for the heartbeat timer.
- **Rejected:** using only the heartbeat for both cases.
- **Why:** when a process dies, the operating system closes its sockets
  within milliseconds. Waiting a full second for a fact that is already
  known would make the common case, a crash, as slow as the rare one.

### 2026-12-24: The calls of a dead media server are moved, not ended

- **Chosen:** for each room on the dead media server the coordinator picks
  another one, writes that to Redis, tells the browsers `moved`, and sends
  the new media server a `join` for each person. The new media server makes
  fresh offers. Each browser closes its old connection and answers the new
  one. This is a cold reconnect: nothing is prepared before the failure.
- **Rejected:** ending the call and letting people press Join, which is
  what the system did until now. Letting each browser notice the failure
  by itself and ask to be moved.
- **Why:** the call is the thing to protect. The coordinator learns of the
  failure once, for all calls on that server, and is the only part that
  knows which other servers are running and how busy they are. A browser
  on its own needs seconds to be sure its media connection is dead, and two
  browsers in one call could pick different servers.

### 2026-12-24: A move reuses the join path of the media server

- **Chosen:** the new media server gets ordinary `join` messages. It does
  not know that this is a move.
- **Rejected:** a special `takeover` message carrying state from the old
  media server.
- **Why:** there is no state to carry. A media server holds only what a
  fresh connection creates anyway: keys, counters, packet numbers. The old
  one is dead and cannot hand anything over. One path for both cases means
  the path used in a failure is the same one every normal call tests.

### 2026-12-24: No version number on moves

- **Chosen:** `moved` carries only the old and the new media server.
- **Rejected:** a counter per room that grows with every move, so a browser
  could throw away messages from an older move.
- **Why:** it is not needed yet. The coordinator handles one message at a
  time, drops everything that comes from a media server the room has left,
  and reaches each browser over one ordered connection. So a browser can
  never see an old offer after a newer `moved`. A unit test covers this.
  A counter becomes useful when a browser holds two connections at once.

### 2026-12-24: A move that cannot be recorded ends the call

- **Chosen:** if Redis cannot be written while a room is being moved, the
  room ends and the people are told why.
- **Rejected:** moving it anyway and fixing Redis later.
- **Why:** it keeps one rule for everything: no call runs anywhere that
  Redis does not know about. A call moved without a record would sit on a
  media server that Redis does not name. The next coordinator to start
  would find it there, not recognise it, and break it, with no reason a
  person could understand. This only happens when Redis and a media server
  fail at the same moment.

### 2026-12-24: A media server that restarted is not given its old calls back

- **Chosen:** a room is never moved onto the media server it is leaving,
  even when that one is already running again.
- **Rejected:** picking freely among all running media servers.
- **Why:** something just went wrong with that server, and it is the one
  place where it might go wrong again a second later. With three servers
  there is always another choice unless two are down.

### 2026-12-24: The browser keeps each connection in its own object

- **Chosen:** `site/src/leg.ts` holds one WebRTC connection to one media
  server. `site/src/call.ts` holds the room, the signaling socket and the
  current leg, and replaces the leg when the call is moved.
- **Rejected:** keeping one connection object for the whole call and
  resetting its fields on a move.
- **Why:** after a move, late events of the old connection still arrive.
  With one object per connection, anything from a leg that is no longer the
  current one is simply ignored. It is also the shape the next phase needs,
  where a call holds two legs at the same time.

### 2026-12-24: What "silence during a move" means, and how it is measured

- **Chosen:** the gap is the time from the last audio packet that arrived
  over the old media server to the first audio packet that arrived over
  the new one, measured in the listening browser from the browser's own
  counters (`lastPacketReceivedTimestamp` and `packetsReceived` of
  `getStats`). Each of the two people measures the other one's audio.
  The first part of the gap, until the browser is told about the move, is
  recorded separately.
- **Rejected:** measuring in the coordinator, from "noticed" to "new offer
  sent". Measuring silence in the sound that is played.
- **Why:** only the listener knows when audio really stopped and came back.
  Times taken inside the coordinator leave out the two largest parts: the
  time before anything was noticed, and the time the browsers need to
  connect again. Measuring the played sound would be closer to what a
  person hears, but the browser hides missing packets by stretching and
  repeating sound, so the result would depend on the browser as much as on
  this system. The packet gap is the same question for every design, which
  matters because the next phase is compared against this one.
  One limit: the first packet over the new connection is found by looking
  at the counters every 20 ms and stepping back one packet length for each
  packet already counted. That is an estimate, good to a few milliseconds.

### 2026-12-24: A crash switch for the page, next to killing from outside

- **Chosen:** the coordinator has `POST /crash?room=name`. It sends the
  media server of that room a `crash` message, and the media server calls
  `_Exit`, which ends the process on the spot. Both sides obey only when
  started with `ALLOW_CRASH=1`. The coordinator allows one crash every two
  seconds, and none of a media server that has been running for less than
  twelve seconds. The compose file switches it on. The tests also still freeze and
  kill containers from outside, through Docker.
- **Rejected:** no switch, so a failure can only be made from a terminal.
  A switch that names the media server to crash. A simulated failure where
  the media server only stops forwarding.
- **Why:** the page should let a visitor break the real thing and watch,
  and a web page cannot reach Docker. An earlier entry rejected a built-in
  crash message because a process that ends itself might do it more
  politely than a real crash. `_Exit` answers that: it runs no cleanup, no
  destructors and sends no goodbye, so the coordinator sees exactly what
  it sees when the process is killed. The freeze test and the "no server
  left" test still act from outside. The caller must name a room, and only
  the people in a call know its name, so a stranger cannot aim at someone
  else's call. Naming a server directly would let anyone take all of them
  down in turn. Off unless switched on, because a public server must be
  able to run without it. The twelve seconds exist because of Docker:
  it restarts a crashed container at once, but waits longer each time if
  the container keeps dying within ten seconds of its start. The first run
  of the measurement hit exactly that after 19 crashes, when a restart took
  more than half a minute.


### 2026-12-24: One file holds every measured number, and it is generated

- **Chosen:** `docs/RESULTS.md` is the only place numbers come from. The
  page and the README copy from it and link to it. Its tables are made by a
  script from the `RESULT` lines the measurement prints, not typed by
  hand. It gives the shortest, median, 95th and longest value, and lists
  every single number at the end. The published run is the last complete
  one. An earlier complete run is mentioned where it differs.
- **Rejected:** only an average. Only the best run. Numbers typed into the
  page by hand. Merging the runs into one bigger sample.
- **Why:** an average hides the long cases, and the long cases are the
  ones a caller remembers. Typed numbers drift from the truth the first
  time something is measured again. The two runs differ in the median for
  a frozen server (959 and 1140 ms) with the same range, because the result
  depends on where a freeze lands inside the 250 ms heartbeat cycle.
  Saying so is more useful than a merged number that looks stable. The
  page shows only shortest, median and longest, in plain words, because it
  is for people who do not read percentiles.

## A standby media server for every call

### 2026-12-24: The standby is a complete second connection on a second media server

- **Chosen:** a warm room has two media servers. Every person in it has a
  full WebRTC connection to each: keys agreed, audio flowing. Both media
  servers forward the audio. When the primary fails there is nothing left
  to set up.
- **Rejected:** keeping only an offer ready. Opening the second connection
  but sending no audio over it until it is needed. A second connection to
  the same media server.
- **Why:** the measurement of the cold reconnect showed where the time
  goes: about 160 ms to build a connection in the run of that time (188 and
  182 ms in the run that `RESULTS.md` now holds), even on one machine, and
  up to a second to notice a frozen server. A ready offer saves almost none
  of the first and none of the second. A connected but silent standby saves
  the first, but then nobody can tell from the standby whether it works,
  and the switch needs both people to start sending at the same moment.
  With audio flowing on both, each browser can see for itself which one is
  alive and switch alone. A second connection to the same server does not
  survive that server. The price is that everything is sent and received
  twice. That price is measured and written down in `RESULTS.md`.

### 2026-12-24: A room is warm or not, and the first person decides

- **Chosen:** `join` carries `warm: true` or `false`. It counts only when
  it creates the room. Everyone who joins later gets what the room has.
- **Rejected:** each person choosing for themselves. Every room warm,
  with no way to switch it off. A setting on the server only.
- **Why:** the standby media server forwards audio between the two people,
  so it is only useful if both are connected to it. One warm person in a
  cold room would have a standby that carries nothing. A switch is needed
  because the comparison of cold against warm must run on the same build,
  one after the other, and because the cold tests must stay cold. Making
  it part of `join` keeps it visible in the protocol.

### 2026-12-24: The standby is picked like a primary, and counts as work

- **Chosen:** the standby is the least busy running media server other
  than the primary. A media server's load is the number of rooms it works
  for, as primary or as standby.
- **Rejected:** a fixed partner for each media server (1 backs 2, 2 backs
  3, 3 backs 1). Counting only the rooms a media server carries.
- **Why:** a standby receives and forwards exactly the same audio as a
  primary, so it is the same work. Not counting it would put the next
  call on a server that is already busy as someone's standby. A fixed
  partner fails badly: when one server dies, all of its calls land on one
  other server, and that one also loses all its own standbys.

### 2026-12-24: A media server is not told whether it is primary or standby

- **Chosen:** the coordinator sends the standby the same `join` messages
  as the primary. The C++ media server did not change at all for this.
- **Rejected:** a `standby` flag on `join`, so that a standby could save
  work, for example by not forwarding until it is promoted.
- **Why:** a standby that behaves differently has to be switched over when
  it is promoted, and that switch is one more message that can be late or
  lost at the worst moment. If both do the same thing all the time,
  promotion is only a decision in the coordinator. It also means the
  standby path is exercised by every packet of every call, not only when
  something breaks.

### 2026-12-24: Promoting the standby, and what happens to the room after

- **Chosen:** when the primary of a warm room is gone and its standby is
  running, the coordinator writes the room with the standby as primary to
  Redis and tells both people `moved`. Then it gives the room a new
  standby from the media servers that are left. The one that just failed
  is not taken, unless it is already back and no other is free. If the
  standby stops or goes silent instead, the call is not touched and the
  room gets a new standby. If no media server is free, the room goes on
  without one, and gets one when a media server comes back. If a new
  standby cannot be written to Redis, the room goes on without one.
- **Rejected:** leaving a room without a standby after it used its first
  one. Ending a call whose standby cannot be recorded. Giving the role
  back to the old primary when it returns.
- **Why:** a room that survived one failure should survive the next one
  too, and the test crashes two primaries in a row to prove it. A missing
  standby is a missing safety net, not a broken call, so it must never
  end one. That is different from a move of the primary, where an
  unrecorded move still ends the call. Moving a call back to a returned
  server would interrupt it a second time for nothing.

### 2026-12-24: Only the coordinator names the primary

- **Chosen:** a browser may play its standby's audio whenever it likes,
  but the room has a new primary only when the coordinator says `moved`.
  There is still no version number on these messages.
- **Rejected:** letting a browser announce "I switched", and the
  coordinator following it. Media servers agreeing between themselves.
- **Why:** which audio a browser plays is private to that browser. Both
  connections carry the same call, so two people playing different ones
  still hear each other. That makes the browser's own switch safe without
  any agreement. The role of primary matters for other things: who gets
  crashed by the crash switch, where the second person is sent, what a
  restarted coordinator reads from Redis. Those have one writer, which
  handles one message at a time, so there is still nothing for a version
  number to order.

### 2026-12-24: The browser switches to the standby by itself

- **Chosen:** many times a second the page looks at both connections. If
  no audio packet has arrived over the primary for 100 ms and the standby
  is still receiving, it plays the standby. If the primary comes back
  before the coordinator has moved the call, it plays the primary again,
  and counts that as a false alarm. The 100 ms is five missing packets.
- **Rejected:** waiting for the coordinator's `moved`. A shorter limit of
  40 or 60 ms. Switching when the connection reports "disconnected".
- **Why:** the coordinator needs 750 to 1000 ms to be sure a silent media
  server is dead, because it must not move calls for a short hiccup. The
  browser does not have that problem. Its switch costs nothing and can be
  undone, so it can afford to be wrong. That takes the heartbeat limit out
  of the silence. A much shorter limit would trigger on ordinary delays:
  packets come 20 ms apart, and on a real network they arrive in bunches.
  The connection state is expected to change much later than 100 ms, far
  too slow. That delay was not measured here. How often 100 ms gives a
  false alarm on a healthy call was measured, but on one machine only. It
  was not tuned on a real network.

### 2026-12-24: Both connections play all the time, and one is silenced

- **Chosen:** the page has one audio player per media server. Both run
  from the start. The one that is not the chosen connection is muted.
  Switching flips the two mute switches.
- **Rejected:** one player, whose source is changed at the switch.
  Attaching the standby's audio to a player only when it is needed.
- **Why:** a player that has just been given a source needs time before
  sound comes out: it fills a small buffer first. That time would be added
  to every switch and would not show up in the packet counters. A muted
  player keeps receiving and timing the audio, so there is nothing to
  start. How long a player really needs was not measured. What the tests
  show is that sound is counted again in the first second after a switch.
  The cost is some processor time in the browser for audio nobody hears.

### 2026-12-24: The page asks for a standby unless told not to

- **Chosen:** a checkbox, "Keep a standby", ticked by default. `?standby=off` in the address starts with it
  unticked. The page shows the standby server in the drawing and in the
  list, and after a move it says whether the standby took over or a new
  connection was built.
- **Rejected:** no switch on the page. Off by default.
- **Why:** the standby is the point of the project, so a visitor should get
  it without knowing it exists. The switch is there so that anyone can see
  the difference for themselves: untick it in both tabs, crash the server,
  and compare the silence.

### 2026-12-24: Cold and warm are measured by the same code in the same run

- **Chosen:** one measurement run does 30 crashes and 30 freezes without a
  standby, then 30 of each with one. Same build, same machine, same hour.
  The silence is defined the same way for both: from the last audio packet
  over the failed media server until audio from another one is there to
  be played. For a new connection that is its first packet. For a standby
  it is the moment the browser switches to it, because its audio never
  stopped.
- **Rejected:** comparing the new warm numbers with the cold numbers
  published for the phase before. Measuring warm with a different, more
  flattering definition, such as "packets lost".
- **Why:** the handoff asks for one number, before and after, measured
  fairly. Numbers from different days and builds are not a fair pair. A
  silence shorter than 20 ms needs a note, and gets one in `RESULTS.md`:
  packets come 20 ms apart anyway, so such a value means that not one
  packet was missing.

### 2026-12-24: The browser's statistics can be 50 ms old, and the code allows for it

- **Chosen:** every reading of a connection's counters carries the time the
  browser made it. Whether a connection is silent is judged at that time,
  not at the time of asking. When a move starts, the page asks again until
  it gets a reading made after that moment, and only then takes the time
  of the last packet from it. After 100 ms it stops asking and takes the
  reading it has. The call code in `site/src/call.ts` does not read the
  counters of a call with one connection while nothing is happening. The
  page does: 20 times a second for the picture, and once a second for the
  numbers it shows.
- **Rejected:** treating every reading as fresh.
- **Why:** Chromium keeps a statistics report for up to 50 ms and returns
  the same one to every call in that time. With the counters now read 50
  times a second, an old report is the normal case. Its "last packet" can
  be two packets behind the truth, which would have made the silence of a
  warm switch look up to 50 ms longer than it was, on a number that is
  itself only a few tens of milliseconds. The wait for a fresh reading
  happens after the audio has been switched, so it never delays the
  switch. For a cold call the call code reads nothing beforehand, but the
  page does, and often. If the browser still keeps the page's last report
  when a move starts, the offer waits for a fresh one, up to about 50 ms.

### 2026-12-24: What a standby costs is measured as traffic, not as processor time

- **Chosen:** the measurement lets a call run for a minute with and without
  a standby and reads, from the browser's own counters, how much one
  browser sent and received over all its connections. In the same minute
  it counts false alarms.
- **Rejected:** reporting processor use of the media servers.
- **Why:** traffic is the cost that is certain and exact: every packet
  goes twice. Processor use of one call was not measured. It is expected
  to be small next to the noise of Docker Desktop on this machine. A
  number that mostly measures noise would look like a result and not be
  one. It is listed as not measured.

### 2026-12-24: The standby is played only after it has had audio for as long as the primary had none

- **Chosen:** every connection remembers since when its audio has been
  arriving without a break. The browser leaves the primary only when the
  primary has been silent for 100 ms and the standby has had unbroken
  audio for at least those 100 ms. Every such switch is noted as a move
  under way, also when the primary has not delivered a single packet yet.
  The tests in `tests/standby.spec.ts` now check which connection a page
  plays before and after a failure, except before the first crash and
  after the second one in the test with two crashes. The measurement
  checks it before every failure.
- **Rejected:** the first rule, "the primary is silent and the standby's
  newest packet is fresh". Also rejected: never judging a primary that has
  not delivered anything yet.
- **Why:** with the first rule one packet was enough. When the second
  person joins, their first packet reaches the two connections a few
  milliseconds apart. If the standby's was first, the page played the
  standby from then on and did not know it: no move was noted, because
  the primary had no "last packet" to date the silence from. Nobody could
  hear it, since both connections carry the same audio. But a standby
  that froze later would have silenced the call until the coordinator
  replaced it, and a primary that failed was not counted as a move. The
  measurement found it: a trial waited for a move that one page never
  reported. The second rejected rule would hide the same case in another
  way, and would leave a person in silence whose primary connection never
  comes up while the standby works.

## Limits, and a setup for a public machine

### 2026-12-24: The coordinator limits how many calls run and how long one lasts

- **Chosen:** two settings of the coordinator, `MAX_ROOMS` and
  `MAX_CALL_SECONDS`. Both are off unless set. With every call slot in
  use, a new room is refused with a message. Joining a room that exists is
  never refused for that reason. A call that has lasted too long is ended,
  and both people are told why with the code `time-limit`. The page asks
  the coordinator for the limits and shows them under the picture.
- **Rejected:** limits in the web server by address (so many requests per
  IP). Keeping a room's start time in Redis. Accounts and logins.
- **Why:** the coordinator is the only part that knows what a room is, so
  it is the only place where "four calls" and "five minutes" can be
  counted exactly. Limits by address punish people who share one address
  and stop nobody who has several. The start time is kept in memory only:
  if the coordinator restarts, a call's clock starts again, so a call can
  last one limit longer than it should. That is harmless, and it saves a
  field that every reader of the Redis record would have to know about.
  Accounts would be a second project.

### 2026-12-24: A call's age is checked once a second, not with one timer per room

- **Chosen:** the coordinator looks at all rooms once a second and ends
  the ones that are too old. The look is queued like every other event.
- **Rejected:** a timer per room, set when the room is made.
- **Why:** a timer per room has to be cancelled when the room empties,
  moved when a coordinator restarts, and it fires outside the queue. One
  loop over a handful of rooms has none of these cases. A call can end up
  to a second late, which nobody notices.

### 2026-12-24: Signaling refuses pages it was not set up for

- **Chosen:** three brakes in signaling. `ALLOWED_ORIGINS` names the web
  pages that may connect, and a WebSocket from any other page is refused
  before it is accepted. `MAX_CLIENTS` caps the connections that are open
  at once. A connection that is in no room is closed within a minute. The
  first two are off unless set.
- **Rejected:** a token the page has to show. Treating the origin check
  as security.
- **Why:** a browser always tells the server which page opened a
  WebSocket and a page cannot lie about it, so this stops other websites
  from using the machine through their visitors. A program that is not a
  browser can claim any origin. The documentation says so. A token would
  be in the page's source for everyone to read, so it would add work and
  no safety. What really bounds the damage is the small fixed numbers:
  so many connections, so many calls, so many minutes.

### 2026-12-24: TLS comes from Caddy, in front, only on a public machine

- **Chosen:** the public setup adds one container, Caddy, on ports 80 and
  443. It gets a certificate from Let's Encrypt by itself and passes
  everything on to Undrop's own web server. Its configuration is four
  lines. On a developer's computer nothing changes: no Caddy, plain http
  on localhost.
- **Rejected:** certificates inside the existing nginx with certbot. A
  tunnel service that provides https. A certificate signed by ourselves.
- **Why:** a page served over https may only open `wss://` WebSockets, so
  the public page cannot reach a backend without a real certificate.
  certbot needs a renewal job and a reload hook, which is more to get
  wrong than one container that does it by itself. A tunnel carries web
  traffic only, and the audio needs UDP ports of its own, so the machine
  must be reachable directly anyway. A browser does not offer to accept a
  self-signed certificate for a WebSocket or a request that a page on
  another address makes. The statements about tunnels and browsers in
  this entry were not checked for this project, and getting a certificate
  from Let's Encrypt was not tried. Check them before you rely on them.
  `deploy/README.md` lists what was checked and what was not.

### 2026-12-24: The machine's name comes from a free wildcard DNS service

- **Chosen:** the instructions use a name of the form
  `203-0-113-7.sslip.io`, which points to the address written in it and
  needs no account.
- **Rejected:** buying a domain. A certificate for the bare IP address.
- **Why:** a certificate needs a name, and the project must cost nothing.
  The risk is written in the instructions: many people share that name,
  and Let's Encrypt limits certificates per shared name. Any other name
  works by changing one line. The statements about `sslip.io`,
  certificates and Let's Encrypt in this entry were not checked for this
  project. Check them before you rely on them. `deploy/README.md` lists
  what was checked and what was not.

### 2026-12-24: One compose file for both, with variables

- **Chosen:** `docker-compose.yml` reads a few settings from the
  environment, each with a default that is right on a developer's
  computer (audio ports on `127.0.0.1` only, no limits). A small second
  file, `deploy/docker-compose.public.yml`, adds Caddy and restart rules.
  `deploy/public.env.example` holds the public settings.
- **Rejected:** a complete second compose file for the public machine.
- **Why:** two complete files drift apart, and the one that is not run
  every day is the one that is wrong when it matters. This way the public
  machine runs the same seven services the tests run.

### 2026-12-24: Audio goes straight to the media servers, without TURN

- **Chosen:** on a public machine the three UDP ports are opened to the
  internet and the media servers announce the machine's public address.
- **Rejected:** a TURN server, or audio over TCP port 443, for people
  behind strict firewalls.
- **Why:** every caller reaches a server with a public address, so no
  relay is needed for the normal case. A TURN server is another service
  to run and to protect, and it would sit in front of the media servers
  and blur what a failure of one of them means. The cost is stated: on a
  network that blocks UDP to unusual ports, Undrop does not connect.

### 2026-12-24: The crash button stays on in public

- **Chosen:** the example settings keep `ALLOW_CRASH=1`.
- **Rejected:** switching it off for the public, or putting a password on
  it.
- **Why:** watching a real media server die under a real call is the
  point of the page. The switch only reaches the media server of a room
  whose name the caller knows, at most once every two seconds, and never
  a media server that connected to the coordinator less than twelve
  seconds ago. Other calls on the crashed server are moved, which is what
  the project is for. Someone who keeps pressing can make the demo unpleasant for others. That is accepted for a demo and
  can be switched off with one line.

## A page that shows the system instead of describing it

### 2026-12-24: The coordinator says how long each media server has been silent

- **Chosen:** the answer of `/state` has one more list, `heartbeats`. For
  each media server it gives the milliseconds since its last message, and
  the limit after which it is given up. Nothing else changed: the new
  list can only be read.
- **Rejected:** drawing heartbeats on the page from a timer. Also
  rejected: pushing every heartbeat to every open page over a WebSocket.
- **Why:** the page draws the heartbeats travelling from the media
  servers to the coordinator. A timer in the page would be an animation
  that keeps pulsing after a media server froze, which is exactly the
  moment that matters. With this number the page only draws a heartbeat
  the coordinator really received, and a frozen server visibly runs
  towards its limit. Pushing each heartbeat would be more exact, but it
  is a new channel to every visitor for twelve small messages a second.
  Asking four times a second shows nearly every heartbeat, because they
  are 250 milliseconds apart. Now and then one is missed, when two arrive
  between two answers.

### 2026-12-24: The coordinator counts its writes to Redis

- **Chosen:** `/state` also gives `writes`, the number of times the
  coordinator has written to Redis since it started.
- **Rejected:** drawing a write on the page whenever the coordinator
  announces a change, because "it always writes first".
- **Why:** that would be the page repeating a rule, not showing a fact.
  With the count, the page draws a write only when one happened, and a
  write that failed does not show up. The count gives nothing away: it
  says how busy the system has been, not who is in it.

### 2026-12-24: One picture of the system is the page

- **Chosen:** the centre of the page is a drawing of every real part: the
  two browsers, signaling, the coordinator, Redis and the three media
  servers. The server carrying the call and the standby are marked, audio
  moves along the path it really takes, and the button that kills a server
  sits on that server. A part opens to one line on what it does, what it
  is written in, and its state now.
- **Rejected:** the earlier page, twelve sections of text with a small
  drawing and a table of numbers. Also rejected: a drawing with fixed
  animations next to a real call.
- **Why:** the project is about what happens between the parts in a few
  hundred milliseconds. That is hard to read about and easy to see. The
  long explanations did not get lost, they are in `docs/`.

### 2026-12-24: What the picture may draw

- **Chosen:** the picture changes only when the system said so. A line has
  the colour of what its media server does for the call. Bars move on it
  only while the browser's own counters show packets there. A heartbeat is
  drawn when the coordinator heard from that media server again. The length
  of a silence is the one `Call` measured, and it stands on the line the
  audio came back on.
  A time in the list of steps that was only seen at the next question to
  the coordinator says "about".
- **Rejected:** drawing one bar for each packet received.
- **Why:** the browser gives counters, not single packets. The bars are
  drawn one for every 20 milliseconds, the length of one packet, while the
  counters go up, and their height is the real loudness. So they show that
  audio flows and how loud it is, not which packet arrived. The other
  person's side is known only from audio arriving here and from what the
  coordinator says.

### 2026-12-24: The simulation plays the measured values, slower

- **Chosen:** without a backend the same picture plays the four measured
  cases: a crash and a freeze, with and without a standby. Each uses the
  middle value from `docs/RESULTS.md`. The silence is played 5, 10 or 50
  times slower, the shortest one the slowest, and everything around it 5
  times slower. A label on the picture always says how much. Steps that
  were never timed appear without a number.
- **Rejected:** the earlier simulation, which had its own invented times.
  Also rejected: playing it at real speed.
- **Why:** 20 milliseconds is about one frame on a screen, nobody would
  see it. Slower is honest as long as it is written on the picture.

### 2026-12-24: Fonts come from npm and are served by the page itself

The three fonts were replaced by one, see "The page looks like a telephone
exchange". The rest still holds.

- **Chosen:** Instrument Serif, Geist and Geist Mono as three npm
  packages. The build copies four font files, 96 kB together, next to the
  page. They are the page's only new dependencies, and none of it is code
  that runs in the browser.
- **Rejected:** loading them from a font service. Also rejected: a
  framework, a drawing library or a bundler.
- **Why:** a font service would see every visitor. The drawing is two
  canvases and plain TypeScript, which one person can read.

### 2026-12-24: Dark only

Replaced by "The page looks like a telephone exchange".

- **Chosen:** one dark design, no light version.
- **Rejected:** a switch between the two.
- **Why:** the picture uses brightness to say what is alive. A light
  version would need a second set of choices for every state, and it was
  not worth the extra code now.

### 2026-12-24: Silence counts only while the other person is there

- **Chosen:** the browser switches to the standby because of silence, and
  measures a silence, only while another person is in the room.
- **Rejected:** hiding the wrong line on the page and leaving the switch.
- **Why:** when the other person left, both connections went silent a few
  milliseconds apart. On the real system the page took that for a failed
  server in 1 of 12 leaves. A server killed 1.5 seconds after the other
  person left was shown as a silence of 1619 and 1562 ms, which nobody
  heard. After the change both were gone in 12 leaves. The tests and the
  measurements always have two people in the room when a server fails, so
  their cases do not change.

### 2026-12-24: The page looks like a telephone exchange

- **Chosen:** telephone yellow, black and white, in one wide typeface,
  Archivo. The two people are tall panels, and each audio server is a row
  between them with a thick cord on both sides. A black cord carries the
  audio that is heard, a white one the same audio on the standby. When a
  server is gone, its cords fall out of it. Red is only for a server that
  is gone and for the button that makes it so.
- **Rejected:** the first version of this picture, a dark page with thin
  lines, one amber colour, a serif headline and small code labels.
- **Why:** the dark version looked like many other pages and could not be
  remembered. Audio is what the project is about, so it is now the
  heaviest thing on the page. One font file of 90 kB replaces four.

### 2026-12-24: A cord has the shape of the audio in it

- **Chosen:** the thickness of a cord at each point is how loud the audio
  was that passes there. The upper edge is the audio going to the right,
  the lower edge the audio going to the left. An edge moves only while the
  browser's own counters show packets in that direction. This replaces the
  bars in "What the picture may draw". The other rules there still hold.
- **Rejected:** a cord that waves by itself.
- **Why:** a cord that moves without a reason would be decoration. It
  still does not show single packets, because the browser does not report
  them.

### 2026-12-25: One button and one line of words lead through the page

- **Chosen:** the first screen says in two sentences what happens and has
  one red button that does it. A line above the picture says what is going
  on at this moment. It is worked out from the same state as the picture,
  so it is true for the real system and for the simulation.
- **Rejected:** a guided tour, and more text around the picture.
- **Why:** the button that kills a server was only inside the picture, and
  a first visitor had to understand the picture to find it.

### 2026-12-25: The measured silences can be heard

- **Chosen:** each measured case has a button that plays a steady tone with
  a silence of that length cut into it, at real speed. The browser makes
  the sound. The page says that it is not a recording. Rendered and
  counted, the silences were 20, 130, 211 and 1060 ms long.
- **Rejected:** a recorded call, and speech.
- **Why:** 20 and 1060 ms are only numbers until one hears them. A real
  call also has the browser's repair of short gaps, which was never
  measured, so a sound that looks like a call would claim too much.

### 2026-12-25: A picture for shared links

- **Chosen:** `site/static/preview.png`, a photo of the page itself during
  the simulation, and an icon for the browser tab.
- **Rejected:** making the picture during the build.
- **Why:** it would need a browser in the build. The picture must be taken
  again by hand when the look of the page changes.

### 2026-12-25: The idea in three pictures, and a video of the real system

- **Chosen:** after the picture one can play with, the page shows the idea
  in three small drawings, then a video of the real system while its server
  is killed, then what it is built with. The menu leads to these parts.
- **Rejected:** a public backend, because it costs money. A longer text.
  A video that starts by itself.
- **Why:** on the public page only the simulation can be played with, so
  nothing there showed the real system at work. The video is one run at
  real speed and says so. The results below it still come from 30 failures
  of each kind. It is loaded only when someone presses play.
