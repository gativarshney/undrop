# Undrop

Calls that don't drop when the server does.

Live page: https://undrop.vercel.app

Undrop is a small voice-calling system where a live call is meant to survive
the crash of the media server carrying it. It is a learning project: a small,
from-scratch copy of something large calling platforms already do.

## Status: Phase 2 of 4, no failover yet

What exists today:

- Two people join a room in a browser and hear each other through a C++
  media server.
- **Three media servers** run side by side. A **coordinator** decides which
  one carries each new call, always the least busy, and keeps the state of
  every running call in **Redis**.
- The coordinator can crash and restart during a call. The call goes on, and
  the new coordinator reads back every call from Redis.
- If a media server stops, the calls on it **end**. The people are told why
  and can call again at once on a server that is running. Calls on the other
  servers are not disturbed.

Moving a live call to another server without hanging up is the goal of the
next two phases and is not built yet. Nothing about speed or recovery time
has been measured.

## What it will do

- Carry two-party voice calls over WebRTC through a C++ media server. (Built.)
- Run three media servers, with a coordinator that decides which one carries
  each call. (Built.)
- Keep the state of every live call in Redis, so that it outlives the
  coordinator. (Built.)
- Notice when a media server crashes in the middle of a call, and move the
  call to a healthy one so the conversation continues. (Next.)
- Keep a warm second connection ready, so the move is faster, and measure
  the difference. (After that.)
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
| `docs/` | Explanations: how a call is set up, the message formats, the decisions, and how to look at the packets. |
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
4. Leave the room name as `demo` and press **Join**. Allow the microphone
   when the browser asks.
5. Open `http://localhost:8080` in a second tab and press **Join** there too.
6. Speak. You should hear yourself in the headphones, a moment late. In both
   tabs, "Packets received" should keep rising, and the drawing on the page
   should light up the media server that carries the call.
7. Press **Mute** in one tab. The other tab goes silent, but its "Packets
   received" keeps rising, because a muted tab still sends packets of
   silence.
8. Press **Leave** in one tab. In the other tab "Packets received" stops
   rising. Press **Join** again and it continues.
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
for 10 seconds, each browser's count of received audio packets is higher at
every one-second sample, and the received audio is not silence.

There are eight tests:

- In `tests/call.spec.ts`, the basics of one call: two people hear each
  other, leaving and joining again, a third person being refused, a closed
  tab freeing its place, and a refused microphone.
- In `tests/servers.spec.ts`, the system around the call: three rooms land
  on three media servers, the coordinator is killed and restarted during a
  call, and a media server is killed while two calls run.

The second group stops real containers. For that the test container is
given the Docker socket. Nothing else is.

The coordinator's own rules also have 11 unit tests in
`coordinator/src/coordinator.test.ts`. They run every time its image is
built, and a failure stops the build.

For a run from a completely clean state:

```
docker compose --profile test down -v
docker compose up -d --build --wait
docker compose run --rm tests
```

## Trying a failure by hand

With two tabs in a call, in another terminal:

```
docker compose restart coordinator
```

The call goes on. Then find the media server that carries the call (the
drawing on the page shows it) and stop it, for example:

```
docker compose kill media-1
```

Both tabs are told that the media server stopped. Press Join again in both
and the call is placed on another one. Bring the stopped one back with
`docker compose start media-1`.

## One page, two places

The page in `site/` runs in two places:

- **On your computer**, served by Docker at `http://localhost:8080`. Here it
  is connected to the system running next to it, and the call controls are
  real.
- **On the public site**, https://undrop.vercel.app. There is no public
  Undrop server yet, so that copy shows a simulation, marked as a simulation,
  and the test results.

Which backend a copy talks to is set in `site/static/config.js`.

The public page also accepts `?backend=ws://localhost:8080/ws` in its
address, to make it talk to a system on your own computer. A browser may
refuse that, because it is a public page reaching into your machine. In the
one check that was made, it was refused. The reliable way to use the real
system is `http://localhost:8080`.

## Documentation

- [docs/EXPLAIN.md](docs/EXPLAIN.md): what happens from clicking Join to
  hearing audio, step by step, with the file and function for each step.
  Also how a media server is chosen, what is in Redis, and what happens
  when a part stops.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): every message between the browser,
  signaling, the coordinator and the media servers.
- [docs/DECISIONS.md](docs/DECISIONS.md): each design choice, what was
  rejected, and why.
- [docs/WIRESHARK.md](docs/WIRESHARK.md): how to capture a call and which
  packets to expect.

## License

MIT. See [LICENSE](LICENSE).
