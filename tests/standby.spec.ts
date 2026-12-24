import { expect, test } from "@playwright/test";
import { kill, pause, restartCount, start, unpause } from "./docker";
import {
  closeEveryoneAndSettle,
  expectAllServersUp,
  expectAudioFlowing,
  expectConnected,
  expectPlaying,
  movesOf,
  openAndJoin,
  pressCrash,
  systemState,
  uniqueRoom,
} from "./helpers";

// The warm standby: every call has a second media server with a second,
// ready connection. These tests fail the primary and the standby for real.
// The page asks for a standby unless told otherwise, so nothing special is
// needed to get one.

const MEDIA_SERVERS = ["media-1", "media-2", "media-3"];

test.afterEach(async () => {
  // Whatever a test froze or stopped runs again, also when the test failed.
  for (const service of MEDIA_SERVERS) {
    await unpause(service);
    await start(service);
  }
  await closeEveryoneAndSettle();
});

test("a call has a ready standby on a second media server", async ({ browser }) => {
  const room = uniqueRoom("spare");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);

  for (const page of [alice, bob]) {
    await expect(page.locator("#node")).toHaveText("media-1");
    await expect(page.locator("#standby")).toHaveText("media-2, ready");
  }
  expect((await systemState(room))?.room).toEqual({ name: room, node: "media-1", standby: "media-2", people: 2 });
  await expect(alice.locator('#server-list [data-node="media-2"] dd')).toHaveText("Standing by for your call");

  await Promise.all([expectAudioFlowing(alice, "alice", 5), expectAudioFlowing(bob, "bob", 5)]);
  // Both connections carry the same audio. The one that is heard must be
  // the primary's, also when the standby's first packet came in first.
  for (const page of [alice, bob]) await expectPlaying(page, "media-1");
  expect(await movesOf(alice)).toEqual([]);
});

test("when the primary crashes the standby takes over, and sound arrives in every second", async ({ browser }) => {
  const room = uniqueRoom("takeover");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#standby")).toHaveText("media-2, ready");
  await expect(bob.locator("#standby")).toHaveText("media-2, ready");
  const restartsBefore = await restartCount("media-1");

  // Both are listened to for ten seconds, right across the crash. With a
  // cold reconnect this check could not pass: the counters of a new
  // connection start again from zero.
  const listening = Promise.all([
    expectAudioFlowing(alice, "alice across the crash", 10),
    expectAudioFlowing(bob, "bob across the crash", 10),
  ]);
  await alice.waitForTimeout(3000);
  await pressCrash(alice, "media-1");
  await listening;

  for (const [name, page] of [["alice", alice], ["bob", bob]] as const) {
    await expect(page.locator("#node")).toHaveText("media-2");
    await expectPlaying(page, "media-2");
    await expect(page.locator("#stat-how")).toHaveText("switched to the standby");
    const moves = await movesOf(page);
    expect(moves.length, `${name} was moved exactly once`).toBe(1);
    expect(moves[0]).toMatchObject({ from: "media-1", to: "media-2", how: "standby" });
    console.log(`${name}: silence of ${moves[0].gapMs} ms`);
  }
  await expect.poll(() => restartCount("media-1")).toBe(restartsBefore + 1);

  // The call has used up its spare, so it is given a new one.
  for (const page of [alice, bob]) await expect(page.locator("#standby")).toHaveText("media-3, ready");
  expect((await systemState(room))?.room).toEqual({ name: room, node: "media-2", standby: "media-3", people: 2 });

  // And that one works too: the second failure is survived the same way.
  await pressCrash(alice, "media-2");
  for (const page of [alice, bob]) {
    await expect(page.locator("#node")).toHaveText("media-3");
    await expect(page.locator("#stat-moves")).toHaveText("2");
  }
  await Promise.all([expectAudioFlowing(alice, "alice on the third server", 5), expectAudioFlowing(bob, "bob on the third server", 5)]);
  expect((await movesOf(alice))[1]).toMatchObject({ from: "media-2", to: "media-3", how: "standby" });
});

test("when the primary freezes, the browser switches before the coordinator can know", async ({ browser }) => {
  const room = uniqueRoom("quiet");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#standby")).toHaveText("media-2, ready");
  await expect(bob.locator("#standby")).toHaveText("media-2, ready");
  for (const page of [alice, bob]) await expectPlaying(page, "media-1");

  const listening = Promise.all([
    expectAudioFlowing(alice, "alice across the freeze", 10),
    expectAudioFlowing(bob, "bob across the freeze", 10),
  ]);
  await alice.waitForTimeout(3000);
  await pause("media-1");
  await listening;

  for (const [name, page] of [["alice", alice], ["bob", bob]] as const) {
    await expect(page.locator("#node")).toHaveText("media-2");
    await expectPlaying(page, "media-2");
    const moves = await movesOf(page);
    expect(moves.length, `${name} was moved exactly once`).toBe(1);
    expect(moves[0]).toMatchObject({ from: "media-1", to: "media-2", how: "standby" });
    // The coordinator needs at least 750 ms to notice a frozen media
    // server. A shorter silence proves the browser did not wait for it.
    expect(moves[0].gapMs, `${name} switched by itself`).toBeLessThan(750);
    console.log(`${name}: silence of ${moves[0].gapMs} ms`);
  }

  // The frozen server wakes up. It must let go and disturb nobody.
  await unpause("media-1");
  await expectAllServersUp();
  await Promise.all([expectAudioFlowing(alice, "alice after the thaw", 5), expectAudioFlowing(bob, "bob after the thaw", 5)]);
  expect((await movesOf(alice)).length).toBe(1);
});

test("when the standby fails, the call is not disturbed and gets a new standby", async ({ browser }) => {
  const room = uniqueRoom("lost-spare");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#standby")).toHaveText("media-2, ready");
  for (const page of [alice, bob]) await expectPlaying(page, "media-1");

  const listening = Promise.all([
    expectAudioFlowing(alice, "alice while the standby dies", 8),
    expectAudioFlowing(bob, "bob while the standby dies", 8),
  ]);
  await alice.waitForTimeout(2000);
  await kill("media-2");
  await listening;

  for (const page of [alice, bob]) {
    await expect(page.locator("#node")).toHaveText("media-1");
    await expect(page.locator("#standby")).toHaveText("media-3, ready");
    await expectPlaying(page, "media-1");
    expect(await movesOf(page)).toEqual([]);
  }
  expect((await systemState(room))?.room).toEqual({ name: room, node: "media-1", standby: "media-3", people: 2 });
});
