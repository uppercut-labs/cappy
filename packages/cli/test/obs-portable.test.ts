import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@uppercut-labs/cappy-internal-core";
import type * as Obs from "@uppercut-labs/cappy-internal-obs";
import { RELEASE_FILES, writeFakeObsProgram } from "../../obs/test/portable-support.js";
import { type Harness, cancelWhen, configure, createHarness, disposeHarness, runCli } from "./support.js";

/*
 * Captures through the portable OBS, with a script that serves the fake OBS
 * in place of obs64.exe. Only Windows x64 is supported, so the host's
 * platform is replaced; Windows itself cannot run a script under that name.
 */
vi.mock("@uppercut-labs/cappy-internal-obs", async (original) => {
  const actual = await original<typeof Obs>();
  return {
    ...actual,
    portableObsHost: (env: NodeJS.ProcessEnv): Obs.PortableObsHost => actual.portableObsHost(env, "win32", "x64"),
    // The download is tested in the obs package. Here the files are already in place, as after a new install.
    installPortableObs: (host: Obs.PortableObsHost): ReturnType<typeof Obs.installPortableObs> =>
      Promise.resolve(ok({ version: host.release.version, directory: path.join(host.home, host.release.version), changed: isNewInstall })),
  };
});

let isNewInstall: boolean = true;

const GAME: string = "Demo Game (DEBUG):Engine:demo.exe";
const VERSION: string = "33.0.3";

let harness: Harness;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  harness = await createHarness("cappy-portable-");
  home = path.join(harness.project, "portable");
  env = { CAPPY_OBS_HOME: home, FAKE_OBS_WINDOWS: JSON.stringify([GAME]) };
  await configure(
    harness,
    {},
    {
      obs: { portable: true },
      presets: { trailer: { recorder: { kind: "obs", window: { title: "Demo Game" }, managed: true } } },
      defaultPreset: "trailer",
    },
  );
});

afterEach(async () => {
  await disposeHarness(harness);
});

async function install(behavior: "serves" | "exits"): Promise<void> {
  for (const [name, contents] of Object.entries(RELEASE_FILES)) {
    const file: string = path.join(home, VERSION, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  await writeFakeObsProgram(path.join(home, VERSION), behavior);
}

describe.skipIf(process.platform === "win32")("captures through the portable OBS", () => {
  it("records with it, stops it, and never contacts the user's OBS", async () => {
    await install("serves");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { env });
    expect(result["error"]).toBeUndefined();
    expect(code).toBe(0);
    expect(result["data"]).toMatchObject({ state: "succeeded", obs: { scene: "Cappy" } });
    expect(harness.obs.requests).toEqual([]);
    // The master moved into the capture, and nothing is left running.
    expect(await readdir(path.join(home, "recordings"))).toEqual([]);
    expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);

    const settings = JSON.parse(
      await readFile(path.join(home, VERSION, "config/obs-studio/plugin_config/obs-websocket/config.json"), "utf8"),
    ) as { server_password: string };
    const written: string[] = await Promise.all(
      [result["data"]["manifest"], result["data"]["log"]].map((file: string) =>
        readFile(path.join(harness.project, ".cappy", file), "utf8"),
      ),
    );
    expect([...written, JSON.stringify(result)].some((text: string) => text.includes(settings.server_password))).toBe(false);

    const doctor = await runCli(harness, ["doctor"], { env });
    expect(doctor.result["data"]["checks"]).toContainEqual(
      expect.objectContaining({ id: "obs", status: "pass", summary: expect.stringContaining("starts it for each capture") }),
    );
  });

  it("replaces an OBS that locks up on its first change, once", async () => {
    await install("serves");
    const launches = async (): Promise<number> => (await readFile(path.join(home, VERSION, "bin/64bit/launches"), "utf8")).length;
    const recovered = await runCli(harness, ["run", "boss_intro"], { env: { ...env, FAKE_OBS_LOCKUPS: "1" } });
    expect(recovered.result["error"]).toBeUndefined();
    expect(recovered.result["data"]["state"]).toBe("succeeded");
    expect(await launches()).toBe(2);

    const stuck = await runCli(harness, ["run", "boss_intro"], { env: { ...env, FAKE_OBS_LOCKUPS: "4" } });
    expect(stuck.result).toMatchObject({
      kind: "failed",
      error: { code: "OBS_UNREACHABLE", message: expect.stringContaining("again after Cappy restarted it") },
    });
    expect(await launches()).toBe(4);
    expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);
  }, 60_000);

  it("stops it when the capture fails", async () => {
    await install("serves");
    const { result } = await runCli(harness, ["run", "no_such_scenario"], { env });
    expect(result).toMatchObject({ kind: "failed", error: { code: "SCENARIO_NOT_FOUND" } });
    expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);
  });

  it("stops it when no game connects", async () => {
    await install("serves");
    const file: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
    config["game"] = { command: process.execPath, args: ["-e", "setInterval(() => undefined, 1000)"] };
    config["timeouts"]["connectMs"] = 300;
    await writeFile(file, JSON.stringify(config));
    for (const args of [
      ["run", "boss_intro"],
      ["record", "--capture"],
    ]) {
      const { code, result } = await runCli(harness, args, { env });
      expect(code).toBe(1);
      expect(result).toMatchObject({ kind: "failed", error: { code: "ADAPTER_CONNECT_TIMEOUT" } });
      expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);
    }
  });

  it.each([[["run", "boss_intro"]], [["record", "--capture"]]])("stops it when the workspace cannot hold a run lock: %j", async (args) => {
    await install("serves");
    expect((await runCli(harness, ["record", "--duration", "0.1"], { env })).code).toBe(0);
    // A file where the locks' folder belongs.
    await rm(path.join(harness.project, ".cappy/cache/running"), { recursive: true });
    await writeFile(path.join(harness.project, ".cappy/cache/running"), "");
    const { code } = await runCli(harness, args, { env });
    expect(code).toBe(70);
    expect((await readdir(home).catch((): string[] => [])).filter((name: string): boolean => name === "instance.json")).toEqual([]);
  });

  it("keeps what it recorded as the master of a capture that failed", async () => {
    await install("serves");
    const scenarios = [
      {
        id: "boss_intro",
        name: "Boss intro",
        events: [{ event: "BOSS_APPEAR", t: 300 }],
        fail: { code: "FELL", message: "the boss fell over" },
      },
    ];
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { env, sim: { timeScale: 1, scenarios } });
    expect(code).toBe(1);
    expect(result).toMatchObject({ error: { code: "ADAPTER_OPERATION_FAILED" }, warnings: [] });
    const manifest = JSON.parse(await readFile(path.join(harness.project, ".cappy", result["data"]["manifest"]), "utf8")) as unknown;
    const master: string = `captures/${String(result["data"]["captureId"])}/master.mkv`;
    expect(manifest).toMatchObject({ status: "failed", artifacts: [{ role: "master", path: master }] });
    expect(await readdir(path.join(home, "recordings"))).toEqual([]);
  });

  it("fails before the game launches when it does not start", async () => {
    await install("exits");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { env });
    expect(code).toBe(4);
    expect(result).toMatchObject({ kind: "failed", error: { code: "OBS_UNREACHABLE" } });
  });

  it("starts a newly installed one once, and closes it again", async () => {
    await install("serves");
    isNewInstall = true;
    const { code, result } = await runCli(harness, ["obs", "install"], { env });
    expect(result["error"]).toBeUndefined();
    expect(code).toBe(0);
    expect(result["data"]).toMatchObject({ version: VERSION, changed: true });
    const launches = async (): Promise<number> => (await readFile(path.join(home, VERSION, "bin/64bit/launches"), "utf8")).length;
    expect(await launches()).toBe(1);
    expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);

    isNewInstall = false;
    expect((await runCli(harness, ["obs", "install"], { env })).code).toBe(0);
    expect(await launches()).toBe(1);
  });

  it("closes a newly installed one that is cancelled while it starts", async () => {
    await install("serves");
    isNewInstall = true;
    const { code, result } = await runCli(harness, ["obs", "install"], {
      env: { ...env, FAKE_OBS_LOADING: JSON.stringify({ untilMs: 30_000 }) },
      interrupts: cancelWhen((): boolean => existsSync(path.join(home, "instance.json"))),
    });
    expect(code).toBe(130);
    expect(result).toMatchObject({ kind: "failed", error: { code: "OPERATION_CANCELLED" } });
    expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);
  });

  it("says so when a newly installed one does not start", async () => {
    await install("exits");
    isNewInstall = true;
    const { code, result } = await runCli(harness, ["obs", "install"], { env });
    expect(code).toBe(4);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "OBS_UNREACHABLE", message: expect.stringContaining("but did not start") },
    });
  });

  it("points at cappy obs install when it is missing, in run and in doctor", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { env });
    expect(code).toBe(4);
    expect(result).toMatchObject({ kind: "failed", error: { code: "OBS_PORTABLE_MISSING" } });
    const doctor = await runCli(harness, ["doctor"], { env });
    expect(doctor.result["data"]["checks"]).toContainEqual(
      expect.objectContaining({ id: "obs", status: "fail", details: expect.objectContaining({ code: "OBS_PORTABLE_MISSING" }) }),
    );
  });
});
