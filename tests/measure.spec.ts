import { expect, test, type Page } from "@playwright/test";
import { pause, start, unpause } from "./docker";
import {
  closeEveryoneAndSettle,
  crashServerOf,
  expectAllServersUp,
  expectConnected,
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
// reports how long no audio packet arrived: from the last packet over the
// old media server to the first packet over the new one. So one trial gives
// two numbers, one from each listener.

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

async function measure(browser: Parameters<Parameters<typeof test>[2]>[0]["browser"], kind: "crash" | "freeze") {
  const room = uniqueRoom(kind);
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);

  const gaps: number[] = [];
  const noticed: number[] = [];
  const rows: object[] = [];

  for (let trial = 1; trial <= TRIALS; trial++) {
    await Promise.all([settle(alice), settle(bob)]);
    await expectAllServersUp();
    const carrying = (await systemState(room))!.room!.node;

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
      expect(move.gapMs, "a trial without a measured gap is not usable").not.toBeNull();
      gaps.push(move.gapMs!);
      noticed.push(move.noticedMs!);
      rows.push({ trial, who, ...move });
    }
    console.log(
      `${kind} trial ${trial}/${TRIALS}: ${carrying} -> ${done[0].to}, ` +
        `silence ${done[0].gapMs} ms and ${done[1].gapMs} ms, ` +
        `noticed after ${done[0].noticedMs} ms and ${done[1].noticedMs} ms`,
    );
  }

  const result = {
    kind,
    trials: TRIALS,
    silenceMs: summary(gaps),
    noticedMs: summary(noticed),
    reconnectMs: summary(gaps.map((gap, index) => gap - noticed[index])),
    rows,
  };
  // One line that can be copied out of the log as it is.
  console.log(`RESULT ${JSON.stringify(result)}`);
}

test("@measure silence when the media server of a call crashes", async ({ browser }) => {
  test.setTimeout(TRIALS * 30_000 + 60_000);
  await measure(browser, "crash");
});

test("@measure silence when the media server of a call freezes", async ({ browser }) => {
  test.setTimeout(TRIALS * 30_000 + 60_000);
  await measure(browser, "freeze");
});
