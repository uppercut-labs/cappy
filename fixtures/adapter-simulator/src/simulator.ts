import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type AdapterMessage,
  type ControllerMessage,
  type HelloMessage,
  type ParseResult,
  type ReplayHandoff,
  SUPPORTED_PROTOCOL,
  parseControllerMessage,
} from "@uppercut-labs/cappy-internal-protocol";
import WebSocket, { type RawData } from "ws";
import { assertNever } from "./assert-never.js";
import { MovieClock, type MovieOptions } from "./movie.js";
import { isRecord, isScript } from "./validation.js";

export type ScriptedEvent = {
  readonly event: string;
  /** Operation-relative milliseconds. */
  readonly t: number;
  readonly durationMs?: number;
  readonly payload?: unknown;
};

export type ParameterSpec = {
  readonly type: "string" | "number" | "integer" | "boolean";
  readonly required?: boolean;
  readonly default?: string | number | boolean;
  readonly minimum?: number;
  readonly maximum?: number;
};

export type SimulatedScenario = {
  readonly id: string;
  readonly name: string;
  readonly parameters?: Readonly<Record<string, ParameterSpec>>;
  readonly requiredCapabilities?: readonly string[];
  /** Events emitted after the scenario starts, before it completes. */
  readonly events?: readonly ScriptedEvent[];
  /** Report this failure instead of completing. */
  readonly fail?: { readonly code: string; readonly message: string };
};

export type SimulatorOptions = {
  readonly endpoint: string;
  readonly token: string;
  readonly protocol?: { readonly min: number; readonly max: number };
  readonly adapter?: { readonly name: string; readonly version: string };
  readonly game?: { readonly id: string; readonly name?: string };
  readonly build?: string;
  readonly capabilities?: readonly string[];
  readonly scenarios?: readonly SimulatedScenario[];
  /** Events emitted while a freeform session records. */
  readonly freeformScript?: readonly ScriptedEvent[];
  /** Answer heartbeat pings. Disable to simulate a hung game. */
  readonly respondToPings?: boolean;
  /** Milliseconds of real delay per scripted millisecond; 0 emits immediately. */
  readonly timeScale?: number;
  /**
   * Opaque replay bytes to hand over instead of the simulator's own format.
   * Replays are accepted only when Cappy returns exactly these bytes.
   */
  readonly replayPayload?: Uint8Array;
  /** How replay payloads travel: inline base64 (default) or a file in `replayDir`. */
  readonly replayHandoff?: "inline" | "file";
  readonly replayDir?: string;
  /** Complete freeform recordings without a replay payload. */
  readonly omitReplay?: boolean;
  /**
   * Render offline like an engine's movie writer: frames go to this movie
   * file, the adapter advertises frame_exact, events and completion follow the
   * frames, and started, event, and completed messages carry frame numbers.
   */
  readonly movie?: MovieOptions;
  /** With a movie, leave frame numbers out of started and completed, like an adapter that cannot report them. */
  readonly omitFrames?: boolean;
  /** Accept every operation and never report it ready or started, like a game that hangs while it prepares. */
  readonly neverReady?: boolean;
};

/** JSON-serializable subset of options accepted through CAPPY_SIM_OPTIONS. */
export type SimulatorProcessOptions = {
  readonly capabilities?: readonly string[];
  readonly adapter?: { readonly name: string; readonly version: string };
  readonly game?: { readonly id: string; readonly name?: string };
  readonly build?: string;
  readonly replayPayloadBase64?: string;
  readonly replayHandoff?: "inline" | "file";
  readonly replayDir?: string;
  readonly omitReplay?: boolean;
  readonly timeScale?: number;
  /** Write every replay payload received from Cappy into this directory. */
  readonly receivedReplayDir?: string;
  /** Replace the default scenarios, for example to simulate a build whose events differ. */
  readonly scenarios?: readonly SimulatedScenario[];
  /** Movie rendering options; the movie file comes from `--movie <file>` and the rate from CAPPY_FRAME_RATE. */
  readonly movie?: { readonly blank?: boolean; readonly audio?: boolean; readonly frameIntervalMs?: number };
  /** With a movie, leave frame numbers out of started and completed. */
  readonly omitFrames?: boolean;
  /** Answer heartbeat pings (default true); false simulates a game that stops responding. */
  readonly respondToPings?: boolean;
  /** Never report an operation ready or started. */
  readonly neverReady?: boolean;
  /** What SIGINT does: end the game (the default), or first report the running operation as failed. */
  readonly onInterrupt?: "disconnect" | "fail";
};

export const SIMULATOR_REPLAY_FORMAT = "cappy-sim-replay-v1" as const;

export const DEFAULT_SCENARIOS: readonly SimulatedScenario[] = [
  {
    id: "boss_intro",
    name: "Boss intro",
    parameters: { difficulty: { type: "integer", minimum: 1, maximum: 3, default: 2 } },
    requiredCapabilities: ["scenarios"],
    events: [
      { event: "BOSS_APPEAR", t: 100 },
      { event: "SPELL_CAST", t: 350, payload: { spell: "fireball" } },
      { event: "IMPACT", t: 500, durationMs: 120 },
    ],
  },
  {
    id: "menu_idle",
    name: "Menu idle",
    events: [{ event: "MENU_SHOWN", t: 0 }],
  },
];

export const DEFAULT_FREEFORM_SCRIPT: readonly ScriptedEvent[] = [
  { event: "PLAYER_SPAWN", t: 0 },
  { event: "JUMP", t: 250 },
  { event: "COIN", t: 400, payload: { value: 10 } },
];

export const DEFAULT_CAPABILITIES = ["scenarios", "freeform_recording", "replay", "deterministic_replay"] as const;

type OperationBase = {
  readonly op: string;
  readonly script: readonly ScriptedEvent[];
  readonly timers: NodeJS.Timeout[];
  /** Presentation time scale (0.5 is half speed); event times are reported as presented time. */
  readonly presentationScale: number;
};

type ScenarioOperation = OperationBase & {
  readonly kind: "scenario";
  readonly fail?: NonNullable<SimulatedScenario["fail"]>;
};

type FreeformOperation = OperationBase & { readonly kind: "freeform" };

type ReplayOperation = OperationBase & { readonly kind: "replay" };

type ActiveOperation = ScenarioOperation | FreeformOperation | ReplayOperation;

/** A scenario as the protocol registers it. */
type RegisteredScenario = Extract<AdapterMessage, { readonly type: "scenarios" }>["scenarios"][number];

/** A scripted event and the movie frame that first shows it. */
type PendingEvent = {
  readonly event: ScriptedEvent;
  readonly frame: number;
};

type AcceptedPresentation = { readonly kind: "accepted"; readonly scale: number };

type RefusedPresentation = { readonly kind: "refused"; readonly reason: string };

type Presentation = AcceptedPresentation | RefusedPresentation;

/** Cameras the simulator offers through presentation. */
export const SIMULATOR_CAMERAS = ["default", "close"] as const;

/** A presentation's time scale, or why it is refused: a camera the simulator does not have. */
function presentationOf(presentation: Readonly<Record<string, unknown>> | undefined): Presentation {
  const camera: unknown = presentation?.["camera"];
  if (camera !== undefined && !SIMULATOR_CAMERAS.some((known: string): boolean => known === camera)) {
    return { kind: "refused", reason: `unknown camera "${String(camera)}"; the simulator has ${SIMULATOR_CAMERAS.join(", ")}` };
  }
  const scale: unknown = presentation?.["timeScale"];
  return { kind: "accepted", scale: typeof scale === "number" && scale > 0 ? scale : 1 };
}

export class SimulatorRejectedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SimulatorRejectedError";
  }
}

function encodeEvents(events: readonly ScriptedEvent[]): Uint8Array {
  return Buffer.from(JSON.stringify({ format: SIMULATOR_REPLAY_FORMAT, events }), "utf8");
}

function decodeEvents(bytes: Uint8Array): readonly ScriptedEvent[] | undefined {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    if (!isRecord(decoded) || decoded["format"] !== SIMULATOR_REPLAY_FORMAT) {
      return undefined;
    }
    const events: unknown = decoded["events"];
    return isScript(events) ? events : undefined;
  } catch {
    return undefined;
  }
}

/** Bytes of a replay handoff, reading file handoffs from disk. */
function handoffBytes(replay: ReplayHandoff): Uint8Array | undefined {
  try {
    return replay.kind === "inline" ? Buffer.from(replay.data, "base64") : readFileSync(replay.path);
  } catch {
    return undefined;
  }
}

function hasParameterType(value: string | number | boolean, type: ParameterSpec["type"]): boolean {
  switch (type) {
    case "integer":
      return Number.isInteger(value);
    case "string":
    case "number":
    case "boolean":
      return typeof value === type;
    default:
      return assertNever(type);
  }
}

/** The message that reports a scripted event at its presented time, with `simT` alongside when the two differ (SPEC 9.4). */
function eventMessage(operation: ActiveOperation, event: ScriptedEvent, frame?: number): AdapterMessage {
  const presented: number = operation.presentationScale;
  const payload: unknown =
    presented === 1
      ? event.payload
      : { ...(typeof event.payload === "object" && event.payload !== null ? event.payload : {}), simT: event.t };
  return {
    type: "event",
    op: operation.op,
    t: event.t / presented,
    event: event.event,
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs / presented }),
    ...(payload === undefined ? {} : { payload }),
    ...(frame === undefined ? {} : { frame }),
  };
}

/** What is wrong with a scenario's parameters, or undefined when nothing is. */
function invalidParameter(
  scenario: SimulatedScenario,
  parameters: Readonly<Record<string, string | number | boolean>>,
): string | undefined {
  const specs: Readonly<Record<string, ParameterSpec>> = scenario.parameters ?? {};
  for (const name of Object.keys(parameters)) {
    if (!(name in specs)) {
      return `unknown parameter "${name}"`;
    }
  }
  for (const [name, spec] of Object.entries(specs)) {
    const value: string | number | boolean | undefined = parameters[name];
    if (value === undefined) {
      if (spec.required === true) {
        return `missing parameter "${name}"`;
      }
      continue;
    }
    if (!hasParameterType(value, spec.type)) {
      return `parameter "${name}" must be ${spec.type}`;
    }
    if (
      typeof value === "number" &&
      ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum))
    ) {
      return `parameter "${name}" is out of range`;
    }
  }
  return undefined;
}

/**
 * A deterministic game adapter that speaks the Cappy protocol. It proves the
 * controller/adapter boundary before a real engine is involved.
 */
export class AdapterSimulator {
  readonly received: ControllerMessage[] = [];
  /** Replay payload bytes Cappy handed back, in order. */
  readonly receivedReplays: Uint8Array[] = [];
  private active: ActiveOperation | undefined;
  private recorded: ScriptedEvent[] = [];
  private stopFrames: (() => void) | undefined;

  private constructor(
    private readonly socket: WebSocket,
    private readonly options: SimulatorOptions,
    readonly protocolVersion: number,
    private readonly movie?: MovieClock,
  ) {}

  /** Connect, send the hello, and wait for Cappy's welcome. */
  static async connect(options: SimulatorOptions): Promise<AdapterSimulator> {
    const socket: WebSocket = new WebSocket(options.endpoint);
    socket.on("error", (): void => undefined);
    // One persistent listener from the start: Cappy may send its first request
    // in the same packet as the welcome, so nothing may be dropped between the
    // handshake and the simulator taking over.
    const queue: string[] = [];
    let wake: (() => void) | undefined;
    let deliver: ((text: string) => void) | undefined = undefined;
    socket.on("message", (data: RawData): void => {
      const text: string = data.toString();
      if (deliver === undefined) {
        queue.push(text);
        wake?.();
      } else {
        deliver(text);
      }
    });
    const firstMessage: Promise<string> = new Promise((resolve: (text: string) => void, reject: (reason: Error) => void): void => {
      const check = (): void => {
        const text: string | undefined = queue.shift();
        if (text !== undefined) {
          // Only the first message belongs to the handshake; later ones stay queued.
          wake = undefined;
          resolve(text);
        }
      };
      wake = check;
      socket.once("close", (): void => reject(new SimulatorRejectedError("CLOSED", "connection closed during handshake")));
    });
    // A connection that never opens is reported below, before anything awaits this promise.
    firstMessage.catch((): undefined => undefined);
    await new Promise<void>((resolve: () => void, reject: (reason: Error) => void): void => {
      socket.once("open", (): void => resolve());
      socket.once("error", reject);
    });
    const movie: MovieClock | undefined = options.movie === undefined ? undefined : new MovieClock(options.movie);
    const capabilities: readonly string[] = options.capabilities ?? DEFAULT_CAPABILITIES;
    const hello: HelloMessage = {
      type: "hello",
      protocol: options.protocol ?? SUPPORTED_PROTOCOL,
      token: options.token,
      adapter: options.adapter ?? { name: "cappy-adapter-simulator", version: "0.1.0" },
      game: options.game ?? { id: "simulated-game", name: "Simulated Game" },
      ...(options.build === undefined ? {} : { build: options.build }),
      capabilities: [...capabilities, ...(movie === undefined || capabilities.includes("frame_exact") ? [] : ["frame_exact"])],
    };
    socket.send(JSON.stringify(hello));
    const parsed: ParseResult<ControllerMessage> = parseControllerMessage(await firstMessage);
    if (parsed.kind === "invalid") {
      socket.close();
      throw new Error(`unexpected reply: ${parsed.reason}`);
    }
    const message: ControllerMessage = parsed.message;
    if (message.type === "reject") {
      movie?.stop();
      socket.close();
      throw new SimulatorRejectedError(message.code, message.message);
    }
    if (message.type !== "welcome") {
      socket.close();
      throw new Error(`expected welcome, received ${message.type}`);
    }
    const simulator: AdapterSimulator = new AdapterSimulator(socket, options, message.protocol, movie);
    // Like an engine quitting when Cappy disconnects, the movie ends with the connection.
    socket.once("close", (): void => movie?.stop());
    deliver = (text: string): void => simulator.receive(text);
    for (const text of queue.splice(0)) {
      simulator.receive(text);
    }
    simulator.registerScenarios();
    return simulator;
  }

  get scenarios(): readonly SimulatedScenario[] {
    return this.options.scenarios ?? DEFAULT_SCENARIOS;
  }

  /** Send a protocol message. */
  send(message: AdapterMessage): void {
    this.sendRaw(JSON.stringify(message));
  }

  /** Send arbitrary text, including malformed messages, for negative tests. */
  sendRaw(text: string): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(text);
    }
  }

  /** Resolves when the controller closes the connection. */
  get closed(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve: () => void): void => {
      this.socket.once("close", (): void => resolve());
    });
  }

  close(): void {
    this.clearActive();
    this.movie?.stop();
    this.socket.close();
  }

  /** Report the running operation as failed. */
  fail(code: string, message: string): void {
    const operation: ActiveOperation | undefined = this.active;
    this.clearActive();
    if (operation !== undefined) {
      this.send({ type: "failed", op: operation.op, code, message });
    }
  }

  /** Drop the connection without a close handshake, like a crashed game. */
  crash(): void {
    this.clearActive();
    this.movie?.stop();
    this.socket.terminate();
  }

  private registerScenarios(): void {
    this.send({
      type: "scenarios",
      scenarios: this.scenarios.map((scenario: SimulatedScenario): RegisteredScenario => ({
        id: scenario.id,
        name: scenario.name,
        parameters: Object.fromEntries(
          Object.entries(scenario.parameters ?? {}).map(
            ([name, spec]: [string, ParameterSpec]): [string, RegisteredScenario["parameters"][string]] => [
              name,
              { required: false, ...spec },
            ],
          ),
        ),
        requiredCapabilities: [...(scenario.requiredCapabilities ?? [])],
      })),
    });
  }

  private receive(text: string): void {
    const parsed: ParseResult<ControllerMessage> = parseControllerMessage(text);
    if (parsed.kind === "invalid") {
      return;
    }
    const message: ControllerMessage = parsed.message;
    this.received.push(message);
    if (this.options.neverReady === true && (message.type.startsWith("prepare_") || message.type === "record_start")) {
      return;
    }
    switch (message.type) {
      case "ping":
        if (this.options.respondToPings !== false) {
          this.send({ type: "pong", nonce: message.nonce });
        }
        return;
      case "list_scenarios":
        return this.registerScenarios();
      case "prepare_scenario": {
        const scenario: SimulatedScenario | undefined = this.scenarios.find(
          (candidate: SimulatedScenario): boolean => candidate.id === message.scenario,
        );
        if (scenario === undefined) {
          return this.send({
            type: "failed",
            op: message.op,
            code: "SCENARIO_NOT_FOUND",
            message: `unknown scenario "${message.scenario}"`,
          });
        }
        const problem: string | undefined = invalidParameter(scenario, message.parameters);
        if (problem !== undefined) {
          return this.send({ type: "failed", op: message.op, code: "INVALID_PARAMETERS", message: problem });
        }
        const presentation: Presentation = presentationOf(message.presentation);
        if (presentation.kind === "refused") {
          return this.send({ type: "failed", op: message.op, code: "UNKNOWN_CAMERA", message: presentation.reason });
        }
        this.active = {
          op: message.op,
          kind: "scenario",
          script: scenario.events ?? [],
          ...(scenario.fail === undefined ? {} : { fail: scenario.fail }),
          timers: [],
          presentationScale: presentation.scale,
        };
        return this.send({ type: "ready", op: message.op });
      }
      case "record_start":
        this.recorded = [];
        this.active = { op: message.op, kind: "freeform", script: this.freeformScript, timers: [], presentationScale: 1 };
        this.send({ type: "started", op: message.op, ...this.frameOf(this.movie?.beginOperation()) });
        return this.play(this.active);
      case "prepare_replay": {
        const bytes: Uint8Array | undefined = handoffBytes(message.replay);
        if (bytes !== undefined) {
          this.receivedReplays.push(bytes);
        }
        const events: readonly ScriptedEvent[] | undefined = bytes === undefined ? undefined : this.replayedEvents(bytes);
        if (events === undefined) {
          return this.send({
            type: "failed",
            op: message.op,
            code: "REPLAY_UNSUPPORTED",
            message: "replay payload is not a simulator replay",
          });
        }
        const presentation: Presentation = presentationOf(message.presentation);
        if (presentation.kind === "refused") {
          return this.send({ type: "failed", op: message.op, code: "UNKNOWN_CAMERA", message: presentation.reason });
        }
        this.active = { op: message.op, kind: "replay", script: events, timers: [], presentationScale: presentation.scale };
        return this.send({ type: "ready", op: message.op });
      }
      case "start":
        if (this.active?.op === message.op) {
          this.send({ type: "started", op: message.op, ...this.frameOf(this.movie?.beginOperation()) });
          this.play(this.active);
        }
        return;
      case "stop":
        if (this.active?.op === message.op) {
          this.complete(this.active);
        }
        return;
      case "cancel":
        if (this.active?.op === message.op) {
          this.clearActive();
        }
        return;
      case "welcome":
      case "reject":
      case "error":
        return;
      default:
        return assertNever(message);
    }
  }

  private get freeformScript(): readonly ScriptedEvent[] {
    return this.options.freeformScript ?? DEFAULT_FREEFORM_SCRIPT;
  }

  /** The events a replay payload stands for, or undefined when the simulator did not make it. */
  private replayedEvents(bytes: Uint8Array): readonly ScriptedEvent[] | undefined {
    const opaque: Uint8Array | undefined = this.options.replayPayload;
    if (opaque === undefined) {
      return decodeEvents(bytes);
    }
    return Buffer.compare(bytes, opaque) === 0 ? this.freeformScript : undefined;
  }

  /** A frame number for a message, unless frames are being withheld. */
  private frameOf(frame: number | undefined): { readonly frame?: number } {
    return frame === undefined || this.options.omitFrames === true ? {} : { frame };
  }

  /**
   * Emit the operation's scripted events, then finish scenarios and replays.
   * With a movie, events and completion happen on the frames that show them.
   */
  private play(operation: ActiveOperation): void {
    if (this.movie !== undefined) {
      return this.playFrames(operation, this.movie);
    }
    const scale: number = this.options.timeScale ?? 0;
    // Scripted times are simulation time.
    const presented: number = operation.presentationScale;
    const emit = (event: ScriptedEvent): void => {
      if (this.active !== operation) {
        return;
      }
      if (operation.kind === "freeform") {
        this.recorded.push(event);
      }
      this.send(eventMessage(operation, event));
    };
    const finish = (): void => {
      if (this.active === operation && operation.kind !== "freeform") {
        this.complete(operation);
      }
    };
    if (scale === 0) {
      operation.script.forEach(emit);
      finish();
      return;
    }
    for (const event of operation.script) {
      operation.timers.push(setTimeout((): void => emit(event), (event.t / presented) * scale));
    }
    const end: number = Math.max(0, ...operation.script.map((event: ScriptedEvent): number => event.t + (event.durationMs ?? 0)));
    operation.timers.push(setTimeout(finish, (end / presented) * scale + 1));
  }

  /**
   * Play an operation on the movie clock. An event at presented time t is
   * first shown on frame ceil(t * fps / 1000) after the start, and the
   * operation ends on the frame after its last event (and duration).
   */
  private playFrames(operation: ActiveOperation, movie: MovieClock): void {
    const start: number = movie.currentFrame;
    const presented: number = operation.presentationScale;
    const frameAt = (ms: number): number => start + Math.ceil((ms * movie.fps) / 1000 - 1e-9);
    const pending: readonly PendingEvent[] = operation.script.map((event: ScriptedEvent): PendingEvent => ({
      event,
      frame: frameAt(event.t / presented),
    }));
    const endMs: number = Math.max(
      0,
      ...operation.script.map((event: ScriptedEvent): number => (event.t + (event.durationMs ?? 0)) / presented),
    );
    const end: number = Math.max(start + 1, frameAt(endMs));
    this.stopFrames = movie.onFrame((frame: number): void => {
      if (this.active !== operation) {
        return;
      }
      for (const due of pending.filter((entry: PendingEvent): boolean => entry.frame === frame)) {
        if (operation.kind === "freeform") {
          this.recorded.push(due.event);
        }
        this.send(eventMessage(operation, due.event, frame));
      }
      if (frame >= end && operation.kind !== "freeform") {
        this.complete(operation);
      }
    });
  }

  private complete(operation: ActiveOperation): void {
    const frame: { readonly frame?: number } = this.frameOf(this.movie?.currentFrame);
    this.clearActive();
    if (operation.kind === "scenario" && operation.fail !== undefined) {
      this.send({ type: "failed", op: operation.op, code: operation.fail.code, message: operation.fail.message });
      return;
    }
    if (operation.kind === "freeform") {
      const result: Record<string, unknown> = { events: this.recorded.length };
      if (this.options.omitReplay === true) {
        this.send({ type: "completed", op: operation.op, result, ...frame });
        return;
      }
      this.send({
        type: "completed",
        op: operation.op,
        result,
        replay: this.handoff(this.options.replayPayload ?? encodeEvents(this.recorded)),
        ...frame,
      });
      return;
    }
    this.send({ type: "completed", op: operation.op, result: { events: operation.script.length }, ...frame });
  }

  private handoff(bytes: Uint8Array): ReplayHandoff {
    const sha256: string = createHash("sha256").update(bytes).digest("hex");
    const format: string = this.options.replayPayload === undefined ? SIMULATOR_REPLAY_FORMAT : "opaque-test-bytes";
    if (this.options.replayHandoff === "file") {
      const file: string = path.join(this.options.replayDir ?? ".", `replay-${randomUUID()}.bin`);
      writeFileSync(file, bytes);
      return { kind: "file", path: file, sha256, bytes: bytes.byteLength, format };
    }
    return { kind: "inline", encoding: "base64", data: Buffer.from(bytes).toString("base64"), sha256, format };
  }

  private clearActive(): void {
    for (const timer of this.active?.timers ?? []) {
      clearTimeout(timer);
    }
    this.stopFrames?.();
    this.stopFrames = undefined;
    this.movie?.endOperation();
    this.active = undefined;
  }
}
