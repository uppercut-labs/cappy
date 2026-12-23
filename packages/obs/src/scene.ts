import { type CappyError, type Result, type WindowTarget, cappyError, err, ok } from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";
import { type ObsWindow, findWindow, matchesWindow, openWindows, parseWindowSpec, windowListSchema } from "./window.js";

/*
 * The scene work the OBS recorder may do: point an existing window source at
 * the game's window, and, for a managed preset, create the scene and inputs
 * it records (ADR-034). Existing inputs are reused and updated. Nothing here
 * removes a scene, an input, or a scene item.
 */

/** Send a request and validate its reply. */
export type ObsRequester = <T>(
  requestType: string,
  data: Readonly<Record<string, unknown>> | undefined,
  schema: z.ZodType<T>,
) => Promise<Result<T>>;

/** An input whose `window` setting names the window it records. */
export type WindowInput = {
  readonly name: string;
  /** Settings that make the input use its `window` setting. */
  readonly settings: Readonly<Record<string, unknown>>;
};

type ManagedInput = WindowInput & { readonly kind: string };

const OPERATION: string = "obs.scene";
const RETRY_MS: number = 100;

/** obs-websocket request status codes. */
const RESOURCE_NOT_FOUND: number = 600;
const RESOURCE_ALREADY_EXISTS: number = 601;
const INVALID_RESOURCE_STATE: number = 604;
const RESOURCE_CREATION_FAILED: number = 700;
/** How OBS answers while an input someone just removed is still going away. */
const REMOVAL_IN_PROGRESS: readonly number[] = [RESOURCE_NOT_FOUND, RESOURCE_ALREADY_EXISTS, RESOURCE_CREATION_FAILED];

/** Windows Graphics Capture: records the window itself, even when another window covers it. */
const METHOD_WINDOWS_GRAPHICS_CAPTURE: number = 2;
/** When the exact title is gone, match a window of the same executable. */
const PRIORITY_EXECUTABLE: number = 2;

const MANAGED_WINDOW: ManagedInput = {
  name: "Cappy Window",
  kind: "window_capture",
  settings: {
    method: METHOD_WINDOWS_GRAPHICS_CAPTURE,
    priority: PRIORITY_EXECUTABLE,
    client_area: true,
    cursor: false,
    capture_audio: false,
  },
};
const MANAGED_AUDIO: ManagedInput = {
  name: "Cappy Game Audio",
  kind: "wasapi_process_output_capture",
  settings: { priority: PRIORITY_EXECUTABLE },
};

/** Settings that make each kind of window source record the window its `window` setting names. */
const WINDOW_SOURCE_SETTINGS: ReadonlyMap<string, Readonly<Record<string, unknown>>> = new Map([
  ["window_capture", {}],
  ["game_capture", { capture_mode: "window" }],
]);

const emptySchema = z.object({});
const settingsSchema = z.object({ inputSettings: z.record(z.string(), z.unknown()) });
const inputListSchema = z.object({ inputs: z.array(z.object({ inputName: z.string(), unversionedInputKind: z.string() })) });
const sceneItemSchema = z.object({
  sceneItemId: z.number(),
  sceneItemEnabled: z.boolean(),
  sourceName: z.string(),
  inputKind: z.string().nullish(),
  sceneItemTransform: z.record(z.string(), z.unknown()).default({}),
});
const sceneItemListSchema = z.object({ sceneItems: z.array(sceneItemSchema) });
const videoSchema = z.object({ baseWidth: z.number().positive(), baseHeight: z.number().positive() });
const mutedSchema = z.object({ inputMuted: z.boolean() });
type SceneItem = z.output<typeof sceneItemSchema>;
type ListedInput = z.output<typeof inputListSchema>["inputs"][number];

function sceneError(message: string, details: Record<string, unknown>): CappyError {
  return cappyError("OBS_SCENE_MISSING", message, OPERATION, { details, retryable: false });
}

function hasObsCode(error: CappyError, codes: readonly number[]): boolean {
  const code: unknown = error.details?.["obsCode"];
  return typeof code === "number" && codes.includes(code);
}

/** The one window or game capture source in a scene the user made. */
export async function findWindowSource(request: ObsRequester, scene: string): Promise<Result<WindowInput>> {
  const items = await request("GetSceneItemList", { sceneName: scene }, sceneItemListSchema);
  if (items.kind === "failed") {
    return items;
  }
  const sources: readonly WindowInput[] = items.value.sceneItems.flatMap((item: SceneItem): readonly WindowInput[] => {
    const settings: Readonly<Record<string, unknown>> | undefined = WINDOW_SOURCE_SETTINGS.get(item.inputKind ?? "");
    return settings === undefined || !item.sceneItemEnabled ? [] : [{ name: item.sourceName, settings }];
  });
  const [source]: readonly (WindowInput | undefined)[] = sources;
  if (source === undefined || sources.length > 1) {
    const found: string =
      source === undefined
        ? "no visible Window Capture or Game Capture source"
        : "more than one visible Window Capture or Game Capture source";
    return err(
      sceneError(
        `OBS scene "${scene}" has ${found}, so recorder.window has nothing to point at the game; keep exactly one, or set recorder.managed`,
        {
          scene,
          sources: sources.map((entry: WindowInput): string => entry.name),
        },
      ),
    );
  }
  return ok(source);
}

/** Apply the settings that differ from the input's current ones. */
async function updateSettings(
  request: ObsRequester,
  input: WindowInput,
  current: Readonly<Record<string, unknown>>,
): Promise<Result<void>> {
  const changed: readonly (readonly [string, unknown])[] = Object.entries(input.settings).filter(
    ([key, value]: [string, unknown]): boolean => current[key] !== value,
  );
  if (changed.length === 0) {
    return ok(undefined);
  }
  const updated = await request(
    "SetInputSettings",
    { inputName: input.name, inputSettings: Object.fromEntries(changed), overlay: true },
    emptySchema,
  );
  return updated.kind === "succeeded" ? ok(undefined) : updated;
}

export type WindowSearch = {
  /** The window the inputs now record, when it is open. */
  readonly found?: ObsWindow;
  readonly open: readonly ObsWindow[];
};

/** Look for the target among the open windows and point the inputs at it. */
export async function pointAtWindow(
  request: ObsRequester,
  inputs: readonly WindowInput[],
  target: WindowTarget,
): Promise<Result<WindowSearch>> {
  const [lister]: readonly (WindowInput | undefined)[] = inputs;
  if (lister === undefined) {
    return ok({ open: [] });
  }
  const listed = await request("GetInputPropertiesListPropertyItems", { inputName: lister.name, propertyName: "window" }, windowListSchema);
  if (listed.kind === "failed") {
    return listed;
  }
  const open: readonly ObsWindow[] = openWindows(listed.value);
  const found: ObsWindow | undefined = findWindow(target, open);
  if (found === undefined) {
    return ok({ open });
  }
  for (const input of inputs) {
    const current = await request("GetInputSettings", { inputName: input.name }, settingsSchema);
    if (current.kind === "failed") {
      return current;
    }
    const pointed: Result<void> = await updateSettings(
      request,
      { name: input.name, settings: { ...input.settings, window: found.spec } },
      current.value.inputSettings,
    );
    if (pointed.kind === "failed") {
      return pointed;
    }
  }
  return ok({ found, open });
}

async function findSceneItem(request: ObsRequester, scene: string, source: string): Promise<Result<SceneItem | undefined>> {
  const items = await request("GetSceneItemList", { sceneName: scene }, sceneItemListSchema);
  return items.kind === "succeeded" ? ok(items.value.sceneItems.find((item: SceneItem): boolean => item.sourceName === source)) : items;
}

/** Bring an input that exists up to date and make sure the scene shows it. */
async function reuseInput(request: ObsRequester, scene: string, input: ManagedInput, target: WindowTarget): Promise<Result<void>> {
  const current = await request("GetInputSettings", { inputName: input.name }, settingsSchema);
  if (current.kind === "failed") {
    return current;
  }
  // A window left from another preset is cleared, so its picture and sound never reach this capture.
  const left: unknown = current.value.inputSettings["window"];
  const window: ObsWindow | undefined = typeof left === "string" ? parseWindowSpec(left) : undefined;
  const settings: Readonly<Record<string, unknown>> =
    window !== undefined && matchesWindow(target, window) ? input.settings : { ...input.settings, window: "" };
  const updated: Result<void> = await updateSettings(request, { name: input.name, settings }, current.value.inputSettings);
  if (updated.kind === "failed") {
    return updated;
  }
  const item: Result<SceneItem | undefined> = await findSceneItem(request, scene, input.name);
  if (item.kind === "failed") {
    return item;
  }
  if (item.value === undefined) {
    const added = await request("CreateSceneItem", { sceneName: scene, sourceName: input.name, sceneItemEnabled: true }, emptySchema);
    return added.kind === "succeeded" ? ok(undefined) : added;
  }
  if (!item.value.sceneItemEnabled) {
    const shown = await request(
      "SetSceneItemEnabled",
      { sceneName: scene, sceneItemId: item.value.sceneItemId, sceneItemEnabled: true },
      emptySchema,
    );
    return shown.kind === "succeeded" ? ok(undefined) : shown;
  }
  return ok(undefined);
}

/**
 * Make sure an input exists with its settings and is shown in the scene.
 * RemoveInput answers before OBS has let go of the input, and until then the
 * name can be neither created nor added to a scene, so those answers are
 * retried until the deadline.
 */
async function ensureInput(
  request: ObsRequester,
  scene: string,
  input: ManagedInput,
  target: WindowTarget,
  deadline: number,
): Promise<Result<void>> {
  for (;;) {
    const listed = await request("GetInputList", undefined, inputListSchema);
    if (listed.kind === "failed") {
      return listed;
    }
    const existing: ListedInput | undefined = listed.value.inputs.find((entry: ListedInput): boolean => entry.inputName === input.name);
    if (existing !== undefined && existing.unversionedInputKind !== input.kind) {
      return err(
        sceneError(
          `OBS already has an input named "${input.name}" of kind ${existing.unversionedInputKind}; rename it so Cappy can create its own`,
          {
            input: input.name,
            kind: existing.unversionedInputKind,
            expected: input.kind,
          },
        ),
      );
    }
    let ensured: Result<unknown>;
    if (existing === undefined) {
      const inputSettings: Readonly<Record<string, unknown>> = { ...input.settings, window: "" };
      ensured = await request(
        "CreateInput",
        { sceneName: scene, inputName: input.name, inputKind: input.kind, inputSettings, sceneItemEnabled: true },
        emptySchema,
      );
    } else {
      ensured = await reuseInput(request, scene, input, target);
    }
    if (ensured.kind === "succeeded") {
      return ok(undefined);
    }
    if (!hasObsCode(ensured.error, REMOVAL_IN_PROGRESS) || Date.now() + RETRY_MS > deadline) {
      return ensured;
    }
    await new Promise<void>((resolve: () => void): NodeJS.Timeout => setTimeout(resolve, RETRY_MS));
  }
}

/** Scale the window to fit the canvas, whatever size the display's scaling gives it. */
async function fitToCanvas(request: ObsRequester, scene: string, source: string): Promise<Result<void>> {
  const video = await request("GetVideoSettings", undefined, videoSchema);
  if (video.kind === "failed") {
    return video;
  }
  const item: Result<SceneItem | undefined> = await findSceneItem(request, scene, source);
  if (item.kind === "failed") {
    return item;
  }
  if (item.value === undefined) {
    return err(sceneError(`OBS did not add "${source}" to scene "${scene}"`, { scene, source }));
  }
  const current: Readonly<Record<string, unknown>> = item.value.sceneItemTransform;
  const fitted: Readonly<Record<string, unknown>> = {
    positionX: 0,
    positionY: 0,
    rotation: 0,
    // OBS alignment flags: 5 is top left, 0 is centered.
    alignment: 5,
    boundsType: "OBS_BOUNDS_SCALE_INNER",
    boundsAlignment: 0,
    boundsWidth: video.value.baseWidth,
    boundsHeight: video.value.baseHeight,
  };
  if (Object.entries(fitted).every(([key, value]: [string, unknown]): boolean => current[key] === value)) {
    return ok(undefined);
  }
  const placed = await request(
    "SetSceneItemTransform",
    { sceneName: scene, sceneItemId: item.value.sceneItemId, sceneItemTransform: fitted },
    emptySchema,
  );
  return placed.kind === "succeeded" ? ok(undefined) : placed;
}

export type ManagedSceneOptions = {
  readonly scene: string;
  readonly sceneExists: boolean;
  readonly target: WindowTarget;
  readonly audio: "game" | "none";
  /** How long to wait for OBS to finish removing an input of the same name. */
  readonly timeoutMs: number;
};

/**
 * Create what a managed preset records, or bring it up to date: the scene, a
 * window capture fitted to the canvas, and the game's sound. Repeating it
 * with the same preset changes nothing. Returns the inputs that follow the
 * window.
 */
export async function ensureManagedScene(request: ObsRequester, options: ManagedSceneOptions): Promise<Result<readonly WindowInput[]>> {
  const { scene, target }: ManagedSceneOptions = options;
  if (!options.sceneExists) {
    const created = await request("CreateScene", { sceneName: scene }, emptySchema);
    if (created.kind === "failed") {
      return created;
    }
  }
  const inputs: readonly ManagedInput[] = options.audio === "game" ? [MANAGED_WINDOW, MANAGED_AUDIO] : [MANAGED_WINDOW];
  const deadline: number = Date.now() + options.timeoutMs;
  for (const input of inputs) {
    const ensured: Result<void> = await ensureInput(request, scene, input, target, deadline);
    if (ensured.kind === "failed") {
      return ensured;
    }
  }
  const fitted: Result<void> = await fitToCanvas(request, scene, MANAGED_WINDOW.name);
  return fitted.kind === "succeeded" ? ok(inputs) : fitted;
}

async function readMuted(request: ObsRequester, inputName: string): Promise<Result<boolean | undefined>> {
  const muted = await request("GetInputMute", { inputName }, mutedSchema);
  if (muted.kind === "succeeded") {
    return ok(muted.value.inputMuted);
  }
  // Inputs without sound have no mute state, and an input can disappear between the list and this request.
  return hasObsCode(muted.error, [INVALID_RESOURCE_STATE, RESOURCE_NOT_FOUND]) ? ok(undefined) : muted;
}

/**
 * Leave only the game's own sound audible to the recording: mute every other
 * input that is on, such as desktop audio and microphones. `muted` is called
 * with each input it mutes, so they can be turned back on afterwards even
 * when a later request fails.
 */
export async function isolateGameAudio(
  request: ObsRequester,
  inputs: readonly WindowInput[],
  muted: (inputName: string) => void,
): Promise<Result<void>> {
  const listed = await request("GetInputList", undefined, inputListSchema);
  if (listed.kind === "failed") {
    return listed;
  }
  const managed: ReadonlySet<string> = new Set(inputs.map((input: WindowInput): string => input.name));
  for (const { inputName } of listed.value.inputs) {
    const isMuted: Result<boolean | undefined> = await readMuted(request, inputName);
    if (isMuted.kind === "failed") {
      return isMuted;
    }
    const wanted: boolean = !managed.has(inputName);
    if (isMuted.value === undefined || isMuted.value === wanted) {
      continue;
    }
    const changed: Result<void> = await setMuted(request, inputName, wanted);
    if (changed.kind === "failed") {
      return changed;
    }
    if (wanted) {
      muted(inputName);
    }
  }
  return ok(undefined);
}

export async function setMuted(request: ObsRequester, inputName: string, inputMuted: boolean): Promise<Result<void>> {
  const changed = await request("SetInputMute", { inputName, inputMuted }, emptySchema);
  return changed.kind === "succeeded" ? ok(undefined) : changed;
}
