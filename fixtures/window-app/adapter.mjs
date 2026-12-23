#!/usr/bin/env node
// @ts-check
/*
 * The adapter of the window fixture: it starts the compiled application given as its argument and runs one
 * scenario on it, `flash`, which reports FLASH at the moment it asks the window to turn white and sound a
 * tone. With `quit`, the application quits at that moment while the scenario goes on.
 */
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { runAdapter } from "@uppercut-labs/cappy-adapter";

/** @import { Operation, OperationContext, OperationResult, ScenarioRequest } from "@uppercut-labs/cappy-adapter" */

const FLASH_AFTER_MS = 1_500;

const application = process.argv[2];
if (application === undefined) {
  process.stderr.write("cappy-window-fixture: usage: adapter.mjs <application>\n");
  process.exit(2);
}
const app = spawn(application, [], { stdio: ["pipe", "ignore", "inherit"] });

/** @param {ScenarioRequest} request @returns {Operation} */
function prepareScenario({ parameters }) {
  return {
    /** @param {OperationContext} context @returns {Promise<OperationResult>} */
    async start(context) {
      const started = performance.now();
      context.started();
      await delay(FLASH_AFTER_MS);
      app.stdin.write(parameters["quit"] === true ? "quit\n" : "flash\n");
      context.event("FLASH", performance.now() - started);
      await delay(Number(parameters["seconds"]) * 1000 - FLASH_AFTER_MS);
      return { result: {} };
    },
  };
}

const exitCode = await runAdapter({
  adapter: { name: "cappy-window-fixture", version: "1.0.0" },
  game: { id: "window-fixture", name: "Window Fixture" },
  build: "1.0.0",
  capabilities: ["scenarios"],
  scenarios: [
    {
      id: "flash",
      name: "Flash",
      parameters: {
        seconds: { type: "number", default: 3, minimum: 2, maximum: 60 },
        quit: { type: "boolean", default: false },
      },
      requiredCapabilities: ["scenarios"],
    },
  ],
  handler: { prepareScenario },
});
app.stdin.end();
process.exit(exitCode);
