# Undrop

Calls that don't drop when the server does.

Live page: https://undrop.vercel.app

Undrop is a small voice-calling system where a live call is meant to survive
the crash of the media server carrying it. It is a learning project: a small,
from-scratch copy of something large calling platforms already do.

## Status: Phase 4, every call has a standby

What exists today:

- Two people join a room in a browser and hear each other through a C++
  media server.
- **Three media servers** run side by side. A **coordinator** decides which
  ones work for each new call, always the least busy, and keeps the state
  of every running call in **Redis**.
- **Every call has a standby.** Each browser keeps a second, complete
  connection to a second media server and sends its audio to both. If the
  server carrying the call crashes or freezes, the browser plays the
  standby's audio. The call then gets a new standby.
- Without a standby (a checkbox on the page), a call is moved by a **cold
  reconnect**: after the failure the coordinator picks another media
  server and both browsers connect to it. The people stay in the room.
- The coordinator can crash and restart during a call. The call goes on, and
  the new coordinator reads back every call from Redis.

There is no public server. The page at https://undrop.vercel.app shows a
simulation, marked as one. A setup for one public machine is in
[deploy/README.md](deploy/README.md). It has not been carried out.

## Measured

Silence in the audio when the media server of a call fails, in
milliseconds. 30 failures of each kind, two listeners each, all in one run.

| How it failed | Cold reconnect, median | longest | Warm standby, median | longest |
|---|---|---|---|---|
| Crash (the process dies) | 211 | 615 | 20 | 56 |
| Freeze (it goes quiet, nothing closes) | 1060 | 1220 | 130 | 160 |

The standby costs traffic: a browser sends 71.4 kbit/s instead of 35.4, and
receives as much, and two media servers work for one call.

Everything ran on one computer, so these numbers say nothing about a real
network. What was measured, how, every number, and how to repeat it:
[docs/RESULTS.md](docs/RESULTS.md).

## What it will do

- Carry two-party voice calls over WebRTC through a C++ media server. (Built.)
- Run three media servers, with a coordinator that decides which one carries
  each call. (Built.)
- Keep the state of every live call in Redis, so that it outlives the
  coordinator. (Built.)
- Notice when a media server crashes or freezes in the middle of a call, and
  move the call to a healthy one so the conversation continues. (Built and
  measured.)
- Keep a warm second connection ready, so the move is faster, and measure
  the difference. (Built and measured.)
- Record what happened (call started, server died, call moved) as an ordered
  event log in Kafka. Kafka is only the record. It does not move calls.
- Run the whole system locally with Docker. (Built.)

## What is in this repository

| Folder | What it is |
|---|---|
| `media-server/` | The media server. C++17, built on libdatachannel. Receives each person's audio packets and forwards them to the other person. |
| `coordinator/` | The coordinator. TypeScript on Node. Decides which media server carries each call and keeps that in Redis. |
| `signaling/` | The signaling server. TypeScript on Node. The door for browsers: it keeps their WebSockets and passes setup messages to the coordinator. |
| `tests/` | The automated tests. Real browsers join rooms and must hear each other, also while parts of the system are stopped. |
| `docs/` | Explanations: how a call is set up, the message formats, the decisions, the measured results, and how to look at the packets. |
| `deploy/` | What a public machine needs on top: TLS in front, open audio ports, limits, and the steps. Not carried out. |
| `site/` | The web page. Plain TypeScript and HTML. It explains the project and it is the page calls are made from: join, leave, mute, and live audio numbers. Docker serves it at `http://localhost:8080`, and the same files are published at https://undrop.vercel.app. |

## How to run

You need Docker Desktop (or Docker Engine with the Compose plugin) and
nothing else. No compiler, Node or browser is installed on your machine:
everything is built and run in containers.

```
docker compose up --build
```

The first build compiles the WebRTC library and takes a few minutes. Later
builds are quick. When the logs settle, open:

```
http://localhost:8080
```

These ports are published, all only on this machine (127.0.0.1):

| Port | Used for |
|---|---|
| 8080 (TCP) | The web page, and the signaling WebSocket at `/ws` |
| 40001, 40002, 40003 (UDP) | Audio packets, one port for each of the three media servers |

Seven containers run: three media servers, Redis, the coordinator,
signaling, and the web server.

To stop and remove everything:

```
docker compose --profile test down -v
```

## How to check by hand in a browser with two tabs

Use a normal browser on the same machine that runs Docker.

1. Start the system with `docker compose up --build`.
2. Put on headphones. Two tabs on one computer hear each other, so without
   headphones the sound loops from the speakers back into the microphone and
   you get an echo or a howl.
3. Open `http://localhost:8080` in a tab. Use exactly `localhost`: a browser
   only allows the microphone on `https` or on `http://localhost`.
4. Leave the room name as `demo` and press **Start a call**. Allow the
   microphone when the browser asks.
5. Open `http://localhost:8080` in a second tab and press **Start a call**
   there too. Or press **Open the other person** in the first tab: that opens
   a second tab for the same room, and it sends a test tone instead of the
   microphone.
6. Speak. You should hear yourself in the headphones, a moment late. In both
   tabs, "Packets received" should keep rising. The drawing on the page
   lights up the media server that carries the call, and marks the one
   that stands by.
7. Press **Mute** in one tab. The other tab goes silent, but its "Packets
   received" keeps rising, because a muted tab still sends packets of
   silence.
8. Press **Leave** in one tab. In the other tab "Packets received" stops
   rising. Press **Start a call** again and it continues.
9. Try a third tab with the same room name. It is refused with a message
   that the room already has two people.

10. To see the calls being spread out, join a different room name in two
    more tabs. The drawing shows it on another media server.

No microphone, or you do not want to talk to yourself? Open
`http://localhost:8080/?source=tone` instead. That tab sends a steady test
tone, and you can watch the numbers without making a sound.

## How to run the tests

```
docker compose run --rm --build tests
```

This starts the system if it is not running, then starts Chromium browsers
with fake microphones inside a container. A call counts as working only if,
for as long as a browser is watched, its count of received audio packets is
higher at every one-second sample, and the audio it received in that time
is not silence. A browser is watched for 10 seconds in the basic test and
for 3 to 12 seconds elsewhere. Most tests watch both browsers of a call.

There are 14 tests:

- In `tests/call.spec.ts`, the basics of one call: two people hear each
  other, leaving and joining again, a third person being refused, a closed
  tab freeing its place, and a refused microphone.
- In `tests/servers.spec.ts`, the system around the call: three rooms land
  on three media servers, and the coordinator is killed and restarted during
  a call.
- In `tests/failover.spec.ts`, failing media servers without a standby: one
  is crashed during a call, one is frozen during a call, and the last one
  running is killed.
- In `tests/standby.spec.ts`, the standby: it is ready on a second media
  server, it takes over after a crash and again after a second crash, the
  browser switches to it by itself when the primary freezes, and a call is
  not disturbed when its standby dies.

The last three groups break real containers. For that the test container is
given the Docker socket. Nothing else is.

The coordinator's own rules also have 32 unit tests in
`coordinator/src/coordinator.test.ts`. They run every time its image is
built, and a failure stops the build. The media server has its own small
unit test program, `media-server/tests/rtp_rewriter_test.cpp`, with 4 cases
on the numbering of forwarded packets, and it runs in the same way when its
image is built.

For a run from a completely clean state:

```
docker compose --profile test down -v
docker compose up -d --build --wait
docker compose run --rm tests
```

## Trying a failure by hand

With two tabs in a call, press **Kill it** on the server that carries the
call. That server's process ends for real. The picture shows the call on
another server a moment later, with the length of the silence on the line
the audio came back on, and the steps below it in the order they happened.
To see the slower way, leave the room in both tabs, untick **Keep a standby**
in the tab that joins first, and join again.

Other failures can be made from a terminal:

```
docker compose restart coordinator
```

The call goes on. To freeze a media server instead of crashing it, find the
one that carries the call in the picture, then for example:

```
docker compose pause media-1
docker compose unpause media-1
```

The page switches to the standby after about a tenth of a second, and the
coordinator makes the move official after about a second. When the frozen
server wakes up, it is told to let go of the call.

## Measuring

```
docker compose run --rm --build -e MEASURE=1 -e TRIALS=30 tests
```

This runs the measurements instead of the tests: 30 crashes and 30 freezes
without a standby, the same with one, and one quiet minute each way to see
what the standby costs. The silence of each failure is printed. It takes
about ten minutes. See [docs/RESULTS.md](docs/RESULTS.md).

## A public server

None is running. [deploy/README.md](deploy/README.md) has what one small
machine would need: a TLS front, the three audio ports opened, limits on
calls, call length and connections, and the steps. It was tried on one
computer with a local name, not on a real machine.

## One page, two places

The page in `site/` runs in two places:

- **On your computer**, served by Docker at `http://localhost:8080`. Here it
  is connected to the system running next to it, and the call controls are
  real.
- **On the public site**, https://undrop.vercel.app. There is no public
  Undrop server yet, so that copy shows a simulation, marked as a simulation,
  and the test results.

Which backend a copy talks to is set in its `config.js`. The public site
uses `site/static/config.js`, which names no backend. The Docker image
replaces that file with `site/docker/config.js`, which says the backend is
on the same address as the page.

The public page also accepts `?backend=ws://localhost:8080/ws` in its
address, to make it talk to a system on your own computer. A browser may
refuse that, because it is a public page reaching into your machine. In the
one check that was made, it was refused. The reliable way to use the real
system is `http://localhost:8080`.

## Documentation

- [docs/EXPLAIN.md](docs/EXPLAIN.md): what happens from clicking Join to
  hearing audio, step by step, with the file and function for each step.
  Also how a media server is chosen, what is in Redis, how a call is moved
  when its media server fails, and how the standby works.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): every message between the browser,
  signaling, the coordinator and the media servers.
- [docs/DECISIONS.md](docs/DECISIONS.md): each design choice, what was
  rejected, and why.
- [docs/RESULTS.md](docs/RESULTS.md): what was measured, and every number.
- [docs/WIRESHARK.md](docs/WIRESHARK.md): how to capture a call and which
  packets to expect.

## License

MIT. See [LICENSE](LICENSE).
