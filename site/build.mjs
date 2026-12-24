// Builds the page into dist/: this script copies the files that need no
// compiling, and "tsc" (run right after it, see package.json) adds dist/js.
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
cpSync("static", "dist", { recursive: true });

// The font comes from an npm package, so that the page asks no other site for
// anything. One file: Latin letters, every weight and every width.
mkdirSync("dist/fonts", { recursive: true });
cpSync(
  "node_modules/@fontsource-variable/archivo/files/archivo-latin-standard-normal.woff2",
  "dist/fonts/archivo-latin-standard-normal.woff2",
);
