# Measured results

Every number in this project comes from this file. Nothing here is an
estimate or a goal.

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
  cable looks like. The coordinator has to notice the silence.

## Where it was measured

- One Windows 11 computer with Docker Desktop. All seven containers and
  both browsers run on that one machine.
- The browsers are Chromium 161 (Playwright 1.66.1), without a window,
  with a fake microphone that beeps.
- Heartbeat every 250 ms, heartbeat limit 1000 ms, as in
  `docker-compose.yml`.
- 30 failures of each kind, one after another, in one call.

**Read this before using the numbers.** Everything is on one machine, so
a message between any two parts takes well under a millisecond. On the
internet every message takes tens of milliseconds, and building a new
connection needs several of them one after another. These numbers are a
lower limit for that part, not a prediction. One call at a time was
measured, on servers that had nothing else to do.

## Cold reconnect

Nothing is prepared before the failure. After it, the coordinator picks
another media server and each browser builds a new connection to it.

Silence in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 150 | 180 | 212 | 230 |
| Freeze | 60 | 909 | 1140 | 1190 | 1199 |

The silence has two parts. "Noticing" is the time until the browser is
told that the call is being moved. "Connecting" is the rest: building the
new connection until its first audio packet arrives.

Noticing, in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 5 | 20 | 40 | 57 |
| Freeze | 60 | 756 | 977 | 1012 | 1022 |

Connecting, in milliseconds:

| | Numbers | Shortest | Median | 95 of 100 below | Longest |
|---|---|---|---|---|---|
| Crash | 60 | 135 | 157 | 183 | 190 |
| Freeze | 60 | 143 | 165 | 186 | 201 |

What this shows:

- Connecting takes about the same time for both kinds of failure. It
  does not depend on how the media server died.
- Almost all of the difference is noticing. A crash is seen within a few
  hundredths of a second, because the dead process's connection closes.
  A freeze is only seen when the heartbeat limit runs out. The limit is
  1000 ms and the last heartbeat arrived up to 250 ms before the freeze,
  so noticing takes between 750 and 1000 ms plus a little.
- The middle value for a freeze is not stable from run to run. An
  earlier run of the same 30 freezes gave a median of 959 ms, with the
  same shortest and longest values. Where a freeze lands inside the
  250 ms heartbeat cycle decides it. The range is the thing to trust.

## What these numbers do not say

- Nothing about a real network. See the warning above.
- Nothing about what a person hears. A browser hides a short gap by
  stretching the last sound, and it needs a moment to start playing a
  new connection. The gap in the packets is not the gap in the ear.
- Nothing about many calls. One call was measured at a time.
- Nothing about other browsers. Only Chromium was used.
- The first packet over a new connection is found by looking at the
  counters every 20 ms and stepping back. That is good to a few
  milliseconds, not exact.

## How to repeat it

```
docker compose --profile test down -v
docker compose up -d --build --wait
docker compose run --rm -e MEASURE=1 -e TRIALS=30 tests
```

Each measurement prints one line per failure and at the end a line that
starts with `RESULT` and holds every number as JSON.

## Every number

Silence in milliseconds, sorted. Two numbers per failure.

**Cold reconnect, crash**

150, 150, 151, 159, 160, 160, 160, 160, 160, 160, 161, 161, 167, 168, 169,
169, 169, 169, 169, 170, 170, 170, 171, 171, 171, 172, 179, 179, 180, 180,
180, 180, 180, 180, 181, 181, 181, 181, 182, 182, 189, 189, 190, 191, 191,
192, 192, 197, 199, 200, 200, 202, 210, 211, 211, 211, 212, 213, 230, 230

**Cold reconnect, freeze**

909, 921, 940, 941, 950, 952, 1049, 1060, 1070, 1088, 1099, 1112, 1120,
1120, 1120, 1121, 1122, 1129, 1129, 1129, 1130, 1130, 1130, 1132, 1139,
1139, 1139, 1139, 1140, 1140, 1140, 1141, 1141, 1141, 1142, 1150, 1150,
1150, 1151, 1151, 1151, 1152, 1152, 1159, 1159, 1160, 1161, 1168, 1168,
1170, 1170, 1170, 1181, 1190, 1190, 1190, 1190, 1191, 1192, 1199

Measured on 2026-12-24.
