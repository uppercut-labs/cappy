import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type WebSocket from "ws";
import { type RawData, WebSocketServer } from "ws";

/*
 * A fake OBS WebSocket v5 server for automated tests. It implements the real
 * wire protocol (Hello/Identify/Identified, requests, events, password
 * authentication) so the production client is exercised unchanged.
 */

type FakeObsRefusal = {
  readonly code: number;
  readonly comment: string;
};

export type FakeObsOptions = {
  readonly password?: string;
  readonly scenes?: readonly string[];
  readonly currentScene?: string;
  readonly obsVersion?: string;
  readonly obsWebSocketVersion?: string;
  /** Per-request overrides: return a failure status or never answer. */
  readonly failRequests?: Readonly<Record<string, FakeObsRefusal | "hang">>;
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
};

export type FakeObsRequest = {
  readonly requestType: string;
  readonly requestData?: Record<string, unknown>;
};

export type FakeObsInputSeed = {
  readonly name: string;
  readonly kind: string;
  readonly scene?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Whether the input's sound is off; leave out for an input without sound. */
  readonly muted?: boolean;
};

export type FakeObsInput = {
  readonly kind: string;
  settings: Record<string, unknown>;
  /** Undefined for an input without sound. */
  muted: boolean | undefined;
  /** Removed, but OBS has not let go of it yet. */
  removing: boolean;
};

export type FakeSceneItem = {
  readonly id: number;
  readonly source: string;
  enabled: boolean;
  transform: Record<string, unknown>;
};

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

type RequestData = Record<string, unknown> | undefined;
type ResponseData = Record<string, unknown>;
type RequestHandler = (data: RequestData, server: FakeObsServer) => ResponseData | undefined;

type RequestStatus = {
  readonly result: boolean;
  readonly code: number;
  readonly comment?: string;
};

/** How a loading or locked-up OBS treats a request it does not handle normally. */
type LoadingAnswer = "refuse" | "hang";

type AuthenticationChallenge = {
  readonly salt: string;
  readonly challenge: string;
};

/** A frame a client sent: its operation code, and its data, empty when it carries none. */
type ClientFrame = {
  readonly op: unknown;
  readonly data: Readonly<Record<string, unknown>>;
};

type PropertyItem = {
  readonly itemName: string;
  readonly itemValue: string;
  readonly itemEnabled: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An object a request carries, or an empty one when it carries none. */
function recordOrEmpty(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Only tests connect, so a frame that is no JSON object is a bug in the client under test and fails loudly. */
function parseClientFrame(text: string): ClientFrame {
  const frame: unknown = JSON.parse(text);
  if (!isRecord(frame)) {
    throw new Error("the fake OBS received a frame that is not a JSON object");
  }
  return { op: frame["op"], data: recordOrEmpty(frame["d"]) };
}

function sha256Base64(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

export class FakeObsServer {
  /** Every request received, in order. */
  readonly requests: FakeObsRequest[] = [];
  readonly scenes: string[];
  currentScene: string;
  /** Whether the record output is active. */
  recording: boolean = false;
  /** Paths of masters written by StopRecord. */
  readonly outputs: string[] = [];
  readonly inputs: Map<string, FakeObsInput> = new Map();
  /** Scene items by scene name. */
  readonly sceneItems: Map<string, FakeSceneItem[]> = new Map();
  /** Open windows by spec, with what each shows. */
  readonly windows: Map<string, FakePicture> = new Map();
  /** Names of inputs that were audible when StartRecord arrived. */
  audibleAtStart: readonly string[] = [];
  /** A change reached OBS while it was loading; it answers reads only from then on. */
  lockedUp: boolean;
  private readonly startedAt: number = Date.now();
  private nextItemId: number = 1;
  private readonly handlers: Map<string, RequestHandler> = new Map();
  private readonly sockets: Set<WebSocket> = new Set();

  private constructor(
    private readonly server: WebSocketServer,
    private readonly options: FakeObsOptions,
  ) {
    this.scenes = [...(options.scenes ?? ["Scene"])];
    this.currentScene = options.currentScene ?? this.scenes[0] ?? "Scene";
    this.lockedUp = options.lockedUp ?? false;
    this.handle("GetVersion", (): ResponseData => ({
      obsVersion: this.options.obsVersion ?? "31.0.0",
      obsWebSocketVersion: this.options.obsWebSocketVersion ?? "5.5.0",
      rpcVersion: 1,
      platform: this.options.platform ?? "windows",
      supportedImageFormats: ["bmp", "jpg", "png"],
    }));
    this.handle("GetSceneList", (): ResponseData => ({
      currentProgramSceneName: this.currentScene,
      scenes: this.scenes.map((sceneName: string, sceneIndex: number): ResponseData => ({ sceneName, sceneIndex })),
    }));
    this.handle("SetCurrentProgramScene", (data: RequestData): ResponseData | undefined => {
      const name: string = String(data?.["sceneName"]);
      if (!this.scenes.includes(name)) {
        return undefined;
      }
      this.currentScene = name;
      return {};
    });
    this.handle("GetRecordStatus", (): ResponseData => ({
      outputActive: this.recording,
      outputPaused: false,
      outputTimecode: "00:00:00.000",
      outputDuration: 0,
      outputBytes: 0,
    }));
    this.handle("GetRecordDirectory", (): ResponseData => ({ recordDirectory: this.options.recordDirectory ?? "" }));
    this.handle("StartRecord", (): ResponseData | undefined => {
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
    this.handle("StopRecord", (): ResponseData | undefined => {
      if (!this.recording) {
        return undefined;
      }
      const directory: string = this.options.recordDirectory ?? ".";
      const outputPath: string = path.join(directory, `fake-obs-${Date.now()}-${this.outputs.length}.mkv`);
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
    server.on("connection", (socket: WebSocket): void => this.accept(socket));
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
    const input: FakeObsInput | undefined = this.inputs.get(name);
    if (input === undefined) {
      throw new FakeObsFailure(600, `No source was found by the name of \`${name}\`.`);
    }
    input.removing = true;
    for (const [scene, items] of this.sceneItems) {
      this.sceneItems.set(
        scene,
        items.filter((item: FakeSceneItem): boolean => item.source !== name),
      );
    }
    setTimeout((): void => {
      if (this.inputs.get(name) === input) {
        this.inputs.delete(name);
      }
    }, lingerMs);
  }

  /** What a scene shows: the first visible window capture whose window is open, and black without one. */
  scenePicture(scene: string): FakePicture {
    for (const item of this.sceneItems.get(scene) ?? []) {
      const input: FakeObsInput | undefined = this.inputs.get(item.source);
      const picture: FakePicture | undefined =
        item.enabled && input?.kind === "window_capture" ? this.windows.get(String(input.settings["window"])) : undefined;
      if (picture !== undefined) {
        return picture;
      }
    }
    return "black";
  }

  /** Inputs OBS mixes into the recording: desktop and microphone everywhere, the others in the live scene. */
  private audibleInputs(): string[] {
    const sourceOf = (item: FakeSceneItem): string => item.source;
    const live: ReadonlySet<string> = new Set(
      (this.sceneItems.get(this.currentScene) ?? []).filter((item: FakeSceneItem): boolean => item.enabled).map(sourceOf),
    );
    const placed: ReadonlySet<string> = new Set([...this.sceneItems.values()].flat().map(sourceOf));
    return [...this.inputs]
      .filter(([name, input]: [string, FakeObsInput]): boolean => input.muted === false && (live.has(name) || !placed.has(name)))
      .map(([name]: [string, FakeObsInput]): string => name);
  }

  private addItem(scene: string, source: string, enabled: boolean): number {
    const id: number = this.nextItemId;
    this.nextItemId += 1;
    // A window capture comes in at the size the display's scaling gives it.
    const transform: Record<string, unknown> = {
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

  private requireInput(data: RequestData): FakeObsInput {
    const name: string = String(data?.["inputName"]);
    const input: FakeObsInput | undefined = this.inputs.get(name);
    if (input === undefined) {
      throw new FakeObsFailure(600, `No source was found by the name of \`${name}\`.`);
    }
    return input;
  }

  private requireScene(data: RequestData): string {
    const scene: string = String(data?.["sceneName"]);
    if (!this.scenes.includes(scene)) {
      throw new FakeObsFailure(600, `No source was found by the name of \`${scene}\`.`);
    }
    return scene;
  }

  private requireItem(data: RequestData): FakeSceneItem {
    const item: FakeSceneItem | undefined = (this.sceneItems.get(this.requireScene(data)) ?? []).find(
      (entry: FakeSceneItem): boolean => entry.id === data?.["sceneItemId"],
    );
    if (item === undefined) {
      throw new FakeObsFailure(600, "No scene items were found in the specified scene by that ID.");
    }
    return item;
  }

  private handleSceneRequests(): void {
    this.handle("CreateScene", (data: RequestData): ResponseData => {
      const name: string = String(data?.["sceneName"]);
      if (this.scenes.includes(name) || this.inputs.has(name)) {
        throw new FakeObsFailure(601, "A source already exists by that scene name.");
      }
      this.scenes.push(name);
      return { sceneUuid: name };
    });
    this.handle("GetSceneItemList", (data: RequestData): ResponseData => ({
      sceneItems: (this.sceneItems.get(this.requireScene(data)) ?? []).map((item: FakeSceneItem, sceneItemIndex: number): ResponseData => ({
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
    this.handle("CreateSceneItem", (data: RequestData): ResponseData => {
      const scene: string = this.requireScene(data);
      const source: string = String(data?.["sourceName"]);
      const input: FakeObsInput = this.requireInput({ inputName: source });
      if (input.removing) {
        throw new FakeObsFailure(700, "Failed to create the scene item.");
      }
      return { sceneItemId: this.addItem(scene, source, data?.["sceneItemEnabled"] !== false) };
    });
    this.handle("SetSceneItemEnabled", (data: RequestData): ResponseData => {
      this.requireItem(data).enabled = data?.["sceneItemEnabled"] === true;
      return {};
    });
    this.handle("SetSceneItemTransform", (data: RequestData): ResponseData => {
      const item: FakeSceneItem = this.requireItem(data);
      item.transform = { ...item.transform, ...recordOrEmpty(data?.["sceneItemTransform"]) };
      return {};
    });
    this.handle("GetVideoSettings", (): ResponseData => {
      const { width, height }: NonNullable<FakeObsOptions["canvas"]> = this.options.canvas ?? { width: 1280, height: 720 };
      return { baseWidth: width, baseHeight: height, outputWidth: width, outputHeight: height, fpsNumerator: 60, fpsDenominator: 1 };
    });
    this.handle("GetSourceScreenshot", (data: RequestData): ResponseData => ({
      imageData: fakeScreenshot(
        this.scenePicture(String(data?.["sourceName"])),
        Number(data?.["imageWidth"]),
        Number(data?.["imageHeight"]),
      ),
    }));
  }

  private handleInputRequests(): void {
    this.handle("GetInputList", (): ResponseData => ({
      inputs: [...this.inputs].map(([inputName, input]: [string, FakeObsInput]): ResponseData => ({
        inputName,
        inputUuid: inputName,
        inputKind: input.kind,
        unversionedInputKind: input.kind,
      })),
    }));
    this.handle("CreateInput", (data: RequestData): ResponseData => {
      const scene: string = this.requireScene(data);
      const name: string = String(data?.["inputName"]);
      if (this.inputs.has(name)) {
        throw new FakeObsFailure(601, "A source already exists by that input name.");
      }
      const kind: string = String(data?.["inputKind"]);
      this.inputs.set(name, {
        kind,
        settings: { ...recordOrEmpty(data?.["inputSettings"]) },
        muted: SOUND_KINDS.includes(kind) ? false : undefined,
        removing: false,
      });
      return { inputUuid: name, sceneItemId: this.addItem(scene, name, data?.["sceneItemEnabled"] !== false) };
    });
    this.handle("RemoveInput", (data: RequestData): ResponseData => {
      this.requireInput(data);
      this.removeInput(String(data?.["inputName"]), 200);
      return {};
    });
    this.handle("GetInputSettings", (data: RequestData): ResponseData => {
      const input: FakeObsInput = this.requireInput(data);
      return { inputSettings: input.settings, inputKind: input.kind };
    });
    this.handle("SetInputSettings", (data: RequestData): ResponseData => {
      const input: FakeObsInput = this.requireInput(data);
      const settings: Record<string, unknown> = recordOrEmpty(data?.["inputSettings"]);
      input.settings = data?.["overlay"] === false ? { ...settings } : { ...input.settings, ...settings };
      return {};
    });
    this.handle("GetInputPropertiesListPropertyItems", (data: RequestData): ResponseData => {
      const selected: string = String(this.requireInput(data).settings["window"] ?? "");
      const open: readonly PropertyItem[] = [...this.windows.keys()].map((spec: string): PropertyItem => ({
        itemName: spec,
        itemValue: spec,
        itemEnabled: true,
      }));
      // OBS keeps a selected window that is closed in the list, disabled.
      return {
        propertyItems: this.windows.has(selected) ? open : [{ itemName: selected, itemValue: selected, itemEnabled: false }, ...open],
      };
    });
    this.handle("GetInputMute", (data: RequestData): ResponseData => {
      const { muted }: FakeObsInput = this.requireInput(data);
      if (muted === undefined) {
        throw new FakeObsFailure(604, "The specified input does not support audio.");
      }
      return { inputMuted: muted };
    });
    this.handle("SetInputMute", (data: RequestData): ResponseData => {
      const input: FakeObsInput = this.requireInput(data);
      input.muted = data?.["inputMuted"] === true;
      return {};
    });
  }

  static async start(options: FakeObsOptions = {}): Promise<FakeObsServer> {
    const server: WebSocketServer = new WebSocketServer({ host: "127.0.0.1", port: options.port ?? 0 });
    await new Promise<void>((resolve: () => void): void => {
      server.once("listening", (): void => resolve());
    });
    return new FakeObsServer(server, options);
  }

  get url(): string {
    const address: AddressInfo | string | null = this.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the fake OBS is not listening");
    }
    return `ws://127.0.0.1:${address.port}`;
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
    await new Promise<void>((resolve: () => void): void => {
      this.server.close((): void => resolve());
    });
  }

  private accept(socket: WebSocket): void {
    socket.on("error", (): void => undefined);
    const salt: string = randomBytes(16).toString("base64");
    const challenge: string = randomBytes(16).toString("base64");
    const authentication: AuthenticationChallenge | undefined = this.options.password === undefined ? undefined : { salt, challenge };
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
    let isIdentified: boolean = false;
    socket.on("message", (message: RawData): void => {
      const { op, data }: ClientFrame = parseClientFrame(message.toString());
      if (!isIdentified) {
        if (op !== 1) {
          socket.close(4007, "not identified");
          return;
        }
        if (this.options.password !== undefined) {
          const secret: string = sha256Base64(this.options.password + salt);
          if (data["authentication"] !== sha256Base64(secret + challenge)) {
            socket.close(4009, "authentication failed");
            return;
          }
        }
        isIdentified = true;
        this.sockets.add(socket);
        socket.on("close", (): void => {
          this.sockets.delete(socket);
        });
        socket.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (op === 6) {
        this.request(socket, data);
      }
    });
  }

  /** How a loading or locked-up OBS treats a request, or undefined when it handles it normally. */
  private loadingAnswer(requestType: string): LoadingAnswer | undefined {
    const isChange: boolean = /^(Create|Set|Remove|Start|Stop)/.test(requestType);
    const { loading }: FakeObsOptions = this.options;
    const elapsed: number = Date.now() - this.startedAt;
    if (loading !== undefined && elapsed < loading.untilMs) {
      if (isChange) {
        this.lockedUp = true;
      } else if (elapsed < (loading.readsAfterMs ?? loading.untilMs)) {
        return loading.earlyReads ?? "refuse";
      }
    }
    return isChange && this.lockedUp ? "hang" : undefined;
  }

  private request(socket: WebSocket, data: ClientFrame["data"]): void {
    const requestType: string = String(data["requestType"]);
    const requestId: unknown = data["requestId"];
    const requestData: RequestData = isRecord(data["requestData"]) ? data["requestData"] : undefined;
    this.requests.push({ requestType, ...(requestData === undefined ? {} : { requestData }) });

    const reply = (status: RequestStatus, responseData?: ResponseData): void => {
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
    const loadingAnswer: LoadingAnswer | undefined = this.loadingAnswer(requestType);
    if (loadingAnswer === "refuse") {
      reply({ result: false, code: 207, comment: "OBS is not ready to perform the request." });
    }
    if (loadingAnswer !== undefined) {
      return;
    }
    const override: FakeObsRefusal | "hang" | undefined = this.options.failRequests?.[requestType];
    if (override === "hang") {
      return;
    }
    if (override !== undefined) {
      reply({ result: false, ...override });
      return;
    }
    const handler: RequestHandler | undefined = this.handlers.get(requestType);
    if (handler === undefined) {
      reply({ result: false, code: 204, comment: `Unknown request type ${requestType}` });
      return;
    }
    let response: ResponseData | undefined;
    try {
      response = handler(requestData, this);
    } catch (cause: unknown) {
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
