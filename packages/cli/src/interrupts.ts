import { type CappyError, type ErrorCode, cappyError } from "@uppercut-labs/cappy-internal-core";
import type { CommandContext, Interrupts, ListenOptions } from "./context.js";

/** How long a failure waits for the interrupt that may have caused it. */
const INTERRUPT_GRACE_MS: number = 500;

/**
 * What Cappy sees when its game quits, or gives up what it was doing. Ctrl+C
 * in a terminal reaches the game too, and on Windows often before Cappy.
 */
const GAME_ENDINGS: readonly ErrorCode[] = [
  "ADAPTER_DISCONNECTED",
  "ADAPTER_OPERATION_FAILED",
  "GAME_EXITED",
  "PROTOCOL_INVALID_MESSAGE",
  "PROTOCOL_OUT_OF_STATE",
  "WINDOW_NOT_FOUND",
];

/**
 * Run a command that hears Ctrl+C, SIGTERM and a cancelled MCP request from
 * its start to its end. All of them abort `context.signal`, and nothing ends
 * the process while the command still has an OBS or a game to close.
 *
 * With `stopOnEnter: false`, the commands it runs as its steps each listen for
 * their own Enter, and the signal cancels whichever is running.
 */
export async function interruptible<T>(
  context: CommandContext,
  command: (context: CommandContext) => Promise<T>,
  options?: ListenOptions,
): Promise<T> {
  const controller: AbortController = new AbortController();
  const { signal }: AbortController = controller;
  const abort = (): void => controller.abort();
  const cancel: Promise<void> = new Promise<void>((resolve: () => void): void => {
    signal.addEventListener("abort", (): void => resolve(), { once: true });
  });
  const heard: Interrupts = context.listenForInterrupts(options);
  const listenForInterrupts: CommandContext["listenForInterrupts"] =
    options?.stopOnEnter === false
      ? (stepOptions?: ListenOptions): Interrupts => context.listenForInterrupts(stepOptions)
      : (): Interrupts => ({ stop: heard.stop, cancel, dispose: (): void => undefined });
  // `cancel` never rejects.
  void heard.cancel.then(abort);
  context.signal?.addEventListener("abort", abort, { once: true });
  if (context.signal?.aborted === true) {
    abort();
  }
  try {
    return await command({ ...context, signal, listenForInterrupts });
  } finally {
    context.signal?.removeEventListener("abort", abort);
    heard.dispose();
  }
}

/** Resolves true once the signal aborts, or false after `ms` without it. */
function abortsWithin(signal: AbortSignal, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve: (aborted: boolean) => void): void => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer: NodeJS.Timeout = setTimeout((): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * What ended a command that did not finish: the interrupt, when there was one,
 * and otherwise the failure. A game that quits or fails waits a moment for the
 * interrupt that may have ended it.
 */
export async function failureOrCancel(error: CappyError, signal: AbortSignal | undefined, reason: string): Promise<CappyError> {
  if (signal === undefined || error.code === "OPERATION_CANCELLED") {
    return error;
  }
  const isInterrupted: boolean = signal.aborted || (GAME_ENDINGS.includes(error.code) && (await abortsWithin(signal, INTERRUPT_GRACE_MS)));
  return isInterrupted ? cappyError("OPERATION_CANCELLED", reason, error.operation) : error;
}
