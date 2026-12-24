import { expect, test, type Browser, type Page } from "@playwright/test";

// What we read from the browser's own statistics (RTCPeerConnection.getStats).
interface AudioSample {
  packetsReceived: number;
  totalAudioEnergy: number;
}

async function readSample(page: Page): Promise<AudioSample> {
  return page.evaluate(async () => {
    const connection: RTCPeerConnection | null = (window as any).undrop.peerConnection();
    if (!connection) throw new Error("this page has no peer connection");

    const sample = { packetsReceived: 0, totalAudioEnergy: 0 };
    const report = await connection.getStats();
    report.forEach((record: any) => {
      if (record.type === "inbound-rtp" && record.kind === "audio") {
        sample.packetsReceived = record.packetsReceived ?? 0;
        sample.totalAudioEnergy = record.totalAudioEnergy ?? 0;
      }
    });
    return sample;
  });
}

// Every test uses its own room, so one test can never disturb another.
function uniqueRoom(label: string): string {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

// Opens the page as a separate person (its own browser context) and joins.
async function openAndJoin(browser: Browser, room: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/");
  await page.fill("#room", room);
  await page.click("#join");
  return page;
}

async function expectConnected(page: Page): Promise<void> {
  await expect(page.locator("#status")).toContainText("Connected", { timeout: 20_000 });
}

// The core check: for `seconds` seconds, sampled once a second, the number of
// received audio packets must be higher at every single sample, and the
// received audio must not be silence.
async function expectAudioFlowing(page: Page, name: string, seconds = 10): Promise<void> {
  // Wait for the first packet, then start the clock.
  await expect
    .poll(async () => (await readSample(page)).packetsReceived, { timeout: 20_000 })
    .toBeGreaterThan(0);

  const first = await readSample(page);
  let previous = first;
  for (let second = 1; second <= seconds; second++) {
    await page.waitForTimeout(1000);
    const now = await readSample(page);
    expect(now.packetsReceived, `${name}: packets received at second ${second}`).toBeGreaterThan(
      previous.packetsReceived,
    );
    previous = now;
  }

  expect(previous.totalAudioEnergy, `${name}: audio energy must be above zero`).toBeGreaterThan(0);
  expect(previous.totalAudioEnergy, `${name}: audio energy must rise`).toBeGreaterThan(
    first.totalAudioEnergy,
  );
  console.log(
    `${name}: packets ${first.packetsReceived} -> ${previous.packetsReceived}, ` +
      `audio energy ${first.totalAudioEnergy.toFixed(4)} -> ${previous.totalAudioEnergy.toFixed(4)}`,
  );
}

test("two people in a room hear each other for 10 seconds", async ({ browser }) => {
  const room = uniqueRoom("talk");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);

  await Promise.all([expectAudioFlowing(alice, "alice"), expectAudioFlowing(bob, "bob")]);

  // The page itself must show the same story: the media server's node ID and
  // a packet counter above zero.
  for (const page of [alice, bob]) {
    await expect(page.locator("#node")).toHaveText("media-1");
    await expect
      .poll(async () => Number(await page.locator("#stat-received").textContent()))
      .toBeGreaterThan(0);
  }
});

test("after one person leaves and joins again, audio flows again", async ({ browser }) => {
  const room = uniqueRoom("rejoin");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expectAudioFlowing(alice, "alice before", 3);

  await bob.click("#leave");
  await expect(bob.locator("#status")).toHaveText("You left the room.");
  await expect(alice.locator("#status")).toContainText("Waiting for the other person");

  // With Bob gone, nothing may reach Alice any more.
  await alice.waitForTimeout(1000); // let packets already on their way arrive
  const quietStart = await readSample(alice);
  await alice.waitForTimeout(2000);
  const quietEnd = await readSample(alice);
  expect(quietEnd.packetsReceived, "alice must receive nothing while alone").toBe(
    quietStart.packetsReceived,
  );

  // Bob joins again from the same tab. Nothing was restarted.
  await bob.click("#join");
  await expectConnected(bob);
  await expect(alice.locator("#status")).toContainText("The other person is here");

  await Promise.all([
    expectAudioFlowing(alice, "alice after rejoin"),
    expectAudioFlowing(bob, "bob after rejoin"),
  ]);
});

test("a third person gets a clear error", async ({ browser }) => {
  const room = uniqueRoom("full");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);

  const carol = await openAndJoin(browser, room);
  await expect(carol.locator("#status")).toContainText("already has two people");
  // Carol is back to the idle state and can try another room.
  await expect(carol.locator("#join")).toBeEnabled();

  // The two people already in the room are not disturbed.
  await expectAudioFlowing(alice, "alice", 3);
});

test("closing a tab frees the place in the room", async ({ browser }) => {
  const room = uniqueRoom("close");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);

  // Bob closes his tab without pressing Leave.
  await bob.context().close();
  await expect(alice.locator("#status")).toContainText("Waiting for the other person");

  // The place is free again: Carol gets in and the two hear each other.
  const carol = await openAndJoin(browser, room);
  await expectConnected(carol);
  await Promise.all([expectAudioFlowing(alice, "alice", 5), expectAudioFlowing(carol, "carol", 5)]);
});

test("a refused microphone gives a clear error and Join works again", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  // Make the browser answer the microphone request with "not allowed", the
  // same answer a person gives by pressing Block.
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () =>
      Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  await page.goto("/");
  await page.fill("#room", uniqueRoom("refused"));
  await page.click("#join");

  await expect(page.locator("#status")).toContainText("microphone could not be used");
  await expect(page.locator("#join")).toBeEnabled();
  await expect(page.locator("#leave")).toBeDisabled();
});
