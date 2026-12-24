// Starts the page. The ".js" in the imports is what the browser loads after
// compiling.
//
// The page has two faces, and one picture for both. With a backend to talk
// to, the picture shows the real system. Without one it shows a simulation,
// and says so.

import { findBackend } from "./backend.js";
import { startHearing } from "./hear.js";
import { startLive } from "./live.js";
import { Scene } from "./scene.js";
import { startSimulation } from "./simulation.js";

const scene = new Scene(
  document.getElementById("system")!,
  document.getElementById("crash-server") as HTMLButtonElement,
  document.getElementById("gap")!,
  document.getElementById("events")!,
);

// "?simulation" shows the simulation even where a backend is running.
const backend = new URLSearchParams(location.search).has("simulation") ? null : findBackend();
document.body.dataset.mode = backend === null ? "simulation" : "live";

startHearing();

if (backend === null) {
  startSimulation(scene);
} else {
  // The measured cases are buttons that play the simulation. Next to the
  // real system they are only a figure.
  for (const chip of document.querySelectorAll<HTMLButtonElement>(".case")) chip.disabled = true;
  startLive(backend, scene);
}
