// Builds the page into dist/: this script copies the files that need no
// compiling, and "tsc" (run right after it, see package.json) adds dist/js.
import { cpSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
cpSync("static", "dist", { recursive: true });
