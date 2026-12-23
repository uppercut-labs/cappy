import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type WebSocket from "ws";
import { WebSocketServer } from "ws";

/*
 * A fake OBS WebSocket v5 server for automated tests. It implements the real
 * wire protocol (Hello/Identify/Identified, requests, events, password
 * authentication) so the production client is exercised unchanged.
 */

export interface FakeObsOptions {
  readonly password?: string;
  readonly scenes?: readonly string[];
  readonly currentScene?: string;
  readonly obsVersion?: string;
  readonly obsWebSocketVersion?: string;
  /** Per-request overrides: return a failure status or never answer. */
  readonly failRequests?: Readonly<Record<string, { code: number; comment: string } | "hang">>;
  /** Where StopRecord writes the master; required for recording. */
  readonly recordDirectory?: string;
  /** Master file contents written on StopRecord. */
  readonly masterBytes?: Uint8Array;
  /** Produce the master file with this function instead (for real media). */
  readonly writeMaster?: (outputPath: string) => void;
  /** Loopback port to listen on; a free one by default. */
  readonly port?: number;
  /** The platform GetVersion reports; `windows` by default. */
  readonly platform?: string;
  /** Inputs that exist from the start, each shown in `scene` when one is given. */
  readonly inputs?: readonly FakeObsInputSeed[];
  /** Window specs (`title:class:executable`) that are open from the start. */
  readonly windows?: readonly string[];
  /**
   * Behave like an OBS that has opened its WebSocket but is still loading,
   * counted from the start of the server.
   */
  readonly loading?: {
    /** A change sent before this many milliseconds locks OBS up: it and every later change are never answered. */
    readonly untilMs: number;
    /** Reads are refused with 207, or never answered, before this many milliseconds; `untilMs` by default. */
    readonly readsAfterMs?: number;
    readonly earlyReads?: "refuse" | "hang";
  };
  /** Start already locked up: reads are answered, changes never. */
  readonly lockedUp?: boolean;
  /** The canvas; 1280x720 by default. */
  readonly canvas?: { readonly width: number; readonly height: number };
  /** Misbehaviors for failure tests. */
  readonly recording?: {
    /** StartRecord succeeds but the output never becomes active. */
    readonly neverActivates?: boolean;
    /** StopRecord succeeds but the output never becomes inactive. */
    readonly neverStops?: boolean;
    /** StopRecord reports a path but writes no file. */
    readonly noOutputFile?: boolean;
    /** Drop every connection when this request arrives. */
    readonly disconnectOn?: string;
  };
}

export interface FakeObsRequest {
  readonly requestType: string;
  readonly requestData?: Record<string, unknown>;
}

export interface FakeObsInputSeed {
  readonly name: string;
  readonly kind: string;
  readonly scene?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Whether the input's sound is off; leave out for an input without sound. */
  readonly muted?: boolean;
}

export interface FakeObsInput {
  readonly kind: string;
  settings: Record<string, unknown>;
  /** Undefined for an input without sound. */
  muted: boolean | undefined;
  /** Removed, but OBS has not let go of it yet. */
  removing: boolean;
}

export interface FakeSceneItem {
  readonly id: number;
  readonly source: string;
  enabled: boolean;
  transform: Record<string, unknown>;
}

/** What a window or scene shows when it is sampled. */
export type FakePicture = "content" | "black" | "white";

/** Thrown by a handler to answer with a specific request status. */
export class FakeObsFailure extends Error {
  constructor(
    readonly code: number,
    comment: string,
  ) {
    super(comment);
  }
}

const SOUND_KINDS: readonly string[] = ["wasapi_output_capture", "wasapi_input_capture", "wasapi_process_output_capture"];

/** A 24-bit BMP data URL, as OBS returns for `imageFormat: "bmp"`. */
export function fakeScreenshot(picture: FakePicture, width: number, height: number): string {
  const stride: number = Math.ceil((width * 3) / 4) * 4;
  const bytes: Buffer = Buffer.alloc(54 + stride * height, picture === "white" ? 255 : 0);
  bytes.fill(0, 0, 54);
  bytes.write("BM", 0, "latin1");
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  if (picture === "content") {
    // A dark game with one small lit area.
    bytes.fill(200, 54, 54 + 12);
  }
  return `data:image/bmp;base64,${bytes.toString("base64")}`;
}

type RequestHandler = (data: Record<string, unknown> | undefined, server: FakeObsServer) => Record<string, unknown> | undefined;

export class FakeObsServer {
  /** Every request received, in order. */
  readonly requests: FakeObsRequest[] = [];
  readonly scenes: string[];
  currentScene: string;
  /** Whether the record output is active. */
  recording = false;
  /** Paths of masters written by StopRecord. */
  readonly outputs: string[] = [];
  readonly inputs = new Map<string, FakeObsInput>();
  /** Scene items by scene name. */
  readonly sceneItems = new Map<string, FakeSceneItem[]>();
  /** Open windows by spec, with what each shows. */
  readonly windows = new Map<string, FakePicture>();
  /** Names of inputs that were audible when StartRecord arrived. */
  audibleAtStart: readonly string[] = [];
  /** A change reached OBS while it was loading; it answers reads only from then on. */
  lockedUp: boolean;
  private readonly startedAt = Date.now();
  private nextItemId = 1;
  private readonly handlers = new Map<string, RequestHandler>();
  private readonly sockets = new Set<WebSocket>();

  private constructor(
    private readonly server: WebSocketServer,
    private readonly options: FakeObsOptions,
  ) {
    this.scenes = [...(options.scenes ?? ["Scene"])];
    this.currentScene = options.currentScene ?? this.scenes[0] ?? "Scene";
    this.lockedUp = options.lockedUp ?? false;
    this.handle("GetVersion", () => ({
      obsVersion: this.options.obsVersion ?? "31.0.0",
      obsWebSocketVersion: this.options.obsWebSocketVersion ?? "5.5.0",
      rpcVersion: 1,
      platform: this.options.platform ?? "windows",
      supportedImageFormats: ["bmp", "jpg", "png"],
    }));
    this.handle("GetSceneList", () => ({
      currentProgramSceneName: this.currentScene,
      scenes: this.scenes.map((sceneName, sceneIndex) => ({ sceneName, sceneIndex })),
    }));
    this.handle("SetCurrentProgramScene", (data) => {
      const name = String(data?.["sceneName"]);
      if (!this.scenes.includes(name)) {
        return undefined;
      }
      this.currentScene = name;
      return {};
    });
    this.handle("GetRecordStatus", () => ({
      outputActive: this.recording,
      outputPaused: false,
      outputTimecode: "00:00:00.000",
      outputDuration: 0,
      outputBytes: 0,
    }));
    this.handle("GetRecordDirectory", () => ({ recordDirectory: this.options.recordDirectory ?? "" }));
    this.handle("StartRecord", () => {
      if (this.recording || this.options.recordDirectory === undefined) {
        return undefined;
      }
      this.audibleAtStart = this.audibleInputs();
      this.emit("RecordStateChanged", { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STARTING", outputPath: null });
      if (this.options.recording?.neverActivates !== true) {
        this.recording = true;
        this.emit("RecordStateChanged", { outputActive: true, outputState: "OBS_WEBSOCKET_OUTPUT_STARTED", outputPath: null });
      }
      return {};
    });
    this.handle("StopRecord", () => {
      if (!this.recording) {
        return undefined;
      }
      const directory = this.options.recordDirectory ?? ".";
      const outputPath = path.join(directory, `fake-obs-${Date.now()}-${this.outputs.length}.mkv`);
      if (this.options.recording?.noOutputFile !== true) {
        mkdirSync(directory, { recursive: true });
        if (this.options.writeMaster === undefined) {
          writeFileSync(outputPath, this.options.masterBytes ?? Buffer.from("fake master recording"));
        } else {
          this.options.writeMaster(outputPath);
        }
      }
      this.outputs.push(outputPath);
      this.emit("RecordStateChanged", { outputActive: true, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPING", outputPath: null });
      if (this.options.recording?.neverStops !== true) {
        this.recording = false;
        this.emit("RecordStateChanged", { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPED", outputPath });
      }
      return { outputPath };
    });
    for (const spec of options.windows ?? []) {
      this.windows.set(spec, "content");
    }
    for (const seed of options.inputs ?? []) {
      this.inputs.set(seed.name, { kind: seed.kind, settings: { ...seed.settings }, muted: seed.muted, removing: false });
      if (seed.scene !== undefined) {
        this.addItem(seed.scene, seed.name, true);
      }
    }
    this.handleSceneRequests();
    this.handleInputRequests();
    server.on("connection", (socket) => this.accept(socket));
  }

  openWindow(spec: string, picture: FakePicture = "content"): void {
    this.windows.set(spec, picture);
  }

  closeWindow(spec: string): void {
    this.windows.delete(spec);
  }

  /**
   * Remove an input the way OBS does: it leaves its scenes at once, but its
   * name stays taken until OBS lets go of it `lingerMs` later.
   */
  removeInput(name: string, lingerMs: number): void {
    const input = this.inputs.get(name);
    if (input === undefined) {
      throw new FakeObsFailure(600, `No source was found by the name of \`${name}\`.`);
    }
    input.removing = true;
    for (const [scene, items] of this.sceneItems) {
      this.sceneItems.set(
        scene,
        items.filter((item) => item.source !== name),
      );
    }
    setTimeout(() => {
      if (this.inputs.get(name) === input) {
        this.inputs.delete(name);
      }
    }, lingerMs);
  }

  /** What a scene shows: the first visible window capture whose window is open, and black without one. */
  scenePicture(scene: string): FakePicture {
    for (const item of this.sceneItems.get(scene) ?? []) {
      const input = this.inputs.get(item.source);
      const picture = item.enabled && input?.kind === "window_capture" ? this.windows.get(String(input.settings["window"])) : undefined;
      if (picture !== undefined) {
        return picture;
      }
    }
    return "black";
  }

  /** Inputs OBS mixes into the recording: desktop and microphone everywhere, the others in the live scene. */
  private audibleInputs(): string[] {
    const live = new Set((this.sceneItems.get(this.currentScene) ?? []).filter((item) => item.enabled).map((item) => item.source));
    const placed = new Set([...this.sceneItems.values()].flat().map((item) => item.source));
    return [...this.inputs].filter(([name, input]) => input.muted === false && (live.has(name) || !placed.has(name))).map(([name]) => name);
  }

  private addItem(scene: string, source: string, enabled: boolean): number {
    const id = this.nextItemId;
    this.nextItemId += 1;
    // A window capture comes in at the size the display's scaling gives it.
    const transform = {
      positionX: 0,
      positionY: 0,
      rotation: 0,
      alignment: 5,
      boundsType: "OBS_BOUNDS_NONE",
      boundsAlignment: 0,
      boundsWidth: 0,
      boundsHeight: 0,
      width: 1024,
      height: 576,
    };
    this.sceneItems.set(scene, [...(this.sceneItems.get(scene) ?? []), { id, source, enabled, transform }]);
    return id;
  }

  private requireInput(data: Record<string, unknown> | undefined): FakeObsInput {
    const name = String(data?.["inputName"]);
    const input = this.inputs.get(name);
    if (input === undefined) {
      throw new FakeObsFailure(600, `No source was found by the name of \`${name}\`.`);
    }
    return input;
  }

  private requireScene(data: Record<string, unknown> | undefined): string {
    const scene = String(data?.["sceneName"]);
    if (!this.scenes.includes(scene)) {
      throw new FakeObsFailure(600, `No source was found by the name of \`${scene}\`.`);
    }
    return scene;
  }

  private requireItem(data: Record<string, unknown> | undefined): FakeSceneItem {
    const item = (this.sceneItems.get(this.requireScene(data)) ?? []).find((entry) => entry.id === data?.["sceneItemId"]);
    if (item === undefined) {
      throw new FakeObsFailure(600, "No scene items were found in the specified scene by that ID.");
    }
    return item;
  }

  private handleSceneRequests(): void {
    this.handle("CreateScene", (data) => {
      const name = String(data?.["sceneName"]);
      if (this.scenes.includes(name) || this.inputs.has(name)) {
        throw new FakeObsFailure(601, "A source already exists by that scene name.");
      }
      this.scenes.push(name);
      return { sceneUuid: name };
    });
    this.handle("GetSceneItemList", (data) => ({
      sceneItems: (this.sceneItems.get(this.requireScene(data)) ?? []).map((item, sceneItemIndex) => ({
        sceneItemId: item.id,
        sceneItemIndex,
        sceneItemEnabled: item.enabled,
        sceneItemTransform: item.transform,
        sourceName: item.source,
        sourceType: "OBS_SOURCE_TYPE_INPUT",
        inputKind: this.inputs.get(item.source)?.kind ?? null,
        isGroup: null,
      })),
    }));
    this.handle("CreateSceneItem", (data) => {
      const scene = this.requireScene(data);
      const source = String(data?.["sourceName"]);
      const input = this.requireInput({ inputName: source });
      if (input.removing) {
        throw new FakeObsFailure(700, "Failed to create the scene item.");
      }
      return { sceneItemId: this.addItem(scene, source, data?.["sceneItemEnabled"] !== false) };
    });
    this.handle("SetSceneItemEnabled", (data) => {
      this.requireItem(data).enabled = data?.["sceneItemEnabled"] === true;
      return {};
    });
    this.handle("SetSceneItemTransform", (data) => {
      const item = this.requireItem(data);
      item.transform = { ...item.transform, ...(data?.["sceneItemTransform"] as Record<string, unknown>) };
      return {};
    });
    this.handle("GetVideoSettings", () => {
      const { width, height } = this.options.canvas ?? { width: 1280, height: 720 };
      return { baseWidth: width, baseHeight: height, outputWidth: width, outputHeight: height, fpsNumerator: 60, fpsDenominator: 1 };
    });
    this.handle("GetSourceScreenshot", (data) => ({
      imageData: fakeScreenshot(
        this.scenePicture(String(data?.["sourceName"])),
        Number(data?.["imageWidth"]),
        Number(data?.["imageHeight"]),
      ),
    }));
  }

  private handleInputRequests(): void {
    this.handle("GetInputList", () => ({
      inputs: [...this.inputs].map(([inputName, input]) => ({
        inputName,
        inputUuid: inputName,
        inputKind: input.kind,
        unversionedInputKind: input.kind,
      })),
    }));
    this.handle("CreateInput", (data) => {
      const scene = this.requireScene(data);
      const name = String(data?.["inputName"]);
      if (this.inputs.has(name)) {
        throw new FakeObsFailure(601, "A source already exists by that input name.");
      }
      const kind = String(data?.["inputKind"]);
      this.inputs.set(name, {
        kind,
        settings: { ...(data?.["inputSettings"] as Record<string, unknown> | undefined) },
        muted: SOUND_KINDS.includes(kind) ? false : undefined,
        removing: false,
      });
      return { inputUuid: name, sceneItemId: this.addItem(scene, name, data?.["sceneItemEnabled"] !== false) };
    });
    this.handle("RemoveInput", (data) => {
      this.requireInput(data);
      this.removeInput(String(data?.["inputName"]), 200);
      return {};
    });
    this.handle("GetInputSettings", (data) => {
      const input = this.requireInput(data);
      return { inputSettings: input.settings, inputKind: input.kind };
    });
    this.handle("SetInputSettings", (data) => {
      const input = this.requireInput(data);
      const settings = data?.["inputSettings"] as Record<string, unknown>;
      input.settings = data?.["overlay"] === false ? { ...settings } : { ...input.settings, ...settings };
      return {};
    });
    this.handle("GetInputPropertiesListPropertyItems", (data) => {
      const selected = String(this.requireInput(data).settings["window"] ?? "");
      const open = [...this.windows.keys()].map((spec) => ({ itemName: spec, itemValue: spec, itemEnabled: true }));
      // OBS keeps a selected window that is closed in the list, disabled.
      return {
        propertyItems: this.windows.has(selected) ? open : [{ itemName: selected, itemValue: selected, itemEnabled: false }, ...open],
      };
    });
    this.handle("GetInputMute", (data) => {
      const { muted } = this.requireInput(data);
      if (muted === undefined) {
        throw new FakeObsFailure(604, "The specified input does not support audio.");
      }
      return { inputMuted: muted };
    });
    this.handle("SetInputMute", (data) => {
      const input = this.requireInput(data);
      input.muted = data?.["inputMuted"] === true;
      return {};
    });
  }

  static async start(options: FakeObsOptions = {}): Promise<FakeObsServer> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: options.port ?? 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    return new FakeObsServer(server, options);
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Register or replace a request handler. Returning undefined fails the request. */
  handle(requestType: string, handler: RequestHandler): void {
    this.handlers.set(requestType, handler);
  }

  /** Broadcast an OBS event to identified clients. */
  emit(eventType: string, eventData: Record<string, unknown>): void {
    for (const socket of this.sockets) {
      socket.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: 64, eventData } }));
    }
  }

  /** Drop every client connection abruptly. */
  disconnectAll(): void {
    for (const socket of this.sockets) {
      socket.terminate();
    }
  }

  async close(): Promise<void> {
    for (const client of this.server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private accept(socket: WebSocket): void {
    socket.on("error", () => undefined);
    const salt = randomBytes(16).toString("base64");
    const challenge = randomBytes(16).toString("base64");
    const authentication = this.options.password === undefined ? undefined : { salt, challenge };
    socket.send(
      JSON.stringify({
        op: 0,
        d: {
          obsWebSocketVersion: this.options.obsWebSocketVersion ?? "5.5.0",
          rpcVersion: 1,
          ...(authentication === undefined ? {} : { authentication }),
        },
      }),
    );
    let identified = false;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { op: number; d: Record<string, unknown> };
      if (!identified) {
        if (frame.op !== 1) {
          socket.close(4007, "not identified");
          return;
        }
        if (this.options.password !== undefined) {
          const secret = createHash("sha256")
            .update(this.options.password + salt)
            .digest("base64");
          const expected = createHash("sha256")
            .update(secret + challenge)
            .digest("base64");
          if (frame.d["authentication"] !== expected) {
            socket.close(4009, "authentication failed");
            return;
          }
        }
        identified = true;
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
        socket.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (frame.op === 6) {
        this.request(socket, frame.d);
      }
    });
  }

  /** How a loading or locked-up OBS treats a request, or undefined when it handles it normally. */
  private loadingAnswer(requestType: string): "refuse" | "hang" | undefined {
    const isChange = /^(Create|Set|Remove|Start|Stop)/.test(requestType);
    const { loading } = this.options;
    const elapsed = Date.now() - this.startedAt;
    if (loading !== undefined && elapsed < loading.untilMs) {
      if (isChange) {
        this.lockedUp = true;
      } else if (elapsed < (loading.readsAfterMs ?? loading.untilMs)) {
        return loading.earlyReads ?? "refuse";
      }
    }
    return isChange && this.lockedUp ? "hang" : undefined;
  }

  private request(socket: WebSocket, d: Record<string, unknown>): void {
    const requestType = String(d["requestType"]);
    const requestId = d["requestId"];
    const requestData = d["requestData"] as Record<string, unknown> | undefined;
    this.requests.push({ requestType, ...(requestData === undefined ? {} : { requestData }) });

    const reply = (status: { result: boolean; code: number; comment?: string }, responseData?: Record<string, unknown>): void => {
      socket.send(
        JSON.stringify({
          op: 7,
          d: { requestType, requestId, requestStatus: status, ...(responseData === undefined ? {} : { responseData }) },
        }),
      );
    };

    if (this.options.recording?.disconnectOn === requestType) {
      this.disconnectAll();
      return;
    }
    const loadingAnswer = this.loadingAnswer(requestType);
    if (loadingAnswer === "refuse") {
      reply({ result: false, code: 207, comment: "OBS is not ready to perform the request." });
    }
    if (loadingAnswer !== undefined) {
      return;
    }
    const override = this.options.failRequests?.[requestType];
    if (override === "hang") {
      return;
    }
    if (override !== undefined) {
      reply({ result: false, ...override });
      return;
    }
    const handler = this.handlers.get(requestType);
    if (handler === undefined) {
      reply({ result: false, code: 204, comment: `Unknown request type ${requestType}` });
      return;
    }
    let response: Record<string, unknown> | undefined;
    try {
      response = handler(requestData, this);
    } catch (cause) {
      if (!(cause instanceof FakeObsFailure)) {
        throw cause;
      }
      reply({ result: false, code: cause.code, comment: cause.message });
      return;
    }
    if (response === undefined) {
      reply({ result: false, code: 600, comment: `${requestType} could not be completed` });
      return;
    }
    reply({ result: true, code: 100 }, response);
  }
}
