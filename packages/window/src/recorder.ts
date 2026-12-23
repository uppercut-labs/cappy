import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { type Interface, createInterface } from "node:readline";
import { type CappyError, type Result, err, ok } from "@uppercut-labs/cappy-internal-core";
import { assertNever } from "./assert-never.js";
import { type HelperCommand, screenRecordingDenied, windowError } from "./helper.js";
import {
  type ClockMessage,
  type ErrorMessage,
  type RecordingMessage,
  type StartedMessage,
  type StoppedMessage,
  parseLine,
  recordingMessageSchema,
} from "./messages.js";

/** How long the helper may take beyond `waitMs` to put the first picture in the file. */
const START_GRACE_MS: number = 15_000;
/** How long the helper may take to complete the file. */
const STOP_TIMEOUT_MS: number = 30_000;
const KILL_GRACE_MS: number = 2_000;
/** Clock questions asked at the start; the quickest answer places the first frame. */
const CLOCK_SAMPLES: number = 8;

export type WindowRecordingOptions = {
  readonly application: string;
  readonly title?: string | undefined;
  readonly waitMs: number;
  readonly fps: number;
  readonly audio: boolean;
  /** The launched game's process group; its windows come before another copy's. */
  readonly gameGroup?: number | undefined;
  /** Absolute path of the file to write. It must not exist. */
  readonly output: string;
  /** Gives up the wait for the window. */
  readonly cancel?: Promise<void> | undefined;
};

/** The recorded window, and the master's size in pixels. */
export type RecordedWindow = StartedMessage["window"] & {
  readonly width: number;
  readonly height: number;
};

type HelperExited = {
  readonly kind: "exited";
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError?: string;
};
/** A message that breaks the protocol. Waiting on would wait for an answer that never comes. */
type HelperGarbled = {
  readonly kind: "garbled";
  readonly line: string;
};
/** How the helper ended: its last message, no message at all, or one that makes no sense. */
type HelperEnding = StoppedMessage | ErrorMessage | HelperExited | HelperGarbled;
type TimedOut = { readonly kind: "timeout" };
type Cancelled = { readonly kind: "cancelled" };
type StartFailure = HelperEnding | TimedOut | Cancelled;

type FirstFrame = {
  readonly kind: "located";
  /** On Cappy's monotonic clock (`performance.now()`). */
  readonly at: number;
  /** How far off `at` can be, either way. */
  readonly errorMs: number;
};

type Timeout = {
  readonly expired: Promise<TimedOut>;
  clear(): void;
};

function startTimeout(ms: number): Timeout {
  let timer: NodeJS.Timeout | undefined;
  const expired: Promise<TimedOut> = new Promise((resolve: (value: TimedOut) => void): void => {
    timer = setTimeout((): void => resolve({ kind: "timeout" }), ms);
  });
  return { expired, clear: (): void => clearTimeout(timer) };
}

/** The helper process: its messages in; clock questions and the end of standard input out. */
class HelperProcess {
  readonly started: Promise<StartedMessage>;
  readonly ended: Promise<HelperEnding>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly clockWaiters: ((message: ClockMessage) => void)[] = [];
  private stderrTail: string = "";

  constructor(helper: HelperCommand, args: readonly string[]) {
    // Its own process group, so Ctrl+C reaches Cappy alone and Cappy ends the recording in order.
    this.child = spawn(helper.command, [...helper.args, ...args], {
      stdio: "pipe",
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let onStarted!: (message: StartedMessage) => void;
    let onEnded!: (ending: HelperEnding) => void;
    this.started = new Promise((resolve: (message: StartedMessage) => void): void => {
      onStarted = resolve;
    });
    this.ended = new Promise((resolve: (ending: HelperEnding) => void): void => {
      onEnded = resolve;
    });

    // Writing to a helper that has just exited fails here; its ending says why.
    this.child.stdin.on("error", (): void => undefined);
    this.child.stderr.on("data", (chunk: Buffer): void => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-1000);
    });
    const lines: Interface = createInterface({ input: this.child.stdout });
    lines.on("line", (line: string): void => {
      const value: unknown = parseLine(line);
      if (value === undefined) {
        // Not JSON, so not a message: something a system library printed.
        return;
      }
      const message: RecordingMessage | undefined = recordingMessageSchema.safeParse(value).data;
      if (message === undefined) {
        onEnded({ kind: "garbled", line: line.slice(0, 200) });
        return;
      }
      switch (message.kind) {
        case "started":
          return onStarted(message);
        case "clock":
          return this.clockWaiters.shift()?.(message);
        case "stopped":
        case "error":
          return onEnded(message);
        default:
          return assertNever(message);
      }
    });
    this.child.once("error", (cause: Error): void => onEnded({ kind: "exited", exitCode: null, signal: null, spawnError: cause.message }));
    this.child.once("close", (exitCode: number | null, signal: NodeJS.Signals | null): void =>
      onEnded({ kind: "exited", exitCode, signal }),
    );
  }

  get stderr(): string {
    return this.stderrTail;
  }

  askClock(): Promise<ClockMessage> {
    return new Promise((resolve: (message: ClockMessage) => void): void => {
      this.clockWaiters.push(resolve);
      this.child.stdin.write("clock\n");
    });
  }

  /** Close standard input, which tells the helper to complete its file and exit. */
  finish(): void {
    this.child.stdin.end();
  }

  async kill(): Promise<void> {
    this.child.kill("SIGTERM");
    const timeout: Timeout = startTimeout(KILL_GRACE_MS);
    const ending: HelperEnding | TimedOut = await Promise.race([this.ended, timeout.expired]);
    timeout.clear();
    if (ending.kind === "timeout") {
      this.child.kill("SIGKILL");
    }
  }
}

/**
 * One recording of one window. `start` returns once the first picture is in
 * the file, and `stop` once the file is complete; nothing is inferred from a
 * request having been sent.
 */
export class WindowRecorder {
  private isStopping: boolean = false;

  private constructor(
    private readonly helper: HelperProcess,
    private readonly output: string,
    readonly window: RecordedWindow,
    private readonly firstFrame: FirstFrame,
    private readonly frameMs: number,
  ) {}

  static async start(helper: HelperCommand, options: WindowRecordingOptions): Promise<Result<WindowRecorder>> {
    const running: HelperProcess = new HelperProcess(helper, recordArguments(options));
    const limitMs: number = options.waitMs + START_GRACE_MS;
    const timeout: Timeout = startTimeout(limitMs);
    const cancelled: Promise<Cancelled> | undefined = options.cancel?.then((): Cancelled => ({ kind: "cancelled" }));
    const failed: Promise<StartFailure> = Promise.race([running.ended, timeout.expired, ...(cancelled === undefined ? [] : [cancelled])]);
    const refuse = async (ending: StartFailure): Promise<Result<WindowRecorder>> => {
      if (ending.kind !== "timeout" && ending.kind !== "cancelled") {
        if (ending.kind === "garbled") {
          running.finish();
        }
        return err(endingError(ending, options.application, running.stderr));
      }
      await running.kill();
      return err(
        ending.kind === "cancelled"
          ? windowError("OPERATION_CANCELLED", "cancelled while waiting for the window")
          : windowError("TOOL_FAILED", `the window recorder did not start within ${limitMs} ms`, { stderr: running.stderr }),
      );
    };
    try {
      const started: StartedMessage | StartFailure = await Promise.race([running.started, failed]);
      if (started.kind !== "started") {
        return await refuse(started);
      }
      const firstFrame: FirstFrame | StartFailure = await locateFirstFrame(running, failed);
      if (firstFrame.kind !== "located") {
        return await refuse(firstFrame);
      }
      const window: RecordedWindow = { ...started.window, width: started.width, height: started.height };
      return ok(new WindowRecorder(running, options.output, window, firstFrame, 1000 / options.fps));
    } finally {
      timeout.clear();
    }
  }

  /** When the master's first frame was on screen, on Cappy's monotonic clock (`performance.now()`). */
  get firstFrameAt(): number {
    return this.firstFrame.at;
  }

  /** How far a time on the master's clock can be off, either way: the clock comparison, and one frame. */
  get uncertaintyMs(): number {
    return this.firstFrame.errorMs + this.frameMs;
  }

  /** Resolves when the recording ends without `stop`, such as when the application quits. */
  get interrupted(): Promise<CappyError> {
    return this.helper.ended.then((ending: HelperEnding): CappyError | Promise<never> =>
      this.isStopping ? new Promise<never>((): void => undefined) : endingError(ending, this.window.application, this.helper.stderr),
    );
  }

  /**
   * End the recording and return the complete file's path. A recording that
   * already ended by itself still returns the file it left.
   */
  async stop(): Promise<Result<string>> {
    this.isStopping = true;
    this.helper.finish();
    const timeout: Timeout = startTimeout(STOP_TIMEOUT_MS);
    const ending: HelperEnding | TimedOut = await Promise.race([this.helper.ended, timeout.expired]);
    timeout.clear();
    if (ending.kind === "timeout") {
      await this.helper.kill();
      return err(windowError("TOOL_FAILED", `the window recorder did not complete its file within ${STOP_TIMEOUT_MS} ms`));
    }
    if (ending.kind === "stopped" && ending.frames > 0) {
      return ok(this.output);
    }
    return err(endingError(ending, this.window.application, this.helper.stderr));
  }
}

function recordArguments(options: WindowRecordingOptions): string[] {
  return [
    "record",
    ...["--application", options.application],
    ...(options.title === undefined ? [] : ["--title", options.title]),
    ...(options.gameGroup === undefined ? [] : ["--game-group", String(options.gameGroup)]),
    ...["--wait-ms", String(options.waitMs)],
    ...["--fps", String(options.fps)],
    ...["--audio", String(options.audio)],
    ...["--output", options.output],
  ];
}

/**
 * Place the first frame on Cappy's clock. Each question is answered with the
 * time since the first frame, read somewhere between asking and hearing, so
 * the quickest answer bounds the error best.
 */
async function locateFirstFrame(helper: HelperProcess, failed: Promise<StartFailure>): Promise<FirstFrame | StartFailure> {
  let best: FirstFrame = { kind: "located", at: 0, errorMs: Number.POSITIVE_INFINITY };
  for (let sample: number = 0; sample < CLOCK_SAMPLES; sample += 1) {
    const asked: number = performance.now();
    const answer: ClockMessage | StartFailure = await Promise.race([helper.askClock(), failed]);
    const errorMs: number = (performance.now() - asked) / 2;
    if (answer.kind !== "clock") {
      return answer;
    }
    if (errorMs < best.errorMs) {
      best = { kind: "located", at: asked + errorMs - answer.sinceFirstFrameMs, errorMs };
    }
  }
  return best;
}

function refusalError(refusal: ErrorMessage, application: string): CappyError {
  switch (refusal.code) {
    case "window-not-found":
      return windowError("WINDOW_NOT_FOUND", refusal.message, {
        application,
        ...(refusal.applications === undefined ? {} : { applications: refusal.applications }),
        ...(refusal.titles === undefined ? {} : { titles: refusal.titles }),
      });
    case "screen-recording-denied":
      return screenRecordingDenied();
    case "failed":
      return windowError("TOOL_FAILED", `the window recorder failed: ${refusal.message}`);
    default:
      return assertNever(refusal.code);
  }
}

function endingError(ending: HelperEnding, application: string, stderr: string): CappyError {
  switch (ending.kind) {
    case "error":
      return refusalError(ending, application);
    case "stopped":
      return ending.reason === "window-closed"
        ? windowError("WINDOW_NOT_FOUND", `the window of ${application} closed during the recording`, { application })
        : windowError("TOOL_FAILED", `the window recorder stopped: ${ending.message ?? "it was told to stop"}`, { frames: ending.frames });
    case "garbled":
      return windowError("TOOL_FAILED", "the window recorder sent a message Cappy does not understand", { line: ending.line });
    case "exited":
      return windowError("TOOL_FAILED", "the window recorder exited without completing its recording", {
        exitCode: ending.exitCode,
        signal: ending.signal,
        ...(ending.spawnError === undefined ? {} : { spawnError: ending.spawnError }),
        stderr,
      });
    default:
      return assertNever(ending);
  }
}
