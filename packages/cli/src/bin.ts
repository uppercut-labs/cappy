#!/usr/bin/env node
import { type Interface, createInterface } from "node:readline";
import type { Interrupts } from "./context.js";
import { main } from "./main.js";

/** A promise that never rejects, and the call that resolves it. */
type Request = {
  readonly made: Promise<void>;
  readonly make: () => void;
};

function newRequest(): Request {
  let make: () => void = (): void => undefined;
  const made: Promise<void> = new Promise<void>((resolve: () => void): void => {
    make = resolve;
  });
  return { made, make };
}

/** Enter stops a running command; Ctrl+C or SIGTERM cancels it. */
function listenForInterrupts(): Interrupts {
  const stop: Request = newRequest();
  const cancel: Request = newRequest();
  const lines: Interface = createInterface({ input: process.stdin });
  lines.on("line", (): void => stop.make());
  let interrupts: number = 0;
  const onSignal = (): void => {
    interrupts += 1;
    if (interrupts > 1) {
      process.exit(130);
    }
    cancel.make();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    stop: stop.made,
    cancel: cancel.made,
    dispose(): void {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      lines.close();
      const stdin: NodeJS.ReadStream = process.stdin;
      stdin.pause();
      // stdin may be a TTY, a pipe, or a file stream; only some can be unref'd.
      if (typeof stdin.unref === "function") {
        stdin.unref();
      }
    },
  };
}

const exitCode: number = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  write: (text: string): boolean => process.stdout.write(text),
  writeError: (text: string): boolean => process.stderr.write(text),
  listenForInterrupts,
});
process.exitCode = exitCode;
