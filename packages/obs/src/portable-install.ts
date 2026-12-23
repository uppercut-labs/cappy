import { createHash, type Hash } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type CappyError, type Result, type RunResult, cappyError, err, ok, runProcess } from "@uppercut-labs/cappy-internal-core";

/*
 * Cappy's own portable OBS (ADR-036): one pinned official release, unpacked
 * whole into Cappy's folder after its SHA-256 is checked. Only
 * `cappy obs install` downloads it.
 */

export type ObsRelease = {
  readonly version: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
};

/**
 * The pinned release. The OBS project publishes the SHA-256 of every download
 * under "Checksums" in the release notes:
 * https://github.com/obsproject/obs-studio/releases/tag/33.0.3
 */
export const PORTABLE_OBS_RELEASE: ObsRelease = {
  version: "33.0.3",
  url: "https://github.com/obsproject/obs-studio/releases/download/33.0.3/OBS-Studio-33.0.3-Windows-x64.zip",
  bytes: 235_774_237,
  sha256: "18a68c325adbda6f6082d5281021a8d1e35a6432842800618e8690b71925c107",
};

/** Overrides the folder that holds Cappy's portable OBS. */
export const PORTABLE_OBS_HOME_ENV = "CAPPY_OBS_HOME" as const;

export const OBS_EXECUTABLE: string = "bin/64bit/obs64.exe";

/**
 * Files a capture cannot do without. When a core module is missing, such as
 * obs-browser, OBS stops loading all of them, WebSocket included, and waits
 * on a dialog.
 */
const REQUIRED_FILES: readonly string[] = [
  OBS_EXECUTABLE,
  "core/obs-browser/obs-browser.dll",
  "core/obs-ffmpeg/obs-ffmpeg.dll",
  "core/obs-websocket/obs-websocket.dll",
  "core/obs-x264/obs-x264.dll",
  "core/win-capture/win-capture.dll",
  "core/win-wasapi/win-wasapi.dll",
  "data/libobs/default.effect",
];

const OPERATION: string = "obs.install";
/** A download with no new data for this long has failed. */
const DOWNLOAD_IDLE_MS: number = 60_000;
const UNPACK_TIMEOUT_MS: number = 600_000;
/** Virus scanners can hold freshly unpacked files open for a moment. */
const RENAME_ATTEMPTS: number = 20;
const RENAME_RETRY_MS: number = 500;

/** The host and folder a portable OBS runs in. */
export type PortableObsHost = {
  /** Cappy's portable OBS folder, from `portableObsHome`. */
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly release: ObsRelease;
};

export type PortableObsState =
  | { readonly kind: "installed"; readonly directory: string }
  | { readonly kind: "incomplete"; readonly directory: string; readonly missing: readonly string[] }
  | { readonly kind: "missing"; readonly directory: string };

export type PortableInstallReport = {
  readonly version: string;
  readonly directory: string;
  /** False when this version was already installed. */
  readonly changed: boolean;
};

/** Unpack a zip into an existing, empty directory. */
export type Unpack = (zip: string, directory: string) => Promise<RunResult>;

export type InstallOptions = {
  readonly unpack?: Unpack;
  progress(text: string): void;
};

/** Where Cappy keeps its portable OBS: `CAPPY_OBS_HOME`, or `.cappy-obs` in the user's home directory. */
export function portableObsHome(env: NodeJS.ProcessEnv): string {
  const configured: string | undefined = env[PORTABLE_OBS_HOME_ENV];
  return configured === undefined || configured === "" ? path.join(homedir(), ".cappy-obs") : path.resolve(configured);
}

export function portableObsHost(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PortableObsHost {
  return { home: portableObsHome(env), platform, arch, release: PORTABLE_OBS_RELEASE };
}

/** The error for a host the portable OBS does not run on. */
export function unsupportedHost(host: PortableObsHost): CappyError | undefined {
  return host.platform === "win32" && host.arch === "x64"
    ? undefined
    : cappyError("CONFIG_INVALID", `obs.portable needs Windows on x64; this host is ${host.platform} ${host.arch}`, OPERATION, {
        details: { platform: host.platform, arch: host.arch },
        retryable: false,
      });
}

async function isFile(file: string): Promise<boolean> {
  return stat(file).then(
    (stats: Stats): boolean => stats.isFile(),
    (): boolean => false,
  );
}

async function missingFiles(directory: string): Promise<readonly string[]> {
  const present: readonly boolean[] = await Promise.all(
    REQUIRED_FILES.map((file: string): Promise<boolean> => isFile(path.join(directory, file))),
  );
  return REQUIRED_FILES.filter((_file: string, index: number): boolean => present[index] !== true);
}

/** What is installed for the pinned release. Reads only. */
export async function inspectPortableObs(host: PortableObsHost): Promise<PortableObsState> {
  const directory: string = path.join(host.home, host.release.version);
  const exists: boolean = await stat(directory).then(
    (stats: Stats): boolean => stats.isDirectory(),
    (): boolean => false,
  );
  if (!exists) {
    return { kind: "missing", directory };
  }
  const missing: readonly string[] = await missingFiles(directory);
  return missing.length === 0 ? { kind: "installed", directory } : { kind: "incomplete", directory, missing };
}

/** The error for a capture or check that needs the portable OBS before it is ready. */
export function portableMissing(state: PortableObsState, version: string): CappyError {
  const reason: string = state.kind === "incomplete" ? `is missing files (${state.missing.join(", ")})` : "is not installed";
  return cappyError("OBS_PORTABLE_MISSING", `Cappy's portable OBS ${version} ${reason}; run cappy obs install`, "obs.portable", {
    details: { version, directory: state.directory, ...(state.kind === "incomplete" ? { missing: state.missing } : {}) },
    retryable: false,
  });
}

function installFailure(message: string, details?: Record<string, unknown>): CappyError {
  return cappyError("TOOL_FAILED", message, OPERATION, details === undefined ? {} : { details });
}

/** The size and SHA-256 of what a download wrote. */
type Downloaded = { readonly bytes: number; readonly sha256: string };

async function writeResponse(
  body: ReadableStream<Uint8Array>,
  file: FileHandle,
  release: ObsRelease,
  options: InstallOptions,
  received: () => unknown,
): Promise<Downloaded> {
  const hash: Hash = createHash("sha256");
  let bytes: number = 0;
  let reported: number = 0;
  for await (const chunk of body) {
    received();
    bytes += chunk.length;
    if (bytes > release.bytes) {
      break;
    }
    hash.update(chunk);
    await file.writeFile(chunk);
    const tenths: number = Math.floor((bytes / release.bytes) * 10);
    if (tenths > reported) {
      reported = tenths;
      options.progress(`Downloaded ${tenths * 10}% of OBS ${release.version}\n`);
    }
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Download the release and accept it only at its published size and SHA-256. */
async function download(release: ObsRelease, target: string, options: InstallOptions): Promise<Result<void>> {
  const controller: AbortController = new AbortController();
  const idle: NodeJS.Timeout = setTimeout((): void => controller.abort(), DOWNLOAD_IDLE_MS);
  let file: FileHandle | undefined;
  try {
    const response: Response = await fetch(release.url, { signal: controller.signal });
    if (!response.ok || response.body === null) {
      return err(installFailure(`the OBS download answered HTTP ${response.status}`, { url: release.url, status: response.status }));
    }
    file = await open(target, "wx");
    const written: Downloaded = await writeResponse(response.body, file, release, options, (): NodeJS.Timeout => idle.refresh());
    if (written.bytes !== release.bytes || written.sha256 !== release.sha256) {
      return err(
        installFailure("the OBS download does not match its published checksum; nothing was installed", {
          url: release.url,
          expected: { bytes: release.bytes, sha256: release.sha256 },
          received: written,
        }),
      );
    }
    return ok(undefined);
  } catch (cause) {
    const reason: string = controller.signal.aborted ? `no data for ${DOWNLOAD_IDLE_MS / 1000} s` : String(cause);
    return err(installFailure(`the OBS download failed: ${reason}`, { url: release.url }));
  } finally {
    clearTimeout(idle);
    await file?.close();
  }
}

/** Unpack with the tar that Windows ships, which reads zip files. Relative names keep any home directory safe to pass. */
function unpackWithWindowsTar(zip: string, directory: string): Promise<RunResult> {
  const tar: string = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");
  return runProcess(tar, ["-xf", path.relative(directory, zip)], { cwd: directory, timeoutMs: UNPACK_TIMEOUT_MS });
}

async function renameWithRetries(from: string, to: string): Promise<void> {
  for (let attempt: number = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (cause) {
      const code: unknown = cause instanceof Error && "code" in cause ? cause.code : undefined;
      if (attempt >= RENAME_ATTEMPTS || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
        throw cause;
      }
      await new Promise<void>((resolve: () => void): NodeJS.Timeout => setTimeout(resolve, RENAME_RETRY_MS));
    }
  }
}

async function unpackAndPlace(
  host: PortableObsHost,
  state: PortableObsState,
  staging: string,
  zip: string,
  unpack: Unpack,
): Promise<Result<void>> {
  const staged: string = path.join(staging, "obs");
  await mkdir(staged);
  const unpacked: RunResult = await unpack(zip, staged);
  if (unpacked.exitCode !== 0) {
    const reason: string = unpacked.spawnError ?? (unpacked.timedOut ? "it timed out" : unpacked.stderr.slice(-1000));
    return err(installFailure(`the OBS release could not be unpacked: ${reason}`));
  }
  const missing: readonly string[] = await missingFiles(staged);
  if (missing.length > 0) {
    return err(installFailure(`the unpacked OBS release is missing ${missing.join(", ")}`, { missing }));
  }
  // Keeps OBS's settings in this folder however it is started, away from the user's own OBS.
  await writeFile(path.join(staged, "portable_mode.txt"), "");
  if (state.kind === "incomplete") {
    // A repair keeps the profile, which the user may have edited.
    const config: string = path.join(state.directory, "config");
    if (
      await stat(config).then(
        (): boolean => true,
        (): boolean => false,
      )
    ) {
      await renameWithRetries(config, path.join(staged, "config"));
    }
    await rm(state.directory, { recursive: true, force: true, maxRetries: 5 });
  }
  await renameWithRetries(staged, state.directory);
  return ok(undefined);
}

/**
 * Download, verify, and unpack the pinned release into Cappy's folder.
 * Repeating it does nothing. An install that fails leaves nothing behind.
 */
export async function installPortableObs(host: PortableObsHost, options: InstallOptions): Promise<Result<PortableInstallReport>> {
  const unsupported: CappyError | undefined = unsupportedHost(host);
  if (unsupported !== undefined) {
    return err(unsupported);
  }
  const { release }: PortableObsHost = host;
  const state: PortableObsState = await inspectPortableObs(host);
  if (state.kind === "installed") {
    return ok({ version: release.version, directory: state.directory, changed: false });
  }
  let staging: string | undefined;
  try {
    await mkdir(host.home, { recursive: true });
    staging = await mkdtemp(path.join(host.home, ".install-"));
    const zip: string = path.join(staging, "obs.zip");
    options.progress(`Downloading OBS ${release.version} (${Math.round(release.bytes / 1_000_000)} MB) from ${release.url}\n`);
    const downloaded: Result<void> = await download(release, zip, options);
    if (downloaded.kind === "failed") {
      return downloaded;
    }
    options.progress("The checksum matches. Unpacking.\n");
    const placed: Result<void> = await unpackAndPlace(host, state, staging, zip, options.unpack ?? unpackWithWindowsTar);
    return placed.kind === "succeeded" ? ok({ version: release.version, directory: state.directory, changed: true }) : placed;
  } catch (cause) {
    return err(
      installFailure(`the portable OBS could not be installed in ${host.home}: ${cause instanceof Error ? cause.message : String(cause)}`),
    );
  } finally {
    if (staging !== undefined) {
      await rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch((): void => undefined);
    }
  }
}
