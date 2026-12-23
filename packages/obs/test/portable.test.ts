import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Result } from "@uppercut-labs/cappy-internal-core";
import {
  ObsRecorder,
  PORTABLE_OBS_RELEASE,
  type PortableObs,
  type PortableObsHost,
  inspectPortableObs,
  installPortableObs,
  portableObsHome,
  portableObsInUse,
  startPortableObs,
} from "@uppercut-labs/cappy-internal-obs";
import { type Download, RELEASE_FILES, hostOf, installOptions, releaseOf, serve, writeFakeObsProgram, zipOf } from "./portable-support.js";

let home: string;
let download: Download | undefined;

beforeEach(async () => {
  home = path.join(await realpath(await mkdtemp(path.join(tmpdir(), "cappy portable "))), "obs home");
});

afterEach(async () => {
  download?.server.close();
  download = undefined;
  await rm(path.dirname(home), { recursive: true, force: true, maxRetries: 5 });
});

/** Serve a zip of the files and describe it as the release to install. */
async function offer(files: Readonly<Record<string, string>> = RELEASE_FILES): Promise<PortableObsHost> {
  const body: Buffer = zipOf(files);
  download = await serve(body);
  return hostOf(home, releaseOf(body, download.url));
}

function listHome(): Promise<string[]> {
  return readdir(home).catch(() => []);
}

describe("installing the portable OBS", () => {
  it("pins one official release over HTTPS", () => {
    expect(PORTABLE_OBS_RELEASE.url).toBe(
      `https://github.com/obsproject/obs-studio/releases/download/${PORTABLE_OBS_RELEASE.version}/OBS-Studio-${PORTABLE_OBS_RELEASE.version}-Windows-x64.zip`,
    );
    expect(PORTABLE_OBS_RELEASE.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("downloads, verifies, and unpacks the release once", async () => {
    const host: PortableObsHost = await offer();
    expect((await inspectPortableObs(host)).kind).toBe("missing");
    const progress: string[] = [];
    const directory: string = path.join(home, "1.2.3");
    expect(
      await installPortableObs(
        host,
        installOptions((text) => progress.push(text)),
      ),
    ).toEqual({ kind: "succeeded", value: { version: "1.2.3", directory, changed: true } });
    expect(await readFile(path.join(directory, "bin/64bit/obs64.exe"), "utf8")).toBe("obs");
    expect((await stat(path.join(directory, "portable_mode.txt"))).isFile()).toBe(true);
    expect(await inspectPortableObs(host)).toEqual({ kind: "installed", directory });
    expect(await listHome()).toEqual(["1.2.3"]);
    expect(progress.join("")).toContain("Downloaded 100%");

    expect(await installPortableObs(host, installOptions())).toMatchObject({ kind: "succeeded", value: { changed: false } });
    expect(download?.hits).toBe(1);
  });

  it("installs nothing when the download does not match the pinned checksum", async () => {
    const host: PortableObsHost = await offer();
    const tampered: Buffer = zipOf({ ...RELEASE_FILES, "bin/64bit/obs64.exe": "bad" });
    expect(tampered.length).toBe(host.release.bytes);
    download?.server.close();
    download = await serve(tampered);
    let unpacked: boolean = false;
    const result = await installPortableObs(
      { ...host, release: { ...host.release, url: download.url } },
      {
        progress: () => undefined,
        unpack: () => {
          unpacked = true;
          return Promise.reject(new Error("must not run"));
        },
      },
    );
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "TOOL_FAILED", message: expect.stringContaining("published checksum") },
    });
    expect(unpacked).toBe(false);
    expect(await listHome()).toEqual([]);
  });

  it("stops at a download larger or smaller than the release", async () => {
    const host: PortableObsHost = await offer();
    for (const bytes of [host.release.bytes - 1, host.release.bytes + 1]) {
      const result = await installPortableObs({ ...host, release: { ...host.release, bytes } }, installOptions());
      expect(result).toMatchObject({ kind: "failed", error: { code: "TOOL_FAILED" } });
    }
    expect(await listHome()).toEqual([]);
  });

  it("reports an HTTP error, an unreachable server, and a release that lacks a core module", async () => {
    const host: PortableObsHost = await offer(
      Object.fromEntries(Object.entries(RELEASE_FILES).filter(([name]) => !name.includes("obs-browser"))),
    );
    expect(await installPortableObs(host, installOptions())).toMatchObject({
      kind: "failed",
      error: { details: { missing: ["core/obs-browser/obs-browser.dll"] } },
    });
    const refused: PortableObsHost = { ...host, release: { ...host.release, url: "http://127.0.0.1:1/obs.zip" } };
    expect(await installPortableObs(refused, installOptions())).toMatchObject({ kind: "failed", error: { code: "TOOL_FAILED" } });
    download?.server.close();
    download = await serve(Buffer.from("gone"), 404);
    const gone: PortableObsHost = { ...host, release: { ...host.release, url: download.url } };
    expect(await installPortableObs(gone, installOptions())).toMatchObject({ kind: "failed", error: { details: { status: 404 } } });
    expect(await listHome()).toEqual([]);
  });

  it("repairs an install that lost a file and keeps its settings", async () => {
    const host: PortableObsHost = await offer();
    await installPortableObs(host, installOptions());
    const directory: string = path.join(home, "1.2.3");
    await mkdir(path.join(directory, "config"));
    await writeFile(path.join(directory, "config/kept.ini"), "mine");
    await rm(path.join(directory, "core/obs-browser"), { recursive: true });
    expect(await inspectPortableObs(host)).toEqual({ kind: "incomplete", directory, missing: ["core/obs-browser/obs-browser.dll"] });
    expect(await installPortableObs(host, installOptions())).toMatchObject({ kind: "succeeded", value: { changed: true } });
    expect((await inspectPortableObs(host)).kind).toBe("installed");
    expect(await readFile(path.join(directory, "config/kept.ini"), "utf8")).toBe("mine");
  });

  it("runs on Windows x64 only", async () => {
    const host: PortableObsHost = { ...(await offer()), platform: "darwin" };
    expect(await installPortableObs(host, installOptions())).toMatchObject({ kind: "failed", error: { code: "CONFIG_INVALID" } });
    expect(await startPortableObs(host, { env: {} })).toMatchObject({ kind: "failed", error: { code: "CONFIG_INVALID" } });
    expect(download?.hits).toBe(0);
  });

  it("lives in the user's home directory unless CAPPY_OBS_HOME names another folder", () => {
    expect(portableObsHome({})).toBe(path.join(homedir(), ".cappy-obs"));
    expect(portableObsHome({ CAPPY_OBS_HOME: home })).toBe(home);
  });
});

it("asks for cappy obs install when a capture needs the portable OBS and it is not there", async () => {
  expect(await startPortableObs(await offer(), { env: {} })).toMatchObject({
    kind: "failed",
    error: { code: "OBS_PORTABLE_MISSING", message: expect.stringContaining("cappy obs install") },
  });
});

// The stand-in for obs64.exe is a script, which Windows cannot run under that name.
describe.skipIf(process.platform === "win32")("running the portable OBS", () => {
  let host: PortableObsHost;
  let settings: string;
  const running: PortableObs[] = [];

  // A test that fails half-way must not leave its OBS behind.
  afterEach(async () => {
    await Promise.all(running.splice(0).map((portable: PortableObs): Promise<void> => portable.stop()));
  });

  async function installed(behavior: "serves" | "silent" | "exits"): Promise<void> {
    host = await offer();
    await installPortableObs(host, installOptions());
    await writeFakeObsProgram(path.join(home, "1.2.3"), behavior);
    settings = path.join(home, "1.2.3/config/obs-studio");
  }

  async function launch(): Promise<{ args: string[]; sentinel: boolean }> {
    return JSON.parse(await readFile(path.join(home, "1.2.3/bin/64bit/launch.json"), "utf8")) as { args: string[]; sentinel: boolean };
  }

  function started(result: Result<PortableObs>): PortableObs {
    if (result.kind === "failed") throw new Error(`${result.error.message} ${JSON.stringify(result.error.details)}`);
    running.push(result.value);
    return result.value;
  }

  it("starts hidden with its own port and password, records, and stops", async () => {
    await installed("serves");
    const portable: PortableObs = started(await startPortableObs(host, { env: process.env, settleMs: 50 }));
    expect((await launch()).args).toEqual([
      "--portable",
      "--multi",
      "--minimize-to-tray",
      "--disable-updater",
      "--disable-shutdown-check",
      "--disable-missing-files-check",
    ]);
    const user: string = await readFile(path.join(settings, "user.ini"), "utf8");
    expect(user).toContain("FirstRun=true");
    expect(user).toContain("SysTrayWhenStarted=true");
    // Without a saved panel layout OBS activates its hidden window. Qt accepts this one: marker 0xff, version 0, no panels.
    const layout: string | undefined = /^\[BasicWindow\]\nDockState=(.+)$/m.exec(user)?.[1];
    expect(Buffer.from(layout ?? "", "base64").toString("hex")).toBe("000000ff00000000");
    // One empty scene, and no audio device keys: those would add desktop and microphone inputs.
    const collection = JSON.parse(await readFile(path.join(settings, "basic/scenes/Cappy.json"), "utf8")) as Record<string, unknown>;
    expect(collection).toMatchObject({
      name: "Cappy",
      current_scene: "Empty",
      scene_order: [{ name: "Empty" }],
      sources: [{ id: "scene", name: "Empty" }],
    });
    expect(Object.keys(collection).filter((key: string): boolean => /audio/i.test(key))).toEqual([]);
    expect(await readFile(path.join(settings, "basic/profiles/Cappy/basic.ini"), "utf8")).toContain(`FilePath=${home}/recordings\n`);
    expect(await portableObsInUse(host, { endAbandoned: false })).toBe(process.pid);

    // The address and password come from the portable OBS, never from the project's configuration.
    const connected = await ObsRecorder.connect(
      { url: "ws://127.0.0.1:1", passwordEnv: "NOT_SET" },
      { env: {}, timeoutMs: 1_000, portable },
    );
    if (connected.kind === "failed") throw new Error(connected.error.message);
    expect((await connected.value.prepare("Empty", { switchScene: false, timeoutMs: 1_000 })).kind).toBe("succeeded");
    expect((await connected.value.start(1_000)).kind).toBe("succeeded");
    const stopped = await connected.value.stop(1_000);
    expect(stopped.kind === "succeeded" && path.dirname(stopped.value)).toBe(path.join(home, "recordings"));
    await connected.value.close();
    expect(await portableObsInUse(host, { endAbandoned: false })).toBeUndefined();
    expect(await listHome()).toEqual(["1.2.3", "recordings"]);
  });

  it.each(["refuse", "hang"] as const)(
    "waits for an OBS that is still loading and changes nothing until it has settled (early reads: %s)",
    async (earlyReads) => {
      await installed("serves");
      // The scene list is there before a change is safe.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        FAKE_OBS_LOADING: JSON.stringify({ readsAfterMs: 600, untilMs: 1_200, earlyReads }),
      };
      const portable: PortableObs = started(await startPortableObs(host, { env, settleMs: 1_000 }));
      const connected = await ObsRecorder.connect({ url: "" }, { env: {}, timeoutMs: 1_000, portable });
      if (connected.kind === "failed") throw new Error(connected.error.message);
      const prepared = await connected.value.prepare("Capture", {
        switchScene: false,
        timeoutMs: 1_000,
        recorder: { kind: "obs", window: { title: "Demo", waitMs: 500 }, managed: true },
      });
      await connected.value.close();
      expect(prepared).toEqual({ kind: "succeeded", value: { scene: "Capture" } });
    },
  );

  it("keeps a changed profile, uses a new password each time, and clears the crash marker", async () => {
    await installed("serves");
    const first: PortableObs = started(await startPortableObs(host, { env: process.env, settleMs: 50 }));
    await first.stop();
    const profile: string = path.join(settings, "basic/profiles/Cappy/basic.ini");
    await writeFile(profile, (await readFile(profile, "utf8")).replace("FPSCommon=60", "FPSCommon=30"));
    const second: PortableObs = started(await startPortableObs(host, { env: process.env, settleMs: 50 }));
    await second.stop();
    expect(second.password).not.toBe(first.password);
    expect(await readFile(profile, "utf8")).toContain("FPSCommon=30");
    expect((await launch()).sentinel).toBe(false);
  });

  it("does not share a portable OBS that another command is using", async () => {
    await installed("serves");
    const portable: PortableObs = started(await startPortableObs(host, { env: process.env, settleMs: 50 }));
    expect(await startPortableObs(host, { env: process.env, settleMs: 50 })).toMatchObject({
      kind: "failed",
      error: { code: "OBS_ALREADY_RECORDING" },
    });
    await portable.stop();
  });

  it("ends one that a crashed command left running", async () => {
    await installed("serves");
    const abandoned: PortableObs = started(await startPortableObs(host, { env: process.env, settleMs: 50 }));
    const file: string = path.join(home, "instance.json");
    const instance = JSON.parse(await readFile(file, "utf8")) as { obsPid: number };
    await writeFile(file, JSON.stringify({ ...instance, ownerPid: 2 ** 22 + 12345 }));
    const next: PortableObs = started(await startPortableObs(host, { env: process.env, settleMs: 50 }));
    expect(next.url).not.toBe(abandoned.url);
    await abandoned.stop();
    expect(() => process.kill(instance.obsPid, 0)).toThrow();
    await next.stop();
  });

  it("gives up on an OBS that never answers, ends it, and names its log", async () => {
    await installed("silent");
    const result = await startPortableObs(host, { env: process.env, startTimeoutMs: 1_500, settleMs: 50 });
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "OBS_UNREACHABLE", details: { log: expect.stringContaining("2026-01-01 00-00-00.txt") } },
    });
    expect(await listHome()).toEqual(["1.2.3", "recordings"]);
  });

  it.each([
    ["loads", { FAKE_OBS_LOADING: JSON.stringify({ untilMs: 60_000 }) }, 1_000],
    ["settles", {}, 60_000],
  ])("ends one whose start is cancelled while it %s", async (_stage, loading, settleMs) => {
    await installed("serves");
    const controller: AbortController = new AbortController();
    const starting = startPortableObs(host, { env: { ...process.env, ...loading }, settleMs, signal: controller.signal });
    const file: string = path.join(home, "instance.json");
    const instance = async (): Promise<{ obsPid?: number }> =>
      JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as { obsPid?: number };
    await expect.poll(async () => (await instance()).obsPid).toBeGreaterThan(0);
    const obsPid: number = (await instance()).obsPid ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 800));
    controller.abort();
    expect(await starting).toMatchObject({ kind: "failed", error: { code: "OPERATION_CANCELLED" } });
    expect(() => process.kill(obsPid, 0)).toThrow();
    expect(await listHome()).toEqual(["1.2.3", "recordings"]);
  });

  /** Windows ends Cappy 5 seconds after its console window was closed, and a loading OBS does not hear that it should close. */
  it.each(["refuse", "hang"] as const)(
    "ends one that cannot hear it well within 5 seconds of a cancel (early reads: %s)",
    async (earlyReads) => {
      await installed("serves");
      const controller: AbortController = new AbortController();
      const loading: string = JSON.stringify({ untilMs: 60_000, earlyReads });
      const env: NodeJS.ProcessEnv = { ...process.env, FAKE_OBS_DEAF: "1", FAKE_OBS_LOADING: loading };
      const starting = startPortableObs(host, { env, signal: controller.signal });
      await expect.poll(async () => await launch().catch(() => undefined)).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 800));
      const cancelledAt: number = performance.now();
      controller.abort();
      expect(await starting).toMatchObject({ kind: "failed", error: { code: "OPERATION_CANCELLED" } });
      expect(performance.now() - cancelledAt).toBeLessThan(4_000);
      expect(await listHome()).toEqual(["1.2.3", "recordings"]);
    },
  );

  it("starts nothing once it has been cancelled", async () => {
    await installed("serves");
    expect(await startPortableObs(host, { env: process.env, signal: AbortSignal.abort() })).toMatchObject({
      kind: "failed",
      error: { code: "OPERATION_CANCELLED" },
    });
    await expect(launch()).rejects.toThrow();
    expect(await listHome()).toEqual(["1.2.3", "recordings"]);
  });

  it("reports an OBS that closes while it starts without waiting for the timeout", async () => {
    await installed("exits");
    const result = await startPortableObs(host, { env: process.env, settleMs: 50 });
    expect(result).toMatchObject({ kind: "failed", error: { code: "OBS_UNREACHABLE", message: expect.stringContaining("exit code 3") } });
  });
});
