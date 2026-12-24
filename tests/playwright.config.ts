import { defineConfig } from "@playwright/test";

// The test browser shares the web server's network (see docker-compose.yml),
// so it opens the page at the same address a person uses.
const baseURL = process.env.BASE_URL ?? "http://localhost:8080";

export default defineConfig({
  testDir: ".",
  timeout: 90_000,
  // One test at a time, and never a second try: a test that passes only
  // sometimes must show up as a failure.
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL,
    browserName: "chromium",
    launchOptions: {
      args: [
        // A fake microphone that produces a beep, so no real device is needed.
        "--use-fake-device-for-media-stream",
        // Answers the "allow microphone?" question with yes.
        "--use-fake-ui-for-media-stream",
      ],
    },
  },
});
