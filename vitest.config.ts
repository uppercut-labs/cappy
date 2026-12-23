import { defineConfig } from "vitest/config";
import process from "node:process";

export default defineConfig({
  resolve: {
    conditions: ["source"],
  },
  ssr: {
    resolve: {
      conditions: ["source"],
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "fixtures/*/test/**/*.test.ts", "tests/**/*.test.ts"],
    environment: "node",
    // Bound concurrent fixture processes so Windows' short fake-OBS timeouts remain meaningful.
    ...(process.platform === "win32" ? { maxWorkers: 4 } : {}),
    // Integration tests launch games, fake tools, and FFmpeg; allow for slow or heavily loaded hosts.
    testTimeout: 30_000,
    // Polls wait for processes, and Windows takes a second or more to start a game or `taskkill` when it is busy.
    expect: { poll: { timeout: 15_000 } },
    globalSetup: ["tests/global-setup.ts"],
  },
});
