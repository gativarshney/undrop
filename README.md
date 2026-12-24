# Undrop

Calls that don't drop when the server does.

Live page: https://undrop.vercel.app

Undrop is a small voice-calling system where a live call is meant to survive
the crash of the media server carrying it. It is a learning project: a small,
from-scratch copy of something large calling platforms already do.

## Status: Phase 1, no failover yet

What exists today is the first building block: **two browser tabs join a room
and hear each other through one C++ media server.**

There is one media server. If it stops, the call ends. Moving a live call to
another server is the goal of the later phases and is not built yet. Nothing
about speed or recovery time has been measured.

## What it will do

- Carry two-party voice calls over WebRTC through a C++ media server. (Built
  in Phase 1.)
- Run two or three media servers, with a coordinator that decides which one
  carries each call.
- Keep the state of every live call in Redis, so that a server can take over
  a call it has never seen.
- Notice when a media server crashes in the middle of a call, and move the
  call to a healthy one so the conversation continues.
- Record what happened (call started, server died, call moved) as an ordered
  event log in Kafka. Kafka is only the record. It does not move calls.
- Run the whole system locally with Docker.

## What is in this repository

| Folder | What it is |
|---|---|
| `media-server/` | The media server. C++17, built on libdatachannel. Receives each person's audio packets and forwards them to the other person. |
| `signaling/` | The signaling server. TypeScript on Node. Carries the setup messages between a browser and the media server. |
| `tests/` | The automated test. Two real browsers join a room and must hear each other. |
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

Two ports are published, both only on this machine (127.0.0.1):

| Port | Used for |
|---|---|
| 8080 (TCP) | The web page, and the signaling WebSocket at `/ws` |
| 40000 (UDP) | Audio packets between the browser and the media server |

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
   tabs, "Packets received" should keep rising and "Media server" should
   show `media-1`.
7. Press **Mute** in one tab. The other tab goes silent, but its "Packets
   received" keeps rising, because a muted tab still sends packets of
   silence.
8. Press **Leave** in one tab. In the other tab "Packets received" stops
   rising. Press **Join** again and it continues.
9. Try a third tab with the same room name. It is refused with a message
   that the room already has two people.

No microphone, or you do not want to talk to yourself? Open
`http://localhost:8080/?source=tone` instead. That tab sends a steady test
tone, and you can watch the numbers without making a sound.

## How to run the test

```
docker compose run --rm --build tests
```

This starts the system if it is not running, then starts Chromium browsers
with fake microphones inside a container. The main test passes only if, for
10 seconds, each browser's count of received audio packets is higher at every
one-second sample, and the received audio is not silence. Other tests cover
leaving and joining again, a third person being refused, and a closed tab
freeing its place.

For a run from a completely clean state:

```
docker compose --profile test down -v
docker compose up -d --build --wait
docker compose run --rm tests
```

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
- [docs/PROTOCOL.md](docs/PROTOCOL.md): every message between the browser,
  signaling and the media server.
- [docs/DECISIONS.md](docs/DECISIONS.md): each design choice, what was
  rejected, and why.
- [docs/WIRESHARK.md](docs/WIRESHARK.md): how to capture a call and which
  packets to expect.

## License

MIT. See [LICENSE](LICENSE).
