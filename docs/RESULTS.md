# Measured results

Every silence and traffic number that the README and the web page quote
comes from this file. No result here is a guess or a goal: every one
was measured. One step of the measurement is worked out and not read
directly. See the last point under "What these numbers do not say".

## The short version

Silence in a call when its media server fails, in milliseconds. Median
of 60 numbers each, all from one run on one computer:

| The media server | Cold reconnect | Warm standby |
|---|---|---|
| crashes | 211 | 20 |
| freezes | 1060 | 130 |

Median here means the 30th smallest of the 60 numbers.

The longest silence seen:

| The media server | Cold reconnect | Warm standby |
|---|---|---|
| crashes | 615 | 56 |
| freezes | 1220 | 160 |

The price of the standby: each browser sends and receives its audio
twice, and two media servers work for one call.

Everything ran on one computer. Read "Where it was measured" before
using these numbers anywhere.

## What is measured

Two people are in a call and audio is flowing. The media server that
carries the call is made to fail. The number is the **silence**: how long
the listening browser had no audio to play.

- It starts at the last audio packet that arrived over the old media
  server.
- It ends when audio from the new media server is there: at the first
  packet over a newly built connection, or at the moment the browser
  switches to a connection that was already carrying the audio.

It is measured inside each browser, from the browser's own counters
(`getStats`), by the code in `site/src/call.ts`. Each of the two people
measures the other one's audio, so one failure gives two numbers.

Two kinds of failure are used:

- **Crash.** The process of the media server ends on the spot. Its
  connections close, and the coordinator sees that at once.
- **Freeze.** The media server is frozen with `docker pause`. Nothing
  closes. It only stops answering, which is what a hung program or a cut
  cable looks like. Somebody has to notice the silence.

Two ways of recovering are compared:

- **Cold reconnect.** Nothing is prepared. After the failure the
  coordinator picks another media server and each browser builds a new
  connection to it.
- **Warm standby.** Each browser keeps a second, complete connection to a
  second media server and sends its microphone to both. When the first
  goes silent, the browser plays the second.

## Where it was measured

- One Windows 11 computer with Docker Desktop. All seven containers of
  the system and both browsers run on that one machine. The browsers
  run in an eighth container, the test container, so audio goes from
  container to container.
- The browsers are two separate pages of one Chromium 161 (Playwright
  1.66.1), without a window, with a fake microphone that beeps.
- Heartbeat every 250 ms (the media server's default, in
  `media-server/src/config.hpp`), heartbeat limit 1000 ms (set in
  `docker-compose.yml`).
- 30 failures of each kind and each way of recovering, one after
  another, in one call. All four series come from the same run of the
  same code, so they can be compared.

**Read this before using the numbers.** Everything is on one machine, so
the network between the parts adds almost nothing. This was not
measured here. On the internet every message takes tens of
milliseconds, and building a new connection needs several of them one
after another. The cold numbers are a lower limit, not a prediction.
The warm numbers depend much less on the network, because the
connection that takes over is already built, but that was not checked
on a real network either. One call at a time was measured, on servers
that had nothing else to do.

## Cold reconnect

Silence in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 at or below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 169 | 211 | 437 | 615 |
| Freeze | 60 | 919 | 1060 | 1193 | 1220 |

The silence has two parts. "Noticing" is the time until the browser is
told that the call is being moved. "Connecting" is the rest: building the
new connection until its first audio packet arrives.

Noticing, in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 at or below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 8 | 25 | 76 | 90 |
| Freeze | 60 | 757 | 880 | 987 | 1020 |

Connecting, in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 at or below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 149 | 188 | 361 | 526 |
| Freeze | 60 | 150 | 182 | 222 | 239 |

What this shows:

- The middle value of connecting is about the same for both kinds of
  failure (188 and 182 ms). The crash series has four long values, from
  361 to 526 ms. They come from its first two failures, which were the
  first two failures of the whole run.
- Almost all of the difference is noticing. A crash is seen within a few
  hundredths of a second, because the dead process's connection closes.
  A freeze is only seen when the heartbeat limit runs out. The limit is
  1000 ms and the last heartbeat arrived up to 250 ms before the freeze,
  so noticing takes between 750 and 1000 ms plus a little.
- The middle value for a freeze is not stable from run to run. Earlier
  runs of the same measurement, on earlier versions of the code, gave
  medians between 959 and 1140 ms, with nearly the same shortest and
  longest values. Where a freeze lands inside the 250 ms heartbeat cycle
  decides it. The range is the thing to trust.

## Warm standby

Silence in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 at or below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 7 | 20 | 46 | 56 |
| Freeze | 60 | 100 | 130 | 157 | 160 |

There is no "connecting" part. The connection that takes over was built
before the failure: when the call started, or right after the previous
failure, when the call was given a new standby. The whole silence is
the time until the browser plays the other connection.

What this shows:

- **After a crash** the coordinator tells the browsers within a few
  hundredths of a second, and the browser plays the standby at once.
  Audio packets come 20 ms apart, so a silence of up to 20 ms means
  that no packet was missing at all. That was so for 32 of the
  60 numbers. The longest, 56 ms, is about
  3 packets.
- **After a freeze** nobody tells the browser anything for most of a
  second. It switches by itself, once the primary has been silent for
  100 ms while the standby kept delivering. The numbers sit just above
  that limit. They are longer than 100 ms because the browser looks 50
  times a second and its counters can be up to 50 ms old.
- The freeze numbers do not depend on the heartbeat at all, so they do
  not have the wide spread the cold ones have.
- In all 60 warm failures the call was moved by switching, never by
  building a new connection.

## What the standby costs

One healthy call was left alone for 60 seconds without a standby and
for 60 seconds with one. The numbers are what one browser sent and
received over all its connections, from its own counters:

| | Without standby | With standby |
|---|---|---|
| Connections per browser | 1 | 2 |
| Sent, kbit per second | 35.4 | 71.4 |
| Received, kbit per second | 36 | 71.3 |
| Packets sent per second | 50 | 101 |
| Packets received per second | 50 | 100 |

- Traffic doubles, as expected. For one audio stream that is small. For
  video it would not be.
- A second media server holds every person of the call. Its processor
  use was **not measured**.
- False alarms in that minute, where a browser switches to the standby
  although the primary was fine: 0. Moves: 0. One quiet minute on one
  machine says little about a real network, where packets do arrive
  late in bursts. The 100 ms limit was not tuned on one.

## What these numbers do not say

- Nothing about a real network. See the warning above.
- Nothing about what a person hears. A browser hides a short gap by
  stretching the last sound, and it needs a moment to start playing a
  new connection. The gap in the packets is not the gap in the ear.
- Nothing about many calls. One call was measured at a time.
- Nothing about other browsers. Only Chromium was used.
- A page in a background tab may look at its connections less often than
  50 times a second, because browsers slow down timers there. Then the
  switch after a freeze takes longer. Not measured.
- The first packet over a new connection is found by looking at the
  counters every 20 ms and stepping back. That is good to a few
  milliseconds, not exact.
- The numbers were taken with the page as it was before the live picture.
  Old and new page were then compared side by side, without a standby.
  Median silence, old page against new page: freezes 1109 and 1110 ms (12
  freezes), crashes 225 and 260 ms (12 crashes), and in a second round 199
  and 214 ms (24 crashes). So the new page is probably a little slower
  after a crash without a standby. Why was not looked into. With a standby
  the two pages were not compared.

## How to repeat it

```
docker compose --profile test down -v
docker compose up -d --build --wait
docker compose run --rm --build -e MEASURE=1 -e TRIALS=30 tests
```

Each measurement prints one line per failure and at the end a line that
starts with `RESULT` and holds every number as JSON. The cost
measurement prints two lines that start with `COST`.

## Every number

Silence in milliseconds, sorted. Two numbers per failure.

**Cold reconnect, crash**

169, 170, 170, 181, 181, 183, 188, 188, 188, 190, 191, 191, 192, 197, 199,
199, 200, 200, 200, 200, 200, 201, 201, 209, 209, 210, 210, 210, 211, 211,
211, 213, 213, 219, 219, 221, 221, 222, 223, 227, 229, 230, 231, 232, 237,
239, 241, 242, 244, 247, 247, 262, 271, 289, 291, 302, 437, 458, 607, 615

**Cold reconnect, freeze**

919, 921, 951, 959, 970, 980, 980, 981, 989, 991, 992, 993, 1001, 1002,
1009, 1009, 1011, 1024, 1030, 1031, 1032, 1034, 1039, 1040, 1041, 1041,
1041, 1051, 1051, 1060, 1060, 1061, 1062, 1066, 1069, 1071, 1079, 1080,
1081, 1100, 1100, 1110, 1110, 1110, 1112, 1120, 1120, 1120, 1124, 1127,
1127, 1136, 1173, 1181, 1188, 1192, 1193, 1193, 1212, 1220

**Warm standby, crash**

7, 7, 10, 10, 10, 11, 11, 11, 12, 13, 13, 13, 13, 13, 13, 13, 14, 15, 15,
15, 17, 17, 17, 17, 18, 18, 19, 19, 19, 20, 20, 20, 21, 21, 22, 23, 23, 23,
24, 24, 25, 25, 25, 25, 26, 26, 26, 27, 28, 31, 31, 33, 35, 37, 39, 41, 46,
52, 54, 56

**Warm standby, freeze**

100, 101, 109, 109, 109, 110, 110, 110, 111, 111, 111, 114, 119, 119, 120,
120, 120, 120, 121, 121, 122, 122, 127, 129, 129, 129, 129, 129, 129, 130,
130, 131, 131, 131, 132, 138, 139, 140, 140, 140, 140, 141, 141, 141, 141,
141, 141, 141, 141, 142, 149, 149, 150, 151, 151, 151, 157, 159, 160, 160

Measured on 24 December 2026.
