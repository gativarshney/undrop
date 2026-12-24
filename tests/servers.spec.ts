import { expect, test } from "@playwright/test";
import { kill, restart, restartCount, start } from "./docker";
import {
  closeEveryoneAndSettle,
  expectAudioFlowing,
  expectConnected,
  joinsPossible,
  openAndJoin,
  systemState,
  uniqueRoom,
} from "./helpers";

// Several media servers, the coordinator, and what happens when one of them
// stops. These tests stop real containers.

test.afterEach(async () => {
  // Whatever a test stopped is started again, also when the test failed.
  for (const service of ["media-1", "media-2", "media-3", "coordinator"]) await start(service);
  await closeEveryoneAndSettle();
});

test("three rooms are carried by three different media servers", async ({ browser }) => {
  // The system is idle, so the rooms are placed in order: the first on
  // media-1, the second on media-2, the third on media-3.
  const pairs = [];
  for (const node of ["media-1", "media-2", "media-3"]) {
    const room = uniqueRoom("place");
    const first = await openAndJoin(browser, room);
    await expectConnected(first);
    const second = await openAndJoin(browser, room);
    await expectConnected(second);

    // Both people in a room are on the same media server.
    await expect(first.locator("#node")).toHaveText(node);
    await expect(second.locator("#node")).toHaveText(node);
    expect((await systemState(room))?.room).toEqual({ name: room, node, people: 2 });
    // The picture of the servers on the page says the same.
    await expect(first.locator(`#server-list [data-node="${node}"] dd`)).toHaveText("Carrying your call");
    pairs.push({ node, first, second });
  }

  // Audio really flows through each of the three, all at the same time.
  await Promise.all(
    pairs.flatMap(({ node, first, second }) => [
      expectAudioFlowing(first, `first person on ${node}`, 5),
      expectAudioFlowing(second, `second person on ${node}`, 5),
    ]),
  );

  expect((await systemState())?.nodes).toEqual([
    { id: "media-1", up: true, rooms: 1 },
    { id: "media-2", up: true, rooms: 1 },
    { id: "media-3", up: true, rooms: 1 },
  ]);
});

test("the coordinator restarts during a call and the call goes on", async ({ browser }) => {
  const room = uniqueRoom("restart");
  const alice = await openAndJoin(browser, room);
  const bob = await openAndJoin(browser, room);
  await expectConnected(alice);
  await expectConnected(bob);

  const mediaServers = ["media-1", "media-2", "media-3"];
  const crashesBefore = await Promise.all(mediaServers.map(restartCount));

  // Twelve seconds of audio, checked every second. The coordinator is
  // stopped and started again two seconds in.
  const listening = Promise.all([
    expectAudioFlowing(alice, "alice across the restart", 12),
    expectAudioFlowing(bob, "bob across the restart", 12),
  ]);
  await alice.waitForTimeout(2000);
  await restart("coordinator");
  await listening;

  // No media server process died when its coordinator vanished. (An early
  // version crashed here, and Docker quietly started it again.)
  expect(await Promise.all(mediaServers.map(restartCount))).toEqual(crashesBefore);

  // Nobody was told anything.
  await expect(alice.locator("#status")).toHaveText("Connected. The other person is here.");
  await expect(bob.locator("#status")).toHaveText("Connected. The other person is here.");

  // The new coordinator process knows the call, which it can only have
  // read from Redis.
  await expect.poll(joinsPossible, { timeout: 20_000 }).toBe(true);
  expect((await systemState(room))?.room).toEqual({ name: room, node: "media-1", people: 2 });

  // So the room is still full,
  const carol = await openAndJoin(browser, room);
  await expect(carol.locator("#status")).toContainText("already has two people");

  // and leaving and joining still work.
  await bob.click("#leave");
  await expect(alice.locator("#status")).toContainText("Waiting for the other person");
  await bob.click("#join");
  await expectConnected(bob);
  await Promise.all([
    expectAudioFlowing(alice, "alice after the restart", 5),
    expectAudioFlowing(bob, "bob after the restart", 5),
  ]);
});

test("when a media server stops, its calls end and the others carry on", async ({ browser }) => {
  const doomed = uniqueRoom("doomed");
  const alice = await openAndJoin(browser, doomed);
  const bob = await openAndJoin(browser, doomed);
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#node")).toHaveText("media-1");

  const safe = uniqueRoom("safe");
  const carol = await openAndJoin(browser, safe);
  const dave = await openAndJoin(browser, safe);
  await expectConnected(carol);
  await expectConnected(dave);
  await expect(carol.locator("#node")).toHaveText("media-2");

  // Carol and Dave are listened to for eight seconds. Two seconds in,
  // the media server of Alice and Bob is killed.
  const listening = Promise.all([
    expectAudioFlowing(carol, "carol on the surviving server", 8),
    expectAudioFlowing(dave, "dave on the surviving server", 8),
  ]);
  await alice.waitForTimeout(2000);
  await kill("media-1");

  // Alice and Bob are told what happened and are back at the start.
  for (const page of [alice, bob]) {
    await expect(page.locator("#status")).toContainText("Media server media-1 stopped");
    await expect(page.locator("#join")).toBeEnabled();
  }
  await listening;
  expect((await systemState())?.nodes[0]).toEqual({ id: "media-1", up: false, rooms: 0 });
  await expect(carol.locator('#server-list [data-node="media-1"] dd')).toHaveText("Stopped");
  await expect(carol.locator('#server-list [data-node="media-2"] dd')).toHaveText("Carrying your call");

  // They can call again at once. The room goes to a media server that runs.
  await alice.click("#join");
  await bob.click("#join");
  await expectConnected(alice);
  await expectConnected(bob);
  await expect(alice.locator("#node")).toHaveText("media-3");
  await Promise.all([
    expectAudioFlowing(alice, "alice on another server", 5),
    expectAudioFlowing(bob, "bob on another server", 5),
  ]);
});
