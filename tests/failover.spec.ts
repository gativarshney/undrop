import { expect, test } from "@playwright/test";
import { kill, pause, restartCount, start, unpause } from "./docker";
import {
  closeEveryoneAndSettle,
  expectAllServersUp,
  expectAudioFlowing,
  expectConnected,
  movesOf,
  openAndJoin,
  systemState,
  uniqueRoom,
} from "./helpers";

// What happens to a call when the media server that carries it fails.
// These tests make real media servers fail in three different ways.

const MEDIA_SERVERS = ["media-1", "media-2", "media-3"];

test.afterEach(async () => {
  // Whatever a test froze or stopped runs again, also when the test failed.
  for (const service of MEDIA_SERVERS) {
    await unpause(service);
    await start(service);
  }
  await closeEveryoneAndSettle();
});

test("a call moves to another media server when its own one crashes", async ({ browser }) => {
  const room = uniqueRoom("crash");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#node")).toHaveText("media-1");

  // A second call on another media server. It must not notice anything.
  const other = uniqueRoom("bystander");
  const carol = await openAndJoin(browser, other);
  const dave = await openAndJoin(browser, other);
  await expectConnected(carol);
  await expectConnected(dave);
  await expect(carol.locator("#node")).toHaveText("media-2");

  await Promise.all([expectAudioFlowing(alice, "alice before the crash", 3), expectAudioFlowing(bob, "bob before the crash", 3)]);
  const restartsBefore = await restartCount("media-1");

  // Carol and Dave are listened to for twelve seconds. Two seconds in,
  // Alice presses the button that crashes the media server of her call.
  const bystanders = Promise.all([
    expectAudioFlowing(carol, "carol on another server", 12),
    expectAudioFlowing(dave, "dave on another server", 12),
  ]);
  await alice.waitForTimeout(2000);
  // The coordinator refuses to crash a media server that has only just
  // started, so the button is pressed until it agrees.
  await expect(async () => {
    await alice.click("#crash-server");
    await expect(alice.locator("#crash-note")).toHaveText("Asked media-1 to end its process.", { timeout: 1000 });
  }).toPass({ timeout: 20_000 });

  // The call is now on media-3: media-2 already has a call, media-3 has
  // none. Nobody pressed Join. Both are still in the room.
  for (const page of [alice, bob]) {
    await expect(page.locator("#node")).toHaveText("media-3");
    await expect(page.locator("#status")).toHaveText("Connected. The other person is here.");
    await expect(page.locator("#stat-moves")).toHaveText("1");
    await expect(page.locator("#leave")).toBeEnabled();
  }
  await Promise.all([expectAudioFlowing(alice, "alice after the move", 10), expectAudioFlowing(bob, "bob after the move", 10)]);

  for (const [name, page] of [["alice", alice], ["bob", bob]] as const) {
    const moves = await movesOf(page);
    expect(moves.length, `${name} was moved exactly once`).toBe(1);
    expect(moves[0]).toMatchObject({ from: "media-1", to: "media-3" });
    expect(moves[0].gapMs, `${name} measured the silence`).toBeGreaterThan(0);
    console.log(`${name}: silence of ${moves[0].gapMs} ms, of which ${moves[0].noticedMs} ms until told`);
  }

  // The process really died: Docker had to start that container again.
  await expect.poll(() => restartCount("media-1")).toBe(restartsBefore + 1);
  await expectAllServersUp();
  const state = await systemState(room);
  expect(state?.room).toEqual({ name: room, node: "media-3", people: 2 });
  expect(state?.nodes[0]).toEqual({ id: "media-1", up: true, rooms: 0 });
  await expect(alice.locator('#server-list [data-node="media-3"] dd')).toHaveText("Carrying your call");

  // The other call lost nothing and was not moved.
  await bystanders;
  expect(await movesOf(carol)).toEqual([]);
  expect(await movesOf(dave)).toEqual([]);
});

test("a call moves when its media server freezes without closing anything", async ({ browser }) => {
  const room = uniqueRoom("freeze");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#node")).toHaveText("media-1");
  await Promise.all([expectAudioFlowing(alice, "alice before the freeze", 3), expectAudioFlowing(bob, "bob before the freeze", 3)]);
  const restartsBefore = await restartCount("media-1");

  // A frozen process closes no connection. Only its silence gives it away.
  await pause("media-1");

  for (const page of [alice, bob]) {
    await expect(page.locator("#node")).toHaveText("media-2", { timeout: 10_000 });
    await expect(page.locator("#status")).toHaveText("Connected. The other person is here.");
  }
  await Promise.all([expectAudioFlowing(alice, "alice after the move", 6), expectAudioFlowing(bob, "bob after the move", 6)]);
  for (const [name, page] of [["alice", alice], ["bob", bob]] as const) {
    const moves = await movesOf(page);
    expect(moves.length, `${name} was moved exactly once`).toBe(1);
    console.log(`${name}: silence of ${moves[0].gapMs} ms, of which ${moves[0].noticedMs} ms until told`);
  }
  expect((await systemState())?.nodes[0]).toEqual({ id: "media-1", up: false, rooms: 0 });

  // The frozen server wakes up and still believes it carries the call. It
  // must be told to let go, and the call on media-2 must not be touched.
  await unpause("media-1");
  await expectAllServersUp();
  await Promise.all([expectAudioFlowing(alice, "alice after the thaw", 5), expectAudioFlowing(bob, "bob after the thaw", 5)]);
  expect((await movesOf(alice)).length).toBe(1);
  expect((await systemState(room))?.room).toEqual({ name: room, node: "media-2", people: 2 });
  expect(await restartCount("media-1"), "the frozen media server must not crash when it wakes up").toBe(restartsBefore);
});

test("when no other media server is running, the call ends and says why", async ({ browser }) => {
  await kill("media-2");
  await kill("media-3");
  await expect.poll(async () => (await systemState())?.nodes.filter((node) => node.up).length).toBe(1);

  const room = uniqueRoom("alone");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#node")).toHaveText("media-1");

  await kill("media-1");

  for (const page of [alice, bob]) {
    await expect(page.locator("#status")).toHaveText(
      "Media server media-1 stopped and no other one is running. The call has ended.",
    );
    await expect(page.locator("#join")).toBeEnabled();
  }
  expect((await systemState(room))?.room).toBeNull();
});
