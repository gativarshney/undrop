import { expect, test, type Browser, type Page } from "@playwright/test";
import { pause, start, unpause } from "./docker";
import {
  closeEveryoneAndSettle,
  crashServerOf,
  expectAllServersUp,
  expectConnected,
  expectPlaying,
  falseAlarmsOf,
  movesOf,
  openAndJoin,
  readSample,
  systemState,
  uniqueRoom,
  type Move,
} from "./helpers";

// Measurements, not checks. They only run with MEASURE=1 (see
// playwright.config.ts) and print numbers. Nothing here decides pass or
// fail by how fast the system was.
//
// One trial: two people are in a call and audio is flowing. The media server
// that carries the call is made to fail. Each of the two browsers then
// reports how long it had no audio to play: from the last packet over the
// old media server until audio from the new one was there. So one trial
// gives two numbers, one from each listener.
//
// Every failure is measured in two modes. "cold": the call has one
// connection and builds a new one after the failure. "warm": the call has a
// standby, a second media server with a second connection that is already
// carrying the audio.

type Mode = "cold" | "warm";
type Kind = "crash" | "freeze";

const TRIALS = Number(process.env.TRIALS ?? 20);
const MEDIA_SERVERS = ["media-1", "media-2", "media-3"];

test.afterEach(async () => {
  for (const service of MEDIA_SERVERS) {
    await unpause(service);
    await start(service);
  }
  await closeEveryoneAndSettle();
});

// Waits until audio packets have been arriving for a moment, so the next
// failure hits a call that is in a steady state.
async function settle(page: Page): Promise<void> {
  await expect.poll(async () => (await readSample(page)).packetsReceived, { timeout: 20_000 }).toBeGreaterThan(100);
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  // The value below which this share of the trials lies.
  const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return { n: sorted.length, min: sorted[0], median: at(0.5), p95: at(0.95), max: sorted.at(-1), mean: Math.round(mean) };
}

// With a standby, a trial may only start once the standby could take over.
async function standbyReady(page: Page): Promise<void> {
  await expect(page.locator("#standby")).toHaveText(/, ready$/, { timeout: 20_000 });
}

async function measure(browser: Browser, mode: Mode, kind: Kind) {
  const room = uniqueRoom(`${mode}-${kind}`);
  const alice = await openAndJoin(browser, room, { standby: mode === "warm" });
  const bob = await openAndJoin(browser, room, { standby: mode === "warm" });
  await expectConnected(alice);
  await expectConnected(bob);

  const gaps: number[] = [];
  const noticed: number[] = [];
  const rows: object[] = [];

  for (let trial = 1; trial <= TRIALS; trial++) {
    await expectAllServersUp();
    if (mode === "warm") await Promise.all([standbyReady(alice), standbyReady(bob)]);
    await Promise.all([settle(alice), settle(bob)]);
    const carrying = (await systemState(room))!.room!.node;
    // A trial only counts if the failure hits the connection being heard.
    for (const page of [alice, bob]) await expectPlaying(page, carrying);

    if (kind === "crash") await crashServerOf(room);
    else await pause(carrying);

    // Both must have finished exactly one more move than before.
    const done: Move[] = [];
    for (const page of [alice, bob]) {
      await expect.poll(async () => (await movesOf(page)).length, { timeout: 20_000 }).toBe(trial);
      done.push((await movesOf(page)).at(-1)!);
    }
    if (kind === "freeze") await unpause(carrying);

    for (const [who, move] of [["alice", done[0]], ["bob", done[1]]] as const) {
      expect(move.from, "the move started at the media server that failed").toBe(carrying);
      expect(move.how, "the call was moved the way this mode moves it").toBe(mode === "warm" ? "standby" : "reconnect");
      expect(move.gapMs, "a trial without a measured gap is not usable").not.toBeNull();
      gaps.push(move.gapMs!);
      noticed.push(move.noticedMs!);
      rows.push({ trial, who, ...move });
    }
    console.log(
      `${mode} ${kind} trial ${trial}/${TRIALS}: ${carrying} -> ${done[0].to}, ` +
        `silence ${done[0].gapMs} ms and ${done[1].gapMs} ms, ` +
        `noticed after ${done[0].noticedMs} ms and ${done[1].noticedMs} ms`,
    );
  }

  const result = {
    mode,
    kind,
    trials: TRIALS,
    silenceMs: summary(gaps),
    noticedMs: summary(noticed),
    reconnectMs: summary(gaps.map((gap, index) => gap - noticed[index])),
    // How often a browser switched to the standby with no failure behind it.
    falseAlarms: await Promise.all([alice, bob].map(falseAlarmsOf)),
    rows,
  };
  // One line that can be copied out of the log as it is.
  console.log(`RESULT ${JSON.stringify(result)}`);
}

for (const mode of ["cold", "warm"] as const) {
  for (const kind of ["crash", "freeze"] as const) {
    test(`@measure ${mode}: silence when the media server of a call ${kind === "crash" ? "crashes" : "freezes"}`, async ({ browser }) => {
      test.setTimeout(TRIALS * 30_000 + 60_000);
      await measure(browser, mode, kind);
    });
  }
}

// ---- What a standby costs --------------------------------------------------------

const QUIET_SECONDS = Number(process.env.QUIET_SECONDS ?? 60);

// Everything one browser has sent and received over all its connections to
// media servers, as the browser itself counted it. This includes the
// packet headers and the encryption, not only the audio.
async function trafficOf(page: Page) {
  return page.evaluate(async () => {
    const total = { connections: 0, bytesSent: 0, bytesReceived: 0, packetsSent: 0, packetsReceived: 0 };
    for (const connection of (window as any).undrop.connections() as RTCPeerConnection[]) {
      total.connections++;
      (await connection.getStats()).forEach((record: any) => {
        if (record.type !== "transport") return;
        total.bytesSent += record.bytesSent ?? 0;
        total.bytesReceived += record.bytesReceived ?? 0;
        total.packetsSent += record.packetsSent ?? 0;
        total.packetsReceived += record.packetsReceived ?? 0;
      });
    }
    return total;
  });
}

// A healthy call, with nothing failing. Two things are read from it: how
// much one browser sends and receives, and how often it switched to the
// standby although nothing was wrong.
test("@measure what a standby costs while nothing fails", async ({ browser }) => {
  test.setTimeout(2 * QUIET_SECONDS * 1000 + 120_000);

  for (const mode of ["cold", "warm"] as const) {
    const room = uniqueRoom(`quiet-${mode}`);
    const alice = await openAndJoin(browser, room, { standby: mode === "warm" });
    const bob = await openAndJoin(browser, room, { standby: mode === "warm" });
    await expectConnected(alice);
    await expectConnected(bob);
    if (mode === "warm") await Promise.all([standbyReady(alice), standbyReady(bob)]);
    await Promise.all([settle(alice), settle(bob)]);

    const before = await trafficOf(alice);
    const startedAt = Date.now();
    await alice.waitForTimeout(QUIET_SECONDS * 1000);
    const after = await trafficOf(alice);
    const seconds = (Date.now() - startedAt) / 1000;

    const perSecond = (key: "bytesSent" | "bytesReceived" | "packetsSent" | "packetsReceived") =>
      Math.round((after[key] - before[key]) / seconds);
    const result = {
      mode,
      seconds: Math.round(seconds),
      connections: after.connections,
      sentKbitPerSecond: Math.round((perSecond("bytesSent") * 8) / 100) / 10,
      receivedKbitPerSecond: Math.round((perSecond("bytesReceived") * 8) / 100) / 10,
      packetsSentPerSecond: perSecond("packetsSent"),
      packetsReceivedPerSecond: perSecond("packetsReceived"),
      falseAlarms: await Promise.all([alice, bob].map(falseAlarmsOf)),
      moves: (await movesOf(alice)).length + (await movesOf(bob)).length,
    };
    console.log(`COST ${JSON.stringify(result)}`);
    await closeEveryoneAndSettle();
  }
});
