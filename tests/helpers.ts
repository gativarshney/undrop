import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

// What we read from the browser's own statistics (RTCPeerConnection.getStats).
export interface AudioSample {
  packetsReceived: number;
  totalAudioEnergy: number;
}

export async function readSample(page: Page): Promise<AudioSample> {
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

const baseURL = process.env.BASE_URL ?? "http://localhost:8080";

// Every test uses its own rooms, so one test can never disturb another.
export function uniqueRoom(label: string): string {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

// Everyone opened by the current test, so they can all be closed after it.
const people: BrowserContext[] = [];

// The page asks for a standby unless it is opened with `standby: false`.
export interface PageOptions {
  standby?: boolean;
}

// Opens the page as a separate person (its own browser context).
export async function openPage(browser: Browser, options: PageOptions = {}): Promise<Page> {
  const context = await browser.newContext();
  people.push(context);
  const page = await context.newPage();
  await page.goto(options.standby === false ? "/?standby=off" : "/");
  return page;
}

export async function openAndJoin(browser: Browser, room: string, options: PageOptions = {}): Promise<Page> {
  const page = await openPage(browser, options);
  await page.fill("#room", room);
  await page.click("#join");
  return page;
}

export async function expectConnected(page: Page): Promise<void> {
  await expect(page.locator("#status")).toContainText("Connected", { timeout: 20_000 });
}

// The core check: for `seconds` seconds, sampled once a second, the number of
// received audio packets must be higher at every single sample, and the
// received audio must not be silence.
export async function expectAudioFlowing(page: Page, name: string, seconds = 10): Promise<void> {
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

// ---- Moves of a call from one media server to another ---------------------------

// What the page recorded about one move. See Move in site/src/call.ts.
export interface Move {
  from: string;
  to: string;
  how: "standby" | "reconnect";
  gapMs: number | null;
  noticedMs: number | null;
}

export async function movesOf(page: Page): Promise<Move[]> {
  return page.evaluate(() => [...(window as any).undrop.moves()]);
}

// How often this browser switched to the standby and back again, because
// the primary was only silent for a moment.
export async function falseAlarmsOf(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).undrop.falseAlarms());
}

// Waits until the page plays the audio of this media server. With a standby
// a page has two connections, and only one of them is heard.
export async function expectPlaying(page: Page, node: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => (window as any).undrop.playing())).toBe(node);
}

// Presses the page's crash button until the coordinator agrees. It refuses
// while that media server has only just started.
export async function pressCrash(page: Page, node: string): Promise<void> {
  await expect(async () => {
    await page.click("#crash-server");
    await expect(page.locator("#crash-note")).toHaveText(`Asked ${node} to end its process.`, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
}

// Makes the media server that carries `room` end its own process. The
// coordinator refuses while that media server has only just started, so
// this asks until it agrees.
export async function crashServerOf(room: string): Promise<string> {
  for (;;) {
    const response = await fetch(`${baseURL}/api/crash?room=${encodeURIComponent(room)}`, { method: "POST" });
    const answer = (await response.json()) as { node?: string; error?: string };
    if (response.ok && answer.node) return answer.node;
    if (response.status !== 429) throw new Error(`crash request failed: ${response.status} ${answer.error}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

// Waits until every media server is connected to the coordinator again.
export async function expectAllServersUp(): Promise<void> {
  await expect
    .poll(async () => (await systemState())?.nodes.every((node) => node.up) ?? false, {
      timeout: 30_000,
      message: "not every media server came back",
    })
    .toBe(true);
}

// ---- What the system says about itself -------------------------------------------

export interface SystemState {
  nodes: { id: string; up: boolean; rooms: number }[];
  room: { name: string; node: string; standby: string | null; people: number } | null;
}

// Asks the coordinator, the same way the page does. Null if it cannot answer.
export async function systemState(room?: string): Promise<SystemState | null> {
  try {
    const query = room ? `?room=${encodeURIComponent(room)}` : "";
    const response = await fetch(`${baseURL}/api/state${query}`);
    return response.ok ? ((await response.json()) as SystemState) : null;
  } catch {
    return null;
  }
}

// True when signaling can reach the coordinator, so that a join can work.
export async function joinsPossible(): Promise<boolean> {
  try {
    return (await fetch(`${baseURL}/api/health`)).ok;
  } catch {
    return false;
  }
}

// Closes everyone the test opened, then waits until the system is back to
// its starting point: every media server up and carrying nothing. The next
// test can then count on where its rooms will be placed.
export async function closeEveryoneAndSettle(): Promise<void> {
  await Promise.all(people.splice(0).map((context) => context.close()));
  await expect
    .poll(
      async () => {
        const state = await systemState();
        return state !== null && state.nodes.every((node) => node.up && node.rooms === 0) && (await joinsPossible());
      },
      { timeout: 30_000, message: "the system did not return to idle" },
    )
    .toBe(true);
}
