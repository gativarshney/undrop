import { expect, test } from "@playwright/test";
import {
  closeEveryoneAndSettle,
  expectAudioFlowing,
  expectConnected,
  openAndJoin,
  openPage,
  readSample,
  uniqueRoom,
} from "./helpers";

// The basics of one call. These need one media server only.

test.afterEach(closeEveryoneAndSettle);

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
  await bob.close();
  await expect(alice.locator("#status")).toContainText("Waiting for the other person");

  // The place is free again: Carol gets in and the two hear each other.
  const carol = await openAndJoin(browser, room);
  await expectConnected(carol);
  await Promise.all([expectAudioFlowing(alice, "alice", 5), expectAudioFlowing(carol, "carol", 5)]);
});

test("a refused microphone gives a clear error and Join works again", async ({ browser }) => {
  const page = await openPage(browser);
  // Make the browser answer the microphone request with "not allowed", the
  // same answer a person gives by pressing Block.
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () =>
      Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  await page.fill("#room", uniqueRoom("refused"));
  await page.click("#join");

  await expect(page.locator("#status")).toContainText("microphone could not be used");
  await expect(page.locator("#join")).toBeEnabled();
  await expect(page.locator("#leave")).toBeDisabled();
});
