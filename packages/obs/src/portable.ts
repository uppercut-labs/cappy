import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, type Server, createServer } from "node:net";
import path from "node:path";
import {
  type CappyError,
  type ChildExit,
  ManagedProcess,
  type Result,
  type RunResult,
  cappyError,
  err,
  ok,
  runProcess,
} from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";
import { ObsClient } from "./client.js";
import {
  OBS_EXECUTABLE,
  type PortableObsHost,
  type PortableObsState,
  inspectPortableObs,
  portableMissing,
  unsupportedHost,
} from "./portable-install.js";

/*
 * Runs Cappy's portable OBS for one capture (ADR-036). Every start gets its
 * own port and password, and the settings live in Cappy's folder, so the
 * user's own OBS is never contacted or changed.
 */

/** A running portable OBS. */
export interface PortableObs {
  readonly url: string;
  readonly password: string;
  /** The folder it records into. */
  readonly recordings: string;
  stop(): Promise<void>;
}

export type StartOptions = {
  readonly env: NodeJS.ProcessEnv;
  /** How long OBS may take to load its scenes. */
  readonly startTimeoutMs?: number;
  /** How long to leave OBS alone after that, before anything is changed in it. */
  readonly settleMs?: number;
  /** Gives up the start. OBS has been closed again by the time that returns. */
  readonly signal?: AbortSignal | undefined;
};

const OPERATION: string = "obs.portable";
const NAME: string = "Cappy";
/** OBS answers in a few seconds, but a start on a busy computer can take half a minute. */
const START_TIMEOUT_MS: number = 90_000;
/**
 * OBS opens its WebSocket before it has loaded its scenes. A request that
 * changes something in that gap can lock OBS up for good, so Cappy only reads
 * until the scenes are there, and then waits this much longer.
 */
const SETTLE_MS: number = 4_000;
const START_POLL_MS: number = 200;
const ATTEMPT_TIMEOUT_MS: number = 2_000;
/** How long OBS gets to close by itself before it is ended. */
const STOP_GRACE_MS: number = 5_000;
/**
 * The same for an OBS that never became ready. It has recorded nothing, and
 * does not hear the request while it loads. Windows ends Cappy 5 seconds after
 * its console window was closed, so a cancelled start has to end before that.
 */
const UNREADY_STOP_GRACE_MS: number = 1_000;

/** Start without a visible window, a dialog, an update check, or a warning about the user's own OBS. */
const START_ARGUMENTS: readonly string[] = [
  "--portable",
  "--multi",
  "--minimize-to-tray",
  "--disable-updater",
  "--disable-shutdown-check",
  "--disable-missing-files-check",
];

/** First-run and migration steps marked as done; otherwise OBS opens dialogs that wait for a person. */
const GENERAL_SETTINGS: string = [
  "[General]",
  "FirstRun=true",
  "Pre19Defaults=false",
  "Pre21Defaults=false",
  "Pre23Defaults=false",
  "Pre24.1Defaults=false",
  "Pre31Migrated=true",
  "Pre33.0Migrated=true",
  "ConfirmOnExit=false",
  "EnableAutoUpdates=false",
  "",
].join("\n");

/**
 * A valid, empty panel layout: Qt's version marker and version, and no panels.
 * With no saved layout, OBS resets its panels at the start and then activates
 * its window, which takes the keyboard from the user even though the window
 * is hidden.
 */
const EMPTY_DOCK_STATE: string = "AAAA/wAAAAA=";

const USER_SETTINGS: string = [
  GENERAL_SETTINGS + "[Basic]",
  `Profile=${NAME}`,
  `ProfileDir=${NAME}`,
  `SceneCollection=${NAME}`,
  `SceneCollectionFile=${NAME}`,
  "[BasicWindow]",
  `DockState=${EMPTY_DOCK_STATE}`,
  "SysTrayEnabled=true",
  "SysTrayWhenStarted=true",
  "SysTrayMinimizeToTray=true",
  "",
].join("\n");

/** Written once. The user may change the canvas, frame rate, and encoder here. */
const PROFILE: string = [
  "[General]",
  `Name=${NAME}`,
  "[Video]",
  "BaseCX=1920",
  "BaseCY=1080",
  "OutputCX=1920",
  "OutputCY=1080",
  "FPSType=0",
  "FPSCommon=60",
  "[Output]",
  "Mode=Simple",
  "[SimpleOutput]",
  "FilePath=",
  "RecFormat2=mkv",
  "RecQuality=HQ",
  "RecEncoder=x264",
  "RecRB=false",
  "[Audio]",
  "SampleRate=48000",
  "ChannelSetup=Stereo",
  "",
].join("\n");

/**
 * One empty scene, and no audio device keys, so OBS adds no desktop or
 * microphone input. A first start without a valid collection can stop. OBS
 * keeps the file up to date from then on.
 */
const FIRST_SCENE: string = "Empty";
const SCENE_COLLECTION: string = JSON.stringify({
  name: NAME,
  current_scene: FIRST_SCENE,
  current_program_scene: FIRST_SCENE,
  scene_order: [{ name: FIRST_SCENE }],
  groups: [],
  transitions: [],
  sources: [{ id: "scene", versioned_id: "scene", name: FIRST_SCENE, settings: { items: [], id_counter: 0, custom_size: false } }],
});

const loadedScenesSchema = z.object({ scenes: z.array(z.unknown()).min(1) });

/** The capture that is using the portable OBS, so two never share it. */
const instanceSchema = z.object({
  ownerPid: z.int().positive(),
  obsPid: z.int().positive().optional(),
  port: z.int().min(1).max(65535),
  password: z.string().min(1),
  startedAt: z.iso.datetime(),
});
type Instance = z.output<typeof instanceSchema>;

function startFailure(message: string, details: Record<string, unknown>): CappyError {
  return cappyError("OBS_UNREACHABLE", message, OPERATION, { details, retryable: true });
}

function startCancelled(): CappyError {
  return cappyError("OPERATION_CANCELLED", "cancelled while the portable OBS was starting", OPERATION);
}

function recordingsFolder(host: PortableObsHost): string {
  return path.join(host.home, "recordings");
}

function instanceFile(host: PortableObsHost): string {
  return path.join(host.home, "instance.json");
}

function localUrl(port: number): string {
  return `ws://127.0.0.1:${port}`;
}

function hasCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return hasCode(cause, "EPERM");
  }
}

async function readInstance(host: PortableObsHost): Promise<Instance | undefined> {
  try {
    const parsed = instanceSchema.safeParse(JSON.parse(await readFile(instanceFile(host), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Whether OBS answers with its scenes. While it loads, it may refuse a request or never answer it, so each has its own timeout. */
async function answers(port: number, password: string): Promise<Result<void>> {
  const connected: Result<ObsClient> = await ObsClient.connect({
    url: localUrl(port),
    password,
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    eventSubscriptions: 0,
  });
  if (connected.kind === "failed") {
    return connected;
  }
  const scenes: Result<unknown> = await connected.value.request("GetSceneList", undefined, ATTEMPT_TIMEOUT_MS);
  connected.value.close();
  if (scenes.kind === "failed") {
    return scenes;
  }
  return loadedScenesSchema.safeParse(scenes.value).success ? ok(undefined) : err(startFailure("OBS has not loaded its scenes", {}));
}

/** Ask a process to close, or end it with its children. False when Windows could not ask it. */
async function endProcess(pid: number, force: boolean): Promise<boolean> {
  if (process.platform === "win32") {
    const ended: RunResult = await runProcess("taskkill", ["/PID", String(pid), ...(force ? ["/T", "/F"] : [])]);
    return ended.exitCode === 0;
  }
  try {
    process.kill(pid, force ? "SIGKILL" : "SIGTERM");
  } catch (cause) {
    if (!hasCode(cause, "ESRCH")) {
      throw cause;
    }
  }
  return true;
}

/**
 * Whether another Cappy command is using the portable OBS. One left running
 * by a command that crashed is ended: it answers to the password only that
 * command's OBS has, so the recorded process is certainly Cappy's.
 */
export async function portableObsInUse(host: PortableObsHost, options: { readonly endAbandoned: boolean }): Promise<number | undefined> {
  const instance: Instance | undefined = await readInstance(host);
  if (instance === undefined) {
    return undefined;
  }
  const isStarting: boolean = Date.now() - Date.parse(instance.startedAt) < START_TIMEOUT_MS + SETTLE_MS;
  const ownerIsAlive: boolean = isAlive(instance.ownerPid);
  if (ownerIsAlive && isStarting) {
    return instance.ownerPid;
  }
  const isRunning: boolean = (await answers(instance.port, instance.password)).kind === "succeeded";
  if (ownerIsAlive && isRunning) {
    return instance.ownerPid;
  }
  if (options.endAbandoned) {
    if (isRunning && instance.obsPid !== undefined) {
      await endProcess(instance.obsPid, true);
    }
    await rm(instanceFile(host), { force: true });
  }
  return undefined;
}

function freePort(): Promise<number> {
  return new Promise<number>((resolve: (port: number) => void, reject: (cause: Error) => void): void => {
    const server: Server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", (): void => {
      const address: AddressInfo | string | null = server.address();
      const port: number = typeof address === "object" && address !== null ? address.port : 0;
      server.close((): void => resolve(port));
    });
  });
}

async function writeOnce(file: string, contents: string): Promise<void> {
  await writeFile(file, contents, { flag: "wx" }).catch((cause: unknown): void => {
    if (!hasCode(cause, "EEXIST")) {
      throw cause;
    }
  });
}

/** Write the settings for an unattended start. The profile and scenes are written once and then kept. */
async function writeSettings(host: PortableObsHost, directory: string, instance: Instance): Promise<void> {
  const settings: string = path.join(directory, "config/obs-studio");
  const recordings: string = recordingsFolder(host);
  const websocket: string = path.join(settings, "plugin_config/obs-websocket");
  const profile: string = path.join(settings, `basic/profiles/${NAME}/basic.ini`);
  for (const folder of [recordings, websocket, path.dirname(profile), path.join(settings, "basic/scenes")]) {
    await mkdir(folder, { recursive: true });
  }
  // OBS leaves this marker when it is ended, and would ask about a crash at the next start.
  await rm(path.join(settings, ".sentinel"), { recursive: true, force: true });
  await writeFile(path.join(settings, "global.ini"), GENERAL_SETTINGS);
  await writeFile(path.join(settings, "user.ini"), USER_SETTINGS);
  await writeOnce(path.join(settings, `basic/scenes/${NAME}.json`), SCENE_COLLECTION);
  await writeOnce(profile, PROFILE);
  const current: string = await readFile(profile, "utf8");
  await writeFile(
    profile,
    current.replace(/^FilePath=.*$/m, (): string => `FilePath=${recordings.replaceAll("\\", "/")}`),
  );
  await writeFile(
    path.join(websocket, "config.json"),
    JSON.stringify({
      first_load: false,
      server_enabled: true,
      server_port: instance.port,
      alerts_enabled: false,
      auth_required: true,
      server_password: instance.password,
    }),
  );
}

async function newestLog(directory: string): Promise<string | undefined> {
  const logs: string = path.join(directory, "config/obs-studio/logs");
  // OBS names its logs by date and time, so the last name is the newest.
  const newest: string | undefined = (await readdir(logs).catch((): string[] => [])).sort().at(-1);
  return newest === undefined ? undefined : path.join(logs, newest);
}

/** Wait `ms`, or until the signal aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer: NodeJS.Timeout = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Fails as soon as the signal aborts, and never settles without that. */
function cancelledStart(signal: AbortSignal | undefined): Promise<Result<never>> {
  return new Promise<Result<never>>((resolve: (cancelled: Result<never>) => void): void => {
    const cancel = (): void => resolve(err(startCancelled()));
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted === true) {
      cancel();
    }
  });
}

/** Wait until OBS has loaded and settled, exits, or runs out of time, or the start is cancelled. Sends nothing but reads. */
async function waitUntilReady(
  obs: ManagedProcess,
  instance: Instance,
  directory: string,
  timeoutMs: number,
  settleMs: number,
  signal: AbortSignal | undefined,
): Promise<Result<void>> {
  const deadline: number = Date.now() + timeoutMs;
  const cancelled: Promise<Result<never>> = cancelledStart(signal);
  let hasSettled: boolean = false;
  let exit: ChildExit | undefined;
  void obs.exited.then((ended: ChildExit): void => {
    exit = ended;
  });
  for (;;) {
    // A loading OBS can leave a request unanswered. A cancel does not wait for that.
    const answer: Result<void> = await Promise.race([answers(instance.port, instance.password), cancelled]);
    if (signal?.aborted === true) {
      return err(startCancelled());
    }
    if (exit !== undefined) {
      const reason: string = exit.spawnError ?? `exit code ${String(exit.exitCode ?? exit.signal)}`;
      return err(startFailure(`the portable OBS closed before it was ready (${reason})`, { log: await newestLog(directory) }));
    }
    if (answer.kind === "succeeded") {
      if (hasSettled) {
        return answer;
      }
      hasSettled = true;
      await pause(settleMs, signal);
      continue;
    }
    if (Date.now() >= deadline) {
      const message: string = `the portable OBS did not load its scenes within ${timeoutMs} ms; it may be waiting on a dialog. Its log says how far it got`;
      return err(startFailure(message, { timeoutMs, cause: answer.error.message, log: await newestLog(directory) }));
    }
    await pause(START_POLL_MS, signal);
  }
}

/** Start the installed portable OBS hidden in the system tray and wait until it answers. */
export async function startPortableObs(host: PortableObsHost, options: StartOptions): Promise<Result<PortableObs>> {
  const unsupported: CappyError | undefined = unsupportedHost(host);
  if (unsupported !== undefined) {
    return err(unsupported);
  }
  const state: PortableObsState = await inspectPortableObs(host);
  if (state.kind !== "installed") {
    return err(portableMissing(state, host.release.version));
  }
  const owner: number | undefined = await portableObsInUse(host, { endAbandoned: true });
  if (owner !== undefined) {
    return err(
      cappyError("OBS_ALREADY_RECORDING", `another Cappy command (process ${owner}) is using the portable OBS`, OPERATION, {
        details: { ownerPid: owner },
        retryable: true,
      }),
    );
  }

  const { directory }: { readonly directory: string } = state;
  const claim: Instance = {
    ownerPid: process.pid,
    port: await freePort(),
    password: randomBytes(24).toString("hex"),
    startedAt: new Date().toISOString(),
  };
  let obs: ManagedProcess | undefined;
  const stopWithin = async (graceMs: number): Promise<void> => {
    if (obs?.pid !== undefined && obs.running) {
      const asked: boolean = await endProcess(obs.pid, false);
      await obs.stop(asked ? graceMs : 0);
    }
    await rm(instanceFile(host), { force: true });
  };
  const stopUnready = (): Promise<void> => stopWithin(UNREADY_STOP_GRACE_MS);
  try {
    // Creating the file claims the portable OBS, so a second command that got this far fails here.
    await writeFile(instanceFile(host), JSON.stringify(claim), { flag: "wx" });
  } catch (cause) {
    const message: string = hasCode(cause, "EEXIST")
      ? "another Cappy command just started the portable OBS"
      : `cannot write to ${host.home}: ${String(cause)}`;
    return err(
      cappyError(hasCode(cause, "EEXIST") ? "OBS_ALREADY_RECORDING" : "OBS_START_FAILED", message, OPERATION, { retryable: true }),
    );
  }
  try {
    await writeSettings(host, directory, claim);
    if (options.signal?.aborted === true) {
      await stopUnready();
      return err(startCancelled());
    }
    const executable: string = path.join(directory, OBS_EXECUTABLE);
    // OBS finds its data relative to its own folder.
    obs = ManagedProcess.start(executable, START_ARGUMENTS, { cwd: path.dirname(executable), env: options.env });
    if (obs.pid !== undefined) {
      await writeFile(instanceFile(host), JSON.stringify({ ...claim, obsPid: obs.pid }));
    }
    const ready: Result<void> = await waitUntilReady(
      obs,
      claim,
      directory,
      options.startTimeoutMs ?? START_TIMEOUT_MS,
      options.settleMs ?? SETTLE_MS,
      options.signal,
    );
    if (ready.kind === "failed") {
      await stopUnready();
      return ready;
    }
    return ok({
      url: localUrl(claim.port),
      password: claim.password,
      recordings: recordingsFolder(host),
      stop: (): Promise<void> => stopWithin(STOP_GRACE_MS),
    });
  } catch (cause) {
    await stopUnready();
    return err(
      startFailure(`the portable OBS could not be started: ${cause instanceof Error ? cause.message : String(cause)}`, { directory }),
    );
  }
}
