// Builds the page into dist/: this script copies the files that need no
// compiling, and "tsc" (run right after it, see package.json) adds dist/js.
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
cpSync("static", "dist", { recursive: true });

// The fonts come from npm packages, so that the page asks no other site for
// anything. Only the files the page uses are copied: Latin letters, as woff2.
const fonts = [
  "@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2",
  "@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2",
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  "@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2",
];
mkdirSync("dist/fonts", { recursive: true });
for (const font of fonts) cpSync(`node_modules/${font}`, `dist/fonts/${font.split("/").at(-1)}`);
