// The simulation: the same picture, driven by a script instead of a real
// system. It is what the page shows where no backend is running.
//
// Every time shown is a middle value that was measured on the real system
// (docs/RESULTS.md). It runs slower than it really happened, so that the eye
// can follow it, and the label on the picture always says how much slower.

import { emptyState, type Scene } from "./scene.js";

const SLOWER = 5;
// The real system's settings.
const HEARTBEAT_MS = 250;
const LIMIT_MS = 1000;

interface Case {
  standby: boolean;
  fault: "crash" | "freeze";
  // Measured: how long no audio could be played.
  gapMs: number;
  // When the coordinator gives up on the media server. For a freeze this was
  // only measured without a standby, and is used for both.
  givenUpMs: number;
  // How much slower the silence itself is played. A short one needs more.
  slower: number;
}

const CASES: Record<string, Case> = {
  "standby-crash": { standby: true, fault: "crash", gapMs: 20, givenUpMs: 20, slower: 50 },
  "standby-freeze": { standby: true, fault: "freeze", gapMs: 130, givenUpMs: 880, slower: 10 },
  "plain-crash": { standby: false, fault: "crash", gapMs: 211, givenUpMs: 25, slower: 10 },
  "plain-freeze": { standby: false, fault: "freeze", gapMs: 1060, givenUpMs: 880, slower: SLOWER },
};

// Not measured. They only space out what happens after the audio is back,
// and the list shows no time for them.
const STANDBY_READY_MS = 190;
const BACK_AFTER_MS = 2600;
// How long a chosen case shows the running call before the failure.
const LOOK_FIRST_MS = 300;

interface Server {
  id: string;
  up: boolean;
  frozen: boolean;
  lastBeat: number;
}

const NOTHING = { out: false, onward: false, in: false };
const EVERYTHING = { out: true, onward: true, in: true };
// The step happened, but nobody timed it.
const NOT_TIMED = "";

export function startSimulation(scene: Scene): void {
  const kill = document.getElementById("crash-server") as HTMLButtonElement;
  const chips = [...document.querySelectorAll<HTMLButtonElement>(".case")];

  const label = document.getElementById("mode-label")!;

  // The time in the simulated system, in milliseconds. It goes on from where
  // it was when the speed changes.
  let slower = SLOWER;
  let since = performance.now();
  let passed = 0;
  const now = (): number => passed + (performance.now() - since) / slower;
  function play(timesSlower: number): void {
    passed = now();
    since = performance.now();
    slower = timesSlower;
    label.textContent = `Simulation. Measured timings, ${slower} times slower.`;
  }
  scene.flow.clock = now;
  scene.flow.mine = (at) => speech(at, 0);
  scene.flow.theirs = (at) => speech(at, 1);

  const state = emptyState("simulation");
  const servers: Server[] = ["media-1", "media-2", "media-3"].map((id, index) => ({
    id,
    up: true,
    frozen: false,
    lastBeat: now() - index * 80,
  }));
  const server = (id: string): Server => servers.find((candidate) => candidate.id === id)!;
  let chosen = CASES["standby-crash"]!;
  let busy = false;
  let timers: number[] = [];

  // Runs `task` after `ms` milliseconds of simulated time, at the speed of
  // this moment.
  const after = (ms: number, task: () => void): void => {
    timers.push(window.setTimeout(task, ms * slower));
  };

  function paint(): void {
    const time = now();
    state.servers = servers.map((entry) => ({
      id: entry.id,
      up: entry.up,
      calls: Number(entry.id === state.primary) + Number(entry.id === state.standby),
      silentMs: entry.up ? time - entry.lastBeat : null,
    }));
    scene.show(state);
    // Not `disabled`: that would throw away the keyboard focus.
    kill.setAttribute("aria-disabled", String(busy));
  }

  // A call between two people that is already running.
  function setUp(): void {
    timers.forEach((timer) => window.clearTimeout(timer));
    timers = [];
    busy = false;
    play(SLOWER);
    for (const entry of servers) Object.assign(entry, { up: true, frozen: false });
    Object.assign(state, {
      you: "in",
      other: true,
      limitMs: LIMIT_MS,
      primary: "media-1",
      standby: chosen.standby ? "media-2" : null,
      standbyReady: chosen.standby,
      playing: "media-1",
      writes: 2,
    });
    paint();
    scene.story();
    scene.audio("media-1", EVERYTHING);
    scene.audio("media-2", chosen.standby ? EVERYTHING : NOTHING);
    scene.audio("media-3", NOTHING);
  }

  // The media server carrying the call fails, in the chosen way.
  function fail(): void {
    if (busy || state.primary === null) return;
    busy = true;
    const { fault, gapMs, givenUpMs } = chosen;
    const warm = state.standby !== null;
    const failed = state.primary;
    // With a standby the call goes there. Without one, to the first other
    // media server that runs.
    const next = state.standby ?? servers.find((entry) => entry.up && entry.id !== failed)!.id;
    const third = servers.find((entry) => entry.id !== failed && entry.id !== next)!.id;
    const start = now();
    play(chosen.slower);

    scene.story();
    scene.countFrom(start);
    scene.happened(`Last audio over ${failed}`, start);
    if (fault === "crash") {
      server(failed).up = false;
      scene.audio(failed, NOTHING);
    } else {
      // A frozen media server takes what it is sent and does nothing with
      // it. Its last heartbeat was a little before it froze.
      server(failed).frozen = true;
      server(failed).lastBeat = start - (LIMIT_MS - givenUpMs);
      scene.audio(failed, { out: true, onward: false, in: false });
    }
    paint();

    // The coordinator says that the media server is gone: it writes the
    // change down first, then tells both browsers.
    const givenUp = (): void => {
      server(failed).up = false;
      scene.audio(failed, NOTHING);
      state.primary = next;
      state.standby = warm ? third : null;
      state.standbyReady = false;
      // With a standby there are two: the move, and then the new standby.
      state.writes = (state.writes ?? 0) + (warm ? 2 : 1);
      scene.wrote();
      scene.message("you", "down");
      scene.message("other", "down");

      if (fault === "crash") scene.happened(`The coordinator says ${failed} is gone`, start + givenUpMs);
      // With a standby this moment was not timed. The limit is the fact.
      else scene.happened(`The coordinator gives up on ${failed}`, start + givenUpMs, warm ? "1000 ms without a heartbeat" : null);

      if (warm) {
        // Announced after both browsers were told to move, so after the
        // audio is back.
        scene.happened(`New standby: ${third}`, start + Math.max(givenUpMs, gapMs) + 1, NOT_TIMED);
      } else {
        state.playing = null;
        scene.happened(`A new connection to ${next} is built`, start + givenUpMs, NOT_TIMED);
      }
      paint();
    };

    // The audio comes back.
    const audioBack = (): void => {
      // A browser that hears nothing from the primary does not wait to be
      // told. It plays the standby, which has had the audio all along.
      if (warm && fault === "freeze") scene.happened(`Both browsers hear nothing and switch to ${next}`, start + gapMs);
      state.playing = next;
      scene.audio(next, EVERYTHING);
      scene.happened(`Audio is back, over ${next}`, start + gapMs);
      scene.gap(next, gapMs);
      paint();
      play(SLOWER);
      afterwards();
    };

    // What happens once the audio is back. With a standby, a frozen media
    // server is only given up on now.
    const afterwards = (): void => {
      const left = Math.max(0, givenUpMs - gapMs);
      if (left > 0) after(left, givenUp);
      if (warm) {
        after(left + STANDBY_READY_MS, () => {
          state.standbyReady = true;
          scene.audio(third, EVERYTHING);
          scene.happened("The new standby is ready", now(), NOT_TIMED);
          paint();
        });
      }
      // Docker starts a crashed media server again. A frozen one is unfrozen
      // by hand, as the tests do.
      after(left + BACK_AFTER_MS, () => {
        Object.assign(server(failed), { up: true, frozen: false, lastBeat: now() });
        scene.happened(fault === "crash" ? `${failed} is running again` : `${failed} is unfrozen by hand`, now(), NOT_TIMED);
        busy = false;
        paint();
      });
    };

    // In the order it really happens. Two steps at the same moment run in
    // the order they are listed here.
    if (givenUpMs <= gapMs) after(givenUpMs, givenUp);
    after(gapMs, audioBack);
  }

  function choose(chip: HTMLButtonElement): void {
    chosen = CASES[chip.dataset.case!]!;
    for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
    kill.textContent = chosen.fault === "crash" ? "Kill it" : "Freeze it";
    setUp();
  }

  // Shows the running call for a moment, then lets its media server fail.
  function demonstrate(chip: HTMLButtonElement): void {
    choose(chip);
    document.getElementById("system")!.scrollIntoView({ block: "start" });
    after(LOOK_FIRST_MS, fail);
  }
  for (const chip of chips) chip.addEventListener("click", () => demonstrate(chip));
  document.getElementById("try-it")!.addEventListener("click", () => demonstrate(chips[0]!));
  kill.addEventListener("click", fail);

  // Heartbeats, and the growing silence of a media server that sends none.
  window.setInterval(() => {
    const time = now();
    for (const entry of servers) {
      if (entry.up && !entry.frozen && time - entry.lastBeat >= HEARTBEAT_MS) {
        entry.lastBeat = time;
        scene.heartbeat(entry.id);
      }
    }
    paint();
  }, 50);

  choose(chips[0]!);
}

// A voice that is not there: bursts of sound with pauses, as if two people
// took turns. It only gives the simulated audio a shape. The live page
// draws the real loudness.
function speech(at: number, who: 0 | 1): number {
  const talking = Math.floor(at / 1500) % 2 === who;
  const syllable = Math.abs(Math.sin(at / 42 + who * 2)) * (0.35 + 0.65 * Math.abs(Math.sin(at / 290 + who)));
  return talking ? 0.1 + 0.9 * syllable : 0.1 * syllable;
}
