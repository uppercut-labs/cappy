#!/usr/bin/env node
import { type Interface, createInterface } from "node:readline";
import type { Interrupts, ListenOptions } from "./context.js";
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

/** Read standard input until the returned function is called, and call back for every line. */
function listenForEnter(onEnter: () => void): () => void {
  const lines: Interface = createInterface({ input: process.stdin });
  lines.on("line", onEnter);
  return (): void => {
    lines.close();
    const stdin: NodeJS.ReadStream = process.stdin;
    stdin.pause();
    // stdin may be a TTY, a pipe, or a file stream; only some can be unref'd.
    if (typeof stdin.unref === "function") {
      stdin.unref();
    }
  };
}

/**
 * What cancels a running command: Ctrl+C, SIGTERM, and a closed terminal. Windows also has Ctrl+Break, and ends a
 * program some seconds after its console window was closed, whatever the program does.
 */
const CANCEL_SIGNALS: readonly NodeJS.Signals[] = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
  ...(process.platform === "win32" ? (["SIGBREAK"] as const) : []),
];

/** Enter stops a running command; Ctrl+C, SIGTERM or a closed terminal cancels it, and a second one ends Cappy at once. */
function listenForInterrupts(options: ListenOptions = {}): Interrupts {
  const stop: Request = newRequest();
  const cancel: Request = newRequest();
  const stopListening: () => void = options.stopOnEnter === false ? (): void => undefined : listenForEnter(stop.make);
  let interrupts: number = 0;
  const onSignal = (): void => {
    interrupts += 1;
    if (interrupts > 1) {
      process.exit(130);
    }
    cancel.make();
  };
  for (const signal of CANCEL_SIGNALS) {
    process.on(signal, onSignal);
  }
  return {
    stop: stop.made,
    cancel: cancel.made,
    dispose(): void {
      for (const signal of CANCEL_SIGNALS) {
        process.off(signal, onSignal);
      }
      stopListening();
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
