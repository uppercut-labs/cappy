import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeObsServer, type FakeObsOptions } from "@uppercut-labs/cappy-fixture-fake-obs";
import { ALLOWED_OBS_REQUESTS, ObsRecorder, type PortableObs, verifyMaster } from "@uppercut-labs/cappy-internal-obs";

let dir: string;
let obs: FakeObsServer | undefined;
const recorders: ObsRecorder[] = [];
const writers: ChildProcess[] = [];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "cappy-obs-")));
});

afterEach(async () => {
  await Promise.all(recorders.splice(0).map((recorder) => recorder.close()));
  await obs?.close();
  obs = undefined;
  for (const child of writers.splice(0).filter(({ exitCode }) => exitCode === null)) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  await rm(dir, { recursive: true, force: true });
});

async function connect(options: FakeObsOptions = {}, config: { passwordEnv?: string } = {}, env: NodeJS.ProcessEnv = {}) {
  obs = await FakeObsServer.start({ recordDirectory: dir, scenes: ["Gameplay", "Capture"], ...options });
  const result = await ObsRecorder.connect({ url: obs.url, ...config }, { env, timeoutMs: 1_000 });
  if (result.kind === "succeeded") {
    recorders.push(result.value);
  }
  return result;
}

async function recorder(options: FakeObsOptions = {}): Promise<ObsRecorder> {
  const result = await connect(options);
  if (result.kind === "failed") throw new Error(result.error.message);
  return result.value;
}

describe("connection and authentication", () => {
  it("authenticates with the password from the configured environment variable", async () => {
    const result = await connect({ password: "pw-123" }, { passwordEnv: "OBS_PW" }, { OBS_PW: "pw-123" });
    expect(result.kind).toBe("succeeded");
    if (result.kind === "failed") return;
    expect(result.value.obsVersion).toBe("31.0.0");
  });

  it("fails authentication cleanly and never echoes the password", async () => {
    const wrong = await connect({ password: "pw-123" }, { passwordEnv: "OBS_PW" }, { OBS_PW: "not-it" });
    expect(wrong.kind === "failed" && wrong.error.code).toBe("OBS_AUTH_FAILED");
    expect(JSON.stringify(wrong)).not.toContain("not-it");
    await obs?.close();
    const missing = await connect({ password: "pw-123" });
    expect(missing.kind === "failed" && missing.error.code).toBe("OBS_AUTH_FAILED");
  });

  it("reports an unreachable OBS", async () => {
    const result = await ObsRecorder.connect({ url: "ws://127.0.0.1:1" }, { env: {}, timeoutMs: 300 });
    expect(result.kind === "failed" && result.error.code).toBe("OBS_UNREACHABLE");
  });
});

describe("preparation", () => {
  it("fails when the configured scene does not exist", async () => {
    const rec = await recorder();
    const result = await rec.prepare("Missing", { switchScene: false, timeoutMs: 500 });
    expect(result.kind === "failed" && result.error).toMatchObject({
      code: "OBS_SCENE_MISSING",
      details: { available: ["Gameplay", "Capture"] },
    });
  });

  it("refuses to take over a recording it did not start", async () => {
    const rec = await recorder();
    if (obs !== undefined) obs.recording = true;
    const result = await rec.prepare("Capture", { switchScene: false, timeoutMs: 500 });
    expect(result.kind === "failed" && result.error.code).toBe("OBS_ALREADY_RECORDING");
  });

  it("switches scenes only when explicitly enabled", async () => {
    const rec = await recorder();
    await rec.prepare("Capture", { switchScene: false, timeoutMs: 500 });
    expect(obs?.currentScene).toBe("Gameplay");
    await rec.prepare("Capture", { switchScene: true, timeoutMs: 500 });
    expect(obs?.currentScene).toBe("Capture");
  });
});

describe("recording", () => {
  it("confirms start and stop through OBS state and returns a verified master", async () => {
    const rec = await recorder({ masterBytes: Buffer.from("x".repeat(4096)) });
    const started = await rec.start(1_000);
    expect(started.kind).toBe("succeeded");
    if (started.kind === "failed") return;
    expect(rec.recording).toBe(true);
    const stopped = await rec.stop(1_000);
    expect(stopped.kind).toBe("succeeded");
    if (stopped.kind === "failed") return;
    expect(rec.recording).toBe(false);
    const master = await verifyMaster(stopped.value, started.value.requestedAt, { settleMs: 20 });
    expect(master).toEqual({ kind: "succeeded", value: { path: stopped.value, bytes: 4096 } });
  });

  it("does not treat an accepted StartRecord as success until OBS reports the output active", async () => {
    const rec = await recorder({ recording: { neverActivates: true } });
    const started = await rec.start(300);
    expect(started.kind === "failed" && started.error.code).toBe("OBS_START_FAILED");
  });

  it("does not treat an accepted StopRecord as success until OBS reports the output inactive", async () => {
    const rec = await recorder({ recording: { neverStops: true } });
    await rec.start(500);
    const stopped = await rec.stop(300);
    expect(stopped.kind === "failed" && stopped.error.code).toBe("OBS_STOP_FAILED");
  });

  it("reports OBS refusing to start or stop", async () => {
    const refusesStart = await recorder({ failRequests: { StartRecord: { code: 500, comment: "OutputRunning" } } });
    expect(await refusesStart.start(300)).toMatchObject({ kind: "failed", error: { code: "OBS_START_FAILED" } });
    await obs?.close();
    const refusesStop = await recorder({ failRequests: { StopRecord: { code: 501, comment: "OutputNotRunning" } } });
    await refusesStop.start(300);
    expect(await refusesStop.stop(300)).toMatchObject({ kind: "failed", error: { code: "OBS_STOP_FAILED" } });
  });

  it("times out when OBS never answers", async () => {
    const rec = await recorder({ failRequests: { StartRecord: "hang" } });
    const started = await rec.start(200);
    expect(started.kind === "failed" && started.error.code).toBe("OBS_START_FAILED");
  });

  it("fails when OBS disconnects mid-recording", async () => {
    const rec = await recorder({ recording: { disconnectOn: "StopRecord" } });
    await rec.start(500);
    const stopped = await rec.stop(500);
    expect(stopped.kind).toBe("failed");
    expect((await rec.disconnected).code).toBe("OBS_UNREACHABLE");
  });

  it("never sends requests outside the allowlist", async () => {
    const rec = await recorder();
    await rec.prepare("Capture", { switchScene: true, timeoutMs: 500 });
    await rec.start(500);
    await rec.stop(500);
    const sent = new Set(obs?.requests.map((request) => request.requestType));
    expect([...sent].every((type) => ALLOWED_OBS_REQUESTS.has(type))).toBe(true);
    expect([...ALLOWED_OBS_REQUESTS].some((type) => /Create|Remove|Delete|Set(?!CurrentProgramScene)/.test(type))).toBe(false);
  });
});

describe("aborting a recording", () => {
  /** A recorder that owns its OBS, as with the portable one. */
  async function portableRecorder(options: FakeObsOptions = {}): Promise<ObsRecorder> {
    obs = await FakeObsServer.start({ recordDirectory: dir, ...options });
    const portable: PortableObs = { url: obs.url, password: "", recordings: dir, stop: () => Promise.resolve() };
    const result = await ObsRecorder.connect({ url: "" }, { env: {}, timeoutMs: 1_000, portable });
    if (result.kind === "failed") throw new Error(result.error.message);
    recorders.push(result.value);
    return result.value;
  }

  it("says where the portable OBS left the recording once it has stopped", async () => {
    const rec = await portableRecorder();
    expect(await rec.abort(500)).toEqual({ kind: "nothing" });
    await rec.start(500);
    const left = await rec.abort(500);
    expect(left).toMatchObject({ kind: "stopped", path: obs?.outputs[0], requestedAt: expect.any(Date) });
    expect(rec.recording).toBe(false);
    expect(await rec.abort(500)).toEqual({ kind: "nothing" });
  });

  it("takes a stop that OBS met late for a stop", async () => {
    const rec = await portableRecorder({ recording: { neverStops: true } });
    await rec.start(500);
    expect((await rec.stop(200)).kind).toBe("failed");
    // OBS ends the output now, and refuses to stop it a second time.
    if (obs !== undefined) obs.recording = false;
    expect(await rec.abort(500)).toMatchObject({ kind: "stopped", path: obs?.outputs[0] });
  });

  it("names the file when OBS never confirms, also when OBS does not say which one it is", async () => {
    const confirmsNothing = await portableRecorder({ recording: { neverStops: true } });
    await confirmsNothing.start(500);
    expect(await confirmsNothing.abort(200)).toEqual({ kind: "unconfirmed", path: obs?.outputs[0] });
    await obs?.close();
    await rm(obs?.outputs[0] ?? "");

    const old: string = path.join(dir, "an older recording.mkv");
    await writeFile(old, "old");
    await utimes(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const silent = await portableRecorder({ failRequests: { StopRecord: "hang" } });
    await silent.start(500);
    expect(await silent.abort(200)).toEqual({ kind: "unconfirmed", path: undefined });
    const partial: string = path.join(dir, "partial.mkv");
    await writeFile(partial, "partial");
    expect(await silent.abort(200)).toEqual({ kind: "unconfirmed", path: partial });
  });

  it("stops a recording in the user's own OBS and leaves the file to them", async () => {
    const rec = await recorder();
    await rec.start(500);
    expect(await rec.abort(500)).toEqual({ kind: "nothing" });
    expect(obs?.recording).toBe(false);
    expect(await readdir(dir)).toHaveLength(1);
  });
});

describe("master verification", () => {
  const since = new Date(Date.now() - 1_000);

  it("rejects a missing, empty, relative, or stale master", async () => {
    expect(await verifyMaster(path.join(dir, "absent.mkv"), since)).toMatchObject({ kind: "failed", error: { code: "MASTER_MISSING" } });
    const empty = path.join(dir, "empty.mkv");
    await writeFile(empty, "");
    expect(await verifyMaster(empty, since)).toMatchObject({ kind: "failed", error: { code: "MASTER_INVALID" } });
    expect(await verifyMaster("relative.mkv", since)).toMatchObject({ kind: "failed", error: { code: "MASTER_INVALID" } });
    const stale = path.join(dir, "stale.mkv");
    await writeFile(stale, "old recording");
    const old = new Date(Date.now() - 60_000);
    await utimes(stale, old, old);
    expect(await verifyMaster(stale, since)).toMatchObject({ kind: "failed", error: { code: "MASTER_INVALID" } });
  });

  /** Another process that has the recording open, as OBS does, and goes on writing for `writesMs` before it closes it. */
  async function writer(file: string, writesMs: number): Promise<void> {
    const program: string = `
      const fs = require("node:fs");
      const file = fs.openSync(${JSON.stringify(file)}, "w");
      const write = () => fs.writeSync(file, Buffer.alloc(1024));
      write();
      process.stdout.write("writing");
      const timer = setInterval(write, 20);
      setTimeout(() => { clearInterval(timer); fs.writeSync(file, "index"); fs.closeSync(file); }, ${writesMs});`;
    const child: ChildProcess = spawn(process.execPath, ["-e", program], { stdio: ["ignore", "pipe", "inherit"] });
    writers.push(child);
    if (child.stdout !== null) await once(child.stdout, "data");
  }

  /** OBS says that a lossless recording has stopped, and only then writes the end of the file and closes it. */
  it("waits for a recording that OBS still writes, and measures the whole file", async () => {
    const recording = path.join(dir, "lossless.avi");
    await writer(recording, 700);
    const verified = await verifyMaster(recording, since);
    expect(verified).toEqual({ kind: "succeeded", value: { path: recording, bytes: (await stat(recording)).size } });
    expect((await readFile(recording)).subarray(-5).toString()).toBe("index");
  });

  it("gives up on a recording that never stops growing", async () => {
    const recording = path.join(dir, "endless.avi");
    await writer(recording, 60_000);
    expect(await verifyMaster(recording, since, { timeoutMs: 600 })).toMatchObject({
      kind: "failed",
      error: { code: "MASTER_INVALID", message: "the recording is still being written" },
    });
  });

  /** On Windows, a writer that pauses has not finished. Elsewhere nothing tells the two apart. */
  it.runIf(process.platform === "win32")("does not take a pause in the writing for its end", async () => {
    const recording = path.join(dir, "paused.avi");
    const program: string = `
      const fs = require("node:fs");
      const file = fs.openSync(${JSON.stringify(recording)}, "w");
      fs.writeSync(file, "frames");
      process.stdout.write("writing");
      setTimeout(() => { fs.writeSync(file, " and index"); fs.closeSync(file); }, 1_200);`;
    const child: ChildProcess = spawn(process.execPath, ["-e", program], { stdio: ["ignore", "pipe", "inherit"] });
    writers.push(child);
    if (child.stdout !== null) await once(child.stdout, "data");
    expect(await verifyMaster(recording, since)).toEqual({ kind: "succeeded", value: { path: recording, bytes: 16 } });
  });

  it("accepts a finished recording that another program has open", async () => {
    const recording = path.join(dir, "watched.mkv");
    await writeFile(recording, "whole");
    const reader = await open(recording);
    try {
      expect(await verifyMaster(recording, since, { timeoutMs: 500 })).toMatchObject({ kind: "succeeded", value: { bytes: 5 } });
    } finally {
      await reader.close();
    }
  });

  it("reports a stop that produced no file", async () => {
    const rec = await recorder({ recording: { noOutputFile: true } });
    const started = await rec.start(500);
    const stopped = await rec.stop(500);
    if (started.kind === "failed" || stopped.kind === "failed") throw new Error("recording failed");
    expect(await verifyMaster(stopped.value, started.value.requestedAt)).toMatchObject({
      kind: "failed",
      error: { code: "MASTER_MISSING" },
    });
    expect(await readdir(dir)).toEqual([]);
  });
});
